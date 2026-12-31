import { TaskQueueStorage } from "../src/modules/taskQueueStorage";
import { expect } from "chai";
import { config } from "../package.json";
import {
  TaskQueueManager,
  TaskStatus,
  type TaskItem,
} from "../src/modules/taskQueue";

type QueueFixture = {
  tasks: Map<string, TaskItem>;
  batchSize: number;
  maxConcurrency: number;
  executionInterval: number;
  executorTimerId: number | null;
  isRunning: boolean;
  loadSettings(): void;
  reloadSettings(): void;
  resumePendingTasks(): boolean;
  start(): void;
  executeNextBatch(): Promise<void>;
};

const batchSizePref = `${config.prefsPrefix}.batchSize`;
const batchIntervalPref = `${config.prefsPrefix}.batchInterval`;

function task(
  itemId: number,
  status: TaskStatus,
  taskType: "template" = "template",
): TaskItem {
  return {
    id: `${taskType}-${itemId}`,
    itemId,
    title: `Paper ${itemId}`,
    status,
    progress: status === TaskStatus.COMPLETED ? 100 : 0,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    retryCount: 0,
    maxRetries: 3,
    taskType,
    templateId: "builtin-summary",
    templateName: "Summary",
  };
}

function createQueueFixture(): QueueFixture {
  return Object.assign(Object.create(TaskQueueManager.prototype), {
    tasks: new Map<string, TaskItem>(),
    batchSize: 1,
    maxConcurrency: 1,
    executionInterval: 60000,
    executorTimerId: null,
    isRunning: false,
    start() {
      this.isRunning = true;
    },
    async executeNextBatch() {},
  }) as QueueFixture;
}

