import { expect } from "chai";
import { config } from "../../package.json";
import {
  INCOMPLETE_NOTE_TAG,
  inspectZoteroAiutoNote,
} from "../../src/modules/aiNoteClassifier";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import { LLMRequestAbortError } from "../../src/modules/llmproviders/shared/requestAbort";
import LLMService from "../../src/modules/llmService";
import type {
  CommittedActionRecord,
  TaskRunRecoveryState,
} from "../../src/modules/taskQueueTypes";
import { writeItemFieldMappings } from "../../src/modules/templates/itemFieldService";
import {
  resolveRecoveryTargetDrift,
  type RecoveryDriftChoice,
  type RecoveryDriftRequest,
} from "../../src/modules/templates/recoveryDiffSheet";
import { executeActionList } from "../../src/modules/templates/templateActionRunner";
import { buildItemContext } from "../../src/modules/templates/templateContext";
import { executeTemplate } from "../../src/modules/templates/templateEngine";
import { getString } from "../../src/utils/locale";
import {
  buildRestartImpactLines,
  buildTemplateActionKey,
  computeTemplateInputVersion,
  RunCheckpointStore,
  sha256Hex,
  verifyCommittedActionTarget,
} from "../../src/modules/templates/templateRecovery";
import { evaluateTemplateExecution } from "../../src/modules/templates/templateRunPolicy";
import { buildEmptyContextSnapshot } from "../../src/modules/templates/templateRenderer";
import { TemplateStore } from "../../src/modules/templates/templateStore";
import {
  getTemplateNoteTag,
  type ProcessingTemplate,
  type TemplateAction,
} from "../../src/modules/templates/types";

interface FakeNote {
  id: number;
  libraryID: number;
  parentID: number;
  deleted: boolean;
  dateModified: string;
  html: string;
  tags: Array<{ tag: string; type: number }>;
  isNote: () => boolean;
  isAttachment: () => boolean;
  getNote: () => string;
  setNote: (html: string) => void;
  getTags: () => Array<{ tag: string; type: number }>;
  addTag: (tag: string) => void;
  removeTag: (tag: string) => boolean;
  setTags: (tags: Array<{ tag: string; type?: number }>) => void;
  saveTx: () => Promise<void>;
}

interface FakeAttachment {
  id: number;
  key: string;
  libraryID: number;
  parentID: number;
  deleted: boolean;
  dateModified: string;
  attachmentLinkMode: number;
  attachmentFilename: string;
  attachmentContentType: string;
  filePath: string;
  tags: Array<{ tag: string; type: number }>;
  isAttachment: () => boolean;
  isNote: () => boolean;
  getFilePathAsync: () => Promise<string>;
  getField: (field: string) => string;
  getTags: () => Array<{ tag: string; type: number }>;
  addTag: (tag: string) => void;
  removeTag: (tag: string) => boolean;
  saveTx: () => Promise<void>;
}

interface FakeRegularItem {
  id: number;
  key: string;
  libraryID: number;
  itemTypeID: number;
  deleted: boolean;
  dateModified: string;
  fields: Record<string, string>;
  tags: Array<{ tag: string; type: number }>;
  collections: number[];
  noteIds: number[];
  attachmentIds: number[];
  isRegularItem: () => boolean;
  isNote: () => boolean;
  isAttachment: () => boolean;
  isEditable: () => boolean;
  getField: (field: string) => string;
  setField: (field: string, value: string) => void;
  getCreators: () => Array<{ firstName?: string; lastName?: string }>;
  getTags: () => Array<{ tag: string; type: number }>;
  hasTag: (tag: string) => boolean;
  addTag: (tag: string, type?: number) => void;
  removeTag: (tag: string) => void;
  setTags: (tags: Array<{ tag: string; type?: number }>) => void;
  getCollections: () => number[];
  addToCollection: (id: number) => void;
  removeFromCollection: (id: number) => void;
  setCollections: (ids: number[]) => void;
  getNotes: () => number[];
  getAttachments: () => number[];
  save: () => Promise<void>;
  saveTx: () => Promise<void>;
}

