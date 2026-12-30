// src/commands/index.ts
import * as vscode from "vscode";
import { RefreshScheduler } from "../scheduler.ts";
import { WatchlistOps } from "../watchlistOps.ts";
import { StatusBar } from "../ui/statusBar.ts";
import { WatchlistProvider, GroupItem, StockItem } from "../ui/watchlistProvider.ts";
import { SettingsWebviewPanel } from "../ui/settingsWebview.ts";
import { MarketPanoramaWebviewPanel } from "../ui/panoramaWebview.ts";
import { showPortfolioHud, setPortfolioHudContentProvider } from "../ui/portfolioHud.ts";
import { readConfig, SECTION_DEFAULT_GROUP_NAMES } from "../utils/config.ts";
import type { MarketSection } from "../types/index.ts";
import {
  formatPortfolioAmount,
  formatFxSourceNote,
  formatFxDetailNote,
  deriveTodayProfitRate,
  deriveTotalProfitRate,
  type PortfolioSummary,
} from "../utils/portfolio.ts";
import { logger } from "../utils/logger.ts";
import { resolveMaskToggle } from "../utils/maskState.ts";
import { blockNodeCommand, emitStatusMessage, isMasked, maskIfNeeded, maskNumbers, showInfoMessage } from "../utils/feedback.ts";
import { checkAndTriggerIpoReminder } from "../services/ipoService.ts";

export interface CommandServices {
  scheduler: RefreshScheduler;
  watchlistOps: WatchlistOps;
  statusBar: StatusBar;
  treeProvider: WatchlistProvider;
  alertHistoryProvider?: { refresh(): void };
}