describe("TaskQueue settings reload and startup resume (#467)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let previousZotero: unknown;
  let originalSetInterval: typeof globalThis.setInterval;
  let originalClearInterval: typeof globalThis.clearInterval;
  let prefs: Map<string, unknown>;
  let timerIds: number;
  let intervalCalls: Array<{ handler: () => void; delay: number }>;
  let clearedTimerIds: number[];

  beforeEach(function () {
    previousZotero = globals.Zotero;
    prefs = new Map();
    globals.Zotero = {
      Prefs: {
        get(key: string) {
          return prefs.get(key);
        },
        set(key: string, value: unknown) {
          prefs.set(key, value);
        },
        clear(key: string) {
          prefs.delete(key);
        },
      },
    };

    originalSetInterval = globalThis.setInterval;
    originalClearInterval = globalThis.clearInterval;
    timerIds = 0;
    intervalCalls = [];
    clearedTimerIds = [];
    globalThis.setInterval = ((handler: () => void, delay: number) => {
      intervalCalls.push({ handler, delay });
      return ++timerIds;
    }) as unknown as typeof globalThis.setInterval;
    globalThis.clearInterval = ((id: number) => {
      clearedTimerIds.push(id);
    }) as unknown as typeof globalThis.clearInterval;
  });

  afterEach(function () {
    globalThis.setInterval = originalSetInterval;
    globalThis.clearInterval = originalClearInterval;
    globals.Zotero = previousZotero;
  });

  it("reloads batch size and interval from preferences", function () {
    const manager = createQueueFixture();
    prefs.set(batchSizePref, "4");
    prefs.set(batchIntervalPref, "5");

    manager.reloadSettings();

    expect(manager.batchSize).to.equal(4);
    expect(manager.maxConcurrency).to.equal(4);
    expect(manager.executionInterval).to.equal(5000);
    expect(intervalCalls).to.have.length(0);
  });

  it("falls back to one task and 60 seconds for invalid or zero values", function () {
    const manager = createQueueFixture();
    manager.batchSize = 8;
    manager.executionInterval = 1000;

    prefs.set(batchSizePref, "not-a-number");
    prefs.set(batchIntervalPref, "0");
    manager.reloadSettings();

    expect(manager.batchSize).to.equal(1);
    expect(manager.maxConcurrency).to.equal(1);
    expect(manager.executionInterval).to.equal(60000);

    prefs.set(batchSizePref, "0");
    prefs.set(batchIntervalPref, "invalid");
    manager.reloadSettings();

    expect(manager.batchSize).to.equal(1);
    expect(manager.executionInterval).to.equal(60000);
  });

  it("rebuilds the timer only while running and only when the interval changes", function () {
    const manager = createQueueFixture();
    manager.isRunning = true;
    manager.executorTimerId = 7;
    prefs.set(batchSizePref, "3");
    prefs.set(batchIntervalPref, "60");

    manager.reloadSettings();

    expect(manager.batchSize).to.equal(3);
    expect(manager.executionInterval).to.equal(60000);
    expect(intervalCalls).to.have.length(0);
    expect(clearedTimerIds).to.have.length(0);
    expect(manager.executorTimerId).to.equal(7);

    prefs.set(batchIntervalPref, "5");
    manager.reloadSettings();

    expect(manager.executionInterval).to.equal(5000);
    expect(clearedTimerIds).to.deep.equal([7]);
    expect(intervalCalls).to.have.length(1);
    expect(intervalCalls[0].delay).to.equal(5000);
    expect(manager.executorTimerId).to.equal(1);

    manager.isRunning = false;
    prefs.set(batchIntervalPref, "10");
    manager.reloadSettings();

    expect(manager.executionInterval).to.equal(10000);
    expect(intervalCalls).to.have.length(1);
    expect(clearedTimerIds).to.deep.equal([7]);
  });

  it("starts the executor when a pending task exists at startup", function () {
    const manager = createQueueFixture();
    let starts = 0;
    let batches = 0;
    manager.start = () => {
      starts++;
      manager.isRunning = true;
    };
    manager.executeNextBatch = async () => {
      batches++;
    };
    manager.tasks.set("summary-1", task(1, TaskStatus.PENDING));

    const restored = manager.resumePendingTasks();

    expect(restored).to.equal(true);
    expect(starts).to.equal(1);
    expect(batches).to.equal(0);
    expect(manager.isRunning).to.equal(true);
  });

  it("does not start the executor when only completed tasks exist", function () {
    const manager = createQueueFixture();
    let starts = 0;
    manager.start = () => {
      starts++;
      manager.isRunning = true;
    };
    manager.tasks.set("summary-1", task(1, TaskStatus.COMPLETED));

    expect(manager.resumePendingTasks()).to.equal(false);
    expect(starts).to.equal(0);
    expect(manager.isRunning).to.equal(false);
  });

  it("atomically restores large Chinese queues and pauses interrupted writes", async function () {
    const oldIO = globals.IOUtils;
    const oldPaths = globals.PathUtils;
    const files = new Map<string, string>();
    let fail = false;
    globals.PathUtils = { join: (...parts: string[]) => parts.join("/") };
    Object.assign(Zotero, { DataDirectory: { dir: "/isolated" } });
    globals.IOUtils = {
      exists: async (path: string) => files.has(path),
      readUTF8: async (path: string) => files.get(path),
      writeUTF8: async (
        path: string,
        data: string,
        options: { tmpPath: string; flush: boolean },
      ) => {
        expect(options.flush).to.equal(true);
        expect(options.tmpPath).to.equal(path + ".tmp");
        files.set(options.tmpPath, data);
        if (fail) throw new Error("disk full");
        files.set(path, data);
      },
    };
    try {
      const store = new TaskQueueStorage(() => {});
      const tasks = new Map<string, TaskItem>();
      const restart = async () => {
        const restored = new Map<string, TaskItem>();
        await new TaskQueueStorage(() => {}).initialize(restored);
        return restored;
      };
      for (const count of [2000, 10000]) {
        for (let i = tasks.size; i < count; i++) {
          const row = task(
            i,
            i === 1 ? TaskStatus.COMPLETED : TaskStatus.PENDING,
          );
          row.title = "文献标题 " + i;
          row.pipelineRunId = "pipeline-" + i;
          row.dependsOnTemplateIds = ["first"];
          row.retryCount = i % 3;
          row.committedActions = i === 1 ? ["writeNote"] : [];
          if (i === 0) row.errorDetails = "长错误".repeat(400000);
          tasks.set(row.id, row);
        }
        await store.save(tasks);
        const restored = await restart();
        expect(JSON.stringify([...restored])).to.equal(
          JSON.stringify([...tasks]),
        );
        expect(restored.get("template-0")?.createdAt).to.be.instanceOf(Date);
      }
      const processing = tasks.get("template-2")!;
      processing.status = TaskStatus.PROCESSING;
      processing.committedActions = ["writeMarkdown"];
      processing.outputs = [{ outcome: "added", target: "test.md" }];
      await store.save(tasks);
      fail = true;
      tasks.set("template-10000", task(10000, TaskStatus.PENDING));
      await store.save(tasks).then(
        () => expect.fail(),
        (error) => expect(error).to.equal(store.error),
      );
      expect(store.error).to.exist;
      const restored = await restart();
      expect(restored.size).to.equal(10000);
      expect(restored.get(processing.id)?.status).to.equal(TaskStatus.FAILED);
      expect(restored.get(processing.id)?.outputSummary).to.equal(
        "新增 1 · 失败 1",
      );
      expect(restored.get(processing.id)?.committedActions).to.deep.equal([
        "writeMarkdown",
      ]);
      fail = false;
      tasks.delete("template-1");
      await store.save(tasks, true);
      expect(store.error).to.equal(undefined);
      const cleaned = await restart();
      expect(cleaned.has("template-1")).to.equal(false);
      expect(cleaned.has("template-10000")).to.equal(true);
    } finally {
      globals.IOUtils = oldIO;
      globals.PathUtils = oldPaths;
    }
  });

  it("aborts in-flight work on unload and preserves the successor's snapshot", async function () {
    const queueKey = "extensions.zotero.zotero-aiuto.taskQueue";
    const pending = task(1, TaskStatus.PENDING);
    prefs.set(queueKey, JSON.stringify({ tasks: [pending] }));
    let entered!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let finishLookup!: () => void;
    const lookup = new Promise<false>((resolve) => {
      finishLookup = () => resolve(false);
    });
    Object.assign(Zotero, {
      Items: {
        getAsync: () => {
          entered();
          return lookup;
        },
      },
    });

    const Queue = TaskQueueManager as unknown as new () => TaskQueueManager;
    const manager = new Queue();
    const internals = manager as unknown as {
      executeTask(id: string): Promise<boolean>;
      taskAbortControllers: Map<string, AbortController>;
    };
    const running = internals.executeTask(pending.id);
    await lookupStarted;
    const signal = internals.taskAbortControllers.get(pending.id)!.signal;
    manager.shutdown();
    expect(signal.aborted).to.equal(true);
    const nextSnapshot = JSON.stringify({
      tasks: [task(2, TaskStatus.PENDING)],
    });
    prefs.set(queueKey, nextSnapshot);
    finishLookup();
    await running;

    expect(prefs.get(queueKey)).to.equal(nextSnapshot);
    manager.start();
    expect(intervalCalls).to.be.empty;
  });

  it("does not start twice when the executor is already running", function () {
    const manager = createQueueFixture();
    let starts = 0;
    manager.isRunning = true;
    manager.start = () => {
      starts++;
    };
    manager.tasks.set("summary-1", task(1, TaskStatus.PENDING));

    expect(manager.resumePendingTasks()).to.equal(false);
    expect(starts).to.equal(0);
  });
});
