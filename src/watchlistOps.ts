import * as vscode from "vscode";
import { StockItem, WatchlistProvider } from "./ui/watchlistProvider.ts";
import type { MarketItem, PriceAlertItem, WatchlistConfig, WatchConfigItem, AssetType } from "./types/index.ts";
import { resolveItemDisplayName } from "./utils/displayName.ts";
import { batchReorderWatchlist, type ReorderItemDescriptor } from "./utils/reorder.ts";
import { isSameSymbol, normalizeSymbolKey } from "./utils/symbolIdentity.ts";
import { applyAlertRuleDelta } from "./utils/configSanitize.ts";
import { mutateAlerts } from "./utils/alertsWrite.ts";
import { validateAndParseInput, type ParsedItemInput } from "./utils/inputValidator.ts";
import { searchSymbolsWithStatus } from "./services/symbolSearchService.ts";
import { readConfig, SECTION_DEFAULT_GROUP_NAMES } from "./utils/config.ts";
import { mutateWatchlist, readWatchlistFresh } from "./utils/watchlistWrite.ts";
import { SettingsWebviewPanel } from "./ui/settingsWebview.ts";
import { logger } from "./utils/logger.ts";
import { canOpenPrompt, emitStatusMessage, isBossKeyActive, isMasked, maskNumbers, showInfoMessage } from "./utils/feedback.ts";

export interface WatchlistOpsContext {
  quoteCache: Map<string, MarketItem>;
  rebuildTree: (customWatchlist?: WatchlistConfig) => void;
  treeProvider?: WatchlistProvider;
  refresh?: ((forceAll: boolean, customWatchlist?: WatchlistConfig) => Promise<void>) | undefined;
  fetchAndCacheSymbols?: ((items: { symbol: string; type: AssetType; groupName: string }[]) => Promise<MarketItem[]>) | undefined;
}

interface AddItemQuickPickItem extends vscode.QuickPickItem {
  detected: ParsedItemInput;
  suggestedName?: string;
}

/**
 * 测试桥接扩展：mock vscode 的 `show()` 通过读取 QuickPick 上的 `_validateInput` 来驱动
 * `window.showInputBox` 的 validateInput（见 scripts/setup-mock-vscode.js:258-262）。
 * 真实 VS Code 的 QuickPick 类型不含该字段，这里用收窄的交集类型标注，避免 `as any`。
 */
interface AddItemQuickPick extends vscode.QuickPick<AddItemQuickPickItem> {
  _validateInput?: (v: string) => string | undefined;
}

/**
 * 预警阈值输入校验（M-2）：必须拒绝 `Infinity` / `1e999` 等非有限数——
 * 旧版只查 `isNaN || <= 0` 会放行，随后 `normalizeAlertRule` 的 `positiveFinite`
 * 把整条规则判为非法并静默删除该标的全部预警，UI 却提示设置成功。
 */
export function parseStrictNumber(val: string): number | undefined {
  const trimmed = val.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : undefined;
}

export function validateAlertThresholdInput(val: string): string | null {
  const num = parseStrictNumber(val) ?? NaN;
  if (!Number.isFinite(num) || num <= 0) {
    return "请输入大于 0 的有效正数";
  }
  return null;
}

export class WatchlistOps {
  private readonly quoteCache: Map<string, MarketItem>;
  private readonly rebuildTree: (customWatchlist?: WatchlistConfig) => void;
  // 上下文里 treeProvider 可缺省，构造时存入 `undefined`，故声明为必需可空而非可选键
  private readonly treeProvider: WatchlistProvider | undefined;
  private readonly refresh: ((forceAll: boolean, customWatchlist?: WatchlistConfig) => Promise<void>) | undefined;
  private readonly fetchAndCacheSymbols: ((items: { symbol: string; type: AssetType; groupName: string }[]) => Promise<MarketItem[]>) | undefined;

  constructor(context: WatchlistOpsContext) {
    this.quoteCache = context.quoteCache;
    this.rebuildTree = context.rebuildTree;
    this.treeProvider = context.treeProvider;
    this.refresh = context.refresh;
    this.fetchAndCacheSymbols = context.fetchAndCacheSymbols;
  }

  private hasNodeTarget(node?: StockItem): boolean {
    return Boolean(node && (node.confSymbol || node.item?.symbol || node.item?.id));
  }
  private bossAbort(): boolean { return isBossKeyActive(); }
  private showError(message: string): void {
    if (isBossKeyActive()) return;
    void vscode.window.showErrorMessage(maskNumbers(message));
  }
  private async resolveInstanceIndex(
    group: string, symbol: string, preferredIndex?: number
  ): Promise<number | undefined> {
    const items = readWatchlistFresh()[group] || [];
    const matches = items.map((it, idx) => ({ it, idx })).filter(({ it }) => isSameSymbol(it.symbol, symbol));
    if (matches.length === 0) return undefined;
    if (preferredIndex !== undefined && matches.some((m) => m.idx === preferredIndex)) return preferredIndex;
    if (matches.length === 1) return matches[0]!.idx;
    if (isMasked()) {
      showInfoMessage("当前显示模式下无法区分同标的多条记录，请切换显示模式后重试");
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      matches.map(({ it, idx }) => ({
        label: `${it.name || it.symbol}（第 ${idx + 1} 条）`,
        description: `成本: ${it.cost ?? "--"} · 数量: ${it.shares ?? "--"}`,
        index: idx,
      })),
      { title: "同标的存在多条记录，请选择要操作的那一条" }
    );
    return picked?.index;
  }
  private locateInstanceIndex(
    items: WatchConfigItem[], symbol: string, signature: string | undefined, preferredIndex?: number
  ): number {
    if (signature) {
      const bySig = items.findIndex((it) => JSON.stringify(it) === signature);
      if (bySig >= 0) return bySig;
    }
    if (preferredIndex !== undefined && items[preferredIndex] && isSameSymbol(items[preferredIndex]!.symbol, symbol)) {
      return preferredIndex;
    }
    return items.findIndex((it) => isSameSymbol(it.symbol, symbol));
  }

  /**
   * 批量处理自选标的拖拽重排（原子化单次磁盘写入）
   */
  public async handleBatchReorder(
    itemsToMove: ReorderItemDescriptor[],
    targetGroup: string,
    targetSymbol?: string
  ): Promise<void> {
    if (!itemsToMove || itemsToMove.length === 0) {
      return;
    }

    // 串行「读→改→写」共享链（M-5）：以磁盘现值为基准重排，链上未落盘的并发写不会被旧快照覆盖
    try {
      const newWatchlist = await mutateWatchlist(
        (fresh) => batchReorderWatchlist(fresh, itemsToMove, targetGroup, targetSymbol) ?? undefined
      );

      if (!newWatchlist) {
        return;
      }

      this.rebuildTree(newWatchlist);
      SettingsWebviewPanel.syncSettings();
    } catch (err: unknown) {
      this.showError(`调整标的顺序失败: ${(err as Error)?.message || String(err)}`);
    }
  }

