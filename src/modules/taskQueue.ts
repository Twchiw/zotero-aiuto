import {
  describeOutputs,
  mergeTaskOutputs,
  summarizeOutputs,
} from "./taskOutputs";
import {
  TaskStatus,
  hasTaskPartialRecovery,
  type TaskSource,
  type TemplatePipelineEntry,
  type AddTemplateTaskOptions,
  type AddTemplatePipelineOptions,
  type AddAutoTemplatePipelineOptions,
  type TaskOptions,
  type TaskStage,
  type TaskProgressMeta,
  type TaskItem,
  type QueueStats,
  type TaskProgressCallback,
  type TaskCompleteCallback,
  type RetryTaskOptions,
  type TaskRetryMode,
} from "./taskQueueTypes";
export * from "./taskQueueTypes";
import { selectTaskBatch } from "./taskQueueScheduler";
import { rebuildNote } from "./collectionNoteRebuild";
import { TaskQueueStorage } from "./taskQueueStorage";
import {
  applyRetryPolicy,
  parseMaxRetries,
  getTaskErrorMessage,
  isLikelyApiFailure,
  shouldSuppressTaskRetry,
} from "./taskQueueRetry";
import {
  buildPipelineDependencyIndex,
  getPipelineGroupTasks,
  isTaskEligibleInIndex,
  isTaskPipelineEligible,
  pipelineKey,
  propagatePipelineBlocking,
  type PipelineDependencyIndex,
} from "./taskQueueDependencies";
import { LLMIncompleteError } from "./llmproviders/shared/completion";
/**
 * ================================================================
 * 任务队列管理器
 * ================================================================
 *
 * 本模块提供文献处理任务的队列管理功能
 *
 * 主要职责:
 * 1. 任务入队/出队管理
 * 2. 任务状态跟踪 (待处理/处理中/已完成/失败)
 * 3. 优先级调度
 * 4. 并发控制
 * 5. 失败重试机制
 * 6. 持久化存储
 * 7. 任务进度回调
 *
 * 任务执行流程:
 * 1. 用户添加任务到队列
 * 2. 任务按优先级和创建时间排序
 * 3. 后台执行器按并发数限制处理任务
 * 4. 任务完成/失败后更新状态
 * 5. 失败任务可重试或移除
 *
 * @module taskQueue
 * @author AI-Butler Team
 */

import { openConfirmSheet } from "./views/ui/components";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";
import { ContentExtractor } from "./contentExtractor";
import { PDFTextExtractionError } from "./pdfExtractor";
import type {
  LLMAbortSignal,
  LLMRequestDiagnostics,
} from "./llmproviders/types";
import { computeCacheHitRate } from "./llmproviders/shared/multimodal";
import {
  isAbortError,
  LLMRequestAbortError,
} from "./llmproviders/shared/requestAbort";
import LLMService, {
  resolveEndpointGroupKey,
  type LLMApiAttemptDiagnostic,
} from "./llmService";
import {
  executeTemplate,
  isTemplateCompatibleWithExistingGroup,
  resolveSharedLibraryFilterPolicy,
} from "./templates/templateEngine";
import {
  generateRunId,
  RunCheckpointStore,
  syncCommittedActionTypes,
} from "./templates/templateRecovery";
import { mergeTemplateInputsUnion } from "./templates/templateRenderer";
import { evaluateTemplateExecution } from "./templates/templateRunPolicy";
import { buildItemContext } from "./templates/templateContext";
import { TemplateStore } from "./templates/templateStore";
import type {
  ProcessingTemplate,
  TemplateExecutionOptions,
  TemplateExecutionResult,
  TemplatePipelineSharedContext,
  TemplateUsageSummary,
} from "./templates/types";

function logTaskQueue(...args: Parameters<ZToolkit["log"]>): void {
  try {
    if (typeof ztoolkit !== "undefined") {
      ztoolkit.log(...args);
    }
  } catch {
    // Logging is best-effort and must not affect queue state transitions.
  }
}

function getNoPdfErrorMessage(): string {
  return getString("content-error-no-analyzable-attachment");
}

function getTaskAbortDetail(): string {
  return getString("task-error-aborted-detail");
}

function getInvalidAiSourceItemMessage(): string {
  return getString("task-error-invalid-ai-source-item");
}

function isQueueableAiSourceItem(item: Zotero.Item): boolean {
  const rawItem = item as any;
  if (rawItem.isNote?.() || rawItem.isAttachment?.()) return false;
  if (rawItem.parentID || rawItem.parentItemID) return false;
  if (rawItem.isRegularItem?.() === false) return false;
  return true;
}

type TaskAbortController = {
  signal: LLMAbortSignal;
  abort(reason?: unknown): void;
};

class SimpleAbortSignal implements LLMAbortSignal {
  public aborted = false;
  public reason?: unknown;
  private listeners: Set<() => void> = new Set();

  addEventListener(type: "abort", listener: () => void): void {
    if (type === "abort") this.listeners.add(listener);
  }

  removeEventListener(type: "abort", listener: () => void): void {
    if (type === "abort") this.listeners.delete(listener);
  }

  abort(reason?: unknown): void {
    if (this.aborted) return;
    this.aborted = true;
    this.reason = reason;
    const listeners = Array.from(this.listeners);
    this.listeners.clear();
    for (const listener of listeners) {
      listener();
    }
  }

  throwIfAborted(): void {
    if (!this.aborted) return;
    throw new Error(
      typeof this.reason === "string"
        ? this.reason
        : getString("provider-error-aborted"),
    );
  }
}

class SimpleAbortController implements TaskAbortController {
  public readonly signal = new SimpleAbortSignal();

  abort(reason?: unknown): void {
    this.signal.abort(reason);
  }
}

function createTaskAbortController(): TaskAbortController {
  const NativeAbortController = (
    globalThis as unknown as {
      AbortController?: new () => TaskAbortController;
    }
  ).AbortController;
  return NativeAbortController
    ? new NativeAbortController()
    : new SimpleAbortController();
}

export function getTemplateTaskId(
  itemId: number,
  templateId: string,
  pipelineRunId?: string,
): string {
  if (pipelineRunId) {
    return `template-task-${pipelineRunId}-${itemId}-${templateId}`;
  }
  return `template-task-${itemId}-${templateId}`;
}

let pipelineRunSequence = 0;

export function generatePipelineRunId(itemId: number): string {
  pipelineRunSequence += 1;
  return `pipe-${itemId}-${Date.now()}-${pipelineRunSequence}`;
}

/**
 * 解析正整数设置项，非法值或小于 1 时回退到默认值
 */
