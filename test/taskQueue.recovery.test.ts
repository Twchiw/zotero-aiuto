import { expect } from "chai";
import { config } from "../package.json";
import LLMService from "../src/modules/llmService";
import {
  TaskQueueManager,
  TaskStatus,
  type TaskItem,
} from "../src/modules/taskQueue";
import { RunCheckpointStore } from "../src/modules/templates/templateRecovery";
import { TemplateStore } from "../src/modules/templates/templateStore";
import type { ProcessingTemplate } from "../src/modules/templates/types";

type QueueInternal = Omit<TaskQueueManager, never> & {
  tasks: Map<string, TaskItem>;
  executeNextBatch(): Promise<void>;
  executeTask(id: string): Promise<boolean>;
  saveToStorage(): Promise<void>;
};

function createQueueInstance(): QueueInternal {
  const QueueCtor = TaskQueueManager as unknown as new () => QueueInternal;
  const instance = new QueueCtor();
  instance.stop();
  instance.start = () => {};
  return instance;
}

describe("TaskQueue partial recovery, cross-restart checkpoints, and ABORTED resume (#19)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevIOUtils: unknown;
  let prevPathUtils: unknown;
  let origGetTemplate: typeof TemplateStore.getTemplate;
  let origGenerate: typeof LLMService.generate;

  let files: Map<string, string>;
  let prefs: Map<string, unknown>;
  let itemsById: Map<number, Record<string, unknown>>;
  let failWritePattern: RegExp | null;
  let nextNoteId: number;

  const normalizePath = (p: string) =>
    p.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  const joinPath = (...parts: string[]) =>
    normalizePath(parts.filter(Boolean).join("/"));

  function makePaper(id: number, title: string) {
    const noteIds: number[] = [];
    const fields: Record<string, string> = {
      title,
      shortTitle: "",
      abstractNote: "Abstract",
      DOI: "",
      date: "2026",
      extra: "",
    };
    const paper = {
      id,
      key: `KEY${id}`,
      libraryID: 1,
      itemTypeID: 1,
      deleted: false,
      dateModified: "2027-01-01T00:00:00Z",
      fields,
      noteIds,
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      isEditable: () => true,
      getField: (name: string) => fields[name] ?? "",
      setField: (name: string, value: string) => {
        fields[name] = value;
      },
      getCreators: () => [],
      getTags: () => [],
      getCollections: () => [],
      getNotes: () => [...noteIds],
      getAttachments: () => [],
      saveTx: async () => {},
    };
    itemsById.set(id, paper);
    return paper;
  }

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevIOUtils = globals.IOUtils;
    prevPathUtils = globals.PathUtils;
    origGetTemplate = TemplateStore.getTemplate;
    origGenerate = LLMService.generate;

    files = new Map();
    prefs = new Map([[`${config.prefsPrefix}.maxRetries`, "0"]]);
    itemsById = new Map();
    failWritePattern = null;
    nextNoteId = 900;
    RunCheckpointStore.resetMemoryForTests();

    class FakeNote {
      id = nextNoteId++;
      key = `N${this.id}`;
      libraryID = 1;
      parentID = 0;
      deleted = false;
      dateModified = new Date().toISOString();
      html = "";
      tags: Array<{ tag: string; type: number }> = [];
      constructor(_type: string) {}
      isNote() {
        return true;
      }
      isAttachment() {
        return false;
      }
      getNote() {
        return this.html;
      }
      setNote(html: string) {
        this.html = html;
      }
      getTags() {
        return [...this.tags];
      }
      addTag(tag: string) {
        if (!this.tags.some((t) => t.tag === tag)) {
          this.tags.push({ tag, type: 0 });
        }
      }
      removeTag(tag: string) {
        this.tags = this.tags.filter((t) => t.tag !== tag);
      }
      async saveTx() {
        itemsById.set(this.id, this as unknown as Record<string, unknown>);
        const parent = itemsById.get(this.parentID) as
          { noteIds?: number[] } | undefined;
        if (parent?.noteIds && !parent.noteIds.includes(this.id)) {
          parent.noteIds.push(this.id);
        }
      }
    }

    globals.PathUtils = {
      join: joinPath,
      normalize: normalizePath,
      tempDir: "/tmp",
    };
    globals.IOUtils = {
      makeDirectory: async () => {},
      exists: async (p: string) => {
        const n = normalizePath(p);
        if (files.has(n)) return true;
        const prefix = `${n}/`;
        for (const k of files.keys()) {
          if (k.startsWith(prefix)) return true;
        }
        return false;
      },
      readUTF8: async (p: string) => {
        const n = normalizePath(p);
        if (!files.has(n)) throw new Error(`ENOENT ${n}`);
        return files.get(n)!;
      },
      writeUTF8: async (
        p: string,
        data: string,
        opts?: { tmpPath?: string; flush?: boolean },
      ) => {
        const n = normalizePath(p);
        if (failWritePattern && failWritePattern.test(n)) {
          throw new Error(`disk fail ${n}`);
        }
        if (opts?.tmpPath) {
          files.set(normalizePath(opts.tmpPath), data);
          files.delete(normalizePath(opts.tmpPath));
        }
        files.set(n, data);
      },
      move: async (src: string, dest: string) => {
        const s = normalizePath(src);
        const d = normalizePath(dest);
        if (failWritePattern && failWritePattern.test(d)) {
          throw new Error(`disk move fail ${d}`);
        }
        files.set(d, files.get(s)!);
        files.delete(s);
      },
      remove: async (p: string) => {
        files.delete(normalizePath(p));
      },
      getChildren: async (dir: string) => {
        const prefix = `${normalizePath(dir)}/`;
        return Array.from(files.keys()).filter(
          (k) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"),
        );
      },
      stat: async (p: string) => {
        const data = files.get(normalizePath(p));
        if (data === undefined) throw new Error("ENOENT");
        return { type: "regular", size: Buffer.byteLength(data, "utf8") };
      },
    };
    globals.Zotero = {
      locale: "zh-CN",
      Item: FakeNote,
      DataDirectory: { dir: "/zotero-data" },
      Prefs: {
        get: (k: string) => prefs.get(k),
        set: (k: string, v: unknown) => prefs.set(k, v),
        clear: (k: string) => prefs.delete(k),
      },
      Libraries: { isEditable: () => true },
      Items: {
        getAsync: async (id: number) => itemsById.get(id) ?? false,
        get: (id: number) => itemsById.get(id) ?? false,
      },
      Collections: { get: () => false },
    };
  });

  afterEach(function () {
    globals.Zotero = prevZotero;
    globals.IOUtils = prevIOUtils;
    globals.PathUtils = prevPathUtils;
    TemplateStore.getTemplate = origGetTemplate;
    LLMService.generate = origGenerate;
    RunCheckpointStore.resetMemoryForTests();
  });

  function makeMultiOutputTemplate(id: string): ProcessingTemplate {
    return {
      id,
      name: "Multi Output",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "Summarize",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Summarize {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[Note] {{title}}",
          writeMode: "append",
          contentSource: "merged",
        },
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "/out",
          fileNameTemplate: "{{title}}.md",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
    };
  }

  it("persists recovery across restart, prunes orphan checkpoints, and resumes without duplicating note A or LLM", async function () {
    const tpl = makeMultiOutputTemplate("tpl-restart");
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);
    const paper = makePaper(1, "PaperOne");

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: `RESULT_${llmCalls}`, model: "m1", providerId: "test" };
    };

    const manager1 = createQueueInstance();
    await manager1.initializeStorage();
    failWritePattern = /\/out\/PaperOne\.md$/;

    const taskId = await manager1.addTemplateTask(
      paper as unknown as Zotero.Item,
      tpl.id,
    );
    manager1.stop();
    await manager1.executeTask(taskId);

    const failedTask = manager1.getTask(taskId)!;
    expect(failedTask.status).to.equal(TaskStatus.FAILED);
    expect(manager1.hasPartialRecovery(failedTask)).to.equal(true);
    expect(manager1.canRetryTask(taskId)).to.equal(true);
    expect(manager1.canResumeTask(taskId)).to.equal(true);
    expect(failedTask.recovery?.completedStepIds).to.deep.equal(["s1"]);
    expect(failedTask.recovery?.committedActions).to.have.length(1);
    expect(failedTask.recovery?.failedActionKey).to.be.a("string");
    const runId = failedTask.recovery!.runId;
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${runId}.json`),
    ).to.equal(true);

    // Plant an orphan checkpoint file before simulating Zotero restart
    files.set(
      "/zotero-data/zotero-aiuto-run-checkpoints/orphan-stale.json",
      JSON.stringify({ runId: "orphan-stale" }),
    );
    manager1.shutdown();

    // Simulate restart with a brand new TaskQueueManager instance
    RunCheckpointStore.resetMemoryForTests();
    const manager2 = createQueueInstance();
    await manager2.initializeStorage();

    expect(
      files.has("/zotero-data/zotero-aiuto-run-checkpoints/orphan-stale.json"),
    ).to.equal(false);
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${runId}.json`),
    ).to.equal(true);

    const restoredTask = manager2.getTask(taskId)!;
    expect(restoredTask.status).to.equal(TaskStatus.FAILED);
    expect(restoredTask.recovery?.runId).to.equal(runId);

    // Default retryTask() (and setTaskPriority on failed) chooses safe resumeFailed
    failWritePattern = null;
    await manager2.setTaskPriority(taskId, true);
    manager2.stop();
    expect(restoredTask.retryMode).to.equal("resumeFailed");
    await manager2.executeTask(taskId);

    expect(restoredTask.status).to.equal(TaskStatus.COMPLETED);
    expect(restoredTask.recovery).to.equal(undefined);
    expect(llmCalls).to.equal(1); // Reused checkpoint across restart!
    const note = itemsById.get(paper.noteIds[0]) as { getNote: () => string };
    expect(note.getNote().match(/RESULT_1/g)?.length).to.equal(1);
    expect(files.get("/out/PaperOne.md")).to.equal("RESULT_1");
    expect(restoredTask.outputs).to.have.length(2);
    // Checkpoint file cleaned up upon completion
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${runId}.json`),
    ).to.equal(false);
    manager2.shutdown();
  });

  it("supports explicit restart mode and cleans old checkpoint, removeTask, and clearAll", async function () {
    const tpl = makeMultiOutputTemplate("tpl-restart-mode");
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);
    const paper = makePaper(2, "PaperTwo");

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: `GEN_${llmCalls}`, model: "m1", providerId: "test" };
    };

    const manager = createQueueInstance();
    await manager.initializeStorage();
    failWritePattern = /\/out\/PaperTwo\.md$/;

    const taskId = await manager.addTemplateTask(
      paper as unknown as Zotero.Item,
      tpl.id,
    );
    manager.stop();
    await manager.executeTask(taskId);
    const oldRunId = manager.getTask(taskId)!.recovery!.runId;

    // Explicit restart clears recovery and old checkpoint, and re-runs LLM
    failWritePattern = null;
    await manager.retryTask(taskId, { mode: "restart" });
    manager.stop();
    expect(manager.getTask(taskId)!.recovery).to.equal(undefined);
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${oldRunId}.json`),
    ).to.equal(false);

    await manager.executeTask(taskId);
    expect(manager.getTask(taskId)!.status).to.equal(TaskStatus.COMPLETED);
    expect(llmCalls).to.equal(2);

    // Check removeTask & clearAll clean checkpoints for failed tasks
    failWritePattern = /\/out\/PaperThree\.md$/;
    const paper3 = makePaper(3, "PaperThree");
    const t3 = await manager.addTemplateTask(
      paper3 as unknown as Zotero.Item,
      tpl.id,
    );
    manager.stop();
    await manager.executeTask(t3);
    const run3 = manager.getTask(t3)!.recovery!.runId;
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${run3}.json`),
    ).to.equal(true);
    await manager.removeTask(t3);
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${run3}.json`),
    ).to.equal(false);

    failWritePattern = /\/out\/PaperFour\.md$/;
    const paper4 = makePaper(4, "PaperFour");
    const t4 = await manager.addTemplateTask(
      paper4 as unknown as Zotero.Item,
      tpl.id,
    );
    manager.stop();
    await manager.executeTask(t4);
    const run4 = manager.getTask(t4)!.recovery!.runId;
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${run4}.json`),
    ).to.equal(true);
    await manager.clearAll();
    expect(
      files.has(`/zotero-data/zotero-aiuto-run-checkpoints/${run4}.json`),
    ).to.equal(false);
    manager.shutdown();
  });

  it("recovers mid-run ABORTED task via explicit resumeFailed while keeping canRetryTask false (#21)", async function () {
    const tpl = makeMultiOutputTemplate("tpl-abort-resume");
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);
    const paper = makePaper(5, "PaperAbort");

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: "ABORT_BODY", model: "m1", providerId: "test" };
    };

    const manager = createQueueInstance();
    await manager.initializeStorage();
    const taskId = await manager.addTemplateTask(
      paper as unknown as Zotero.Item,
      tpl.id,
    );
    manager.stop();

    // Abort right after Note A commits and before Markdown B executes
    const origSave = manager["saveToStorage"].bind(manager);
    let abortedOnce = false;
    manager["saveToStorage"] = async () => {
      await origSave();
      const cur = manager.getTask(taskId);
      if (
        !abortedOnce &&
        cur?.status === TaskStatus.PROCESSING &&
        cur.recovery?.committedActions.length === 1
      ) {
        abortedOnce = true;
        await manager.abortTask(taskId);
      }
    };

    await manager.executeTask(taskId);
    manager["saveToStorage"] = origSave;

    const abortedTask = manager.getTask(taskId)!;
    expect(abortedTask.status).to.equal(TaskStatus.ABORTED);
    expect(manager.hasPartialRecovery(abortedTask)).to.equal(true);
    // #21 invariant: canRetryTask stays false for ABORTED
    expect(manager.canRetryTask(taskId)).to.equal(false);
    expect(manager.canResumeTask(taskId)).to.equal(true);
    expect(files.has("/out/PaperAbort.md")).to.equal(false);

    // Calling retryTask without explicit mode does nothing for ABORTED
    await manager.retryTask(taskId);
    expect(manager.getTask(taskId)!.status).to.equal(TaskStatus.ABORTED);

    // Explicit resumeFailed resumes ABORTED task, reuses checkpoint, skips note A, writes markdown B
    await manager.retryTask(taskId, { mode: "resumeFailed" });
    manager.stop();
    await manager.executeTask(taskId);

    expect(manager.getTask(taskId)!.status).to.equal(TaskStatus.COMPLETED);
    expect(llmCalls).to.equal(1);
    const note = itemsById.get(paper.noteIds[0]) as { getNote: () => string };
    expect(note.getNote().match(/ABORT_BODY/g)?.length).to.equal(1);
    expect(files.get("/out/PaperAbort.md")).to.equal("ABORT_BODY");
    manager.shutdown();
  });

  it("preserves recovery when a PROCESSING task is interrupted by process crash", async function () {
    const tpl = makeMultiOutputTemplate("tpl-crash");
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);
    const paper = makePaper(6, "PaperCrash");

    // Seed persisted snapshot where task crashed mid-PROCESSING after committing Note A
    const existingNote = new (
      globals.Zotero as { Item: new (t: string) => any }
    ).Item("note");
    existingNote.parentID = paper.id;
    existingNote.setNote("<h1>[Note] PaperCrash</h1>\n<p>CRASH_BODY</p>");
    existingNote.addTag("AI-Template:tpl-crash");
    await existingNote.saveTx();

    const { buildTemplateActionKey, sha256Hex } =
      await import("../src/modules/templates/templateRecovery");
    const noteKey = buildTemplateActionKey("", 0, tpl.finalActions[0]);
    const fp = await sha256Hex(existingNote.getNote());
    const runId = "run-crashed-6";
    const { computeTemplateInputVersion } =
      await import("../src/modules/templates/templateRecovery");
    const inputVersion = await computeTemplateInputVersion(
      tpl,
      paper as unknown as Zotero.Item,
    );

    await RunCheckpointStore.save({
      runId,
      templateId: tpl.id,
      itemId: paper.id,
      inputVersion,
      updatedAt: "2027-01-02T00:00:00Z",
      completedStepIds: ["s1"],
      stepOutputs: { s1: "CRASH_BODY" },
      mergedOutput: "CRASH_BODY",
    });

    const taskId = `template-task-${paper.id}-${tpl.id}`;
    files.set(
      "/zotero-data/zotero-aiuto-task-queue.json",
      JSON.stringify({
        savedAt: "2027-01-02T00:00:00Z",
        tasks: [
          {
            id: taskId,
            itemId: paper.id,
            title: "PaperCrash",
            status: TaskStatus.PROCESSING,
            progress: 90,
            createdAt: "2027-01-02T00:00:00Z",
            retryCount: 0,
            maxRetries: 0,
            taskType: "template",
            templateId: tpl.id,
            templateName: tpl.name,
            committedActions: ["writeNote"],
            outputs: [
              {
                outcome: "added",
                target: `笔记 · ${existingNote.id}`,
                itemId: existingNote.id,
              },
            ],
            recovery: {
              runId,
              templateId: tpl.id,
              inputVersion,
              completedStepIds: ["s1"],
              committedActions: [
                {
                  runId,
                  actionKey: noteKey,
                  scopeId: "",
                  actionType: "writeNote",
                  writeMode: "append",
                  status: "completed",
                  committedAt: "2027-01-02T00:00:00Z",
                  target: {
                    kind: "note",
                    noteId: existingNote.id,
                    title: "[Note] PaperCrash",
                  },
                  targetFingerprint: fp,
                  writtenPreview: existingNote.getNote(),
                },
              ],
            },
          },
        ],
      }),
    );

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: "SHOULD_NOT_CALL", model: "m1", providerId: "test" };
    };

    const manager = createQueueInstance();
    await manager.initializeStorage();
    const task = manager.getTask(taskId)!;
    expect(task.status).to.equal(TaskStatus.FAILED);
    expect(task.recovery?.runId).to.equal(runId);
    expect(task.recovery?.failedReason).to.be.a("string");

    await manager.retryTask(taskId);
    manager.stop();
    await manager.executeTask(taskId);

    expect(task.status).to.equal(TaskStatus.COMPLETED);
    expect(llmCalls).to.equal(0);
    expect(existingNote.getNote().match(/CRASH_BODY/g)?.length).to.equal(1);
    expect(files.get("/out/PaperCrash.md")).to.equal("CRASH_BODY");
    manager.shutdown();
  });
});
