import { getString } from "../utils/locale";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";

export function isTaskPipelineEligible(
  task: TaskItem,
  tasks: Iterable<TaskItem>,
): boolean {
  if (!task.pipelineRunId) {
    return true;
  }
  const taskOrder = task.pipelineOrder ?? 0;
  for (const sibling of tasks) {
    if (sibling.id === task.id) continue;
    if (sibling.pipelineRunId !== task.pipelineRunId) continue;
    if (sibling.itemId !== task.itemId) continue;
    if (
      task.dependsOnTemplateIds?.includes(sibling.templateId || "") &&
      (sibling.status === TaskStatus.FAILED ||
        sibling.status === TaskStatus.BLOCKED)
    )
      return false;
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

// 先收集全部直接和间接阻断，再更新详情，避免依赖顺序影响结果。
function expandBlockedIds(tasks: TaskItem[], blockedIds: Set<string>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const task of tasks) {
      if (!task.templateId || blockedIds.has(task.templateId)) continue;
      if (task.dependsOnTemplateIds?.some((id) => blockedIds.has(id))) {
        blockedIds.add(task.templateId);
        changed = true;
      }
    }
  }
}

export function propagatePipelineBlocking(
  tasks: Iterable<TaskItem>,
  pipelineRunId?: string,
  itemId?: number,
): { newlyBlocked: TaskItem[]; refreshed: TaskItem[] } {
  const targetTasks = Array.from(tasks)
    .filter(
      (t) =>
        Boolean(t.pipelineRunId) &&
        (!pipelineRunId || t.pipelineRunId === pipelineRunId) &&
        (itemId === undefined || t.itemId === itemId),
    )
    .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

  const byRun = new Map<string, TaskItem[]>();
  for (const task of targetTasks) {
    const key = `${task.itemId}::${task.pipelineRunId}`;
    const list = byRun.get(key) || [];
    list.push(task);
    byRun.set(key, list);
  }

  const newlyBlocked: TaskItem[] = [];
  const refreshed: TaskItem[] = [];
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

    const candidates = pipelineTasks.filter(
      (task) =>
        task.status === TaskStatus.PENDING ||
        task.status === TaskStatus.PRIORITY ||
        task.status === TaskStatus.BLOCKED,
    );
    expandBlockedIds(candidates, failedOrBlockedIds);
    const now = new Date();
    for (const task of candidates) {
      const blockers = (task.dependsOnTemplateIds || []).filter((id) =>
        failedOrBlockedIds.has(id),
      );
      if (blockers.length === 0) continue;
      if (task.status === TaskStatus.BLOCKED) {
        if (updateBlockers(task, blockers, now)) refreshed.push(task);
      } else {
        task.status = TaskStatus.BLOCKED;
        task.completedAt = now;
        updateBlockers(task, blockers, now);
        newlyBlocked.push(task);
      }
    }
  }

  return { newlyBlocked, refreshed };
}

function updateBlockers(
  task: TaskItem,
  blockers: string[],
  now: Date,
): boolean {
  const message = getString("task-error-blocked-by-dependencies", {
    args: { deps: blockers.join(", ") },
  });
  if (
    task.blockedByTemplateIds?.length === blockers.length &&
    blockers.every((id, index) => task.blockedByTemplateIds?.[index] === id) &&
    task.error === message &&
    task.stageDetail === message
  ) {
    return false;
  }
  task.blockedByTemplateIds = blockers;
  task.error = message;
  task.workflowStage = getString("task-queue-status-blocked");
  task.stage = "blocked";
  task.stageLabel = task.workflowStage;
  task.stageDetail = message;
  task.stageUpdatedAt = now;
  return true;
}

/**
 * 当流水线中失败的前置任务被重试时，重新计算并解除下游 BLOCKED 任务的阻断状态。
 */
export function unblockPipelineDependents(
  tasks: Iterable<TaskItem>,
  pipelineRunId: string,
  itemId: number,
): { unblocked: TaskItem[]; refreshed: TaskItem[] } {
  const pipelineTasks = Array.from(tasks)
    .filter((t) => t.pipelineRunId === pipelineRunId && t.itemId === itemId)
    .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

  const blockedTasks = pipelineTasks.filter(
    (t) => t.status === TaskStatus.BLOCKED,
  );
  if (blockedTasks.length === 0) return { unblocked: [], refreshed: [] };

  // 从当前仍处于 FAILED 状态的任务出发，计算仍被真正阻断的集合
  const stillBlockedIds = new Set<string>();
  for (const t of pipelineTasks) {
    if (t.status === TaskStatus.FAILED && t.templateId) {
      stillBlockedIds.add(t.templateId);
    }
  }

  expandBlockedIds(blockedTasks, stillBlockedIds);

  const unblocked: TaskItem[] = [];
  const refreshed: TaskItem[] = [];
  const now = new Date();
  for (const t of blockedTasks) {
    const deps = t.dependsOnTemplateIds || [];
    const remainingBlockers = deps.filter((depId) =>
      stillBlockedIds.has(depId),
    );
    if (remainingBlockers.length > 0) {
      if (updateBlockers(t, remainingBlockers, now)) refreshed.push(t);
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

  return { unblocked, refreshed };
}