function parsePositiveIntPref(value: unknown, fallback: number): number {
  const parsed = parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

/**
 * 任务队列管理器类
 */
export class TaskQueueManager {
  /** 单例实例 */
  private static instance: TaskQueueManager | null = null;

  /** 任务队列 */
  private tasks: Map<string, TaskItem> = new Map();

  /** 当前正在处理的任务ID集合 */
  // 移除任务后，执行器仍需持有条目和并发名额，直到实际退出。
  private processingTasks = new Map<string, number>();

  /** 正在执行的总结任务中断控制器 */
  private taskAbortControllers: Map<string, TaskAbortController> = new Map();

  /** 已请求终止但底层请求尚未结束的任务 */
  private abortingTasks: Set<string> = new Set();

  /** 任务进度回调函数集合 */
  private progressCallbacks: Set<TaskProgressCallback> = new Set();

  /** 任务完成回调函数集合 */
  private completeCallbacks: Set<TaskCompleteCallback> = new Set();

  /** Removal events let asynchronous consumers stop waiting for deleted tasks. */
  private removedCallbacks?: Set<(taskId: string) => void>;

  /** 队列执行器定时器ID */
  private executorTimerId: number | null = null;

  /** 同一串联批次推进下一模板的快速调度定时器ID */
  private pipelineAdvanceTimerId: number | null = null;

  /** 同篇流水线共享缓存上下文（按 `${itemId}::${pipelineRunId}` 索引，全部终态时清理） */
  private pipelineContexts: Map<string, TemplatePipelineSharedContext> =
    new Map();

  /** 同篇流水线按端点分组的共享上下文（按 `${itemId}::${pipelineRunId}::${groupKey}` 索引） */
  private pipelineGroupContexts: Map<string, TemplatePipelineSharedContext> =
    new Map();

  /** 上一个完成的独立纯元数据模板及其粘性端点（用于批量同模板聚合调度） */
  private lastCompletedStandaloneMeta: {
    templateId: string;
    endpointId?: string;
  } | null = null;

  /** 最近一次加载到的持久化快照时间 */
  private storage = new TaskQueueStorage(logTaskQueue);

  /** 最大并发数 */
  private maxConcurrency: number = 1;

  /** 每批次处理的任务数量 */
  private batchSize: number = 1;

  /** 当前是否正在执行批次 */
  private isBatchRunning: boolean = false;

  /** 执行间隔(毫秒) */
  private executionInterval: number = 60000; // 默认60秒

  /** 是否正在运行 */
  private isRunning: boolean = false;
  private isShutDown = false;

  /**
   * 私有构造函数(单例模式)
   */
  private constructor() {
    if (!Zotero.DataDirectory?.dir) this.loadFromStorage(true);
    this.loadSettings();
  }

  /**
   * 获取单例实例
   */
  public static getInstance(): TaskQueueManager {
    if (!TaskQueueManager.instance) {
      TaskQueueManager.instance = new TaskQueueManager();
    }
    return TaskQueueManager.instance;
  }

  private resetTaskForEnqueue(
    task: TaskItem,
    priority: boolean,
    options?: TaskItem["options"],
    workflowStage?: string,
  ): void {
    if (task.recovery?.runId) {
      void RunCheckpointStore.remove(task.recovery.runId);
    }
    task.recovery = undefined;
    task.retryMode = undefined;
    task.committedActions = undefined;
    task.outputs = undefined;
    task.outputSummary = undefined;
    task.status = priority ? TaskStatus.PRIORITY : TaskStatus.PENDING;
    task.options = options;
    task.progress = 0;
    task.error = undefined;
    task.errorDetails = undefined;
    task.retryCount = 0;
    task.retryPending = undefined;
    task.startedAt = undefined;
    task.completedAt = undefined;
    task.duration = undefined;
    task.usageSummary = undefined;
    task.createdAt = new Date();
    if (workflowStage !== undefined) {
      task.workflowStage = workflowStage;
    }
  }

  private startEnqueuedTask(taskId: string, priority: boolean): void {
    if (!this.isRunning) this.start();
    if (priority) {
      this.executeTask(taskId).catch((error) => {
        logTaskQueue(`优先任务立即执行失败: ${error}`);
      });
    }
  }

  private isItemProcessing(itemId: number): boolean {
    for (const activeItemId of this.processingTasks.values()) {
      if (activeItemId === itemId) return true;
    }
    for (const task of this.tasks.values()) {
      if (task.itemId === itemId && task.status === TaskStatus.PROCESSING) {
        return true;
      }
    }
    return false;
  }

  private getTemplateOrThrow(templateId: string): ProcessingTemplate {
    const template = TemplateStore.getTemplate(templateId);
    if (!template) {
      throw new Error(
        getString("task-error-template-not-found", { args: { templateId } }),
      );
    }
    return template;
  }

  protected async runTemplate(
    template: ProcessingTemplate,
    item: Zotero.Item,
    options: TemplateExecutionOptions,
  ): Promise<TemplateExecutionResult> {
    return executeTemplate(template, item, options);
  }

  private formatUsageCacheSummary(usage?: TemplateUsageSummary): string {
    if (!usage) return "";
    const cached = usage.cachedInputTokens;
    const input = usage.inputTokens ?? 0;
    if (cached === undefined || input <= 0) return "";
    const rate = usage.cacheHitRate ?? computeCacheHitRate(usage);
    if (rate === undefined) return "";
    return getString("task-queue-cache-summary", {
      args: { rate: rate.toFixed(1), cached, input },
    });
  }

  private getEndpointGroupKey(
    template: ProcessingTemplate,
    globalEndpointId?: string,
  ): string {
    return resolveEndpointGroupKey(template.endpointId, globalEndpointId);
  }

  /**
   * 判断任务是否为可参与纯元数据跨论文聚合与粘性端点复用的独立纯元数据任务。
   * - 无 pipelineRunId 且本身不含 attachmentFulltext，或
   * - 所属流水线内所有模板均不含 attachmentFulltext，且当前任务未被同条流水线前置任务阻塞。
   */
  private isStandalonePureMetadataTask(
    task: TaskItem,
    index?: PipelineDependencyIndex,
  ): boolean {
    if (task.taskType !== "template" || !task.templateId) return false;
    const template = TemplateStore.getTemplate(task.templateId);
    if (!template || template.inputs.attachmentFulltext) return false;
    if (!task.pipelineRunId) return true;

    const siblings = index
      ? getPipelineGroupTasks(task, index)
      : Array.from(this.tasks.values()).filter(
          (sibling) =>
            sibling.itemId === task.itemId &&
            sibling.pipelineRunId === task.pipelineRunId,
        );
    for (const sibling of siblings) {
      if (!sibling.templateId) return false;
      const siblingTpl = TemplateStore.getTemplate(sibling.templateId);
      if (!siblingTpl || siblingTpl.inputs.attachmentFulltext) {
        return false;
      }
    }
    return index
      ? isTaskEligibleInIndex(task, index, this.storage.cleared)
      : isTaskPipelineEligible(task, this.tasks.values(), this.storage.cleared);
  }

  private cleanupPipelineContext(itemId: number, pipelineRunId?: string): void {
    if (!pipelineRunId) return;
    const runKey = `${itemId}::${pipelineRunId}`;
    const hasActive = Array.from(this.tasks.values()).some(
      (task) =>
        task.itemId === itemId &&
        task.pipelineRunId === pipelineRunId &&
        (task.status === TaskStatus.PENDING ||
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PROCESSING),
    );
    if (hasActive) return;
    this.pipelineContexts.delete(runKey);
    const prefix = `${runKey}::`;
    for (const key of Array.from(this.pipelineGroupContexts.keys())) {
      if (key.startsWith(prefix)) {
        this.pipelineGroupContexts.delete(key);
      }
    }
  }

  private cleanupOrphanedPipelineContexts(): void {
    const activeRunKeys = new Set<string>();
    for (const task of this.tasks.values()) {
      if (
        task.pipelineRunId &&
        (task.status === TaskStatus.PENDING ||
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PROCESSING)
      ) {
        activeRunKeys.add(`${task.itemId}::${task.pipelineRunId}`);
      }
    }
    for (const key of Array.from(this.pipelineContexts.keys())) {
      if (!activeRunKeys.has(key)) {
        this.pipelineContexts.delete(key);
      }
    }
    for (const key of Array.from(this.pipelineGroupContexts.keys())) {
      const parts = key.split("::");
      const runKey = `${parts[0]}::${parts[1]}`;
      if (!activeRunKeys.has(runKey)) {
        this.pipelineGroupContexts.delete(key);
      }
    }
  }

  private async prepareTemplatePipelineContext(
    task: TaskItem,
    template: ProcessingTemplate,
    item: Zotero.Item,
    isStandaloneMeta: boolean,
  ): Promise<{
    pipelineContext?: TemplatePipelineSharedContext;
    runContext?: TemplatePipelineSharedContext;
  }> {
    const cacheOptEnabled = getPref("enablePromptCacheOptimization") === true;

    // 无 pipelineRunId 的独立任务
    if (!task.pipelineRunId) {
      if (
        cacheOptEnabled &&
        !template.inputs.attachmentFulltext &&
        !template.endpointId?.trim()
      ) {
        if (this.lastCompletedStandaloneMeta?.endpointId) {
          return {
            pipelineContext: {
              pinnedEndpointId: this.lastCompletedStandaloneMeta.endpointId,
            },
          };
        }
        try {
          const endpoint = LLMService.acquireChatSessionEndpoint();
          return {
            pipelineContext: { pinnedEndpointId: endpoint.id },
          };
        } catch {
          return {};
        }
      }
      return {};
    }

    const runKey = `${task.itemId}::${task.pipelineRunId}`;
    let runCtx = this.pipelineContexts.get(runKey);
    if (!runCtx) {
      runCtx = {
        pipelineRunId: task.pipelineRunId,
        cachedRawAttachments: new Map(),
        cachedBuiltPayloads: new Map(),
      };
      this.pipelineContexts.set(runKey, runCtx);
    } else {
      runCtx.cachedRawAttachments ??= new Map();
      runCtx.cachedBuiltPayloads ??= new Map();
    }

    // 关闭缓存优化时，不启用跨模板自动共享全文/三层纯元数据合并与全局端点粘性，
    // 但仍保留同流水线按 pdfMode 复用已提取的原始文档以避免重复调用 MinerU。
    if (!cacheOptEnabled) {
      return {
        pipelineContext: {
          pipelineRunId: task.pipelineRunId,
          cachedRawAttachments: runCtx.cachedRawAttachments,
          cachedBuiltPayloads: runCtx.cachedBuiltPayloads,
        },
        runContext: runCtx,
      };
    }

    const currentOrder = task.pipelineOrder ?? 0;
    const remainingTasks = Array.from(this.tasks.values())
      .filter(
        (sibling) =>
          sibling.itemId === task.itemId &&
          sibling.pipelineRunId === task.pipelineRunId &&
          (sibling.pipelineOrder ?? 0) >= currentOrder &&
          (sibling.id === task.id ||
            sibling.status === TaskStatus.PENDING ||
            sibling.status === TaskStatus.PRIORITY ||
            sibling.status === TaskStatus.PROCESSING),
      )
      .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

    const remainingResolved: ProcessingTemplate[] = [];
    for (const sibling of remainingTasks) {
      if (sibling.id === task.id) {
        remainingResolved.push(template);
      } else if (sibling.templateId) {
        const siblingTpl = TemplateStore.getTemplate(sibling.templateId);
        if (siblingTpl) remainingResolved.push(siblingTpl);
      }
    }

    const usesGlobalRoute = !template.endpointId?.trim();
    const anyUsesGlobalRoute = remainingResolved.some(
      (tpl) => !tpl.endpointId?.trim(),
    );
    if (anyUsesGlobalRoute && !runCtx.pinnedEndpointId) {
      if (isStandaloneMeta && this.lastCompletedStandaloneMeta?.endpointId) {
        runCtx.pinnedEndpointId = this.lastCompletedStandaloneMeta.endpointId;
      } else {
        try {
          const endpoint = LLMService.acquireChatSessionEndpoint();
          runCtx.pinnedEndpointId = endpoint.id;
        } catch {
          // 无可用端点时保持未固定，由执行层报错或回退
        }
      }
    }

    // 使用固定后的全局端点作为默认分组键，使「全局路由解析为 A」和「显式绑定 A」归入同一共享组。
    const globalGroupEndpointId =
      runCtx.pinnedEndpointId || LLMService.previewDefaultEndpointId();
    const endpointGroupKey = this.getEndpointGroupKey(
      template,
      globalGroupEndpointId,
    );

    const baseGroupKey = `${runKey}::${endpointGroupKey}`;
    const existingGroupCtx = this.pipelineGroupContexts.get(baseGroupKey);
    const dynamicIncompatibleJoin = Boolean(
      existingGroupCtx &&
      existingGroupCtx.sharedInputs &&
      !existingGroupCtx.memberTemplateIds?.has(template.id) &&
      !isTemplateCompatibleWithExistingGroup(template, existingGroupCtx),
    );

    const groupKey = dynamicIncompatibleJoin
      ? `${baseGroupKey}::rebound::${template.id}`
      : baseGroupKey;
    let groupCtx = this.pipelineGroupContexts.get(groupKey);
    if (!groupCtx) {
      groupCtx = {
        pipelineRunId: task.pipelineRunId,
        endpointGroupKey,
        cachedRawAttachments: runCtx.cachedRawAttachments,
        cachedBuiltPayloads: runCtx.cachedBuiltPayloads,
      };
      this.pipelineGroupContexts.set(groupKey, groupCtx);
    } else {
      groupCtx.cachedRawAttachments ??= runCtx.cachedRawAttachments;
      groupCtx.cachedBuiltPayloads ??= runCtx.cachedBuiltPayloads;
    }
    if (usesGlobalRoute && runCtx.pinnedEndpointId) {
      groupCtx.pinnedEndpointId = runCtx.pinnedEndpointId;
    }

    const sameGroupTemplates = dynamicIncompatibleJoin
      ? [template]
      : remainingResolved.filter(
          (tpl) =>
            this.getEndpointGroupKey(tpl, globalGroupEndpointId) ===
            endpointGroupKey,
        );
    const hasExplicitBoundPeers = sameGroupTemplates.some((tpl) =>
      Boolean(tpl.endpointId?.trim()),
    );
    groupCtx.hasExplicitBoundPeers = Boolean(
      groupCtx.hasExplicitBoundPeers || hasExplicitBoundPeers,
    );
    if (!groupCtx.sharedInputs) {
      const mergedInputs = mergeTemplateInputsUnion(
        sameGroupTemplates.map((tpl) => tpl.inputs),
      );
      const libPolicy = resolveSharedLibraryFilterPolicy(sameGroupTemplates);
      if (!libPolicy.shareAllTags) {
        mergedInputs.libraryAllTags = false;
      }
      if (!libPolicy.shareAllCollections) {
        mergedInputs.libraryAllCollections = false;
      }
      groupCtx.sharedInputs = mergedInputs;
      groupCtx.sharedExcludeTagPrefixes = libPolicy.sharedExcludeTagPrefixes;
      groupCtx.sharedCollectionFilter = libPolicy.sharedCollectionFilter;
      groupCtx.memberTemplateIds = new Set(
        sameGroupTemplates.map((tpl) => tpl.id),
      );
    } else {
      groupCtx.memberTemplateIds ??= new Set();
      groupCtx.memberTemplateIds.add(template.id);
    }
    groupCtx.sameEndpointTemplateCount = Math.max(
      groupCtx.sameEndpointTemplateCount ?? 0,
      sameGroupTemplates.length,
    );

    if (!groupCtx.hasSharedFulltext) {
      const firstFulltextTpl = sameGroupTemplates.find(
        (tpl) => tpl.inputs.attachmentFulltext,
      );
      if (firstFulltextTpl) {
        const canShare = template.inputs.attachmentFulltext
          ? true
          : await ContentExtractor.hasUsableAnalyzableAttachment(item);
        if (canShare) {
          groupCtx.hasSharedFulltext = true;
          groupCtx.sharedPdfMode = firstFulltextTpl.pdfModeOverride || "mineru";
          groupCtx.sharedSendMineruImages =
            firstFulltextTpl.sendMineruImages !== false;
        }
      }
    }

    return { pipelineContext: groupCtx, runContext: runCtx };
  }

  private notifyDependencyChanges({
    newlyBlocked,
    refreshed,
    unblocked,
  }: ReturnType<typeof propagatePipelineBlocking>): void {
    for (const task of unblocked) {
      this.notifyProgress(task.id, 0, task.workflowStage || "");
    }
    for (const task of [...newlyBlocked, ...refreshed]) {
      this.notifyProgress(
        task.id,
        task.progress,
        task.error || getString("task-queue-status-blocked"),
        {
          stage: "blocked",
          label: getString("task-queue-status-blocked"),
          detail: task.error,
          updatedAt: task.stageUpdatedAt?.toISOString(),
        },
      );
    }
    for (const task of newlyBlocked) {
      this.notifyComplete(task.id, false, task.error);
    }
  }

  // ==================== 任务管理 ====================

  /**
   * 添加单个模板任务到队列
   */
  public async addTemplateTask(
    item: Zotero.Item,
    templateId: string,
    options?: AddTemplateTaskOptions,
  ): Promise<string> {
    if (this.storage.error) throw this.storage.error;
    if (!isQueueableAiSourceItem(item)) {
      logTaskQueue(`[zotero-aiuto] 跳过非顶层文献模板任务: ${item.id}`);
      throw new Error(getInvalidAiSourceItemMessage());
    }

    const template = this.getTemplateOrThrow(templateId);
    if (template.inputs.attachmentFulltext) {
      const usable = await ContentExtractor.hasUsableAnalyzableAttachment(item);
      if (
        !usable &&
        !(
          await evaluateTemplateExecution(
            template,
            item,
            buildItemContext(template, item),
            options?.forceOverwrite,
          )
        ).shouldSkip
      ) {
        throw new Error(
          await ContentExtractor.getUnavailableAttachmentMessage([item]),
        );
      }
    }

    const priority = Boolean(options?.priority);
    const forceOverwrite = Boolean(options?.forceOverwrite);
    const source: TaskSource = options?.source ?? "manual";
    const taskId = options?.rebuild
      ? getTemplateTaskId(
          item.id,
          template.id,
          "rebuild-" + options.rebuild.noteId,
        )
      : getTemplateTaskId(item.id, template.id);
    if (options?.rebuild && this.tasks.has(taskId)) {
      throw new Error(getString("collection-clean-rebuild-invalid"));
    }
    const taskOptions: TaskOptions = {
      ...(options?.rebuild && { rebuild: options.rebuild }),
      forceOverwrite,
      source,
    };

    if (this.tasks.has(taskId)) {
      const existing = this.tasks.get(taskId)!;
      if (
        this.processingTasks.has(taskId) ||
        existing.status === TaskStatus.PROCESSING
      ) {
        logTaskQueue(`模板任务正在执行，跳过重复入队: ${taskId}`);
        return taskId;
      }
      this.resetTaskForEnqueue(
        existing,
        priority,
        taskOptions,
        getString("task-stage-waiting-template", {
          args: { name: template.name },
        }),
      );
      existing.taskType = "template";
      existing.templateId = template.id;
      existing.templateName = template.name;
      existing.forceOverwrite = forceOverwrite;
      existing.skipReason = undefined;
      existing.blockedByTemplateIds = undefined;
      existing.outputSummary = undefined;
      await this.saveToStorage();
      this.notifyProgress(taskId, 0, existing.workflowStage || "");
      this.startEnqueuedTask(taskId, priority);
      return taskId;
    }

    const task: TaskItem = {
      id: taskId,
      itemId: item.id,
      title: String(item.getField("title") || ""),
      status: priority ? TaskStatus.PRIORITY : TaskStatus.PENDING,
      progress: 0,
      createdAt: new Date(),
      retryCount: 0,
      maxRetries: parseMaxRetries(getPref("maxRetries")),
      taskType: "template",
      templateId: template.id,
      templateName: template.name,
      forceOverwrite,
      workflowStage: getString("task-stage-waiting-template", {
        args: { name: template.name },
      }),
      options: taskOptions,
    };

    this.tasks.set(taskId, task);
    await this.saveToStorage();
    this.notifyProgress(taskId, 0, task.workflowStage || "");
    logTaskQueue(`添加模板任务: ${task.title} / ${template.name} (${taskId})`);
    this.startEnqueuedTask(taskId, priority);
    return taskId;
  }

  /**
   * 按有序列表将多份模板串联入队（归属同一 pipelineRunId，同条目严格串行）。
   */
  public async addTemplatePipeline(
    item: Zotero.Item,
    entries: TemplatePipelineEntry[],
    options?: AddTemplatePipelineOptions,
  ): Promise<string[]> {
    if (this.storage.error) throw this.storage.error;
    if (!isQueueableAiSourceItem(item)) {
      logTaskQueue(`[zotero-aiuto] 跳过非顶层文献模板流水线: ${item.id}`);
      throw new Error(getInvalidAiSourceItemMessage());
    }

    if (!Array.isArray(entries) || entries.length === 0) {
      return [];
    }

    const resolved = entries.map((entry) => ({
      template: this.getTemplateOrThrow(entry.templateId),
      dependsOnTemplateIds: Array.isArray(entry.dependsOnTemplateIds)
        ? Array.from(
            new Set(
              entry.dependsOnTemplateIds
                .map((id) => String(id || "").trim())
                .filter(Boolean),
            ),
          )
        : undefined,
    }));

    const priority = Boolean(options?.priority);
    const forceOverwrite = Boolean(options?.forceOverwrite);
    const source: TaskSource = options?.source ?? "manual";
    const pipelineRunId =
      options?.pipelineRunId?.trim() || generatePipelineRunId(item.id);
    const baseTime = Date.now();
    const maxRetries = parseMaxRetries(getPref("maxRetries"));
    const title = String(item.getField("title") || "");

    const siblings = Array.from(this.tasks.values()).filter(
      (task) => task.pipelineRunId === pipelineRunId && task.itemId === item.id,
    );
    const mayAppend = options?.mayAppend ?? Boolean(options?.pipelineRunId);
    siblings.sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

    const taskIds: string[] = [];
    for (let i = 0; i < resolved.length; i++) {
      const { template, dependsOnTemplateIds } = resolved[i];
      const taskId = getTemplateTaskId(item.id, template.id, pipelineRunId);
      const task: TaskItem = {
        id: taskId,
        itemId: item.id,
        title,
        status: priority ? TaskStatus.PRIORITY : TaskStatus.PENDING,
        progress: 0,
        createdAt: new Date(baseTime + i),
        retryCount: 0,
        maxRetries,
        taskType: "template",
        templateId: template.id,
        templateName: template.name,
        forceOverwrite,
        pipelineRunId,
        pipelineOrder: i,
        ...(dependsOnTemplateIds && dependsOnTemplateIds.length > 0
          ? { dependsOnTemplateIds }
          : {}),
        workflowStage: getString("task-stage-waiting-template", {
          args: { name: template.name },
        }),
        options: {
          forceOverwrite,
          source,
        },
      };
      // 单独插入每个前置，避免把同批新增的末尾任务也提到其依赖之前。
      const previous = siblings.findIndex((sibling) => sibling.id === taskId);
      if (previous >= 0) siblings.splice(previous, 1);
      const dependent = siblings.findIndex((sibling) =>
        sibling.dependsOnTemplateIds?.includes(template.id),
      );
      siblings.splice(dependent < 0 ? siblings.length : dependent, 0, task);
      this.storage.cleared.get(pipelineKey(task))?.delete(template.id);
      this.tasks.set(taskId, task);
      taskIds.push(taskId);
    }

    siblings.forEach((task, order) => {
      task.pipelineOrder = order;
      task.pipelineMayAppend = mayAppend || undefined;
    });
    const run = new Set([pipelineKey(siblings[0])]);
    if (!mayAppend) this.pruneClearedDependencies(run);
    const changes = propagatePipelineBlocking(
      this.tasks.values(),
      this.storage.cleared,
      run,
    );
    await this.saveToStorage();
    this.notifyDependencyChanges(changes);
    for (const taskId of taskIds) {
      const enqueuedTask = this.tasks.get(taskId);
      if (enqueuedTask && enqueuedTask.status !== TaskStatus.BLOCKED) {
        this.notifyProgress(taskId, 0, enqueuedTask.workflowStage || "");
      }
    }
    logTaskQueue(
      `添加模板流水线: ${title} (pipelineRunId=${pipelineRunId}, count=${taskIds.length})`,
    );

    if (!this.isRunning) {
      this.start();
    } else if (priority && !this.isBatchRunning) {
      void this.executeNextBatch();
    }

    return taskIds;
  }

  /**
   * 按全局启用的自动模板顺序清单入队。
   */
  public async addAutoTemplatePipeline(
    item: Zotero.Item,
    options?: AddAutoTemplatePipelineOptions,
  ): Promise<string[]> {
    const order = TemplateStore.getAutoRunTemplateOrder();
    const entries: TemplatePipelineEntry[] = [];
    for (const entry of order) {
      if (!entry.enabled) continue;
      const tpl = TemplateStore.getTemplate(entry.templateId);
      if (!tpl || !tpl.enabled) continue;
      entries.push({
        templateId: tpl.id,
        ...(entry.dependsOnTemplateIds?.length
          ? { dependsOnTemplateIds: entry.dependsOnTemplateIds }
          : {}),
      });
    }
    if (entries.length === 0) {
      return [];
    }
    return this.addTemplatePipeline(item, entries, {
      priority: options?.priority,
      forceOverwrite: options?.forceOverwrite,
      source: options?.source ?? "auto",
    });
  }

  /**
   * 清空指定文献和任务类型对应的队列记录。
   *
   * 用于批量删除 zotero-aiuto 笔记时同步移除旧任务，再按需要重新入普通队列。
   */
  public async clearTasksForItems(
    itemIds: Iterable<number>,
    templateIds?: Iterable<string>,
  ): Promise<number> {
    const itemIdSet = new Set(itemIds);
    if (itemIdSet.size === 0) {
      return 0;
    }

    const templateIdSet =
      templateIds !== undefined
        ? new Set(
            Array.from(templateIds)
              .map((id) => String(id || "").trim())
              .filter(Boolean),
          )
        : null;
    if (templateIdSet !== null && templateIdSet.size === 0) {
      return 0;
    }

    return this.removeMatchingTasks(
      (task) =>
        itemIdSet.has(task.itemId) &&
        (!templateIdSet ||
          (!!task.templateId && templateIdSet.has(task.templateId))),
    );
  }

  /** 自动扫描取消等待时，释放未被现有任务引用的前缀记录。 */
  public async finishPipeline(
    itemId: number,
    pipelineRunId: string,
  ): Promise<void> {
    const key = pipelineKey({ itemId, pipelineRunId });
    let changed = this.storage.cleared.has(key);
    for (const task of this.tasks.values()) {
      if (
        task.pipelineRunId === pipelineRunId &&
        task.itemId === itemId &&
        task.pipelineMayAppend
      ) {
        task.pipelineMayAppend = undefined;
        changed = true;
      }
    }
    if (!changed) return;
    this.pruneClearedDependencies(new Set([key]));
    await this.saveToStorage();
  }

  private pruneClearedDependencies(runs: Set<string>): void {
    if (!runs.size || !this.storage.cleared.size) return;
    const needed = new Map<string, Set<string>>();
    for (const task of this.tasks.values()) {
      if (!task.pipelineRunId || !task.dependsOnTemplateIds) continue;
      const key = pipelineKey(task);
      if (!runs.has(key)) continue;
      const ids = needed.get(key) ?? new Set<string>();
      for (const id of task.dependsOnTemplateIds) ids.add(id);
      needed.set(key, ids);
    }
    for (const key of runs) {
      const cleared = this.storage.cleared.get(key);
      if (!cleared) continue;
      for (const id of cleared) {
        if (!needed.get(key)?.has(id)) cleared.delete(id);
      }
      if (!cleared.size) this.storage.cleared.delete(key);
    }
  }

  private async removeMatchingTasks(
    matches: (task: TaskItem) => boolean,
  ): Promise<number> {
    const removedIds: string[] = [];
    const removedRunIds: string[] = [];
    const affectedRuns = new Set<string>();
    const closedRuns = new Set<string>();

    for (const [taskId, task] of Array.from(this.tasks.entries())) {
      if (!matches(task)) continue;

      if (task.status === TaskStatus.PROCESSING) {
        const controller = this.taskAbortControllers.get(taskId);
        controller?.abort(getString("provider-error-aborted"));
      }
      if (task.recovery?.runId) {
        removedRunIds.push(task.recovery.runId);
      }

      if (task.pipelineRunId && task.templateId) {
        const key = pipelineKey(task);
        affectedRuns.add(key);
        if (!task.pipelineMayAppend) closedRuns.add(key);
        if (
          task.status === TaskStatus.COMPLETED ||
          task.status === TaskStatus.SKIPPED
        ) {
          const satisfied = this.storage.cleared.get(key) ?? new Set<string>();
          satisfied.add(task.templateId);
          this.storage.cleared.set(key, satisfied);
        }
      }
      this.tasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      this.abortingTasks.delete(taskId);
      removedIds.push(taskId);
    }

    if (removedIds.length > 0) {
      this.pruneClearedDependencies(closedRuns);
      this.cleanupOrphanedPipelineContexts();
      const changes = affectedRuns.size
        ? propagatePipelineBlocking(
            this.tasks.values(),
            this.storage.cleared,
            affectedRuns,
          )
        : undefined;
      await this.saveToStorage();
      for (const runId of removedRunIds) {
        await RunCheckpointStore.remove(runId);
      }
      if (changes) this.notifyDependencyChanges(changes);
      for (const id of removedIds) this.notifyRemoved(id);
      logTaskQueue(`清空指定队列任务: ${removedIds.length} 个`);

      const hasPending = this.getAllTasks().some(
        (task) =>
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING,
      );
      if (!hasPending && this.processingTasks.size === 0) {
        this.stop();
      }
    }

    return removedIds.length;
  }

  /**
   * 移除任务
   *
   * @param taskId 任务ID
   */
  public async removeTask(taskId: string): Promise<void> {
    await this.removeMatchingTasks((task) => task.id === taskId);
  }

  /** 清空已完成的任务 */
  public async clearCompleted(ids?: string[]): Promise<void> {
    const selected = ids && new Set(ids);
    await this.removeMatchingTasks(
      (task) =>
        task.status === TaskStatus.COMPLETED &&
        (!selected || selected.has(task.id)),
    );
  }

  /**
   * 清空所有任务
   */
  public async clearAll(ids?: string[]): Promise<void> {
    const removedIds = [...this.tasks.keys()];
    if (ids) {
      const selected = new Set(ids);
      // 确认期间新增的任务仍需保留执行器和关联的流水线上下文。
      if (removedIds.some((id) => !selected.has(id))) {
        await this.removeMatchingTasks((task) => selected.has(task.id));
        return;
      }
    }
    // 停止执行器
    this.stop();

    this.taskAbortControllers.forEach((controller) => {
      controller.abort(getString("provider-error-aborted"));
    });
    this.taskAbortControllers.clear();
    this.abortingTasks.clear();

    // 清空队列
    this.tasks.clear();
    this.storage.cleared.clear();
    this.pipelineContexts.clear();
    this.pipelineGroupContexts.clear();
    this.lastCompletedStandaloneMeta = null;

    await this.saveToStorage();
    await RunCheckpointStore.clearAll();
    for (const id of removedIds) this.notifyRemoved(id);
    logTaskQueue("清空所有任务");
  }

  /**
   * 设置任务优先级
   *
   * @param taskId 任务ID
   * @param priority 是否优先
   */
  public async setTaskPriority(
    taskId: string,
    priority: boolean,
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return;
    }

    if (task.status === TaskStatus.FAILED && priority) {
      return this.retryTask(taskId);
    }

    if (task.status === TaskStatus.PENDING) {
      task.status = priority ? TaskStatus.PRIORITY : TaskStatus.PENDING;
      await this.saveToStorage();
      logTaskQueue(`任务 ${taskId} 优先级已更新: ${priority}`);
    }
  }

  public canRetryTask(taskId: string): boolean {
    return (
      this.tasks.get(taskId)?.status === TaskStatus.FAILED &&
      !this.processingTasks.has(taskId)
    );
  }

  public hasPartialRecovery(task: TaskItem | undefined): boolean {
    return hasTaskPartialRecovery(task);
  }

  public canResumeTask(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || this.processingTasks.has(taskId)) return false;
    return (
      (task.status === TaskStatus.FAILED ||
        task.status === TaskStatus.ABORTED) &&
      hasTaskPartialRecovery(task)
    );
  }

  /** 重试失败任务，或按显式恢复策略恢复/重跑含部分提交的失败与终止任务 */
  public async retryTask(
    taskId: string,
    options?: RetryTaskOptions,
  ): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || this.processingTasks.has(taskId)) return;

    const isFailed = task.status === TaskStatus.FAILED;
    const isResumableAborted =
      task.status === TaskStatus.ABORTED &&
      Boolean(options?.mode) &&
      hasTaskPartialRecovery(task);
    if (!isFailed && !isResumableAborted) return;

    const effectiveMode: TaskRetryMode =
      options?.mode ??
      (hasTaskPartialRecovery(task) ? "resumeFailed" : "restart");

    if (effectiveMode === "resumeFailed" && hasTaskPartialRecovery(task)) {
      task.retryMode = "resumeFailed";
    } else {
      if (task.recovery?.runId) {
        await RunCheckpointStore.remove(task.recovery.runId);
      }
      task.recovery = undefined;
      task.retryMode = "restart";
      task.committedActions = undefined;
      task.outputs = undefined;
      task.outputSummary = undefined;
    }

    // 重置任务状态
    task.status = TaskStatus.PRIORITY; // 优先重试
    task.progress = 0;
    task.error = undefined;
    task.errorDetails = undefined;
    task.retryCount = 0;
    task.retryPending = undefined;
    task.startedAt = undefined;
    task.completedAt = undefined;
    task.duration = undefined;
    task.usageSummary = undefined;
    task.createdAt = new Date();
    task.stage = undefined;
    task.stageLabel = undefined;
    task.stageDetail = undefined;
    task.stageUpdatedAt = undefined;
    task.workflowStage = task.templateName
      ? getString("task-stage-waiting-template", {
          args: { name: task.templateName },
        })
      : undefined;
    this.abortingTasks.delete(taskId);

    const changes = task.pipelineRunId
      ? propagatePipelineBlocking(
          this.tasks.values(),
          this.storage.cleared,
          new Set([pipelineKey(task)]),
        )
      : undefined;
    await this.saveToStorage();
    this.notifyProgress(taskId, 0, task.workflowStage || "");
    if (changes) this.notifyDependencyChanges(changes);
    const unblocked = changes?.unblocked ?? [];
    logTaskQueue(
      `重试任务: ${taskId}${unblocked.length > 0 ? `（已恢复 ${unblocked.length} 个下游阻断任务）` : ""}`,
    );

    // 确保执行器正在运行
    if (!this.isRunning) {
      this.start();
    }
  }

  /**
   * 终止正在执行的 AI 总结 / AI 精读任务
   *
   * @param taskId 任务ID
   */
  public async abortTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== TaskStatus.PROCESSING) {
      return;
    }

    this.abortingTasks.add(taskId);
    const completedAt = new Date();
    task.status = TaskStatus.ABORTED;
    task.workflowStage = getString("progress-aborted");
    task.error = getString("provider-error-aborted");
    task.errorDetails = getTaskAbortDetail();
    task.completedAt = completedAt;
    if (task.startedAt) {
      task.duration = Math.floor(
        (completedAt.getTime() - task.startedAt.getTime()) / 1000,
      );
    }

    const controller = this.taskAbortControllers.get(taskId);
    if (controller) {
      controller.abort(getString("provider-error-aborted"));
    }

    await this.saveToStorage();
    this.notifyProgress(taskId, task.progress, getString("progress-aborted"));
    logTaskQueue(`用户终止任务: ${task.title} (${taskId})`);
  }

  // ==================== 队列查询 ====================

  /**
   * 获取所有任务
   */
  public getAllTasks(): TaskItem[] {
    return Array.from(this.tasks.values());
  }

  /**
   * 获取队列统计信息
   */
  public getStats(): QueueStats {
    const tasks = this.getAllTasks();
    const total = tasks.length;
    const pending = tasks.filter((t) => t.status === TaskStatus.PENDING).length;
    const priority = tasks.filter(
      (t) => t.status === TaskStatus.PRIORITY,
    ).length;
    const processing = tasks.filter(
      (t) => t.status === TaskStatus.PROCESSING,
    ).length;
    const completed = tasks.filter(
      (t) => t.status === TaskStatus.COMPLETED,
    ).length;
    const skipped = tasks.filter((t) => t.status === TaskStatus.SKIPPED).length;
    const blocked = tasks.filter((t) => t.status === TaskStatus.BLOCKED).length;
    const failed = tasks.filter((t) => t.status === TaskStatus.FAILED).length;

    const successRate =
      total > 0
        ? Math.round((completed / (completed + failed)) * 100) || 0
        : 100;

    return {
      total,
      pending,
      priority,
      processing,
      completed,
      skipped,
      blocked,
      failed,
      aborted: tasks.filter((t) => t.status === TaskStatus.ABORTED).length,
      successRate,
    };
  }

  /**
   * 获取单个任务
   *
   * @param taskId 任务ID
   */
  public getTask(taskId: string): TaskItem | undefined {
    return this.tasks.get(taskId);
  }

  // ==================== 执行器控制 ====================

  /**
   * 按当前执行间隔重建定时器
   *
   * 调用方需保证执行器处于运行状态；已存在的定时器会先被清除。
   */
  private startExecutorTimer(): void {
    if (this.executorTimerId !== null) {
      clearInterval(this.executorTimerId);
      this.executorTimerId = null;
    }

    this.executorTimerId = globalThis.setInterval(() => {
      this.executeNextBatch();
    }, this.executionInterval) as unknown as number;
  }

  /**
   * 启动队列执行器
   */
  public start(): void {
    if (this.isShutDown || this.storage?.error) return;
    if (this.isRunning) {
      logTaskQueue("队列执行器已在运行");
      return;
    }

    this.isRunning = true;
    logTaskQueue("启动队列执行器");

    // 立即执行一次
    this.executeNextBatch();

    // 设置定时器
    this.startExecutorTimer();
  }

  /**
   * 停止队列执行器
   */
  public stop(): void {
    if (!this.isRunning) {
      return;
    }

    this.isRunning = false;
    this.isBatchRunning = false;

    if (this.executorTimerId !== null) {
      clearInterval(this.executorTimerId);
      this.executorTimerId = null;
    }
    if (this.pipelineAdvanceTimerId !== null) {
      clearTimeout(this.pipelineAdvanceTimerId);
      this.pipelineAdvanceTimerId = null;
    }

    logTaskQueue("停止队列执行器");
  }

  /** Stop dispatch and keep late completions from overwriting the next instance's snapshot. */
  public shutdown(): void {
    this.isShutDown = true;
    this.stop();
    for (const controller of this.taskAbortControllers.values()) {
      controller.abort();
    }
  }

  /**
   * 重新读取设置并应用到正在运行的执行器
   *
   * 供设置页保存批次大小/执行间隔后调用，避免重启 Zotero 才生效。
   */
  public reloadSettings(): void {
    const previousInterval = this.executionInterval;
    this.loadSettings();

    if (this.isRunning && this.executionInterval !== previousInterval) {
      this.startExecutorTimer();
    }

    logTaskQueue(
      `重新加载执行器设置: 批次大小=${this.batchSize}, 间隔=${this.executionInterval / 1000}秒`,
    );
  }

  /**
   * 重启后恢复待处理任务
   *
   * 若队列中存在非用户删除的 pending/priority 任务，则启动执行器。
   *
   * @returns 是否启动了执行器
   */
  public resumePendingTasks(): boolean {
    if (this.isShutDown || this.isRunning || this.storage?.error) {
      return false;
    }

    const hasRunnableTask = this.getAllTasks().some(
      (task) =>
        task.status === TaskStatus.PRIORITY ||
        task.status === TaskStatus.PENDING,
    );
    if (!hasRunnableTask) {
      return false;
    }

    logTaskQueue("发现待处理任务，恢复队列执行器");
    this.start();
    return true;
  }

  // ==================== 任务执行 ====================

  /**
   * 执行下一批任务
   *
   * 并行执行最多 batchSize 个不同文献条目的任务：
   * - 同一 itemId 同一时刻最多只有 1 个任务处于 PROCESSING
   * - 同一 pipelineRunId 下的任务严格按 pipelineOrder 升序出队
   */
  private async executeNextBatch(): Promise<void> {
    if (this.isShutDown || this.isBatchRunning || this.storage?.error) {
      return;
    }

    this.isBatchRunning = true;
    const progressedPipelineIds = new Set<string>();

    try {
      // 先推进已失败/被阻断前置依赖的阻断传播
      const changes = propagatePipelineBlocking(
        this.tasks.values(),
        this.storage.cleared,
      );
      if (
        changes.newlyBlocked.length ||
        changes.refreshed.length ||
        changes.unblocked.length
      ) {
        await this.saveToStorage();
        this.notifyDependencyChanges(changes);
      }

      const {
        tasksToExecute,
        pendingCount,
        progressedPipelineIds: selectedPipelineIds,
      } = selectTaskBatch(
        this.tasks,
        this.processingTasks,
        this.batchSize,
        this.lastCompletedStandaloneMeta,
        (task, index) => this.isStandalonePureMetadataTask(task, index),
        this.storage.cleared,
      );
      for (const id of selectedPipelineIds) progressedPipelineIds.add(id);
      if (pendingCount === 0) {
        logTaskQueue("没有待处理的任务");
        return;
      }

      if (tasksToExecute.length === 0) {
        logTaskQueue("所有待处理任务均被同条目执行中任务阻塞");
        return;
      }

      logTaskQueue(
        `开始并行执行批次任务: ${tasksToExecute.length} 个 (批次大小=${this.batchSize})`,
      );

      // 首次并发批次若包含多个同模板的独立纯元数据任务，先固定粘性端点避免轮询拆散
      if (
        getPref("enablePromptCacheOptimization") === true &&
        !this.lastCompletedStandaloneMeta?.endpointId
      ) {
        const metaTemplateCounts = new Map<string, number>();
        for (const candidate of tasksToExecute) {
          if (
            !candidate.templateId ||
            !this.isStandalonePureMetadataTask(candidate)
          ) {
            continue;
          }
          const tpl = TemplateStore.getTemplate(candidate.templateId);
          if (!tpl || tpl.endpointId?.trim()) continue;
          metaTemplateCounts.set(
            candidate.templateId,
            (metaTemplateCounts.get(candidate.templateId) ?? 0) + 1,
          );
        }
        for (const [templateId, count] of metaTemplateCounts.entries()) {
          if (count >= 2) {
            try {
              const endpoint = LLMService.acquireChatSessionEndpoint();
              this.lastCompletedStandaloneMeta = {
                templateId,
                endpointId: endpoint.id,
              };
            } catch {
              // 无可用端点时交由任务执行阶段报错
            }
            break;
          }
        }
      }

      // 并行执行本批选中任务（均来自不同 itemId）
      const taskPromises = tasksToExecute.map(async (task) => {
        logTaskQueue(`启动任务: ${task.title}`);
        const wasQuickFail = await this.executeTask(task.id);
        return { taskId: task.id, title: task.title, wasQuickFail };
      });

      // 等待所有任务完成
      const results = await Promise.all(taskPromises);

      // 统计结果
      const llmTasksProcessed = results.filter((r) => !r.wasQuickFail).length;
      const quickFailCount = results.filter((r) => r.wasQuickFail).length;

      logTaskQueue(
        `批次执行完成，实际处理 ${llmTasksProcessed} 个任务，快速失败 ${quickFailCount} 个`,
      );
    } catch (error) {
      if (!this.storage.error) throw error;
    } finally {
      this.isBatchRunning = false;

      const hasPending = this.getAllTasks().some(
        (task) =>
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING,
      );

      if (!hasPending && this.processingTasks.size === 0 && this.isRunning) {
        this.stop();
      } else {
        this.scheduleNextBatch(progressedPipelineIds);
      }
    }
  }

  private scheduleNextBatch(progressedPipelineIds?: Set<string>): void {
    if (
      !this.isRunning ||
      this.isShutDown ||
      this.isBatchRunning ||
      this.storage.error ||
      this.pipelineAdvanceTimerId !== null ||
      this.processingTasks.size >= this.batchSize
    )
      return;

    const optimize = getPref("enablePromptCacheOptimization") === true;
    let index: PipelineDependencyIndex | undefined;
    let runnable = false;
    for (const task of this.tasks.values()) {
      if (!(
        task.status === TaskStatus.PRIORITY ||
        (task.status === TaskStatus.PENDING &&
          (optimize ||
            (task.pipelineRunId &&
              progressedPipelineIds?.has(task.pipelineRunId))))
      )) {
        continue;
      }
      index ??= buildPipelineDependencyIndex(
        this.tasks.values(),
        this.processingTasks,
      );
      if (index.processingItemIds.has(task.itemId)) continue;
      if (isTaskEligibleInIndex(task, index, this.storage.cleared)) {
        runnable = true;
        break;
      }
    }
    if (!runnable) return;
    this.pipelineAdvanceTimerId = globalThis.setTimeout(() => {
      this.pipelineAdvanceTimerId = null;
      void this.executeNextBatch();
    }, 0) as unknown as number;
  }

  /**
   * 执行单个任务
   *
   * @param taskId 任务ID
   * @returns 是否为快速失败（无 PDF 附件），用于批次配额判断
   */
  private async executeTask(taskId: string): Promise<boolean> {
    if (this.isShutDown) return false;
    const task = this.tasks.get(taskId);
    if (!task) {
      return false;
    }
    if (
      task.status !== TaskStatus.PENDING &&
      task.status !== TaskStatus.PRIORITY
    )
      return false;

    // 执行前检查串联前置依赖是否已失败/阻断
    if (task.pipelineRunId) {
      const changes = propagatePipelineBlocking(
        this.tasks.values(),
        this.storage.cleared,
        new Set([pipelineKey(task)]),
      );
      if (
        changes.newlyBlocked.length ||
        changes.refreshed.length ||
        changes.unblocked.length
      ) {
        await this.saveToStorage();
        this.notifyDependencyChanges(changes);
      }
      if ((task.status as TaskStatus) === TaskStatus.BLOCKED) {
        return true;
      }
    }

    // 所有入口在最后一次异步等待后同步检查并占用名额。
    if (
      this.isShutDown ||
      this.storage.error ||
      this.tasks.get(taskId) !== task ||
      (task.status !== TaskStatus.PENDING &&
        task.status !== TaskStatus.PRIORITY) ||
      this.processingTasks.size >= this.batchSize ||
      this.isItemProcessing(task.itemId) ||
      !isTaskPipelineEligible(task, this.tasks.values(), this.storage.cleared)
    )
      return false;
    this.processingTasks.set(taskId, task.itemId);
    const retryPending = task.retryPending;
    if (retryPending) {
      task.retryCount++;
      task.retryPending = undefined;
    }
    const priorRetryMode = task.retryMode;
    const isResumeFailed =
      priorRetryMode === "resumeFailed" && hasTaskPartialRecovery(task);
    const priorRecovery = task.recovery;
    const priorOutputs = isResumeFailed ? [...(task.outputs ?? [])] : [];
    const priorCommittedActions = isResumeFailed
      ? task.committedActions
        ? [...task.committedActions]
        : undefined
      : undefined;
    const previousOutputSummary = isResumeFailed
      ? task.outputSummary
      : undefined;
    const staleRunIdToClean =
      !isResumeFailed && priorRecovery?.runId ? priorRecovery.runId : undefined;
    const runId = isResumeFailed
      ? priorRecovery!.runId
      : generateRunId(task.templateId || "template", task.itemId);

    task.status = TaskStatus.PROCESSING;
    task.startedAt = new Date();
    task.progress = 0;
    task.error = undefined;
    task.errorDetails = undefined;
    task.skipReason = undefined;
    task.blockedByTemplateIds = undefined;
    task.workflowStage = undefined;
    task.stage = undefined;
    task.stageLabel = undefined;
    task.stageDetail = undefined;
    task.stageUpdatedAt = undefined;
    task.retryMode = undefined;
    if (isResumeFailed) {
      task.outputs = [...priorOutputs];
      task.committedActions = priorCommittedActions;
      task.outputSummary = previousOutputSummary;
    } else {
      task.recovery = {
        runId,
        templateId: task.templateId || "",
        completedStepIds: [],
        committedActions: [],
      };
      task.outputs = undefined;
      task.outputSummary = undefined;
      task.committedActions = undefined;
    }
    this.abortingTasks.delete(taskId);
    const abortController = createTaskAbortController();
    this.taskAbortControllers.set(taskId, abortController);
    try {
      await this.saveToStorage();
    } catch (error) {
      task.status = TaskStatus.PENDING;
      if (retryPending) {
        task.retryCount--;
        task.retryPending = true;
      }
      task.retryMode = priorRetryMode;
      task.recovery = priorRecovery;
      task.outputs = priorOutputs.length ? priorOutputs : undefined;
      task.committedActions = priorCommittedActions;
      task.outputSummary = previousOutputSummary;
      this.processingTasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      throw error;
    }
    if (staleRunIdToClean) {
      await RunCheckpointStore.remove(staleRunIdToClean);
    }
    const isTemplateTask = task.taskType === "template";
    const startedMessage = getString("task-started-template", {
      args: { name: task.templateName || task.templateId || "" },
    });
    const startedLabel = getString("task-stage-processing-template", {
      args: { name: task.templateName || task.templateId || "" },
    });
    this.updateTaskProgress(task, task.progress, startedMessage, {
      stage: "preparing",
      label: startedLabel,
      detail: getString("task-detail-started", {
        args: { title: task.title },
      }),
    });

    logTaskQueue(`开始执行任务: ${task.title} (${taskId})`);

    try {
      // 获取 Zotero Item
      const item = await Zotero.Items.getAsync(task.itemId);
      if (!item) {
        throw new Error(getString("task-error-item-not-found"));
      }

      if (!isQueueableAiSourceItem(item)) {
        task.status = TaskStatus.SKIPPED;
        task.skipReason = getInvalidAiSourceItemMessage();
        task.progress = 100;
        task.completedAt = new Date();
        task.workflowStage = getString("task-detail-non-paper-skipped");
        task.error = undefined;
        task.errorDetails = undefined;
        this.notifyProgress(taskId, 100, getInvalidAiSourceItemMessage());
        this.notifyComplete(taskId, false, getInvalidAiSourceItemMessage());
        logTaskQueue(
          `[zotero-aiuto] 任务目标不是顶层文献，已跳过执行: ${task.title} (${taskId})`,
        );
        return false;
      }

      if (isTemplateTask) {
        const template = this.getTemplateOrThrow(task.templateId || "");
        task.templateName = template.name;

        let skipWithoutUsableAttachment = false;
        if (template.inputs.attachmentFulltext) {
          this.updateTaskProgress(
            task,
            5,
            getString("task-detail-checking-pdf-attachment"),
            {
              stage: "pdf-checking",
              label: getString("progress-pdf-checking"),
              detail: getString("task-detail-checking-pdf-attachment"),
            },
          );
          const hasAnalyzable =
            await ContentExtractor.hasAnalyzableAttachment(item);
          if (
            !hasAnalyzable ||
            !(await ContentExtractor.hasUsableAnalyzableAttachment(item))
          ) {
            skipWithoutUsableAttachment = (
              await evaluateTemplateExecution(
                template,
                item,
                buildItemContext(template, item),
                task.forceOverwrite ?? task.options?.forceOverwrite,
                isResumeFailed ? "resumeFailed" : undefined,
              )
            ).shouldSkip;
            if (!hasAnalyzable && !skipWithoutUsableAttachment) {
              throw new Error(getNoPdfErrorMessage());
            }
          }
        }

        const isStandaloneMeta = this.isStandalonePureMetadataTask(task);
        const { pipelineContext, runContext } = skipWithoutUsableAttachment
          ? {}
          : await this.prepareTemplatePipelineContext(
              task,
              template,
              item,
              isStandaloneMeta,
            );

        let extractionFallbackDetail = "";
        const executionOptions: TemplateExecutionOptions = {
          automatic: task.options?.source === "auto",
          runId,
          ...(isResumeFailed
            ? { recoveryMode: "resumeFailed" as const, recovery: task.recovery }
            : {}),
          onRecoveryStateChange: async (nextRecovery) => {
            task.recovery = nextRecovery;
            const synced = syncCommittedActionTypes(nextRecovery);
            if (synced) task.committedActions = synced;
            await this.saveToStorage();
          },
          onActionResult: (action) => {
            if (action.resumedFromRecovery) return;
            task.outputs = mergeTaskOutputs(
              task.outputs ?? [],
              describeOutputs(action, task.itemId),
              task.itemId,
            );
          },
          onActionCommitted: async (action, record) => {
            if (record) {
              task.recovery ??= {
                runId: record.runId,
                templateId: task.templateId || "",
                completedStepIds: [],
                committedActions: [],
              };
              const idx = task.recovery.committedActions.findIndex(
                (entry) => entry.actionKey === record.actionKey,
              );
              if (idx >= 0) {
                task.recovery.committedActions[idx] = record;
              } else {
                task.recovery.committedActions.push(record);
              }
              if (
                !record.slotPartial &&
                task.recovery.failedActionKey === record.actionKey
              ) {
                task.recovery.failedActionKey = undefined;
                task.recovery.failedReason = undefined;
              }
              task.committedActions = syncCommittedActionTypes(task.recovery);
            } else {
              (task.committedActions ??= []).push(action.type);
            }
            task.outputSummary = summarizeOutputs(task.outputs ?? []);
            await this.saveToStorage();
          },
          forceOverwrite: Boolean(
            task.forceOverwrite ?? task.options?.forceOverwrite,
          ),
          abortSignal: abortController.signal,
          ...(pipelineContext ? { pipelineContext } : {}),
          onProgress: (info) => {
            if (info.extractionFallback)
              extractionFallbackDetail = info.message;
            const mappedStage: TaskStage =
              info.stage === "skipped"
                ? "skipped"
                : info.stage === "completed"
                  ? "completed"
                  : info.stage === "extracting"
                    ? "pdf-extracting"
                    : info.stage === "chapter-planning" ||
                        info.stage === "chapter-confirming"
                      ? "deepread-planning"
                      : info.stage === "chapter"
                        ? "deepread-round"
                        : info.stage === "actions"
                          ? "saving-note"
                          : "preparing";
            this.updateTaskProgress(task, info.progress, info.message, {
              stage: mappedStage,
              label: info.message,
              detail: info.stepName || info.chapterTitle,
              currentRound: info.chapterIndex,
              totalRounds: info.chapterTotal,
            });
          },
        };
        const result = task.options?.rebuild
          ? await rebuildNote(
              item,
              template,
              task.options.rebuild,
              executionOptions,
              this.runTemplate.bind(this),
            )
          : await this.runTemplate(template, item, executionOptions);

        if (this.abortingTasks.has(taskId) || abortController.signal.aborted) {
          throw new Error(getString("provider-error-aborted"));
        }

        const completedAt = new Date();
        task.completedAt = completedAt;
        task.duration = task.startedAt
          ? Math.floor(
              (completedAt.getTime() - task.startedAt.getTime()) / 1000,
            )
          : 0;

        if (result.status === "skipped") {
          task.status = TaskStatus.SKIPPED;
          task.usageSummary = undefined;
          task.skipReason =
            result.skipResult?.reason ||
            getString("template-progress-skipped", {
              args: { name: template.name },
            });
          task.outputSummary = task.skipReason;
          if (task.recovery?.runId) {
            await RunCheckpointStore.remove(task.recovery.runId);
          }
          task.recovery = undefined;
          task.retryMode = undefined;
          this.updateTaskProgress(task, 100, task.skipReason, {
            stage: "skipped",
            label: getString("task-queue-status-skipped"),
            detail: task.skipReason,
          });
          await this.saveToStorage();
          this.notifyComplete(taskId, true);
          logTaskQueue(
            `模板任务已跳过: ${task.title} / ${template.name} (${task.skipReason})`,
          );
          return true;
        }

        if (runContext && !template.endpointId?.trim()) {
          const effectiveEndpointId =
            result.lastResponse?.endpointId ||
            pipelineContext?.pinnedEndpointId;
          if (effectiveEndpointId) {
            runContext.pinnedEndpointId = effectiveEndpointId;
          }
        }

        task.status = TaskStatus.COMPLETED;
        const actions = [
          ...result.stepResults.flatMap((step) => step.actionResults || []),
          ...result.actionResults,
        ];
        if (isResumeFailed && priorOutputs.length > 0) {
          const newOutputs = actions
            .filter((action) => !action.resumedFromRecovery)
            .flatMap((action) => describeOutputs(action, task.itemId));
          task.outputs = mergeTaskOutputs(
            priorOutputs,
            newOutputs,
            task.itemId,
          );
        } else {
          task.outputs = actions.flatMap((action) =>
            describeOutputs(action, task.itemId),
          );
        }
        task.committedActions = actions
          .filter((action) => action.status === "completed")
          .map((action) => action.type);
        if (task.recovery?.runId) {
          await RunCheckpointStore.remove(task.recovery.runId);
        }
        task.recovery = undefined;
        task.retryMode = undefined;
        task.usageSummary = result.usageSummary;
        const cacheSummary = this.formatUsageCacheSummary(result.usageSummary);
        const warningDetails = (result.warnings || []).filter(Boolean);
        task.outputSummary = [
          summarizeOutputs(task.outputs),
          cacheSummary,
          extractionFallbackDetail,
          ...warningDetails,
        ]
          .filter(Boolean)
          .join("\n");
        if (isStandaloneMeta) {
          this.lastCompletedStandaloneMeta = {
            templateId: template.id,
            endpointId:
              result.lastResponse?.endpointId ||
              pipelineContext?.pinnedEndpointId ||
              template.endpointId,
          };
        } else {
          this.lastCompletedStandaloneMeta = null;
        }
        this.updateTaskProgress(
          task,
          100,
          getString("task-queue-detail-task-completed"),
          {
            stage: "completed",
            label: getString("progress-completed"),
            detail: task.outputSummary,
          },
        );
        await this.saveToStorage();
        this.notifyComplete(taskId, true);
        logTaskQueue(
          `模板任务完成: ${task.title} / ${template.name} (耗时${task.duration}秒)`,
        );
        return false;
      }

      throw new Error(
        getString("task-error-template-not-found", {
          args: { templateId: task.templateId || "" },
        }),
      );
    } catch (error: any) {
      if (this.storage.error) {
        if (task.status === TaskStatus.PROCESSING) {
          task.status = TaskStatus.FAILED;
          task.stage = "failed";
          task.outputSummary = summarizeOutputs(task.outputs ?? [], true);
          task.error = getString("task-queue-storage-interrupted");
          task.errorDetails = [
            task.error,
            ...(task.committedActions || []),
          ].join("\n");
        }
        throw error;
      }
      // 任务失败
      if (error instanceof LLMIncompleteError)
        task.progress = Math.min(task.progress || 0, 95);
      const isChapterConfirmCancelled =
        (error as { chapterConfirmCancelled?: unknown })
          ?.chapterConfirmCancelled === true;
      const isTaskAborted =
        isChapterConfirmCancelled ||
        this.abortingTasks.has(taskId) ||
        abortController.signal.aborted ||
        isAbortError(error, abortController.signal);
      const failedAtStage = task.workflowStage;
      const rawAbortMessage =
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : "";
      const isCustomAbortReason =
        !this.abortingTasks.has(taskId) &&
        error instanceof LLMRequestAbortError &&
        Boolean(rawAbortMessage) &&
        rawAbortMessage !== getString("provider-error-aborted");
      const customCancelMessage = isChapterConfirmCancelled
        ? rawAbortMessage ||
          getString("template-error-chapter-confirm-cancelled")
        : isCustomAbortReason
          ? rawAbortMessage
          : "";
      task.error = isTaskAborted
        ? customCancelMessage ||
          getTaskErrorMessage(error) ||
          getString("provider-error-aborted")
        : getTaskErrorMessage(error);
      const suppressTaskRetry =
        Boolean(task.committedActions?.length) ||
        shouldSuppressTaskRetry(error, task);

      // 无 PDF 附件错误直接标记失败，不重试（用户需要手动添加 PDF）
      const isNoPdfError = task.error === getNoPdfErrorMessage();
      const isTemplateNotFound =
        task.taskType === "template" &&
        task.error ===
          getString("task-error-template-not-found", {
            args: { templateId: task.templateId || "" },
          });
      const retryDecision = applyRetryPolicy(
        task,
        isTaskAborted ||
          isNoPdfError ||
          isTemplateNotFound ||
          suppressTaskRetry,
      );
      if (isTaskAborted) task.status = TaskStatus.ABORTED;
      if (task.recovery) {
        if (hasTaskPartialRecovery(task)) {
          const failedKey = (error as { failedActionKey?: unknown })
            ?.failedActionKey;
          if (typeof failedKey === "string" && failedKey) {
            task.recovery.failedActionKey = failedKey;
          }
          task.recovery.failedReason = task.error;
          const synced = syncCommittedActionTypes(task.recovery);
          if (synced) task.committedActions = synced;
          if (retryDecision === "retry") {
            task.retryMode = "resumeFailed";
          }
        } else {
          const emptyRunId = task.recovery.runId;
          task.recovery = undefined;
          if (emptyRunId) {
            await RunCheckpointStore.remove(emptyRunId);
          }
        }
      }
      if (retryDecision !== "retry") {
        task.outputSummary = summarizeOutputs(
          task.outputs ?? [],
          !isTaskAborted,
        );
      }
      if (retryDecision === "suppressed") {
        logTaskQueue(
          isTaskAborted
            ? `任务已终止: ${task.title}`
            : isNoPdfError
              ? `任务失败（无 PDF 附件）: ${task.title}`
              : `任务失败（错误不适合自动重试）: ${task.title}`,
        );
      } else if (retryDecision === "retry") {
        logTaskQueue(
          `任务失败,将重试 (${task.retryCount + 1}/${task.maxRetries}): ${task.title}`,
        );
      } else {
        logTaskQueue(`任务最终失败: ${task.title} - ${task.error}`);
      }

      task.workflowStage = isTaskAborted
        ? getString("progress-aborted")
        : getString("progress-failed");
      const recoveryDetail = (error as { mineruRecoveryDetail?: unknown })
        ?.mineruRecoveryDetail;
      task.errorDetails = isTaskAborted
        ? [
            customCancelMessage || getTaskAbortDetail(),
            typeof recoveryDetail === "string" ? recoveryDetail : "",
          ]
            .filter(Boolean)
            .join("\n")
        : this.buildTaskErrorDetails(task, error, failedAtStage);
      this.updateTaskProgress(
        task,
        task.progress,
        task.error || getString("progress-failed"),
        {
          stage: isTaskAborted ? "aborted" : "failed",
          label: isTaskAborted
            ? getString("progress-aborted")
            : getString("progress-failed"),
          detail: task.errorDetails || task.error,
        },
      );
      this.notifyComplete(taskId, false, task.error);

      if (
        [TaskStatus.FAILED, TaskStatus.ABORTED].includes(
          (task as TaskItem).status,
        ) &&
        task.pipelineRunId
      ) {
        const changes = propagatePipelineBlocking(
          this.tasks.values(),
          this.storage.cleared,
          new Set([pipelineKey(task)]),
        );
        this.notifyDependencyChanges(changes);
      }

      return isNoPdfError; // 无 PDF 错误时返回 true，表示快速失败
    } finally {
      // 移除处理中标记
      this.processingTasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      this.abortingTasks.delete(taskId);
      this.cleanupPipelineContext(task.itemId, task.pipelineRunId);
      if (!this.storage.error) {
        await this.saveToStorage();
        this.scheduleNextBatch();
      }
    }
  }

  private buildTaskErrorDetails(
    task: TaskItem,
    error: unknown,
    failedAtStage = task.workflowStage,
  ): string {
    const extractionError = PDFTextExtractionError.find(error);
    const errorInfo = error as
      | {
          name?: string;
          message?: string;
          stack?: string;
          diagnosticText?: string;
          details?: unknown;
          attempts?: number;
          endpointId?: string;
          endpointName?: string;
          providerId?: string;
          suppressTaskRetry?: boolean;
          requestDiagnostics?: LLMRequestDiagnostics;
          attemptDiagnostics?: LLMApiAttemptDiagnostic[];
        }
      | undefined;
    const runtime = this.getRuntimeDebugInfo();
    const unknownValue = getString("common-unknown-value");
    const noneValue = getString("common-none-value");
    const lines = [
      "zotero-aiuto task error details",
      `generatedAt: ${new Date().toISOString()}`,
      `taskId: ${task.id}`,
      `taskType: ${task.taskType || "template"}`,
      `itemId: ${task.itemId}`,
      `title: ${task.title}`,
      `status: ${task.status}`,
      `retryCount: ${task.retryCount}`,
      `maxRetries: ${task.maxRetries}`,
      `workflowStage: ${task.workflowStage || noneValue}`,
      `failedAtStage: ${failedAtStage || noneValue}`,
      `zoteroVersion: ${runtime.zoteroVersion || unknownValue}`,
      `platform: ${runtime.platform || unknownValue}`,
      `userAgent: ${runtime.userAgent || unknownValue}`,
      `errorName: ${errorInfo?.name || unknownValue}`,
      `errorMessage: ${getTaskErrorMessage(error)}`,
      `suppressTaskRetry: ${shouldSuppressTaskRetry(error, task)}`,
      `likelyApiFailure: ${isLikelyApiFailure(error, task)}`,
    ];

    if (errorInfo?.attempts !== undefined) {
      lines.push(`apiAttempts: ${errorInfo.attempts}`);
      lines.push(`queueRetryCount: ${task.retryCount}`);
    }
    if (errorInfo?.endpointName || errorInfo?.endpointId) {
      lines.push(`endpointName: ${errorInfo.endpointName || unknownValue}`);
      lines.push(`endpointId: ${errorInfo.endpointId || unknownValue}`);
      lines.push(`providerId: ${errorInfo.providerId || unknownValue}`);
    }

    if (errorInfo?.requestDiagnostics) {
      lines.push(
        "",
        "--- request diagnostics ---",
        this.stringifyDebugValue(errorInfo.requestDiagnostics),
      );
    }
    if (errorInfo?.attemptDiagnostics?.length) {
      lines.push(
        "",
        "--- API attempts ---",
        this.stringifyDebugValue(errorInfo.attemptDiagnostics),
      );
    }
    if (
      error instanceof LLMIncompleteError &&
      error.continuationDiagnostics.length
    ) {
      lines.push(
        "",
        "--- continuation diagnostics ---",
        this.stringifyDebugValue(error.continuationDiagnostics),
      );
    }

    const diagnosticText =
      extractionError?.diagnosticText || errorInfo?.diagnosticText;
    if (diagnosticText) {
      lines.push("", "--- diagnosticText ---", diagnosticText);
    }
    if (errorInfo?.details) {
      lines.push(
        "",
        "--- error.details ---",
        this.stringifyDebugValue(errorInfo.details),
      );
    }
    if (errorInfo?.stack) {
      lines.push("", "--- stack ---", errorInfo.stack);
    }

    return lines.join("\n");
  }

  private getRuntimeDebugInfo(): {
    zoteroVersion?: string;
    platform?: string;
    userAgent?: string;
  } {
    try {
      const win = Zotero.getMainWindow?.();
      return {
        zoteroVersion: (Zotero as unknown as { version?: string }).version,
        platform: win?.navigator?.platform,
        userAgent: win?.navigator?.userAgent,
      };
    } catch {
      return {
        zoteroVersion: (Zotero as unknown as { version?: string }).version,
      };
    }
  }

  private stringifyDebugValue(value: unknown): string {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }

  // ==================== 回调管理 ====================

  /**
   * 注册进度回调
   *
   * @param callback 回调函数
   */
  public onProgress(callback: TaskProgressCallback): () => void {
    this.progressCallbacks.add(callback);

    // 返回取消注册的函数
    return () => {
      this.progressCallbacks.delete(callback);
    };
  }

  /**
   * 注册完成回调
   *
   * @param callback 回调函数
   */
  public onComplete(callback: TaskCompleteCallback): () => void {
    this.completeCallbacks.add(callback);

    // 返回取消注册的函数
    return () => {
      this.completeCallbacks.delete(callback);
    };
  }

  public onRemoved(callback: (taskId: string) => void): () => void {
    (this.removedCallbacks ||= new Set()).add(callback);
    return () => this.removedCallbacks?.delete(callback);
  }

  private notifyRemoved(taskId: string): void {
    for (const callback of this.removedCallbacks || []) {
      try {
        callback(taskId);
      } catch (error) {
        logTaskQueue(`Task removal callback failed: ${error}`);
      }
    }
  }

  /**
   * 通知进度回调
   */
  private notifyProgress(
    taskId: string,
    progress: number,
    message: string,
    meta?: TaskProgressMeta,
  ): void {
    this.progressCallbacks?.forEach((callback) => {
      try {
        callback(taskId, progress, message, meta);
      } catch (error) {
        logTaskQueue(`进度回调执行失败: ${error}`);
      }
    });
  }

  private updateTaskProgress(
    task: TaskItem,
    progress: number,
    message: string,
    meta?: TaskProgressMeta,
  ): void {
    const nextProgress = Math.max(0, Math.min(100, Math.round(progress)));
    task.progress = nextProgress;
    const label = meta?.label || message;
    task.workflowStage = label;
    task.stage = meta?.stage;
    task.stageLabel = label;
    task.stageDetail = meta?.detail;
    task.stageUpdatedAt = meta?.updatedAt
      ? new Date(meta.updatedAt)
      : new Date();
    this.notifyProgress(task.id, nextProgress, message, {
      ...(meta || {}),
      label,
      updatedAt: task.stageUpdatedAt.toISOString(),
    });
  }

  /**
   * 通知完成回调
   */
  private notifyComplete(
    taskId: string,
    success: boolean,
    error?: string,
  ): void {
    this.completeCallbacks.forEach((callback) => {
      try {
        callback(taskId, success, error);
      } catch (error) {
        logTaskQueue(`完成回调执行失败: ${error}`);
      }
    });
  }

  // ==================== 持久化 ====================

  /**
   * 从持久化存储加载任务队列
   *
   * @param resetProcessingTasks 是否将处理中任务重置为待处理
   */
  private loadFromStorage(resetProcessingTasks: boolean): void {
    this.storage.load(this.tasks, resetProcessingTasks);
  }

  /**
   * 主动从持久化存储刷新任务数据
   *
   * 用于跨窗口上下文读取最新快照；若本上下文正在执行任务，则以内存状态为准。
   */
  public refreshFromStorage(): void {
    if (this.processingTasks.size > 0) {
      return;
    }
    if (!Zotero.DataDirectory?.dir && !this.storage.error)
      this.loadFromStorage(false);
  }

  public get storageError(): Error | undefined {
    return this.storage.error;
  }

  public async initializeStorage(): Promise<void> {
    await this.storage.initialize(this.tasks);
    const activeRunIds = new Set<string>();
    for (const task of this.tasks.values()) {
      if (
        task.recovery?.runId &&
        task.status !== TaskStatus.COMPLETED &&
        task.status !== TaskStatus.SKIPPED
      ) {
        activeRunIds.add(task.recovery.runId);
      }
    }
    await RunCheckpointStore.pruneOrphans(activeRunIds);
  }

  private async saveToStorage(): Promise<void> {
    if (this.isShutDown) return;
    const priorError = this.storage.error;
    try {
      await this.storage.save(this.tasks);
    } catch (error) {
      this.stop();
      if (!priorError && typeof Zotero.getMainWindow === "function")
        void this.offerStorageRetry();
      throw error;
    }
  }

  private retryDialogOpen = false;

  public async offerStorageRetry(): Promise<void> {
    if (this.retryDialogOpen) return;
    this.retryDialogOpen = true;
    try {
      await this.promptForStorageRetry();
    } finally {
      this.retryDialogOpen = false;
    }
  }

  private async promptForStorageRetry(): Promise<void> {
    while (this.storage.error && !this.isShutDown) {
      const retry = await openConfirmSheet({
        title: getString("task-queue-storage-title"),
        message: this.storage.error.message,
        confirmLabel: getString("task-queue-storage-retry"),
      });
      if (!retry || this.isShutDown) return;
      try {
        await this.storage.save(this.tasks, true);
        this.resumePendingTasks();
      } catch (error) {
        logTaskQueue(String(error));
      }
    }
  }

  /**
   * 从配置加载设置
   */
  private loadSettings(): void {
    this.batchSize = parsePositiveIntPref(getPref("batchSize"), 1);
    this.maxConcurrency = Math.max(1, this.batchSize);
    this.executionInterval =
      parsePositiveIntPref(getPref("batchInterval"), 60) * 1000;
  }
}
