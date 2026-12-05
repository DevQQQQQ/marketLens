// src/ui/alertHistoryProvider.ts
import * as vscode from "vscode";
import { formatAlertHistoryEntry, type AlertHistoryEntry } from "../services/alertManager.ts";
import { isMasked } from "../utils/feedback.ts";
import { escapeMarkdownInline, toMarkdownCodeSpan } from "../utils/symbolHelper.ts";

/**
 * 今日预警历史常驻侧边栏树视图提供器。
 * 严格遵循脱敏一票否决原则：老板键或简洁展示模式激活时清空展示，不泄露任何标的与阈值信息。
 */
export class AlertHistoryProvider implements vscode.TreeDataProvider<vscode.TreeItem>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<vscode.TreeItem | undefined | void>();
  public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  private readonly getHistory: () => AlertHistoryEntry[];
  private readonly checkMasked: () => boolean;

  constructor(
    getHistory: () => AlertHistoryEntry[],
    checkMasked: () => boolean = isMasked
  ) {
    this.getHistory = getHistory;
    this.checkMasked = checkMasked;
  }

  public refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  public getTreeItem(element: vscode.TreeItem): vscode.TreeItem {
    return element;
  }

  public getChildren(element?: vscode.TreeItem): vscode.TreeItem[] {
    if (element) {
      return [];
    }
    if (this.checkMasked()) {
      return [];
    }

    const entries = this.getHistory();
    if (entries.length === 0) {
      const emptyItem = new vscode.TreeItem(
        "今日暂无预警触发记录",
        vscode.TreeItemCollapsibleState.None
      );
      emptyItem.iconPath = new vscode.ThemeIcon("bell-slash");
      emptyItem.contextValue = "marketlensAlertEmpty";
      return [emptyItem];
    }

    return entries.map((entry) => this.buildEntryItem(entry));
  }

  private buildEntryItem(entry: AlertHistoryEntry): vscode.TreeItem {
    const { timeStr, typeLabel, valText } = formatAlertHistoryEntry(entry);
    const item = new vscode.TreeItem(
      `[${timeStr}] [${typeLabel}] ${entry.name} (${entry.symbol})`,
      vscode.TreeItemCollapsibleState.None
    );
    item.description = valText;
    item.contextValue = "marketlensAlertHistoryItem";

    const isNegativeRapid = entry.type === "rapidMove" && entry.currentValue < 0;
    const isWarningType = entry.type === "limitUpBroken" || entry.type === "below" || isNegativeRapid;
    item.iconPath = new vscode.ThemeIcon(isWarningType ? "warning" : "bell-dot");

    const md = new vscode.MarkdownString(undefined, false);
    md.isTrusted = false;
    md.appendMarkdown(
      `**${escapeMarkdownInline(entry.name)}** (${toMarkdownCodeSpan(entry.symbol)})\n\n` +
      `- **触发时间**：${timeStr}\n` +
      `- **预警类型**：${typeLabel}\n` +
      `- **触发详情**：${escapeMarkdownInline(valText)}`
    );
    item.tooltip = md;
    return item;
  }

  public dispose(): void {
    this._onDidChangeTreeData.dispose();
  }
}