function createHarness() {
  const files = new Map<string, string>();
  const dirs = new Set<string>(["/tmp", "/vault", "/data"]);
  const itemsById = new Map<
    number,
    FakeNote | FakeAttachment | FakeRegularItem
  >();
  const collectionsById = new Map<
    number,
    { id: number; name: string; parentID: number | false; libraryID: number }
  >([
    [10, { id: 10, name: "ML", parentID: false, libraryID: 1 }],
    [11, { id: 11, name: "Systems", parentID: false, libraryID: 1 }],
  ]);
  const prefs = new Map<string, unknown>();
  let nextId = 500;
  let nextAttId = 700;

  const normalizePath = (p: string) =>
    p.replace(/\/+/g, "/").replace(/\/$/, "") || "/";
  const joinPath = (...parts: string[]) =>
    normalizePath(parts.filter(Boolean).join("/"));

  class FakeZoteroItem {
    id = 0;
    key = "";
    libraryID = 1;
    parentID = 0;
    deleted = false;
    dateModified = new Date().toISOString();
    html = "";
    tags: Array<{ tag: string; type: number }> = [];
    constructor(_type: string) {
      this.id = nextId++;
      this.key = `NOTE${this.id}`;
    }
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
      this.dateModified = new Date().toISOString();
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
      const idx = this.tags.findIndex((t) => t.tag === tag);
      if (idx >= 0) {
        this.tags.splice(idx, 1);
        return true;
      }
      return false;
    }
    setTags(next: Array<{ tag: string; type?: number }>) {
      this.tags = next.map((t) => ({ tag: t.tag, type: t.type ?? 0 }));
    }
    async saveTx() {
      const self = this as unknown as FakeNote;
      itemsById.set(this.id, self);
      const parent = itemsById.get(this.parentID) as
        FakeRegularItem | undefined;
      if (parent && "noteIds" in parent && !parent.noteIds.includes(this.id)) {
        parent.noteIds.push(this.id);
      }
    }
  }

  function createPaper(
    id = 100,
    fields: Record<string, string> = {},
  ): FakeRegularItem {
    const paper: FakeRegularItem = {
      id,
      key: `ITEM${id}`,
      libraryID: 1,
      itemTypeID: 1,
      deleted: false,
      dateModified: "2027-01-01T00:00:00.000Z",
      fields: {
        title: "Recovery Test Paper",
        shortTitle: "Initial",
        abstractNote: "Paper abstract",
        DOI: "10.1000/test",
        date: "2026",
        extra: "",
        ...fields,
      },
      tags: [],
      collections: [],
      noteIds: [],
      attachmentIds: [],
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      isEditable: () => true,
      getField(field: string) {
        return this.fields[field] ?? "";
      },
      setField(field: string, value: string) {
        this.fields[field] = value;
      },
      getCreators: () => [{ firstName: "Ada", lastName: "Lovelace" }],
      getTags() {
        return [...this.tags];
      },
      hasTag(tag: string) {
        return this.tags.some((t) => t.tag === tag);
      },
      addTag(tag: string, type = 0) {
        if (!this.tags.some((t) => t.tag === tag)) {
          this.tags.push({ tag, type });
        }
      },
      removeTag(tag: string) {
        this.tags = this.tags.filter((t) => t.tag !== tag);
      },
      setTags(next: Array<{ tag: string; type?: number }>) {
        this.tags = next.map((t) => ({ tag: t.tag, type: t.type ?? 0 }));
      },
      getCollections() {
        return [...this.collections];
      },
      addToCollection(colId: number) {
        if (!this.collections.includes(colId)) this.collections.push(colId);
      },
      removeFromCollection(colId: number) {
        this.collections = this.collections.filter((c) => c !== colId);
      },
      setCollections(ids: number[]) {
        this.collections = [...ids];
      },
      getNotes() {
        return [...this.noteIds];
      },
      getAttachments() {
        return [...this.attachmentIds];
      },
      async save() {
        this.dateModified = new Date().toISOString();
      },
      async saveTx() {
        this.dateModified = new Date().toISOString();
      },
    };
    itemsById.set(id, paper);
    return paper;
  }

  let failWritePathPattern: RegExp | null = null;
  const writeHistory: string[] = [];

  const ioUtils = {
    async makeDirectory(dir: string) {
      dirs.add(normalizePath(dir));
    },
    async exists(target: string) {
      const n = normalizePath(target);
      return files.has(n) || dirs.has(n);
    },
    async readUTF8(target: string) {
      const n = normalizePath(target);
      if (!files.has(n)) throw new Error(`ENOENT: ${n}`);
      return files.get(n)!;
    },
    async writeUTF8(
      target: string,
      data: string,
      options?: { tmpPath?: string; flush?: boolean },
    ) {
      const n = normalizePath(target);
      if (failWritePathPattern && failWritePathPattern.test(n)) {
        throw new Error(`Simulated disk write failure: ${n}`);
      }
      if (options?.tmpPath) {
        files.set(normalizePath(options.tmpPath), data);
        files.delete(normalizePath(options.tmpPath));
      }
      files.set(n, data);
      writeHistory.push(n);
    },
    async move(src: string, dest: string) {
      const s = normalizePath(src);
      const d = normalizePath(dest);
      if (failWritePathPattern && failWritePathPattern.test(d)) {
        throw new Error(`Simulated disk move failure: ${d}`);
      }
      const data = files.get(s);
      if (data === undefined) throw new Error(`ENOENT: ${s}`);
      files.set(d, data);
      files.delete(s);
      writeHistory.push(d);
    },
    async remove(target: string) {
      const n = normalizePath(target);
      files.delete(n);
      dirs.delete(n);
    },
    async getChildren(dir: string) {
      const prefix = `${normalizePath(dir)}/`;
      const out: string[] = [];
      for (const key of files.keys()) {
        if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/")) {
          out.push(key);
        }
      }
      return out;
    },
    async stat(target: string) {
      const n = normalizePath(target);
      if (!files.has(n)) throw new Error(`ENOENT: ${n}`);
      return {
        type: "regular",
        size: Buffer.byteLength(files.get(n)!, "utf8"),
        lastModified: 1700000000000,
      };
    },
  };

  const zoteroMock = {
    locale: "zh-CN",
    Item: FakeZoteroItem,
    DataDirectory: { dir: "/data" },
    Prefs: {
      get: (key: string) => prefs.get(key),
      set: (key: string, value: unknown) => prefs.set(key, value),
      clear: (key: string) => prefs.delete(key),
    },
    Libraries: {
      isEditable: () => true,
    },
    DB: {
      executeTransaction: async <T>(fn: () => Promise<T>) => fn(),
    },
    Items: {
      getAsync: async (id: number) => itemsById.get(id) ?? false,
      get: (id: number) => itemsById.get(id) ?? false,
    },
    Tags: {
      getAll: async () => [],
    },
    Collections: {
      get: (id: number) => collectionsById.get(id) ?? false,
      getByLibrary: () => Array.from(collectionsById.values()),
    },
    Attachments: {
      LINK_MODE_IMPORTED_FILE: 0,
      LINK_MODE_LINKED_FILE: 2,
      importFromFile: async (opts: {
        file: string;
        parentItemID: number;
        title: string;
        contentType: string;
      }) => {
        const id = nextAttId++;
        const storedPath = joinPath("/data/storage", `ATT${id}`, opts.title);
        const content = await ioUtils.readUTF8(opts.file);
        await ioUtils.writeUTF8(storedPath, content);
        const att: FakeAttachment = {
          id,
          key: `ATT${id}`,
          libraryID: 1,
          parentID: opts.parentItemID,
          deleted: false,
          dateModified: new Date().toISOString(),
          attachmentLinkMode: 0,
          attachmentFilename: opts.title,
          attachmentContentType: opts.contentType,
          filePath: storedPath,
          tags: [],
          isAttachment: () => true,
          isNote: () => false,
          getFilePathAsync: async () => storedPath,
          getField: (f: string) => (f === "title" ? opts.title : ""),
          getTags() {
            return [...this.tags];
          },
          addTag(tag: string) {
            if (!this.tags.some((t) => t.tag === tag)) {
              this.tags.push({ tag, type: 0 });
            }
          },
          removeTag(tag: string) {
            const idx = this.tags.findIndex((t) => t.tag === tag);
            if (idx >= 0) {
              this.tags.splice(idx, 1);
              return true;
            }
            return false;
          },
          async saveTx() {},
        };
        itemsById.set(id, att);
        const parent = itemsById.get(opts.parentItemID) as
          FakeRegularItem | undefined;
        if (parent && "attachmentIds" in parent) {
          parent.attachmentIds.push(id);
        }
        return att;
      },
    },
  };

  return {
    files,
    itemsById,
    prefs,
    writeHistory,
    ioUtils,
    pathUtils: {
      join: joinPath,
      normalize: normalizePath,
      tempDir: "/tmp",
    },
    zoteroMock,
    createPaper,
    setFailWritePattern(re: RegExp | null) {
      failWritePathPattern = re;
    },
    getNotesOf(paper: FakeRegularItem): FakeNote[] {
      return paper.noteIds
        .map((id) => itemsById.get(id) as FakeNote | undefined)
        .filter((n): n is FakeNote => Boolean(n && !n.deleted));
    },
    getAttachmentsOf(paper: FakeRegularItem): FakeAttachment[] {
      return paper.attachmentIds
        .map((id) => itemsById.get(id) as FakeAttachment | undefined)
        .filter((a): a is FakeAttachment => Boolean(a && !a.deleted));
    },
  };
}

function makeTemplate(
  id: string,
  finalActions: TemplateAction[],
  extra?: Partial<ProcessingTemplate>,
): ProcessingTemplate {
  return {
    id,
    name: `Template ${id}`,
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
        name: "Step 1",
        mode: "single",
        includeInMergedOutput: true,
        promptTemplate: "Summarize {{title}}",
      },
    ],
    finalActions,
    ...extra,
  };
}

