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

import { config } from "../../package.json";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";
import { NoteGenerator } from "./noteGenerator";
import { ContentExtractor } from "./contentExtractor";
import { PDFExtractor, PDFTextExtractionError } from "./pdfExtractor";
import type {
  LLMAbortSignal,
  LLMRequestDiagnostics,
} from "./llmproviders/types";
import type { LLMApiAttemptDiagnostic } from "./llmService";
import { isAbortError } from "./llmproviders/shared/requestAbort";
import { TaskArtifacts, type FixedTaskArtifactType } from "./taskArtifacts";
import {
  BUILTIN_DEEP_READ_TEMPLATE_ID,
  BUILTIN_SUMMARY_TEMPLATE_ID,
} from "./templates/builtinTemplates";
import { executeTemplate } from "./templates/templateEngine";
import { TemplateStore } from "./templates/templateStore";
import type {
  ProcessingTemplate,
  TemplateExecutionOptions,
  TemplateExecutionResult,
} from "./templates/types";

const TASK_QUEUE_PREF = `${config.prefsPrefix}.taskQueue`;

function logTaskQueue(...args: Parameters<ZToolkit["log"]>): void {
  try {
    if (typeof ztoolkit !== "undefined") {
      ztoolkit.log(...args);
    }
  } catch {
    // Logging is best-effort and must not affect queue state transitions.
  }
}

/** 旧版本已持久化的无 PDF 附件错误标识。 */
function getLegacyNoPdfErrorMessage(): string {
  return String.fromCodePoint(
    35813,
    26465,
    30446,
    27809,
    26377,
    32,
    80,
    68,
    70,
    32,
    38468,
    20214,
    65292,
    26080,
    27861,
    36827,
    34892,
    32,
    65,
    73,
    32,
    20998,
    26512,
    12290,
    35831,
    20808,
    20026,
    35813,
    25991,
    29486,
    28155,
    21152,
    32,
    80,
    68,
    70,
    32,
    25991,
    20214,
    12290,
  );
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
export type TaskType = "summary" | "deepRead" | "template";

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
  summaryMode?: string;
  forceOverwrite?: boolean;
  /** auto 表示自动扫描创建；用户手动/批量扫描不设置或设为 manual。 */
  source?: TaskCreationSource;
}

type TaskEnqueueBatch = {
  hasChanges: boolean;
  runnableTaskIds: Set<string>;
  notifications: Map<string, () => void>;
};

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
  /** 任务类型: summary / deepRead / template */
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

export function getSummaryTaskId(itemId: number): string {
  return `summary-task-${itemId}`;
}

export function getDeepReadTaskId(itemId: number): string {
  return `deepread-task-${itemId}`;
}