export function registerCommands(
  context: vscode.ExtensionContext,
  services: CommandServices
): void {
  const { scheduler, watchlistOps, statusBar, treeProvider, alertHistoryProvider } = services;

  /**
   * 解除老板键（专注模式）隐身状态
   *
   * 语义约定：用户在专注模式激活期间主动表达「我要看行情」的显式操作，
   * 即构成专注模式的自然出口（与重新打开自选看板同源）。
   *
   * @param reason 触发原因，仅写入 OutputChannel 日志用于审计，不产生任何 UI 回显
   * @returns 本次调用是否实际执行了解除动作（幂等：非激活态直接返回 false）
   */
  const exitBossKey = (reason: string): boolean => {
    if (!statusBar.isBossKeyActive()) {
      return false;
    }
    statusBar.toggleBossKey(false);
    treeProvider.setBossKey(false);
    alertHistoryProvider?.refresh();
    logger.info(`检测到${reason}，已自动退出专注模式`);
    return true;
  };

  /**
   * 持仓总账 HUD 的唯一内容构造器：Alt+P 打开与后台在线汇率到位后的原地刷新共用，
   * 避免两处各自拼装造成文案、盈亏率口径或汇率来源漂移。
   */
  const closeSensitiveSurfaces = (): void => {
    SettingsWebviewPanel.currentPanel?.dispose();
    MarketPanoramaWebviewPanel.currentPanel?.dispose();
    void Promise.resolve(vscode.commands.executeCommand("workbench.action.closeQuickOpen")).catch(() => undefined);
  };
  const hasNodeTarget = (node?: StockItem): boolean =>
    Boolean(node && (node.confSymbol || node.item?.symbol || node.item?.id));
  // 旧实现在这里缓存「上次快捷键写入值」并长期沿用：设置面板 / 导入备份 / 恢复默认改过
  // colorNeutral 后缓存变陈旧，下一次按键把旧值再写一遍（观感：按了没反应，要按两次）。
  // 串行链保证上一笔落盘完成后才进入下一笔，直接以磁盘现值为准即可，无需旁路缓存。
  let colorNeutralToggleChain: Promise<void> = Promise.resolve();

  const buildPortfolioHudItems = (summary: PortfolioSummary): vscode.QuickPickItem[] => {
    const bSym = summary.base === "CNY" ? "¥" : "$";
    const items: vscode.QuickPickItem[] = [];

    if (summary.holdingsCount === 0) {
      items.push({
        label: "暂无有效持仓",
        description: "在自选标的右键菜单中录入「成本价 + 持股数量」后即可汇总总账",
      });
      return items;
    }

    const tSign = summary.total.todayProfit >= 0 ? "+" : "-";
    const todayRate = deriveTodayProfitRate(summary.total);
    const fSign = summary.total.totalProfit >= 0 ? "+" : "-";
    const totalRate = deriveTotalProfitRate(summary.total);
    items.push({
      label: `$(briefcase) 总资产: ${bSym}${formatPortfolioAmount(summary.total.marketVal)}`,
      description: `${summary.holdingsCount} 只持仓 · 基准 ${summary.base}`,
    });
    items.push({
      label: `今日盈亏: ${tSign}${bSym}${formatPortfolioAmount(summary.total.todayProfit)} (${tSign === "+" ? "+" : "-"}${Math.abs(todayRate).toFixed(2)}%)`,
    });
    items.push({
      label: `累计浮盈: ${fSign}${bSym}${formatPortfolioAmount(summary.total.totalProfit)} (${fSign === "+" ? "+" : "-"}${Math.abs(totalRate).toFixed(2)}%)`,
    });
    for (const sec of Object.keys(summary.bySection) as MarketSection[]) {
      const bucket = summary.bySection[sec];
      if (!bucket || bucket.count === 0) continue;
      const share = summary.total.marketVal > 0 ? (bucket.marketVal / summary.total.marketVal) * 100 : 0;
      const sSign = bucket.todayProfit >= 0 ? "+" : "-";
      items.push({
        label: `$(folder) ${SECTION_DEFAULT_GROUP_NAMES[sec]}  ${bSym}${formatPortfolioAmount(bucket.marketVal)} (${share.toFixed(1)}%)`,
        description: `今日 ${sSign}${bSym}${formatPortfolioAmount(bucket.todayProfit)} · ${bucket.count} 只`,
      });
    }
    items.push({
      label: `$(info) 汇率：${formatFxSourceNote(summary.fx)}（${formatFxDetailNote(summary.fx)}）`,
    });
    return items;
  };

  // 在线汇率是后台 fire-and-forget 拉取，常在 HUD 打开之后才到位。
  // 注册重建器后 scheduler 能原地刷新浮窗，用户不必关掉重开才能看到实时牌价。
  setPortfolioHudContentProvider(() =>
    buildPortfolioHudItems(scheduler.getPortfolioSnapshot())
  );

  context.subscriptions.push(
    // 打开设置界面（专属 Webview 控制台面板）
    vscode.commands.registerCommand("marketlens.openSettings", () => {
      // 脱敏守卫：设置面板会完整列出用户的自选标的名称、持仓与预警规则，
      // 此刻打开等同于自曝关注范围。判定必须走 feedback.isMasked()——与 showLogs
      // 同一谓词；只看老板键会让「简洁展示模式」下的命令面板成为漏网入口。
      // 静默拒绝，不解除隐身、不弹任何提示（后者会把真实行情一并带回）。
      if (isMasked()) {
        logger.info("脱敏模式激活期间拒绝打开设置面板（打码守卫已生效）");
        return;
      }
      const extVersion = context.extension?.packageJSON?.version;
      SettingsWebviewPanel.createOrShow(context.extensionUri, extVersion);
    }),

    // 打开市场全景行情中心（大盘情绪与板块热力 Webview）
    vscode.commands.registerCommand("marketlens.showMarketPanorama", () => {
      // 同 openSettings：全景面板铺满真实板块名与涨跌幅，简洁展示模式下打开同样自曝
      if (isMasked()) {
        logger.info("脱敏模式激活期间拒绝打开行情中心（打码守卫已生效）");
        return;
      }
      MarketPanoramaWebviewPanel.createOrShow(context.extensionUri);
    }),


    // 全量刷新（手动点击无论是否闭市都重新获取最新收盘/盘中数据）
    vscode.commands.registerCommand("marketlens.refresh", () => {
      void scheduler.refresh(true).catch((err) => {
        logger.error("手动全量刷新异常", err);
      });
    }),

    // 分类刷新（分组节点 inline 按钮）
    vscode.commands.registerCommand(
      "marketlens.refreshGroup",
      async (group: GroupItem) => {
        if (group) {
          await scheduler.refreshGroup(group);
        }
      }
    ),

    // 全部展开（视图标题栏按钮，与 VS Code 内置的「全部折叠」配对）
    vscode.commands.registerCommand("marketlens.expandAllGroups", () => {
      treeProvider.expandAllGroups();
    }),

    // 分组排序方式（分组节点 inline 按钮及右键菜单）
    vscode.commands.registerCommand(
      "marketlens.sortGroup",
      async (group?: GroupItem) => {
        // 守卫必须覆盖带节点入口：右键/inline 触发时同样不得在老板键激活期弹出含真实分组名的 QuickPick
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, Boolean(group?.groupName))) {
          logger.info("专注/简洁展示模式激活期间拒绝设置分组排序（老板键/打码守卫已生效）");
          return;
        }
        let targetGroup = group?.groupName;
        if (!targetGroup) {
          const groups = treeProvider.getGroups();
          if (groups.length === 0) {
            showInfoMessage("当前没有可排序的自选分组");
            return;
          }
          const pick = await vscode.window.showQuickPick(
            groups.map((g) => ({
              label: `$(folder) ${g.groupName}`,
              groupName: g.groupName,
              description: `当前模式: ${formatSortModeLabel(treeProvider.getGroupSortMode(g.groupName))}`,
            })),
            { title: "选择要设置排序的分组", placeHolder: "请选择一个自选分组" }
          );
          if (!pick || isMasked()) return;
          targetGroup = pick.groupName;
        }

        const currentMode = treeProvider.getGroupSortMode(targetGroup);

        interface SortQuickPickItem extends vscode.QuickPickItem {
          mode: import("../types").GroupSortMode;
        }

        const items: SortQuickPickItem[] = [
          {
            label: "$(three-bars) 默认顺序",
            description: "手动排列，支持拖拽与上下移动调整",
            ...(currentMode === "default" ? { detail: "✓ 当前生效" } : {}),
            mode: "default",
          },
          {
            label: "$(graph-line) 按涨幅排序",
            description: "涨跌幅从高到低 (涨幅优先)",
            ...(currentMode === "changeDesc" ? { detail: "✓ 当前生效" } : {}),
            mode: "changeDesc",
          },
          {
            label: "$(graph) 按跌幅排序",
            description: "涨跌幅从低到高 (跌幅优先)",
            ...(currentMode === "changeAsc" ? { detail: "✓ 当前生效" } : {}),
            mode: "changeAsc",
          },
          {
            label: "$(symbol-string) 按名称排序",
            description: "按股票名称拼音排序",
            ...(currentMode === "nameAsc" ? { detail: "✓ 当前生效" } : {}),
            mode: "nameAsc",
          },
          {
            label: "$(symbol-number) 按现价排序",
            description: "按当前价格从高到低",
            ...(currentMode === "priceDesc" ? { detail: "✓ 当前生效" } : {}),
            mode: "priceDesc",
          },
        ];

        const selected = await vscode.window.showQuickPick(items, {
          title: "选择自选股排序方式",
          placeHolder: maskNumbers(`当前分组：${targetGroup}`),
        });

        if (selected && !statusBar.isBossKeyActive() && selected.mode !== currentMode) {
          treeProvider.setGroupSortMode(targetGroup, selected.mode);
          emitStatusMessage(
            `【${targetGroup}】已切换为：${selected.label.replace(/\$\([a-z0-9-]+\)\s*/, "")}`,
            2500
          );
        }
      }
    ),

    // 老板键 — 一键隐藏 / 恢复（侧边栏、状态栏、设置窗口联动）
    vscode.commands.registerCommand("marketlens.toggleBossKey", async () => {
      const isHidden = statusBar.toggleBossKey();

      if (isHidden) {
        // 1. 树视图打码与设置面板关闭必须先行（M-1）：同步调用提前到任何 await 之前，
        //    消除 closeSidebar 让出事件循环期间真实自选数据短暂暴露的时序窗口
        treeProvider.setBossKey(true);
        alertHistoryProvider?.refresh();
        closeSensitiveSurfaces();

        // 2. 关闭左侧侧边栏（如果处于开启状态）
        try {
          await vscode.commands.executeCommand("workbench.action.closeSidebar");
        } catch (err) {
          logger.debug("[toggleBossKey] closeSidebar failed", err);
        }

        // 4. 专注模式已激活：此处必须保持完全静默。
        // `vscode.window.setStatusBarMessage` 独立于 StatusBar.barItem.hide()，
        // 行情条虽已隐藏，但「已隐蔽」这类临时消息仍会在状态栏区域闪现，
        // 直接瓦解老板键的隐身初衷，故改为仅写入 OutputChannel 日志。
        logger.info("老板键已激活：自选看板、状态栏与设置面板均已隐蔽");
      } else {
        // 1. 恢复自选树视图原配置（解除老板键状态）
        treeProvider.setBossKey(false);
        const config = readConfig();
        treeProvider.setMaskMode(config.maskMode);
        alertHistoryProvider?.refresh();

        // 2. 重新唤醒并展开左侧自选侧边栏
        try {
          await vscode.commands.executeCommand("workbench.view.extension.marketlens-container");
        } catch (err) {
          logger.debug("[toggleBossKey] open container failed", err);
        }

        // 3. 底部状态提示（此时已退出专注模式，回显安全）
        emitStatusMessage("$(eye) MarketLens 行情已恢复", 3000);
      }
    }),

    // 伪装摸鱼模式开关
    vscode.commands.registerCommand("marketlens.toggleMask", async () => {
      // P2-2：决议输入取内存单一真相（statusBar），不读可能滞后一个防抖周期的磁盘快照；
      // 连续两次 Alt+K 时 readConfig() 仍会返回上一次落盘值，导致决议反向。
      const plan = resolveMaskToggle(statusBar.isBossKeyActive(), statusBar.isMaskModeActive());

      // 老板键激活期间 maskMode 被一票否决（见 isDisplayMasked）：若照常翻转并落盘，
      // 界面不会有任何变化，只会造成「配置已改、观感未变」的静默失效。
      // 按 resolveMaskToggle 的语义约定，先解除专注模式，使操作结果与用户意图一致。
      const exitedBossKey = plan.exitBossKey && exitBossKey("专注模式激活期间切换简洁展示模式");

      if (plan.requiresConfigWrite) {
        try {
          await vscode.workspace
            .getConfiguration("marketlens")
            .update("maskMode", plan.nextMaskMode, vscode.ConfigurationTarget.Global);
        } catch (err) {
          // 落盘失败不阻断内存侧脱敏同步：隐私防线内存先行，磁盘下一轮变更再追平
          logger.warn("[toggleMask] maskMode 落盘失败，内存侧仍按决议同步", err);
        }
      }

      // P2-2：配置变更事件走 50ms 防抖，落盘后立即把决议结果同步到内存单一写入口，
      // 消除「磁盘已改、statusBar / treeProvider 仍旧」的空窗 —— 该窗口内
      // isMasked() / canOpenPrompt() / 备份导出守卫都会读到过期的脱敏状态。
      statusBar.setMaskMode(plan.nextMaskMode);
      treeProvider.setMaskMode(plan.nextMaskMode);
      alertHistoryProvider?.refresh();
      if (plan.nextMaskMode) closeSensitiveSurfaces();

      emitStatusMessage(
        exitedBossKey
          ? "$(eye) MarketLens 已退出专注模式 (伪装摸鱼模式已关闭)"
          : plan.nextMaskMode
            ? "$(git-branch) MarketLens: 伪装摸鱼模式已开启"
            : "$(eye) MarketLens: 伪装摸鱼模式已关闭",
        2500
      );
    }),

    // 颜色脱敏开关
    vscode.commands.registerCommand("marketlens.toggleColorNeutral", async () => {
      if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, false)) return;
      // 链尾先 .catch 再挂任务：上一环若意外 reject（如状态栏回显抛错）不得毒化后续全部切换
      colorNeutralToggleChain = colorNeutralToggleChain.catch(() => undefined).then(async () => {
        const next = !readConfig().colorNeutral;
        try {
          await vscode.workspace.getConfiguration("marketlens")
            .update("colorNeutral", next, vscode.ConfigurationTarget.Global);
        } catch (err: unknown) {
          if (!statusBar.isBossKeyActive()) {
            void vscode.window.showErrorMessage(maskNumbers(`切换颜色脱敏失败: ${(err as Error)?.message || String(err)}`));
          }
          return;
        }
        emitStatusMessage(
          next ? "$(paintcan) MarketLens: 颜色脱敏已开启 (无红绿视觉刺激)" : "$(paintcan) MarketLens: 颜色脱敏已关闭 (恢复红绿涨跌)",
          2500
        );
      });
      await colorNeutralToggleChain;
    }),

    // 自定义快捷键
    vscode.commands.registerCommand("marketlens.openKeybindings", async () => {
      await vscode.commands.executeCommand(
        "workbench.action.openGlobalKeybindings",
        "marketlens"
      );
    }),

    // 添加自选（带实时严格校验）
    vscode.commands.registerCommand("marketlens.addItem", async () => {
      if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, false)) {
        logger.info("专注/简洁展示模式激活期间拒绝添加自选标的（老板键/打码守卫已生效）");
        return;
      }
      await watchlistOps.addItem();
    }),

    // 置顶标的（点击图钉图标或命令触发）
    vscode.commands.registerCommand(
      "marketlens.pinToTop",
      async (node?: StockItem) => {
        // 老板键激活期间一票否决；简洁展示模式下仅在无 node 分支（命令面板触发会弹出含真实名称+代码的 QuickPick）时静默拒绝。
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝置顶标的（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.pinToTop(node);
      }
    ),

    // 删除自选（点击垃圾桶图标或命令触发）
    vscode.commands.registerCommand(
      "marketlens.removeItem",
      async (node?: StockItem) => {
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝删除自选（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.removeItem(node);
      }
    ),

    // 恢复出厂默认设置
    vscode.commands.registerCommand("marketlens.restoreDefaults", async () => {
      await SettingsWebviewPanel.restoreDefaults();
    }),

    // 一键清空自选
    vscode.commands.registerCommand("marketlens.clearWatchlist", async () => {
      await SettingsWebviewPanel.clearWatchlist();
    }),

    // 导出配置备份（JSON 文件）
    vscode.commands.registerCommand("marketlens.exportSettings", async () => {
      await SettingsWebviewPanel.exportSettings(context.globalState);
    }),

    // 导入配置恢复（JSON 文件）
    vscode.commands.registerCommand("marketlens.importSettings", async () => {
      await SettingsWebviewPanel.importSettings(context.globalState);
    }),

    // 设置价格预警（右键菜单或命令面板触发）
    vscode.commands.registerCommand(
      "marketlens.setAlert",
      async (node?: StockItem) => {
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝设置预警（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.setAlert(node);
      }
    ),

    // 设置持仓成本与数量 (F1: Cost & PnL)
    vscode.commands.registerCommand(
      "marketlens.setHolding",
      async (node?: StockItem) => {
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝设置持仓（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.setHolding(node);
      }
    ),

    // 切换标的是否在底部状态栏轮播展示 (T1-4)
    vscode.commands.registerCommand(
      "marketlens.toggleStatusBarItem",
      async (node?: StockItem) => {
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝修改状态栏轮播（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.toggleStatusBarItem(node);
      }
    ),

    // 设置标的展示简称 / 别名 (T1-3)
    vscode.commands.registerCommand(
      "marketlens.setAlias",
      async (node?: StockItem) => {
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, hasNodeTarget(node))) {
          logger.info("专注/简洁展示模式激活期间拒绝修改标的别名（老板键/打码守卫已生效）");
          return;
        }
        await watchlistOps.setAlias(node);
      }
    ),

    // 一键添加常用核心大盘指数 (F2: Core Indices)
    vscode.commands.registerCommand(
      "marketlens.addCommonIndices",
      async () => {
        if (isMasked()) {
          logger.info("专注/简洁展示模式激活期间拒绝添加大盘指数（脱敏守卫已生效）");
          return;
        }
        await watchlistOps.addCommonIndices();
      }
    ),

    // 查看运行日志（OutputChannel）
    vscode.commands.registerCommand("marketlens.showLogs", () => {
      // 脱敏守卫：诊断日志中包含真实标的代码与行情数值（服务请求/预警记录），
      // 老板键（专注模式）或简洁展示模式任一激活期间打开都等同于自曝关注范围。
      // 与 openSettings 保持同一策略——失败安全地拒绝，而非先解除隐身
      // （后者会把侧边栏与状态栏的真实行情一并带回，隐蔽性反而更差）。
      // 判定必须走 feedback.isMasked()：与设置面板 webview 入口同一谓词，
      // 只看老板键会让命令面板成为「简洁展示模式」下的漏网入口。
      if (isMasked()) {
        logger.info("脱敏模式激活期间拒绝打开运行日志（打码守卫已生效）");
        return;
      }
      logger.show();
    }),

    // 持仓总资产总账浮窗（Alt+P）：即时快照 QuickPick HUD，ESC 关闭，无任何持久资源
    vscode.commands.registerCommand("marketlens.showPortfolioSummary", () => {
      // 脱敏守卫：总账浮窗是全账户真实财务数据的集中暴露点（总资产/盈亏/板块分布），
      // 老板键或简洁展示模式激活期间打开等同于自曝，与 showLogs 同策略静默拒绝。
      if (isMasked()) {
        logger.info("脱敏模式激活期间拒绝打开持仓总账浮窗（打码守卫已生效）");
        return;
      }
      // 经可持有句柄的 HUD 出口展示：脱敏状态激活时 StatusBar 能主动关闭浮窗。
      // 旧实现用 showQuickPick()（无句柄），老板键按下后全账户真实财务数据会一直挂在屏幕上。
      showPortfolioHud(buildPortfolioHudItems(scheduler.getPortfolioSnapshot()));
    }),

    // 复制标的代码 / 合约地址（支持 Tooltip 卡片一键复制链接与右键菜单统一复用）
    vscode.commands.registerCommand(
      "marketlens.copyCode",
      async (target?: string | StockItem) => {
        // 剪贴板写入本身就是真实数据出口：老板键激活期一律静默拒绝，与其他节点命令同一守卫口径
        if (blockNodeCommand(statusBar.isBossKeyActive(), readConfig().maskMode, Boolean(target && typeof target === "object"))) {
          logger.info("脱敏模式激活期间拒绝复制标的代码（老板键/打码守卫已生效）");
          return;
        }
        let textToCopy = "";
        let label = "标的代码";

        if (typeof target === "string") {
          textToCopy = target.trim();
          if (textToCopy.startsWith("0x") || textToCopy.length > 30) {
            label = "合约地址";
          }
        } else if (target && typeof target === "object") {
          // 右键菜单传入 StockItem
          const isAlpha =
            target.item?.type === "ALPHA_TOKEN" ||
            target.item?.type === "BSC_TOKEN";
          if (isAlpha) {
            textToCopy = target.item?.id || target.confSymbol || "";
            label = "合约地址";
          } else {
            textToCopy = target.item?.symbol || target.confSymbol || "";
            label = "标的代码";
          }
        }

        if (!textToCopy) {
          return;
        }

        await vscode.env.clipboard.writeText(textToCopy);
        // 剪贴板内容本身按用户意图写入，但回显文案在脱敏态下必须收敛，
        // 否则状态栏会替用户把真实代码 / 合约地址念出来。
        emitStatusMessage(`$(clippy) 已复制${label}: ${maskIfNeeded(textToCopy)}`, 2500);

        // 1. 立即触发树视图轻量变更，使 VS Code 主动销毁/收起当前的 Hover 浮层，彻底根除停留的蓝色 focus 边框
        try {
          treeProvider.notifyChange();
        } catch (err) {
          logger.debug("[copyCode] notifyChange failed", err);
        }

        // 2. 转移焦点至自选侧边栏，确保焦点回归正常上下文
        try {
          await vscode.commands.executeCommand("marketlens.watchlist.focus");
        } catch (err) {
          logger.debug("[copyCode] focus watchlist failed", err);
        }
      }
    ),

    // 查看今日打新与申购日历
    vscode.commands.registerCommand("marketlens.checkTodayIpo", async () => {
      if (isMasked()) {
        logger.info("专注/简洁展示模式激活期间拒绝查看今日申购（脱敏守卫已生效）");
        return;
      }
      await checkAndTriggerIpoReminder(
        context.globalState,
        () => isMasked(),
        true
      );
    }),

    // 查看今日预警触发记录
    vscode.commands.registerCommand("marketlens.showTodayAlerts", async () => {
      if (isMasked()) {
        logger.info("脱敏模式激活期间拒绝查看今日预警记录（打码守卫已生效）");
        return;
      }
      const entries = scheduler.alertManager.getTodayAlertHistory();
      if (entries.length === 0) {
        showInfoMessage("今日暂无预警触发记录");
        return;
      }
      const { formatAlertHistoryEntry } = await import("../services/alertManager.ts");
      if (isMasked()) return;
      const items = entries.map((e) => {
        const { timeStr, typeLabel, valText } = formatAlertHistoryEntry(e);
        return {
          label: `$(bell) [${timeStr}] [${typeLabel}] ${e.name} (${e.symbol})`,
          description: valText,
        };
      });
      await vscode.window.showQuickPick(items, {
        placeHolder: `今日共触发 ${entries.length} 条预警（按时间倒序）`,
      });
    })
  );
}

function formatSortModeLabel(mode: import("../types").GroupSortMode): string {
  switch (mode) {
    case "changeDesc":
      return "按涨幅从高到低";
    case "changeAsc":
      return "按跌幅从低到高";
    case "nameAsc":
      return "按名称拼音排序";
    case "priceDesc":
      return "按现价从高到低";
    default:
      return "默认顺序 (手动排列)";
  }
}