  /**
   * 弹出输入/联想选择框（方案 A：QuickPick 动态实时联想）
   * - 输入代码/币对/合约时：本地规则 0ms 零延迟置顶直接添加项；
   * - 输入拼音缩写/中文名时：防抖 250ms 请求 Smartbox 联想候选；
   * - 完美回退：支持 mock vscode 环境下的自动化测试向导桥接。
   */
  private async promptForSymbol(): Promise<{ detected: ParsedItemInput; suggestedName?: string } | undefined> {
    return new Promise((resolve) => {
      const qp = vscode.window.createQuickPick<AddItemQuickPickItem>() as AddItemQuickPick;

      qp.title = "添加自选标的 (支持代码 / 拼音缩写 / 中文名 / 币对 / 合约)";
      qp.placeholder = "如：600519、gzmt、贵州茅台、BTCUSDT、AAPL、0x...";
      qp.ignoreFocusOut = true;
      qp.matchOnDescription = true;
      qp.matchOnDetail = true;

      // 绑定校验函数供 mock 测试环境识别
      qp._validateInput = (v: string) => {
        const res = validateAndParseInput(v);
        return res.error ? res.error : undefined;
      };

      let debounceTimer: ReturnType<typeof setTimeout> | undefined;
      let resolved = false;

      const cleanup = () => {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
        qp.dispose();
      };

      const finish = (res?: { detected: ParsedItemInput; suggestedName?: string }) => {
        if (!resolved) {
          resolved = true;
          cleanup();
          resolve(res);
        }
      };

      qp.onDidChangeValue((rawVal) => {
        const val = rawVal.trim();
        if (!val) {
          qp.items = [];
          qp.busy = false;
          if (debounceTimer) {
            clearTimeout(debounceTimer);
            debounceTimer = undefined;
          }
          return;
        }

        // 1. 本地即时校验与置顶候选 (0ms 零等待)
        const localRes = validateAndParseInput(val);
        const directItems: AddItemQuickPickItem[] = [];

        if (localRes.parsed) {
          directItems.push({
            label: `$(add) 直接添加: ${localRes.parsed.symbol}`,
            description: `[${localRes.parsed.defaultGroup}] ${localRes.parsed.hint}`,
            detected: localRes.parsed,
            alwaysShow: true,
          });
        }
        qp.items = directItems;

        // 2. 异步网络 Smartbox 联想 (防抖 250ms)
        if (debounceTimer) {
          clearTimeout(debounceTimer);
        }
        qp.busy = true;
        debounceTimer = setTimeout(() => {
          void (async () => {
            try {
              const { items: remoteItems, error: searchError } = await searchSymbolsWithStatus(val);
              if (qp.value.trim() !== val) {
                return;
              }
              if (searchError) {
                // 搜索失败与无结果必须可区分；反馈走脱敏出口（老板键静默、打码态打码）
                qp.items = directItems;
                qp.placeholder = "搜索失败，请检查网络后重试（仍可直接添加）";
                emitStatusMessage("搜索失败，请检查网络后重试");
                return;
              }
              qp.placeholder = "如：600519、gzmt、贵州茅台、BTCUSDT、AAPL、0x...";

              const combined: AddItemQuickPickItem[] = [];

              if (localRes.parsed) {
                combined.push(directItems[0]!);
              }

              for (const item of remoteItems) {
                if (localRes.parsed && isSameSymbol(item.symbol, localRes.parsed.symbol)) {
                  continue;
                }
                const icon =
                  item.defaultGroup === SECTION_DEFAULT_GROUP_NAMES.fund
                    ? "$(credit-card)"
                    : item.type === "HK_STOCK"
                    ? "$(globe)"
                    : item.type === "US_STOCK"
                    ? "$(organization)"
                    : item.type === "CRYPTO"
                    ? "$(shield)"
                    : "$(graph)";

                const pickItem: AddItemQuickPickItem = {
                  label: `${icon} ${item.name} (${item.symbol})`,
                  description: `[${item.defaultGroup}] ${item.hint}`,
                  detected: {
                    symbol: item.symbol,
                    type: item.type,
                    defaultGroup: item.defaultGroup,
                    hint: `${item.name} (${item.symbol})`,
                  },
                  suggestedName: item.name,
                };
                if (item.pinyin) {
                  pickItem.detail = `拼音: ${item.pinyin}`;
                }
                combined.push(pickItem);
              }

              qp.items = combined;
            } catch (err: unknown) {
              logger.debug("[WatchlistOps] symbol search error", err);
            } finally {
              if (qp.value.trim() === val) {
                qp.busy = false;
              }
            }
          })();
        }, 250);
      });

      qp.onDidAccept(() => {
        const selected = qp.selectedItems[0] || qp.activeItems[0];
        if (selected && selected.detected) {
          const itemRes: { detected: ParsedItemInput; suggestedName?: string } = {
            detected: selected.detected,
          };
          if (selected.suggestedName) {
            itemRes.suggestedName = selected.suggestedName;
          }
          finish(itemRes);
          return;
        }

        const val = qp.value.trim();
        if (!val) {
          finish(undefined);
          return;
        }

        const fallback = validateAndParseInput(val);
        if (fallback.parsed) {
          finish({ detected: fallback.parsed });
        } else {
          this.showError(fallback.error || "输入格式不合法，未检索到对应标的");
          finish(undefined);
        }
      });

      qp.onDidHide(() => {
        finish(undefined);
      });

      qp.show();
    });
  }

