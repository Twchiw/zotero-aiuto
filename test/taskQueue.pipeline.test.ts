import { expect } from "chai";
import { config } from "../package.json";
import { ContentExtractor } from "../src/modules/contentExtractor";
import LLMService from "../src/modules/llmService";
import {
  TaskQueueManager,
  TaskStatus,
  type TaskItem,
} from "../src/modules/taskQueue";
import {
  buildPipelineDependencyIndex,
  getPipelineGroupTasks,
  isTaskEligibleInIndex,
  isTaskPipelineEligible,
  pipelineKey,
  type ClearedDependencies,
} from "../src/modules/taskQueueDependencies";
import { selectTaskBatch } from "../src/modules/taskQueueScheduler";
import {
  applyRetryPolicy,
  shouldSuppressTaskRetry,
} from "../src/modules/taskQueueRetry";
import {
  BUILTIN_DEEP_READ_TEMPLATE_ID,
  BUILTIN_SUMMARY_TEMPLATE_ID,
} from "../src/modules/templates/builtinTemplates";
import { TemplateStore } from "../src/modules/templates/templateStore";
import type {
  ProcessingTemplate,
  TemplateExecutionOptions,
  TemplateExecutionResult,
} from "../src/modules/templates/types";

type PipelineQueue = Omit<TaskQueueManager, never> & {
  tasks: Map<string, TaskItem>;
  batchSize: number;
  maxConcurrency: number;
  isRunning: boolean;
  executeNextBatch(): Promise<void>;
  loadFromStorage(resetProcessing: boolean): void;
  runTemplate: (
    template: ProcessingTemplate,
    item: Zotero.Item,
    options: TemplateExecutionOptions,
  ) => Promise<TemplateExecutionResult>;
};

function makeTemplate(
  id: string,
  name: string,
  attachmentFulltext = false,
): ProcessingTemplate {
  return {
    id,
    name,
    enabled: true,
    inputs: {
      metadataAndAbstract: true,
      itemFields: [],
      extraKeys: [],
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext,
    },
    skipRules: { enabled: false, logic: "OR", conditions: [] },
    steps: [
      {
        id: "s1",
        name: "Step 1",
        mode: "single",
        includeInMergedOutput: true,
        promptTemplate: "Run {{title}}",
      },
    ],
    finalActions: [],
  };
}

function makeCompletedResult(
  template: ProcessingTemplate,
): TemplateExecutionResult {
  return {
    status: "completed",
    templateId: template.id,
    templateName: template.name,
    resumed: false,
    mergedOutput: `Output from ${template.id}`,
    stepResults: [],
    actionResults: [],
    contextSnapshot: {} as TemplateExecutionResult["contextSnapshot"],
  };
}

function makeSkippedResult(
  template: ProcessingTemplate,
  reason: string,
): TemplateExecutionResult {
  return {
    status: "skipped",
    templateId: template.id,
    templateName: template.name,
    resumed: false,
    skipResult: { shouldSkip: true, matchedConditions: [], reason },
    mergedOutput: "",
    stepResults: [],
    actionResults: [],
    contextSnapshot: {} as TemplateExecutionResult["contextSnapshot"],
  };
}

const queuePref = `${config.prefsPrefix}.taskQueue`;