describe("Issue #19 partial output recovery", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevIOUtils: unknown;
  let prevPathUtils: unknown;
  let origGenerate: typeof LLMService.generate;
  let origChat: typeof LLMService.chat;
  let origGetTemplate: typeof TemplateStore.getTemplate;
  let origGetPreferred: typeof ContentExtractor.getPreferredAnalyzableAttachments;

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevIOUtils = globals.IOUtils;
    prevPathUtils = globals.PathUtils;
    origGenerate = LLMService.generate;
    origChat = LLMService.chat;
    origGetTemplate = TemplateStore.getTemplate;
    origGetPreferred = ContentExtractor.getPreferredAnalyzableAttachments;
    RunCheckpointStore.resetMemoryForTests();
  });

  afterEach(function () {
    globals.Zotero = prevZotero;
    globals.IOUtils = prevIOUtils;
    globals.PathUtils = prevPathUtils;
    LLMService.generate = origGenerate;
    LLMService.chat = origChat;
    TemplateStore.getTemplate = origGetTemplate;
    ContentExtractor.getPreferredAnalyzableAttachments = origGetPreferred;
    RunCheckpointStore.resetMemoryForTests();
  });

  function install(h: ReturnType<typeof createHarness>) {
    globals.Zotero = h.zoteroMock;
    globals.IOUtils = h.ioUtils;
    globals.PathUtils = h.pathUtils;
  }

  it("resumes failed multi-output template without duplicating append note or repeating LLM call", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper();

    // Seed an existing note so writeNote(append) really appends
    const existing = new h.zoteroMock.Item("note") as unknown as FakeNote;
    existing.parentID = paper.id;
    existing.setNote("<h1>[AI] Recovery Test Paper</h1>\n<p>Existing note</p>");
    existing.addTag(getTemplateNoteTag("tpl-multi"));
    await existing.saveTx();
    const { recordRevision } =
      await import("../../src/modules/templates/artifactProtection");
    await recordRevision(
      existing as unknown as Zotero.Item,
      existing.getNote(),
    );

    const template = makeTemplate("tpl-multi", [
      {
        type: "writeNote",
        titleTemplate: "[AI] {{title}}",
        writeMode: "append",
        contentSource: "merged",
      },
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "{{title}}.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ]);
    TemplateStore.getTemplate = (id) => (id === template.id ? template : null);

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return {
        text: "UNIQUE_RUN_OUTPUT_A",
        model: "test-model",
        providerId: "test",
      };
    };

    let recovery: TaskRunRecoveryState | undefined;
    const onRecoveryStateChange = async (next: TaskRunRecoveryState) => {
      recovery = next;
    };
    const onActionCommitted = async (
      _action: unknown,
      record?: CommittedActionRecord,
    ) => {
      if (record && recovery) {
        const idx = recovery.committedActions.findIndex(
          (r) => r.actionKey === record.actionKey,
        );
        if (idx >= 0) recovery.committedActions[idx] = record;
        else recovery.committedActions.push(record);
      }
    };

    // Run 1: writeNote(append) succeeds, writeMarkdown fails
    h.setFailWritePattern(/\/vault\/Recovery Test Paper\.md$/);
    let err1: unknown;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item, {
        runId: "run-multi-1",
        onRecoveryStateChange,
        onActionCommitted,
      });
    } catch (e) {
      err1 = e;
    }
    expect(err1).to.be.instanceOf(Error);
    expect(llmCalls).to.equal(1);
    expect(recovery?.completedStepIds).to.deep.equal(["s1"]);
    expect(recovery?.committedActions).to.have.length(1);
    expect(recovery?.committedActions[0].actionType).to.equal("writeNote");
    expect(recovery?.committedActions[0].targetFingerprint).to.be.a("string");
    expect(existing.getNote().match(/UNIQUE_RUN_OUTPUT_A/g)?.length).to.equal(
      1,
    );
    expect(await RunCheckpointStore.load("run-multi-1")).to.not.equal(null);

    // Run 2 (resumeFailed): reuses checkpoint (0 LLM calls), skips note A, writes markdown B
    h.setFailWritePattern(null);
    const res2 = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        runId: "run-multi-1",
        recoveryMode: "resumeFailed",
        recovery,
        onRecoveryStateChange,
        onActionCommitted,
      },
    );
    expect(res2.status).to.equal("completed");
    expect(res2.resumed).to.equal(true);
    expect(llmCalls).to.equal(1);
    // Note A must still have only ONE copy of UNIQUE_RUN_OUTPUT_A
    expect(existing.getNote().match(/UNIQUE_RUN_OUTPUT_A/g)?.length).to.equal(
      1,
    );
    expect(h.files.get("/vault/Recovery Test Paper.md")).to.equal(
      "UNIQUE_RUN_OUTPUT_A",
    );
    // Checkpoint is cleaned up upon completion
    expect(await RunCheckpointStore.load("run-multi-1")).to.equal(null);
  });

  it("prevents duplicate createNew files for localFolder and attachment writeMarkdown on resume", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper();

    const template = makeTemplate("tpl-md-create", [
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "LocalDoc.md",
        writeMode: "createNew",
        contentSource: "merged",
      },
      {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "AttachedDoc.md",
        writeMode: "createNew",
        contentSource: "merged",
      },
      {
        type: "writeField",
        targetType: "standardField",
        fieldName: "shortTitle",
        writeMode: "append",
        contentSource: "merged",
      },
    ]);
    TemplateStore.getTemplate = (id) => (id === template.id ? template : null);

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: "MD_CONTENT", model: "test-model", providerId: "test" };
    };

    let recovery: TaskRunRecoveryState | undefined;
    const onRecoveryStateChange = async (next: TaskRunRecoveryState) => {
      recovery = next;
    };
    const onActionCommitted = async (
      _action: unknown,
      record?: CommittedActionRecord,
    ) => {
      if (record && recovery) {
        recovery.committedActions.push(record);
      }
    };

    // Fail on action 3 (writeField) after both createNew markdown outputs committed
    let failField = true;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item, {
        runId: "run-md-1",
        onRecoveryStateChange,
        onActionCommitted,
        actionHandlers: {
          writeField: async () => {
            if (failField) throw new Error("field write failed");
            return {
              type: "writeField",
              status: "completed",
              fieldName: "shortTitle",
            };
          },
        },
      });
    } catch {
      // expected
    }
    expect(llmCalls).to.equal(1);
    expect(h.files.has("/vault/LocalDoc.md")).to.equal(true);
    expect(h.getAttachmentsOf(paper)).to.have.length(1);
    expect(recovery?.committedActions).to.have.length(2);

    // Resume: must NOT create LocalDoc (2).md or AttachedDoc (2).md
    failField = false;
    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        runId: "run-md-1",
        recoveryMode: "resumeFailed",
        recovery,
        onRecoveryStateChange,
        onActionCommitted,
      },
    );
    expect(res.status).to.equal("completed");
    expect(llmCalls).to.equal(1);
    expect(h.files.has("/vault/LocalDoc (2).md")).to.equal(false);
    expect(h.getAttachmentsOf(paper)).to.have.length(1);
    expect(paper.fields.shortTitle).to.equal("Initial\nMD_CONTENT");
  });

  it("handles writeField single append and JSON multi-mapping partial recovery without duplicate appends", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(101, {
      shortTitle: "Base",
      extra: "Method: Old",
    });

    // Part A: writeItemFieldMappings skips committed unchanged jsonKey on resume
    const mappings = [
      {
        jsonKey: "short",
        targetType: "standardField" as const,
        fieldName: "shortTitle",
        writeMode: "append" as const,
      },
      {
        jsonKey: "method",
        targetType: "extraKey" as const,
        fieldName: "Method",
        writeMode: "append" as const,
      },
    ];
    // Simulate k1 ("short") already written in prior partial commit
    paper.setField("shortTitle", "Base\nAddedShort");
    const committedShortFp = await sha256Hex("Base\nAddedShort");
    const committedMap = new Map([
      [
        "short",
        {
          jsonKey: "short",
          targetType: "standardField" as const,
          fieldName: "shortTitle",
          resolvedFieldName: "shortTitle",
          writeMode: "append" as const,
          valueFingerprint: committedShortFp,
          writtenPreview: "Base\nAddedShort",
        },
      ],
    ]);

    const res = await writeItemFieldMappings(
      paper as unknown as Zotero.Item,
      mappings,
      { short: "AddedShort", method: "NewMethod" },
      { committedFields: committedMap, hashValue: sha256Hex },
    );
    expect(paper.fields.shortTitle).to.equal("Base\nAddedShort");
    expect(paper.fields.extra).to.include("Method: Old");
    expect(paper.fields.extra).to.include("NewMethod");
    expect(res.unchanged.map((u) => u.jsonKey)).to.deep.equal(["short"]);
    expect(res.written.map((w) => w.jsonKey)).to.deep.equal(["method"]);

    // Part B: Single writeField append + subsequent action failure in executeActionList
    const paper2 = h.createPaper(102, { shortTitle: "Start" });
    const tpl = makeTemplate("tpl-field-single", [
      {
        type: "writeField",
        targetType: "standardField",
        fieldName: "shortTitle",
        writeMode: "append",
        contentSource: "merged",
      },
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "FieldFail.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ]);
    const committed: CommittedActionRecord[] = [];
    const ctx = buildEmptyContextSnapshot(tpl.id, tpl.name);
    h.setFailWritePattern(/FieldFail\.md$/);
    try {
      await executeActionList({
        template: tpl,
        item: paper2 as unknown as Zotero.Item,
        actions: tpl.finalActions,
        contextSnapshot: ctx,
        stepOutputs: { s1: "Once" },
        mergedOutput: "Once",
        runId: "run-field-1",
        onActionCommitted: async (_a, r) => {
          if (r) committed.push(r);
        },
      });
    } catch {
      // expected
    }
    expect(paper2.fields.shortTitle).to.equal("Start\nOnce");
    expect(committed).to.have.length(1);

    h.setFailWritePattern(null);
    await executeActionList({
      template: tpl,
      item: paper2 as unknown as Zotero.Item,
      actions: tpl.finalActions,
      contextSnapshot: ctx,
      stepOutputs: { s1: "Once" },
      mergedOutput: "Once",
      runId: "run-field-1",
      recoveryMode: "resumeFailed",
      recovery: {
        runId: "run-field-1",
        templateId: tpl.id,
        completedStepIds: ["s1"],
        committedActions: committed,
      },
    });
    expect(paper2.fields.shortTitle).to.equal("Start\nOnce");
    expect(h.files.get("/vault/FieldFail.md")).to.equal("Once");
  });

  it("verifies addTags and assignCollections and detects manual removal drift", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(103);
    const tpl = makeTemplate("tpl-tax", [
      {
        type: "addTags",
        sourceStepId: "s1",
        allowCreateNew: true,
        writeMode: "append",
      },
      {
        type: "assignCollections",
        sourceStepId: "s1",
        writeMode: "append",
        allowMultiple: true,
        allowCreateSubcollection: false,
      },
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "TaxOut.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ]);
    const committed: CommittedActionRecord[] = [];
    const stepJson = JSON.stringify({
      tags: ["AI", "NLP"],
      collections: ["ML"],
    });
    const ctx = buildEmptyContextSnapshot(tpl.id, tpl.name);

    h.setFailWritePattern(/TaxOut\.md$/);
    let taxErr: unknown;
    try {
      await executeActionList({
        template: tpl,
        item: paper as unknown as Zotero.Item,
        actions: tpl.finalActions,
        contextSnapshot: ctx,
        stepOutputs: { s1: stepJson },
        mergedOutput: stepJson,
        runId: "run-tax-1",
        onActionCommitted: async (_a, r) => {
          if (r) committed.push(r);
        },
      });
    } catch (e) {
      taxErr = e;
    }
    expect(String(taxErr)).to.include("TaxOut.md");
    expect(committed).to.have.length(2);
    expect(paper.getTags().map((t) => t.tag)).to.include.members(["AI", "NLP"]);
    expect(paper.getCollections()).to.include(10);

    // User manually removes tag "AI" after failure -> drift must be detected
    paper.removeTag("AI");
    const driftSeen: RecoveryDriftRequest[] = [];
    h.setFailWritePattern(null);
    await executeActionList({
      template: tpl,
      item: paper as unknown as Zotero.Item,
      actions: tpl.finalActions,
      contextSnapshot: ctx,
      stepOutputs: { s1: stepJson },
      mergedOutput: stepJson,
      runId: "run-tax-1",
      recoveryMode: "resumeFailed",
      recovery: {
        runId: "run-tax-1",
        templateId: tpl.id,
        completedStepIds: ["s1"],
        committedActions: committed,
      },
      resolveRecoveryDrift: async (req) => {
        driftSeen.push(req);
        return "skip";
      },
    });
    expect(driftSeen).to.have.length(1);
    expect(driftSeen[0].actionType).to.equal("addTags");
    expect(driftSeen[0].canCreateCopy).to.equal(false);
    // Preserved user's removal of "AI" while completing TaxOut.md
    expect(paper.getTags().map((t) => t.tag)).to.not.include("AI");
    expect(h.files.get("/vault/TaxOut.md")).to.equal(stepJson);
  });

  it("handles chapter_loop + zab:slot mid-chapter failure AND post-finalize later action failure", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(104);

    const template = makeTemplate(
      "tpl-deep",
      [
        {
          type: "writeNote",
          titleTemplate: "[Deep] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "/vault",
          fileNameTemplate: "DeepExport.md",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      {
        runStrategy: "auto",
        steps: [
          {
            id: "ch_step",
            name: "Chapters",
            mode: "chapter_loop",
            includeInMergedOutput: true,
            promptTemplate: "Analyze {{chapter_title_zh}}",
            chapterConfig: {
              maxChapters: 4,
              contextPolicy: "none",
            },
          },
        ],
      },
    );
    TemplateStore.getTemplate = (id) => (id === template.id ? template : null);

    let chatCalls = 0;
    let failSecondChapter = true;
    LLMService.chat = async (req) => {
      chatCalls += 1;
      const lastMsg = req.conversation.at(-1)?.content || "";
      if (lastMsg.includes("JSON") || req.generation?.responseFormat) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "c1", chapter_title_zh: "引言", chapter_title_en: "Intro" },
              {
                id: "c2",
                chapter_title_zh: "方法",
                chapter_title_en: "Method",
              },
            ],
          }),
          model: "test-model",
          providerId: "test",
        };
      }
      if (lastMsg.includes("方法") && failSecondChapter) {
        throw new Error("Chapter 2 LLM timeout");
      }
      return {
        text: `Analysis for ${lastMsg}`,
        model: "test-model",
        providerId: "test",
      };
    };

    let recovery: TaskRunRecoveryState | undefined;
    const onRecoveryStateChange = async (next: TaskRunRecoveryState) => {
      recovery = next;
    };
    const onActionCommitted = async (
      _a: unknown,
      record?: CommittedActionRecord,
    ) => {
      if (!record) return;
      recovery ??= {
        runId: record.runId,
        templateId: template.id,
        completedStepIds: [],
        committedActions: [],
      };
      const idx = recovery.committedActions.findIndex(
        (r) => r.actionKey === record.actionKey,
      );
      if (idx >= 0) recovery.committedActions[idx] = record;
      else recovery.committedActions.push(record);
    };

    // Run 1: Chapter 1 writes to slot note, Chapter 2 fails -> slotPartial === true
    let err1: unknown;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item, {
        runId: "run-deep-1",
        onRecoveryStateChange,
        onActionCommitted,
      });
    } catch (e) {
      err1 = e;
    }
    expect(err1).to.be.instanceOf(Error);
    expect(chatCalls).to.equal(3); // plan + ch1 + ch2(fail)
    expect(recovery?.committedActions).to.have.length(1);
    expect(recovery?.committedActions[0].slotPartial).to.equal(true);
    const notesAfterRun1 = h.getNotesOf(paper);
    expect(notesAfterRun1).to.have.length(1);
    const insp1 = inspectZoteroAiutoNote(
      notesAfterRun1[0].getTags(),
      notesAfterRun1[0].getNote(),
    );
    expect(insp1.hasSlots).to.equal(true);
    expect(insp1.isComplete).to.equal(false);

    // Run 2 (resumeFailed): Ch1 is resumed from slot (no plan, no Ch1 LLM call!), Ch2 succeeds,
    // slot note is finalized (slotPartial -> false), then writeMarkdown fails!
    failSecondChapter = false;
    h.setFailWritePattern(/DeepExport\.md$/);
    let err2: unknown;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item, {
        runId: "run-deep-1",
        recoveryMode: "resumeFailed",
        recovery,
        onRecoveryStateChange,
        onActionCommitted,
      });
    } catch (e) {
      err2 = e;
    }
    expect(err2).to.be.instanceOf(Error);
    expect(chatCalls).to.equal(4); // only +1 for Ch2!
    const insp2 = inspectZoteroAiutoNote(
      notesAfterRun1[0].getTags(),
      notesAfterRun1[0].getNote(),
    );
    expect(insp2.isComplete).to.equal(true);
    expect(
      notesAfterRun1[0].getTags().some((t) => t.tag === INCOMPLETE_NOTE_TAG),
    ).to.equal(false);
    expect(recovery?.completedStepIds).to.deep.equal(["ch_step"]);
    expect(recovery?.committedActions[0].slotPartial).to.equal(false);

    // Run 3 (resumeFailed): finalized note is unchanged -> 0 LLM calls, note NOT duplicated/rewritten,
    // only writeMarkdown runs and completes!
    h.setFailWritePattern(null);
    const res3 = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        runId: "run-deep-1",
        recoveryMode: "resumeFailed",
        recovery,
        onRecoveryStateChange,
        onActionCommitted,
      },
    );
    expect(res3.status).to.equal("completed");
    expect(res3.resumed).to.equal(true);
    expect(chatCalls).to.equal(4); // ZERO new LLM calls!
    expect(h.getNotesOf(paper)).to.have.length(1);
    expect(h.files.get("/vault/DeepExport.md")).to.include("Analysis for");
    expect(await RunCheckpointStore.load("run-deep-1")).to.equal(null);
  });

  it("handles target drift choices (skip, copy, rewrite, cancel) and deleted targets on resume", async function () {
    const h = createHarness();
    install(h);

    const runDriftScenario = async (
      choice: RecoveryDriftChoice,
      mutate: (note: FakeNote, mdPath: string) => void,
    ) => {
      const paper = h.createPaper(Math.floor(Math.random() * 10000) + 200);
      const tpl = makeTemplate("tpl-drift", [
        {
          type: "writeNote",
          titleTemplate: "[Drift] {{title}}",
          writeMode: "createNew",
          contentSource: "merged",
        },
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "/vault",
          fileNameTemplate: `Drift-${paper.id}.md`,
          writeMode: "createNew",
          contentSource: "merged",
        },
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ]);
      const ctx = buildEmptyContextSnapshot(tpl.id, tpl.name);
      const committed: CommittedActionRecord[] = [];
      let failField = true;
      try {
        await executeActionList({
          template: tpl,
          item: paper as unknown as Zotero.Item,
          actions: tpl.finalActions,
          contextSnapshot: ctx,
          stepOutputs: { s1: "RUN_BODY" },
          mergedOutput: "RUN_BODY",
          runId: `run-drift-${paper.id}`,
          onActionCommitted: async (_a, r) => {
            if (r) committed.push(r);
          },
          actionHandlers: {
            writeField: async () => {
              if (failField) throw new Error("boom");
              return { type: "writeField", status: "completed" };
            },
          },
        });
      } catch {
        // expected
      }
      const note = h.getNotesOf(paper)[0];
      const mdPath = `/vault/Drift-${paper.id}.md`;
      mutate(note, mdPath);

      failField = false;
      const requests: RecoveryDriftRequest[] = [];
      let caught: unknown;
      try {
        await executeActionList({
          template: tpl,
          item: paper as unknown as Zotero.Item,
          actions: tpl.finalActions,
          contextSnapshot: ctx,
          stepOutputs: { s1: "RUN_BODY" },
          mergedOutput: "RUN_BODY",
          runId: `run-drift-${paper.id}`,
          recoveryMode: "resumeFailed",
          recovery: {
            runId: `run-drift-${paper.id}`,
            templateId: tpl.id,
            completedStepIds: ["s1"],
            committedActions: committed,
          },
          resolveRecoveryDrift: async (req) => {
            requests.push(req);
            return choice;
          },
        });
      } catch (e) {
        caught = e;
      }
      return { paper, note, mdPath, requests, caught };
    };

    // 1. skip: preserves manual edits on both note & markdown, finishes writeField
    const skipped = await runDriftScenario("skip", (note, mdPath) => {
      note.setNote("<h1>Edited by Human</h1>");
      h.files.set(mdPath, "Human Markdown");
    });
    expect(skipped.caught).to.equal(undefined);
    expect(skipped.requests).to.have.length(2);
    expect(skipped.requests[0].status).to.equal("modified");
    expect(skipped.requests[0].canCreateCopy).to.equal(true);
    expect(skipped.note.getNote()).to.equal("<h1>Edited by Human</h1>");
    expect(h.files.get(skipped.mdPath)).to.equal("Human Markdown");
    expect(skipped.paper.fields.shortTitle).to.equal("RUN_BODY");

    // 2. copy: preserves edited originals and creates new copy note + (2).md
    const copied = await runDriftScenario("copy", (note, mdPath) => {
      note.setNote("<h1>Edited Original</h1>");
      h.files.set(mdPath, "Edited Original MD");
    });
    expect(copied.caught).to.equal(undefined);
    expect(h.getNotesOf(copied.paper)).to.have.length(2);
    expect(copied.note.getNote()).to.equal("<h1>Edited Original</h1>");
    expect(h.files.get(copied.mdPath)).to.equal("Edited Original MD");
    expect(h.files.get(copied.mdPath.replace(/\.md$/, " (2).md"))).to.equal(
      "RUN_BODY",
    );

    // 3. rewrite: overwrites drifted targets directly without secondary conflict or duplicates
    const rewritten = await runDriftScenario("rewrite", (note, mdPath) => {
      note.setNote("<h1>Edited Before Rewrite</h1>");
      h.files.set(mdPath, "Edited Before Rewrite MD");
    });
    expect(rewritten.caught).to.equal(undefined);
    expect(h.getNotesOf(rewritten.paper)).to.have.length(1);
    expect(rewritten.note.getNote()).to.include("RUN_BODY");
    expect(h.files.get(rewritten.mdPath)).to.equal("RUN_BODY");
    expect(h.files.has(rewritten.mdPath.replace(/\.md$/, " (2).md"))).to.equal(
      false,
    );

    // 4. cancel: aborts immediately without modifying targets or running remaining action
    const cancelled = await runDriftScenario("cancel", (note, mdPath) => {
      note.setNote("<h1>Edited Before Cancel</h1>");
      h.files.set(mdPath, "Edited Before Cancel MD");
    });
    expect(cancelled.caught).to.be.instanceOf(Error);
    expect(cancelled.requests).to.have.length(1);
    expect(cancelled.note.getNote()).to.equal("<h1>Edited Before Cancel</h1>");
    expect(cancelled.paper.fields.shortTitle).to.equal("Initial");

    // 5. deleted target detection
    const deleted = await runDriftScenario("rewrite", (note, mdPath) => {
      note.deleted = true;
      h.files.delete(mdPath);
    });
    expect(deleted.caught).to.equal(undefined);
    expect(deleted.requests.map((r) => r.status)).to.deep.equal([
      "deleted",
      "deleted",
    ]);
    expect(h.getNotesOf(deleted.paper)).to.have.length(1);
    expect(h.files.get(deleted.mdPath)).to.equal("RUN_BODY");
  });

  it("recomputes LLM steps when inputVersion changes while still protecting committed outputs", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(105);
    const tpl = makeTemplate("tpl-ver", [
      {
        type: "writeNote",
        titleTemplate: "[Ver] {{title}}",
        writeMode: "append",
        contentSource: "merged",
      },
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "VerOut.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ]);
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);

    let llmCalls = 0;
    LLMService.generate = async () => {
      llmCalls += 1;
      return { text: `OUT_${llmCalls}`, model: "m", providerId: "test" };
    };

    let recovery: TaskRunRecoveryState | undefined;
    h.setFailWritePattern(/VerOut\.md$/);
    try {
      await executeTemplate(tpl, paper as unknown as Zotero.Item, {
        runId: "run-ver-1",
        onRecoveryStateChange: async (s) => {
          recovery = s;
        },
        onActionCommitted: async (_a, r) => {
          if (r && recovery) recovery.committedActions.push(r);
        },
      });
    } catch {
      // expected
    }
    expect(llmCalls).to.equal(1);

    // Edit item title -> inputVersion changes!
    paper.setField("title", "Edited Title");
    const v1 = recovery?.inputVersion;
    const v2 = await computeTemplateInputVersion(
      tpl,
      paper as unknown as Zotero.Item,
    );
    expect(v2).to.not.equal(v1);

    h.setFailWritePattern(null);
    await executeTemplate(tpl, paper as unknown as Zotero.Item, {
      runId: "run-ver-1",
      recoveryMode: "resumeFailed",
      recovery,
    });
    // LLM re-ran due to changed inputVersion, while already-committed note was NOT double-appended!
    expect(llmCalls).to.equal(2);
    expect(h.getNotesOf(paper)[0].getNote()).to.include("OUT_1");
    expect(h.getNotesOf(paper)[0].getNote()).to.not.include("OUT_2");
    expect(h.files.get("/vault/VerOut.md")).to.equal("OUT_2");

    // Attachment signature changes inputVersion when attachmentFulltext is enabled
    const pdfTpl = makeTemplate("tpl-pdf-ver", [], {
      inputs: {
        ...tpl.inputs,
        attachmentFulltext: true,
      },
    });
    h.files.set("/data/storage/P1/paper.pdf", "pdf-v1");
    let attMod = "2027-01-01T00:00:00Z";
    ContentExtractor.getPreferredAnalyzableAttachments = async () =>
      [
        {
          id: 999,
          key: "PDFKEY",
          dateModified: attMod,
          getFilePathAsync: async () => "/data/storage/P1/paper.pdf",
        },
      ] as unknown as Zotero.Item[];
    const pv1 = await computeTemplateInputVersion(
      pdfTpl,
      paper as unknown as Zotero.Item,
    );
    attMod = "2027-01-02T00:00:00Z";
    const pv2 = await computeTemplateInputVersion(
      pdfTpl,
      paper as unknown as Zotero.Item,
    );
    expect(pv2).to.not.equal(pv1);
  });

  it("does not skip partial template in evaluateTemplateExecution under resumeFailed and formats restart impact lines", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(106);

    const existing = new h.zoteroMock.Item("note") as unknown as FakeNote;
    existing.parentID = paper.id;
    existing.setNote("<h1>[AI] Recovery Test Paper</h1>\n<p>Done</p>");
    existing.addTag(getTemplateNoteTag("tpl-policy"));
    await existing.saveTx();

    const tpl = makeTemplate(
      "tpl-policy",
      [
        {
          type: "writeNote",
          titleTemplate: "[AI] {{title}}",
          writeMode: "append",
          contentSource: "merged",
        },
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "/vault",
          fileNameTemplate: "Missing.md",
          writeMode: "createNew",
          contentSource: "merged",
        },
      ],
      {
        runStrategy: "custom",
        skipRules: {
          enabled: true,
          logic: "OR",
          conditions: [{ type: "noteExists", enabled: true }],
        },
      },
    );
    const ctx = buildEmptyContextSnapshot(tpl.id, tpl.name);
    ctx.title = paper.fields.title;

    const normalDecision = await evaluateTemplateExecution(
      tpl,
      paper as unknown as Zotero.Item,
      ctx,
      false,
    );
    expect(normalDecision.shouldSkip).to.equal(true);

    const resumeDecision = await evaluateTemplateExecution(
      tpl,
      paper as unknown as Zotero.Item,
      ctx,
      false,
      "resumeFailed",
    );
    expect(resumeDecision.shouldSkip).to.equal(false);

    // Build stable action keys & impact lines
    const k0 = buildTemplateActionKey("", 0, tpl.finalActions[0]);
    const k1 = buildTemplateActionKey("", 1, tpl.finalActions[1]);
    expect(k0).to.not.equal(k1);

    const impactLines = buildRestartImpactLines({
      runId: "r1",
      templateId: tpl.id,
      completedStepIds: ["s1"],
      committedActions: [
        {
          runId: "r1",
          actionKey: k0,
          scopeId: "",
          actionType: "writeNote",
          writeMode: "append",
          status: "completed",
          committedAt: "2027-01-02T00:00:00Z",
          target: { kind: "note", noteId: existing.id, title: "[AI] Paper" },
        },
        {
          runId: "r1",
          actionKey: k1,
          scopeId: "",
          actionType: "writeMarkdown",
          writeMode: "createNew",
          status: "completed",
          committedAt: "2027-01-02T00:00:00Z",
          target: {
            kind: "markdown",
            destination: "localFolder",
            fileName: "Missing.md",
          },
        },
      ],
    });
    expect(impactLines).to.have.length(3);
    expect(impactLines[1]).to.include("[AI] Paper");
    expect(impactLines[2]).to.include("Missing.md");

    // Verify RunCheckpointStore host file atomic save & orphan pruning
    await RunCheckpointStore.save({
      runId: "keep-run",
      templateId: tpl.id,
      itemId: paper.id,
      inputVersion: "v1",
      updatedAt: "2027-01-02T00:00:00Z",
      completedStepIds: ["s1"],
      stepOutputs: { s1: "ok" },
      mergedOutput: "ok",
    });
    await RunCheckpointStore.save({
      runId: "orphan-run",
      templateId: tpl.id,
      itemId: paper.id,
      inputVersion: "v1",
      updatedAt: "2027-01-02T00:00:00Z",
      completedStepIds: ["s1"],
      stepOutputs: { s1: "stale" },
      mergedOutput: "stale",
    });
    expect(
      h.files.has("/data/zotero-aiuto-run-checkpoints/keep-run.json"),
    ).to.equal(true);
    const removed = await RunCheckpointStore.pruneOrphans(["keep-run"]);
    expect(removed).to.be.greaterThan(0);
    expect(await RunCheckpointStore.load("keep-run")).to.not.equal(null);
    expect(await RunCheckpointStore.load("orphan-run")).to.equal(null);

    // verifyCommittedActionTarget returns unchanged for untouched note
    const fp = await sha256Hex(existing.getNote());
    const verification = await verifyCommittedActionTarget(
      {
        runId: "r1",
        actionKey: k0,
        scopeId: "",
        actionType: "writeNote",
        writeMode: "append",
        status: "completed",
        committedAt: "2027-01-02T00:00:00Z",
        target: { kind: "note", noteId: existing.id, title: "[AI] Paper" },
        targetFingerprint: fp,
        writtenPreview: existing.getNote(),
      },
      paper as unknown as Zotero.Item,
    );
    expect(verification.status).to.equal("unchanged");
  });

  it("keeps item memory clean and throws LLMRequestAbortError when writeItemFieldMappings cancels on drift (#19 review #1)", async function () {
    const h = createHarness();
    install(h);
    let saveCalls = 0;
    const paper = h.createPaper(201, {
      shortTitle: "OrigShort",
      extra: "Method: HumanEdited",
    });
    paper.saveTx = async () => {
      saveCalls += 1;
    };

    const mappings = [
      {
        jsonKey: "short",
        targetType: "standardField" as const,
        fieldName: "shortTitle",
        writeMode: "overwrite" as const,
      },
      {
        jsonKey: "method",
        targetType: "extraKey" as const,
        fieldName: "Method",
        writeMode: "append" as const,
      },
    ];
    const committedMap = new Map([
      [
        "method",
        {
          jsonKey: "method",
          targetType: "extraKey" as const,
          fieldName: "Method",
          resolvedFieldName: "Method",
          writeMode: "append" as const,
          valueFingerprint: await sha256Hex("OriginalWritten"),
          writtenPreview: "OriginalWritten",
        },
      ],
    ]);

    let caught: unknown;
    try {
      await writeItemFieldMappings(
        paper as unknown as Zotero.Item,
        mappings,
        { short: "MutatedIfDirty", method: "NewMethod" },
        {
          committedFields: committedMap,
          hashValue: sha256Hex,
          onCommittedFieldDrift: async () => "cancel",
        },
      );
    } catch (e) {
      caught = e;
    }

    expect(caught).to.be.instanceOf(LLMRequestAbortError);
    expect(paper.fields.shortTitle).to.equal("OrigShort");
    expect(paper.fields.extra).to.equal("Method: HumanEdited");
    expect(saveCalls).to.equal(0);
  });

  it("marks partial JSON writeField as slotPartial and resumes missing mappings without re-appending committed keys (#19 review #1)", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(202, {
      shortTitle: "Init",
      extra: "Method: Base",
    });
    const tpl = makeTemplate("tpl-json-partial", [
      {
        type: "writeField",
        mode: "json",
        targetType: "standardField",
        fieldName: "",
        writeMode: "append",
        contentSource: "step",
        sourceStepId: "s1",
        mappings: [
          {
            jsonKey: "short",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "append",
          },
          {
            jsonKey: "method",
            targetType: "extraKey",
            fieldName: "Method",
            writeMode: "append",
          },
        ],
      },
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "JsonPartial.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ]);
    TemplateStore.getTemplate = (id) => (id === tpl.id ? tpl : null);

    let llmCall = 0;
    LLMService.generate = async () => {
      llmCall += 1;
      // Run 1 omits "method" so k1 commits and k2 is skipped -> slotPartial: true
      return {
        text:
          llmCall === 1
            ? JSON.stringify({ short: "AddedOnce" })
            : JSON.stringify({ short: "AddedOnce", method: "FilledLater" }),
        model: "m",
        providerId: "test",
      };
    };

    let recovery: TaskRunRecoveryState | undefined;
    const onRecoveryStateChange = async (next: TaskRunRecoveryState) => {
      recovery = next;
    };
    const onActionCommitted = async (
      _a: unknown,
      record?: CommittedActionRecord,
    ) => {
      if (!record || !recovery) return;
      const idx = recovery.committedActions.findIndex(
        (r) => r.actionKey === record.actionKey,
      );
      if (idx >= 0) recovery.committedActions[idx] = record;
      else recovery.committedActions.push(record);
    };

    h.setFailWritePattern(/JsonPartial\.md$/);
    try {
      await executeTemplate(tpl, paper as unknown as Zotero.Item, {
        runId: "run-json-partial",
        onRecoveryStateChange,
        onActionCommitted,
      });
    } catch {
      // expected
    }
    expect(paper.fields.shortTitle).to.equal("Init\nAddedOnce");
    expect(recovery?.committedActions).to.have.length(1);
    expect(recovery?.committedActions[0].slotPartial).to.equal(true);

    // Change template prompt so LLM runs again and now returns both keys; k1 must NOT append twice
    tpl.steps[0].promptTemplate = "Summarize {{title}} with method";
    h.setFailWritePattern(null);
    const res2 = await executeTemplate(tpl, paper as unknown as Zotero.Item, {
      runId: "run-json-partial",
      recoveryMode: "resumeFailed",
      recovery,
      onRecoveryStateChange,
      onActionCommitted,
    });
    expect(res2.status).to.equal("completed");
    expect(paper.fields.shortTitle).to.equal("Init\nAddedOnce");
    expect(paper.fields.extra).to.include("Method: Base");
    expect(paper.fields.extra).to.include("FilledLater");
    expect(recovery?.committedActions[0].slotPartial).to.equal(false);
  });

  it("elevates fillEmpty to overwrite on drift rewrite and surfaces append-again semantics for modified append targets (#19 review #2)", async function () {
    const h = createHarness();
    install(h);

    // Part A: single writeField(fillEmpty) rewrite truly overwrites manual edit
    const paper1 = h.createPaper(203, { shortTitle: "" });
    const tplFill = makeTemplate("tpl-fill-rewrite", [
      {
        type: "writeField",
        targetType: "standardField",
        fieldName: "shortTitle",
        writeMode: "fillEmpty",
        contentSource: "merged",
      },
    ]);
    const ctx1 = buildEmptyContextSnapshot(tplFill.id, tplFill.name);
    const committed1: CommittedActionRecord[] = [];
    await executeActionList({
      template: tplFill,
      item: paper1 as unknown as Zotero.Item,
      actions: tplFill.finalActions,
      contextSnapshot: ctx1,
      stepOutputs: { s1: "AI_FILL_VAL" },
      mergedOutput: "AI_FILL_VAL",
      runId: "run-fill-1",
      onActionCommitted: async (_a, r) => {
        if (r) committed1.push(r);
      },
    });
    expect(paper1.fields.shortTitle).to.equal("AI_FILL_VAL");

    // User manually modifies the field
    paper1.setField("shortTitle", "HUMAN_EDITED_VAL");
    const updated1: CommittedActionRecord[] = [];
    await executeActionList({
      template: tplFill,
      item: paper1 as unknown as Zotero.Item,
      actions: tplFill.finalActions,
      contextSnapshot: ctx1,
      stepOutputs: { s1: "AI_FILL_VAL" },
      mergedOutput: "AI_FILL_VAL",
      runId: "run-fill-1",
      recoveryMode: "resumeFailed",
      recovery: {
        runId: "run-fill-1",
        templateId: tplFill.id,
        completedStepIds: ["s1"],
        committedActions: committed1,
      },
      onActionCommitted: async (_a, r) => {
        if (r) updated1.push(r);
      },
      resolveRecoveryDrift: async () => "rewrite",
    });
    expect(paper1.fields.shortTitle).to.equal("AI_FILL_VAL");
    expect(updated1[0].targetFingerprint).to.equal(
      await sha256Hex("AI_FILL_VAL"),
    );

    // Part B: JSON writeField with drifted fillEmpty + unchanged append
    const paper2 = h.createPaper(204, { shortTitle: "", extra: "Tag: Init" });
    const tplJsonFill = makeTemplate("tpl-json-fill", [
      {
        type: "writeField",
        mode: "json",
        targetType: "standardField",
        fieldName: "",
        writeMode: "fillEmpty",
        contentSource: "step",
        sourceStepId: "s1",
        mappings: [
          {
            jsonKey: "kFill",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "fillEmpty",
          },
          {
            jsonKey: "kApp",
            targetType: "extraKey",
            fieldName: "Tag",
            writeMode: "append",
          },
        ],
      },
    ]);
    const ctx2 = buildEmptyContextSnapshot(tplJsonFill.id, tplJsonFill.name);
    const jsonOut = JSON.stringify({ kFill: "AI_SHORT", kApp: "AI_TAG" });
    const committed2: CommittedActionRecord[] = [];
    await executeActionList({
      template: tplJsonFill,
      item: paper2 as unknown as Zotero.Item,
      actions: tplJsonFill.finalActions,
      contextSnapshot: ctx2,
      stepOutputs: { s1: jsonOut },
      mergedOutput: jsonOut,
      runId: "run-json-fill-1",
      onActionCommitted: async (_a, r) => {
        if (r) committed2.push(r);
      },
    });
    paper2.setField("shortTitle", "HUMAN_SHORT");
    await executeActionList({
      template: tplJsonFill,
      item: paper2 as unknown as Zotero.Item,
      actions: tplJsonFill.finalActions,
      contextSnapshot: ctx2,
      stepOutputs: { s1: jsonOut },
      mergedOutput: jsonOut,
      runId: "run-json-fill-1",
      recoveryMode: "resumeFailed",
      recovery: {
        runId: "run-json-fill-1",
        templateId: tplJsonFill.id,
        completedStepIds: ["s1"],
        committedActions: committed2,
      },
      resolveRecoveryDrift: async () => "rewrite",
    });
    expect(paper2.fields.shortTitle).to.equal("AI_SHORT");
    expect(paper2.fields.extra.match(/AI_TAG/g)?.length).to.equal(1);

    // Part C: Modified append target passes writeMode="append" to driftResolver & renders append-again label
    const paper3 = h.createPaper(205, { shortTitle: "Base" });
    const tplApp = makeTemplate("tpl-app-drift", [
      {
        type: "writeField",
        targetType: "standardField",
        fieldName: "shortTitle",
        writeMode: "append",
        contentSource: "merged",
      },
    ]);
    const ctx3 = buildEmptyContextSnapshot(tplApp.id, tplApp.name);
    const committed3: CommittedActionRecord[] = [];
    await executeActionList({
      template: tplApp,
      item: paper3 as unknown as Zotero.Item,
      actions: tplApp.finalActions,
      contextSnapshot: ctx3,
      stepOutputs: { s1: "APPENDED" },
      mergedOutput: "APPENDED",
      runId: "run-app-1",
      onActionCommitted: async (_a, r) => {
        if (r) committed3.push(r);
      },
    });
    paper3.setField("shortTitle", "Base\nAPPENDED\nHumanEdit");
    const capturedRequests: RecoveryDriftRequest[] = [];
    await executeActionList({
      template: tplApp,
      item: paper3 as unknown as Zotero.Item,
      actions: tplApp.finalActions,
      contextSnapshot: ctx3,
      stepOutputs: { s1: "APPENDED" },
      mergedOutput: "APPENDED",
      runId: "run-app-1",
      recoveryMode: "resumeFailed",
      recovery: {
        runId: "run-app-1",
        templateId: tplApp.id,
        completedStepIds: ["s1"],
        committedActions: committed3,
      },
      resolveRecoveryDrift: async (req) => {
        capturedRequests.push(req);
        return "skip";
      },
    });
    expect(capturedRequests).to.have.length(1);
    expect(capturedRequests[0].writeMode).to.equal("append");
    expect(capturedRequests[0].status).to.equal("modified");

    // Verify recoveryDiffSheet renders append-again button label in modified append mode
    const createdTexts: string[] = [];
    const clickHandlers: Array<{ label: string; click: () => void }> = [];
    class FakeEl {
      tag: string;
      textContent = "";
      className = "";
      style: Record<string, string> = {};
      children: FakeEl[] = [];
      parentNode: FakeEl | null = null;
      isConnected = true;
      classList = {
        add() {},
        remove() {},
        toggle() {},
      };
      listeners = new Map<string, Array<() => void>>();
      constructor(tag: string) {
        this.tag = tag;
      }
      appendChild(child: FakeEl) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      }
      append(...nodes: Array<FakeEl | string>) {
        for (const n of nodes) {
          if (typeof n !== "string") this.appendChild(n);
        }
      }
      removeChild(child: FakeEl) {
        const i = this.children.indexOf(child);
        if (i >= 0) this.children.splice(i, 1);
        child.parentNode = null;
      }
      setAttribute() {}
      getAttribute() {
        return "";
      }
      addEventListener(type: string, fn: () => void) {
        const list = this.listeners.get(type) || [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      removeEventListener() {}
      querySelector() {
        return null;
      }
      focus() {}
    }
    const fakeBody = new FakeEl("body");
    const fakeDoc = {
      body: fakeBody,
      head: new FakeEl("head"),
      documentElement: fakeBody,
      activeElement: null,
      getElementById: () => null,
      createElement: (tag: string) => new FakeEl(tag),
      createElementNS: (_ns: string, tag: string) => new FakeEl(tag),
      addEventListener() {},
      removeEventListener() {},
    };
    const fakeWin = {
      document: fakeDoc,
      matchMedia: () => ({ matches: false }),
      addEventListener() {},
      removeEventListener() {},
      requestAnimationFrame: (cb: () => void) => cb(),
    };
    (fakeDoc as unknown as { defaultView: unknown }).defaultView = fakeWin;
    (
      h.zoteroMock as unknown as { getMainWindow: () => unknown }
    ).getMainWindow = () => fakeWin;

    const collectTexts = (node: FakeEl) => {
      if (node.textContent) createdTexts.push(node.textContent);
      if (node.tag === "button" && node.listeners.has("click")) {
        const label =
          node.children.map((c) => c.textContent).join("") || node.textContent;
        clickHandlers.push({
          label,
          click: () => node.listeners.get("click")?.[0]?.(),
        });
      }
      for (const child of node.children) collectTexts(child);
    };

    const modalPromise = resolveRecoveryTargetDrift({
      targetLabel: "字段 · shortTitle",
      actionType: "writeField",
      writeMode: "append",
      status: "modified",
      writtenPreview: "APPENDED",
      currentContent: "Edited",
      canCreateCopy: false,
    });
    collectTexts(fakeBody);
    const appendAgainLabel = getString("recovery-drift-action-append-again");
    expect(createdTexts.join("\n")).to.include(appendAgainLabel);
    const appendAgainBtn = clickHandlers.find(
      (b) => b.label === appendAgainLabel,
    );
    expect(appendAgainBtn).to.not.equal(undefined);
    appendAgainBtn!.click();
    expect(await modalPromise).to.equal("rewrite");
  });

  it("hashes the freshly saved HTML on every zab:slot incremental update including single steps (#19 review #3)", async function () {
    const h = createHarness();
    install(h);
    const paper = h.createPaper(206);
    const template = makeTemplate(
      "tpl-slot-fp",
      [
        {
          type: "writeNote",
          titleTemplate: "[SlotFP] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
      {
        steps: [
          {
            id: "ch_step",
            name: "Chapters",
            mode: "chapter_loop",
            includeInMergedOutput: true,
            promptTemplate: "Read {{chapter_title_zh}}",
            chapterConfig: { maxChapters: 4, contextPolicy: "none" },
          },
          {
            id: "wrap_step",
            name: "Wrap Up",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Wrap up {{title}}",
          },
        ],
      },
    );
    TemplateStore.getTemplate = (id) => (id === template.id ? template : null);

    LLMService.chat = async (req) => {
      const last = req.conversation.at(-1)?.content || "";
      if (last.includes("JSON") || req.generation?.responseFormat) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "c1", chapter_title_zh: "第一章", chapter_title_en: "Ch1" },
              { id: "c2", chapter_title_zh: "第二章", chapter_title_en: "Ch2" },
            ],
          }),
          model: "m",
          providerId: "test",
        };
      }
      return { text: `Done:${last}`, model: "m", providerId: "test" };
    };
    LLMService.generate = async () => ({
      text: "FinalSingleStepSummary",
      model: "m",
      providerId: "test",
    });

    const mismatches: string[] = [];
    const seenFingerprints: string[] = [];
    await executeTemplate(template, paper as unknown as Zotero.Item, {
      runId: "run-slot-fp",
      onActionCommitted: async (_action, record) => {
        if (
          !record ||
          record.target?.kind !== "note" ||
          !record.target.noteId
        ) {
          return;
        }
        const liveNote = h.itemsById.get(record.target.noteId) as FakeNote;
        const actualHash = await sha256Hex(liveNote.getNote());
        seenFingerprints.push(record.targetFingerprint || "");
        if (record.targetFingerprint !== actualHash) {
          mismatches.push(
            `expected ${actualHash} but got ${record.targetFingerprint}`,
          );
        }
      },
    });

    expect(mismatches).to.deep.equal([]);
    // Skeleton + chapter updates + single-step slot updates + finalize produced multiple distinct hashes
    expect(new Set(seenFingerprints).size).to.be.greaterThan(3);
  });

  it("excludes cross-written extra/extraKey and publicationTitle/bookTitle/proceedingsTitle from inputVersion and matches buildItemContext (#19 review #5)", async function () {
    const h = createHarness();
    install(h);

    // 1. Snapshot-free vs buildItemContext parity
    const paper = h.createPaper(207, {
      title: "Book Chapter",
      date: "2026-05-10",
      bookTitle: "Handbook of AI",
      extra: "Citation Key: ada2026\nSummary: Old",
    });
    const tplParity = makeTemplate("tpl-parity", [], {
      inputs: {
        metadataAndAbstract: true,
        itemFields: ["bookTitle"],
        extraKeys: ["Citation Key"],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    });
    const ctx = buildItemContext(tplParity, paper as unknown as Zotero.Item);
    const vWithCtx = await computeTemplateInputVersion(
      tplParity,
      paper as unknown as Zotero.Item,
      ctx,
    );
    const vWithoutCtx = await computeTemplateInputVersion(
      tplParity,
      paper as unknown as Zotero.Item,
    );
    expect(vWithoutCtx).to.equal(vWithCtx);

    // 2. Writing extraKey must not drift inputVersion when template reads itemFields: ["extra"]
    const tplExtraCross = makeTemplate(
      "tpl-extra-cross",
      [
        {
          type: "writeField",
          targetType: "extraKey",
          fieldName: "Summary",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      {
        inputs: {
          ...tplParity.inputs,
          itemFields: ["extra"],
          extraKeys: ["Citation Key"],
        },
      },
    );
    const vExtraBefore = await computeTemplateInputVersion(
      tplExtraCross,
      paper as unknown as Zotero.Item,
    );
    paper.setField("extra", "Citation Key: ada2026\nSummary: UpdatedSummary");
    const vExtraAfter = await computeTemplateInputVersion(
      tplExtraCross,
      paper as unknown as Zotero.Item,
    );
    expect(vExtraAfter).to.equal(vExtraBefore);

    // 3. Writing standardField "extra" must not drift inputVersion when template reads extraKeys
    const tplExtraStd = makeTemplate(
      "tpl-extra-std",
      [
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "extra",
          writeMode: "append",
          contentSource: "merged",
        },
      ],
      {
        inputs: {
          ...tplParity.inputs,
          itemFields: [],
          extraKeys: ["Citation Key"],
        },
      },
    );
    const vStdBefore = await computeTemplateInputVersion(
      tplExtraStd,
      paper as unknown as Zotero.Item,
    );
    paper.setField("extra", "Citation Key: changed\nSummary: UpdatedSummary");
    const vStdAfter = await computeTemplateInputVersion(
      tplExtraStd,
      paper as unknown as Zotero.Item,
    );
    expect(vStdAfter).to.equal(vStdBefore);

    // 4. Writing bookTitle must not drift inputVersion when metadataAndAbstract reads publicationTitle
    const tplBookCross = makeTemplate(
      "tpl-book-cross",
      [
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "bookTitle",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      {
        inputs: {
          ...tplParity.inputs,
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
        },
      },
    );
    const vBookBefore = await computeTemplateInputVersion(
      tplBookCross,
      paper as unknown as Zotero.Item,
    );
    paper.setField("bookTitle", "Updated Handbook");
    const vBookAfter = await computeTemplateInputVersion(
      tplBookCross,
      paper as unknown as Zotero.Item,
    );
    expect(vBookAfter).to.equal(vBookBefore);
  });
});
