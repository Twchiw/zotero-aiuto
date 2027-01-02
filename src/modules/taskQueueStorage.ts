import { getString } from "../utils/locale";
import { getPref, setPref } from "../utils/prefs";
import { summarizeOutputs } from "./taskOutputs";
import { TaskStatus, type TaskItem } from "./taskQueueTypes";
import { type ClearedDependencies } from "./taskQueueDependencies";

export class TaskQueueStorage {
  // 与任务在同一快照中保存，避免清理完成记录后丢失依赖结果。
  readonly cleared: ClearedDependencies = new Map();
  private pending: Promise<void> = Promise.resolve();
  private failure?: Error;
  private committed = new Map<string, string>();

  constructor(private readonly log: (message: string) => void) {}

  private get path(): string | undefined {
    if (!Zotero.DataDirectory?.dir) return undefined;
    return PathUtils.join(
      Zotero.DataDirectory.dir,
      "zotero-aiuto-task-queue.json",
    );
  }

  // 先完成宿主文件读取，再开放自动扫描和队列执行。
  async initialize(tasks: Map<string, TaskItem>): Promise<void> {
    const path = this.path;
    if (path && (await IOUtils.exists(path))) {
      this.restore(tasks, await IOUtils.readUTF8(path), true);
    } else {
      this.load(tasks, true);
    }
  }

  load(tasks: Map<string, TaskItem>, resetProcessingTasks: boolean): void {
    // 旧版本快照及无宿主文件系统的测试环境。
    const stored = getPref("taskQueue");
    if (stored && stored !== "[]")
      this.restore(tasks, stored, resetProcessingTasks);
  }

  private restore(
    tasks: Map<string, TaskItem>,
    stored: string,
    resetProcessingTasks: boolean,
  ): void {
    const data = JSON.parse(stored);
    if (!Array.isArray(data.tasks))
      throw new Error(getString("task-queue-storage-invalid"));
    const restored = new Map<string, TaskItem>();
    const committed = new Map<string, string>();
    for (const entry of data.tasks) {
      if (entry.taskType !== "template" || !entry.templateId) continue;
      if (!entry.id || restored.has(entry.id))
        throw new Error(getString("task-queue-storage-invalid"));
      committed.set(entry.id, JSON.stringify(entry));
      const task: TaskItem = {
        ...entry,
        createdAt: new Date(entry.createdAt),
        startedAt: entry.startedAt ? new Date(entry.startedAt) : undefined,
        completedAt: entry.completedAt
          ? new Date(entry.completedAt)
          : undefined,
        stageUpdatedAt: entry.stageUpdatedAt
          ? new Date(entry.stageUpdatedAt)
          : undefined,
      };
      if (resetProcessingTasks && task.status === TaskStatus.PROCESSING) {
        // 进程可能在写入产物与提交完成状态之间退出。等待人工核对，避免再次追加。
        task.status = TaskStatus.FAILED;
        task.stage = "failed";
        task.outputSummary = summarizeOutputs(task.outputs ?? [], true);
        task.error = getString("task-queue-storage-interrupted");
        task.errorDetails = [task.error, ...(task.committedActions || [])].join(
          "\n",
        );
        if (task.recovery && !task.recovery.failedReason) {
          task.recovery.failedReason = task.error;
        }
      }
      restored.set(task.id, task);
    }
    this.cleared.clear();
    // 附件到达前，已清理的前缀可能是本次流水线唯一的记录。
    for (const [key, ids] of Object.entries(data.clearedDependencies ?? {})) {
      if (Array.isArray(ids) && ids.every((id) => typeof id === "string")) {
        this.cleared.set(key, new Set(ids));
      }
    }
    tasks.clear();
    for (const [id, task] of restored) tasks.set(id, task);
    this.committed = committed;
    this.log(`从存储加载 ${tasks.size} 个任务`);
  }

  get error(): Error | undefined {
    return this.failure;
  }

  async save(tasks: Map<string, TaskItem>, retry = false): Promise<void> {
    const operation = this.pending.then(async () => {
      if (this.failure && !retry) throw this.failure;
      const snapshot = Array.from(tasks.values());
      const serialized = JSON.stringify({
        savedAt: new Date().toISOString(),
        tasks: snapshot,
        clearedDependencies: Object.fromEntries(
          Array.from(this.cleared, ([key, ids]) => [key, [...ids]]),
        ),
      });
      const rows = new Map(
        snapshot.map((task) => [task.id, JSON.stringify(task)]),
      );
      try {
        const path = this.path;
        if (path) {
          await IOUtils.writeUTF8(path, serialized, {
            tmpPath: path + ".tmp",
            flush: true,
          });
        } else {
          setPref("taskQueue", serialized);
        }
        this.committed = rows;
        this.failure = undefined;
      } catch (error) {
        let count = 0;
        for (const [id, row] of rows)
          if (this.committed.get(id) !== row) count++;
        for (const id of this.committed.keys()) if (!rows.has(id)) count++;
        this.failure = new Error(
          getString("task-queue-storage-failed", {
            args: { count, error: String(error) },
          }),
        );
        this.log(this.failure.message);
        throw this.failure;
      }
    });
    this.pending = operation.catch(() => {});
    return operation;
  }
}
