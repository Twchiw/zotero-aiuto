import { TaskStatus, type TaskItem } from "../taskQueue";

const STATUS_SORT_ORDER: Record<string, number> = {
  priority: 0,
  processing: 1,
  pending: 2,
  aborted: 3,
  failed: 3,
  blocked: 4,
  skipped: 5,
  completed: 6,
};

export function filterAndSortTasks(
  tasks: TaskItem[],
  filterStatus: TaskStatus | "all",
  filterTemplateId: string,
  searchQuery: string,
): TaskItem[] {
  let filtered = tasks;

  if (filterStatus !== "all") {
    filtered = filtered.filter((task) => task.status === filterStatus);
  }

  if (filterTemplateId !== "all") {
    filtered = filtered.filter((task) => task.templateId === filterTemplateId);
  }

  if (searchQuery) {
    const q = searchQuery.toLowerCase();
    filtered = filtered.filter(
      (t) =>
        (t.title || "").toLowerCase().includes(q) ||
        (t.templateName || "").toLowerCase().includes(q) ||
        (t.outputSummary || "").toLowerCase().includes(q) ||
        (t.skipReason || "").toLowerCase().includes(q),
    );
  }

  return [...filtered].sort((a, b) => {
    const orderA = STATUS_SORT_ORDER[a.status];
    const orderB = STATUS_SORT_ORDER[b.status];
    if (orderA !== orderB) {
      return orderA - orderB;
    }
    return b.createdAt.getTime() - a.createdAt.getTime();
  });
}

export function countTaskStatuses(
  tasks: TaskItem[],
): Record<TaskStatus | "all", number> {
  const counts: Record<TaskStatus | "all", number> = {
    all: tasks.length,
    [TaskStatus.PRIORITY]: 0,
    [TaskStatus.PROCESSING]: 0,
    [TaskStatus.PENDING]: 0,
    [TaskStatus.COMPLETED]: 0,
    [TaskStatus.SKIPPED]: 0,
    [TaskStatus.BLOCKED]: 0,
    [TaskStatus.ABORTED]: 0,
    [TaskStatus.FAILED]: 0,
  };

  for (const task of tasks) {
    counts[task.status] = (counts[task.status] || 0) + 1;
  }

  return counts;
}