  /**
   * 添加自选（支持代码 / 拼音缩写 / 中文名联想检索）
   */
  public async addItem(): Promise<void> {
    // 守卫下沉：本模块可读到全部真实自选名称、代码与现价，命令层之外（菜单、其他扩展调用）
    // 同样能直达此处，故入口自带判定。addItem 无 node 上下文，脱敏态一律静默拒绝。
    if (!canOpenPrompt(false)) {
      logger.info("专注/简洁展示模式激活期间拒绝添加自选标的（模块级脱敏守卫）");
      return;
    }

    // ── Step 1: 获取用户输入（支持代码/拼音/中文实时联想） ────────
    const picked = await this.promptForSymbol();
    if (!picked || isMasked()) { return; }

    const detected = picked.detected;
    const sym = detected.symbol;

    // ── Step 2: 严格锁定到匹配的系统专属分组（防呆拦截跨市场错配，暂不支持自定义分组） ─
    const validGroups: string[] = [];
    if (detected.defaultGroup) {
      validGroups.push(detected.defaultGroup);
    }
    if (detected.alternativeGroup && !validGroups.includes(detected.alternativeGroup)) {
      validGroups.push(detected.alternativeGroup);
    }
    // 特殊兼容：若是 ETF/场内基金，允许在“基金”和“A股”之间选择（分组名一律从 §5.3 真相源派生，禁止手写字面量）
    if (
      detected.type === "A_SHARE" &&
      detected.defaultGroup === SECTION_DEFAULT_GROUP_NAMES.fund &&
      !validGroups.includes(SECTION_DEFAULT_GROUP_NAMES.aShare)
    ) {
      validGroups.push(SECTION_DEFAULT_GROUP_NAMES.aShare);
    }
    if (validGroups.length === 0) {
      validGroups.push(detected.defaultGroup || SECTION_DEFAULT_GROUP_NAMES.aShare);
    }

    let targetGroup = validGroups[0]!;
    // 仅当存在多个合规系统分组（如 ETF 选 基金 vs A股，或 BTC 选 Binance vs 美股）时才弹窗；
    // 分组唯一时自动直达，无需让用户重复确认唯一选项
    if (validGroups.length > 1) {
      const pickedGroup = await vscode.window.showQuickPick(validGroups, {
        title: `添加 "${sym}" (${detected.hint}) 到哪个系统分组？`,
        placeHolder: `自动匹配系统分组：${validGroups[0]}（按 Enter 确认）`,
      });
      if (!pickedGroup || isMasked()) { return; }
      targetGroup = pickedGroup;
    }

    // ── Step 3: 检查是否已存在（去重，快检）─────────────────────
    // 以磁盘现值为基准，避免使用交互窗口前的陈旧快照（P1-1）；权威去重在下方 mutateWatchlist 内再次执行。
    const groupItems: WatchConfigItem[] = readWatchlistFresh()[targetGroup] ?? [];
    const alreadyExists = groupItems.some(
      (item) => isSameSymbol(item?.symbol, sym) || item?.symbol?.toLowerCase() === sym.toLowerCase()
    );
    if (alreadyExists) {
      if (!isMasked()) void vscode.window.showWarningMessage(maskNumbers(
        `MarketLens: "${sym}" 已在分组 "${targetGroup}" 中`
      ));
      return;
    }

    // ── Step 3.5: 确定显示名称 ───────────────────────────────────
    // 若联想搜索已带官方名称（如“长鑫科技”、“贵州茅台”），直接采用并一键落盘，杜绝多次按回车；
    // 仅当输入裸代码（无 suggestedName）时，才提示输入自定义显示名称。
    let finalName = picked.suggestedName || sym;
    if (!picked.suggestedName) {
      const defaultPlaceholder = detected.type === "US_STOCK" && sym.toUpperCase() === "TSLA" ? "特斯拉" : sym;
      const customNameInput = await vscode.window.showInputBox({
        title: `为 "${sym}" 设置显示名称（可选）`,
        prompt: "直接按 Enter 默认使用标的代码作为显示名称",
        placeHolder: `如：${defaultPlaceholder}`,
        validateInput: (value) => {
          const trimmed = value.trim();
          if (trimmed.length > 24) {
            return "显示名称过长（最多 24 个字符）";
          }
          return null;
        },
      });
      if (customNameInput === undefined || isMasked()) {
        return; // 用户按下 Esc 取消
      }
      finalName = customNameInput.trim() || sym;
    }

    // ── Step 4: 写入 settings.json ───────────────────────────────
    let finalType = detected.type;
    let symToSave = sym;
    if (detected.alternativeType) {
      if (detected.alternativeGroup && targetGroup.toLowerCase().includes(detected.alternativeGroup.toLowerCase())) {
        finalType = detected.alternativeType;
        if (finalType === "CRYPTO" && !/(USDT|USDC|FDUSD|BUSD|BTC|ETH)$/i.test(symToSave)) {
          symToSave = `${symToSave.toUpperCase()}USDT`;
        } else if (finalType === "US_STOCK" && /(USDT|USDC)$/i.test(symToSave)) {
          symToSave = symToSave.replace(/(USDT|USDC)$/i, "");
        }
      } else if (targetGroup.includes("港股") || /\bhk\b/i.test(targetGroup)) {
        finalType = "HK_STOCK";
      } else if (targetGroup.includes("美股") || /\bus\b/i.test(targetGroup)) {
        finalType = "US_STOCK";
        if (/(USDT|USDC)$/i.test(symToSave)) {
          symToSave = symToSave.replace(/(USDT|USDC)$/i, "");
        }
      }
    }

    // ── Step 4: 串行「读→改→写」落盘（以磁盘现值为基准，权威去重，杜绝 lost update）──
    let updated: WatchlistConfig;
    try {
      const result = await mutateWatchlist((fresh) => {
        const freshGroupItems = fresh[targetGroup] ?? [];
        const dup = freshGroupItems.some(
          (item) =>
            isSameSymbol(item?.symbol, symToSave) ||
            item?.symbol?.toLowerCase() === symToSave.toLowerCase()
        );
        if (dup) {
          return undefined;
        }
        return {
          ...fresh,
          [targetGroup]: [
            ...freshGroupItems,
            { symbol: symToSave, name: finalName, type: finalType },
          ],
        };
      });
      if (result === undefined) {
        if (!isMasked()) void vscode.window.showWarningMessage(maskNumbers(
          `MarketLens: "${sym}" 已在分组 "${targetGroup}" 中`
        ));
        return;
      }
      updated = result;
    } catch (err: unknown) {
      this.showError(`无法写入用户设置：${(err as Error)?.message || String(err)}。请检查 VS Code 的 settings.json 文件是否包含语法错误。`);
      return;
    }

    // 立即针对新增标的发起定向高速拉取并直接写入内存缓存（彻底消除全量轮询锁、VS Code 异步落盘与休市时序抖动）
    try {
      if (this.fetchAndCacheSymbols) {
        await this.fetchAndCacheSymbols([{ symbol: symToSave, type: finalType, groupName: targetGroup }]);
      } else if (this.refresh) {
        await this.refresh(true, updated);
      } else {
        await vscode.commands.executeCommand("marketlens.refresh");
      }
    } catch (err) {
      logger.debug("[addItem] instant symbol fetch error", err);
    }

    // 拉取后（已写入 quoteCache）一次性重建树视图与设置面板，杜绝先显示“获取行情中...”的短暂闪烁
    this.rebuildTree(updated);
    SettingsWebviewPanel.syncSettings();

    const displayDesc = finalName !== sym ? `${finalName} (${sym})` : sym;
    emitStatusMessage(maskNumbers(`$(check) 已添加 "${displayDesc}" 到 ${targetGroup}`), 3000);
  }

  /**
   * 置顶标的（点击图钉图标或命令触发）
   */
  public async pinToTop(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝置顶标的（模块级脱敏守卫）");
      return;
    }

    let targetSymbol: string | undefined;
    let targetGroup: string | undefined;
    let targetName: string | undefined;
    let targetIndex: number | undefined;

