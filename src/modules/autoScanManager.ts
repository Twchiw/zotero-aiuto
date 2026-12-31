/**
 * ================================================================
 * 自动扫描管理器（多模板编排版）
 * ================================================================
 *
 * 职责:
 * 1. 监听 Zotero item / collection-item add 事件（带防抖与去重）
 * 2. 根据 templateStore 中的合集白名单/黑名单（排除优先、含子合集）过滤条目
 * 3. 读取启用的 autoRunTemplateOrder，按模板是否勾选 attachmentFulltext 智能拆分:
 *    - 不需要附件的前缀模板立即入队执行
 *    - 需要附件的剩余片段：附件已就绪则随同一 pipelineRunId 串联入队；
 *      未就绪则进入 pendingParents，走延迟 2s + 指数退避（2/4/8/16/30s）重试
 *
 * @module autoScanManager
 */

import { getPref } from "../utils/prefs";
import { ContentExtractor } from "./contentExtractor";
import LLMService, { resolveEndpointGroupKey } from "./llmService";
import {
  generatePipelineRunId,
  TaskQueueManager,
  TaskStatus,
  type TemplatePipelineEntry,
} from "./taskQueue";
import { evaluateTemplateExecution } from "./templates/templateRunPolicy";
import { buildItemContext } from "./templates/templateContext";
import { TemplateStore } from "./templates/templateStore";
import type {
  AutoRunTemplateEntry,
  ProcessingTemplate,
} from "./templates/types";
import {
  isRecentPluginCollectionAssignment,
  listLibraryCollections,
  markPluginCollectionAssignment,
  type CollectionNode,
} from "./zoteroItemTaxonomy";

export interface ResolvedAutoRunTemplate {
  entry: AutoRunTemplateEntry;
  template: ProcessingTemplate;
}

export interface SplitAutoRunPlan {
  /** 首个依赖附件全文模板之前的纯元数据前缀模板 */
  immediatePrefix: ResolvedAutoRunTemplate[];
  /** 从首个依赖附件全文模板开始的剩余片段（保持原顺序与依赖关系） */
  attachmentSuffix: ResolvedAutoRunTemplate[];
}

interface PendingParentState {
  itemId: number;
  pipelineRunId: string;
  entries: TemplatePipelineEntry[];
  attempts: number;
}

const DEFAULT_INITIAL_DELAY_MS = 2000;
const DEFAULT_PDF_GRACE_DELAY_MS = 3000;
const DEFAULT_DEBOUNCE_MS = 200;
const MAX_RETRY_ATTEMPTS = 5;
const MAX_RETRY_DELAY_MS = 30000;
const METADATA_PREFIX_DEDUP_TTL_MS = 5000;

function logAutoScan(...args: Parameters<ZToolkit["log"]>): void {
  try {
    if (typeof ztoolkit !== "undefined") {
      ztoolkit.log(...args);
    }
  } catch {
    // Logging is best-effort.
  }
}

/**
 * 收集指定合集 ID 及其全部子孙合集 ID。
 */
export function collectWithDescendants(
  rootIds: number[],
  nodes: CollectionNode[],
): Set<number> {
  const result = new Set<number>(
    rootIds.filter((id) => Number.isInteger(id) && id > 0),
  );
  if (result.size === 0) return result;

  const childrenByParent = new Map<number, number[]>();
  for (const node of nodes) {
    if (node.parentId && node.parentId > 0) {
      const list = childrenByParent.get(node.parentId) || [];
      list.push(node.id);
      childrenByParent.set(node.parentId, list);
    }
  }

  const queue = Array.from(result);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const childId of childrenByParent.get(current) || []) {
      if (!result.has(childId)) {
        result.add(childId);
        queue.push(childId);
      }
    }
  }
  return result;
}

/**
 * 纯函数：判断条目所属合集是否满足自动扫描的合集白名单/黑名单规则。
 * - 排除黑名单优先于白名单；两者均包含对应子合集。
 * - 白名单为空表示不限范围（允许未归类条目）。
 */
