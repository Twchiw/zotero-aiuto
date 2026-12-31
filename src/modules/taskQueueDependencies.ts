import { getString } from "../utils/locale";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";

export type ClearedDependencies = Map<string, Set<string>>;

export function pipelineKey(
  task: Pick<TaskItem, "itemId" | "pipelineRunId">,
): string {
  return `${task.itemId}::${task.pipelineRunId}`;
}

export function isTaskPipelineEligible(
  task: TaskItem,
  tasks: Iterable<TaskItem>,
  cleared?: ClearedDependencies,
): boolean {
  if (!task.pipelineRunId) {
    return true;
  }
  const missing = new Set(task.dependsOnTemplateIds);
  const taskOrder = task.pipelineOrder ?? 0;
  for (const sibling of tasks) {
    if (sibling.id === task.id) continue;
    if (sibling.pipelineRunId !== task.pipelineRunId) continue;
    if (sibling.itemId !== task.itemId) continue;
    if (sibling.templateId && missing.delete(sibling.templateId)) {
      if (
        sibling.status !== TaskStatus.COMPLETED &&
        sibling.status !== TaskStatus.SKIPPED
      )
        return false;
    }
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
  if (!missing.size) return true;
  const satisfied = cleared?.get(pipelineKey(task));
  return [...missing].every((id) => satisfied?.has(id));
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
  cleared: ClearedDependencies,
  runs?: ReadonlySet<string>,
): { newlyBlocked: TaskItem[]; refreshed: TaskItem[]; unblocked: TaskItem[] } {
  const targetTasks = Array.from(tasks)
    .filter(
      (t) => Boolean(t.pipelineRunId) && (!runs || runs.has(pipelineKey(t))),
    )
    .sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));

  const byRun = new Map<string, TaskItem[]>();
  for (const task of targetTasks) {
    const key = pipelineKey(task);
    const list = byRun.get(key) || [];
    list.push(task);
    byRun.set(key, list);
  }

  const newlyBlocked: TaskItem[] = [];
  const refreshed: TaskItem[] = [];
  const unblocked: TaskItem[] = [];
  for (const pipelineTasks of byRun.values()) {
    const { missing, blocked } = collectBlockers(pipelineTasks, cleared);

    const candidates = pipelineTasks.filter(
      (task) =>
        task.status === TaskStatus.PENDING ||
        task.status === TaskStatus.PRIORITY ||
        task.status === TaskStatus.BLOCKED,
    );
    expandBlockedIds(candidates, blocked);
    const now = new Date();
    for (const task of candidates) {
      const blockers = (task.dependsOnTemplateIds || []).filter((id) =>
        blocked.has(id),
      );
      if (blockers.length === 0) {
        if (task.status === TaskStatus.BLOCKED) {
          resetBlockedTask(task, now);
          unblocked.push(task);
        }
        continue;
      }
      if (task.status === TaskStatus.BLOCKED) {
        if (updateBlockers(task, blockers, missing, now)) refreshed.push(task);
      } else {
        task.status = TaskStatus.BLOCKED;
        task.completedAt = now;
        updateBlockers(task, blockers, missing, now);
        newlyBlocked.push(task);
      }
    }
  }

  return { newlyBlocked, refreshed, unblocked };
}

function collectBlockers(tasks: TaskItem[], cleared?: ClearedDependencies) {
  const present = new Set(tasks.map((task) => task.templateId));
  const satisfied = cleared?.get(pipelineKey(tasks[0]));
  const missing = new Set<string>();
  const blocked = new Set<string>();
  for (const task of tasks) {
    if (
      [TaskStatus.FAILED, TaskStatus.ABORTED].includes(task.status) &&
      task.templateId
    ) {
      blocked.add(task.templateId);
    }
    for (const dep of task.dependsOnTemplateIds || []) {
      if (!present.has(dep) && !satisfied?.has(dep)) {
        missing.add(dep);
        blocked.add(dep);
      }
    }
  }
  return { missing, blocked };
}

function updateBlockers(
  task: TaskItem,
  blockers: string[],
  missing: Set<string>,
  now: Date,
): boolean {
  const absent = blockers.filter((id) => missing.has(id));
  const failed = blockers.filter((id) => !missing.has(id));
  const messages: string[] = [];
  if (absent.length) {
    messages.push(
      getString("task-error-missing-dependencies", {
        args: { deps: absent.join(", ") },
      }),
    );
  }
  if (failed.length) {
    messages.push(
      getString("task-error-blocked-by-dependencies", {
        args: { deps: failed.join(", ") },
      }),
    );
  }
  const message = messages.join("\n");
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

function resetBlockedTask(t: TaskItem, now: Date): void {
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
}
