import { getPref } from "../utils/prefs";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";
import {
  isTaskPipelineEligible,
  type ClearedDependencies,
} from "./taskQueueDependencies";

export function selectTaskBatch(
  tasksById: Map<string, TaskItem>,
  processingTasks: Map<string, number>,
  batchSize: number,
  lastCompletedStandaloneMeta: { templateId: string } | null | undefined,
  isStandalonePureMetadataTask: (task: TaskItem) => boolean,
  cleared?: ClearedDependencies,
): {
  tasksToExecute: TaskItem[];
  pendingCount: number;
  progressedPipelineIds: Set<string>;
} {
  const tasks = Array.from(tasksById.values());
  const progressedPipelineIds = new Set<string>();
  const processingItemIds = new Set(processingTasks.values());
  for (const task of tasks) {
    if (task.status === TaskStatus.PROCESSING) {
      processingItemIds.add(task.itemId);
    }
  }
  const available = batchSize - processingItemIds.size;

  // 获取待处理任务（按优先级、pipelineOrder、同纯元数据模板聚合、创建时间排序）
  const preferredMetaTemplateId =
    getPref("enablePromptCacheOptimization") === true &&
    lastCompletedStandaloneMeta
      ? lastCompletedStandaloneMeta.templateId
      : undefined;
  const pendingTasks = Array.from(tasks)
    .filter(
      (task) =>
        (task.status === TaskStatus.PRIORITY ||
          task.status === TaskStatus.PENDING) &&
        isTaskPipelineEligible(task, tasks, cleared),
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
          isStandalonePureMetadataTask(a);
        const bMatch =
          b.templateId === preferredMetaTemplateId &&
          isStandalonePureMetadataTask(b);
        if (aMatch !== bMatch) return aMatch ? -1 : 1;
      }
      return a.createdAt.getTime() - b.createdAt.getTime();
    });

  if (pendingTasks.length === 0) {
    return { tasksToExecute: [], pendingCount: 0, progressedPipelineIds };
  }

  // 选取本批次要执行的任务：同一 itemId 最多 1 个，跨条目并发上限 batchSize
  const tasksToExecute: TaskItem[] = [];
  const selectedItemIds = new Set<number>(processingItemIds);
  for (const candidate of pendingTasks) {
    if (tasksToExecute.length >= available) break;
    if (selectedItemIds.has(candidate.itemId)) continue;
    selectedItemIds.add(candidate.itemId);
    tasksToExecute.push(candidate);
    if (candidate.pipelineRunId) {
      progressedPipelineIds.add(candidate.pipelineRunId);
    }
  }

  return {
    tasksToExecute,
    pendingCount: pendingTasks.length,
    progressedPipelineIds,
  };
}