export function isItemMatchingCollectionFilters(
  itemCollectionIds: number[],
  allNodes: CollectionNode[],
  includeIds: number[],
  excludeIds: number[],
): boolean {
  const itemSet = new Set(itemCollectionIds);

  if (excludeIds.length > 0) {
    const expandedExclude = collectWithDescendants(excludeIds, allNodes);
    for (const id of itemSet) {
      if (expandedExclude.has(id)) {
        return false;
      }
    }
  }

  if (includeIds.length > 0) {
    const expandedInclude = collectWithDescendants(includeIds, allNodes);
    let matched = false;
    for (const id of itemSet) {
      if (expandedInclude.has(id)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return false;
    }
  }

  return true;
}

/**
 * 纯函数：将有序自动模板链拆分为“无需附件前缀”和“依赖附件及其后续片段”。
 */
export function splitAutoRunTemplatesByAttachment(
  resolved: ResolvedAutoRunTemplate[],
  skippedIds: ReadonlySet<string> = new Set(),
): SplitAutoRunPlan {
  const firstAttachmentIndex = resolved.findIndex(
    (item) =>
      item.template.inputs.attachmentFulltext === true &&
      !skippedIds.has(item.template.id),
  );
  if (firstAttachmentIndex === -1) {
    return {
      immediatePrefix: [...resolved],
      attachmentSuffix: [],
    };
  }
  return {
    immediatePrefix: resolved.slice(0, firstAttachmentIndex),
    attachmentSuffix: resolved.slice(firstAttachmentIndex),
  };
}

function toPipelineEntries(
  items: ResolvedAutoRunTemplate[],
): TemplatePipelineEntry[] {
  return items.map(({ entry, template }) => ({
    templateId: template.id,
    ...(entry.dependsOnTemplateIds?.length
      ? { dependsOnTemplateIds: [...entry.dependsOnTemplateIds] }
      : {}),
  }));
}

/**
 * 从 Zotero collection-item 通知 ID（格式 `"${collectionID}-${itemID}"`）提取 itemID。
 */
export function parseCollectionItemNotifyId(
  rawId: string | number,
): number | null {
  const str = String(rawId ?? "").trim();
  if (!str) return null;
  const parts = str.split("-");
  const candidate = Number(parts[parts.length - 1]);
  return Number.isInteger(candidate) && candidate > 0 ? candidate : null;
}

/**
 * 自动扫描管理器类
 */
export class AutoScanManager {
  private static instance: AutoScanManager | null = null;

  private notifierID: string | null = null;
  private running: boolean = false;
  private lifecycleGeneration: number = 0;
  private nextItemCheckToken: number = 0;
  private itemCheckGenerations: Map<number, number> = new Map();

  /** 等待附件就绪的剩余模板片段 */
  private pendingParents: Map<number, PendingParentState> = new Map();
  /** 附件重试计时器 */
  private retryTimers: Map<number, number> = new Map();
  /** 条目事件防抖计时器 */
  private debounceTimers: Map<number, number> = new Map();
  /** 同端点混合流水线等待 PDF 短暂就绪计时器 */
  private pdfGraceTimers: Map<number, number> = new Map();
  /** 本轮短暂等待已超时的条目集合（到期后直接拆分） */
  private graceExpiredItems: Set<number> = new Set();
  /** 纯元数据前缀去重窗口清理计时器 */
  private prefixCleanupTimers: Map<number, number> = new Map();
  /** 已为当前轮次立即派发过纯元数据前缀的条目 -> pipelineRunId */
  private dispatchedPrefixRuns: Map<number, string> = new Map();

  private initialDelayMs = DEFAULT_INITIAL_DELAY_MS;
  private pdfGraceDelayMs = DEFAULT_PDF_GRACE_DELAY_MS;
  private debounceMs = DEFAULT_DEBOUNCE_MS;

  private constructor() {}

  public static getInstance(): AutoScanManager {
    if (!AutoScanManager.instance) {
      AutoScanManager.instance = new AutoScanManager();
    }
    return AutoScanManager.instance;
  }

  public start(): void {
    if (this.running) {
      logAutoScan("[AutoScan] 已在运行中");
      return;
    }

    const enabled = Boolean(getPref("autoScan"));
    if (!enabled) {
      logAutoScan("[AutoScan] 自动扫描已禁用");
      return;
    }

    this.lifecycleGeneration += 1;
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: async (
          event: string,
          type: string,
          ids: Array<string | number>,
          extraData: unknown,
        ) => {
          await this.handleNotify(event, type, ids, extraData);
        },
      },
      ["item", "collection-item"],
      "zotero-aiuto-auto-scan",
    );

    this.running = true;
    logAutoScan("[AutoScan] 自动扫描已启动");
  }

  public stop(): void {
    this.lifecycleGeneration += 1;
    this.itemCheckGenerations.clear();
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.retryTimers.clear();
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const timer of this.pdfGraceTimers.values()) clearTimeout(timer);
    this.pdfGraceTimers.clear();
    this.graceExpiredItems.clear();
    for (const timer of this.prefixCleanupTimers.values()) clearTimeout(timer);
    this.prefixCleanupTimers.clear();
    for (const itemId of this.pendingParents.keys()) this.finishWaiting(itemId);
    this.dispatchedPrefixRuns.clear();

    if (!this.running) {
      return;
    }

    if (this.notifierID) {
      Zotero.Notifier.unregisterObserver(this.notifierID);
      this.notifierID = null;
    }

    this.running = false;
    logAutoScan("[AutoScan] 自动扫描已停止");
  }

  public reload(): void {
    const enabled = Boolean(getPref("autoScan"));
    if (enabled && !this.running) {
      this.start();
    } else if (!enabled && this.running) {
      this.stop();
    }
  }

  private getResolvedAutoRunTemplates(): ResolvedAutoRunTemplate[] {
    const order = TemplateStore.getAutoRunTemplateOrder();
    const resolved: ResolvedAutoRunTemplate[] = [];
    for (const entry of order) {
      if (!entry.enabled) continue;
      const template = TemplateStore.getTemplate(entry.templateId);
      if (!template || !template.enabled) continue;
      resolved.push({ entry, template });
    }
    return resolved;
  }

  private matchesCollectionFilters(item: Zotero.Item): boolean {
    const includeIds = TemplateStore.getAutoScanIncludeCollections();
    const excludeIds = TemplateStore.getAutoScanExcludeCollections();
    if (includeIds.length === 0 && excludeIds.length === 0) {
      return true;
    }
    const itemCollectionIds: number[] = item.getCollections?.() || [];
    const allNodes = listLibraryCollections(item.libraryID);
    return isItemMatchingCollectionFilters(
      itemCollectionIds,
      allNodes,
      includeIds,
      excludeIds,
    );
  }

  public suppressCollectionItemEvents(
    itemId: number,
    durationMs: number = 5000,
  ): void {
    markPluginCollectionAssignment(itemId, durationMs);
  }

  private clearPrefixCleanupTimer(itemId: number): void {
    const timer = this.prefixCleanupTimers.get(itemId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.prefixCleanupTimers.delete(itemId);
    }
  }

  private schedulePrefixRunCleanup(
    itemId: number,
    delayMs: number = METADATA_PREFIX_DEDUP_TTL_MS,
  ): void {
    this.clearPrefixCleanupTimer(itemId);
    const timer = globalThis.setTimeout(() => {
      this.prefixCleanupTimers.delete(itemId);
      if (!this.pendingParents.has(itemId)) {
        this.dispatchedPrefixRuns.delete(itemId);
      }
    }, delayMs) as unknown as number;
    this.prefixCleanupTimers.set(itemId, timer);
  }

  private shouldProcess(item: Zotero.Item): boolean {
    if (item.deleted) {
      return false;
    }
    if (typeof item.isRegularItem === "function" && !item.isRegularItem()) {
      return false;
    }
    if (item.isNote?.() || item.isAttachment?.()) {
      return false;
    }
    if (item.parentID) {
      return false;
    }
    const itemType =
      (item as { itemType?: string; getType?: () => string }).itemType ||
      (item as { getType?: () => string }).getType?.() ||
      "";
    if (itemType === "report") {
      return false;
    }
    const title = String(item.getField("title") || "").trim();
    if (!title) {
      return false;
    }
    return true;
  }

  private async hasUsableAnalyzableAttachment(
    item: Zotero.Item,
  ): Promise<boolean> {
    try {
      return await ContentExtractor.hasUsableAnalyzableAttachment(item);
    } catch (error) {
      logAutoScan("[AutoScan] 检查可分析附件时出错:", error);
      return false;
    }
  }

  private hasActiveAutoTasks(
    itemId: number,
    entries: TemplatePipelineEntry[],
  ): boolean {
    const targetIds = new Set(entries.map((entry) => entry.templateId));
    return TaskQueueManager.getInstance()
      .getAllTasks()
      .some(
        (task) =>
          task.itemId === itemId &&
          task.templateId &&
          targetIds.has(task.templateId) &&
          (task.status === TaskStatus.PENDING ||
            task.status === TaskStatus.PRIORITY ||
            task.status === TaskStatus.PROCESSING),
      );
  }

  private scheduleDebouncedCheck(itemId: number): void {
    const existing = this.debounceTimers.get(itemId);
    if (existing !== undefined) {
      clearTimeout(existing);
    }
    const gen = this.lifecycleGeneration;
    const timer = globalThis.setTimeout(() => {
      this.debounceTimers.delete(itemId);
      if (gen !== this.lifecycleGeneration) return;
      void this.handleCandidateItem(itemId);
    }, this.debounceMs) as unknown as number;
    this.debounceTimers.set(itemId, timer);
  }

  private clearRetryTimer(itemId: number): void {
    const timer = this.retryTimers.get(itemId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.retryTimers.delete(itemId);
    }
  }

  private clearPdfGraceTimer(itemId: number): void {
    const timer = this.pdfGraceTimers.get(itemId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.pdfGraceTimers.delete(itemId);
    }
  }

  private finishWaiting(itemId: number): void {
    const state = this.pendingParents.get(itemId);
    if (!state) return;
    this.pendingParents.delete(itemId);
    void TaskQueueManager.getInstance()
      .finishPipeline(itemId, state.pipelineRunId)
      .catch((error) =>
        logAutoScan(`[AutoScan] 保存流水线状态失败: ${String(error)}`),
      );
  }

  private clearItemState(itemId: number): void {
    this.finishWaiting(itemId);
    this.clearRetryTimer(itemId);
    this.clearPdfGraceTimer(itemId);
    this.graceExpiredItems.delete(itemId);
    this.clearPrefixCleanupTimer(itemId);
    this.dispatchedPrefixRuns.delete(itemId);
    const debounce = this.debounceTimers.get(itemId);
    if (debounce !== undefined) {
      clearTimeout(debounce);
      this.debounceTimers.delete(itemId);
    }
  }

  private isCheckActive(gen: number, itemId: number, itemGen: number): boolean {
    return (
      gen === this.lifecycleGeneration &&
      this.itemCheckGenerations.get(itemId) === itemGen
    );
  }

  private hasSameEndpointSharedGroup(
    prefix: ResolvedAutoRunTemplate[],
    suffix: ResolvedAutoRunTemplate[],
  ): boolean {
    // 仅预览当前默认全局端点，绝不推进 roundRobin 游标。
    const defaultEndpointId = LLMService.previewDefaultEndpointId();
    const groupKey = (tpl: ProcessingTemplate) =>
      resolveEndpointGroupKey(tpl.endpointId, defaultEndpointId);
    const fulltextGroups = new Set<string>();
    for (const { template } of suffix) {
      if (template.inputs.attachmentFulltext) {
        fulltextGroups.add(groupKey(template));
      }
    }
    if (fulltextGroups.size === 0) return false;
    return prefix.some(({ template }) =>
      fulltextGroups.has(groupKey(template)),
    );
  }

  private async handleNotify(
    event: string,
    type: string,
    ids: Array<string | number>,
    _extraData: unknown,
  ): Promise<void> {
    if (event !== "add") return;
    if (type !== "item" && type !== "collection-item") return;

    const enabled = Boolean(getPref("autoScan"));
    if (!enabled) {
      this.stop();
      return;
    }

    const gen = this.lifecycleGeneration;
    try {
      if (type === "collection-item") {
        for (const rawId of ids) {
          const itemId = parseCollectionItemNotifyId(rawId);
          if (itemId !== null && !isRecentPluginCollectionAssignment(itemId)) {
            this.scheduleDebouncedCheck(itemId);
          }
        }
        return;
      }

      for (const rawId of ids) {
        if (gen !== this.lifecycleGeneration) return;
        const id = Number(rawId);
        if (!Number.isInteger(id) || id <= 0) continue;
        const item = await Zotero.Items.getAsync(id);
        if (gen !== this.lifecycleGeneration) return;
        if (!item) continue;

        if (item.isAttachment?.()) {
          const parentID = Number(item.parentID);
          if (
            parentID > 0 &&
            (this.pendingParents.has(parentID) ||
              this.pdfGraceTimers.has(parentID))
          ) {
            this.scheduleDebouncedCheck(parentID);
          }
          continue;
        }

        if (this.shouldProcess(item)) {
          this.scheduleDebouncedCheck(id);
        }
      }
    } catch (error) {
      logAutoScan("[AutoScan] 处理通知时出错:", error);
    }
  }

  /**
   * 评估并按需入队单个条目（供防抖回调与单元测试调用）。
   */
  public async handleCandidateItem(itemId: number): Promise<void> {
    const gen = this.lifecycleGeneration;
    const itemGen = ++this.nextItemCheckToken;
    this.itemCheckGenerations.set(itemId, itemGen);

    try {
      await this.runCandidateItemCheck(itemId, gen, itemGen);
    } finally {
      if (this.itemCheckGenerations.get(itemId) === itemGen) {
        this.itemCheckGenerations.delete(itemId);
      }
    }
  }

  private async runCandidateItemCheck(
    itemId: number,
    gen: number,
    itemGen: number,
  ): Promise<void> {
    const item = await Zotero.Items.getAsync(itemId);
    if (!this.isCheckActive(gen, itemId, itemGen)) return;

    if (!item || !this.shouldProcess(item)) {
      this.clearItemState(itemId);
      return;
    }

    if (!this.matchesCollectionFilters(item)) {
      this.clearItemState(itemId);
      return;
    }

    const resolved = this.getResolvedAutoRunTemplates();
    if (resolved.length === 0) {
      this.clearItemState(itemId);
      return;
    }

    const pendingState = this.pendingParents.get(itemId);
    if (pendingState) {
      await this.tryEnqueueAttachmentSuffix(item, pendingState, gen, itemGen);
      return;
    }

    const plan = await this.planExecution(item, resolved);
    if (!this.isCheckActive(gen, itemId, itemGen)) return;
    if (!plan) {
      this.clearItemState(itemId);
      return;
    }
    const tqm = TaskQueueManager.getInstance();

    // 情况 1：全部启用模板均不依赖附件全文 -> 立即整链入队
    if (plan.attachmentSuffix.length === 0) {
      if (!this.isCheckActive(gen, itemId, itemGen)) return;
      const entries = toPipelineEntries(plan.immediatePrefix);
      if (
        !this.dispatchedPrefixRuns.has(itemId) &&
        !this.hasActiveAutoTasks(itemId, entries)
      ) {
        const runId = generatePipelineRunId(itemId);
        this.dispatchedPrefixRuns.set(itemId, runId);
        this.schedulePrefixRunCleanup(itemId);
        await tqm.addTemplatePipeline(item, entries, {
          source: "auto",
          pipelineRunId: runId,
          mayAppend: false,
        });
        logAutoScan(
          `[AutoScan] 无需等待附件的模板链已立即入队: ${item.getField("title")}`,
        );
      }
      return;
    }

    // 情况 2：附件已就绪 -> 整链同 pipelineRunId 串联入队
    const attachmentReady = await this.hasUsableAnalyzableAttachment(item);
    if (!this.isCheckActive(gen, itemId, itemGen)) return;

    // 异步附件检查完成后重读当前启用模板，避免等待期间清空/修改配置仍按旧列表入队
    const freshResolved = this.getResolvedAutoRunTemplates();
    if (freshResolved.length === 0) {
      this.clearItemState(itemId);
      return;
    }
    const freshPlan = await this.planExecution(item, freshResolved);
    if (!this.isCheckActive(gen, itemId, itemGen)) return;
    if (!freshPlan) {
      this.clearItemState(itemId);
      return;
    }

    if (freshPlan.attachmentSuffix.length === 0) {
      this.clearPdfGraceTimer(itemId);
      this.graceExpiredItems.delete(itemId);
      this.clearRetryTimer(itemId);
      this.pendingParents.delete(itemId);
      const entries = toPipelineEntries(freshPlan.immediatePrefix);
      if (
        !this.dispatchedPrefixRuns.has(itemId) &&
        !this.hasActiveAutoTasks(itemId, entries)
      ) {
        const runId = generatePipelineRunId(itemId);
        this.dispatchedPrefixRuns.set(itemId, runId);
        this.schedulePrefixRunCleanup(itemId);
        await tqm.addTemplatePipeline(item, entries, {
          source: "auto",
          pipelineRunId: runId,
          mayAppend: false,
        });
        logAutoScan(
          `[AutoScan] 无需等待附件的模板链已立即入队: ${item.getField("title")}`,
        );
      }
      return;
    }

    if (attachmentReady) {
      this.clearPdfGraceTimer(itemId);
      this.graceExpiredItems.delete(itemId);
      const allEntries = toPipelineEntries(freshResolved);
      if (!this.hasActiveAutoTasks(itemId, allEntries)) {
        const runId =
          this.dispatchedPrefixRuns.get(itemId) ||
          generatePipelineRunId(itemId);
        this.clearPrefixCleanupTimer(itemId);
        this.dispatchedPrefixRuns.delete(itemId);
        await tqm.addTemplatePipeline(item, allEntries, {
          source: "auto",
          pipelineRunId: runId,
          mayAppend: false,
        });
        logAutoScan(`[AutoScan] 自动模板链已入队: ${item.getField("title")}`);
      }
      this.clearRetryTimer(itemId);
      this.pendingParents.delete(itemId);
      return;
    }

    // 情况 3a：开启缓存优化且存在同端点混合共享组时，短暂等待 PDF 就绪
    if (
      freshPlan.immediatePrefix.length > 0 &&
      getPref("enablePromptCacheOptimization") === true &&
      this.hasSameEndpointSharedGroup(
        freshPlan.immediatePrefix,
        freshPlan.attachmentSuffix,
      ) &&
      !this.dispatchedPrefixRuns.has(itemId) &&
      !this.graceExpiredItems.has(itemId)
    ) {
      if (!this.pdfGraceTimers.has(itemId)) {
        const timer = globalThis.setTimeout(() => {
          this.pdfGraceTimers.delete(itemId);
          if (gen !== this.lifecycleGeneration) return;
          this.graceExpiredItems.add(itemId);
          void this.handleCandidateItem(itemId);
        }, this.pdfGraceDelayMs) as unknown as number;
        this.pdfGraceTimers.set(itemId, timer);
        logAutoScan(
          `[AutoScan] 等待 PDF 就绪以合并同端点流水线 (${this.pdfGraceDelayMs}ms): ${item.getField("title")}`,
        );
      }
      return;
    }

    this.clearPdfGraceTimer(itemId);
    this.graceExpiredItems.delete(itemId);

    // 情况 3b：附件未就绪 -> 前缀立即入队，剩余片段进入 pendingParents 延迟重试
    const runId =
      this.dispatchedPrefixRuns.get(itemId) || generatePipelineRunId(itemId);
    if (
      freshPlan.immediatePrefix.length > 0 &&
      !this.dispatchedPrefixRuns.has(itemId)
    ) {
      if (!this.isCheckActive(gen, itemId, itemGen)) return;
      const prefixEntries = toPipelineEntries(freshPlan.immediatePrefix);
      if (!this.hasActiveAutoTasks(itemId, prefixEntries)) {
        this.dispatchedPrefixRuns.set(itemId, runId);
        await tqm.addTemplatePipeline(item, prefixEntries, {
          source: "auto",
          pipelineRunId: runId,
          mayAppend: true,
        });
        logAutoScan(
          `[AutoScan] 无附件前缀模板已立即入队: ${item.getField("title")}`,
        );
      }
    }

    if (!this.isCheckActive(gen, itemId, itemGen)) return;
    const state: PendingParentState = {
      itemId,
      pipelineRunId: runId,
      entries: toPipelineEntries(freshPlan.attachmentSuffix),
      attempts: 0,
    };
    this.pendingParents.set(itemId, state);
    this.scheduleAttachmentRetry(state, gen);
  }

  // 跳过的模板仍占据原来的流水线位置，供后续任务检查依赖。
  private async planExecution(
    item: Zotero.Item,
    resolved: ResolvedAutoRunTemplate[],
  ): Promise<SplitAutoRunPlan | undefined> {
    const skippedIds = new Set<string>();
    let allSkipped = true;
    for (const { template } of resolved) {
      if (!allSkipped && !template.inputs.attachmentFulltext) continue;
      const decision = await evaluateTemplateExecution(
        template,
        item,
        buildItemContext(template, item),
      );
      if (decision.shouldSkip) {
        skippedIds.add(template.id);
      } else {
        allSkipped = false;
        if (template.inputs.attachmentFulltext) break;
      }
    }
    if (allSkipped) return;
    return splitAutoRunTemplatesByAttachment(resolved, skippedIds);
  }

  private async tryEnqueueAttachmentSuffix(
    item: Zotero.Item,
    state: PendingParentState,
    gen: number = this.lifecycleGeneration,
    itemGen?: number,
  ): Promise<void> {
    const isStillActive = () =>
      gen === this.lifecycleGeneration &&
      (itemGen === undefined ||
        this.itemCheckGenerations.get(item.id) === itemGen);

    if (!isStillActive()) return;
    if (!this.matchesCollectionFilters(item)) {
      this.clearItemState(item.id);
      return;
    }
    const attachmentReady = await this.hasUsableAnalyzableAttachment(item);
    if (!isStillActive()) return;

    const enabled = new Map(
      this.getResolvedAutoRunTemplates().map(({ template }) => [
        template.id,
        template,
      ]),
    );
    const remaining = state.entries.flatMap((entry) => {
      const template = enabled.get(entry.templateId);
      return template ? [{ entry: { ...entry, enabled: true }, template }] : [];
    });
    const plan = await this.planExecution(item, remaining);
    if (!isStillActive() || this.pendingParents.get(item.id) !== state) return;
    if (!plan) {
      this.clearItemState(item.id);
      return;
    }

    const activeEntries = toPipelineEntries(
      attachmentReady ? remaining : plan.immediatePrefix,
    );
    const waiting = attachmentReady
      ? []
      : toPipelineEntries(plan.attachmentSuffix);
    if (waiting.length === 0) {
      this.pendingParents.delete(item.id);
      this.clearRetryTimer(item.id);
      this.clearPrefixCleanupTimer(item.id);
      this.dispatchedPrefixRuns.delete(item.id);
    } else {
      state.entries = waiting;
    }
    if (
      activeEntries.length > 0 &&
      !this.hasActiveAutoTasks(item.id, activeEntries)
    ) {
      const tqm = TaskQueueManager.getInstance();
      await tqm.addTemplatePipeline(item, activeEntries, {
        source: "auto",
        pipelineRunId: state.pipelineRunId,
        mayAppend: waiting.length > 0,
      });
    } else if (waiting.length === 0) {
      await TaskQueueManager.getInstance().finishPipeline(
        item.id,
        state.pipelineRunId,
      );
    }
    if (waiting.length > 0 && this.pendingParents.get(item.id) === state) {
      this.scheduleAttachmentRetry(state, gen);
    }
  }

  private scheduleAttachmentRetry(
    state: PendingParentState,
    gen: number = this.lifecycleGeneration,
  ): void {
    this.clearRetryTimer(state.itemId);
    if (gen !== this.lifecycleGeneration) return;

    if (state.attempts >= MAX_RETRY_ATTEMPTS) {
      this.finishWaiting(state.itemId);
      this.clearPrefixCleanupTimer(state.itemId);
      this.dispatchedPrefixRuns.delete(state.itemId);
      logAutoScan(
        `[AutoScan] 附件仍未就绪，放弃自动加入剩余模板: ${state.itemId}`,
      );
      return;
    }

    const delayMs = Math.min(
      MAX_RETRY_DELAY_MS,
      this.initialDelayMs * Math.pow(2, state.attempts),
    );
    state.attempts += 1;

    const timer = globalThis.setTimeout(async () => {
      this.retryTimers.delete(state.itemId);
      if (gen !== this.lifecycleGeneration) return;
      try {
        const latest = await Zotero.Items.getAsync(state.itemId);
        if (gen !== this.lifecycleGeneration) return;
        if (!latest || !this.shouldProcess(latest)) {
          this.clearItemState(state.itemId);
          return;
        }
        const currentState = this.pendingParents.get(state.itemId);
        if (!currentState) return;
        await this.tryEnqueueAttachmentSuffix(latest, currentState, gen);
      } catch (error) {
        logAutoScan("[AutoScan] enqueue retry error:", error);
      }
    }, delayMs) as unknown as number;

    this.retryTimers.set(state.itemId, timer);
  }

  public getPendingParentIds(): number[] {
    return Array.from(this.pendingParents.keys());
  }
}
