import { getPref } from "../utils/prefs";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";
import {
  buildPipelineDependencyIndex,
  isTaskEligibleInIndex,
  type ClearedDependencies,
  type PipelineDependencyIndex,
} from "./taskQueueDependencies";

interface CandidateEntry {
  task: TaskItem;
  isPriority: boolean;
  cacheMatch: boolean;
  createdAtMs: number;
  order: number;
}

export function selectTaskBatch(
  tasksById: Map<string, TaskItem>,
  processingTasks: Map<string, number>,
  batchSize: number,
  lastCompletedStandaloneMeta: { templateId: string } | null | undefined,
  isStandalonePureMetadataTask: (
    task: TaskItem,
    index?: PipelineDependencyIndex,
  ) => boolean,
  cleared?: ClearedDependencies,
): {
  tasksToExecute: TaskItem[];
  pendingCount: number;
  progressedPipelineIds: Set<string>;
} {
  const progressedPipelineIds = new Set<string>();
  const index = buildPipelineDependencyIndex(
    tasksById.values(),
    processingTasks,
  );
  const { processingItemIds } = index;
  const available = batchSize - processingItemIds.size;

  // 获取待处理任务（按优先级、pipelineOrder、同纯元数据模板聚合、创建时间排序）
  const preferredMetaTemplateId =
    getPref("enablePromptCacheOptimization") === true &&
    lastCompletedStandaloneMeta
      ? lastCompletedStandaloneMeta.templateId
      : undefined;

  let pendingCount = 0;
  const candidates: CandidateEntry[] = [];
  for (const task of tasksById.values()) {
    const isPriority = task.status === TaskStatus.PRIORITY;
    if (!isPriority && task.status !== TaskStatus.PENDING) continue;
    if (!isTaskEligibleInIndex(task, index, cleared)) continue;
    pendingCount++;
    if (available <= 0 || processingItemIds.has(task.itemId)) continue;
    const cacheMatch =
      preferredMetaTemplateId !== undefined &&
      task.templateId === preferredMetaTemplateId &&
      isStandalonePureMetadataTask(task, index);
    candidates.push({
      task,
      isPriority,
      cacheMatch,
      createdAtMs: task.createdAt.getTime(),
      order: task.pipelineOrder ?? 0,
    });
  }

  if (pendingCount === 0 || candidates.length === 0) {
    return { tasksToExecute: [], pendingCount, progressedPipelineIds };
  }

  candidates.sort((a, b) => {
    if (a.isPriority !== b.isPriority) return a.isPriority ? -1 : 1;
    if (
      a.task.pipelineRunId &&
      a.task.pipelineRunId === b.task.pipelineRunId &&
      a.task.itemId === b.task.itemId
    ) {
      const orderDiff = a.order - b.order;
      if (orderDiff !== 0) return orderDiff;
    }
    if (a.cacheMatch !== b.cacheMatch) return a.cacheMatch ? -1 : 1;
    return a.createdAtMs - b.createdAtMs;
  });

  // 选取本批次要执行的任务：同一 itemId 最多 1 个，跨条目并发上限 batchSize
  const tasksToExecute: TaskItem[] = [];
  const selectedItemIds = new Set<number>(processingItemIds);
  for (const entry of candidates) {
    if (tasksToExecute.length >= available) break;
    const candidate = entry.task;
    if (selectedItemIds.has(candidate.itemId)) continue;
    selectedItemIds.add(candidate.itemId);
    tasksToExecute.push(candidate);
    if (candidate.pipelineRunId) {
      progressedPipelineIds.add(candidate.pipelineRunId);
    }
  }

  return {
    tasksToExecute,
    pendingCount,
    progressedPipelineIds,
  };
}
