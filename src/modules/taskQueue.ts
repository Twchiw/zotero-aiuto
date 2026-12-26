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

import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { ContentExtractor } from "./contentExtractor";
import { PDFTextExtractionError } from "./pdfExtractor";
import type {
  LLMAbortSignal,
  LLMRequestDiagnostics,
} from "./llmproviders/types";
import { computeCacheHitRate } from "./llmproviders/shared/multimodal";
import { isAbortError } from "./llmproviders/shared/requestAbort";
import LLMService, {
  resolveEndpointGroupKey,
  type LLMApiAttemptDiagnostic,
} from "./llmService";
import {
  executeTemplate,
  isTemplateCompatibleWithExistingGroup,
  resolveSharedLibraryFilterPolicy,
} from "./templates/templateEngine";
import { mergeTemplateInputsUnion } from "./templates/templateRenderer";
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

/**
 * 任务状态枚举
 */
export enum TaskStatus {
  PENDING = "pending", // 待处理
  PROCESSING = "processing", // 处理中
  COMPLETED = "completed", // 已完成
  FAILED = "failed", // 失败
  PRIORITY = "priority", // 优先处理
  SKIPPED = "skipped", // 命中跳过规则
  BLOCKED = "blocked", // 因严格前置依赖失败/阻断而中止
}

/**
 * 任务类型枚举
 */
export type TaskType = "template";

export type TaskCreationSource = "auto" | "manual";
export type TaskSource = TaskCreationSource;

export interface TemplatePipelineEntry {
  templateId: string;
  dependsOnTemplateIds?: string[];
}

export interface AddTemplateTaskOptions {
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
}

export interface AddTemplatePipelineOptions {
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
  pipelineRunId?: string;
}

export interface AddAutoTemplatePipelineOptions {
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
}

export interface TaskOptions {
  forceOverwrite?: boolean;
  /** auto 表示自动扫描创建；用户手动/批量扫描不设置或设为 manual。 */
  source?: TaskCreationSource;
}

/**
 * 任务项接口
 */
export type TaskStage =
  | "queued"
  | "preparing"
  | "pdf-checking"
  | "pdf-extracting"
  | "mineru-uploading"
  | "mineru-processing"
  | "mineru-downloading"
  | "mineru-parsing"
  | "llm-preparing"
  | "llm-uploading"
  | "llm-waiting"
  | "llm-receiving"
  | "llm-retrying"
  | "llm-streaming"
  | "deepread-planning"
  | "deepread-round"
  | "saving-note"
  | "completed"
  | "skipped"
  | "blocked"
  | "failed"
  | "aborted";

export interface TaskProgressMeta {
  extractionFallback?: boolean;
  stage?: TaskStage;
  label?: string;
  detail?: string;
  providerName?: string;
  endpointName?: string;
  model?: string;
  currentRound?: number;
  totalRounds?: number;
  attempt?: number;
  maxAttempts?: number;
  updatedAt?: string;
}