    if (this.hasNodeTarget(node)) {
      targetSymbol = node!.confSymbol || node!.item?.symbol || node!.item?.id;
      targetGroup  = node!.groupName;
      targetName   = node!.item?.name || targetSymbol;
    } else {
      const watchlist = readWatchlistFresh();
      const allItems: { label: string; description: string; group: string; symbol: string; index: number }[] = [];
      for (const [grp, items] of Object.entries(watchlist)) {
        (items ?? []).forEach((it, index) => {
          if (!it?.symbol) return;
          allItems.push({
            label: it.name || it.symbol,
            description: `分组: ${grp} · 代码: ${it.symbol} · 成本: ${it.cost ?? "--"} · 数量: ${it.shares ?? "--"}`,
            group: grp, symbol: it.symbol, index,
          });
        });
      }
      if (allItems.length === 0) {
        showInfoMessage("MarketLens: 当前自选列表为空");
        return;
      }
      const picked = await vscode.window.showQuickPick(allItems, {
        title: "选择要置顶的标的",
        placeHolder: "搜索股票、币对或合约地址",
      });
      if (!picked) { return; }
      targetSymbol = picked.symbol;
      targetGroup  = picked.group;
      targetName   = picked.label;
      targetIndex = picked.index;
    }
    if (!targetSymbol || this.bossAbort()) { return; }
    // 匹配谓词只认符号身份（与 removeItem 同口径，AGENTS.md §5.5）
    const matchesTarget = (it?: { symbol?: string } | null): boolean => {
      if (!it || !it.symbol) return false;
      if (isSameSymbol(it.symbol, targetSymbol!)) return true;
      if (node?.item?.id && isSameSymbol(it.symbol, node.item.id)) return true;
      if (node?.item?.symbol && isSameSymbol(it.symbol, node.item.symbol)) return true;
      return false;
    };

    // 预检（只读，用于定位分组与提示文案；权威写入在 mutateWatchlist 链内重读，见 P1-1）
    const pre = readWatchlistFresh();
    let resolvedGroup: string | undefined = targetGroup;
    if (!resolvedGroup) {
      const hits = Object.entries(pre).filter(([, items]) => items?.some((it) => matchesTarget(it)));
      if (hits.length > 1) {
        if (isMasked()) { showInfoMessage("当前显示模式下无法定位该标的，请切换显示模式后重试"); return; }
        const pickedGroup = await vscode.window.showQuickPick(hits.map(([grp]) => grp), { title: "选择要置顶的分组" });
        if (!pickedGroup) return;
        resolvedGroup = pickedGroup;
      } else {
        resolvedGroup = hits[0]?.[0];
      }
    }

    if (!resolvedGroup || !pre[resolvedGroup]) { return; }

    const preIndex = await this.resolveInstanceIndex(resolvedGroup, targetSymbol, targetIndex);
    if (preIndex === undefined) return;
    if (preIndex === 0) {
      emitStatusMessage(maskNumbers(`$(info) "${targetName || targetSymbol}" 已在最顶部`), 2500);
      return;
    }

