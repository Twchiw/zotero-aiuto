import type { TemplateUsageSummary } from "./templates/types";

/**
 * 任务状态枚举
 */
export enum TaskStatus {
  PENDING = "pending", // 待处理
  PROCESSING = "processing", // 处理中
  COMPLETED = "completed", // 已完成
  ABORTED = "aborted",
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
  rebuild?: import("./collectionNoteRebuild").NoteRevision;
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
}

export interface AddTemplatePipelineOptions {
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
  pipelineRunId?: string;
  /** 后续批次是否仍可能加入本次流水线 */
  mayAppend?: boolean;
}

export interface AddAutoTemplatePipelineOptions {
  priority?: boolean;
  forceOverwrite?: boolean;
  source?: TaskSource;
}

export interface TaskOptions {
  rebuild?: import("./collectionNoteRebuild").NoteRevision;
  forceOverwrite?: boolean;
  /** auto 表示自动扫描创建；用户手动/批量扫描不设置或设为 manual。 */
  source?: TaskCreationSource;
}

export type TaskRetryMode = "resumeFailed" | "restart";

export interface RetryTaskOptions {
  mode?: TaskRetryMode;
}

export interface CommittedFieldEntry {
  jsonKey?: string;
  targetType: "standardField" | "extraKey";
  fieldName: string;
  resolvedFieldName: string;
  writeMode?: "overwrite" | "append" | "fillEmpty";
  valueFingerprint: string;
  writtenPreview?: string;
}

export type CommittedActionTarget =
  | {
      kind: "note";
      noteId?: number;
      title?: string;
    }
  | {
      kind: "markdown";
      destination: "localFolder" | "attachment";
      targetPath?: string;
      fileName?: string;
      attachmentId?: number;
    }
  | {
      kind: "field";
      mode: "text" | "json";
      fields: CommittedFieldEntry[];
    }
  | {
      kind: "tags";
      tags: string[];
      finalTags?: string[];
    }
  | {
      kind: "collections";
      collectionIds: number[];
      afterIds?: number[];
    };

export interface CommittedActionRecord {
  runId: string;
  actionKey: string;
  scopeId: string;
  actionType:
    | "writeNote"
    | "writeMarkdown"
    | "writeField"
    | "addTags"
    | "assignCollections";
  writeMode?: string;
  status: "completed" | "skipped" | "unsupported";
  committedAt: string;
  target?: CommittedActionTarget;
  targetFingerprint?: string;
  writtenPreview?: string;
  slotPartial?: boolean;
}

export interface TaskRunRecoveryState {
  runId: string;
  templateId: string;
  inputVersion?: string;
  completedStepIds: string[];
  committedActions: CommittedActionRecord[];
  failedActionKey?: string;
  failedReason?: string;
}

export function hasTaskPartialRecovery(
  task: Pick<TaskItem, "recovery"> | undefined | null,
): boolean {
  return Boolean(
    task?.recovery &&
      ((task.recovery.committedActions?.length ?? 0) > 0 ||
        (task.recovery.completedStepIds?.length ?? 0) > 0),
  );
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
  retryPending?: boolean; // 已安排自动重试，等待执行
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
  /** 等待后续批次时保留已清理的依赖结果 */
  pipelineMayAppend?: boolean;
  /** 严格前置依赖模板 ID 列表 */
  dependsOnTemplateIds?: string[];
  /** 命中跳过规则的原因 */
  skipReason?: string;
  /** 触发阻断的前置模板 ID 列表 */
  blockedByTemplateIds?: string[];
  /** 模板执行输出摘要 */
  outputs?: import("./taskOutputs").TaskOutput[];
  outputSummary?: string;
  committedActions?: string[];
  /** 部分失败/中断后的结构化恢复状态 */
  recovery?: TaskRunRecoveryState;
  /** 下次重试时的恢复策略 */
  retryMode?: TaskRetryMode;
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
  aborted: number;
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