export interface TaskItem {
  id: string; // 任务唯一ID (使用 Zotero Item ID)
  itemId: number; // Zotero 文献条目 ID
  title: string; // 文献标题
  status: TaskStatus; // 当前状态
  progress: number; // 进度百分比 (0-100)
  createdAt: Date; // 创建时间
  startedAt?: Date; // 开始处理时间
  completedAt?: Date; // 完成时间
  error?: string; // 错误信息
  errorDetails?: string; // 可复制的完整错误诊断信息
  retryCount: number; // 已重试次数
  maxRetries: number; // 最大重试次数
  duration?: number; // 处理耗时(秒)
  /** 任务类型 */
  taskType?: TaskType;
  /** 关联的模板 ID */
  templateId?: string;
  /** 关联的模板显示名称 */
  templateName?: string;
  /** 是否强制覆盖（忽略跳过规则） */
  forceOverwrite?: boolean;
  /** 所属多模板串联批次 ID */
  pipelineRunId?: string;
  /** 在同一 pipelineRunId 内的执行顺序（升序） */
  pipelineOrder?: number;
  /** 严格前置依赖模板 ID 列表 */
  dependsOnTemplateIds?: string[];
  /** 命中跳过规则的原因 */
  skipReason?: string;
  /** 触发阻断的前置模板 ID 列表 */
  blockedByTemplateIds?: string[];
  /** 模板执行输出摘要 */
  outputSummary?: string;
  /** 累计 token 用量与缓存命中率摘要 */
  usageSummary?: TemplateUsageSummary;
  /** 工作流阶段/当前状态标签 */
  workflowStage?: string;
  /** 结构化任务阶段，供任务队列展示与诊断使用 */
  stage?: TaskStage;
  /** 当前阶段短标签 */
  stageLabel?: string;
  /** 当前阶段详情，鼠标悬停时展示 */
  stageDetail?: string;
  /** 当前阶段更新时间 */
  stageUpdatedAt?: Date;
  options?: TaskOptions;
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
 * 任务队列统计信息
 */
export interface QueueStats {
  total: number; // 总任务数
  pending: number; // 待处理数
  priority: number; // 优先处理数
  processing: number; // 处理中数
  completed: number; // 已完成数
  skipped: number; // 已跳过数
  blocked: number; // 已阻断数
  failed: number; // 失败数
  successRate: number; // 成功率(%)
}

/**
 * 任务进度回调类型
 */
export type TaskProgressCallback = (
  taskId: string,
  progress: number,
  message: string,
  meta?: TaskProgressMeta,
) => void;

/**
 * 任务完成回调类型
 */
export type TaskCompleteCallback = (
  taskId: string,
  success: boolean,
  error?: string,
) => void;

/**
 * 任务队列管理器类
 */
export class TaskQueueManager {
  /** 单例实例 */
  private static instance: TaskQueueManager | null = null;

  /** 任务队列 */
  private tasks: Map<string, TaskItem> = new Map();

