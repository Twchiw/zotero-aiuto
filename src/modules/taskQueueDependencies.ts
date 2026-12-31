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

export function propagatePipelineBlocking(
  tasks: Iterable<TaskItem>,
  pipelineRunId?: string,
  itemId?: number,
): TaskItem[] {
  const targetTasks = Array.from(tasks)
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
          task.status = TaskStatus.BLOCKED;
          updateBlockers(task, hit, now);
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

function updateBlockers(task: TaskItem, blockers: string[], now: Date): void {
  const message = getString("task-error-blocked-by-dependencies", {
    args: { deps: blockers.join(", ") },
  });
  task.blockedByTemplateIds = blockers;
  task.error = message;
  task.workflowStage = getString("task-queue-status-blocked");
  task.stage = "blocked";
  task.stageLabel = task.workflowStage;
  task.stageDetail = message;
  task.stageUpdatedAt = now;
}

/**
 * 当流水线中失败的前置任务被重试时，重新计算并解除下游 BLOCKED 任务的阻断状态。
 */
export function unblockPipelineDependents(
  tasks: Iterable<TaskItem>,
  pipelineRunId: string,
  itemId: number,
): TaskItem[] {
  const pipelineTasks = Array.from(tasks)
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
      updateBlockers(t, remainingBlockers, now);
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