    // 权威：串行「读→改→写」，以磁盘现值为基准避免 lost update
    try {
      const result = await mutateWatchlist((fresh) => {
        const group = resolvedGroup!;
        const items = [...(fresh[group] || [])];
        const signature = pre[resolvedGroup!]?.[preIndex] ? JSON.stringify(pre[resolvedGroup!]![preIndex]) : undefined;
        const index = this.locateInstanceIndex(items, targetSymbol!, signature, preIndex);
        if (index === -1 || index === 0) {
          return undefined;
        }
        const [pinnedItem] = items.splice(index, 1);
        items.unshift(pinnedItem!);
        return { ...fresh, [group]: items };
      });
      if (result === undefined) {
        return; // 竞态下被并发改动，静默放弃
      }

      this.rebuildTree(result);
      SettingsWebviewPanel.syncSettings();

      emitStatusMessage(maskNumbers(`$(pin) 已将 "${targetName || targetSymbol}" 置顶`), 3000);
    } catch (err: unknown) {
      this.showError(`无法更新设置：${(err as Error)?.message || String(err)}。请检查 VS Code 的 settings.json 文件是否包含语法错误。`);
    }
  }

  /**
   * 删除自选（点击垃圾桶图标或命令触发）
   */
  public async removeItem(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝删除自选（模块级脱敏守卫）");
      return;
    }

    const watchlist = readWatchlistFresh();

    let targetSymbol: string | undefined;
    let targetGroup: string | undefined;
    let targetName: string | undefined;
    let targetIndex: number | undefined;

    if (this.hasNodeTarget(node)) {
      targetSymbol = node!.confSymbol || node!.item?.symbol || node!.item?.id;
      targetGroup  = node!.groupName;
      targetName   = node!.item?.name || targetSymbol;
    } else {
      // 未传 node 时弹窗供用户选择
      const allItems: { label: string; description: string; group: string; symbol: string; index: number }[] = [];
      for (const [grp, items] of Object.entries(watchlist)) {
        (items ?? []).forEach((it, index) => {
          if (!it?.symbol) return;
          allItems.push({
            label: it.name || it.symbol,
            description: `分组: ${grp} · 代码: ${it.symbol} · 成本: ${it.cost ?? "--"} · 数量: ${it.shares ?? "--"}`,
            group: grp, symbol: it.symbol, index,
          });
        });
      }

      if (allItems.length === 0) {
        showInfoMessage("MarketLens: 当前自选列表为空");
        return;
      }

      const picked = await vscode.window.showQuickPick(allItems, {
        title: "选择要删除的自选项目",
        placeHolder: "搜索股票、币对或合约地址",
      });
      if (!picked) { return; }
      targetSymbol = picked.symbol;
      targetGroup  = picked.group;
      targetName   = picked.label;
      targetIndex = picked.index;
    }
    if (!targetSymbol) { return; }
    if (!targetGroup) {
      const hits = Object.entries(watchlist).filter(([, items]) => items?.some((it) => isSameSymbol(it.symbol, targetSymbol!)));
      if (hits.length > 1) {
        if (isMasked()) { showInfoMessage("当前显示模式下无法定位该标的，请切换显示模式后重试"); return; }
        const pickedGroup = await vscode.window.showQuickPick(hits.map(([grp]) => grp), { title: "选择要删除的分组" });
        if (!pickedGroup) return;
        targetGroup = pickedGroup;
      } else {
        targetGroup = hits[0]?.[0];
      }
    }
    if (!targetGroup) return;
    const resolvedIndex = await this.resolveInstanceIndex(targetGroup, targetSymbol, targetIndex);
    if (resolvedIndex === undefined) return;
    const signature = watchlist[targetGroup]?.[resolvedIndex]
      ? JSON.stringify(watchlist[targetGroup]![resolvedIndex]) : undefined;
    // 二次确认，防止手滑误删
    const confirm = await vscode.window.showWarningMessage(
      maskNumbers(`确定要从自选中删除 "${targetName || targetSymbol}" 吗？`),
      { modal: true },
      "删除",
      "取消"
    );
    if (confirm !== "删除" || this.bossAbort()) { return; }

    // 匹配只认符号身份（isSameSymbol 与节点 id/symbol），严禁以显示名称相等作为删除判据：
    // 跨市场同名标的（不同代码、同中文名）会因名称命中而被连带误删（AGENTS.md §5.5）。
    // targetName 仅用于展示与确认文案，不进入匹配谓词。
    const matchItem = (it?: { symbol?: string } | null): boolean => {
      if (!it || !it.symbol || !targetSymbol) return false;
      if (isSameSymbol(it.symbol, targetSymbol)) return true;
      if (node?.item?.id && isSameSymbol(it.symbol, node.item.id)) return true;
      if (node?.item?.symbol && isSameSymbol(it.symbol, node.item.symbol)) return true;
      return false;
    };

    // 严格限定在目标分组内移除；targetGroup 已锁定时不得越组做全局兜底清扫。
    // 串行「读→改→写」，以磁盘现值为基准，避免确认框期间的并发落盘被旧快照整幅覆盖（P1-1）。
    let updated: WatchlistConfig;
    try {
      const result = await mutateWatchlist((fresh) => {
        const items = [...(fresh[targetGroup!] || [])];
        const idx = this.locateInstanceIndex(items, targetSymbol!, signature, resolvedIndex);
        if (idx === -1) return undefined;
        items.splice(idx, 1);
        return { ...fresh, [targetGroup!]: items };
      });

      if (result === undefined) {
        showInfoMessage(
          `MarketLens: 未在${targetGroup ? `分组【${targetGroup}】的` : ""}自选里找到 "${targetName || targetSymbol}"`
        );
        return;
      }
      updated = result;
    } catch (err: unknown) {
      this.showError(`无法更新设置：${(err as Error)?.message || String(err)}。请检查 VS Code 的 settings.json 文件是否包含语法错误。`);
      return;
    }

    // 检查该标的是否在其它分组中依然保留；若全部分组均已不存在该标的，同步清理孤儿预警规则与缓存
    let stillExists = false;
    for (const items of Object.values(updated)) {
      if (items && items.some((it) => matchItem(it))) {
        stillExists = true;
        break;
      }
    }

    if (!stillExists) {
      // 清理孤儿预警规则（P1-2 / M-4）：走 applyAlertRuleDelta 统一增量出口 + mutateAlerts 共享串行链，
      // 以磁盘现值为基准回收规范键与全部历史别名键（isSameSymbol，含裸码 `600519` vs `sh600519`），
      // 绝不使用确认框之前的旧快照整幅覆盖——那会抹掉确认框停留期间在设置面板新增的预警规则。
      const rawIds = [targetSymbol, node?.item?.id, node?.item?.symbol].filter(
        (v): v is string => typeof v === "string" && v !== ""
      );
      const mergedAlerts = await mutateAlerts((diskAlerts) => {
        let next = diskAlerts;
        for (const id of rawIds) {
          const merged = applyAlertRuleDelta(next, id, null);
          if (merged) {
            next = merged;
          }
        }
        // 只有确实剔除了键才落盘，避免无谓写入
        return Object.keys(next).length < Object.keys(diskAlerts).length ? next : undefined;
      });

      if (mergedAlerts) {
        this.treeProvider?.setAlerts(mergedAlerts);
      }

      // 清理缓存（支持原生代码、小写、无符号及 normalizeSymbolKey 规范化键）
      if (targetSymbol) {
        this.quoteCache.delete(targetSymbol.toLowerCase());
        this.quoteCache.delete(targetSymbol.toLowerCase().replace(/[\._\-]/g, ""));
        const normTarget = normalizeSymbolKey(targetSymbol);
        if (normTarget) { this.quoteCache.delete(normTarget); }
      }
      if (node?.item?.id) {
        this.quoteCache.delete(node.item.id.toLowerCase());
        const normId = normalizeSymbolKey(node.item.id);
        if (normId) { this.quoteCache.delete(normId); }
      }
      if (node?.item?.symbol) {
        this.quoteCache.delete(node.item.symbol.toLowerCase());
        const normSym = normalizeSymbolKey(node.item.symbol);
        if (normSym) { this.quoteCache.delete(normSym); }
      }
    }

    // 重新构建树视图
    this.rebuildTree(updated);
    SettingsWebviewPanel.syncSettings();

    emitStatusMessage(maskNumbers(`$(trash) 已删除 "${targetName || targetSymbol}"`), 3000);
  }

  /**
   * 设置标的价格预警（向导式 QuickPick）
   */
  public async setAlert(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝设置预警（模块级脱敏守卫）");
      return;
    }

    let targetSymbol: string | undefined;
    let targetName: string | undefined;
    let currentPrice: number | undefined;

    if (this.hasNodeTarget(node)) {
      targetSymbol = node!.confSymbol || node!.item?.symbol || node!.item?.id;
      targetName = node!.item ? resolveItemDisplayName(node!.confName, node!.confSymbol, node!.item) : (node!.confName || targetSymbol);
      currentPrice = node!.item?.price ?? this.quoteCache.get(normalizeSymbolKey(targetSymbol || ""))?.price;
    } else {
      const cfg = readConfig();
      const allItems: Array<{ label: string; description: string; symbol: string; currentPrice?: number | undefined }> = [];
      for (const [grp, items] of Object.entries(cfg.watchlist)) {
        for (const item of items ?? []) {
          if (!item?.symbol) continue;
          const normKey = normalizeSymbolKey(item.symbol);
          const cached = this.quoteCache.get(normKey) || this.quoteCache.get(item.symbol);
          const finalName = resolveItemDisplayName(item.name, item.symbol, cached);
          allItems.push({
            label: finalName,
            description: maskNumbers(`${grp} · ${item.symbol} ${cached?.price ? `(现价: ${cached.price})` : ""}`),
            symbol: item.symbol,
            currentPrice: cached?.price,
          });
        }
      }

      if (allItems.length === 0) {
        showInfoMessage("自选列表为空，请先添加自选标的");
        return;
      }

      const picked = await vscode.window.showQuickPick(allItems, {
        title: "选择要设置预警的自选标的",
        placeHolder: "搜索股票、币对或合约地址",
      });
      if (!picked || this.bossAbort()) return;
      targetSymbol = picked.symbol;
      targetName = picked.label;
      currentPrice = picked.currentPrice;
    }

    if (!targetSymbol) return;
    const normKey = normalizeSymbolKey(targetSymbol) || targetSymbol.toLowerCase();

    const cfg = readConfig();
    const existingAlerts = { ...(cfg.alerts || {}) };
    // 既有规则可能存于历史别名键：按标的身份回退查找，避免默认值丢失与同标的多键并存
    const existing =
      existingAlerts[normKey] ||
      Object.entries(existingAlerts).find(([k]) => isSameSymbol(k, normKey))?.[1] ||
      { symbol: targetSymbol, name: targetName, enabled: true };

    // 出口 A：向导文案保留标的名以便确认目标，但现价与既有阈值属敏感数值，脱敏态一律打码
    const priceHint = currentPrice ? maskNumbers(`当前现价: ${currentPrice}`) : "暂无现价";
    const aboveHint = existing.above !== undefined ? maskNumbers(` (当前: ≥ ${existing.above})`) : "";
    const belowHint = existing.below !== undefined ? maskNumbers(` (当前: ≤ ${existing.below})`) : "";
    const pctHint   = existing.changePercent !== undefined ? maskNumbers(` (当前: ±${existing.changePercent}%)`) : "";

    const conditionOptions = [
      {
        label: `$(arrow-up) 突破上限预警 (高于目标价)${aboveHint}`,
        action: "above",
        description: "现价大于等于目标值时提醒",
      },
      {
        label: `$(arrow-down) 跌破下限预警 (低于目标价)${belowHint}`,
        action: "below",
        description: "现价小于等于目标值时提醒",
      },
      {
        label: `$(pulse) 单日剧烈波动预警 (涨跌幅突破)${pctHint}`,
        action: "changePercent",
        description: "日内涨跌幅绝对值超过阈值百分比时提醒",
      },
      {
        label: "$(trash) 清除此标的预警",
        action: "clear",
        description: "删除该标的所有预警规则",
      },
    ];

    const pickedCond = await vscode.window.showQuickPick(conditionOptions, {
      title: maskNumbers(`为【${targetName || targetSymbol}】设置预警 (${priceHint})`),
      placeHolder: "选择预警类型",
    });

    if (!pickedCond || this.bossAbort()) return;

    if (pickedCond.action === "clear") {
      // 走增量契约出口：mutateAlerts 共享串行链内以磁盘现值为基合并并清理同标的全部别名键，禁止整份镜像回写
      try {
        const merged = await mutateAlerts((diskAlerts) => applyAlertRuleDelta(diskAlerts, normKey, null) ?? undefined);
        if (merged) {
          this.rebuildTree();
          SettingsWebviewPanel.syncSettings();
          emitStatusMessage(maskNumbers(`$(bell-slash) 已清除【${targetName || targetSymbol}】的所有预警`), 3000);
        }
      } catch (err: unknown) {
        this.showError(`清除预警失败: ${(err as Error)?.message || String(err)}`);
      }
      return;
    }

    let prompt = "";
    let defaultValue = "";
    if (pickedCond.action === "above") {
      prompt = maskNumbers(`请输入【${targetName || targetSymbol}】突破上限价格（需大于 0，现价 ${currentPrice || "--"}）:`);
      defaultValue = existing.above ? String(existing.above) : currentPrice ? String(currentPrice) : "";
    } else if (pickedCond.action === "below") {
      prompt = maskNumbers(`请输入【${targetName || targetSymbol}】跌破下限价格（需大于 0，现价 ${currentPrice || "--"}）:`);
      defaultValue = existing.below ? String(existing.below) : currentPrice ? String(currentPrice) : "";
    } else if (pickedCond.action === "changePercent") {
      prompt = maskNumbers(`请输入【${targetName || targetSymbol}】单日涨跌幅阈值百分比（如输入 5 表示涨跌超 5% 预警）:`);
      defaultValue = existing.changePercent ? String(existing.changePercent) : "5";
    }

    const inputVal = await vscode.window.showInputBox({
      title: maskNumbers(`设置预警阈值 · 【${targetName || targetSymbol}】`),
      prompt,
      value: isMasked() ? "" : defaultValue,
      validateInput: validateAlertThresholdInput,
    });

    if (!inputVal || this.bossAbort()) return;
    const numVal = parseStrictNumber(inputVal);
    if (numVal === undefined || numVal <= 0) return;
    try {
      const merged = await mutateAlerts((diskAlerts) => {
        const diskExisting =
          diskAlerts[normKey] ||
          Object.entries(diskAlerts).find(([k]) => isSameSymbol(k, normKey))?.[1];
        const updatedItem: PriceAlertItem = {
          ...(diskExisting || { symbol: targetSymbol!, enabled: true }),
          symbol: targetSymbol!,
          name: targetName,
        };
        if (pickedCond.action === "above") updatedItem.above = numVal;
        else if (pickedCond.action === "below") updatedItem.below = numVal;
        else if (pickedCond.action === "changePercent") updatedItem.changePercent = numVal;
        return applyAlertRuleDelta(diskAlerts, normKey, updatedItem) ?? undefined;
      });
      if (!merged) {
        return;
      }
      this.rebuildTree();
      SettingsWebviewPanel.syncSettings();
      emitStatusMessage(
        maskNumbers(`$(bell) 已设置【${targetName || targetSymbol}】预警规则`),
        3000
      );
    } catch (err: unknown) {
      this.showError(`保存预警失败: ${(err as Error)?.message || String(err)}`);
    }
  }

  /**
   * 设置标的持仓成本与数量 (F1: Cost & PnL)
   */
  public async setHolding(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝设置持仓（模块级脱敏守卫）");
      return;
    }

    let targetGroup: string | undefined;
    let targetSymbol: string | undefined;
    let targetName: string | undefined;
    let currentPrice: number | undefined;

    let targetIndex: number | undefined;
    if (this.hasNodeTarget(node)) {
      targetGroup = node!.groupName;
      targetSymbol = node!.confSymbol || node!.item?.symbol || node!.item?.id;
      targetName = node!.item ? resolveItemDisplayName(node!.confName, node!.confSymbol, node!.item) : (node!.confName || targetSymbol);
      currentPrice = node!.item?.price ?? this.quoteCache.get(normalizeSymbolKey(targetSymbol || ""))?.price;
    } else {
      const cfg = readConfig();
      const allItems: Array<{
        label: string; description: string; group: string; symbol: string;
        currentPrice?: number | undefined; index: number;
      }> = [];
      for (const [grp, items] of Object.entries(cfg.watchlist)) {
        let itemIndex = -1;
        for (const item of items ?? []) {
          itemIndex++;
          if (!item?.symbol) continue;
          const normKey = normalizeSymbolKey(item.symbol);
          const cached = this.quoteCache.get(normKey) || this.quoteCache.get(item.symbol);
          const finalName = resolveItemDisplayName(item.name, item.symbol, cached);
          const holdingDesc =
            item.cost !== undefined && item.shares !== undefined
              ? ` · [持仓: ${item.shares} 股/份, 成本: ${item.cost}]`
              : "";
          allItems.push({
            label: finalName,
            description: maskNumbers(`${grp} · ${item.symbol}${holdingDesc}`),
            group: grp,
            symbol: item.symbol,
            currentPrice: cached?.price,
            index: itemIndex,
          });
        }
      }
      if (allItems.length === 0) {
        showInfoMessage("自选列表为空，请先添加自选标的");
        return;
      }
      const picked = await vscode.window.showQuickPick(allItems, {
        title: "选择要设置持仓成本的标的",
        placeHolder: "搜索股票、币对或代币",
      });
      if (!picked || this.bossAbort()) return;
      targetGroup = picked.group;
      targetSymbol = picked.symbol;
      targetName = picked.label;
      currentPrice = picked.currentPrice;
      targetIndex = picked.index;
    }

    if (!targetGroup || !targetSymbol) return;

    // 读取当前持仓作为输入框初始值（只读；权威写入在 mutateWatchlist 链内重读，见 P1-1）
    const preWatchlist = readWatchlistFresh();
    const preGroupList = [...(preWatchlist[targetGroup] || [])];
    const preItemIndex = await this.resolveInstanceIndex(targetGroup, targetSymbol, targetIndex);
    if (preItemIndex === undefined) {
      void vscode.window.showWarningMessage(maskNumbers(`未在分组【${targetGroup}】中找到标的 【${targetSymbol}】`));
      return;
    }

    const currentItem = { ...preGroupList[preItemIndex] };
    const initialCost = currentItem.cost !== undefined ? String(currentItem.cost) : "";
    const initialShares = currentItem.shares !== undefined ? String(currentItem.shares) : "";

    const pricePrompt = currentPrice && currentPrice > 0 ? maskNumbers(` (当前现价: ${currentPrice})`) : "";
    const costInput = await vscode.window.showInputBox({
      title: maskNumbers(`设置持仓成本 - 【${targetName} (${targetSymbol})】`),
      prompt: `请输入买入成本单价${pricePrompt}，留空或输入 0 则清除持仓`,
      value: isMasked() ? "" : initialCost,
      validateInput: (v) => {
        const trimmed = v.trim();
        if (!trimmed) return null;
        const num = parseStrictNumber(trimmed) ?? NaN;
        if (num === 0) return null;
        if (!Number.isFinite(num) || num < 0) return "请输入合法的非负有效数字";
        return null;
      },
    });

    if (costInput === undefined || this.bossAbort()) return;

    const trimmedCost = costInput.trim();
    if (!trimmedCost || parseStrictNumber(trimmedCost) === 0) {
      // 清除持仓：串行「读→改→写」
      try {
        const result = await mutateWatchlist((fresh) => {
          const groupList = [...(fresh[targetGroup!] || [])];
          const idx = this.locateInstanceIndex(groupList, targetSymbol!, JSON.stringify(currentItem), preItemIndex);
          if (idx === -1) return undefined;
          const updated = { ...groupList[idx]! };
          delete updated.cost;
          delete updated.shares;
          groupList[idx] = updated;
          return { ...fresh, [targetGroup!]: groupList };
        });
        if (result === undefined) {
          void vscode.window.showWarningMessage(maskNumbers(`未在分组【${targetGroup}】中找到标的 【${targetSymbol}】`));
          return;
        }
        this.rebuildTree(result);
        SettingsWebviewPanel.syncSettings();
        showInfoMessage(maskNumbers(`已清除【${targetName}】的持仓信息`));
      } catch (err: unknown) {
        this.showError(`清除持仓失败: ${(err as Error)?.message || String(err)}`);
      }
      return;
    }

    const costVal = parseStrictNumber(trimmedCost) ?? NaN;
    if (!Number.isFinite(costVal) || costVal <= 0) return;

    const sharesInput = await vscode.window.showInputBox({
      title: maskNumbers(`设置持仓数量 - 【${targetName} (${targetSymbol})】`),
      prompt: `请输入持仓数量 / 股数 / 币数`,
      value: isMasked() ? "" : (initialShares || "100"),
      validateInput: (v) => {
        const trimmed = v.trim();
        if (!trimmed) return "持仓数量不能为空";
        const num = parseStrictNumber(trimmed) ?? NaN;
        if (!Number.isFinite(num) || num <= 0) return "持仓数量必须为大于 0 的有效数字";
        return null;
      },
    });

    if (sharesInput === undefined || this.bossAbort()) return;

    const sharesVal = parseStrictNumber(sharesInput.trim()) ?? NaN;
    if (!Number.isFinite(sharesVal) || sharesVal <= 0) return;

    // 设置持仓：串行「读→改→写」
    try {
      const result = await mutateWatchlist((fresh) => {
        const groupList = [...(fresh[targetGroup!] || [])];
        const idx = this.locateInstanceIndex(groupList, targetSymbol!, JSON.stringify(currentItem), preItemIndex);
        if (idx === -1) return undefined;
        groupList[idx] = { ...groupList[idx]!, cost: costVal, shares: sharesVal };
        return { ...fresh, [targetGroup!]: groupList };
      });
      if (result === undefined) {
        void vscode.window.showWarningMessage(maskNumbers(`未在分组【${targetGroup}】中找到标的 【${targetSymbol}】`));
        return;
      }
      this.rebuildTree(result);
      SettingsWebviewPanel.syncSettings();
      showInfoMessage(
        maskNumbers(`✅ 已设置【${targetName}】持仓：${sharesVal} 股/份，成本价 ${costVal}`)
      );
    } catch (err: unknown) {
      this.showError(`保存持仓失败: ${(err as Error)?.message || String(err)}`);
    }
  }

  /**
   * 一键添加核心大盘指数到自选列表 (F2: Core Indices)
   */
  public async addCommonIndices(): Promise<void> {
    // 脱敏守卫统一口径（§5.4）：老板键与简洁展示模式任一激活都静默拒绝，
    // 与 addItem 等入口一致，不因写入的是公开指数代码而放行。
    if (isMasked()) {
      logger.info("专注/简洁展示模式激活期间拒绝添加大盘指数（模块级脱敏守卫）");
      return;
    }

    const COMMON_INDICES: Array<{
      group: string;
      symbol: string;
      name: string;
      type: AssetType;
    }> = [
      { group: SECTION_DEFAULT_GROUP_NAMES.aShare, symbol: "sh000001", name: "上证指数", type: "A_SHARE" },
      { group: SECTION_DEFAULT_GROUP_NAMES.aShare, symbol: "sz399001", name: "深证成指", type: "A_SHARE" },
      { group: SECTION_DEFAULT_GROUP_NAMES.aShare, symbol: "sz399006", name: "创业板指", type: "A_SHARE" },
      { group: SECTION_DEFAULT_GROUP_NAMES.hkStock, symbol: "hkHSI", name: "恒生指数", type: "HK_STOCK" },
      { group: SECTION_DEFAULT_GROUP_NAMES.hkStock, symbol: "hkHSTECH", name: "恒生科技", type: "HK_STOCK" },
      { group: SECTION_DEFAULT_GROUP_NAMES.usStock, symbol: "us.IXIC", name: "纳斯达克", type: "US_STOCK" },
      { group: SECTION_DEFAULT_GROUP_NAMES.usStock, symbol: "us.INX", name: "标普500", type: "US_STOCK" },
      { group: SECTION_DEFAULT_GROUP_NAMES.usStock, symbol: "us.DJI", name: "道琼斯", type: "US_STOCK" },
      { group: SECTION_DEFAULT_GROUP_NAMES.binance, symbol: "BTCUSDT", name: "比特币", type: "CRYPTO" },
    ];

    // 串行「读→改→写」共享链（M-5）：以磁盘现值为基准追加，杜绝旧快照整幅写回
    let addedCount = 0;
    try {
      const updated = await mutateWatchlist((fresh) => {
        const watchlist: WatchlistConfig = {};
        for (const [k, v] of Object.entries(fresh)) {
          watchlist[k] = [...(v || [])];
        }

        addedCount = 0;
        for (const item of COMMON_INDICES) {
          const list = watchlist[item.group] || [];
          const exists = list.some(
            (it) => normalizeSymbolKey(it.symbol) === normalizeSymbolKey(item.symbol)
          );
          if (!exists) {
            list.push({
              symbol: item.symbol,
              name: item.name,
              type: item.type,
            });
            watchlist[item.group] = list;
            addedCount++;
          }
        }
        return addedCount === 0 ? undefined : watchlist;
      });

      if (!updated || addedCount === 0) {
        showInfoMessage("常用大盘指数已全部在自选列表中，无需重复添加");
        return;
      }

      this.rebuildTree(updated);
      SettingsWebviewPanel.syncSettings();
      try {
        if (this.refresh) {
          await this.refresh(true, updated);
        } else {
          await vscode.commands.executeCommand("marketlens.refresh");
        }
      } catch (err) {
        logger.debug("[addCommonIndices] refresh command failed", err);
      }
      showInfoMessage(
        `✅ 已成功添加 ${addedCount} 只常用大盘指数到自选看板！`
      );
    } catch (err: unknown) {
      this.showError(`添加大盘指数失败: ${(err as Error)?.message || String(err)}`);
    }
  }

  /**
   * 逐标的的底部轮播开关已不再生效：组内全部标的均参与轮播（见 extractStatusBarQuotes）。
   * 命令 ID 与菜单入口作为已发布公开契约保留，执行时明确告知用户，避免「点了没反应」。
   */
  public async toggleStatusBarItem(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝修改状态栏显示（模块级脱敏守卫）");
      return;
    }

    showInfoMessage(
      "底部状态栏轮播现在按分组生效：只要该板块开启轮播且未休市，组内全部标的都会参与，无需逐个开关。"
    );
  }

  /**
   * 设置标的展示简称 / 别名 (T1-3)
   */
  public async setAlias(node?: StockItem): Promise<void> {
    if (!canOpenPrompt(this.hasNodeTarget(node))) {
      logger.info("专注/简洁展示模式激活期间拒绝修改标的别名（模块级脱敏守卫）");
      return;
    }

    let targetGroup: string | undefined;
    let targetSymbol: string | undefined;
    let currentAlias: string | undefined;
    let currentName: string | undefined;

    let targetIndex: number | undefined;
    if (this.hasNodeTarget(node)) {
      targetGroup = node!.groupName;
      targetSymbol = node!.confSymbol || node!.item?.symbol || node!.item?.id;
      currentAlias = node!.alias;
      currentName = node!.item ? resolveItemDisplayName(node!.confName, node!.confSymbol, node!.item) : (node!.confName || targetSymbol);
    } else {
      const cfg = readConfig();
      const allItems: Array<{ label: string; description: string; group: string; symbol: string; alias?: string | undefined; name: string; index: number }> = [];
      for (const [grp, items] of Object.entries(cfg.watchlist || {})) {
        (items ?? []).forEach((it, index) => {
          if (!it?.symbol) return;
          allItems.push({
            label: it.alias || it.name || it.symbol,
            description: `分组: ${grp} · 代码: ${it.symbol}${it.alias ? ` · 别名: ${it.alias}` : ""}`,
            group: grp, symbol: it.symbol, alias: it.alias, name: it.name || it.symbol, index,
          });
        });
      }
      if (allItems.length === 0) {
        showInfoMessage("自选列表为空，无法设置。");
        return;
      }
      const picked = await vscode.window.showQuickPick(allItems, { placeHolder: "选择要设置展示简称 / 别名的标的" });
      if (!picked || this.bossAbort()) return;
      targetGroup = picked.group;
      targetSymbol = picked.symbol;
      currentAlias = picked.alias;
      currentName = picked.name;
      targetIndex = picked.index;
    }
    if (!targetGroup || !targetSymbol) return;
    const resolvedIndex = await this.resolveInstanceIndex(targetGroup, targetSymbol, targetIndex);
    if (resolvedIndex === undefined) return;
    const signatureItem = readWatchlistFresh()[targetGroup]?.[resolvedIndex];
    const signature = signatureItem ? JSON.stringify(signatureItem) : undefined;
    if (currentAlias === undefined && signatureItem?.alias) currentAlias = signatureItem.alias;

    const masked = isMasked();
    const input = await vscode.window.showInputBox({
      title: maskNumbers(`设置标的展示简称 / 别名: 【${currentName} (${targetSymbol})】`),
      prompt: masked
        ? "当前显示模式下不预填现有别名；输入新别名即可修改，留空表示不修改"
        : "输入要在侧边栏和状态栏优先展示的简短别名（如“茅台”、“红利低波”）；留空清空别名并恢复默认",
      value: masked ? "" : currentAlias || "",
      placeHolder: "例如：茅台",
      validateInput: (value) => {
        const trimmed = value.trim();
        if (trimmed.length > 24) {
          return "别名过长（最多 24 个字符）";
        }
        return null;
      },
    });

    if (input === undefined || this.bossAbort()) return;

    const trimmed = input.trim();
    // 脱敏态不预填真实别名，留空只能解释为「不修改」：按常规语义清空会直接抹掉用户数据
    if (masked && !trimmed) return;

    // 串行「读→改→写」共享链（M-5）：InputBox 交互窗口可能很长，必须在链内以磁盘现值为基准
    // 定位并修改，杜绝旧快照把交互期间的并发落盘（如面板改持仓）整幅覆盖（P1-1 lost update）。
    const grp = targetGroup;
    const sym = targetSymbol;
    try {
      const updated = await mutateWatchlist((fresh) => {
        const next = { ...fresh };
        const list = next[grp] ? [...next[grp]!] : [];
        const idx = this.locateInstanceIndex(list, sym!, signature, resolvedIndex);
        if (idx === -1) return undefined;

        const currentItem = list[idx]!;
        if (trimmed) {
          list[idx] = { ...currentItem, alias: trimmed };
        } else {
          const cloned = { ...currentItem };
          delete cloned.alias;
          list[idx] = cloned;
        }
        next[grp] = list;
        return next;
      });

      if (!updated) return;

      this.rebuildTree(updated);
      SettingsWebviewPanel.syncSettings();

      const tip = trimmed ? `已设置别名为 “${trimmed}”` : "已清空别名并恢复默认";
      emitStatusMessage(maskNumbers(`$(check) ${sym} ${tip}`), 3000);
    } catch (err: unknown) {
      this.showError(`设置别名失败: ${(err as Error)?.message || String(err)}`);
    }
  }
}