  /** 当前正在处理的任务ID集合 */
  private processingTasks: Set<string> = new Set();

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
  private lastLoadedSnapshotAt: string | null = null;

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
    this.loadFromStorage(true);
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
    task.status = priority ? TaskStatus.PRIORITY : TaskStatus.PENDING;
    task.options = options;
    task.progress = 0;
    task.error = undefined;
    task.errorDetails = undefined;
    task.retryCount = 0;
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
      const task = this.tasks.get(taskId);
      if (
        task &&
        !this.isItemProcessing(task.itemId) &&
        this.isTaskPipelineEligible(task)
      ) {
        this.executeTask(taskId).catch((error) => {
          logTaskQueue(`优先任务立即执行失败: ${error}`);
        });
      }
    }
  }

  private isItemProcessing(itemId: number): boolean {
    for (const processingId of this.processingTasks) {
      const task = this.tasks.get(processingId);
      if (task?.itemId === itemId) {
        return true;
      }
    }
    for (const task of this.tasks.values()) {
      if (task.itemId === itemId && task.status === TaskStatus.PROCESSING) {
        return true;
      }
    }
    return false;
  }

  private isTaskPipelineEligible(task: TaskItem): boolean {
    if (!task.pipelineRunId) {
      return true;
    }
    const taskOrder = task.pipelineOrder ?? 0;
    for (const sibling of this.tasks.values()) {
      if (sibling.id === task.id) continue;
      if (sibling.pipelineRunId !== task.pipelineRunId) continue;
      if (sibling.itemId !== task.itemId) continue;
      const siblingOrder = sibling.pipelineOrder ?? 0;
      if (
        siblingOrder < taskOrder &&
        (sibling.status === TaskStatus.PENDING ||
          sibling.status === TaskStatus.PRIORITY ||
          sibling.status === TaskStatus.PROCESSING)
      ) {
        return false;
      }
    }
    return true;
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
  private isStandalonePureMetadataTask(task: TaskItem): boolean {
    if (task.taskType !== "template" || !task.templateId) return false;
    const template = TemplateStore.getTemplate(task.templateId);
    if (!template || template.inputs.attachmentFulltext) return false;
    if (!task.pipelineRunId) return true;

    const siblings = Array.from(this.tasks.values()).filter(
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
    return this.isTaskPipelineEligible(task);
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

  private buildTemplateOutputSummary(result: TemplateExecutionResult): string {
    const actionCount =
      (result.actionResults?.length || 0) +
      (result.stepResults || []).reduce(
        (sum, step) => sum + (step.actionResults?.length || 0),
        0,
      );
    const snippet = (result.mergedOutput || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 140);
    if (snippet) {
      return actionCount > 0 ? `[${actionCount} actions] ${snippet}` : snippet;
    }
    return actionCount > 0
      ? `${actionCount} actions completed`
      : result.templateName;
  }

  private propagatePipelineBlocking(
    pipelineRunId?: string,
    itemId?: number,
  ): TaskItem[] {
    const targetTasks = Array.from(this.tasks.values())
      .filter(
        (t) =>
          Boolean(t.pipelineRunId) &&
          (!pipelineRunId || t.pipelineRunId === pipelineRunId) &&
          (itemId === undefined || t.itemId === itemId),
      )
      .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

    if (targetTasks.length === 0) return [];

    const byRun = new Map<string, TaskItem[]>();
    for (const task of targetTasks) {
      const key = `${task.itemId}::${task.pipelineRunId}`;
      const list = byRun.get(key) || [];
      list.push(task);
      byRun.set(key, list);
    }

    const newlyBlocked: TaskItem[] = [];
    for (const pipelineTasks of byRun.values()) {
      const failedOrBlockedIds = new Set<string>();
      for (const task of pipelineTasks) {
        if (
          (task.status === TaskStatus.FAILED ||
            task.status === TaskStatus.BLOCKED) &&
          task.templateId
        ) {
          failedOrBlockedIds.add(task.templateId);
        }
      }

      if (failedOrBlockedIds.size === 0) continue;

      let changed = true;
      while (changed) {
        changed = false;
        for (const task of pipelineTasks) {
          if (
            task.status !== TaskStatus.PENDING &&
            task.status !== TaskStatus.PRIORITY
          ) {
            continue;
          }
          const deps = task.dependsOnTemplateIds || [];
          const hit = deps.filter((depId) => failedOrBlockedIds.has(depId));
          if (hit.length > 0) {
            const now = new Date();
            const message = getString("task-error-blocked-by-dependencies", {
              args: { deps: hit.join(", ") },
            });
            task.status = TaskStatus.BLOCKED;
            task.blockedByTemplateIds = hit;
            task.error = message;
            task.workflowStage = getString("task-queue-status-blocked");
            task.stage = "blocked";
            task.stageLabel = getString("task-queue-status-blocked");
            task.stageDetail = message;
            task.stageUpdatedAt = now;
            task.completedAt = now;
            if (task.templateId) {
              failedOrBlockedIds.add(task.templateId);
            }
            newlyBlocked.push(task);
            changed = true;
          }
        }
      }
    }

    return newlyBlocked;
  }

  /**
   * 当流水线中失败的前置任务被重试时，重新计算并解除下游 BLOCKED 任务的阻断状态。
   */
  private unblockPipelineDependents(
    pipelineRunId: string,
    itemId: number,
  ): TaskItem[] {
    const pipelineTasks = Array.from(this.tasks.values())
      .filter((t) => t.pipelineRunId === pipelineRunId && t.itemId === itemId)
      .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

    const blockedTasks = pipelineTasks.filter(
      (t) => t.status === TaskStatus.BLOCKED,
    );
    if (blockedTasks.length === 0) return [];

    // 从当前仍处于 FAILED 状态的任务出发，计算仍被真正阻断的集合
    const stillBlockedIds = new Set<string>();
    for (const t of pipelineTasks) {
      if (t.status === TaskStatus.FAILED && t.templateId) {
        stillBlockedIds.add(t.templateId);
      }
    }

    let changed = true;
    while (changed) {
      changed = false;
      for (const t of blockedTasks) {
        if (!t.templateId || stillBlockedIds.has(t.templateId)) continue;
        const deps = t.dependsOnTemplateIds || [];
        if (deps.some((depId) => stillBlockedIds.has(depId))) {
          stillBlockedIds.add(t.templateId);
          changed = true;
        }
      }
    }

    const unblocked: TaskItem[] = [];
    const now = new Date();
    for (const t of blockedTasks) {
      const deps = t.dependsOnTemplateIds || [];
      const remainingBlockers = deps.filter((depId) =>
        stillBlockedIds.has(depId),
      );
      if (remainingBlockers.length > 0) {
        t.blockedByTemplateIds = remainingBlockers;
        continue;
      }
      t.status = TaskStatus.PENDING;
      t.progress = 0;
      t.blockedByTemplateIds = undefined;
      t.error = undefined;
      t.errorDetails = undefined;
      t.completedAt = undefined;
      t.duration = undefined;
      t.workflowStage = getString("task-stage-waiting-template", {
        args: { name: t.templateName || t.templateId || "" },
      });
      t.stage = undefined;
      t.stageLabel = undefined;
      t.stageDetail = undefined;
      t.stageUpdatedAt = now;
      unblocked.push(t);
    }

    return unblocked;
  }

  private notifyBlockedTasks(blockedTasks: TaskItem[]): void {
    for (const task of blockedTasks) {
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
    if (!isQueueableAiSourceItem(item)) {
      logTaskQueue(`[zotero-aiuto] 跳过非顶层文献模板任务: ${item.id}`);
      throw new Error(getInvalidAiSourceItemMessage());
    }

    const template = this.getTemplateOrThrow(templateId);
    if (template.inputs.attachmentFulltext) {
      const usable = await ContentExtractor.hasUsableAnalyzableAttachment(item);
      if (!usable) {
        throw new Error(
          await ContentExtractor.getUnavailableAttachmentMessage([item]),
        );
      }
    }

    const priority = Boolean(options?.priority);
    const forceOverwrite = Boolean(options?.forceOverwrite);
    const source: TaskSource = options?.source ?? "manual";
    const taskId = getTemplateTaskId(item.id, template.id);
    const taskOptions: TaskOptions = {
      forceOverwrite,
      source,
    };

    if (this.tasks.has(taskId)) {
      const existing = this.tasks.get(taskId)!;
      if (existing.status === TaskStatus.PROCESSING) {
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
      maxRetries: parsePositiveIntPref(getPref("maxRetries"), 3),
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
    const maxRetries = parsePositiveIntPref(getPref("maxRetries"), 3);
    const title = String(item.getField("title") || "");

    const existingOrders = Array.from(this.tasks.values())
      .filter(
        (task) =>
          task.pipelineRunId === pipelineRunId && task.itemId === item.id,
      )
      .map((task) => task.pipelineOrder ?? 0);
    const startOrder =
      existingOrders.length > 0 ? Math.max(...existingOrders) + 1 : 0;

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
        pipelineOrder: startOrder + i,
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
      this.tasks.set(taskId, task);
      taskIds.push(taskId);
    }

    await this.saveToStorage();
    for (const taskId of taskIds) {
      const enqueuedTask = this.tasks.get(taskId);
      if (enqueuedTask) {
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

    const removedIds: string[] = [];
    let removedCount = 0;

    for (const [taskId, task] of Array.from(this.tasks.entries())) {
      if (!itemIdSet.has(task.itemId)) continue;
      if (
        templateIdSet !== null &&
        (!task.templateId || !templateIdSet.has(task.templateId))
      ) {
        continue;
      }

      if (task.status === TaskStatus.PROCESSING) {
        const controller = this.taskAbortControllers.get(taskId);
        controller?.abort(getString("provider-error-aborted"));
      }

      this.tasks.delete(taskId);
      this.processingTasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      this.abortingTasks.delete(taskId);
      removedCount += 1;
      removedIds.push(taskId);
    }

    if (removedCount > 0) {
      this.cleanupOrphanedPipelineContexts();
      await this.saveToStorage();
      for (const id of removedIds) this.notifyRemoved(id);
      logTaskQueue(`清空指定文献队列任务: ${removedCount} 个`);

      const hasPending = this.getAllTasks().some(
        (task) =>
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING,
      );
      if (!hasPending && this.processingTasks.size === 0) {
        this.stop();
      }
    }

    return removedCount;
  }

  /**
   * 移除任务
   *
   * @param taskId 任务ID
   */
  public async removeTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task) {
      return;
    }

    if (task.status === TaskStatus.PROCESSING) {
      this.abortingTasks.add(taskId);
      const controller = this.taskAbortControllers.get(taskId);
      controller?.abort(getString("provider-error-aborted"));
    }

    this.tasks.delete(taskId);
    this.processingTasks.delete(taskId);
    this.taskAbortControllers.delete(taskId);
    this.cleanupPipelineContext(task.itemId, task.pipelineRunId);
    await this.saveToStorage();

    this.notifyRemoved(taskId);

    logTaskQueue(`删除任务: ${taskId}`);
  }

  /**
   * 清空已完成的任务
   */
  public async clearCompleted(): Promise<void> {
    const completedTasks = Array.from(this.tasks.values()).filter(
      (task) => task.status === TaskStatus.COMPLETED,
    );

    for (const task of completedTasks) {
      this.tasks.delete(task.id);
    }

    await this.saveToStorage();
    logTaskQueue(`清空已完成任务: ${completedTasks.length} 个`);
    for (const task of completedTasks) this.notifyRemoved(task.id);
  }

  /**
   * 清空所有任务
   */
  public async clearAll(): Promise<void> {
    const removedIds = [...this.tasks.keys()];
    // 停止执行器
    this.stop();

    this.taskAbortControllers.forEach((controller) => {
      controller.abort(getString("provider-error-aborted"));
    });
    this.taskAbortControllers.clear();
    this.abortingTasks.clear();

    // 清空队列
    this.tasks.clear();
    this.processingTasks.clear();
    this.pipelineContexts.clear();
    this.pipelineGroupContexts.clear();
    this.lastCompletedStandaloneMeta = null;

    await this.saveToStorage();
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

    // 只有待处理或失败的任务可以调整优先级
    if (
      task.status === TaskStatus.PENDING ||
      task.status === TaskStatus.FAILED
    ) {
      task.status = priority ? TaskStatus.PRIORITY : TaskStatus.PENDING;
      await this.saveToStorage();
      logTaskQueue(`任务 ${taskId} 优先级已更新: ${priority}`);
    }
  }

  /**
   * 重试失败任务
   *
   * @param taskId 任务ID
   */
  public async retryTask(taskId: string): Promise<void> {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== TaskStatus.FAILED) {
      return;
    }

    // 重置任务状态
    task.status = TaskStatus.PRIORITY; // 优先重试
    task.progress = 0;
    task.error = undefined;
    task.errorDetails = undefined;
    task.retryCount = 0;
    task.startedAt = undefined;
    task.completedAt = undefined;
    task.duration = undefined;
    task.usageSummary = undefined;
    task.createdAt = new Date();
    task.stage = undefined;
    task.stageLabel = undefined;
    task.stageDetail = undefined;
    task.workflowStage = task.templateName
      ? getString("task-stage-waiting-template", {
          args: { name: task.templateName },
        })
      : undefined;
    this.abortingTasks.delete(taskId);

    const unblockedTasks = task.pipelineRunId
      ? this.unblockPipelineDependents(task.pipelineRunId, task.itemId)
      : [];

    await this.saveToStorage();
    this.notifyProgress(taskId, 0, task.workflowStage || "");
    for (const unblocked of unblockedTasks) {
      this.notifyProgress(unblocked.id, 0, unblocked.workflowStage || "");
    }
    logTaskQueue(
      `重试任务: ${taskId}${unblockedTasks.length > 0 ? `（已恢复 ${unblockedTasks.length} 个下游阻断任务）` : ""}`,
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
    task.status = TaskStatus.FAILED;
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
    if (this.isShutDown) return;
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
    if (this.isShutDown || this.isRunning) {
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
    if (this.isShutDown || this.isBatchRunning) {
      return;
    }

    this.isBatchRunning = true;
    const progressedPipelineIds = new Set<string>();

    try {
      // 先推进已失败/被阻断前置依赖的阻断传播
      const preBlocked = this.propagatePipelineBlocking();
      if (preBlocked.length > 0) {
        await this.saveToStorage();
        this.notifyBlockedTasks(preBlocked);
      }

      const processingItemIds = new Set<number>();
      for (const task of this.tasks.values()) {
        if (task.status === TaskStatus.PROCESSING) {
          processingItemIds.add(task.itemId);
        }
      }
      for (const processingId of this.processingTasks) {
        const task = this.tasks.get(processingId);
        if (task) processingItemIds.add(task.itemId);
      }

      // 获取待处理任务（按优先级、pipelineOrder、同纯元数据模板聚合、创建时间排序）
      const preferredMetaTemplateId =
        getPref("enablePromptCacheOptimization") === true &&
        this.lastCompletedStandaloneMeta
          ? this.lastCompletedStandaloneMeta.templateId
          : undefined;
      const pendingTasks = this.getAllTasks()
        .filter(
          (task) =>
            (task.status === TaskStatus.PRIORITY ||
              task.status === TaskStatus.PENDING) &&
            this.isTaskPipelineEligible(task),
        )
        .sort((a, b) => {
          if (
            a.status === TaskStatus.PRIORITY &&
            b.status !== TaskStatus.PRIORITY
          ) {
            return -1;
          }
          if (
            a.status !== TaskStatus.PRIORITY &&
            b.status === TaskStatus.PRIORITY
          ) {
            return 1;
          }
          if (
            a.pipelineRunId &&
            a.pipelineRunId === b.pipelineRunId &&
            a.itemId === b.itemId
          ) {
            const orderDiff = (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0);
            if (orderDiff !== 0) return orderDiff;
          }
          if (preferredMetaTemplateId) {
            const aMatch =
              a.templateId === preferredMetaTemplateId &&
              this.isStandalonePureMetadataTask(a);
            const bMatch =
              b.templateId === preferredMetaTemplateId &&
              this.isStandalonePureMetadataTask(b);
            if (aMatch !== bMatch) return aMatch ? -1 : 1;
          }
          return a.createdAt.getTime() - b.createdAt.getTime();
        });

      if (pendingTasks.length === 0) {
        logTaskQueue("没有待处理的任务");
        return;
      }

      // 选取本批次要执行的任务：同一 itemId 最多 1 个，跨条目并发上限 batchSize
      const tasksToExecute: TaskItem[] = [];
      const selectedItemIds = new Set<number>(processingItemIds);
      for (const candidate of pendingTasks) {
        if (tasksToExecute.length >= this.batchSize) break;
        if (selectedItemIds.has(candidate.itemId)) continue;
        selectedItemIds.add(candidate.itemId);
        tasksToExecute.push(candidate);
        if (candidate.pipelineRunId) {
          progressedPipelineIds.add(candidate.pipelineRunId);
        }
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
    } finally {
      this.isBatchRunning = false;

      const hasPending = this.getAllTasks().some(
        (task) =>
          task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING,
      );

      if (!hasPending && this.processingTasks.size === 0 && this.isRunning) {
        this.stop();
      } else if (!this.isShutDown && this.isRunning) {
        const hasMoreInPipeline =
          progressedPipelineIds.size > 0 &&
          this.getAllTasks().some(
            (task) =>
              Boolean(task.pipelineRunId) &&
              progressedPipelineIds.has(task.pipelineRunId!) &&
              (task.status === TaskStatus.PRIORITY ||
                task.status === TaskStatus.PENDING),
          );
        const hasRunnableTask =
          getPref("enablePromptCacheOptimization") === true &&
          this.getAllTasks().some(
            (task) =>
              (task.status === TaskStatus.PRIORITY ||
                task.status === TaskStatus.PENDING) &&
              this.isTaskPipelineEligible(task) &&
              !this.isItemProcessing(task.itemId),
          );
        if (
          (hasMoreInPipeline || hasRunnableTask) &&
          this.pipelineAdvanceTimerId === null
        ) {
          this.pipelineAdvanceTimerId = globalThis.setTimeout(() => {
            this.pipelineAdvanceTimerId = null;
            void this.executeNextBatch();
          }, 0) as unknown as number;
        }
      }
    }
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
    // 防止任务被重复执行（竞态条件保护）
    // 如果任务已在处理中或已完成/已跳过/已阻断，跳过执行
    if (
      task.status === TaskStatus.PROCESSING ||
      task.status === TaskStatus.COMPLETED ||
      task.status === TaskStatus.SKIPPED ||
      task.status === TaskStatus.BLOCKED
    ) {
      logTaskQueue(`任务已处于终态或处理中，跳过重复执行: ${taskId}`);
      return false;
    }

    // 执行前检查串联前置依赖是否已失败/阻断
    if (task.pipelineRunId) {
      const blockedList = this.propagatePipelineBlocking(
        task.pipelineRunId,
        task.itemId,
      );
      if (blockedList.length > 0) {
        await this.saveToStorage();
        this.notifyBlockedTasks(blockedList);
      }
      if ((task.status as TaskStatus) === TaskStatus.BLOCKED) {
        return true;
      }
    }

    // 更新任务状态为处理中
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
    this.processingTasks.add(taskId);
    this.abortingTasks.delete(taskId);
    const abortController = createTaskAbortController();
    this.taskAbortControllers.set(taskId, abortController);
    await this.saveToStorage();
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
        task.status = TaskStatus.COMPLETED;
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
          if (!hasAnalyzable) {
            throw new Error(getNoPdfErrorMessage());
          }
        }

        const isStandaloneMeta = this.isStandalonePureMetadataTask(task);
        const { pipelineContext, runContext } =
          await this.prepareTemplatePipelineContext(
            task,
            template,
            item,
            isStandaloneMeta,
          );

        let extractionFallbackDetail = "";
        const result = await this.runTemplate(template, item, {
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
        });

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
        task.usageSummary = result.usageSummary;
        const cacheSummary = this.formatUsageCacheSummary(result.usageSummary);
        const warningDetails = (result.warnings || []).filter(Boolean);
        task.outputSummary = [
          this.buildTemplateOutputSummary(result),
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
      // 任务失败
      if (error instanceof LLMIncompleteError)
        task.progress = Math.min(task.progress || 0, 95);
      const isChapterConfirmCancelled =
        (error as { chapterConfirmCancelled?: unknown })
          ?.chapterConfirmCancelled === true;
      const isTaskAborted =
        this.abortingTasks.has(taskId) ||
        abortController.signal.aborted ||
        isAbortError(error, abortController.signal);
      const failedAtStage = task.workflowStage;
      const customCancelMessage = isChapterConfirmCancelled
        ? error instanceof Error && error.message.trim()
          ? error.message.trim()
          : getString("template-error-chapter-confirm-cancelled")
        : "";
      task.error = isTaskAborted
        ? customCancelMessage || getString("provider-error-aborted")
        : this.getTaskErrorMessage(error);
      const suppressTaskRetry = this.shouldSuppressTaskRetry(error, task);

      // 无 PDF 附件错误直接标记失败，不重试（用户需要手动添加 PDF）
      const isNoPdfError = task.error === getNoPdfErrorMessage();
      const isTemplateNotFound =
        task.taskType === "template" &&
        task.error ===
          getString("task-error-template-not-found", {
            args: { templateId: task.templateId || "" },
          });
      if (
        isTaskAborted ||
        isNoPdfError ||
        isTemplateNotFound ||
        suppressTaskRetry
      ) {
        task.status = TaskStatus.FAILED;
        task.completedAt = new Date();
        logTaskQueue(
          isTaskAborted
            ? `任务已终止: ${task.title}`
            : isNoPdfError
              ? `任务失败（无 PDF 附件）: ${task.title}`
              : `任务失败（错误不适合自动重试）: ${task.title}`,
        );
      } else {
        task.retryCount++;
        // 检查是否需要重试
        if (task.retryCount < task.maxRetries) {
          // 重置为待处理状态,等待重试
          task.status = TaskStatus.PENDING;
          task.progress = 0;
          logTaskQueue(
            `任务失败,将重试 (${task.retryCount}/${task.maxRetries}): ${task.title}`,
          );
        } else {
          // 超过最大重试次数,标记为失败
          task.status = TaskStatus.FAILED;
          task.completedAt = new Date();
          logTaskQueue(`任务最终失败: ${task.title} - ${task.error}`);
        }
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

      if (task.status === TaskStatus.FAILED && task.pipelineRunId) {
        const newlyBlocked = this.propagatePipelineBlocking(
          task.pipelineRunId,
          task.itemId,
        );
        if (newlyBlocked.length > 0) {
          this.notifyBlockedTasks(newlyBlocked);
        }
      }

      return isNoPdfError; // 无 PDF 错误时返回 true，表示快速失败
    } finally {
      // 移除处理中标记
      this.processingTasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      this.abortingTasks.delete(taskId);
      this.cleanupPipelineContext(task.itemId, task.pipelineRunId);
      await this.saveToStorage();
    }
  }

  private getTaskErrorMessage(error: unknown): string {
    const withDetails = error as
      | {
          details?: { errorMessage?: string };
          message?: string;
        }
      | undefined;
    return (
      withDetails?.details?.errorMessage ||
      withDetails?.message ||
      String(error || getString("common-unknown-error"))
    );
  }

  private shouldSuppressTaskRetry(error: unknown, task?: TaskItem): boolean {
    if (PDFTextExtractionError.find(error)) return true;
    const value = error as
      | {
          name?: string;
          suppressTaskRetry?: boolean;
        }
      | undefined;
    return (
      value?.suppressTaskRetry === true ||
      value?.name === "LLMApiCallError" ||
      value?.name === "LLMApiExhaustedError" ||
      this.isLikelyApiFailure(error, task)
    );
  }

  private isLikelyApiFailure(error: unknown, task?: TaskItem): boolean {
    if (PDFTextExtractionError.find(error)) return false;
    const message = this.getTaskErrorMessage(error);
    const stack =
      typeof (error as { stack?: unknown })?.stack === "string"
        ? String((error as { stack?: string }).stack)
        : "";
    const text = `${message}\n${stack}`.toLowerCase();

    if (
      /\bhttp\s*(4\d\d|5\d\d)\b/.test(text) ||
      /\b(400|401|403|404|408|409|429|500|502|503|504)\b/.test(text)
    ) {
      return true;
    }

    if (
      text.includes("api") ||
      text.includes("responses") ||
      text.includes("chat/completions") ||
      text.includes("openai") ||
      text.includes("gemini") ||
      text.includes("anthropic") ||
      text.includes("openrouter") ||
      text.includes("volcano") ||
      text.includes("networkerror") ||
      text.includes("timeout") ||
      text.includes("xhr") ||
      text.includes("fetch") ||
      text.includes("request failed") ||
      text.includes(getString("task-api-failure-keyword-request-failed")) ||
      text.includes(getString("task-api-failure-keyword-connection-failed")) ||
      text.includes(getString("task-api-failure-keyword-timeout"))
    ) {
      return true;
    }

    return (task?.progress || 0) >= 40;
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
      `errorMessage: ${this.getTaskErrorMessage(error)}`,
      `suppressTaskRetry: ${this.shouldSuppressTaskRetry(error, task)}`,
      `likelyApiFailure: ${this.isLikelyApiFailure(error, task)}`,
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
    try {
      const stored = getPref("taskQueue");
      if (!stored) {
        return;
      }

      const data = JSON.parse(stored);
      const snapshotAt =
        typeof data?.savedAt === "string" ? data.savedAt : undefined;

      // 快照未变化时无需重复覆盖内存状态
      if (
        snapshotAt &&
        this.lastLoadedSnapshotAt &&
        snapshotAt === this.lastLoadedSnapshotAt
      ) {
        return;
      }

      // 只恢复当前模板任务格式。
      this.tasks.clear();
      for (const taskData of data.tasks || []) {
        if (taskData?.taskType !== "template" || !taskData?.templateId) {
          continue;
        }
        const task: TaskItem = {
          ...taskData,
          taskType: "template",
          createdAt: new Date(taskData.createdAt),
          startedAt: taskData.startedAt
            ? new Date(taskData.startedAt)
            : undefined,
          completedAt: taskData.completedAt
            ? new Date(taskData.completedAt)
            : undefined,
          stageUpdatedAt: taskData.stageUpdatedAt
            ? new Date(taskData.stageUpdatedAt)
            : undefined,
        };

        if (resetProcessingTasks && task.status === TaskStatus.PROCESSING) {
          task.status = TaskStatus.PENDING;
          task.progress = 0;
        }

        this.tasks.set(task.id, task);
      }

      this.lastLoadedSnapshotAt = snapshotAt || null;

      logTaskQueue(`从存储加载 ${this.tasks.size} 个任务`);
    } catch (error) {
      logTaskQueue(`加载任务队列失败: ${error}`);
    }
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
    this.loadFromStorage(false);
  }

  /**
   * 保存任务队列到 localStorage
   */
  private async saveToStorage(): Promise<void> {
    if (this.isShutDown) return;
    try {
      const savedAt = new Date().toISOString();
      const data = {
        tasks: Array.from(this.tasks.values()),
        savedAt,
      };

      setPref("taskQueue", JSON.stringify(data));
      this.lastLoadedSnapshotAt = savedAt;
    } catch (error) {
      logTaskQueue(`保存任务队列失败: ${error}`);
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