describe("TaskQueue multi-template pipeline (Phase 4A)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevAddon: unknown;
  let prefs: Map<string, unknown>;
  let items: Map<number, Zotero.Item>;
  let templates: Map<string, ProcessingTemplate>;
  let originalGetTemplate: typeof TemplateStore.getTemplate;
  let originalGetOrder: typeof TemplateStore.getAutoRunTemplateOrder;

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevAddon = globals.addon;
    prefs = new Map([
      [`${config.prefsPrefix}.maxRetries`, "1"],
      [`${config.prefsPrefix}.batchSize`, "2"],
      [`${config.prefsPrefix}.batchInterval`, "60"],
    ]);
    items = new Map();
    templates = new Map([
      ["tpl-a", makeTemplate("tpl-a", "Template A")],
      ["tpl-b", makeTemplate("tpl-b", "Template B")],
      ["tpl-c", makeTemplate("tpl-c", "Template C")],
      ["tpl-d", makeTemplate("tpl-d", "Template D")],
    ]);

    originalGetTemplate = TemplateStore.getTemplate;
    originalGetOrder = TemplateStore.getAutoRunTemplateOrder;
    TemplateStore.getTemplate = (id: string) => templates.get(id) || null;
    TemplateStore.getAutoRunTemplateOrder = () => [];

    globals.addon = {
      data: {
        locale: {
          current: {
            formatMessagesSync: (
              requests: Array<{ id: string; args?: Record<string, unknown> }>,
            ) =>
              requests.map(({ id, args }) => ({
                value: `${id}:${JSON.stringify(args || {})}`,
              })),
          },
        },
      },
    };
    globals.Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      Items: {
        getAsync: async (id: number) => items.get(id),
      },
    };
  });

  afterEach(function () {
    TemplateStore.getTemplate = originalGetTemplate;
    TemplateStore.getAutoRunTemplateOrder = originalGetOrder;
    globals.Zotero = prevZotero;
    globals.addon = prevAddon;
  });

  function addPaper(id: number): Zotero.Item {
    const item = {
      id,
      isRegularItem: () => true,
      getField: () => `Paper ${id}`,
    } as unknown as Zotero.Item;
    items.set(id, item);
    return item;
  }

  function createQueue(autoStart = false): PipelineQueue {
    const QueueCtor = TaskQueueManager as unknown as new () => PipelineQueue;
    const manager = new QueueCtor();
    manager.batchSize = 2;
    manager.maxConcurrency = 2;
    if (!autoStart) {
      manager.start = () => {
        manager.isRunning = true;
      };
    }
    return manager;
  }

  it("keeps newly queued tasks and rechecks completed status when clearing a snapshot", async function () {
    const manager = createQueue();
    const a = await manager.addTemplateTask(addPaper(1), "tpl-a");
    const b = await manager.addTemplateTask(addPaper(2), "tpl-b");
    manager.getTask(a)!.status = TaskStatus.COMPLETED;
    manager.getTask(b)!.status = TaskStatus.COMPLETED;
    const snapshot = [a, b];
    const c = await manager.addTemplateTask(addPaper(3), "tpl-c");
    manager.getTask(c)!.status = TaskStatus.COMPLETED;
    manager.getTask(b)!.status = TaskStatus.PENDING;
    await manager.clearCompleted(snapshot);
    expect(manager.getTask(a)).to.equal(undefined);
    expect(manager.getTask(b)?.status).to.equal(TaskStatus.PENDING);
    expect(manager.getTask(c)?.status).to.equal(TaskStatus.COMPLETED);
    await manager.clearAll(snapshot);
    expect(manager.getAllTasks().map((t) => t.id)).to.deep.equal([c]);
    manager.stop();
  });

  it("rejects failed batch saves and stops further enqueueing without dispatch", async function () {
    const manager = createQueue();
    const item = addPaper(91);
    const entries = [{ templateId: "tpl-a" }, { templateId: "tpl-b" }];
    Zotero.Prefs.set = () => {
      throw new Error("disk full");
    };
    await manager.addTemplatePipeline(item, entries).then(
      () => expect.fail(),
      (error) => expect(error.message).to.contain('"count":2'),
    );
    expect(manager.isRunning).to.equal(false);
    expect(manager.storageError?.message).to.contain("disk full");
    await manager.addTemplateTask(addPaper(92), "tpl-a").then(
      () => expect.fail(),
      (error) => expect(error).to.equal(manager.storageError),
    );
    expect(manager.getAllTasks()).to.have.lengthOf(2);
    expect(prefs.has(queuePref)).to.equal(false);
  });

  for (const action of ["abortTask", "removeTask", "fail"] as const) {
    it(`holds the only slot until the executor settles after ${action}`, async function () {
      const manager = createQueue(true);
      manager.batchSize = 1;
      manager.maxConcurrency = 1;
      const started: number[] = [];
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      manager.runTemplate = async (tpl, item) => {
        started.push(item.id);
        if (item.id === 1) {
          await gate;
          throw new Error("API failed");
        }
        return makeCompletedResult(tpl);
      };
      try {
        const first = await manager.addTemplateTask(addPaper(1), "tpl-a", {
          priority: true,
        });
        for (const id of [2, 3, 4]) {
          await manager.addTemplateTask(addPaper(id), "tpl-a", {
            priority: true,
          });
        }
        expect(started).to.deep.equal([1]);
        if (action !== "fail") await manager[action](first);
        if (action === "abortTask") {
          expect(manager.getTask(first)?.status).to.equal(TaskStatus.ABORTED);
          expect(manager.canRetryTask(first)).to.equal(false);
        }
        await manager.addTemplateTask(addPaper(1), "tpl-b", { priority: true });
        expect(started).to.deep.equal([1]);
        release();
        for (let i = 0; i < 50 && started.length < 5; i++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        expect(started).to.deep.equal([1, 2, 3, 4, 1]);
        if (action === "abortTask") {
          expect(manager.canRetryTask(first)).to.equal(false);
        }
      } finally {
        release();
        manager.stop();
      }
    });
  }

  it("shares three slots across priority, manual, automatic and retried tasks", async function () {
    const manager = createQueue();
    manager.batchSize = 3;
    manager.maxConcurrency = 3;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started: number[] = [];
    manager.runTemplate = async (tpl, item) => {
      started.push(item.id);
      await gate;
      return makeCompletedResult(tpl);
    };
    try {
      const retry = await manager.addTemplateTask(addPaper(1), "tpl-a");
      manager.getTask(retry)!.status = TaskStatus.FAILED;
      await manager.setTaskPriority(retry, true);
      await manager.retryTask(retry);
      await manager.addTemplateTask(addPaper(2), "tpl-a", { source: "auto" });
      await manager.addTemplateTask(addPaper(3), "tpl-a");
      await manager.addTemplateTask(addPaper(4), "tpl-a", { priority: true });
      const batch = manager.executeNextBatch();
      await manager.addTemplateTask(addPaper(5), "tpl-a", { priority: true });
      expect(started).to.deep.equal([4, 1, 2]);
      release();
      await batch;
      await manager.executeNextBatch();
      expect(started).to.deep.equal([4, 1, 2, 5, 3]);
    } finally {
      release();
      manager.stop();
    }
  });

  it("keeps priority tasks from running when their dependency has failed", function () {
    const predecessor = {
      id: "a",
      itemId: 1,
      pipelineRunId: "run",
      templateId: "tpl-a",
      status: TaskStatus.FAILED,
    } as TaskItem;
    const dependent = {
      id: "b",
      itemId: 1,
      pipelineRunId: "run",
      templateId: "tpl-b",
      dependsOnTemplateIds: ["tpl-a"],
      status: TaskStatus.PRIORITY,
    } as TaskItem;
    expect(
      isTaskPipelineEligible(dependent, [predecessor, dependent]),
    ).to.equal(false);
    predecessor.status = TaskStatus.COMPLETED;
    expect(
      isTaskPipelineEligible(dependent, [predecessor, dependent]),
    ).to.equal(true);
  });

  it("blocks a chain immediately on removal and keeps other runs independent across restart", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const chain = [
      { templateId: "tpl-a" },
      { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
      { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-b"] },
    ];
    const [a, b, c] = await manager.addTemplatePipeline(paper, chain, {
      pipelineRunId: "removed",
    });
    const [otherA, otherB] = await manager.addTemplatePipeline(
      paper,
      chain.slice(0, 2),
      { pipelineRunId: "other" },
    );
    const [thirdA, thirdB] = await manager.addTemplatePipeline(
      addPaper(2),
      chain.slice(0, 2),
      { pipelineRunId: "removed" },
    );
    manager.getTask(otherA)!.status = TaskStatus.COMPLETED;
    manager.getTask(thirdA)!.status = TaskStatus.COMPLETED;
    await manager.clearCompleted([otherA, thirdA]);
    await manager.removeTask(a);
    expect(manager.getTask(b)?.status).to.equal(TaskStatus.BLOCKED);
    expect(manager.getTask(b)?.error)
      .to.contain("task-error-missing-dependencies")
      .and.contain("tpl-a");
    expect(manager.getTask(c)?.blockedByTemplateIds).to.deep.equal(["tpl-b"]);
    manager.stop();

    const restored = createQueue();
    restored.runTemplate = async (tpl) => makeCompletedResult(tpl);
    await restored.executeNextBatch();
    expect(restored.getTask(otherB)?.status).to.equal(TaskStatus.COMPLETED);
    expect(restored.getTask(thirdB)?.status).to.equal(TaskStatus.COMPLETED);
    expect(restored.getTask(b)?.status).to.equal(TaskStatus.BLOCKED);
    expect(restored.getTask(c)?.status).to.equal(TaskStatus.BLOCKED);
    await restored.removeTask(b);
    expect(restored.getTask(c)?.error)
      .to.contain("task-error-missing-dependencies")
      .and.contain("tpl-b");
    await restored.removeTask(c);
    expect(restored.getTask(c)).to.equal(undefined);
    restored.stop();
  });

  it("keeps a cleared failure as a blocker after retrying the other failed prerequisite", async function () {
    const manager = createQueue();
    const [a, b, c] = await manager.addTemplatePipeline(addPaper(1), [
      { templateId: "tpl-a" },
      { templateId: "tpl-b" },
      { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-a", "tpl-b"] },
    ]);
    manager.getTask(a)!.status = TaskStatus.FAILED;
    manager.getTask(b)!.status = TaskStatus.FAILED;
    await manager.executeNextBatch();
    expect(manager.getTask(c)?.blockedByTemplateIds).to.deep.equal([
      "tpl-a",
      "tpl-b",
    ]);
    await manager.removeTask(a);
    expect(manager.getTask(c)?.error)
      .to.contain("task-error-missing-dependencies")
      .and.contain("tpl-a");
    await manager.retryTask(b);
    expect(manager.getTask(c)?.blockedByTemplateIds).to.deep.equal(["tpl-a"]);
    manager.stop();
    const restored = createQueue();
    restored.runTemplate = async (tpl) => makeCompletedResult(tpl);
    await restored.executeNextBatch();
    expect(restored.getTask(b)?.status).to.equal(TaskStatus.COMPLETED);
    expect(restored.getTask(c)?.status).to.equal(TaskStatus.BLOCKED);
    restored.stop();
  });

  it("honors a cleared prefix when the attachment suffix is enqueued later", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const options = { pipelineRunId: "delayed", source: "auto" as const };
    const [a] = await manager.addTemplatePipeline(
      paper,
      [{ templateId: "tpl-a" }],
      options,
    );
    manager.getTask(a)!.status = TaskStatus.COMPLETED;
    await manager.clearCompleted();
    manager.stop();
    const resumed = createQueue();
    const [b] = await resumed.addTemplatePipeline(
      paper,
      [{ templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] }],
      { ...options, mayAppend: false },
    );
    resumed.stop();
    const restored = createQueue();
    restored.runTemplate = async (tpl) => makeCompletedResult(tpl);
    await restored.executeNextBatch();
    expect(restored.getTask(b)?.status).to.equal(TaskStatus.COMPLETED);
    await restored.clearCompleted();
    expect(
      JSON.parse(String(prefs.get(queuePref))).clearedDependencies,
    ).to.deep.equal({});
    restored.stop();
  });

  it("resumes a blocked chain in order when the missing prerequisite is added back", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const options = { pipelineRunId: "repair" };
    const [a, b, c] = await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
        { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-b"] },
      ],
      options,
    );
    await manager.removeTask(a);
    await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-d", dependsOnTemplateIds: ["tpl-c"] },
      ],
      options,
    );
    expect(manager.getTask(b)?.status).to.equal(TaskStatus.PENDING);
    expect(manager.getTask(c)?.status).to.equal(TaskStatus.PENDING);
    const ran: string[] = [];
    manager.runTemplate = async (tpl) => {
      ran.push(tpl.id);
      return makeCompletedResult(tpl);
    };
    for (let i = 0; i < 4; i++) await manager.executeNextBatch();
    expect(ran).to.deep.equal(["tpl-a", "tpl-b", "tpl-c", "tpl-d"]);
    manager.stop();
  });

  it("discards a cleared prefix when attachment waiting ends without a suffix", async function () {
    const manager = createQueue();
    const [id] = await manager.addTemplatePipeline(
      addPaper(1),
      [{ templateId: "tpl-a" }],
      { pipelineRunId: "expired", source: "auto", mayAppend: true },
    );
    manager.getTask(id)!.status = TaskStatus.COMPLETED;
    await manager.clearCompleted();
    await manager.finishPipeline(1, "expired");
    expect(
      JSON.parse(String(prefs.get(queuePref))).clearedDependencies,
    ).to.deep.equal({});
    manager.stop();
  });

  it("distinguishes Gecko timer frames and source lines from request errors", function () {
    const error = new Error("local processing failure");
    error.stack =
      "runTemplate@taskQueue.js:503:12\nsetTimeout handler*Runner.immediately@mocha.js:21514:26";
    expect(shouldSuppressTaskRetry(error)).to.equal(false);
    for (const message of ["request timeout", "HTTP 503"]) {
      expect(shouldSuppressTaskRetry(new Error(message))).to.equal(true);
    }
  });

  for (const pipeline of [false, true]) {
    for (const limit of [0, 1, 3]) {
      it(`counts only started retries with limit ${limit} (pipeline: ${pipeline})`, async function () {
        prefs.set(`${config.prefsPrefix}.maxRetries`, String(limit));
        const paper = addPaper(1);
        let manager = createQueue();
        const id = pipeline
          ? (
              await manager.addTemplatePipeline(paper, [
                { templateId: "tpl-a" },
                { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
              ])
            )[0]
          : await manager.addTemplateTask(paper, "tpl-a");
        manager.stop();
        let calls = 0;
        for (let attempt = 0; attempt <= limit; attempt++) {
          manager = createQueue();
          expect(manager.getTask(id)).to.include({
            maxRetries: limit,
            retryCount: attempt === 0 ? 0 : attempt - 1,
          });
          manager.runTemplate = async () => {
            calls++;
            throw new Error("local processing failure");
          };
          await manager.executeNextBatch();
          expect(manager.getTask(id)).to.include({
            retryCount: attempt,
            status: attempt === limit ? TaskStatus.FAILED : TaskStatus.PENDING,
          });
        }
        expect(calls).to.equal(limit + 1);
        expect(createQueue().getTask(id)?.retryCount).to.equal(limit);
      });
    }
  }

  it("falls back to three retries for invalid limits", async function () {
    const manager = createQueue();
    for (const [index, value] of ["", "-1", "1.5", "2x"].entries()) {
      prefs.set(`${config.prefsPrefix}.maxRetries`, value);
      const id = await manager.addTemplateTask(addPaper(index + 1), "tpl-a");
      expect(manager.getTask(id)?.maxRetries).to.equal(3);
    }
    manager.stop();
  });

  it("stops after the first successful retry", async function () {
    prefs.set(`${config.prefsPrefix}.maxRetries`, "3");
    const manager = createQueue();
    let calls = 0;
    manager.runTemplate = async (tpl) => {
      if (++calls === 1) throw new Error("local processing failure");
      return makeCompletedResult(tpl);
    };
    const id = await manager.addTemplateTask(addPaper(1), "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    await manager.executeNextBatch();
    await manager.executeNextBatch();
    expect(calls).to.equal(2);
    expect(manager.getTask(id)).to.include({
      status: TaskStatus.COMPLETED,
      retryCount: 1,
    });
  });

  it("preserves retry limits and does not increment suppressed failures", function () {
    const task = {
      status: TaskStatus.PROCESSING,
      retryCount: 0,
      maxRetries: 2,
      progress: 10,
    } as TaskItem;
    expect(applyRetryPolicy(task, false)).to.equal("retry");
    expect(task).to.include({
      status: TaskStatus.PENDING,
      retryCount: 0,
      progress: 0,
    });
    task.retryCount = 2;
    expect(applyRetryPolicy(task, false)).to.equal("failed");
    expect(task).to.include({ status: TaskStatus.FAILED, retryCount: 2 });
    expect(applyRetryPolicy(task, true)).to.equal("suppressed");
    expect(task.retryCount).to.equal(2);
  });

  it("executes tasks for the same item strictly serially in pipelineOrder", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const activeByItem = new Map<number, number>();
    const executionOrder: string[] = [];
    let overlapDetected = false;

    manager.runTemplate = async (tpl, item) => {
      const count = (activeByItem.get(item.id) || 0) + 1;
      activeByItem.set(item.id, count);
      if (count > 1) overlapDetected = true;
      executionOrder.push(`${item.id}:${tpl.id}`);
      await new Promise((r) => setTimeout(r, 15));
      activeByItem.set(item.id, count - 1);
      return makeCompletedResult(tpl);
    };

    const ids = await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b" },
        { templateId: "tpl-c" },
      ],
      { pipelineRunId: "run-serial" },
    );
    expect(ids).to.have.length(3);

    // Manually stop timer and drive deterministic batches
    manager.stop();
    await manager.executeNextBatch();
    await manager.executeNextBatch();
    await manager.executeNextBatch();

    expect(overlapDetected).to.equal(false);
    expect(executionOrder).to.deep.equal(["1:tpl-a", "1:tpl-b", "1:tpl-c"]);
    expect(ids.map((id) => manager.getTask(id)?.status)).to.deep.equal([
      TaskStatus.COMPLETED,
      TaskStatus.COMPLETED,
      TaskStatus.COMPLETED,
    ]);
  });

  it("runs tasks for different items concurrently up to batchSize", async function () {
    const manager = createQueue();
    const paper1 = addPaper(1);
    const paper2 = addPaper(2);
    let inFlight = 0;
    let maxInFlight = 0;

    manager.runTemplate = async (tpl) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight -= 1;
      return makeCompletedResult(tpl);
    };

    await manager.addTemplatePipeline(paper1, [{ templateId: "tpl-a" }], {
      pipelineRunId: "p1",
    });
    await manager.addTemplatePipeline(paper2, [{ templateId: "tpl-a" }], {
      pipelineRunId: "p2",
    });
    manager.stop();

    await manager.executeNextBatch();
    expect(maxInFlight).to.equal(2);
  });

  it("skips complete outputs without a source attachment and still checks forced runs", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const template = makeTemplate("tpl-a", "Summary", true);
    template.finalActions = [
      {
        type: "writeField",
        targetType: "standardField",
        fieldName: "title",
        contentSource: "merged",
        writeMode: "fillEmpty",
      },
    ];
    templates.set(template.id, template);
    const usable = ContentExtractor.hasUsableAnalyzableAttachment;
    const available = ContentExtractor.hasAnalyzableAttachment;
    ContentExtractor.hasUsableAnalyzableAttachment = async () => false;
    ContentExtractor.hasAnalyzableAttachment = async () => false;
    try {
      const id = await manager.addTemplateTask(paper, template.id);
      manager.stop();
      await manager.executeNextBatch();
      expect(manager.getTask(id)?.status).to.equal(TaskStatus.SKIPPED);
      await manager
        .addTemplateTask(paper, template.id, { forceOverwrite: true })
        .then(
          () => {
            throw new Error("expected missing attachment");
          },
          (error) => expect(error).to.be.instanceOf(Error),
        );
    } finally {
      ContentExtractor.hasUsableAnalyzableAttachment = usable;
      ContentExtractor.hasAnalyzableAttachment = available;
    }
  });

  it("skips a library-derived Markdown target without a PDF in single and pipeline tasks", async function () {
    const manager = createQueue();
    const template = makeTemplate("tpl-a", "Summary", true);
    template.inputs.libraryAllTags = true;
    template.finalActions = [
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "{{allTags}}.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ];
    templates.set(template.id, template);
    const usable = ContentExtractor.hasUsableAnalyzableAttachment;
    const available = ContentExtractor.hasAnalyzableAttachment;
    const originalIO = globals.IOUtils;
    let reads = 0;
    globals.Zotero = {
      ...Zotero,
      Tags: {
        getAll: async () => {
          reads++;
          return [{ tag: "design", type: 0 }];
        },
      },
    };
    globals.IOUtils = {
      exists: async (path: string) => path === "/vault/design.md",
      stat: async () => ({ size: 10 }),
    };
    ContentExtractor.hasUsableAnalyzableAttachment = async () => false;
    ContentExtractor.hasAnalyzableAttachment = async () => false;
    try {
      const single = await manager.addTemplateTask(addPaper(1), template.id);
      const [batch] = await manager.addTemplatePipeline(addPaper(2), [
        { templateId: template.id },
      ]);
      manager.stop();
      await manager.executeNextBatch();
      expect(manager.getTask(single)?.status).to.equal(TaskStatus.SKIPPED);
      expect(manager.getTask(batch)?.status).to.equal(TaskStatus.SKIPPED);
      const before = reads;
      await manager
        .addTemplateTask(addPaper(3), template.id, { forceOverwrite: true })
        .then(
          () => expect.fail("forced run must require an attachment"),
          (error) => expect(error).to.be.instanceOf(Error),
        );
      expect(reads).to.equal(before);
    } finally {
      globals.IOUtils = originalIO;
      ContentExtractor.hasUsableAnalyzableAttachment = usable;
      ContentExtractor.hasAnalyzableAttachment = available;
    }
  });

  for (const hasRecord of [false, true]) {
    const scenario = hasRecord
      ? "the local PDF is missing"
      : "there is no PDF record";
    it(`runs metadata without extracting a skipped predecessor's PDF when ${scenario}`, async function () {
      prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
      const manager = createQueue();
      const paper = addPaper(1);
      const summary = makeTemplate("summary", "Summary", true);
      summary.finalActions = [
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "title",
          contentSource: "merged",
          writeMode: "fillEmpty",
        },
      ];
      const metadata = makeTemplate("metadata", "Metadata");
      summary.endpointId = metadata.endpointId = "ep-a";
      templates.set(summary.id, summary);
      templates.set(metadata.id, metadata);
      const usable = ContentExtractor.hasUsableAnalyzableAttachment;
      const available = ContentExtractor.hasAnalyzableAttachment;
      const extract = ContentExtractor.extractAnalyzableContentFromItem;
      const generate = LLMService.generateWithEndpoint;
      let extractions = 0;
      ContentExtractor.hasUsableAnalyzableAttachment = async () => false;
      ContentExtractor.hasAnalyzableAttachment = async () => hasRecord;
      ContentExtractor.extractAnalyzableContentFromItem = async () => {
        extractions++;
        throw new Error("Unexpected extraction");
      };
      LLMService.generateWithEndpoint = async () => ({
        text: "Metadata result",
        providerId: "openai-compat",
        providerName: "Mock",
        model: "mock-model",
        generatedAt: "2026-12-19T00:00:00.000Z",
        warnings: [],
      });
      try {
        const [first, second] = await manager.addTemplatePipeline(
          paper,
          [
            { templateId: summary.id },
            { templateId: metadata.id, dependsOnTemplateIds: [summary.id] },
          ],
          { source: "manual", pipelineRunId: "run-missing-pdf" },
        );
        manager.stop();
        await manager.executeNextBatch();
        await manager.executeNextBatch();
        expect(manager.getTask(first)?.status).to.equal(TaskStatus.SKIPPED);
        expect(extractions).to.equal(0);
        expect(
          manager.getTask(second)?.status,
          manager.getTask(second)?.error,
        ).to.equal(TaskStatus.COMPLETED);
      } finally {
        ContentExtractor.hasUsableAnalyzableAttachment = usable;
        ContentExtractor.hasAnalyzableAttachment = available;
        ContentExtractor.extractAnalyzableContentFromItem = extract;
        LLMService.generateWithEndpoint = generate;
      }
    });
  }

  it("does not block downstream templates when predecessor is SKIPPED", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const ran: string[] = [];

    manager.runTemplate = async (tpl) => {
      ran.push(tpl.id);
      if (tpl.id === "tpl-a") {
        return makeSkippedResult(tpl, "already tagged");
      }
      return makeCompletedResult(tpl);
    };

    const [idA, idB] = await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
      ],
      { pipelineRunId: "run-skip" },
    );
    manager.stop();

    await manager.executeNextBatch();
    await manager.executeNextBatch();

    expect(ran).to.deep.equal(["tpl-a", "tpl-b"]);
    expect(manager.getTask(idA)?.status).to.equal(TaskStatus.SKIPPED);
    expect(manager.getTask(idA)?.skipReason).to.equal("already tagged");
    expect(manager.getTask(idB)?.status).to.equal(TaskStatus.COMPLETED);
    expect(manager.getStats().skipped).to.equal(1);
  });

  it("propagates FAILED to dependent tasks (chained BLOCKED) without blocking unrelated tasks", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const ran: string[] = [];

    manager.runTemplate = async (tpl) => {
      ran.push(tpl.id);
      if (tpl.id === "tpl-a") {
        throw Object.assign(new Error("API failed"), {
          suppressTaskRetry: true,
        });
      }
      return makeCompletedResult(tpl);
    };

    const [idA, idB, idC, idD] = await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
        { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-b"] },
        { templateId: "tpl-d" },
      ],
      { pipelineRunId: "run-block" },
    );
    manager.stop();

    await manager.executeNextBatch();
    expect(manager.getTask(idA)?.status).to.equal(TaskStatus.FAILED);
    expect(manager.getTask(idB)?.status).to.equal(TaskStatus.BLOCKED);
    expect(manager.getTask(idB)?.blockedByTemplateIds).to.deep.equal(["tpl-a"]);
    expect(manager.getTask(idC)?.status).to.equal(TaskStatus.BLOCKED);
    expect(manager.getTask(idC)?.blockedByTemplateIds).to.deep.equal(["tpl-b"]);
    expect(manager.getTask(idD)?.status).to.equal(TaskStatus.PENDING);

    await manager.executeNextBatch();
    expect(manager.getTask(idD)?.status).to.equal(TaskStatus.COMPLETED);
    expect(ran).to.deep.equal(["tpl-a", "tpl-d"]);
    expect(manager.getStats().blocked).to.equal(2);
  });

  it("reports skipped classification without counting a write", async function () {
    const manager = createQueue();
    manager.runTemplate = async (tpl) => ({
      ...makeCompletedResult(tpl),
      mergedOutput: "",
      actionResults: [{ type: "addTags", status: "skipped", detail: "无候选" }],
    });
    const id = await manager.addTemplateTask(addPaper(1), "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    const task = manager.getTask(id)!;
    expect(task.outputSummary).to.equal(
      "zotero-aiuto-task-output-empty:{} · zotero-aiuto-task-output-skipped:{} 1",
    );
    expect(task.outputs?.[0].reason).to.equal("无候选");
  });

  it("counts individual field mappings and step outputs once", async function () {
    const manager = createQueue();
    manager.runTemplate = async (tpl) => ({
      ...makeCompletedResult(tpl),
      stepResults: [
        {
          actionResults: [
            {
              type: "writeNote",
              status: "completed",
              noteId: 42,
              detail: "created",
            },
          ],
        },
      ] as TemplateExecutionResult["stepResults"],
      actionResults: [
        {
          type: "writeField",
          status: "completed",
          data: {
            written: [
              {
                jsonKey: "title",
                resolvedFieldName: "title",
                previousValue: "old",
              },
            ],
            unchanged: [{ jsonKey: "date", resolvedFieldName: "date" }],
            skipped: [
              { jsonKey: "url", fieldName: "url", reason: "missing-or-empty" },
            ],
          },
        },
      ],
    });
    const id = await manager.addTemplateTask(addPaper(1), "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    const task = manager.getTask(id)!;
    expect(task.outputSummary).to.equal(
      "zotero-aiuto-task-output-added:{} 1 · zotero-aiuto-task-output-modified:{} 1 · zotero-aiuto-task-output-existing:{} 1 · zotero-aiuto-task-output-skipped:{} 1",
    );
    expect(task.outputs?.[0].itemId).to.equal(42);
    expect(task.outputs?.[3].reason).to.equal(
      "zotero-aiuto-task-output-missing-or-empty:{}",
    );
  });

  it("counts a failed checkpoint after saving a note", async function () {
    const manager = createQueue();
    const id = await manager.addTemplateTask(addPaper(1), "tpl-a");
    manager.stop();
    manager.runTemplate = async (tpl, _item, opts) => {
      const note = {
        type: "writeNote",
        status: "completed",
        noteId: 42,
        detail: "created",
      } as const;
      opts.onActionResult?.(note);
      Zotero.Prefs.set = () => {
        throw new Error("disk full");
      };
      await opts.onActionCommitted?.(note);
      return makeCompletedResult(tpl);
    };
    await manager
      .executeNextBatch()
      .catch((error) => expect(error).to.equal(manager.storageError));
    const task = manager.getTask(id)!;
    expect(task.status).to.equal(TaskStatus.FAILED);
    expect(task.outputSummary).to.equal(
      "zotero-aiuto-task-output-added:{} 1 · zotero-aiuto-task-output-failed:{} 1",
    );
  });

  it("preserves a committed note when a later action fails and clears it on retry", async function () {
    const manager = createQueue();
    manager.runTemplate = async (_tpl, _item, opts) => {
      const note = {
        type: "writeNote",
        status: "completed",
        noteId: 42,
        detail: "created",
      } as const;
      opts.onActionResult?.(note);
      await opts.onActionCommitted?.(note);
      throw new Error("write error");
    };
    const id = await manager.addTemplateTask(addPaper(1), "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    const task = manager.getTask(id)!;
    expect(task.outputSummary).to.equal(
      "zotero-aiuto-task-output-added:{} 1 · zotero-aiuto-task-output-failed:{} 1",
    );
    expect(task.outputs?.[0].itemId).to.equal(42);
    manager.runTemplate = async () => {
      throw Object.assign(new Error("failed"), { suppressTaskRetry: true });
    };
    await manager.retryTask(id);
    await manager.executeNextBatch();
    manager.stop();
    expect(task.outputSummary).to.equal("zotero-aiuto-task-output-failed:{} 1");
    expect(task.outputs).to.equal(undefined);
  });

  it("persists a completed task's actual MinerU fallback details", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    manager.runTemplate = async (tpl, _item, opts) => {
      opts.onProgress?.({
        stage: "extracting",
        progress: 20,
        message: "MinerU: unavailable (2/2) → text",
        extractionFallback: true,
      });
      opts.onProgress?.({ stage: "step", progress: 70, message: "Generating" });
      return makeCompletedResult(tpl);
    };
    const id = await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    expect(manager.getTask(id)?.outputSummary).to.include(
      "MinerU: unavailable (2/2) → text",
    );
    expect(String(prefs.get(queuePref))).to.include(
      "MinerU: unavailable (2/2) → text",
    );
  });

  it("persists the complete Markdown save failure and does not retry the task", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const message =
      "MinerU parsing completed; Markdown save failed: first disk error; retry permission denied";
    let calls = 0;
    manager.runTemplate = async () => {
      calls++;
      throw Object.assign(new Error(message), {
        suppressTaskRetry: true,
        mineruSaveFailure: true,
      });
    };
    const id = await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    const task = manager.getTask(id)!;
    expect(task.status).to.equal(TaskStatus.FAILED);
    expect(task.error).to.equal(message);
    expect(task.errorDetails).to.contain(message);
    expect(task.retryCount).to.equal(0);
    expect(String(prefs.get(queuePref))).to.contain(message);
    expect(calls).to.equal(1);
  });

  it("persists recovery details while retaining cancelled task status", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    manager.runTemplate = async () => {
      throw Object.assign(new Error("aborted"), {
        name: "LLMRequestAbortError",
        mineruRecoveryDetail: "/recovery/partial.md, attachment ID: 7",
      });
    };
    const id = await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    const task = manager.getTask(id)!;
    expect(task.status).to.equal(TaskStatus.ABORTED);
    expect(task.stage).to.equal("aborted");
    expect(task.errorDetails).to.contain(
      "/recovery/partial.md, attachment ID: 7",
    );
    expect(String(prefs.get(queuePref))).to.contain("/recovery/partial.md");
  });

  it("passes forceOverwrite through to executeTemplate", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    let capturedForceOverwrite: boolean | undefined;

    manager.runTemplate = async (tpl, _item, opts) => {
      capturedForceOverwrite = opts.forceOverwrite;
      return makeCompletedResult(tpl);
    };

    const taskId = await manager.addTemplateTask(paper, "tpl-a", {
      forceOverwrite: true,
    });
    manager.stop();

    await manager.executeNextBatch();
    expect(capturedForceOverwrite).to.equal(true);
    expect(manager.getTask(taskId)?.status).to.equal(TaskStatus.COMPLETED);
  });

  it("enqueues only enabled templates in autoRunTemplateOrder via addAutoTemplatePipeline", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    templates.set("tpl-c", makeTemplate("tpl-c", "Disabled", false));
    templates.get("tpl-c")!.enabled = false;
    TemplateStore.getAutoRunTemplateOrder = () => [
      { templateId: "tpl-a", enabled: true },
      { templateId: "tpl-b", enabled: false },
      { templateId: "tpl-c", enabled: true },
      {
        templateId: "tpl-d",
        enabled: true,
        dependsOnTemplateIds: ["tpl-a"],
      },
    ];
    manager.runTemplate = async (tpl) => makeCompletedResult(tpl);

    const ids = await manager.addAutoTemplatePipeline(paper);
    manager.stop();
    expect(ids).to.have.length(2);
    expect(manager.getTask(ids[0])?.templateId).to.equal("tpl-a");
    expect(manager.getTask(ids[1])?.templateId).to.equal("tpl-d");
    expect(manager.getTask(ids[1])?.dependsOnTemplateIds).to.deep.equal([
      "tpl-a",
    ]);
  });

  it("forwards forceOverwrite: true in addAutoTemplatePipeline", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    TemplateStore.getAutoRunTemplateOrder = () => [
      { templateId: "tpl-a", enabled: true },
    ];
    let capturedForceOverwrite: boolean | undefined;
    manager.runTemplate = async (tpl, _item, opts) => {
      capturedForceOverwrite = opts?.forceOverwrite;
      return makeCompletedResult(tpl);
    };

    const ids = await manager.addAutoTemplatePipeline(paper, {
      source: "manual",
      forceOverwrite: true,
    });
    manager.stop();
    expect(ids).to.have.length(1);
    expect(manager.getTask(ids[0])?.forceOverwrite).to.equal(true);
    expect(manager.getTask(ids[0])?.options?.forceOverwrite).to.equal(true);

    await manager.executeNextBatch();
    expect(capturedForceOverwrite).to.equal(true);
  });

  it("auto-advances pipeline steps sequentially via scheduler without waiting batchInterval", async function () {
    const manager = createQueue(true);
    const paper = addPaper(1);
    const order: string[] = [];

    manager.runTemplate = async (tpl) => {
      order.push(tpl.id);
      await new Promise((r) => setTimeout(r, 10));
      return makeCompletedResult(tpl);
    };

    const ids = await manager.addTemplatePipeline(
      paper,
      [{ templateId: "tpl-a" }, { templateId: "tpl-b" }],
      { pipelineRunId: "run-auto-advance" },
    );

    const deadline = Date.now() + 2000;
    while (
      Date.now() < deadline &&
      ids.some((id) => manager.getTask(id)?.status !== TaskStatus.COMPLETED)
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    manager.stop();

    expect(order).to.deep.equal(["tpl-a", "tpl-b"]);
    expect(ids.map((id) => manager.getTask(id)?.status)).to.deep.equal([
      TaskStatus.COMPLETED,
      TaskStatus.COMPLETED,
    ]);
  });

  it("starts an idle queue on failed priority and retains only the remaining blocker", async function () {
    const manager = createQueue();
    const [first, second, downstream] = await manager.addTemplatePipeline(
      addPaper(1),
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b" },
        { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-a", "tpl-b"] },
      ],
      { pipelineRunId: "run-retry-two-failures" },
    );
    manager.stop();
    for (const id of [first, second]) {
      Object.assign(manager.getTask(id)!, {
        status: TaskStatus.FAILED,
        error: "failure",
        errorDetails: "details",
      });
    }
    await manager.executeNextBatch();
    const blocked = manager.getTask(downstream)!;
    expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-a", "tpl-b"]);

    const ran: string[] = [];
    manager.runTemplate = async (tpl) => {
      ran.push(tpl.id);
      return makeCompletedResult(tpl);
    };
    manager.start = TaskQueueManager.prototype.start;
    try {
      await manager.setTaskPriority(first, true);
      expect(manager.isRunning).to.equal(true);
      expect(manager.getTask(first)!.errorDetails).to.equal(undefined);
      expect(blocked.status).to.equal(TaskStatus.BLOCKED);
      expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-b"]);
      expect(blocked.error).to.contain("tpl-b").and.not.contain("tpl-a");
      expect(blocked.stageDetail).to.equal(blocked.error);
      for (let i = 0; i < 50 && manager.isRunning; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(ran).to.deep.equal(["tpl-a"]);
      expect(manager.getTask(first)!.status).to.equal(TaskStatus.COMPLETED);
    } finally {
      manager.stop();
    }
  });

  it("refreshes blockers after sequential failures and a failed priority retry", async function () {
    const manager = createQueue();
    const [first, second, downstream] = await manager.addTemplatePipeline(
      addPaper(1),
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b" },
        { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-a", "tpl-b"] },
      ],
      { pipelineRunId: "run-repeated-failures" },
    );
    manager.stop();
    manager.runTemplate = async () => {
      throw Object.assign(new Error("API failed"), { suppressTaskRetry: true });
    };
    const details: string[] = [];
    let completions = 0;
    manager.onProgress((id, _progress, message) => {
      if (id === downstream) details.push(message);
    });
    manager.onComplete((id) => {
      if (id === downstream) completions++;
    });

    try {
      await manager.executeNextBatch();
      const blocked = manager.getTask(downstream)!;
      expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-a"]);
      const completedAt = blocked.completedAt;

      await manager.executeNextBatch();
      expect(manager.getTask(second)!.status).to.equal(TaskStatus.FAILED);
      expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-a", "tpl-b"]);
      expect(blocked.error).to.contain("tpl-a").and.contain("tpl-b");
      expect(blocked.stageDetail).to.equal(blocked.error);

      await manager.setTaskPriority(first, true);
      expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-b"]);
      await manager.executeNextBatch();
      expect(manager.getTask(first)!.status).to.equal(TaskStatus.FAILED);
      expect(blocked.status).to.equal(TaskStatus.BLOCKED);
      expect(blocked.blockedByTemplateIds).to.deep.equal(["tpl-a", "tpl-b"]);
      expect(blocked.error).to.contain("tpl-a").and.contain("tpl-b");
      expect(blocked.stageDetail).to.equal(blocked.error);
      expect(blocked.completedAt).to.equal(completedAt);
      const updatedAt = blocked.stageUpdatedAt;
      await manager.executeNextBatch();
      expect(blocked.stageUpdatedAt).to.equal(updatedAt);
      expect(completions).to.equal(1);
      expect(details).to.have.length(4);
      expect(details[2]).to.contain("tpl-b").and.not.contain("tpl-a");
      expect(details[3]).to.equal(blocked.error);
      expect(
        createQueue().getTask(downstream)!.blockedByTemplateIds,
      ).to.deep.equal(["tpl-a", "tpl-b"]);
    } finally {
      manager.stop();
    }
  });

  it("unblocks downstream BLOCKED tasks when retrying a failed predecessor in a pipeline", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    let failA = true;
    const ran: string[] = [];

    manager.runTemplate = async (tpl) => {
      ran.push(tpl.id);
      if (tpl.id === "tpl-a" && failA) {
        throw Object.assign(new Error("Temporary failure"), {
          suppressTaskRetry: true,
        });
      }
      return makeCompletedResult(tpl);
    };

    const [idA, idB, idC] = await manager.addTemplatePipeline(
      paper,
      [
        { templateId: "tpl-a" },
        { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
        { templateId: "tpl-c", dependsOnTemplateIds: ["tpl-b"] },
      ],
      { pipelineRunId: "run-retry-unblock" },
    );
    manager.stop();

    await manager.executeNextBatch();
    expect(manager.getTask(idA)?.status).to.equal(TaskStatus.FAILED);
    expect(manager.getTask(idB)?.status).to.equal(TaskStatus.BLOCKED);
    expect(manager.getTask(idC)?.status).to.equal(TaskStatus.BLOCKED);

    failA = false;
    await manager.retryTask(idA);
    manager.stop();

    expect(manager.getTask(idA)?.status).to.equal(TaskStatus.PRIORITY);
    expect(manager.getTask(idB)?.status).to.equal(TaskStatus.PENDING);
    expect(manager.getTask(idC)?.status).to.equal(TaskStatus.PENDING);
    expect(manager.getTask(idB)?.blockedByTemplateIds).to.equal(undefined);
    expect(manager.getTask(idC)?.error).to.equal(undefined);

    await manager.executeNextBatch();
    await manager.executeNextBatch();
    await manager.executeNextBatch();

    expect(ran).to.deep.equal(["tpl-a", "tpl-a", "tpl-b", "tpl-c"]);
    expect(
      [idA, idB, idC].map((id) => manager.getTask(id)?.status),
    ).to.deep.equal([
      TaskStatus.COMPLETED,
      TaskStatus.COMPLETED,
      TaskStatus.COMPLETED,
    ]);
  });

  it("maps chapter-confirming stage to deepread-planning and preserves confirm-cancelled message", async function () {
    const manager = createQueue();
    const paper = addPaper(1);
    const seenStages: Array<string | undefined> = [];

    const taskId = await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();

    manager.runTemplate = async (_tpl, _item, opts) => {
      opts?.onProgress?.({
        stage: "chapter-confirming",
        progress: 25,
        message: "Waiting for chapter confirmation",
        stepName: "Deep Read",
      });
      seenStages.push(manager.getTask(taskId)?.stage);
      throw Object.assign(
        new Error("template-error-chapter-confirm-cancelled"),
        {
          name: "AbortError",
          suppressTaskRetry: true,
          chapterConfirmCancelled: true,
        },
      );
    };

    await manager.executeNextBatch();
    manager.stop();

    const finished = manager.getTask(taskId);
    expect(seenStages).to.deep.equal(["deepread-planning"]);
    expect(finished?.status).to.equal(TaskStatus.ABORTED);
    expect(finished?.error).to.equal(
      "template-error-chapter-confirm-cancelled",
    );
    expect(finished?.errorDetails).to.include(
      "template-error-chapter-confirm-cancelled",
    );
  });

  it("clearTasksForItems filters by templateIds when provided", async function () {
    const manager = createQueue();
    const paper = addPaper(1);

    const taskA = await manager.addTemplateTask(paper, "tpl-a");
    const taskB = await manager.addTemplateTask(paper, "tpl-b");
    manager.stop();

    const removed = await manager.clearTasksForItems([1], ["tpl-a"]);
    expect(removed).to.equal(1);
    expect(manager.getTask(taskA)).to.equal(undefined);
    expect(manager.getTask(taskB)?.templateId).to.equal("tpl-b");
  });

  it("shares fulltext context and pins endpoint across same-endpoint pipeline tasks, while isolating different endpoints", async function () {
    prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origAcquire = LLMService.acquireChatSessionEndpoint;
    ContentExtractor.hasUsableAnalyzableAttachment = async () => true;
    ContentExtractor.hasAnalyzableAttachment = async () => true;
    let acquireCalls = 0;
    LLMService.acquireChatSessionEndpoint = () => {
      acquireCalls++;
      return { id: `ep-sticky-${acquireCalls}` } as ReturnType<
        typeof LLMService.acquireChatSessionEndpoint
      >;
    };

    try {
      templates.set("tpl-meta", makeTemplate("tpl-meta", "Meta", false));
      templates.set("tpl-ft", makeTemplate("tpl-ft", "Fulltext", true));
      templates.set("tpl-other-ep", {
        ...makeTemplate("tpl-other-ep", "Other EP", true),
        endpointId: "ep-explicit-2",
      });

      const manager = createQueue();
      const paper = addPaper(10);
      const seenContexts = new Map<
        string,
        TemplateExecutionOptions["pipelineContext"]
      >();

      manager.runTemplate = async (tpl, _item, opts) => {
        seenContexts.set(tpl.id, opts.pipelineContext);
        if (tpl.id === "tpl-meta" && opts.pipelineContext) {
          opts.pipelineContext.cachedAttachment = { marker: "mineru-once" };
        }
        return makeCompletedResult(tpl);
      };

      const ids = await manager.addTemplatePipeline(
        paper,
        [
          { templateId: "tpl-meta" },
          { templateId: "tpl-other-ep" },
          { templateId: "tpl-ft" },
        ],
        { pipelineRunId: "run-shared-ep" },
      );
      manager.stop();
      await manager.executeNextBatch();
      await manager.executeNextBatch();
      await manager.executeNextBatch();

      expect(acquireCalls).to.equal(1);
      const metaCtx = seenContexts.get("tpl-meta");
      const otherCtx = seenContexts.get("tpl-other-ep");
      const ftCtx = seenContexts.get("tpl-ft");
      expect(metaCtx?.hasSharedFulltext).to.equal(true);
      expect(metaCtx?.pinnedEndpointId).to.equal("ep-sticky-1");
      expect(ftCtx?.pinnedEndpointId).to.equal("ep-sticky-1");
      expect(ftCtx?.cachedAttachment).to.deep.equal({ marker: "mineru-once" });
      expect(otherCtx?.pinnedEndpointId).to.equal(undefined);
      expect(otherCtx?.cachedAttachment).to.equal(undefined);
      expect(
        ids.every((id) => manager.getTask(id)?.status === TaskStatus.COMPLETED),
      ).to.equal(true);
    } finally {
      ContentExtractor.hasUsableAnalyzableAttachment = origHasUsable;
      ContentExtractor.hasAnalyzableAttachment = origHasAnalyzable;
      LLMService.acquireChatSessionEndpoint = origAcquire;
    }
  });

  it("aggregates standalone pure-metadata tasks by templateId, advances without 60s wait, and persists usageSummary", async function () {
    prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
    prefs.set(`${config.prefsPrefix}.batchSize`, "1");
    prefs.set(`${config.prefsPrefix}.batchInterval`, "60");
    const origAcquire = LLMService.acquireChatSessionEndpoint;
    LLMService.acquireChatSessionEndpoint = () =>
      ({ id: "ep-meta-sticky" }) as ReturnType<
        typeof LLMService.acquireChatSessionEndpoint
      >;

    try {
      const manager = createQueue(true);
      manager.batchSize = 1;
      manager.maxConcurrency = 1;
      const p1 = addPaper(1);
      const p2 = addPaper(2);
      const p3 = addPaper(3);

      const executionOrder: string[] = [];
      const pinnedIds: Array<string | undefined> = [];
      manager.runTemplate = async (tpl, item, opts) => {
        executionOrder.push(`${item.id}:${tpl.id}`);
        pinnedIds.push(opts.pipelineContext?.pinnedEndpointId);
        return {
          ...makeCompletedResult(tpl),
          usageSummary: {
            inputTokens: 50000,
            outputTokens: 1000,
            totalTokens: 51000,
            cachedInputTokens: 42100,
            cacheHitRate: 84.2,
            calls: 1,
          },
        };
      };

      const id1 = await manager.addTemplateTask(p1, "tpl-a");
      const id2 = await manager.addTemplateTask(p2, "tpl-b");
      const id3 = await manager.addTemplateTask(p3, "tpl-a");

      const deadline = Date.now() + 2000;
      while (
        Date.now() < deadline &&
        [id1, id2, id3].some(
          (id) => manager.getTask(id)?.status !== TaskStatus.COMPLETED,
        )
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      manager.stop();

      expect(executionOrder).to.deep.equal(["1:tpl-a", "3:tpl-a", "2:tpl-b"]);
      expect(pinnedIds).to.deep.equal([
        "ep-meta-sticky",
        "ep-meta-sticky",
        "ep-meta-sticky",
      ]);

      const task1 = manager.getTask(id1)!;
      expect(task1.usageSummary?.cacheHitRate).to.equal(84.2);
      expect(task1.outputSummary).to.include(
        'task-queue-cache-summary:{"rate":"84.2","cached":42100,"input":50000}',
      );
      expect(String(prefs.get(queuePref))).to.include("42100");
    } finally {
      LLMService.acquireChatSessionEndpoint = origAcquire;
    }
  });

  it("aggregates pure-metadata pipelines enqueued via addTemplatePipeline across 4 papers and reuses sticky endpoint (P1-3)", async function () {
    prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
    prefs.set(`${config.prefsPrefix}.batchSize`, "1");
    prefs.set(`${config.prefsPrefix}.batchInterval`, "60");
    const origAcquire = LLMService.acquireChatSessionEndpoint;
    let acquireCalls = 0;
    LLMService.acquireChatSessionEndpoint = () => {
      acquireCalls++;
      return { id: `ep-sticky-${acquireCalls}` } as ReturnType<
        typeof LLMService.acquireChatSessionEndpoint
      >;
    };

    try {
      const manager = createQueue(true);
      manager.batchSize = 1;
      manager.maxConcurrency = 1;
      const p1 = addPaper(101);
      const p2 = addPaper(102);
      const p3 = addPaper(103);
      const p4 = addPaper(104);

      const executionOrder: string[] = [];
      const pinnedIds: Array<string | undefined> = [];
      manager.runTemplate = async (tpl, item, opts) => {
        executionOrder.push(`${item.id}:${tpl.id}`);
        pinnedIds.push(opts.pipelineContext?.pinnedEndpointId);
        return makeCompletedResult(tpl);
      };

      const ids1 = await manager.addTemplatePipeline(p1, [
        { templateId: "tpl-a" },
        { templateId: "tpl-b" },
      ]);
      const ids2 = await manager.addTemplatePipeline(p2, [
        { templateId: "tpl-a" },
        { templateId: "tpl-b" },
      ]);
      const ids3 = await manager.addTemplatePipeline(p3, [
        { templateId: "tpl-a" },
      ]);
      const ids4 = await manager.addTemplatePipeline(p4, [
        { templateId: "tpl-a" },
      ]);
      const allIds = [...ids1, ...ids2, ...ids3, ...ids4];

      const deadline = Date.now() + 2000;
      while (
        Date.now() < deadline &&
        allIds.some(
          (id) => manager.getTask(id)?.status !== TaskStatus.COMPLETED,
        )
      ) {
        await new Promise((r) => setTimeout(r, 15));
      }
      manager.stop();

      expect(executionOrder).to.deep.equal([
        "101:tpl-a",
        "102:tpl-a",
        "103:tpl-a",
        "104:tpl-a",
        "101:tpl-b",
        "102:tpl-b",
      ]);
      expect(acquireCalls).to.equal(1);
      expect(pinnedIds).to.deep.equal([
        "ep-sticky-1",
        "ep-sticky-1",
        "ep-sticky-1",
        "ep-sticky-1",
        "ep-sticky-1",
        "ep-sticky-1",
      ]);
    } finally {
      LLMService.acquireChatSessionEndpoint = origAcquire;
    }
  });

  it("groups global-route templates resolving to A with explicit endpointId=A, and disables cross-template sharing when cache opt is off (P1-4)", async function () {
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origAcquire = LLMService.acquireChatSessionEndpoint;
    ContentExtractor.hasUsableAnalyzableAttachment = async () => true;
    ContentExtractor.hasAnalyzableAttachment = async () => true;
    LLMService.acquireChatSessionEndpoint = () =>
      ({ id: "ep-a" }) as ReturnType<
        typeof LLMService.acquireChatSessionEndpoint
      >;

    try {
      templates.set(
        "tpl-tag-global",
        makeTemplate("tpl-tag-global", "Tag", false),
      );
      templates.set("tpl-sum-ep-a", {
        ...makeTemplate("tpl-sum-ep-a", "Sum", true),
        endpointId: "ep-a",
      });

      // Case 1: cache optimization enabled -> shared group
      prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
      const managerOn = createQueue();
      const paper1 = addPaper(201);
      const seenOn = new Map<
        string,
        TemplateExecutionOptions["pipelineContext"]
      >();
      managerOn.runTemplate = async (tpl, _item, opts) => {
        seenOn.set(tpl.id, opts.pipelineContext);
        return makeCompletedResult(tpl);
      };
      await managerOn.addTemplatePipeline(
        paper1,
        [{ templateId: "tpl-tag-global" }, { templateId: "tpl-sum-ep-a" }],
        { pipelineRunId: "p14-on" },
      );
      managerOn.stop();
      await managerOn.executeNextBatch();
      await managerOn.executeNextBatch();

      expect(seenOn.get("tpl-tag-global")?.endpointGroupKey).to.equal("ep-a");
      expect(seenOn.get("tpl-sum-ep-a")?.endpointGroupKey).to.equal("ep-a");
      expect(seenOn.get("tpl-tag-global")?.hasSharedFulltext).to.equal(true);
      expect(seenOn.get("tpl-sum-ep-a")?.hasSharedFulltext).to.equal(true);

      // Case 2: cache optimization disabled -> no auto fulltext sharing / no pinned endpoint
      prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, false);
      const managerOff = createQueue();
      const paper2 = addPaper(202);
      const seenOff = new Map<
        string,
        TemplateExecutionOptions["pipelineContext"]
      >();
      managerOff.runTemplate = async (tpl, _item, opts) => {
        seenOff.set(tpl.id, opts.pipelineContext);
        return makeCompletedResult(tpl);
      };
      await managerOff.addTemplatePipeline(
        paper2,
        [{ templateId: "tpl-tag-global" }, { templateId: "tpl-sum-ep-a" }],
        { pipelineRunId: "p14-off" },
      );
      managerOff.stop();
      await managerOff.executeNextBatch();
      await managerOff.executeNextBatch();

      expect(seenOff.get("tpl-tag-global")?.hasSharedFulltext).to.equal(
        undefined,
      );
      expect(seenOff.get("tpl-tag-global")?.pinnedEndpointId).to.equal(
        undefined,
      );
      expect(seenOff.get("tpl-tag-global")?.sharedInputs).to.equal(undefined);
    } finally {
      ContentExtractor.hasUsableAnalyzableAttachment = origHasUsable;
      ContentExtractor.hasAnalyzableAttachment = origHasAnalyzable;
      LLMService.acquireChatSessionEndpoint = origAcquire;
    }
  });

  it("clears stale usageSummary on retryTask, re-enqueue, and SKIPPED completion (P2-4)", async function () {
    const manager = createQueue();
    const paper = addPaper(301);
    let mode: "complete" | "fail" | "skip" = "complete";
    manager.runTemplate = async (tpl) => {
      if (mode === "fail") {
        throw Object.assign(new Error("boom"), { suppressTaskRetry: true });
      }
      if (mode === "skip") {
        return makeSkippedResult(tpl, "already done");
      }
      return {
        ...makeCompletedResult(tpl),
        usageSummary: { inputTokens: 100, outputTokens: 20, calls: 1 },
      };
    };

    const taskId = await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();
    await manager.executeNextBatch();
    expect(manager.getTask(taskId)?.usageSummary?.inputTokens).to.equal(100);

    // Re-enqueue clears stale usageSummary immediately
    await manager.addTemplateTask(paper, "tpl-a");
    manager.stop();
    expect(manager.getTask(taskId)?.usageSummary).to.equal(undefined);

    // Complete again, then force skip via re-enqueue
    await manager.executeNextBatch();
    expect(manager.getTask(taskId)?.usageSummary?.inputTokens).to.equal(100);
    const t = manager.getTask(taskId)!;
    t.status = TaskStatus.FAILED;
    await manager.retryTask(taskId);
    manager.stop();
    expect(t.usageSummary).to.equal(undefined);

    // SKIPPED branch clears usageSummary even if present beforehand
    t.usageSummary = { inputTokens: 999, outputTokens: 10, calls: 1 };
    mode = "skip";
    await manager.executeNextBatch();
    expect(manager.getTask(taskId)?.status).to.equal(TaskStatus.SKIPPED);
    expect(manager.getTask(taskId)?.usageSummary).to.equal(undefined);
  });

  it("pins a single sticky endpoint for concurrent same-template pure-metadata pipelines on the first batch under roundRobin (P1-3)", async function () {
    prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
    prefs.set(`${config.prefsPrefix}.llmRoutingStrategy`, "roundRobin");
    prefs.set(`${config.prefsPrefix}.llmRoundRobinCursor`, "ep-rr-1");
    prefs.set(
      `${config.prefsPrefix}.llmEndpoints`,
      JSON.stringify([
        {
          id: "ep-rr-1",
          name: "EP 1",
          providerType: "openai-compat",
          apiUrl: "https://ep1.example/v1/chat/completions",
          apiKey: "k1",
          model: "m1",
          enabled: true,
        },
        {
          id: "ep-rr-2",
          name: "EP 2",
          providerType: "openai-compat",
          apiUrl: "https://ep2.example/v1/chat/completions",
          apiKey: "k2",
          model: "m2",
          enabled: true,
        },
      ]),
    );
    prefs.set(`${config.prefsPrefix}.batchSize`, "2");
    prefs.set(`${config.prefsPrefix}.batchInterval`, "60");

    try {
      const manager = createQueue(false);
      manager.batchSize = 2;
      manager.maxConcurrency = 2;
      const p1 = addPaper(401);
      const p2 = addPaper(402);

      const seenPinned: Array<string | undefined> = [];
      manager.runTemplate = async (tpl, _item, opts) => {
        seenPinned.push(opts.pipelineContext?.pinnedEndpointId);
        await new Promise((r) => setTimeout(r, 10));
        return makeCompletedResult(tpl);
      };

      await manager.addTemplatePipeline(p1, [{ templateId: "tpl-a" }]);
      await manager.addTemplatePipeline(p2, [{ templateId: "tpl-a" }]);
      await manager.executeNextBatch();

      expect(seenPinned).to.deep.equal(["ep-rr-1", "ep-rr-1"]);
    } finally {
      prefs.delete(`${config.prefsPrefix}.llmRoutingStrategy`);
      prefs.delete(`${config.prefsPrefix}.llmRoundRobinCursor`);
      prefs.delete(`${config.prefsPrefix}.llmEndpoints`);
    }
  });

  describe("PipelineDependencyIndex and indexed selectTaskBatch (Issue #25)", function () {
    function makeTask(
      overrides: Partial<TaskItem> & Pick<TaskItem, "id">,
    ): TaskItem {
      return {
        itemId: 1,
        title: `Task ${overrides.id}`,
        status: TaskStatus.PENDING,
        progress: 0,
        createdAt: new Date(Date.UTC(2026, 0, 1)),
        retryCount: 0,
        maxRetries: 1,
        taskType: "template",
        templateId: "tpl-a",
        ...overrides,
      };
    }

    it("matches isTaskPipelineEligible across single, multi-upstream, cleared, failed, duplicate, and cross-pipeline cases", function () {
      const tasks: TaskItem[] = [
        // No pipelineRunId: always eligible
        makeTask({
          id: "standalone",
          itemId: 1,
          dependsOnTemplateIds: ["missing"],
        }),
        // Single-task pipeline with cleared vs missing deps
        makeTask({
          id: "single-cleared",
          itemId: 2,
          pipelineRunId: "run-cleared",
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        makeTask({
          id: "single-missing",
          itemId: 3,
          pipelineRunId: "run-missing",
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        // Same template reused across two items/pipelines
        makeTask({
          id: "r1-a",
          itemId: 10,
          pipelineRunId: "run-1",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.FAILED,
        }),
        makeTask({
          id: "r1-b",
          itemId: 10,
          pipelineRunId: "run-1",
          pipelineOrder: 1,
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        makeTask({
          id: "r2-a",
          itemId: 10,
          pipelineRunId: "run-2",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.COMPLETED,
        }),
        makeTask({
          id: "r2-b",
          itemId: 10,
          pipelineRunId: "run-2",
          pipelineOrder: 1,
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        makeTask({
          id: "i11-a",
          itemId: 11,
          pipelineRunId: "run-1",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.SKIPPED,
        }),
        makeTask({
          id: "i11-b",
          itemId: 11,
          pipelineRunId: "run-1",
          pipelineOrder: 1,
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        // Multi-upstream with one cleared and one live status
        makeTask({
          id: "m-b",
          itemId: 20,
          pipelineRunId: "run-multi",
          pipelineOrder: 1,
          templateId: "tpl-b",
          status: TaskStatus.COMPLETED,
        }),
        makeTask({
          id: "m-c",
          itemId: 20,
          pipelineRunId: "run-multi",
          pipelineOrder: 2,
          templateId: "tpl-c",
          dependsOnTemplateIds: ["tpl-a", "tpl-b"],
        }),
        // BLOCKED lower order does not order-block higher order without dependsOn
        makeTask({
          id: "blk-0",
          itemId: 30,
          pipelineRunId: "run-blk",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.BLOCKED,
        }),
        makeTask({
          id: "blk-1",
          itemId: 30,
          pipelineRunId: "run-blk",
          pipelineOrder: 1,
          templateId: "tpl-b",
        }),
        // PROCESSING lower order blocks higher order
        makeTask({
          id: "proc-0",
          itemId: 31,
          pipelineRunId: "run-proc",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.PROCESSING,
        }),
        makeTask({
          id: "proc-1",
          itemId: 31,
          pipelineRunId: "run-proc",
          pipelineOrder: 1,
          templateId: "tpl-b",
        }),
        // Duplicate templateId in same pipeline (first failed, second completed) + self-dep
        makeTask({
          id: "dup-a1",
          itemId: 40,
          pipelineRunId: "run-dup",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.FAILED,
        }),
        makeTask({
          id: "dup-a2",
          itemId: 40,
          pipelineRunId: "run-dup",
          pipelineOrder: 0,
          templateId: "tpl-a",
          status: TaskStatus.COMPLETED,
        }),
        makeTask({
          id: "dup-b",
          itemId: 40,
          pipelineRunId: "run-dup",
          pipelineOrder: 1,
          templateId: "tpl-b",
          dependsOnTemplateIds: ["tpl-a"],
        }),
        makeTask({
          id: "dup-self",
          itemId: 40,
          pipelineRunId: "run-dup",
          pipelineOrder: 0,
          templateId: "tpl-c",
          dependsOnTemplateIds: ["tpl-c"],
        }),
        // Empty string dependency
        makeTask({
          id: "empty-dep",
          itemId: 50,
          pipelineRunId: "run-empty",
          templateId: "",
          dependsOnTemplateIds: [""],
        }),
      ];

      const cleared: ClearedDependencies = new Map([
        [
          pipelineKey({ itemId: 2, pipelineRunId: "run-cleared" }),
          new Set(["tpl-a"]),
        ],
        [
          pipelineKey({ itemId: 20, pipelineRunId: "run-multi" }),
          new Set(["tpl-a"]),
        ],
      ]);

      const processingTasks = new Map<string, number>([["external-proc", 999]]);
      const index = buildPipelineDependencyIndex(tasks, processingTasks);

      expect(index.processingItemIds.has(999)).to.equal(true);
      expect(index.processingItemIds.has(31)).to.equal(true);
      expect(index.processingItemIds.has(10)).to.equal(false);

      for (const task of tasks) {
        expect(
          isTaskEligibleInIndex(task, index, cleared),
          `task ${task.id}`,
        ).to.equal(isTaskPipelineEligible(task, tasks, cleared));
      }

      // Specific spot checks
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "single-cleared")!,
          index,
          cleared,
        ),
      ).to.equal(true);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "single-missing")!,
          index,
          cleared,
        ),
      ).to.equal(false);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "r1-b")!,
          index,
          cleared,
        ),
      ).to.equal(false);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "r2-b")!,
          index,
          cleared,
        ),
      ).to.equal(true);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "i11-b")!,
          index,
          cleared,
        ),
      ).to.equal(true);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "m-c")!,
          index,
          cleared,
        ),
      ).to.equal(true);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "blk-1")!,
          index,
          cleared,
        ),
      ).to.equal(true);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "proc-1")!,
          index,
          cleared,
        ),
      ).to.equal(false);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "dup-b")!,
          index,
          cleared,
        ),
      ).to.equal(false);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "dup-self")!,
          index,
          cleared,
        ),
      ).to.equal(false);
      expect(
        isTaskEligibleInIndex(
          tasks.find((t) => t.id === "empty-dep")!,
          index,
          cleared,
        ),
      ).to.equal(false);

      // Unindexed task falls back cleanly to cleared dependencies
      const unindexed = makeTask({
        id: "ghost",
        itemId: 2,
        pipelineRunId: "run-cleared",
        templateId: "tpl-c",
        dependsOnTemplateIds: ["tpl-a"],
      });
      expect(isTaskEligibleInIndex(unindexed, index, cleared)).to.equal(
        isTaskPipelineEligible(unindexed, tasks, cleared),
      );
      expect(
        getPipelineGroupTasks(unindexed, index).map((t) => t.id),
      ).to.deep.equal(["single-cleared"]);

      // Unindexed tasks depending on the sole task of a single-task group
      const soloCases = [
        {
          name: "COMPLETED sole predecessor not in cleared",
          sole: makeTask({
            id: "solo-done",
            itemId: 60,
            pipelineRunId: "run-solo-done",
            pipelineOrder: 0,
            templateId: "tpl-solo",
            status: TaskStatus.COMPLETED,
          }),
          dependent: makeTask({
            id: "unindexed-after-done",
            itemId: 60,
            pipelineRunId: "run-solo-done",
            pipelineOrder: 1,
            templateId: "tpl-next",
            dependsOnTemplateIds: ["tpl-solo"],
          }),
          clearedMap: new Map() as ClearedDependencies,
          expected: true,
        },
        {
          name: "FAILED sole predecessor shadowed by cleared entry",
          sole: makeTask({
            id: "solo-fail",
            itemId: 61,
            pipelineRunId: "run-solo-fail",
            pipelineOrder: 0,
            templateId: "tpl-solo",
            status: TaskStatus.FAILED,
          }),
          dependent: makeTask({
            id: "unindexed-after-fail",
            itemId: 61,
            pipelineRunId: "run-solo-fail",
            pipelineOrder: 1,
            templateId: "tpl-next",
            dependsOnTemplateIds: ["tpl-solo"],
          }),
          clearedMap: new Map([
            [
              pipelineKey({ itemId: 61, pipelineRunId: "run-solo-fail" }),
              new Set(["tpl-solo"]),
            ],
          ]) as ClearedDependencies,
          expected: false,
        },
        {
          name: "empty templateId sole task with empty dependency string",
          sole: makeTask({
            id: "solo-empty",
            itemId: 62,
            pipelineRunId: "run-solo-empty",
            pipelineOrder: 0,
            templateId: "",
            status: TaskStatus.COMPLETED,
          }),
          dependent: makeTask({
            id: "unindexed-empty-dep",
            itemId: 62,
            pipelineRunId: "run-solo-empty",
            pipelineOrder: 1,
            templateId: "tpl-next",
            dependsOnTemplateIds: [""],
          }),
          clearedMap: new Map() as ClearedDependencies,
          expected: false,
        },
      ];
      for (const tc of soloCases) {
        const soloIndex = buildPipelineDependencyIndex([tc.sole]);
        const actual = isTaskEligibleInIndex(
          tc.dependent,
          soloIndex,
          tc.clearedMap,
        );
        const reference = isTaskPipelineEligible(
          tc.dependent,
          [tc.sole],
          tc.clearedMap,
        );
        expect(actual, tc.name).to.equal(reference);
        expect(actual, tc.name).to.equal(tc.expected);
      }
    });

    it("preserves priority, cache affinity, pipeline order, and exact pendingCount while invoking metadata check once per matching candidate", function () {
      prefs.set(`${config.prefsPrefix}.enablePromptCacheOptimization`, true);
      try {
        const base = Date.UTC(2026, 0, 1);
        const tasks = new Map<string, TaskItem>([
          [
            "p-old",
            makeTask({
              id: "p-old",
              itemId: 1,
              templateId: "tpl-b",
              status: TaskStatus.PENDING,
              createdAt: new Date(base + 10),
            }),
          ],
          [
            "p-meta",
            makeTask({
              id: "p-meta",
              itemId: 2,
              templateId: "tpl-a",
              pipelineRunId: "run-meta",
              pipelineOrder: 0,
              status: TaskStatus.PENDING,
              createdAt: new Date(base + 100),
            }),
          ],
          [
            "p-meta-2",
            makeTask({
              id: "p-meta-2",
              itemId: 3,
              templateId: "tpl-a",
              pipelineRunId: "run-meta-2",
              pipelineOrder: 0,
              status: TaskStatus.PENDING,
              createdAt: new Date(base + 50),
            }),
          ],
          [
            "prio",
            makeTask({
              id: "prio",
              itemId: 4,
              templateId: "tpl-c",
              status: TaskStatus.PRIORITY,
              createdAt: new Date(base + 200),
            }),
          ],
          [
            "busy-item-pending",
            makeTask({
              id: "busy-item-pending",
              itemId: 5,
              templateId: "tpl-a",
              status: TaskStatus.PENDING,
              createdAt: new Date(base + 1),
            }),
          ],
          [
            "blocked-step",
            makeTask({
              id: "blocked-step",
              itemId: 2,
              templateId: "tpl-b",
              pipelineRunId: "run-meta",
              pipelineOrder: 1,
              dependsOnTemplateIds: ["tpl-a"],
              status: TaskStatus.PENDING,
              createdAt: new Date(base + 101),
            }),
          ],
        ]);

        const processingTasks = new Map<string, number>([["busy-active", 5]]);
        let metaCalls = 0;
        const result = selectTaskBatch(
          tasks,
          processingTasks,
          3,
          { templateId: "tpl-a" },
          (task, index) => {
            metaCalls++;
            expect(index).to.not.equal(undefined);
            return getPipelineGroupTasks(task, index!).every((s) =>
              Boolean(s.templateId),
            );
          },
          new Map(),
        );

        // 3 slots total - 1 busy item = 2 runnable tasks selected
        expect(result.tasksToExecute.map((t) => t.id)).to.deep.equal([
          "prio",
          "p-meta-2",
        ]);
        // pendingCount still counts all 5 eligible tasks including busy itemId=5
        expect(result.pendingCount).to.equal(5);
        expect(result.progressedPipelineIds.has("run-meta-2")).to.equal(true);
        // Called once per eligible non-processing tpl-a candidate (p-meta, p-meta-2)
        expect(metaCalls).to.equal(2);

        // When all slots are full, pendingCount stays exact and no sorting/metadata calls occur
        metaCalls = 0;
        const full = selectTaskBatch(
          tasks,
          new Map([
            ["a", 5],
            ["b", 6],
            ["c", 7],
          ]),
          3,
          { templateId: "tpl-a" },
          () => {
            metaCalls++;
            return true;
          },
          new Map(),
        );
        expect(full.tasksToExecute).to.deep.equal([]);
        expect(full.pendingCount).to.equal(5);
        expect(metaCalls).to.equal(0);

        // After retrying a failed predecessor (status -> PENDING), downstream stays blocked until completed
        const retryTasks = new Map<string, TaskItem>([
          [
            "pre",
            makeTask({
              id: "pre",
              itemId: 7,
              pipelineRunId: "run-retry",
              pipelineOrder: 0,
              templateId: "tpl-a",
              status: TaskStatus.FAILED,
            }),
          ],
          [
            "post",
            makeTask({
              id: "post",
              itemId: 7,
              pipelineRunId: "run-retry",
              pipelineOrder: 1,
              templateId: "tpl-b",
              dependsOnTemplateIds: ["tpl-a"],
              status: TaskStatus.PENDING,
            }),
          ],
        ]);
        expect(
          selectTaskBatch(retryTasks, new Map(), 3, null, () => false)
            .tasksToExecute,
        ).to.deep.equal([]);

        retryTasks.get("pre")!.status = TaskStatus.PENDING;
        expect(
          selectTaskBatch(
            retryTasks,
            new Map(),
            3,
            null,
            () => false,
          ).tasksToExecute.map((t) => t.id),
        ).to.deep.equal(["pre"]);

        retryTasks.get("pre")!.status = TaskStatus.COMPLETED;
        expect(
          selectTaskBatch(
            retryTasks,
            new Map(),
            3,
            null,
            () => false,
          ).tasksToExecute.map((t) => t.id),
        ).to.deep.equal(["post"]);
      } finally {
        prefs.delete(`${config.prefsPrefix}.enablePromptCacheOptimization`);
      }
    });

    it("stays consistent after clearing completed tasks and restarting from storage", async function () {
      const manager = createQueue();
      const paper = addPaper(501);
      const [a, b] = await manager.addTemplatePipeline(
        paper,
        [
          { templateId: "tpl-a" },
          { templateId: "tpl-b", dependsOnTemplateIds: ["tpl-a"] },
        ],
        { pipelineRunId: "restart-run" },
      );
      manager.getTask(a)!.status = TaskStatus.COMPLETED;
      await manager.clearCompleted([a]);
      manager.stop();

      const restored = createQueue();
      const selected = selectTaskBatch(
        restored.tasks,
        new Map(),
        3,
        null,
        () => false,
        (restored as unknown as { storage: { cleared: ClearedDependencies } })
          .storage.cleared,
      );
      expect(selected.tasksToExecute.map((t) => t.id)).to.deep.equal([b]);
      expect(selected.pendingCount).to.equal(1);
      restored.stop();
    });
  });
});