export function getLegacySummaryTaskId(itemId: number): string {
  return `task-${itemId}`;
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

export function getEffectiveTaskType(
  task: Pick<TaskItem, "taskType">,
): TaskType {
  return task.taskType || "summary";
}

type AutoSuppressibleTaskType = "summary" | "deepRead";

type DeletedFixedTaskRecord = {
  key: string;
  itemId: number;
  taskType: AutoSuppressibleTaskType;
  deletedAt: string;
};

function isAutoSuppressibleTaskType(
  taskType: TaskType,
): taskType is AutoSuppressibleTaskType {
  return taskType === "summary" || taskType === "deepRead";
}

function getDeletedFixedTaskKey(
  itemId: number,
  taskType: AutoSuppressibleTaskType,
): string {
  return `${itemId}:${taskType}`;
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
 * 任务流式事件回调类型
 */
export type TaskStreamCallback = (
  taskId: string,
  event: {
    type: "start" | "chunk" | "finish" | "error";
    chunk?: string;
    title?: string;
  },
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

  /** 任务流式事件回调函数集合 */
  private streamCallbacks: Set<TaskStreamCallback> = new Set();

  /** 队列执行器定时器ID */
  private executorTimerId: number | null = null;

  /** 同一串联批次推进下一模板的快速调度定时器ID */
  private pipelineAdvanceTimerId: number | null = null;

  /** 最近一次加载到的持久化快照时间 */
  private lastLoadedSnapshotAt: string | null = null;

  /** 用户主动删除的自动总结/精读任务，避免自动扫描跨窗口重新入队。 */
  private deletedFixedTasks: Map<string, DeletedFixedTaskRecord> = new Map();

  /** 本上下文已由用户显式重新入队而清除的删除标记。 */
  private clearedDeletedFixedTaskKeys: Set<string> = new Set();

  /** 批量入队期间暂停新批次调度和跨窗口快照覆盖。 */
  private activeEnqueueBatches = 0;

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

  private async requeueExistingFixedTask(
    task: TaskItem,
    item: Zotero.Item,
    artifactType: FixedTaskArtifactType,
    priority: boolean,
    options?: TaskItem["options"],
    workflowStage?: string,
    batch?: TaskEnqueueBatch,
  ): Promise<boolean> {
    if (task.status === TaskStatus.PROCESSING) {
      logTaskQueue(`任务正在执行，跳过重复入队: ${task.id}`);
      return false;
    }

    const createdAt = task.createdAt;
    if (task.status === TaskStatus.COMPLETED) {
      const shouldRegenerate = await this.shouldRegenerateCompletedTask(
        task,
        item,
        artifactType,
        options,
      );
      if (task.status !== TaskStatus.COMPLETED || task.createdAt !== createdAt)
        return false;
      if (!shouldRegenerate) {
        logTaskQueue(`任务已完成且真实产物仍可用，跳过入队: ${task.id}`);
        return false;
      }

      logTaskQueue(`任务已完成但需要重新生成，重新入队: ${task.id}`);
      this.resetTaskForEnqueue(task, priority, options, workflowStage);
      await this.saveEnqueueChanges(batch);
      if (artifactType === "summary" || artifactType === "deepRead") {
        this.notifySummaryTaskEnqueued(task, batch);
      }
      return true;
    }

    if (task.status === TaskStatus.FAILED) {
      const shouldSkip = await this.shouldSkipNewFixedTaskForExistingArtifact(
        item,
        artifactType,
        options,
      );
      if (task.status !== TaskStatus.FAILED || task.createdAt !== createdAt)
        return false;
      if (shouldSkip) {
        logTaskQueue(
          `失败任务已有可用产物且当前策略为跳过，标记完成: ${task.id}`,
        );
        task.status = TaskStatus.COMPLETED;
        task.progress = 100;
        task.error = undefined;
        task.errorDetails = undefined;
        task.retryCount = 0;
        task.startedAt = undefined;
        task.completedAt = new Date();
        task.duration = 0;
        task.options = options;
        task.workflowStage = getString("task-detail-artifact-exists-skipped");
        await this.saveEnqueueChanges(batch);
        this.notifyEnqueueChange(
          task.id,
          () => {
            this.notifyProgress(
              task.id,
              100,
              getString("task-progress-artifact-exists-skipped"),
            );
            this.notifyComplete(task.id, true);
          },
          batch,
        );
        return false;
      }

      logTaskQueue(`失败任务重新入队: ${task.id}`);
      this.resetTaskForEnqueue(task, priority, options, workflowStage);
      await this.saveEnqueueChanges(batch);
      if (artifactType === "summary" || artifactType === "deepRead") {
        this.notifySummaryTaskEnqueued(task, batch);
      }
      return true;
    }

    task.status =
      priority || task.status === TaskStatus.PRIORITY
        ? TaskStatus.PRIORITY
        : TaskStatus.PENDING;
    task.options = options;
    task.createdAt = new Date();
    if (workflowStage !== undefined) {
      task.workflowStage = workflowStage;
    }
    await this.saveEnqueueChanges(batch);
    logTaskQueue(`更新已排队任务: ${task.id}`);
    return true;
  }

  private async shouldRegenerateCompletedTask(
    task: TaskItem,
    item: Zotero.Item,
    artifactType: FixedTaskArtifactType,
    options?: TaskItem["options"],
  ): Promise<boolean> {
    const artifact = await TaskArtifacts.probe(artifactType, item);
    const policyRequiresRegeneration = this.shouldRegenerateWhenArtifactExists(
      artifactType,
      options,
    );

    if (artifact.probeFailed) {
      logTaskQueue(
        `[zotero-aiuto] 任务 ${task.id} 产物探测失败，按策略决定是否重新生成: ${artifact.reason || "unknown"}`,
      );
      return policyRequiresRegeneration;
    }

    if (!artifact.exists) {
      logTaskQueue(
        `[zotero-aiuto] 任务 ${task.id} 的真实产物缺失，重新生成: ${artifact.reason || "missing"}`,
      );
      return true;
    }

    return policyRequiresRegeneration;
  }

  private shouldRegenerateWhenArtifactExists(
    artifactType: FixedTaskArtifactType,
    options?: TaskItem["options"],
  ): boolean {
    if (artifactType === "summary" || artifactType === "deepRead") {
      if (options?.forceOverwrite) {
        return true;
      }
      const policy = (
        (getPref("noteStrategy" as any) as string) || "skip"
      ).toLowerCase();
      return policy === "overwrite" || policy === "append";
    }

    return false;
  }

  private async shouldSkipNewFixedTaskForExistingArtifact(
    item: Zotero.Item,
    artifactType: FixedTaskArtifactType,
    options?: TaskItem["options"],
  ): Promise<boolean> {
    const artifact = await TaskArtifacts.probe(artifactType, item);
    if (artifact.probeFailed || !artifact.exists) {
      return false;
    }

    return !this.shouldRegenerateWhenArtifactExists(artifactType, options);
  }

  private async recordSkippedCompletedTask(
    task: TaskItem,
    message: string,
    batch?: TaskEnqueueBatch,
  ): Promise<void> {
    this.tasks.set(task.id, task);
    await this.saveEnqueueChanges(batch);
    this.notifyEnqueueChange(
      task.id,
      () => {
        this.notifyProgress(task.id, 100, message);
        this.notifyComplete(task.id, true);
      },
      batch,
    );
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
    task.createdAt = new Date();
    if (workflowStage !== undefined) {
      task.workflowStage = workflowStage;
    }
  }

  private async saveEnqueueChanges(batch?: TaskEnqueueBatch): Promise<void> {
    if (batch) {
      batch.hasChanges = true;
      return;
    }
    await this.saveToStorage();
  }

  private notifyEnqueueChange(
    taskId: string,
    notify: () => void,
    batch?: TaskEnqueueBatch,
  ): void {
    if (batch) {
      batch.notifications.set(taskId, notify);
      return;
    }
    notify();
  }

  private startEnqueuedTask(
    taskId: string,
    priority: boolean,
    batch?: TaskEnqueueBatch,
  ): void {
    if (batch) {
      batch.runnableTaskIds.add(taskId);
      return;
    }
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
      this.notifyStream(task.id, { type: "error" });
    }
  }

  private notifySummaryTaskEnqueued(
    task: TaskItem,
    batch?: TaskEnqueueBatch,
  ): void {
    if (task.taskType && task.taskType !== "summary") {
      return;
    }
    if (!this.progressCallbacks) {
      return;
    }
    this.notifyEnqueueChange(
      task.id,
      () => {
        this.notifyProgress(task.id, task.progress, "AI summary queued");
      },
      batch,
    );
  }

  // ==================== 任务管理 ====================

  private async hasUsableTaskSource(item: Zotero.Item): Promise<boolean> {
    if (!isQueueableAiSourceItem(item)) {
      logTaskQueue(`[zotero-aiuto] 跳过非顶层文献 AI 任务: ${item.id}`);
      throw new Error(getInvalidAiSourceItemMessage());
    }
    return ContentExtractor.hasUsableAnalyzableAttachment(item);
  }

  /**
   * 添加单个任务到队列
   *
   * @param item Zotero 文献条目
   * @param priority 是否优先处理
   * @returns 任务ID
   */
  public async addTask(
    item: Zotero.Item,
    priority: boolean = false,
    options?: TaskOptions,
  ): Promise<string> {
    if (!(await this.hasUsableTaskSource(item))) {
      throw new Error(
        await ContentExtractor.getUnavailableAttachmentMessage([item]),
      );
    }
    return this.enqueueTask(item, priority, options);
  }

  private async enqueueTask(
    item: Zotero.Item,
    priority: boolean,
    options?: TaskOptions,
    batch?: TaskEnqueueBatch,
  ): Promise<string> {
    if (options?.summaryMode && options.summaryMode !== "single") {
      return this.enqueueDeepReadTask(item, priority, options, batch);
    }

    const summaryOptions = {
      ...(options || {}),
      summaryMode: "single",
    };

    const taskId = getSummaryTaskId(item.id);
    if (
      summaryOptions.source === "auto" &&
      (batch
        ? this.deletedFixedTasks.has(getDeletedFixedTaskKey(item.id, "summary"))
        : this.isAutoCreationSuppressed(item.id, "summary"))
    ) {
      logTaskQueue(`自动扫描 AI 总结已被用户删除过，跳过入队: ${taskId}`);
      return taskId;
    }
    if (summaryOptions.source !== "auto") {
      this.clearDeletedFixedTask(item.id, "summary");
    }

    const legacyTaskId = getLegacySummaryTaskId(item.id);
    if (!this.tasks.has(taskId) && this.tasks.has(legacyTaskId)) {
      const legacyTask = this.tasks.get(legacyTaskId)!;
      this.tasks.delete(legacyTaskId);
      legacyTask.id = taskId;
      legacyTask.taskType = "summary";
      this.tasks.set(taskId, legacyTask);
      this.notifyRemoved(legacyTaskId);
    }

    // 检查是否已存在
    if (this.tasks.has(taskId)) {
      const existingTask = this.tasks.get(taskId)!;
      const shouldRun = await this.requeueExistingFixedTask(
        existingTask,
        item,
        "summary",
        priority,
        summaryOptions,
        undefined,
        batch,
      );
      if (!shouldRun) {
        return taskId;
      }

      this.startEnqueuedTask(taskId, priority, batch);
      return taskId;
    }

    if (
      await this.shouldSkipNewFixedTaskForExistingArtifact(
        item,
        "summary",
        summaryOptions,
      )
    ) {
      logTaskQueue(`AI 总结已存在且当前策略为跳过，跳过入队: ${taskId}`);
      await this.recordSkippedCompletedTask(
        {
          id: taskId,
          itemId: item.id,
          title: item.getField("title") as string,
          status: TaskStatus.COMPLETED,
          progress: 100,
          createdAt: new Date(),
          completedAt: new Date(),
          retryCount: 0,
          maxRetries: parseInt(getPref("maxRetries") as string) || 3,
          taskType: "summary",
          workflowStage: getString("task-detail-artifact-exists-skipped"),
          options: summaryOptions,
          duration: 0,
        },
        "AI summary already exists; skipped",
        batch,
      );
      return taskId;
    }

    // 创建任务项
    const task: TaskItem = {
      id: taskId,
      itemId: item.id,
      title: item.getField("title") as string,
      status: priority ? TaskStatus.PRIORITY : TaskStatus.PENDING,
      progress: 0,
      createdAt: new Date(),
      retryCount: 0,
      maxRetries: parseInt(getPref("maxRetries") as string) || 3,
      taskType: "summary",
      workflowStage: getString("task-stage-waiting-summary"),
      options: summaryOptions,
    };

    this.tasks.set(taskId, task);
    await this.saveEnqueueChanges(batch);
    this.notifySummaryTaskEnqueued(task, batch);

    logTaskQueue(`添加任务: ${task.title} (${taskId})`);

    this.startEnqueuedTask(taskId, priority, batch);

    return taskId;
  }

  public async addDeepReadTask(
    item: Zotero.Item,
    priority: boolean = false,
    options?: TaskOptions,
  ): Promise<string> {
    if (!(await this.hasUsableTaskSource(item))) {
      throw new Error(
        await ContentExtractor.getUnavailableAttachmentMessage([item]),
      );
    }
    return this.enqueueDeepReadTask(item, priority, options);
  }

  private async enqueueDeepReadTask(
    item: Zotero.Item,
    priority: boolean,
    options?: TaskOptions,
    batch?: TaskEnqueueBatch,
  ): Promise<string> {
    const taskId = getDeepReadTaskId(item.id);
    const deepReadOptions = {
      ...(options || {}),
      summaryMode: "deepRead",
    };
    if (
      deepReadOptions.source === "auto" &&
      (batch
        ? this.deletedFixedTasks.has(
            getDeletedFixedTaskKey(item.id, "deepRead"),
          )
        : this.isAutoCreationSuppressed(item.id, "deepRead"))
    ) {
      logTaskQueue(`自动扫描 AI 精读已被用户删除过，跳过入队: ${taskId}`);
      return taskId;
    }
    if (deepReadOptions.source !== "auto") {
      this.clearDeletedFixedTask(item.id, "deepRead");
    }

    if (this.tasks.has(taskId)) {
      const existingTask = this.tasks.get(taskId)!;
      const shouldRun = await this.requeueExistingFixedTask(
        existingTask,
        item,
        "deepRead",
        priority,
        deepReadOptions,
        getString("task-stage-waiting-deep-read"),
        batch,
      );
      if (!shouldRun) return taskId;

      this.startEnqueuedTask(taskId, priority, batch);
      return taskId;
    }

    if (
      await this.shouldSkipNewFixedTaskForExistingArtifact(
        item,
        "deepRead",
        deepReadOptions,
      )
    ) {
      logTaskQueue(`AI 精读已存在且当前策略为跳过，跳过入队: ${taskId}`);
      await this.recordSkippedCompletedTask(
        {
          id: taskId,
          itemId: item.id,
          title: item.getField("title") as string,
          status: TaskStatus.COMPLETED,
          progress: 100,
          createdAt: new Date(),
          completedAt: new Date(),
          retryCount: 0,
          maxRetries: parseInt(getPref("maxRetries") as string) || 3,
          taskType: "deepRead",
          workflowStage: getString("task-detail-artifact-exists-skipped"),
          options: deepReadOptions,
          duration: 0,
        },
        "AI deep read already exists; skipped",
        batch,
      );
      return taskId;
    }

    const task: TaskItem = {
      id: taskId,
      itemId: item.id,
      title: item.getField("title") as string,
      status: priority ? TaskStatus.PRIORITY : TaskStatus.PENDING,
      progress: 0,
      createdAt: new Date(),
      retryCount: 0,
      maxRetries: 1,
      taskType: "deepRead",
      workflowStage: getString("task-stage-waiting-deep-read"),
      options: deepReadOptions,
    };

    this.tasks.set(taskId, task);
    await this.saveEnqueueChanges(batch);
    this.notifySummaryTaskEnqueued(task, batch);

    logTaskQueue(`添加 AI 精读任务: ${task.title} (${taskId})`);

    this.startEnqueuedTask(taskId, priority, batch);

    return taskId;
  }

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
   * 批量添加任务
   *
   * @param items Zotero 文献条目数组
   * @param priority 是否优先处理
   * @param options 总结/精读模式及入队策略
   * @returns 有可用分析附件的条目的任务ID数组；无可用附件的条目不入队
   */
  public async addTasks(
    items: Zotero.Item[],
    priority: boolean = false,
    options?: TaskOptions,
  ): Promise<string[]> {
    const taskIds = await this.enqueueTaskBatch(
      items,
      priority,
      async (item, batch) => {
        if (!(await this.hasUsableTaskSource(item))) return undefined;
        return this.enqueueTask(item, priority, options, batch);
      },
    );
    const skippedCount = items.length - taskIds.length;
    if (skippedCount > 0) {
      logTaskQueue(
        `[zotero-aiuto] 跳过 ${skippedCount} 篇无可用分析附件的文献`,
      );
    }
    return taskIds;
  }

  /** 统一批量入队的保存、UI 让步和调度恢复。 */
  private async enqueueTaskBatch(
    items: Zotero.Item[],
    priority: boolean,
    enqueue: (
      item: Zotero.Item,
      batch: TaskEnqueueBatch,
    ) => Promise<string | undefined>,
  ): Promise<string[]> {
    if (items.length === 0) return [];
    const taskIds: string[] = [];
    const batch: TaskEnqueueBatch = {
      hasChanges: false,
      runnableTaskIds: new Set(),
      notifications: new Map(),
    };
    this.activeEnqueueBatches++;
    this.mergeStoredDeletedFixedTasks();

    try {
      for (const [index, item] of items.entries()) {
        const taskId = await enqueue(item, batch);
        if (taskId !== undefined) taskIds.push(taskId);
        // 以检查数计数，全部被过滤的批次也需要让出 UI。
        if ((index + 1) % 50 === 0 && index + 1 < items.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
      return taskIds;
    } finally {
      // 即使中途失败，也保存已经入队的任务，并恢复调度。
      try {
        if (batch.hasChanges) await this.saveToStorage();
      } finally {
        this.activeEnqueueBatches--;
      }
      for (const [taskId, notify] of batch.notifications) {
        if (this.tasks.has(taskId)) notify();
      }
      for (const taskId of batch.runnableTaskIds) {
        const task = this.tasks.get(taskId);
        if (
          task?.status === TaskStatus.PENDING ||
          task?.status === TaskStatus.PRIORITY
        ) {
          this.startEnqueuedTask(taskId, priority);
        }
      }
    }
  }

  /**
   * 清空指定文献和任务类型对应的队列记录。
   *
   * 用于批量删除 zotero-aiuto 笔记时同步移除旧任务，再按需要重新入普通队列。
   */
  public async clearTasksForItems(
    itemIds: Iterable<number>,
    taskTypes?: Iterable<TaskType>,
  ): Promise<number> {
    const itemIdSet = new Set(itemIds);
    if (itemIdSet.size === 0) {
      return 0;
    }

    const taskTypeSet = taskTypes ? new Set(taskTypes) : null;
    const removedIds: string[] = [];
    let removedCount = 0;

    for (const [taskId, task] of Array.from(this.tasks.entries())) {
      if (!itemIdSet.has(task.itemId)) continue;

      const taskType = task.taskType || "summary";
      if (taskTypeSet && !taskTypeSet.has(taskType)) continue;

      if (
        task.status === TaskStatus.PROCESSING &&
        (taskType === "summary" ||
          taskType === "deepRead" ||
          taskType === "template")
      ) {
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

    this.markDeletedFixedTask(task);

    if (task.status === TaskStatus.PROCESSING) {
      this.abortingTasks.add(taskId);
      const controller = this.taskAbortControllers.get(taskId);
      controller?.abort(getString("provider-error-aborted"));
    }

    this.tasks.delete(taskId);
    this.processingTasks.delete(taskId);
    this.taskAbortControllers.delete(taskId);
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

  private async markRelatedFixedTasksCompleted(
    sourceTask: TaskItem,
    taskType: "summary" | "deepRead",
    message: string,
  ): Promise<void> {
    for (const task of this.tasks.values()) {
      if (task.id === sourceTask.id) continue;
      if (task.itemId !== sourceTask.itemId) continue;
      if (getEffectiveTaskType(task) !== taskType) continue;
      if (task.status === TaskStatus.COMPLETED) continue;
      if (task.status === TaskStatus.PROCESSING) continue;
      if (
        this.processingTasks.has(task.id) ||
        this.taskAbortControllers.has(task.id)
      )
        continue;
      if (this.shouldRegenerateWhenArtifactExists(taskType, task.options))
        continue;

      task.status = TaskStatus.COMPLETED;
      task.progress = 100;
      task.error = undefined;
      task.errorDetails = undefined;
      task.retryCount = 0;
      task.startedAt = undefined;
      task.completedAt = new Date();
      task.duration = 0;
      task.workflowStage = getString("task-queue-status-completed");
      task.stage = "completed";
      task.stageLabel = getString("task-queue-status-completed");
      task.stageDetail = undefined;
      task.stageUpdatedAt = new Date();
      this.processingTasks.delete(task.id);
      this.abortingTasks.delete(task.id);
      this.taskAbortControllers.delete(task.id);
      this.notifyProgress(task.id, 100, message);
      this.notifyComplete(task.id, true);
      this.notifyStream(task.id, { type: "finish" });
      logTaskQueue(
        `同一文献的重复任务产物已完整，修正为完成: ${task.title} (${task.id})`,
      );
    }
  }

  public async markTaskCompletedIfArtifactReady(
    taskId: string,
    message = getString("task-progress-artifact-ready-completed"),
  ): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task || task.status === TaskStatus.COMPLETED) return false;

    const taskType = getEffectiveTaskType(task);
    if (taskType !== "summary" && taskType !== "deepRead") return false;

    const initialStatus = task.status;
    const createdAt = task.createdAt;
    const startedAt = task.startedAt;
    const canReconcile = () =>
      this.tasks.get(taskId) === task &&
      task.status === initialStatus &&
      task.createdAt === createdAt &&
      task.startedAt === startedAt &&
      task.status !== TaskStatus.PROCESSING &&
      !this.processingTasks.has(taskId) &&
      !this.taskAbortControllers.has(taskId) &&
      !this.shouldRegenerateWhenArtifactExists(taskType, task.options);
    if (!canReconcile()) return false;

    const item = await Zotero.Items.getAsync(task.itemId);
    if (!item) return false;

    const artifact = await TaskArtifacts.probe(taskType, item as Zotero.Item);
    // The queue can start, replace or remove the task during either await.
    if (artifact.probeFailed || !artifact.exists || !canReconcile())
      return false;

    task.status = TaskStatus.COMPLETED;
    task.progress = 100;
    task.error = undefined;
    task.errorDetails = undefined;
    task.retryCount = 0;
    task.startedAt = undefined;
    task.completedAt = new Date();
    task.duration = 0;
    task.workflowStage = getString("task-queue-status-completed");
    task.stage = "completed";
    task.stageLabel = getString("task-queue-status-completed");
    task.stageDetail = undefined;
    task.stageUpdatedAt = new Date();
    this.processingTasks.delete(taskId);
    this.abortingTasks.delete(taskId);
    this.taskAbortControllers.delete(taskId);

    await this.markRelatedFixedTasksCompleted(task, taskType, message);
    await this.saveToStorage();
    this.notifyProgress(taskId, 100, message);
    this.notifyComplete(taskId, true);
    this.notifyStream(taskId, { type: "finish" });
    logTaskQueue(
      `任务产物已完整，修正任务状态为完成: ${task.title} (${taskId})`,
    );
    return true;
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

    const taskType = task.taskType || "summary";
    if (
      taskType !== "summary" &&
      taskType !== "deepRead" &&
      taskType !== "template"
    ) {
      throw new Error(getString("task-error-abort-unsupported-type"));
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
   * 按状态筛选任务
   *
   * @param status 任务状态
   */
  public getTasksByStatus(status: TaskStatus): TaskItem[] {
    return this.getAllTasks().filter((task) => task.status === status);
  }

  /**
   * 获取排序后的任务列表
   *
   * 排序规则:
   * 1. 优先处理
   * 2. 处理中
   * 3. 待处理
   * 4. 失败
   * 5. 已完成
   *
   * 同状态内按创建时间升序
   */
  public getSortedTasks(): TaskItem[] {
    const statusOrder: Record<TaskStatus, number> = {
      [TaskStatus.PRIORITY]: 1,
      [TaskStatus.PROCESSING]: 2,
      [TaskStatus.PENDING]: 3,
      [TaskStatus.FAILED]: 4,
      [TaskStatus.BLOCKED]: 5,
      [TaskStatus.SKIPPED]: 6,
      [TaskStatus.COMPLETED]: 7,
    };

    return this.getAllTasks().sort((a, b) => {
      // 先按状态排序
      const statusDiff = statusOrder[a.status] - statusOrder[b.status];
      if (statusDiff !== 0) {
        return statusDiff;
      }

      if (
        a.pipelineRunId &&
        a.pipelineRunId === b.pipelineRunId &&
        (a.pipelineOrder ?? 0) !== (b.pipelineOrder ?? 0)
      ) {
        return (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0);
      }

      // 同状态按创建时间排序
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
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

  public isAutoCreationSuppressed(
    itemId: number,
    taskType: AutoSuppressibleTaskType,
  ): boolean {
    this.mergeStoredDeletedFixedTasks();
    return this.deletedFixedTasks.has(getDeletedFixedTaskKey(itemId, taskType));
  }

  private markDeletedFixedTask(task: TaskItem): void {
    const taskType = getEffectiveTaskType(task);
    if (!isAutoSuppressibleTaskType(taskType)) return;

    const key = getDeletedFixedTaskKey(task.itemId, taskType);
    this.clearedDeletedFixedTaskKeys.delete(key);
    this.deletedFixedTasks.set(key, {
      key,
      itemId: task.itemId,
      taskType,
      deletedAt: new Date().toISOString(),
    });
  }

  private clearDeletedFixedTask(
    itemId: number,
    taskType: AutoSuppressibleTaskType,
  ): void {
    const key = getDeletedFixedTaskKey(itemId, taskType);
    // 保存时统一合并其他窗口的删除记录；当前显式入队的键优先。
    this.deletedFixedTasks.delete(key);
    this.clearedDeletedFixedTaskKeys.add(key);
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
   * 更新执行器设置
   *
   * @param maxConcurrency 最大并发数
   * @param intervalSeconds 执行间隔(秒)
   */
  public updateSettings(batchSize: number, intervalSeconds: number): void {
    this.batchSize = Math.max(1, Math.floor(batchSize));
    this.maxConcurrency = Math.max(1, this.batchSize);
    this.executionInterval = Math.max(1, Math.floor(intervalSeconds)) * 1000;

    // 如果正在运行,仅重建定时器以应用新间隔
    // 不调用 stop()/start()，避免打断正在执行的批次
    if (this.isRunning) {
      this.startExecutorTimer();
    }

    logTaskQueue(
      `更新执行器设置: 批次大小=${this.batchSize}, 间隔=${this.executionInterval / 1000}秒`,
    );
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

    this.mergeStoredDeletedFixedTasks();
    const hasRunnableTask = this.getAllTasks().some(
      (task) =>
        (task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING) &&
        !this.isTaskDeletedByUser(task),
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
    if (
      this.isShutDown ||
      this.isBatchRunning ||
      this.activeEnqueueBatches > 0
    ) {
      return;
    }

    this.isBatchRunning = true;
    const progressedPipelineIds = new Set<string>();

    try {
      this.mergeStoredDeletedFixedTasks();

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

      // 获取待处理任务（按优先级、pipelineOrder、创建时间排序）
      const pendingTasks = this.getAllTasks()
        .filter(
          (task) =>
            (task.status === TaskStatus.PRIORITY ||
              task.status === TaskStatus.PENDING) &&
            !this.isTaskDeletedByUser(task) &&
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
      } else if (
        !this.isShutDown &&
        this.isRunning &&
        progressedPipelineIds.size > 0
      ) {
        const hasMoreInPipeline = this.getAllTasks().some(
          (task) =>
            Boolean(task.pipelineRunId) &&
            progressedPipelineIds.has(task.pipelineRunId!) &&
            (task.status === TaskStatus.PRIORITY ||
              task.status === TaskStatus.PENDING),
        );
        if (hasMoreInPipeline && this.pipelineAdvanceTimerId === null) {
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
    this.mergeStoredDeletedFixedTasks();
    if (this.isTaskDeletedByUser(task)) {
      this.tasks.delete(taskId);
      this.processingTasks.delete(taskId);
      this.taskAbortControllers.delete(taskId);
      this.abortingTasks.delete(taskId);
      await this.saveToStorage();
      this.notifyRemoved(taskId);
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
    const isDeepReadTask = task.taskType === "deepRead";
    const startedMessage = isTemplateTask
      ? getString("task-started-template", {
          args: { name: task.templateName || task.templateId || "" },
        })
      : isDeepReadTask
        ? getString("task-started-deep-read")
        : getString("task-started-summary");
    const startedLabel = isTemplateTask
      ? getString("task-stage-processing-template", {
          args: { name: task.templateName || task.templateId || "" },
        })
      : isDeepReadTask
        ? getString("task-stage-processing-deep-read")
        : getString("task-stage-processing-summary");
    this.updateTaskProgress(task, task.progress, startedMessage, {
      stage: "preparing",
      label: startedLabel,
      detail: getString("task-detail-started", {
        args: { title: task.title },
      }),
    });
    this.notifyStream(taskId, { type: "start", title: task.title });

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

        const result = await this.runTemplate(template, item, {
          forceOverwrite: Boolean(
            task.forceOverwrite ?? task.options?.forceOverwrite,
          ),
          abortSignal: abortController.signal,
          onProgress: (info) => {
            const mappedStage: TaskStage =
              info.stage === "skipped"
                ? "skipped"
                : info.stage === "completed"
                  ? "completed"
                  : info.stage === "extracting"
                    ? "pdf-extracting"
                    : info.stage === "chapter-planning"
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
          onStreamChunk: (chunk) => {
            if (this.abortingTasks.has(taskId)) return;
            try {
              this.notifyStream(taskId, { type: "chunk", chunk });
            } catch (e) {
              logTaskQueue(`流式内容广播失败: ${e}`);
            }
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
          this.notifyStream(taskId, { type: "finish" });
          logTaskQueue(
            `模板任务已跳过: ${task.title} / ${template.name} (${task.skipReason})`,
          );
          return true;
        }

        task.status = TaskStatus.COMPLETED;
        task.outputSummary = this.buildTemplateOutputSummary(result);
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
        this.notifyStream(taskId, { type: "finish" });
        logTaskQueue(
          `模板任务完成: ${task.title} / ${template.name} (耗时${task.duration}秒)`,
        );
        return false;
      }

      // 检查是否有可分析附件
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

      // 调用 NoteGenerator 生成笔记
      await NoteGenerator.generateNoteForItem(
        item,
        undefined, // 不使用输出窗口,通过流式回调转发
        (message: string, progress: number, meta?: TaskProgressMeta) => {
          // 更新任务进度
          this.updateTaskProgress(task, progress, message, meta);
        },
        (chunk: string) => {
          if (this.abortingTasks.has(taskId)) {
            return;
          }
          // 将增量内容广播给监听者
          try {
            this.notifyStream(taskId, { type: "chunk", chunk });
          } catch (e) {
            logTaskQueue(`流式内容广播失败: ${e}`);
          }
        },
        {
          ...(task.options || {}),
          abortSignal: abortController.signal,
        },
      );

      const artifactType: FixedTaskArtifactType =
        task.taskType === "deepRead" ? "deepRead" : "summary";
      const artifact = await TaskArtifacts.probe(artifactType, item);
      if (!artifact.exists) {
        if (
          artifactType === "deepRead" &&
          artifact.reason === "deep-read-slots-incomplete"
        ) {
          task.status = TaskStatus.FAILED;
          task.progress = Math.min(task.progress || 0, 95);
          task.completedAt = new Date();
          task.duration = task.startedAt
            ? Math.floor(
                (task.completedAt.getTime() - task.startedAt.getTime()) / 1000,
              )
            : undefined;
          task.error = getString("task-error-deep-read-incomplete-stop");
          task.errorDetails = `Deep-read artifact incomplete after one execution: ${artifact.reason || "incomplete"}.`;
          this.updateTaskProgress(task, task.progress, task.error, {
            stage: "failed",
            label: getString("progress-deepread-incomplete"),
            detail: task.errorDetails,
          });
          this.notifyComplete(taskId, false, task.error);
          this.notifyStream(taskId, { type: "error" });
          logTaskQueue(
            `AI 精读未完整，停止自动补全以避免重复 API 调用: ${task.title} (${taskId})`,
          );
          return false;
        }

        throw new Error(
          artifactType === "deepRead"
            ? getString("task-detail-deep-read-artifact-incomplete", {
                args: { reason: artifact.reason || "incomplete" },
              })
            : getString("task-detail-summary-artifact-incomplete", {
                args: { reason: artifact.reason || "incomplete" },
              }),
        );
      }

      if (this.abortingTasks.has(taskId) || abortController.signal.aborted) {
        throw new Error(getString("provider-error-aborted"));
      }

      // 任务成功完成
      task.status = TaskStatus.COMPLETED;
      this.updateTaskProgress(
        task,
        100,
        getString("task-queue-detail-task-completed"),
        {
          stage: "completed",
          label: getString("progress-completed"),
          detail: getString("task-detail-completed", {
            args: { title: task.title },
          }),
        },
      );
      task.completedAt = new Date();
      task.duration = Math.floor(
        (task.completedAt.getTime() - task.startedAt!.getTime()) / 1000,
      );

      logTaskQueue(`任务完成: ${task.title} (耗时${task.duration}秒)`);
      await this.markRelatedFixedTasksCompleted(
        task,
        artifactType,
        artifactType === "deepRead"
          ? getString("task-detail-deep-read-artifact-fixed")
          : getString("task-detail-summary-artifact-fixed"),
      );
      await this.saveToStorage();
      this.notifyComplete(taskId, true);
      // 发送结束事件
      this.notifyStream(taskId, { type: "finish" });
      return false; // 非快速失败，计入批次
    } catch (error: any) {
      // 任务失败
      if (error instanceof LLMIncompleteError)
        task.progress = Math.min(task.progress || 0, 95);
      const isTaskAborted =
        this.abortingTasks.has(taskId) ||
        abortController.signal.aborted ||
        isAbortError(error, abortController.signal);
      const failedAtStage = task.workflowStage;
      task.error = isTaskAborted
        ? getString("provider-error-aborted")
        : this.getTaskErrorMessage(error);
      const suppressTaskRetry = this.shouldSuppressTaskRetry(error, task);

      // 无 PDF 附件错误直接标记失败，不重试（用户需要手动添加 PDF）
      const isNoPdfError =
        task.error === getNoPdfErrorMessage() ||
        task.error === getLegacyNoPdfErrorMessage();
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
      task.errorDetails = isTaskAborted
        ? getTaskAbortDetail()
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
      this.notifyStream(taskId, { type: "error" });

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

    // Summary tasks report 40% right before entering the model call. If an
    // error happens after that point, a queue-level retry would just multiply
    // real API requests beyond the model-platform attempt cap.
    return (
      (!task?.taskType || task.taskType === "summary") &&
      (task?.progress || 0) >= 40
    );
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
      `taskType: ${task.taskType || "summary"}`,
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
   * 注册流式事件回调
   */
  public onStream(callback: TaskStreamCallback): () => void {
    this.streamCallbacks.add(callback);
    return () => this.streamCallbacks.delete(callback);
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

  /** 通知流式事件 */
  private notifyStream(
    taskId: string,
    event: {
      type: "start" | "chunk" | "finish" | "error";
      chunk?: string;
      title?: string;
    },
  ): void {
    this.streamCallbacks.forEach((cb) => {
      try {
        cb(taskId, event);
      } catch (e) {
        logTaskQueue(`流式回调执行失败: ${e}`);
      }
    });
  }

  // ==================== 持久化 ====================

  private isTaskDeletedByUser(task: TaskItem): boolean {
    const taskType = getEffectiveTaskType(task);
    if (!isAutoSuppressibleTaskType(taskType)) return false;
    return this.deletedFixedTasks.has(
      getDeletedFixedTaskKey(task.itemId, taskType),
    );
  }

  private dropDeletedFixedTasksFromMemory(): void {
    for (const task of Array.from(this.tasks.values())) {
      if (!this.isTaskDeletedByUser(task)) continue;
      this.tasks.delete(task.id);
      this.processingTasks.delete(task.id);
      this.taskAbortControllers.delete(task.id);
      this.abortingTasks.delete(task.id);
      this.notifyRemoved(task.id);
    }
  }

  private loadDeletedFixedTasksFromData(data: any): void {
    this.deletedFixedTasks.clear();
    for (const raw of data?.deletedFixedTasks || []) {
      const itemId = Number(raw?.itemId);
      const taskType = String(raw?.taskType || "") as TaskType;
      if (!Number.isFinite(itemId)) continue;
      if (!isAutoSuppressibleTaskType(taskType)) continue;
      const key = getDeletedFixedTaskKey(itemId, taskType);
      this.deletedFixedTasks.set(key, {
        key,
        itemId,
        taskType,
        deletedAt:
          typeof raw?.deletedAt === "string"
            ? raw.deletedAt
            : new Date().toISOString(),
      });
    }
  }

  private mergeStoredDeletedFixedTasks(): void {
    try {
      const stored = Zotero.Prefs.get(TASK_QUEUE_PREF, true) as string;
      if (!stored) return;
      const data = JSON.parse(stored);
      for (const raw of data?.deletedFixedTasks || []) {
        const itemId = Number(raw?.itemId);
        const taskType = String(raw?.taskType || "") as TaskType;
        if (!Number.isFinite(itemId)) continue;
        if (!isAutoSuppressibleTaskType(taskType)) continue;
        const key = getDeletedFixedTaskKey(itemId, taskType);
        if (this.clearedDeletedFixedTaskKeys.has(key)) continue;
        if (this.deletedFixedTasks.has(key)) continue;
        this.deletedFixedTasks.set(key, {
          key,
          itemId,
          taskType,
          deletedAt:
            typeof raw?.deletedAt === "string"
              ? raw.deletedAt
              : new Date().toISOString(),
        });
      }
    } catch {
      // Ignore malformed snapshots; normal task loading will report them.
    }
  }

  /**
   * 从持久化存储加载任务队列
   *
   * @param resetProcessingTasks 是否将处理中任务重置为待处理
   */
  private loadFromStorage(resetProcessingTasks: boolean): void {
    try {
      const stored = Zotero.Prefs.get(TASK_QUEUE_PREF, true) as string;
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

      this.loadDeletedFixedTasksFromData(data);

      // 恢复任务数据（向下兼容映射旧 summary / deepRead 任务的 templateId）
      this.tasks.clear();
      for (const taskData of data.tasks || []) {
        const legacyTaskType = (taskData.taskType || "summary") as TaskType;
        const mappedTemplateId =
          taskData.templateId ||
          (legacyTaskType === "deepRead"
            ? BUILTIN_DEEP_READ_TEMPLATE_ID
            : legacyTaskType === "summary"
              ? BUILTIN_SUMMARY_TEMPLATE_ID
              : undefined);
        const task: TaskItem = {
          ...taskData,
          taskType: legacyTaskType,
          ...(mappedTemplateId ? { templateId: mappedTemplateId } : {}),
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

        // 插件重启恢复时，处理中任务无法继续执行，改为待处理重新排队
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
    if (this.processingTasks.size > 0 || this.activeEnqueueBatches > 0) {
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
      this.mergeStoredDeletedFixedTasks();
      this.dropDeletedFixedTasksFromMemory();
      const data = {
        tasks: Array.from(this.tasks.values()),
        deletedFixedTasks: Array.from(this.deletedFixedTasks.values()),
        savedAt,
      };

      Zotero.Prefs.set(TASK_QUEUE_PREF, JSON.stringify(data), true);
      this.lastLoadedSnapshotAt = savedAt;
      this.clearedDeletedFixedTaskKeys.clear();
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

  // ==================== 今日统计 ====================

  /**
   * 获取今日完成的任务数
   */
  public getTodayCompletedCount(): number {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return this.getAllTasks().filter(
      (task) =>
        task.status === TaskStatus.COMPLETED &&
        task.completedAt &&
        task.completedAt >= today,
    ).length;
  }

  /**
   * 获取今日失败的任务数
   */
  public getTodayFailedCount(): number {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    return this.getAllTasks().filter(
      (task) =>
        task.status === TaskStatus.FAILED &&
        task.completedAt &&
        task.completedAt >= today,
    ).length;
  }
}
