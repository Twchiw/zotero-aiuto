import { getPref, setPref } from "../utils/prefs";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";

export class TaskQueueStorage {
  private lastLoadedSnapshotAt: string | null = null;
  constructor(private readonly log: (message: string) => void) {}
  load(tasks: Map<string, TaskItem>, resetProcessingTasks: boolean): void {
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
      tasks.clear();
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

        tasks.set(task.id, task);
      }

      this.lastLoadedSnapshotAt = snapshotAt || null;

      this.log(`从存储加载 ${tasks.size} 个任务`);
    } catch (error) {
      this.log(`加载任务队列失败: ${error}`);
    }
  }

  async save(tasks: Map<string, TaskItem>): Promise<void> {
    try {
      const savedAt = new Date().toISOString();
      const data = {
        tasks: Array.from(tasks.values()),
        savedAt,
      };

      setPref("taskQueue", JSON.stringify(data));
      this.lastLoadedSnapshotAt = savedAt;
    } catch (error) {
      this.log(`保存任务队列失败: ${error}`);
    }
  }
}
