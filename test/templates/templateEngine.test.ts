import {
  decideTemplateRun,
  inspectTemplateRun,
} from "../../src/modules/templates/templateRunPolicy";
import { resolveTemplateStatusFromTasks } from "../../src/modules/libraryStatusColumn";
import { listTemplateOutputs } from "../../src/modules/templates/templateOutputs";
import { recordRevision } from "../../src/modules/templates/artifactProtection";
import { expect } from "chai";
import { config } from "../../package.json";
import { executeActionList } from "../../src/modules/templates/templateActionRunner";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import { LLMEndpointManager } from "../../src/modules/llmEndpointManager";
import LLMService from "../../src/modules/llmService";
import {
  executeTemplate,
  extractSlotInnerMarkdown,
} from "../../src/modules/templates/templateEngine";
import {
  appendTemplateSlotsToNoteHtml,
  buildTemplateChapterSkeletonHtml,
  buildTemplatePlanMetadataComment,
  extractTemplatePlanMetadata,
  fillDeepReadSlot,
  findResumableTemplateNote,
  writeTemplateNote,
  updateTemplateSlotNote,
} from "../../src/modules/templates/templateNoteWriter";
import {
  CHAPTER_PLAN_RESPONSE_FORMAT,
  buildChapterPlanJsonSchema,
  buildChapterPlanResponseFormat,
  isStructuredOutputUnsupportedError,
} from "../../src/modules/templates/chapterPlanner";
import { INCOMPLETE_NOTE_TAG } from "../../src/modules/aiNoteClassifier";
import { TemplateStore } from "../../src/modules/templates/templateStore";
import { createBlankProcessingTemplate } from "../../src/modules/templates/builtinTemplates";
import { buildBuiltinMetadataExtractTemplate } from "../../src/modules/templates/builtinTemplates";
import {
  buildEmptyContextSnapshot,
  mergeTemplateInputsUnion,
} from "../../src/modules/templates/templateRenderer";
import {
  getTemplateNoteTag,
  nextNoteTitleTemplate,
} from "../../src/modules/templates/types";
import type {
  ProcessingTemplate,
  TemplatePipelineSharedContext,
  WriteMarkdownAction,
} from "../../src/modules/templates/types";
import { getString } from "../../src/utils/locale";
import { getGlobalSystemPrompt } from "../../src/utils/prompts";
import { clearPref, getPref, setPref } from "../../src/utils/prefs";

interface FakeNote {
  id: number;
  libraryID: number;
  parentID: number;
  deleted: boolean;
  dateModified: string;
  html: string;
  tags: Array<{ tag: string; type: number }>;
  getNote: () => string;
  setNote: (html: string) => void;
  getTags: () => Array<{ tag: string; type: number }>;
  addTag: (tag: string) => void;
  saveTx: () => Promise<void>;
}

function installFakeZotero() {
  const itemsById = new Map<number, FakeNote>();
  let nextId = 500;
  const createdNotes: FakeNote[] = [];

  class FakeZoteroItem {
    id = 0;
    libraryID = 1;
    parentID = 0;
    deleted = false;
    dateModified = new Date().toISOString();
    html = "";
    tags: Array<{ tag: string; type: number }> = [];
    constructor(_type: string) {
      this.id = nextId++;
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
    async saveTx() {
      const self = this as unknown as FakeNote;
      itemsById.set(this.id, self);
      if (!createdNotes.includes(self)) {
        createdNotes.push(self);
      }
      const parent = parentNotesMap.get(this.parentID);
      if (parent && !parent.includes(this.id)) {
        parent.push(this.id);
      }
    }
  }

  const parentNotesMap = new Map<number, number[]>();

  function createPaperItem(options: {
    id?: number;
    fields?: Record<string, string>;
    tags?: string[];
    collections?: number[];
  }) {
    const id = options.id ?? 1;
    const fields: Record<string, string> = {
      title: "Transformer Paper",
      abstractNote: "We propose attention.",
      date: "2017",
      extra: "Citation Key: vaswani2017",
      ...(options.fields || {}),
    };
    const tags = (options.tags || []).map((tag) => ({ tag, type: 0 }));
    const collections = [...(options.collections || [])];
    const noteIds: number[] = [];
    parentNotesMap.set(id, noteIds);

    return {
      id,
      libraryID: 1,
      itemTypeID: 1,
      deleted: false,
      isAttachment: () => false,
      isNote: () => false,
      getField: (name: string) => fields[name] ?? "",
      setField: (name: string, val: string) => {
        fields[name] = val;
      },
      getCreators: () => [
        { creatorType: "author", firstName: "Ashish", lastName: "Vaswani" },
      ],
      getTags: () => [...tags],
      setTags: (next: Array<{ tag: string; type: number }>) => {
        tags.splice(0, tags.length, ...next.map((entry) => ({ ...entry })));
      },
      getNotes: () => [...noteIds],
      getCollections: () => [...collections],
      async saveTx() {},
      async save() {},
      _fields: fields,
      _tags: tags,
      _addExistingNote(html: string, noteTags: string[]) {
        const note = new FakeZoteroItem("note");
        note.parentID = id;
        note.html = html;
        for (const t of noteTags) note.addTag(t);
        const rec = note as unknown as FakeNote;
        itemsById.set(note.id, rec);
        noteIds.push(note.id);
        return rec;
      },
    };
  }

  const prevZotero = globalThis.Zotero;
  globalThis.Zotero = {
    ...prevZotero,
    Item: FakeZoteroItem,
    Items: {
      getAsync: async (id: number) => itemsById.get(id) || null,
    },
    ItemFields: {
      getID: (name: string) => (name ? 1 : 0),
      isValidForType: () => true,
    },
    ItemTypes: {
      getName: () => "journalArticle",
    },
    Libraries: {
      isEditable: () => true,
    },
    DB: {
      executeTransaction: async <T>(fn: () => Promise<T>) => fn(),
    },
    Tags: {
      getAll: async () => [
        { tag: "AI-Summary", type: 0 },
        { tag: "NLP", type: 0 },
      ],
    },
    Collections: {
      getByLibrary: () => [
        {
          id: 10,
          key: "C10",
          name: "AI",
          parentID: null,
          libraryID: 1,
          deleted: false,
        },
        {
          id: 11,
          key: "C11",
          name: "NLP",
          parentID: 10,
          libraryID: 1,
          deleted: false,
        },
      ],
    },
  } as unknown as typeof Zotero;

  async function createNote(
    parent: { id: number; libraryID: number },
    html: string,
    tags: string[] = [],
  ) {
    const note = new FakeZoteroItem("note");
    note.libraryID = parent.libraryID;
    note.parentID = parent.id;
    note.setNote(html);
    for (const tag of tags) {
      note.addTag(tag);
    }
    await note.saveTx();
    return note as unknown as FakeNote;
  }

  return {
    createNote,
    createPaperItem,
    createdNotes,
    itemsById,
    restore() {
      globalThis.Zotero = prevZotero;
    },
  };
}

describe("templateEngine", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZtoolkit: unknown;
  let env: ReturnType<typeof installFakeZotero>;
  let origGenerate: typeof LLMService.generate;
  let origGenerateWithEndpoint: typeof LLMService.generateWithEndpoint;
  let origChat: typeof LLMService.chat;
  let origChatWithEndpoint: typeof LLMService.chatWithEndpoint;
  let origExtract: typeof ContentExtractor.extractAnalyzableContentFromItem;

  beforeEach(function () {
    prevZtoolkit = globals.ztoolkit;
    globals.ztoolkit = prevZtoolkit ?? { log() {} };
    setPref("enablePdfSizeLimit", false);
    setPref("enablePromptCacheOptimization", false);
    env = installFakeZotero();
    origGenerate = LLMService.generate;
    origGenerateWithEndpoint = LLMService.generateWithEndpoint;
    origChat = LLMService.chat;
    origChatWithEndpoint = LLMService.chatWithEndpoint;
    origExtract = ContentExtractor.extractAnalyzableContentFromItem;
  });

  afterEach(function () {
    LLMService.generate = origGenerate;
    LLMService.generateWithEndpoint = origGenerateWithEndpoint;
    LLMService.chat = origChat;
    LLMService.chatWithEndpoint = origChatWithEndpoint;
    ContentExtractor.extractAnalyzableContentFromItem = origExtract;
    env.restore();
    if (prevZtoolkit === undefined) {
      delete globals.ztoolkit;
    } else {
      globals.ztoolkit = prevZtoolkit;
    }
  });

  it("checks every step and final output, including each JSON target, before skipping", async function () {
    const template = buildBuiltinMetadataExtractTemplate();
    const paper = env.createPaperItem({
      fields: { shortTitle: "existing", extra: "Summary: preserved" },
    });
    const item = paper as unknown as Zotero.Item;
    template.steps[0].actions = [
      {
        type: "writeNote",
        titleTemplate: "Report",
        contentSource: "step",
        writeMode: "overwrite",
      },
    ];
    paper._addExistingNote("<h1>Renamed</h1><p>Report text</p>", [
      "AI-Template:" + template.id,
    ]);
    const result = await inspectTemplateRun(template, item);
    expect(result.outputs.map((o) => o.exists)).to.deep.equal([
      true,
      true,
      true,
      false,
    ]);
    expect(result.shouldSkip).to.equal(false);
    paper.setField("extra", "Summary: preserved\nMethod: case study");
    expect((await executeTemplate(template, item)).status).to.equal("skipped");
    template.runStrategy = "always";
    const always = await inspectTemplateRun(template, item);
    expect(always.complete).to.equal(true);
    expect(always.shouldSkip).to.equal(false);
    template.finalActions = [];
    template.steps[0].actions = [];
    template.runStrategy = "auto";
    expect((await inspectTemplateRun(template, item)).shouldSkip).to.equal(
      false,
    );
  });

  it("keeps note targets distinct and rejects foreign, empty and incomplete notes", async function () {
    const template = createBlankProcessingTemplate("reports");
    template.identifier = "current";
    template.identifierAliases = ["previous"];
    const paper = env.createPaperItem({});
    const item = paper as unknown as Zotero.Item;
    const action = template.finalActions[0];
    if (action.type !== "writeNote") throw new Error("expected note");
    action.titleTemplate = "Main";
    template.steps[0].actions = [{ ...action, titleTemplate: "Details" }];
    paper._addExistingNote("<h1>Main</h1><p>Body</p>", [
      "AI-Template:previous",
    ]);
    paper._addExistingNote("<h1>Details</h1><p>Body</p>", [
      "AI-Template:unrelated",
    ]);
    paper._addExistingNote("<h1>Details</h1>", ["AI-Template:current"]);
    paper._addExistingNote("<h1>Details</h1><p>Body</p>", [
      "AI-Template:reports",
      "AI-Incomplete",
    ]);
    expect(
      (await inspectTemplateRun(template, item)).outputs.map((o) => o.exists),
    ).to.deep.equal([false, true]);
    paper._addExistingNote("<h1>Details</h1><p>Legacy</p>", []);
    expect((await inspectTemplateRun(template, item)).shouldSkip).to.equal(
      false,
    );
  });

  it("keeps completion independent from custom policy and invalidates removed output references", async function () {
    const template = buildBuiltinMetadataExtractTemplate();
    const item = env.createPaperItem({
      fields: { shortTitle: "keep" },
      tags: ["Reviewed: A"],
      collections: [11],
    }) as unknown as Zotero.Item;
    template.runStrategy = "custom";
    const key = listTemplateOutputs(template)[0].key;
    template.skipRules = {
      enabled: true,
      logic: "AND",
      conditions: [
        { type: "outputExists", outputKey: key, enabled: true },
        { type: "tagPrefix", value: "reviewed:", enabled: true },
        { type: "tagContains", value: "view", enabled: true },
        {
          type: "fieldContains",
          targetType: "standardField",
          fieldName: "shortTitle",
          value: "KEEP",
          enabled: true,
        },
        {
          type: "fieldEmpty",
          targetType: "extraKey",
          fieldName: "Method",
          enabled: true,
        },
        {
          type: "outsideTargetCollections",
          collectionIds: [20],
          enabled: true,
        },
      ],
    };
    const decision = await inspectTemplateRun(template, item);
    expect(decision.complete).to.equal(false);
    expect(decision.shouldSkip).to.equal(true);
    expect(decision.checks?.every((c) => c.matched)).to.equal(true);
    expect(
      (await inspectTemplateRun(template, item, undefined, true)).shouldSkip,
    ).to.equal(false);
    template.finalActions = [];
    expect((await inspectTemplateRun(template, item)).shouldSkip).to.equal(
      false,
    );
    template.skipRules.logic = "OR";
    expect((await inspectTemplateRun(template, item)).shouldSkip).to.equal(
      true,
    );
    template.skipRules.conditions = [
      { type: "outsideTargetCollections", enabled: true },
    ];
    expect((await inspectTemplateRun(template, item)).shouldSkip).to.equal(
      false,
    );
  });

  it("reuses renamed notes and preserves ordinary tags without crossing template boundaries", async function () {
    const oldPrefs = getPref("processingTemplates");
    const oldDeleted = getPref("deletedBuiltinTemplateIds");
    try {
      setPref("processingTemplates", "[]");
      setPref("deletedBuiltinTemplateIds", "[]");
      const template = createBlankProcessingTemplate("stable-note-test");
      template.identifier = "report_reverse";
      TemplateStore.saveTemplate(template);
      const paper = env.createPaperItem({});
      const context = buildEmptyContextSnapshot(
        template.id,
        template.name,
        "2026-12-29",
      );
      const action = {
        type: "writeNote" as const,
        titleTemplate: "Report",
        writeMode: "overwrite" as const,
        contentSource: "merged" as const,
        noteTags: ["AI-Template:wrong", "ordinary"],
      };
      await writeTemplateNote({
        item: paper as unknown as Zotero.Item,
        templateId: template.id,
        action,
        context,
        markdown: "first",
      });
      const note = env.createdNotes[0];
      expect(note.tags.map((tag) => tag.tag)).to.have.members([
        "AI-Template:report_reverse",
        "ordinary",
      ]);
      template.identifier = "renamed_note";
      TemplateStore.saveTemplate(template);
      await writeTemplateNote({
        item: paper as unknown as Zotero.Item,
        templateId: template.id,
        action,
        context,
        markdown: "second",
      });
      expect(env.createdNotes).to.have.lengthOf(1);
      expect(note.tags.map((tag) => tag.tag)).to.have.members([
        "AI-Template:renamed_note",
        "ordinary",
      ]);
      const other = createBlankProcessingTemplate("other-note-test");
      TemplateStore.saveTemplate(other);
      await writeTemplateNote({
        item: paper as unknown as Zotero.Item,
        templateId: other.id,
        action: { ...action, writeMode: "createNew" },
        context,
        markdown: "other",
      });
      expect(env.createdNotes).to.have.lengthOf(2);
      expect(note.html).to.include("second");
    } finally {
      setPref("processingTemplates", oldPrefs);
      setPref("deletedBuiltinTemplateIds", oldDeleted);
    }
  });

  it("preserves untagged and edited notes even on forced automatic writes", async function () {
    const paper = env.createPaperItem({});
    const template = createBlankProcessingTemplate("safe-note");
    const item = paper as unknown as Zotero.Item;
    const action = {
      type: "writeNote" as const,
      titleTemplate: "Report",
      contentSource: "merged" as const,
      writeMode: "overwrite" as const,
    };
    const context = buildEmptyContextSnapshot(
      template.id,
      template.name,
      "2026-12-31",
    );
    const hand = paper._addExistingNote("<h1>Report</h1><p>HAND_NOTES</p>", []);
    const write = () =>
      writeTemplateNote({
        item,
        templateId: template.id,
        action,
        context,
        markdown: "new",
        protection: { automatic: true },
      });
    await write().then(
      () => expect.fail(),
      (error) => expect(error.message).to.equal(getString("artifact-conflict")),
    );
    expect(hand.html).to.include("HAND_NOTES");
    expect(hand.tags).to.deep.equal([]);
    const owned = await writeTemplateNote({
      item,
      templateId: template.id,
      action: { ...action, writeMode: "createNew" },
      context,
      markdown: "old",
    });
    owned.note.setNote("<h1>Report</h1><p>edited</p>");
    await write().then(
      () => expect.fail(),
      (error) => expect(error.message).to.equal(getString("artifact-conflict")),
    );
    expect(owned.note.getNote()).to.include("edited");
  });

  it("prefers historically owned notes over ordinary notes with the new title", async function () {
    const oldPrefs = getPref("processingTemplates");
    const oldDeleted = getPref("deletedBuiltinTemplateIds");
    try {
      setPref("processingTemplates", "[]");
      setPref("deletedBuiltinTemplateIds", "[]");
      const template = createBlankProcessingTemplate("owned-note");
      TemplateStore.saveTemplate(template);
      const paper = env.createPaperItem({});
      const context = buildEmptyContextSnapshot(
        template.id,
        template.name,
        "2026-12-29",
      );
      const action = {
        type: "writeNote" as const,
        titleTemplate: "Old",
        writeMode: "overwrite" as const,
        contentSource: "merged" as const,
      };
      await writeTemplateNote({
        item: paper as unknown as Zotero.Item,
        templateId: template.id,
        action,
        context,
        markdown: "owned",
      });
      const owned = env.createdNotes[0];
      owned.tags.push({ tag: "AI-Template: renamed", type: 0 });
      const ordinary = paper._addExistingNote(
        "<h1>New</h1><p>ordinary</p>",
        [],
      );
      template.identifier = "renamed";
      TemplateStore.saveTemplate(template);
      await writeTemplateNote({
        item: paper as unknown as Zotero.Item,
        templateId: template.id,
        action: { ...action, titleTemplate: "New" },
        context,
        markdown: "updated",
      });
      expect(owned.html).to.include("updated");
      expect(owned.tags.map((tag) => tag.tag)).to.deep.equal([
        "AI-Template:renamed",
      ]);
      expect(ordinary.html).to.include("ordinary");
    } finally {
      setPref("processingTemplates", oldPrefs);
      setPref("deletedBuiltinTemplateIds", oldDeleted);
    }
  });

  it("defers library filenames until execution and skips an existing design.md without a model call", async function () {
    const template = createBlankProcessingTemplate("library-filename");
    template.inputs.libraryAllTags = true;
    template.inputs.libraryAllCollections = true;
    template.inputs.existingNotes = { enabled: true };
    const action: WriteMarkdownAction = {
      type: "writeMarkdown",
      destination: "localFolder",
      folderPath: "/vault",
      fileNameTemplate: "{{allTags}}.md",
      contentSource: "merged",
      writeMode: "overwrite",
    };
    template.finalActions = [action];
    const paper = env.createPaperItem({
      fields: { title: "paper" },
    });
    paper._addExistingNote("<h1>design</h1><p>text</p>", []);
    const item = paper as unknown as Zotero.Item;
    const originalIO = globals.IOUtils;
    const originalPath = globals.PathUtils;
    const probes: string[] = [];
    let reads = 0;
    globals.PathUtils = { join: (...parts: string[]) => parts.join("/") };
    globals.IOUtils = {
      exists: async (path: string) => {
        probes.push(path);
        return [
          "/vault/design.md",
          "/vault/AI.md",
          "/vault/### design_design_text.md",
        ].includes(path);
      },
      stat: async () => ({ size: 42 }),
    };
    globals.Zotero = {
      ...Zotero,
      Collections: {
        getByLibrary: () => [
          { id: 10, key: "C10", name: "AI", parentID: null, libraryID: 1 },
        ],
      },
      Tags: {
        getAll: async () => {
          reads++;
          return [{ tag: "design", type: 0 }];
        },
      },
    };
    try {
      const preview = await inspectTemplateRun(template, item);
      expect(preview.outputs[0].targetUnknown).to.equal(true);
      expect(preview.decisionPending).to.equal(true);
      expect(
        resolveTemplateStatusFromTasks([], template, preview).tooltip,
      ).to.include("运行时确定");
      expect(preview.shouldSkip).to.equal(false);
      expect(probes).to.deep.equal([]);
      expect(reads).to.equal(0);
      const result = await executeTemplate(template, item);
      expect(result.status).to.equal("skipped");
      expect(result.stepResults).to.deep.equal([]);
      expect(result.actionResults).to.deep.equal([]);
      expect(probes).to.deep.equal(["/vault/design.md"]);
      expect(reads).to.equal(1);
      for (const name of ["allCollections", "existingNotes"]) {
        action.fileNameTemplate = "{{" + name + "}}.md";
        expect((await executeTemplate(template, item)).status).to.equal(
          "skipped",
        );
      }
      expect(probes.slice(1)).to.deep.equal([
        "/vault/AI.md",
        "/vault/### design_design_text.md",
      ]);
      probes.length = 0;
      reads = 0;
      template.finalActions = [
        ...[
          "allCollections",
          "existingNotes",
          "steps.step-1.output",
          "chapter_index",
        ].map((name) => ({
          ...action,
          fileNameTemplate: "prefix-{{ " + name + " }}.md",
        })),
        { ...action, fileNameTemplate: "{{title}}.md" },
      ];
      const mixed = await inspectTemplateRun(template, item);
      expect(mixed.outputs.map((o) => o.targetUnknown)).to.deep.equal([
        true,
        true,
        true,
        true,
        undefined,
      ]);
      expect(mixed.decisionPending).to.equal(false);
      expect(probes).to.deep.equal(["/vault/paper.md"]);
      expect(reads).to.equal(0);
      template.runStrategy = "custom";
      template.skipRules = {
        enabled: true,
        logic: "OR",
        conditions: [{ enabled: true, type: "anyOutput" }],
      };
      const custom = await inspectTemplateRun(template, item);
      expect(custom.decisionPending).to.equal(true);
      expect(custom.checks?.[0].unknown).to.equal(true);
      template.skipRules.logic = "AND";
      template.skipRules.conditions.push({
        enabled: true,
        type: "fieldEmpty",
        targetType: "standardField",
        fieldName: "title",
      });
      expect(
        (await inspectTemplateRun(template, item)).decisionPending,
      ).to.equal(false);
    } finally {
      globals.IOUtils = originalIO;
      globals.PathUtils = originalPath;
    }
  });

  it("shares a root collection tree across batch rows only within the same library", async function () {
    const template = createBlankProcessingTemplate("root-collection");
    template.runStrategy = "custom";
    template.skipRules = {
      enabled: true,
      logic: "OR",
      conditions: [
        { type: "inTargetCollections", enabled: true, rootCollectionId: 10 },
      ],
    };
    const cache = new Map();
    const reads: number[] = [];
    const getByLibrary = Zotero.Collections.getByLibrary;
    globals.Zotero = {
      ...Zotero,
      Collections: {
        getByLibrary: (id: number) => {
          reads.push(id);
          return id === 1 ? getByLibrary(id) : [];
        },
      },
    };
    for (const libraryID of [1, 1, 2, 2]) {
      const item = {
        ...env.createPaperItem({ collections: [11] }),
        libraryID,
      } as unknown as Zotero.Item;
      const decision = await inspectTemplateRun(
        template,
        item,
        undefined,
        false,
        [],
        cache,
      );
      expect(decision.shouldSkip).to.equal(libraryID === 1);
    }
    expect(reads).to.deep.equal([1, 2]);
  });

  it("does not skip dynamic note targets based on a fallback title or shared tag", async function () {
    const template = createBlankProcessingTemplate("dynamic-note");
    const paper = env.createPaperItem({});
    const item = paper as unknown as Zotero.Item;
    paper._addExistingNote("<h1>Transformer Paper</h1><p>Body</p>", [
      getTemplateNoteTag(template.id),
    ]);
    const note = template.finalActions[0];
    if (note.type !== "writeNote") throw new Error("Expected note");
    for (const variable of [
      "previousOutput",
      "mergedOutput",
      "steps.step-1.output",
    ]) {
      note.titleTemplate = "{{ " + variable + " }}";
      const result = await inspectTemplateRun(template, item);
      expect(result.outputs[0].targetUnknown).to.equal(true);
      expect(result.complete).to.equal(false);
      expect(result.shouldSkip).to.equal(false);
    }
  });

  it("keeps multiple note outputs separate across repeated writes", async function () {
    const template = createBlankProcessingTemplate("multi-note-ownership");
    const first = template.finalActions[0];
    if (first.type !== "writeNote") throw new Error("Expected note");
    const second = {
      ...first,
      titleTemplate: nextNoteTitleTemplate(template),
      contentSource: "step" as const,
      stepId: "step-1",
    };
    template.finalActions = [first, second];
    const paper = env.createPaperItem({});
    const params = {
      template,
      item: paper as unknown as Zotero.Item,
      actions: template.finalActions,
      contextSnapshot: {
        ...buildEmptyContextSnapshot(template.id, template.name, "2026-12-29"),
        title: "Transformer Paper",
      },
      stepOutputs: { "step-1": "Step content" },
      mergedOutput: "Merged content",
    };
    await executeActionList(params);
    await executeActionList({ ...params, mergedOutput: "updated" });
    expect(env.createdNotes).to.have.lengthOf(2);
    expect(env.createdNotes[0].html)
      .to.include("[AI] Transformer Paper")
      .and.include("updated");
    expect(env.createdNotes[1].html)
      .to.include("[AI 2] Transformer Paper")
      .and.include("Step content");
    const result = await inspectTemplateRun(template, params.item);
    expect(result.complete).to.equal(true);
    expect(result.shouldSkip).to.equal(true);
  });

  it("treats note-less resumable zab:slot candidates as resumable in decideTemplateRun", function () {
    const template = createBlankProcessingTemplate("slot-resume-scan");
    template.runStrategy = "custom";
    template.skipRules = {
      enabled: true,
      logic: "OR",
      conditions: [{ type: "noteExists", enabled: true }],
    };
    template.finalActions = [
      {
        type: "writeNote",
        titleTemplate: "[AI] {{title}}",
        writeMode: "overwrite",
        contentSource: "merged",
        enableSlotResume: true,
      },
    ];
    template.steps = [
      {
        id: "ch",
        name: "Chapters",
        mode: "chapter_loop",
        includeInMergedOutput: true,
        promptTemplate: "Read {{chapter_title_zh}}",
      },
    ];
    const skeletonHtml = buildTemplateChapterSkeletonHtml({
      title: "[AI] Transformer Paper",
      templateId: template.id,
      stepId: "ch",
      chapters: [
        { id: "ch1", chapter_title_zh: "引言", chapter_title_en: "Intro" },
      ],
      slots: [{ id: "ch1", title: "引言" }],
    });
    const paper = env.createPaperItem({}) as unknown as Zotero.Item;
    const context = {
      ...buildEmptyContextSnapshot(template.id, template.name, "2027-01-02"),
      title: "Transformer Paper",
    };
    const decision = decideTemplateRun(
      template,
      paper,
      context,
      [
        {
          id: 42,
          html: skeletonHtml,
          tags: [
            { tag: getTemplateNoteTag(template.id) },
            { tag: INCOMPLETE_NOTE_TAG },
          ],
          dateModifiedMs: 1000,
        },
      ],
      [],
      false,
    );
    expect(decision.shouldSkip).to.equal(false);
    expect(decision.complete).to.equal(false);
    expect(decision.resume).to.equal(null);
    expect(decision.reason).to.equal(getString("template-run-resume"));
  });

  it("stops remaining result writes after an action fails or cancels", async function () {
    for (const failure of ["error", "cancel"] as const) {
      const controller = new AbortController();
      const writes: string[] = [];
      const template = {
        id: "action-failure",
        name: "Action failure",
        finalActions: [],
        steps: [],
      } as unknown as ProcessingTemplate;
      const actions = [
        {
          type: "writeNote",
          titleTemplate: "First",
          writeMode: "createNew",
          contentSource: "merged",
        },
        {
          type: "writeNote",
          titleTemplate: "Second",
          writeMode: "createNew",
          contentSource: "merged",
        },
      ] as const;
      let error: unknown;
      try {
        await executeActionList({
          template,
          item: env.createPaperItem({}) as unknown as Zotero.Item,
          actions: [...actions],
          contextSnapshot: buildEmptyContextSnapshot(
            template.id,
            template.name,
            "2026-12-27",
          ),
          stepOutputs: {},
          mergedOutput: "result",
          abortSignal: controller.signal,
          actionHandlers: {
            writeNote: async ({ action }) => {
              writes.push(action.titleTemplate);
              if (failure === "error") throw new Error("write failed");
              controller.abort();
              return { type: "writeNote", status: "completed" };
            },
          },
        });
      } catch (caught) {
        error = caught;
      }
      expect(error).to.be.instanceOf(Error);
      expect(writes).to.deep.equal(["First"]);
    }
  });

  it("runs a multi-step metadata-only template without reading attachments and binds endpointId", async function () {
    let extractCalled = false;
    ContentExtractor.extractAnalyzableContentFromItem = async () => {
      extractCalled = true;
      throw new Error("Should not touch PDF!");
    };

    const calls: Array<{
      endpointId?: string;
      prompt: string;
      staticPrefixBlocks?: string[];
      text: string;
      language?: string;
    }> = [];
    LLMService.generateWithEndpoint = async (endpointId, req) => {
      calls.push({
        endpointId,
        language: req.outputLanguage,
        prompt: req.prompt || "",
        staticPrefixBlocks: req.generation?.staticPrefixBlocks,
        text: req.content.kind === "text" ? req.content.text : "",
      });
      if (calls.length === 1) {
        return {
          text: "Core idea summary",
          providerId: "openai-compat",
          providerName: "Mock",
          model: "mock-model",
          generatedAt: "2026-12-19T00:00:00.000Z",
          warnings: [],
        };
      }
      if (calls.length === 2) {
        return {
          text: "Short headline",
          providerId: "openai-compat",
          providerName: "Mock",
          model: "mock-model",
          generatedAt: "2026-12-19T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: JSON.stringify({ tags: ["nlp", "AI-Fake", "Unknown"] }),
        providerId: "openai-compat",
        providerName: "Mock",
        model: "mock-model",
        generatedAt: "2026-12-19T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      outputLanguage: "日本語",
      id: "multi-no-pdf",
      name: "多轮元数据模板",
      enabled: true,
      endpointId: "ep-bound-1",
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: ["Citation Key"],
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: true,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "核心总结",
          mode: "single",
          sectionTitleTemplate: "## 核心",
          includeInMergedOutput: true,
          promptTemplate:
            "Title={{title}} Key={{extra.citation key}} Tags={{allTags}} Colls={{allCollections}}",
        },
        {
          id: "s2",
          name: "一句话",
          mode: "single",
          sectionTitleTemplate: "## 一句话",
          includeInMergedOutput: true,
          promptTemplate: "Refine: {{steps.s1.output}} / {{previousOutput}}",
        },
        {
          id: "s3",
          name: "标签建议",
          mode: "single",
          includeInMergedOutput: false,
          promptTemplate: "Suggest tags for {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[总结] {{title}} ({{year}})",
          writeMode: "overwrite",
          contentSource: "merged",
        },
        {
          type: "writeField",
          targetType: "extraKey",
          fieldName: "AI-Headline",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "s2",
        },
        {
          type: "addTags",
          sourceStepId: "s3",
          allowCreateNew: false,
          writeMode: "append",
        },
      ],
    };

    const result = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );

    expect(extractCalled).to.equal(false);
    expect(result.status).to.equal("completed");
    expect(calls).to.have.lengthOf(3);
    expect(calls[0].endpointId).to.equal("ep-bound-1");
    expect(calls.map((call) => call.language)).to.deep.equal([
      "日本語",
      "日本語",
      "日本語",
    ]);
    expect(calls[0].text).to.equal("");
    expect(calls[0].prompt).to.include("Key=vaswani2017");
    expect(calls[0].prompt).to.include(
      "Tags=[见上文 <LibraryContext> 中的文库现有标签]",
    );
    expect(calls[0].prompt).to.include(
      "Colls=[见上文 <LibraryContext> 中的文库现有合集]",
    );
    const layer1 = calls[0].staticPrefixBlocks?.[0] || "";
    expect(layer1).to.include("<LibraryContext>");
    expect(layer1).to.include("NLP");
    expect(layer1).to.not.include("AI-Summary");
    expect(layer1).to.include("AI\nAI / NLP");
    expect(calls[1].prompt).to.include(
      "Refine: Core idea summary / Core idea summary",
    );

    expect(env.createdNotes).to.have.lengthOf(1);
    expect(env.createdNotes[0].html).to.include(
      "[总结] Transformer Paper (2017)",
    );
    expect(env.createdNotes[0].tags.map((t) => t.tag)).to.include(
      getTemplateNoteTag("multi-no-pdf"),
    );

    expect(paper._fields.extra).to.include("AI-Headline: Short headline");
    expect(paper._fields.extra).to.include("Citation Key: vaswani2017");

    const addTagsResult = result.actionResults.find(
      (r) => r.type === "addTags",
    );
    expect(addTagsResult?.status).to.equal("completed");
    expect(addTagsResult?.valueChanged).to.equal(true);
    expect(paper.getTags().map((t) => t.tag)).to.deep.equal(["NLP"]);
  });

  it("supports skip rules, forceOverwrite, and note writeModes (overwrite / append / createNew)", async function () {
    const paper = env.createPaperItem({});
    const existing = paper._addExistingNote(
      "<h1>[总结] Transformer Paper</h1><p>Old body</p>",
      [getTemplateNoteTag("tpl-notes")],
    );

    LLMService.generate = async () => ({
      text: "New body",
      providerId: "openai",
      providerName: "Mock",
      model: "m",
      generatedAt: "2026-12-19T00:00:00.000Z",
      warnings: [],
    });

    const baseTemplate: ProcessingTemplate = {
      id: "tpl-notes",
      name: "笔记模式测试",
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
      runStrategy: "custom",
      skipRules: {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[总结] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Summarize {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[总结] {{title}}",
          writeMode: "append",
          contentSource: "merged",
        },
      ],
    };

    const skipped = await executeTemplate(
      baseTemplate,
      paper as unknown as Zotero.Item,
    );
    expect(skipped.status).to.equal("skipped");
    expect(skipped.skipResult?.shouldSkip).to.equal(true);

    await recordRevision(existing as unknown as Zotero.Item, existing.html);
    const appended = await executeTemplate(
      baseTemplate,
      paper as unknown as Zotero.Item,
      { forceOverwrite: true },
    );
    expect(appended.status).to.equal("completed");
    expect(existing.html).to.include("Old body");
    expect(existing.html).to.include("New body");
    expect(existing.html).to.include("<hr/>");

    const overwrittenTemplate: ProcessingTemplate = {
      ...baseTemplate,
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[总结] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
    };
    await executeTemplate(
      overwrittenTemplate,
      paper as unknown as Zotero.Item,
      { forceOverwrite: true },
    );
    expect(existing.html).to.not.include("Old body");
    expect(existing.html).to.include("New body");

    const createNewTemplate: ProcessingTemplate = {
      ...baseTemplate,
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[总结] {{title}}",
          writeMode: "createNew",
          contentSource: "merged",
        },
      ],
    };
    await executeTemplate(createNewTemplate, paper as unknown as Zotero.Item, {
      forceOverwrite: true,
    });
    expect(paper.getNotes()).to.have.lengthOf(2);
  });

  it("only reports a slot update after saving changed content", async function () {
    const parent = env.createPaperItem({});
    const note = await env.createNote(parent, "<h1>Test</h1>", []);
    let saves = 0;
    const params = {
      parentItem: parent as unknown as Zotero.Item,
      templateId: "tpl-note",
      note: note as unknown as Zotero.Item,
      onSaved: async () => {
        saves++;
      },
    };
    await updateTemplateSlotNote({ ...params, updater: (html) => html });
    expect(saves).to.equal(0);
    await updateTemplateSlotNote({
      ...params,
      updater: (html) => html + "<p>Changed</p>",
    });
    expect(saves).to.equal(1);
  });

  it("resumes unfinished chapter_loop zab:slot skeleton notes even when skipRules are enabled", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper fulltext",
      isBase64: false,
      kind: "pdf",
    });

    const paper = env.createPaperItem({});
    const chapters = [
      { id: "ch1", chapter_title_zh: "引言", chapter_title_en: "Introduction" },
      { id: "ch2", chapter_title_zh: "方法", chapter_title_en: "Method" },
    ];
    const skeleton = buildTemplateChapterSkeletonHtml({
      title: "[精读] Transformer Paper",
      templateId: "tpl-chapter",
      stepId: "ch_step",
      chapters,
      slots: [
        {
          id: "ch_step_ch1",
          title: "1. 引言",
          prompt: "p1",
          phaseId: "ch_step",
          phaseTitle: "章节",
          phaseType: "sequential_dynamic",
          status: "pending",
        },
        {
          id: "ch_step_ch2",
          title: "2. 方法",
          prompt: "p2",
          phaseId: "ch_step",
          phaseTitle: "章节",
          phaseType: "sequential_dynamic",
          status: "pending",
        },
      ],
    });
    const partialHtml = fillDeepReadSlot(
      skeleton,
      "ch_step_ch1",
      "Intro already done.",
      "1. 引言",
      "done",
    );
    const note = paper._addExistingNote(partialHtml, [
      getTemplateNoteTag("tpl-chapter"),
    ]);

    const chatCalls: string[] = [];
    const chatLanguages: Array<string | undefined> = [];
    LLMService.chat = async (req) => {
      chatLanguages.push(req.outputLanguage);
      const lastMsg = req.conversation[req.conversation.length - 1].content;
      chatCalls.push(lastMsg);
      return {
        text: "Method analysis completed.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-19T00:00:00.000Z",
        warnings: [],
      };
    };

    const template: ProcessingTemplate = {
      id: "tpl-chapter",
      name: "逐章续跑测试",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      runStrategy: "custom",
      skipRules: {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[精读] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      steps: [
        {
          id: "ch_step",
          name: "逐章精读",
          mode: "chapter_loop",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}} ({{chapter_title_en}})",
          chapterConfig: {
            chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
            maxChapters: 12,
            contextPolicy: "full_history",
          },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );
    expect(res.status).to.equal("completed");
    expect(res.resumed).to.equal(true);
    // 跳过规划与已完成的 ch1，仅执行 ch2
    expect(chatCalls).to.have.lengthOf(1);
    expect(chatLanguages).to.deep.equal([undefined]);
    expect(chatCalls[0]).to.include("Read 方法 (Method)");
    expect(note.html).to.include("Intro already done.");
    expect(note.html).to.include("Method analysis completed.");
    expect(note.html).to.include("zab:slot:ch_step_ch2:done");
  });

  it("throws explicitly instead of fabricating chapters when chapter planning returns invalid JSON", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full text",
      isBase64: false,
      kind: "pdf",
    });
    LLMService.chat = async () => ({
      text: "Sorry, I cannot read this paper.",
      providerId: "openai",
      providerName: "Mock",
      model: "m",
      generatedAt: "2026-12-19T00:00:00.000Z",
      warnings: [],
    });

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-bad-plan",
      name: "错误规划测试",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            maxChapters: 12,
            contextPolicy: "none",
          },
        },
      ],
      finalActions: [],
    };

    let caughtError: (Error & { suppressTaskRetry?: boolean }) | null = null;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item);
    } catch (error) {
      caughtError = error as Error & { suppressTaskRetry?: boolean };
    }
    expect(caughtError).to.not.equal(null);
    expect(caughtError?.name).to.equal("TemplateChapterPlanningError");
    expect(caughtError?.suppressTaskRetry).to.equal(true);
    expect(env.createdNotes).to.have.lengthOf(0);
  });

  it("caps planned chapters to maxChapters, passes full_history context, and delegates registered actionHandlers", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full text",
      isBase64: false,
      kind: "pdf",
    });

    const conversationLengths: number[] = [];
    const reasoningEfforts: Array<string | undefined> = [];
    let callCount = 0;
    LLMService.chat = async (req) => {
      callCount++;
      conversationLengths.push(req.conversation.length);
      reasoningEfforts.push(req.generation?.reasoningEffort);
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "ch1", chapter_title_zh: "一", chapter_title_en: "One" },
              { id: "ch2", chapter_title_zh: "二", chapter_title_en: "Two" },
              { id: "ch3", chapter_title_zh: "三", chapter_title_en: "Three" },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-19T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: `Body ${callCount}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-19T00:00:00.000Z",
        warnings: [],
      };
    };

    let handlerCalledWith = "";
    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-cap-history",
      name: "章节上限与历史",
      enabled: true,
      generationOverrides: { reasoningEffort: "high" },
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            maxChapters: 2,
            contextPolicy: "full_history",
          },
        },
      ],
      finalActions: [
        {
          type: "addTags",
          sourceStepId: "ch",
          allowCreateNew: false,
          writeMode: "append",
        },
      ],
    };

    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        actionHandlers: {
          addTags: async ({ action, stepOutputs }) => {
            handlerCalledWith = stepOutputs[action.sourceStepId] || "";
            return { type: "addTags", status: "completed", detail: "ok" };
          },
        },
      },
    );

    expect(res.status).to.equal("completed");
    expect(res.stepResults[0].chapters).to.have.lengthOf(2);
    // 规划 1 条消息；第 1 章 1 条；第 2 章带入第 1 章的问答共 3 条
    expect(conversationLengths).to.deep.equal([1, 1, 3]);
    expect(reasoningEfforts).to.deep.equal(["high", "high", "high"]);
    expect(handlerCalledWith).to.include("Body 2");
    expect(handlerCalledWith).to.include("Body 3");
    expect(res.actionResults[0].status).to.equal("completed");
  });

  it("uses template PDF mode, sets skipOutputLanguage on pure taxonomy steps, and preserves resumed history & markdown", async function () {
    const origGetEndpoint = LLMEndpointManager.getEndpoint;
    let capturedPdfMode: string | undefined;
    let capturedSkipOutputLanguage: boolean | undefined;

    try {
      LLMEndpointManager.getEndpoint = (id: string) =>
        id === "ep-mineru"
          ? ({
              id: "ep-mineru",
              name: "MinerU Ep",
              providerType: "openai-compat",
              apiUrl: "https://example.com",
              apiKey: "k",
              model: "m",
              enabled: true,
              createdAt: "",
              updatedAt: "",
            } as ReturnType<typeof LLMEndpointManager.getEndpoint>)
          : undefined;
      ContentExtractor.extractAnalyzableContentFromItem = async (
        _item,
        _preferBase64,
        mode,
      ) => (
        (capturedPdfMode = mode),
        {
          content: `mode=${mode}`,
          isBase64: false,
          kind: "pdf",
        }
      );
      LLMService.generateWithEndpoint = async (_epId, req) => {
        capturedSkipOutputLanguage = req.skipOutputLanguage;
        return {
          text: JSON.stringify({ tags: ["NLP"] }),
          providerId: "openai-compat",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-20T00:00:00.000Z",
          warnings: [],
        };
      };

      const paper = env.createPaperItem({});
      const taxTpl: ProcessingTemplate = {
        id: "tpl-bound-tax",
        name: "Bound Taxonomy",
        enabled: true,
        endpointId: "ep-mineru",
        pdfModeOverride: "text",
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          itemTags: false,
          libraryAllTags: true,
          libraryAllCollections: false,
          attachmentFulltext: true,
        },
        skipRules: { enabled: false, logic: "OR", conditions: [] },
        steps: [
          {
            id: "tag_step",
            name: "Tags",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Tags for {{title}}",
          },
        ],
        finalActions: [
          {
            type: "addTags",
            sourceStepId: "tag_step",
            allowCreateNew: false,
            writeMode: "append",
          },
        ],
      };

      const taxRes = await executeTemplate(
        taxTpl,
        paper as unknown as Zotero.Item,
      );
      expect(taxRes.status).to.equal("completed");
      expect(capturedPdfMode).to.equal("text");
      expect(capturedSkipOutputLanguage).to.equal(true);
    } finally {
      LLMEndpointManager.getEndpoint = origGetEndpoint;
    }

    // Verify resumed chapter history reconstruction and Markdown/math preservation
    const slotHtml = [
      "<!-- zab:slot:ch_1:done -->",
      "<h2>1. 引言</h2>",
      '<p>Core <strong>bold</strong> &amp; <em>italic</em> with <span class="math">$x &lt; y$</span></p>',
      "<ul><li>Item A</li><li>Item B</li></ul>",
      '<pre class="math">$$E = mc^2$$</pre>',
      "<!-- zab:slot:ch_1:end -->",
    ].join("\n");
    const restoredMd = extractSlotInnerMarkdown(slotHtml, "ch_1");
    expect(restoredMd).to.include("**bold**");
    expect(restoredMd).to.include("*italic*");
    expect(restoredMd).to.include("&");
    expect(restoredMd).to.include("$x < y$");
    expect(restoredMd).to.include("- Item A");
    expect(restoredMd).to.include("E = mc^2");

    // Verify findResumableTemplateNote ignores skeleton belonging to another template
    const paper2 = env.createPaperItem({ id: 2 });
    const otherSkeleton = buildTemplateChapterSkeletonHtml({
      title: "[精读] Transformer Paper",
      templateId: "other-tpl",
      stepId: "s1",
      chapters: [{ id: "c1", chapter_title_zh: "一", chapter_title_en: "One" }],
      slots: [
        {
          id: "s1_c1",
          title: "1. 一",
          prompt: "p",
          phaseId: "s1",
          phaseTitle: "S1",
          phaseType: "sequential_dynamic",
          status: "pending",
        },
      ],
    });
    paper2._addExistingNote(otherSkeleton, [getTemplateNoteTag("other-tpl")]);
    const foundOther = await findResumableTemplateNote({
      item: paper2 as unknown as Zotero.Item,
      templateId: "my-tpl",
      titleTemplate: "[精读] {{title}}",
      context: {
        ...buildEmptyContextSnapshot("my-tpl", "MyTpl", "2026-12-20"),
        title: "Transformer Paper",
      },
    });
    expect(foundOther).to.equal(null);

    // Verify resumed chapter_loop passes prior chapter conversation into next chapter
    const paper3 = env.createPaperItem({ id: 3 });
    const skel3 = buildTemplateChapterSkeletonHtml({
      title: "[精读] Transformer Paper",
      templateId: "tpl-resume-hist",
      stepId: "ch",
      chapters: [
        { id: "c1", chapter_title_zh: "引言", chapter_title_en: "Intro" },
        { id: "c2", chapter_title_zh: "方法", chapter_title_en: "Method" },
      ],
      slots: [
        {
          id: "ch_c1",
          title: "1. 引言",
          prompt: "p1",
          phaseId: "ch",
          phaseTitle: "Ch",
          phaseType: "sequential_dynamic",
          status: "pending",
        },
        {
          id: "ch_c2",
          title: "2. 方法",
          prompt: "p2",
          phaseId: "ch",
          phaseTitle: "Ch",
          phaseType: "sequential_dynamic",
          status: "pending",
        },
      ],
    });
    paper3._addExistingNote(
      fillDeepReadSlot(
        skel3,
        "ch_c1",
        "Done **intro** text.",
        "1. 引言",
        "done",
      ),
      [getTemplateNoteTag("tpl-resume-hist")],
    );

    let capturedConversationLen = 0;
    let capturedAssistantMsg = "";
    LLMService.chat = async (req) => {
      capturedConversationLen = req.conversation.length;
      capturedAssistantMsg = req.conversation[1]?.content || "";
      return {
        text: "Method done.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-20T00:00:00.000Z",
        warnings: [],
      };
    };

    await executeTemplate(
      {
        id: "tpl-resume-hist",
        name: "Resume History",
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
            id: "ch",
            name: "Ch",
            mode: "chapter_loop",
            includeInMergedOutput: true,
            promptTemplate: "Read {{chapter_title_zh}}",
            chapterConfig: {
              maxChapters: 12,
              contextPolicy: "full_history",
            },
          },
        ],
        finalActions: [
          {
            type: "writeNote",
            titleTemplate: "[精读] {{title}}",
            writeMode: "overwrite",
            contentSource: "merged",
            enableSlotResume: true,
          },
        ],
      },
      paper3 as unknown as Zotero.Item,
    );
    expect(capturedConversationLen).to.equal(3);
    expect(capturedAssistantMsg).to.include("**intro**");
  });

  it("executes writeField json mode via builtin metadata extract template and skips output language", async function () {
    let capturedSkipOutputLanguage: boolean | undefined;
    LLMService.generate = async (req) => {
      capturedSkipOutputLanguage = req.skipOutputLanguage;
      return {
        text: '```json\n{"shortTitle":"Transformer","Summary":"Attention replaces recurrence.","Method":"Encoder-decoder self-attention"}\n```',
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({
      fields: {
        title: "Attention Is All You Need",
        abstractNote: "We propose the Transformer.",
        date: "2017",
        extra: "Citation Key: vaswani2017",
      },
    });
    let saveCount = 0;
    paper.saveTx = async () => {
      saveCount++;
    };

    const template = buildBuiltinMetadataExtractTemplate();
    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );

    expect(res.status).to.equal("completed");
    expect(capturedSkipOutputLanguage).to.equal(true);
    expect(paper._fields.shortTitle).to.equal("Transformer");
    expect(paper._fields.extra).to.equal(
      "Citation Key: vaswani2017\nSummary: Attention replaces recurrence.\nMethod: Encoder-decoder self-attention",
    );
    expect(saveCount).to.equal(1);
    expect(res.actionResults).to.have.lengthOf(1);
    expect(res.actionResults[0].type).to.equal("writeField");
    expect(res.actionResults[0].status).to.equal("completed");
    expect(res.actionResults[0].valueChanged).to.equal(true);
    expect(res.actionResults[0].detail).to.include(
      getString("template-fields-result-summary", {
        args: { written: 3, unchanged: 0, skipped: 0 },
      }),
    );
  });

  it("does not skip output language when a json writeField step is also consumed by writeNote or text writeField", async function () {
    const flags: boolean[] = [];
    LLMService.generate = async (req) => {
      flags.push(Boolean(req.skipOutputLanguage));
      return {
        text: '{"shortTitle":"Short"}',
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-mixed-json-text",
      name: "Mixed",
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
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          mode: "json",
          sourceStepId: "s1",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "s1",
          mappings: [
            {
              jsonKey: "shortTitle",
              targetType: "standardField",
              fieldName: "shortTitle",
              writeMode: "overwrite",
            },
          ],
        },
        {
          type: "writeField",
          mode: "text",
          targetType: "extraKey",
          fieldName: "Raw",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "s1",
        },
      ],
    };

    await executeTemplate(template, paper as unknown as Zotero.Item);
    expect(flags).to.deep.equal([false]);
  });

  it("throws when writeField json mode references a missing sourceStepId", async function () {
    LLMService.generate = async () => ({
      text: '{"shortTitle":"Short"}',
      providerId: "openai",
      providerName: "Mock",
      model: "m",
      generatedAt: "2026-12-25T00:00:00.000Z",
      warnings: [],
    });

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-missing-json-src",
      name: "Missing Source",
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
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          mode: "json",
          sourceStepId: "nonexistent",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
          contentSource: "step",
          mappings: [],
        },
      ],
    };

    let thrownMessage = "";
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item);
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }
    expect(thrownMessage).to.include(
      getString("template-error-missing-content-source", {
        args: { step: "Missing Source", stepId: "nonexistent" },
      }),
    );
  });

  it("sends systemPrompt + responseFormat for chapter planning and falls back when unsupported", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full paper text for planning.",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const planningRequests: Array<{
      systemPrompt?: string;
      userPrompt?: string;
      responseFormat?: unknown;
    }> = [];
    let callIdx = 0;
    LLMService.chat = async (req) => {
      callIdx++;
      if (callIdx <= 2) {
        planningRequests.push({
          systemPrompt: req.generation?.systemPrompt,
          userPrompt: req.conversation[0]?.content,
          responseFormat: req.generation?.responseFormat,
        });
      }
      if (callIdx === 1) {
        throw Object.assign(
          new Error(
            "400 invalid_request_error: response_format is not supported",
          ),
          { name: "LLMApiCallError", requestDiagnostics: { httpStatus: 400 } },
        );
      }
      if (callIdx === 2) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "引言",
                chapter_title_en: "Introduction",
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: "Chapter 1 analysis.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    expect(
      isStructuredOutputUnsupportedError(
        Object.assign(new Error("Request aborted"), { name: "AbortError" }),
      ),
    ).to.equal(false);

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-structured-fallback",
      name: "Structured Fallback",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            planningPreference: "优先合并附录",
            chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
            maxChapters: 12,
            contextPolicy: "none",
          },
        },
      ],
      finalActions: [],
    };

    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );
    expect(res.status).to.equal("completed");
    expect(planningRequests).to.have.lengthOf(2);
    expect(planningRequests[0].systemPrompt).to.equal(getGlobalSystemPrompt());
    expect(planningRequests[0].userPrompt).to.include("优先合并附录");
    expect(planningRequests[0].responseFormat).to.deep.equal(
      CHAPTER_PLAN_RESPONSE_FORMAT,
    );
    expect(planningRequests[1].systemPrompt).to.equal(getGlobalSystemPrompt());
    expect(planningRequests[1].userPrompt).to.include("优先合并附录");
    expect(planningRequests[1].responseFormat).to.equal(undefined);
  });

  it("throws TemplateChapterPlanningEmptyError when model returns explicit empty chapters", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Unreadable or blank paper",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });
    LLMService.chat = async () => ({
      text: '{"chapters": []}',
      providerId: "openai",
      providerName: "Mock",
      model: "m",
      generatedAt: "2026-12-25T00:00:00.000Z",
      warnings: [],
    });

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-empty-plan",
      name: "Empty Plan",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            maxChapters: 12,
            contextPolicy: "none",
          },
        },
      ],
      finalActions: [],
    };

    let caught: (Error & { suppressTaskRetry?: boolean }) | null = null;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item);
    } catch (error) {
      caught = error as Error & { suppressTaskRetry?: boolean };
    }
    expect(caught?.name).to.equal("TemplateChapterPlanningEmptyError");
    expect(caught?.suppressTaskRetry).to.equal(true);
    expect(caught?.message).to.include(
      getString("template-error-chapter-planning-empty"),
    );
    expect(env.createdNotes).to.have.lengthOf(0);
  });

  it("plans from MinerU heading tree without sending full text, enriches charCount, and falls back when tree plan is empty", async function () {
    const mineruMd = [
      "# Paper Title",
      "",
      "## 1. Introduction",
      "Intro body with enough characters to make the heading tree usable for planning.",
      "",
      "## 2. Method",
      "Method body detailing the architecture and training objective in full depth.",
      "",
      "### 2.1 Attention",
      "Scaled dot-product attention formulation and multi-head projection details.",
    ].join("\n");

    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: mineruMd,
      isBase64: false,
      kind: "pdf",
      textSource: "mineru-markdown",
    });

    const seenPlans: Array<{
      contentText: string;
      userMsg: string;
      sysPrompt: string;
    }> = [];
    let callNum = 0;
    LLMService.chat = async (req) => {
      callNum++;
      if (callNum === 1) {
        seenPlans.push({
          contentText:
            req.content.kind === "text" ? req.content.text : "INLINE",
          userMsg: req.conversation[0]?.content || "",
          sysPrompt: req.generation?.systemPrompt || "",
        });
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "引言",
                chapter_title_en: "Introduction",
                sourceHeadingIds: ["h2"],
              },
              {
                id: "ch2",
                chapter_title_zh: "方法",
                chapter_title_en: "Method",
                sourceHeadingIds: ["h3", "h4"],
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: `Body ${callNum}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({});
    const confirmInfos: Array<{
      usedHeadingTree: boolean;
      charCounts: Array<number | undefined>;
    }> = [];
    const template: ProcessingTemplate = {
      id: "tpl-mineru-tree",
      name: "MinerU Tree",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            maxChapters: 12,
            contextPolicy: "none",
            confirmChaptersBeforeRun: true,
          },
        },
      ],
      finalActions: [],
    };

    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        confirmChapters: async (req) => {
          confirmInfos.push({
            usedHeadingTree: req.usedHeadingTree,
            charCounts: req.chapters.map((c) => c.charCount),
          });
          return req.chapters;
        },
      },
    );
    expect(res.status).to.equal("completed");
    expect(seenPlans).to.have.lengthOf(1);
    expect(seenPlans[0].contentText).to.equal("");
    expect(seenPlans[0].userMsg).to.include("[h2]");
    expect(seenPlans[0].sysPrompt).to.include("sourceHeadingIds");
    expect(confirmInfos).to.have.lengthOf(1);
    expect(confirmInfos[0].usedHeadingTree).to.equal(true);
    expect(confirmInfos[0].charCounts[0]).to.be.greaterThan(0);
    expect(confirmInfos[0].charCounts[1]).to.be.greaterThan(0);

    // Fallback to full text when heading tree planning returns empty
    let fallbackCall = 0;
    const fallbackContents: string[] = [];
    LLMService.chat = async (req) => {
      fallbackCall++;
      if (fallbackCall <= 2) {
        fallbackContents.push(
          req.content.kind === "text" ? "EMPTY_TEXT" : "FULL_INLINE",
        );
      }
      if (fallbackCall === 1) {
        return {
          text: '{"chapters":[]}',
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      if (fallbackCall === 2) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "全文",
                chapter_title_en: "Whole paper",
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: "Fallback analysis.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const resFallback = await executeTemplate(
      {
        ...template,
        id: "tpl-mineru-fallback",
        steps: [
          {
            ...template.steps[0],
            chapterConfig: { maxChapters: 12, contextPolicy: "none" },
          },
        ],
      },
      paper as unknown as Zotero.Item,
    );
    expect(resFallback.status).to.equal("completed");
    expect(fallbackContents).to.deep.equal(["EMPTY_TEXT", "FULL_INLINE"]);
  });

  it("supports confirmChaptersBeforeRun editing and aborts without writing note on cancel", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const promptsSeen: string[] = [];
    let callCount = 0;
    LLMService.chat = async (req) => {
      callCount++;
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "引言",
                chapter_title_en: "Intro",
              },
              {
                id: "ch2",
                chapter_title_zh: "参考文献",
                chapter_title_en: "References",
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      promptsSeen.push(req.conversation[0]?.content || "");
      return {
        text: "Confirmed analysis.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-confirm",
      name: "Confirm Chapters",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
            maxChapters: 12,
            contextPolicy: "none",
            confirmChaptersBeforeRun: true,
          },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    const stages: string[] = [];
    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
      {
        onProgress: (info) => stages.push(info.stage),
        confirmChapters: async () => [
          {
            id: "ch1",
            chapter_title_zh: "修订后引言",
            chapter_title_en: "Revised Intro",
          },
        ],
      },
    );
    expect(res.status).to.equal("completed");
    expect(stages).to.include("chapter-confirming");
    expect(promptsSeen).to.deep.equal(["Read 修订后引言"]);

    // Cancel flow: must abort without creating note
    const paperCancel = env.createPaperItem({ id: 20 });
    callCount = 0;
    let cancelErr: (Error & { suppressTaskRetry?: boolean }) | null = null;
    try {
      await executeTemplate(template, paperCancel as unknown as Zotero.Item, {
        confirmChapters: async () => null,
      });
    } catch (error) {
      cancelErr = error as Error & { suppressTaskRetry?: boolean };
    }
    expect(cancelErr?.name).to.equal("AbortError");
    expect(cancelErr?.suppressTaskRetry).to.equal(true);
    expect(paperCancel.getNotes()).to.have.lengthOf(0);
  });

  it("manages chapter_loop and follow-up single steps in one zab:slot skeleton, resumes mid-single failure, and finalizes losslessly", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-unified-slots",
      name: "Unified Slots",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "chapter_reading",
          name: "逐章精读",
          mode: "chapter_loop",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: {
            chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
            maxChapters: 12,
            contextPolicy: "full_history",
          },
        },
        {
          id: "q_core",
          name: "核心贡献判断",
          mode: "single",
          sectionTitleTemplate: "## 核心贡献判断",
          includeInMergedOutput: true,
          promptTemplate: "Evaluate contribution",
        },
        {
          id: "q_limits",
          name: "局限与疑问",
          mode: "single",
          sectionTitleTemplate: "## 局限与疑问",
          includeInMergedOutput: true,
          promptTemplate: "Evaluate limitations: {{previousOutput}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          noteTags: ["Custom-DeepRead"],
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    let chatCalls = 0;
    LLMService.chat = async () => {
      chatCalls++;
      if (chatCalls === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "引言",
                chapter_title_en: "Intro",
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: "### 本章作用\n\nIntro chapter body.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    let genCalls = 0;
    LLMService.generate = async () => {
      genCalls++;
      if (genCalls === 1) {
        return {
          text: "### 核心亮点\n\nStrong contribution.",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      throw new Error("Transient failure on q_limits");
    };

    // First run fails at q_limits; chapter and q_core stay persisted as done
    const saved: number[] = [];
    let firstError: Error | null = null;
    try {
      await executeTemplate(template, paper as unknown as Zotero.Item, {
        onActionResult: (result) => {
          if (result.slotCreated && result.noteId) saved.push(result.noteId);
        },
      });
    } catch (error) {
      firstError = error as Error;
    }
    expect(firstError?.message).to.include("Transient failure on q_limits");
    expect(env.createdNotes).to.have.lengthOf(1);
    expect(saved).to.deep.equal([env.createdNotes[0].id]);
    const note = env.createdNotes[0];
    note.addTag(INCOMPLETE_NOTE_TAG);
    expect(note.html).to.include("zab:slot:chapter_reading_ch1:done");
    expect(note.html).to.include("zab:slot:step_q_core:done");
    expect(note.html).to.include("zab:slot:step_q_limits:error");

    // Second run resumes directly at q_limits without re-running chat or q_core
    chatCalls = 0;
    genCalls = 0;
    let resumedPrompt = "";
    LLMService.generate = async (request) => {
      genCalls++;
      resumedPrompt = request.prompt ?? "";
      return {
        text: "### 局限\n\nLimited dataset.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const resumedRes = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );
    expect(resumedRes.status).to.equal("completed");
    expect(resumedRes.resumed).to.equal(true);
    expect(chatCalls).to.equal(0);
    expect(genCalls).to.equal(1);
    expect(resumedPrompt).to.include("Strong contribution.");
    expect(resumedRes.contextSnapshot.stepOutputs.chapter_reading).to.include(
      "Intro chapter body.",
    );
    expect(resumedRes.lastResponse?.text).to.include("Limited dataset.");
    expect(resumedRes.lastResponse).to.equal(
      resumedRes.stepResults[2].response,
    );
    expect(note.html).to.include("zab:template-plan:");
    expect(note.html).to.include("zab:slot:chapter_reading_ch1:done");
    expect(note.html).to.include("zab:slot:step_q_core:done");
    expect(note.html).to.include("zab:slot:step_q_limits:done");
    expect(note.html).to.include("ZOTERO_AIUTO_LLM_BLOCK_BEGIN::v1::");
    const planIdx = note.html.indexOf("<!-- zab:template-plan:");
    const headingMatch = note.html.match(/<h1>\[精读\][\s\S]*?<\/h1>/i);
    const headingIdx = headingMatch ? note.html.indexOf(headingMatch[0]) : -1;
    const sourceIdx = note.html.indexOf('data-zotero-aiuto-llm-source="v1"');
    expect(planIdx).to.be.greaterThan(-1);
    expect(headingIdx).to.be.greaterThan(-1);
    expect(planIdx).to.be.lessThan(headingIdx);
    expect(headingIdx).to.be.lessThan(sourceIdx);
    expect(note.tags.map((t) => t.tag)).to.not.include(INCOMPLETE_NOTE_TAG);
    expect(note.tags.map((t) => t.tag)).to.include("Custom-DeepRead");
    expect(resumedRes.actionResults[0]).to.include({
      type: "writeNote",
      status: "completed",
      noteId: note.id,
    });
  });

  it("parses only zab:template-plan metadata with chapter_title_zh/chapter_title_en fields", async function () {
    const templateMeta = buildTemplatePlanMetadataComment({
      templateId: "tpl-current",
      stepId: "ch",
      chapters: [
        { id: "ch1", chapter_title_zh: "引言", chapter_title_en: "Intro" },
      ],
    });
    const oldFieldPayloadHtml = `<!-- zab:template-plan:${encodeURIComponent(
      JSON.stringify({
        templateId: "tpl-legacy",
        stepId: "ch",
        chapters: [{ id: "ch1", title_zh: "旧引言", title_en: "Old Intro" }],
      }),
    )} -->`;
    const oldDeepReadHtml = `<!-- zab:deep-read-plan:${encodeURIComponent(
      JSON.stringify({
        templateId: "default-v2",
        chapters: [
          {
            id: "ch1",
            chapter_title_zh: "老章节",
            chapter_title_en: "Old Chapter",
          },
        ],
      }),
    )} -->`;

    expect(
      extractTemplatePlanMetadata(templateMeta)?.chapters[0],
    ).to.deep.equal({
      id: "ch1",
      chapter_title_zh: "引言",
      chapter_title_en: "Intro",
    });
    expect(
      extractTemplatePlanMetadata(oldFieldPayloadHtml)?.chapters,
    ).to.deep.equal([]);
    expect(extractTemplatePlanMetadata(oldDeepReadHtml)).to.equal(null);
  });

  it("enforces strict OpenAI JSON schema parity for both heading-tree and full-text planning", function () {
    const assertStrictSchema = (node: unknown) => {
      if (!node || typeof node !== "object") return;
      const obj = node as Record<string, unknown>;
      if (obj.type === "object") {
        expect(obj.additionalProperties).to.equal(false);
        const props = Object.keys(
          (obj.properties || {}) as Record<string, unknown>,
        ).sort();
        const req = [...((obj.required || []) as string[])].sort();
        expect(req).to.deep.equal(props);
        for (const value of Object.values(
          (obj.properties || {}) as Record<string, unknown>,
        )) {
          assertStrictSchema(value);
        }
      }
      if (obj.type === "array" && obj.items) {
        assertStrictSchema(obj.items);
      }
    };

    const fullTextSchema = buildChapterPlanJsonSchema(false);
    const treeSchema = buildChapterPlanJsonSchema(true);
    assertStrictSchema(fullTextSchema);
    assertStrictSchema(treeSchema);

    const fullItems = (fullTextSchema.properties as Record<string, any>)
      .chapters.items.properties as Record<string, unknown>;
    const treeItems = (treeSchema.properties as Record<string, any>).chapters
      .items.properties as Record<string, unknown>;
    expect(Object.keys(fullItems)).to.deep.equal([
      "id",
      "chapter_title_zh",
      "chapter_title_en",
    ]);
    expect(Object.keys(treeItems)).to.deep.equal([
      "id",
      "chapter_title_zh",
      "chapter_title_en",
      "sourceHeadingIds",
    ]);
    const responseFormat = buildChapterPlanResponseFormat(true);
    expect(responseFormat.type).to.equal("json_schema");
    if (responseFormat.type === "json_schema") {
      expect(responseFormat.strict).to.equal(true);
    }
  });

  it("unwraps LLMApiExhaustedError.lastError without swallowing unrelated 400s and keeps failover enabled on structured-output probe", async function () {
    const nestedSupportedErr = {
      name: "LLMApiExhaustedError",
      message: "All endpoints failed",
      lastError: {
        name: "LLMApiCallError",
        message: "Endpoint failed",
        requestDiagnostics: { httpStatus: 400 },
        originalError: {
          message: "json_schema response_format is not enabled",
        },
      },
    };
    const wrappedCauseErr = new Error("Wrapper", {
      cause: new Error("invalid schema for structured_output"),
    });
    expect(isStructuredOutputUnsupportedError(nestedSupportedErr)).to.equal(
      true,
    );
    expect(isStructuredOutputUnsupportedError(wrappedCauseErr)).to.equal(true);

    // Must not swallow unrelated 400 errors
    expect(
      isStructuredOutputUnsupportedError({
        status: 400,
        message: "invalid_request_error: context length exceeded",
      }),
    ).to.equal(false);
    expect(
      isStructuredOutputUnsupportedError({
        status: 400,
        message: "Unsupported PDF attachment",
      }),
    ).to.equal(false);
    expect(
      isStructuredOutputUnsupportedError({
        status: 400,
        message: "unsupported parameter: temperature",
      }),
    ).to.equal(false);

    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const retryFlags: Array<boolean | undefined> = [];
    let callIdx = 0;
    LLMService.chat = async (req) => {
      callIdx++;
      if (callIdx <= 2) {
        retryFlags.push(req.transport?.retry);
      }
      if (callIdx === 1) {
        throw nestedSupportedErr;
      }
      if (callIdx === 2) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: "引言",
                chapter_title_en: "Introduction",
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: "Analysis.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const paper = env.createPaperItem({});
    const template: ProcessingTemplate = {
      id: "tpl-probe-retry",
      name: "Probe Retry",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
        },
      ],
      finalActions: [],
    };
    await executeTemplate(template, paper as unknown as Zotero.Item);
    expect(retryFlags).to.deep.equal([undefined, undefined]);
  });

  it("overwrites existing matching note on forceOverwrite without creating duplicates, and leaves append mode non-skeleton", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const mockChatForOneChapter = () => {
      let n = 0;
      LLMService.chat = async () => {
        n++;
        if (n === 1) {
          return {
            text: JSON.stringify({
              chapters: [
                {
                  id: "ch1",
                  chapter_title_zh: "引言",
                  chapter_title_en: "Introduction",
                },
              ],
            }),
            providerId: "openai",
            providerName: "Mock",
            model: "m",
            generatedAt: "2026-12-25T00:00:00.000Z",
            warnings: [],
          };
        }
        return {
          text: `Chapter output run ${n}`,
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      };
    };

    const paper = env.createPaperItem({});
    const overwriteTemplate: ProcessingTemplate = {
      id: "tpl-overwrite-resume",
      name: "Overwrite Resume",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    mockChatForOneChapter();
    const first = await executeTemplate(
      overwriteTemplate,
      paper as unknown as Zotero.Item,
    );
    expect(first.actionResults[0].slotCreated).to.equal(true);
    expect(paper.getNotes()).to.have.lengthOf(1);
    const firstNoteId = paper.getNotes()[0];

    // Force overwrite rerun must reuse the exact same note id
    mockChatForOneChapter();
    const second = await executeTemplate(
      overwriteTemplate,
      paper as unknown as Zotero.Item,
      {
        forceOverwrite: true,
      },
    );
    expect(second.actionResults[0].slotCreated).to.equal(false);
    expect(paper.getNotes()).to.have.lengthOf(1);
    expect(paper.getNotes()[0]).to.equal(firstNoteId);

    // Append mode + enableSlotResume must append to existing note without creating a skeleton note
    const appendPaper = env.createPaperItem({ id: 22 });
    const existing = await env.createNote(
      appendPaper,
      "<h1>[精读] Paper</h1><p>Old</p>",
      [getTemplateNoteTag("tpl-append-resume")],
    );
    mockChatForOneChapter();
    await executeTemplate(
      {
        ...overwriteTemplate,
        id: "tpl-append-resume",
        finalActions: [
          {
            type: "writeNote",
            titleTemplate: "[精读] {{title}}",
            writeMode: "append",
            contentSource: "merged",
            enableSlotResume: true,
          },
        ],
      },
      appendPaper as unknown as Zotero.Item,
    );
    expect(appendPaper.getNotes()).to.have.lengthOf(1);
    expect(existing.html).to.include("Old");
    expect(existing.html).to.not.include("zab:template-plan:");
    expect(existing.html).to.not.include("zab:slot:");
  });

  it("preserves multi chapter_loop slot order, excludes non-merged chapter_loop, and handles step-level contentSource:step", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const paper = env.createPaperItem({});
    let chatCalls = 0;
    LLMService.chat = async () => {
      chatCalls++;
      if (chatCalls % 2 === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              {
                id: "ch1",
                chapter_title_zh: `章${chatCalls}`,
                chapter_title_en: `Ch${chatCalls}`,
              },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-25T00:00:00.000Z",
          warnings: [],
        };
      }
      return {
        text: `Chapter body ${chatCalls}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };
    LLMService.generate = async (req) => ({
      text: `Single body: ${req.prompt}`,
      providerId: "openai",
      providerName: "Mock",
      model: "m",
      generatedAt: "2026-12-25T00:00:00.000Z",
      warnings: [],
    });

    const multiLoopTemplate: ProcessingTemplate = {
      id: "tpl-multi-loop",
      name: "Multi Loop",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "hidden_loop",
          name: "Hidden Loop",
          mode: "chapter_loop",
          includeInMergedOutput: false,
          promptTemplate: "Scratch {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
        },
        {
          id: "loop_a",
          name: "Loop A",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "A {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
        },
        {
          id: "mid_single",
          name: "Mid Single",
          mode: "single",
          sectionTitleTemplate: "## Mid",
          includeInMergedOutput: true,
          promptTemplate: "MID",
        },
        {
          id: "loop_b",
          name: "Loop B",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "B {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
        },
        {
          id: "end_single",
          name: "End Single",
          mode: "single",
          sectionTitleTemplate: "## End",
          includeInMergedOutput: true,
          promptTemplate: "END",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    const res = await executeTemplate(
      multiLoopTemplate,
      paper as unknown as Zotero.Item,
    );
    expect(res.status).to.equal("completed");
    expect(res.stepResults[3].response?.text).to.equal("Chapter body 6");
    expect(res.lastResponse).to.equal(res.stepResults[4].response);
    expect(res.lastResponse?.text).to.include("END");
    expect(paper.getNotes()).to.have.lengthOf(1);
    const html = env.createdNotes[0].html;
    expect(html).to.not.include("hidden_loop_ch1");
    const posA = html.indexOf("zab:slot:loop_a_ch1:done");
    const posMid = html.indexOf("zab:slot:step_mid_single:done");
    const posB = html.indexOf("zab:slot:loop_b_ch1:done");
    const posEnd = html.indexOf("zab:slot:step_end_single:done");
    expect(posA).to.be.greaterThan(-1);
    expect(posMid).to.be.greaterThan(posA);
    expect(posB).to.be.greaterThan(posMid);
    expect(posEnd).to.be.greaterThan(posB);

    // Step-level writeNote with contentSource: "step" manages only its target step and finalizes in place
    const stepPaper = env.createPaperItem({ id: 30 });
    chatCalls = 0;
    const stepOwnedTemplate: ProcessingTemplate = {
      ...multiLoopTemplate,
      id: "tpl-step-owned",
      steps: [
        {
          id: "target_loop",
          name: "Target Loop",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "T {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "none" },
          actions: [
            {
              type: "writeNote",
              titleTemplate: "[单步] {{title}}",
              noteTags: ["AI-StepNote"],
              writeMode: "overwrite",
              contentSource: "step",
              stepId: "target_loop",
              enableSlotResume: true,
            },
          ],
        },
        {
          id: "other_single",
          name: "Other Single",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "OTHER",
        },
      ],
      finalActions: [],
    };

    const stepRes = await executeTemplate(
      stepOwnedTemplate,
      stepPaper as unknown as Zotero.Item,
    );
    expect(stepRes.status).to.equal("completed");
    expect(stepPaper.getNotes()).to.have.lengthOf(1);
    const stepNote = env.createdNotes[env.createdNotes.length - 1];
    expect(stepNote.html).to.include("zab:slot:target_loop_ch1:done");
    expect(stepNote.html).to.not.include("step_other_single");
    expect(stepNote.tags.map((t) => t.tag)).to.include("AI-StepNote");
    expect(stepRes.stepResults[0].actionResults[0]).to.include({
      type: "writeNote",
      status: "completed",
      noteId: stepNote.id,
      detail: "slot-resume-updated",
      slotCreated: true,
    });
  });

  it("resumes zab:template-plan notes by matching chapter_ch* slot ids without duplicating slots", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const paper = env.createPaperItem({});
    const planComment = buildTemplatePlanMetadataComment({
      templateId: "tpl-legacy-resume",
      stepId: "chapter_reading",
      chapters: [
        {
          id: "ch1",
          chapter_title_zh: "旧引言",
          chapter_title_en: "Old Intro",
        },
        {
          id: "ch2",
          chapter_title_zh: "旧方法",
          chapter_title_en: "Old Method",
        },
      ],
    });
    const baseSkeleton = fillDeepReadSlot(
      appendTemplateSlotsToNoteHtml(`${planComment}\n<h1>[精读] Paper</h1>`, [
        { id: "chapter_ch1", title: "1. 旧引言", headingLevel: 2 },
        { id: "chapter_ch2", title: "2. 旧方法", headingLevel: 2 },
      ]),
      "chapter_ch1",
      "Done chapter 1 body.",
      "1. 旧引言",
      "done",
      2,
    );
    const legacyNote = await env.createNote(paper, baseSkeleton, [
      getTemplateNoteTag("tpl-legacy-resume"),
      INCOMPLETE_NOTE_TAG,
    ]);

    const callsSeen: Array<Array<{ role: string; content: string }>> = [];
    LLMService.chat = async (req) => {
      callsSeen.push(req.conversation);
      return {
        text: "Resumed chapter 2 body.",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-25T00:00:00.000Z",
        warnings: [],
      };
    };

    const template: ProcessingTemplate = {
      id: "tpl-legacy-resume",
      name: "Legacy Resume",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "chapter_reading",
          name: "逐章精读",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "Read {{chapter_title_zh}}",
          chapterConfig: { maxChapters: 12, contextPolicy: "full_history" },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    };

    const res = await executeTemplate(
      template,
      paper as unknown as Zotero.Item,
    );
    expect(res.status).to.equal("completed");
    expect(res.resumed).to.equal(true);
    expect(callsSeen).to.have.lengthOf(1);
    expect(callsSeen[0]).to.deep.equal([
      { role: "user", content: "Read 旧引言" },
      { role: "assistant", content: "Done chapter 1 body." },
      { role: "user", content: "Read 旧方法" },
    ]);
    expect(legacyNote.html).to.include("zab:slot:chapter_ch1:done");
    expect(legacyNote.html).to.include("zab:slot:chapter_ch2:done");
    expect(legacyNote.html).to.not.include("zab:slot:chapter_reading_ch1");
    expect(legacyNote.html).to.not.include("zab:slot:chapter_reading_ch2");
    expect(legacyNote.html).to.not.include(":pending");
    expect(legacyNote.tags.map((t) => t.tag)).to.not.include(
      INCOMPLETE_NOTE_TAG,
    );
  });

  it("builds multimodal MinerU input, enforces systemPromptMode inherit/append/override, and keeps LibraryContext out of fulltext staticPrefixBlocks", async function () {
    // 100x100 minimal PNG (valid IHDR header)
    const pngBytes = new Uint8Array(24);
    pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    pngBytes.set([0, 0, 0, 13, 73, 72, 68, 82], 8);
    pngBytes.set([0, 0, 0, 100, 0, 0, 0, 100], 16);

    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "# Title\n\nSee figure:\n\n![Arch](images/fig1.png)\n\nEnd.",
      isBase64: false,
      kind: "pdf",
      textSource: "mineru-markdown",
      assets: [{ relativePath: "images/fig1.png", data: pngBytes }],
    });

    const paper = env.createPaperItem({});
    const seenReqs: Array<{
      contentKind: string;
      hasImage: boolean;
      systemPrompt?: string;
      staticPrefixBlocks?: string[];
      postDocumentPrefix?: string;
      outputLanguagePlacement?: string;
      prompt?: string;
      promptCacheKey?: string;
    }> = [];
    LLMService.generate = async (req) => {
      seenReqs.push({
        contentKind: req.content.kind,
        hasImage:
          req.content.kind === "multimodal" &&
          req.content.parts.some((p) => p.type === "image"),
        systemPrompt: req.generation?.systemPrompt,
        staticPrefixBlocks: req.generation?.staticPrefixBlocks,
        postDocumentPrefix: req.generation?.postDocumentPrefix,
        outputLanguagePlacement: req.generation?.outputLanguagePlacement,
        prompt: req.prompt,
        promptCacheKey: req.generation?.promptCacheKey,
      });
      return {
        text: "ok",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          totalTokens: 1200,
          cachedInputTokens: 800,
        },
      };
    };

    const baseTpl: ProcessingTemplate = {
      id: "tpl-mm",
      name: "MM",
      enabled: true,
      sendMineruImages: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Analyze {{allTags}}",
        },
      ],
      finalActions: [],
    };

    // append mode: global system prompt stays unchanged, append goes to postDocumentPrefix
    const resAppend = await executeTemplate(
      { ...baseTpl, systemPromptMode: "append", systemPrompt: "Extra rule" },
      paper as unknown as Zotero.Item,
    );
    expect(seenReqs[0].contentKind).to.equal("multimodal");
    expect(seenReqs[0].hasImage).to.equal(true);
    expect(seenReqs[0].systemPrompt).to.equal(getGlobalSystemPrompt());
    expect(seenReqs[0].postDocumentPrefix).to.equal("Extra rule");
    expect(seenReqs[0].outputLanguagePlacement).to.equal("postDocument");
    expect(seenReqs[0].staticPrefixBlocks?.join("\n")).to.include(
      "<ItemMetadata>",
    );
    expect(seenReqs[0].staticPrefixBlocks?.join("\n")).to.not.include(
      "<LibraryContext>",
    );
    expect(seenReqs[0].prompt).to.include("<LibraryContext>");
    expect(seenReqs[0].prompt).to.include(
      "[见上文 <LibraryContext> 中的文库现有标签]",
    );
    expect(resAppend.usageSummary).to.deep.equal({
      inputTokens: 1000,
      outputTokens: 200,
      totalTokens: 1200,
      cachedInputTokens: 800,
      cacheHitRate: 80,
      calls: 1,
    });

    // override + sendMineruImages: false
    await executeTemplate(
      {
        ...baseTpl,
        sendMineruImages: false,
        systemPromptMode: "override",
        systemPrompt: "Custom System",
      },
      paper as unknown as Zotero.Item,
    );
    expect(seenReqs[1].contentKind).to.equal("inline");
    expect(seenReqs[1].hasImage).to.equal(false);
    expect(seenReqs[1].systemPrompt).to.equal("Custom System");
    expect(seenReqs[1].postDocumentPrefix).to.equal(undefined);
    expect(seenReqs[1].promptCacheKey).to.not.equal(seenReqs[0].promptCacheKey);
  });

  it("shares byte-identical Layer 1 and Layer 2 prefixes across pure-metadata templates and appends ItemUpdates delta", async function () {
    const paper = env.createPaperItem({
      fields: { extra: "Citation Key: vaswani2017" },
    });

    const tplA: ProcessingTemplate = {
      id: "tpl-meta-a",
      name: "Meta A",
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
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "First {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          targetType: "extraKey",
          fieldName: "AI-Topic",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "s1",
        },
      ],
    };
    const tplB: ProcessingTemplate = {
      id: "tpl-meta-b",
      name: "Meta B",
      enabled: true,
      systemPromptMode: "append",
      systemPrompt: "Classify strictly",
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: ["AI-Topic"],
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Topic={{extra.AI-Topic}} All={{allTags}}",
        },
      ],
      finalActions: [],
    };

    const sharedCtx: TemplatePipelineSharedContext = {
      pipelineRunId: "meta-pipe-1",
      endpointGroupKey: "__global__",
      sameEndpointTemplateCount: 2,
      sharedInputs: mergeTemplateInputsUnion([tplA.inputs, tplB.inputs]),
      hasSharedFulltext: false,
    };

    const calls: Array<{
      systemPrompt?: string;
      staticPrefixBlocks?: string[];
      postDocumentPrefix?: string;
      outputLanguagePlacement?: string;
      prompt?: string;
      promptCacheKey?: string;
    }> = [];
    LLMService.generate = async (req) => {
      calls.push({
        systemPrompt: req.generation?.systemPrompt,
        staticPrefixBlocks: req.generation?.staticPrefixBlocks,
        postDocumentPrefix: req.generation?.postDocumentPrefix,
        outputLanguagePlacement: req.generation?.outputLanguagePlacement,
        prompt: req.prompt,
        promptCacheKey: req.generation?.promptCacheKey,
      });
      return {
        text: "Neural Attention",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    await executeTemplate(tplA, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });
    await executeTemplate(tplB, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });

    expect(calls).to.have.lengthOf(2);
    expect(calls[0].systemPrompt).to.equal(calls[1].systemPrompt);
    expect(calls[0].outputLanguagePlacement).to.equal("postDocument");
    expect(calls[1].outputLanguagePlacement).to.equal("postDocument");
    expect(calls[1].postDocumentPrefix).to.equal("Classify strictly");
    expect(calls[0].staticPrefixBlocks).to.deep.equal(
      calls[1].staticPrefixBlocks,
    );
    expect(calls[0].promptCacheKey).to.equal(calls[1].promptCacheKey);
    expect(calls[0].promptCacheKey).to.match(/^meta-pipe:/);
    expect(calls[1].prompt).to.include("<ItemUpdates>");
    expect(calls[1].prompt).to.include("Extra[AI-Topic]：Neural Attention");
    expect(calls[1].prompt).to.include("Topic=Neural Attention");
    expect(calls[1].prompt).to.include(
      "[见上文 <LibraryContext> 中的文库现有标签]",
    );
  });

  it("warms up the first incomplete chapter serially before running remaining chapters concurrently when contextPolicy is none", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const events: string[] = [];
    let callCount = 0;
    let maxConcurrentAfterWarmup = 0;
    let activeAfterWarmup = 0;
    LLMService.chat = async (req) => {
      callCount++;
      const prompt = req.conversation[0]?.content || "";
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "c1", chapter_title_zh: "章1", chapter_title_en: "Ch1" },
              { id: "c2", chapter_title_zh: "章2", chapter_title_en: "Ch2" },
              { id: "c3", chapter_title_zh: "章3", chapter_title_en: "Ch3" },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
          usage: { inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0 },
        };
      }
      events.push(`start:${prompt}`);
      if (!prompt.includes("章1")) {
        activeAfterWarmup++;
        maxConcurrentAfterWarmup = Math.max(
          maxConcurrentAfterWarmup,
          activeAfterWarmup,
        );
      }
      await new Promise((r) => setTimeout(r, prompt.includes("章1") ? 20 : 25));
      if (!prompt.includes("章1")) {
        activeAfterWarmup--;
      }
      events.push(`end:${prompt}`);
      return {
        text: `Done ${prompt}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
        usage: {
          inputTokens: 1000,
          outputTokens: 200,
          cachedInputTokens: prompt.includes("章1") ? 0 : 900,
        },
      };
    };

    const paper = env.createPaperItem({});
    const res = await executeTemplate(
      {
        id: "tpl-warmup",
        name: "Warmup",
        enabled: true,
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          itemTags: false,
          libraryAllTags: false,
          libraryAllCollections: false,
          attachmentFulltext: true,
        },
        skipRules: { enabled: false, logic: "OR", conditions: [] },
        steps: [
          {
            id: "ch",
            name: "Chapters",
            mode: "chapter_loop",
            includeInMergedOutput: true,
            promptTemplate: "{{chapter_title_zh}}",
            chapterConfig: {
              maxChapters: 12,
              contextPolicy: "none",
              concurrency: 3,
            },
          },
        ],
        finalActions: [],
      },
      paper as unknown as Zotero.Item,
    );

    expect(events[0]).to.equal("start:章1");
    expect(events[1]).to.equal("end:章1");
    expect(maxConcurrentAfterWarmup).to.equal(2);
    expect(res.usageSummary).to.deep.equal({
      inputTokens: 4000,
      outputTokens: 700,
      cachedInputTokens: 1800,
      cacheHitRate: 45,
      calls: 4,
    });
  });

  it("isolates existingNotes per template in shared group so PRIVATE notes are never leaked (P0-1)", async function () {
    const paper = env.createPaperItem({});
    paper._addExistingNote("<h1>A</h1><p>Secret body of A</p>", []);
    paper._addExistingNote("<h1>B</h1><p>Secret body of B</p>", []);
    paper._addExistingNote("<h1>PRIVATE</h1><p>ULTRA_PRIVATE_CONTENT</p>", []);

    const makeNotesTpl = (id: string, pattern: string): ProcessingTemplate => ({
      id,
      name: id,
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: pattern,
          matchMode: "regex",
          maxChars: 20000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Read {{existingNotes}}",
        },
      ],
      finalActions: [],
    });

    const tplA = makeNotesTpl("tpl-notes-a", "^A$");
    const tplB = makeNotesTpl("tpl-notes-b", "^B$");
    const sharedCtx: TemplatePipelineSharedContext = {
      pipelineRunId: "notes-pipe-1",
      endpointGroupKey: "__global__",
      sameEndpointTemplateCount: 2,
      sharedInputs: mergeTemplateInputsUnion([tplA.inputs, tplB.inputs]),
      hasSharedFulltext: false,
    };

    expect(sharedCtx.sharedInputs?.existingNotes).to.deep.equal({
      enabled: false,
    });

    const seenTexts: string[] = [];
    LLMService.generate = async (req) => {
      seenTexts.push(
        [
          req.generation?.systemPrompt || "",
          ...(req.generation?.staticPrefixBlocks || []),
          req.generation?.postDocumentPrefix || "",
          req.prompt || "",
        ].join("\n"),
      );
      return {
        text: "ok",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    await executeTemplate(tplA, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });
    await executeTemplate(tplB, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });

    expect(seenTexts).to.have.lengthOf(2);
    expect(seenTexts[0]).to.include("Secret body of A");
    expect(seenTexts[0]).to.not.include("Secret body of B");
    expect(seenTexts[0]).to.not.include("ULTRA_PRIVATE_CONTENT");
    expect(seenTexts[1]).to.include("Secret body of B");
    expect(seenTexts[1]).to.not.include("Secret body of A");
    expect(seenTexts[1]).to.not.include("ULTRA_PRIVATE_CONTENT");
  });

  it("fails over preferred global-route endpoint A(401) -> B(200) and reuses B in subsequent steps (P1-1)", async function () {
    const globals = globalThis as unknown as Record<string, unknown>;
    const origSave = LLMEndpointManager.saveEndpoints;
    const origGeneratePref = LLMService.generateWithPreferredEndpoint;
    const origHttp = (globals.Zotero as Record<string, unknown>).HTTP;
    const prevPrefsEnable = getPref("enablePromptCacheOptimization");
    const prevMaxSwitch = getPref("maxApiSwitchCount");
    const calledUrls: string[] = [];
    try {
      setPref("enablePromptCacheOptimization", true);
      setPref("maxApiSwitchCount", "2");
      LLMEndpointManager.saveEndpoints([
        {
          id: "ep-a",
          name: "EP A",
          providerType: "openai-compat",
          apiUrl: "https://ep-a.example/v1/chat/completions",
          apiKey: "ka",
          model: "m-a",
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
        {
          id: "ep-b",
          name: "EP B",
          providerType: "openai-compat",
          apiUrl: "https://ep-b.example/v1/chat/completions",
          apiKey: "kb",
          model: "m-b",
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
      ]);
      LLMService.generateWithPreferredEndpoint = origGeneratePref;
      (globals.Zotero as Record<string, unknown>).HTTP = {
        request: async (_method: string, url: string) => {
          calledUrls.push(url);
          if (url.includes("ep-a.example")) {
            throw Object.assign(new Error("HTTP 401: unauthorized"), {
              status: 401,
              xmlhttp: { status: 401, response: '{"error":{"message":"bad"}}' },
            });
          }
          return {
            status: 200,
            response: `data: ${JSON.stringify({
              choices: [
                { delta: { content: "from-b" }, finish_reason: "stop" },
              ],
            })}\n\ndata: [DONE]\n\n`,
          };
        },
      };

      const paper = env.createPaperItem({});
      const sharedCtx: TemplatePipelineSharedContext = {
        pipelineRunId: "failover-pipe",
        pinnedEndpointId: "ep-a",
      };
      const tpl: ProcessingTemplate = {
        id: "tpl-failover",
        name: "Failover",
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
            name: "S1",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Step 1 {{title}}",
          },
          {
            id: "s2",
            name: "S2",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Step 2 {{previousOutput}}",
          },
        ],
        finalActions: [],
      };

      const res = await executeTemplate(tpl, paper as unknown as Zotero.Item, {
        pipelineContext: sharedCtx,
      });
      expect(res.status).to.equal("completed");
      expect(res.lastResponse?.endpointId).to.equal("ep-b");
      expect(sharedCtx.pinnedEndpointId).to.equal("ep-b");
      expect(calledUrls).to.deep.equal([
        "https://ep-a.example/v1/chat/completions",
        "https://ep-b.example/v1/chat/completions",
        "https://ep-b.example/v1/chat/completions",
      ]);
    } finally {
      LLMEndpointManager.saveEndpoints = origSave;
      LLMService.generateWithPreferredEndpoint = origGeneratePref;
      (globals.Zotero as Record<string, unknown>).HTTP = origHttp;
      if (prevPrefsEnable === undefined) {
        clearPref("enablePromptCacheOptimization");
      } else {
        setPref("enablePromptCacheOptimization", prevPrefsEnable);
      }
      if (prevMaxSwitch === undefined) {
        clearPref("maxApiSwitchCount");
      } else {
        setPref("maxApiSwitchCount", prevMaxSwitch);
      }
    }
  });

  it("aborts sibling chapters and prevents starting remaining chapters or mutating notes after first failure (P1-2)", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const startedChapters: string[] = [];
    let ch3Aborted = false;
    let callCount = 0;

    LLMService.chat = async (req) => {
      callCount++;
      const prompt = req.conversation[0]?.content || "";
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "c1", chapter_title_zh: "章1", chapter_title_en: "Ch1" },
              { id: "c2", chapter_title_zh: "章2", chapter_title_en: "Ch2" },
              { id: "c3", chapter_title_zh: "章3", chapter_title_en: "Ch3" },
              { id: "c4", chapter_title_zh: "章4", chapter_title_en: "Ch4" },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
        };
      }
      startedChapters.push(prompt);
      if (prompt.includes("章1")) {
        return {
          text: "Ch1 done",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
        };
      }
      if (prompt.includes("章2")) {
        await new Promise((r) => setTimeout(r, 15));
        throw new Error("chapter-2-boom");
      }
      if (prompt.includes("章3")) {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("ch3-late")), 200);
          req.transport?.abortSignal?.addEventListener?.("abort", () => {
            clearTimeout(timer);
            ch3Aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return {
        text: `Unexpected ${prompt}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    const paper = env.createPaperItem({});
    let thrown: unknown;
    try {
      await executeTemplate(
        {
          id: "tpl-abort-siblings",
          name: "AbortSiblings",
          enabled: true,
          inputs: {
            metadataAndAbstract: true,
            itemFields: [],
            extraKeys: [],
            itemTags: false,
            libraryAllTags: false,
            libraryAllCollections: false,
            attachmentFulltext: true,
          },
          skipRules: { enabled: false, logic: "OR", conditions: [] },
          steps: [
            {
              id: "ch",
              name: "Chapters",
              mode: "chapter_loop",
              includeInMergedOutput: true,
              promptTemplate: "{{chapter_title_zh}}",
              chapterConfig: {
                maxChapters: 12,
                contextPolicy: "none",
                concurrency: 2,
              },
            },
          ],
          finalActions: [
            {
              type: "writeNote",
              titleTemplate: "[精读] {{title}}",
              writeMode: "overwrite",
              contentSource: "merged",
              enableSlotResume: true,
            },
          ],
        },
        paper as unknown as Zotero.Item,
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(Error);
    expect((thrown as Error).message).to.equal("chapter-2-boom");
    expect(ch3Aborted).to.equal(true);
    expect(startedChapters).to.not.include("章4");

    const note = env.createdNotes[env.createdNotes.length - 1];
    const htmlAtThrow = note.html;
    expect(htmlAtThrow).to.include("zab:slot:ch_c1:done");
    expect(htmlAtThrow).to.include("zab:slot:ch_c2:error");
    expect(htmlAtThrow).to.include("zab:slot:ch_c3:pending");
    expect(htmlAtThrow).to.not.include(":running");

    await new Promise((r) => setTimeout(r, 80));
    expect(note.html).to.equal(htmlAtThrow);
  });

  it("truncates MinerU markdown before heading-tree parsing and records truncation warning (P1-8)", async function () {
    const prevMaxChars = getPref("maxTextChars");
    try {
      const introBody = "Introduction content. ".repeat(15);
      const methodBody = "Method content. ".repeat(15);
      const fullMd = [
        "# 1 Introduction",
        introBody,
        "# 2 Method",
        methodBody,
        "# 3 Conclusion",
        "Final conclusion details that exceed limit.",
      ].join("\n\n");
      const cutoff = fullMd.indexOf("# 3 Conclusion") - 5;
      setPref("maxTextChars", cutoff);

      ContentExtractor.extractAnalyzableContentFromItem = async () => ({
        content: fullMd,
        isBase64: false,
        kind: "pdf",
        textSource: "mineru-markdown",
        assets: [],
      });

      const chatPrompts: string[] = [];
      LLMService.chat = async (req) => {
        const prompt = req.conversation[0]?.content || "";
        chatPrompts.push(prompt);
        if (chatPrompts.length === 1) {
          return {
            text: JSON.stringify({
              chapters: [
                {
                  id: "c1",
                  chapter_title_zh: "引言",
                  chapter_title_en: "Introduction",
                },
              ],
            }),
            providerId: "openai",
            providerName: "Mock",
            model: "m",
            generatedAt: "2026-12-26T00:00:00.000Z",
          };
        }
        return {
          text: "Summary of intro",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
        };
      };

      const paper = env.createPaperItem({});
      const res = await executeTemplate(
        {
          id: "tpl-truncate-tree",
          name: "TruncateTree",
          enabled: true,
          inputs: {
            metadataAndAbstract: true,
            itemFields: [],
            extraKeys: [],
            itemTags: false,
            libraryAllTags: false,
            libraryAllCollections: false,
            attachmentFulltext: true,
          },
          skipRules: { enabled: false, logic: "OR", conditions: [] },
          steps: [
            {
              id: "ch",
              name: "Chapters",
              mode: "chapter_loop",
              includeInMergedOutput: true,
              promptTemplate: "Read {{chapter_title_en}}",
              chapterConfig: { maxChapters: 12, contextPolicy: "none" },
            },
          ],
          finalActions: [],
        },
        paper as unknown as Zotero.Item,
      );

      expect(chatPrompts[0]).to.include("Introduction");
      expect(chatPrompts[0]).to.not.include("Conclusion");
      expect(
        res.warnings?.some(
          (w) => w.includes("truncated") || w.includes("截断"),
        ),
      ).to.equal(true);
    } finally {
      if (prevMaxChars === undefined) {
        clearPref("maxTextChars");
      } else {
        setPref("maxTextChars", prevMaxChars);
      }
    }
  });

  it("reuses raw MinerU extraction across image-on -> image-off -> image-on templates and counts continuation rounds (P1-10, P2-4)", async function () {
    const pngBytes = new Uint8Array(24);
    pngBytes.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
    pngBytes.set([0, 0, 0, 13, 73, 72, 68, 82], 8);
    pngBytes.set([0, 0, 0, 100, 0, 0, 0, 100], 16);

    let extractCalls = 0;
    ContentExtractor.extractAnalyzableContentFromItem = async () => {
      extractCalls++;
      return {
        content: "# Title\n\n![Arch](images/fig1.png)\n\nBody.",
        isBase64: false,
        kind: "pdf",
        textSource: "mineru-markdown",
        assets: [{ relativePath: "images/fig1.png", data: pngBytes }],
      };
    };

    const kinds: string[] = [];
    LLMService.generate = async (req) => {
      kinds.push(req.content.kind);
      return {
        text: "ok",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
        continuationRounds: kinds.length === 1 ? 2 : 0,
        usage: { inputTokens: 100, outputTokens: 20 },
      };
    };

    const paper = env.createPaperItem({});
    const sharedCtx: TemplatePipelineSharedContext = {
      pipelineRunId: "two-layer-cache",
      hasSharedFulltext: true,
      sharedPdfMode: "mineru",
    };
    const makeTpl = (
      id: string,
      sendMineruImages: boolean,
    ): ProcessingTemplate => ({
      id,
      name: id,
      enabled: true,
      sendMineruImages,
      pdfModeOverride: "mineru",
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Analyze",
        },
      ],
      finalActions: [],
    });

    const r1 = await executeTemplate(
      makeTpl("tpl-mm-1", true),
      paper as unknown as Zotero.Item,
      { pipelineContext: sharedCtx },
    );
    await executeTemplate(
      makeTpl("tpl-mm-2", false),
      paper as unknown as Zotero.Item,
      { pipelineContext: sharedCtx },
    );
    await executeTemplate(
      makeTpl("tpl-mm-3", true),
      paper as unknown as Zotero.Item,
      { pipelineContext: sharedCtx },
    );

    expect(extractCalls).to.equal(1);
    expect(kinds).to.deep.equal(["multimodal", "inline", "multimodal"]);
    expect(r1.usageSummary?.calls).to.equal(3);
  });

  it("isolates dynamic {{templateName}} existingNotes pattern so template A named PRIVATE never leaks ULTRA_PRIVATE_CONTENT (P0-A)", async function () {
    const paper = env.createPaperItem({});
    paper._addExistingNote("<h1>PRIVATE</h1><p>ULTRA_PRIVATE_CONTENT</p>", []);
    paper._addExistingNote("<h1>B</h1><p>SAFE_CONTENT_OF_B</p>", []);

    const tplA: ProcessingTemplate = {
      id: "tpl-dyn-a",
      name: "PRIVATE",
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
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Summarize {{title}}",
        },
      ],
      finalActions: [],
    };
    const tplB: ProcessingTemplate = {
      id: "tpl-dyn-b",
      name: "B",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          matchMode: "template",
          titlePattern: "{{templateName}}",
          maxChars: 20000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Read {{existingNotes}}",
        },
      ],
      finalActions: [],
    };

    const sharedInputs = mergeTemplateInputsUnion([tplA.inputs, tplB.inputs]);
    expect(sharedInputs.existingNotes).to.deep.equal({ enabled: false });

    const sharedCtx: TemplatePipelineSharedContext = {
      pipelineRunId: "dyn-notes-pipe",
      endpointGroupKey: "__global__",
      sameEndpointTemplateCount: 2,
      sharedInputs,
      hasSharedFulltext: false,
    };

    const seenTexts: string[] = [];
    LLMService.generate = async (req) => {
      seenTexts.push(
        [
          req.generation?.systemPrompt || "",
          ...(req.generation?.staticPrefixBlocks || []),
          req.generation?.postDocumentPrefix || "",
          req.prompt || "",
        ].join("\n"),
      );
      return {
        text: "ok",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    await executeTemplate(tplA, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });
    await executeTemplate(tplB, paper as unknown as Zotero.Item, {
      pipelineContext: sharedCtx,
    });

    expect(seenTexts).to.have.lengthOf(2);
    expect(seenTexts[0]).to.not.include("ULTRA_PRIVATE_CONTENT");
    expect(seenTexts[1]).to.not.include("ULTRA_PRIVATE_CONTENT");
    expect(seenTexts[1]).to.include("SAFE_CONTENT_OF_B");
  });

  it("fails over chapter planning from priority endpoint A(401) to B(200) and finishes deep reading (P1-1)", async function () {
    const globals = globalThis as unknown as Record<string, unknown>;
    const origSave = LLMEndpointManager.saveEndpoints;
    const origHttp = (globals.Zotero as Record<string, unknown>).HTTP;
    const prevStrategy = getPref("llmRoutingStrategy");
    const prevMaxSwitch = getPref("maxApiSwitchCount");
    const calledUrls: string[] = [];
    try {
      ContentExtractor.extractAnalyzableContentFromItem = async () => ({
        content: "Full paper text for planning failover",
        isBase64: false,
        kind: "pdf",
        textSource: "zotero-pdf-text",
      });
      setPref("llmRoutingStrategy", "priority");
      setPref("maxApiSwitchCount", "2");
      LLMEndpointManager.saveEndpoints([
        {
          id: "ep-a",
          name: "EP A",
          providerType: "openai-compat",
          apiUrl: "https://ep-a.example/v1/chat/completions",
          apiKey: "ka",
          model: "m-a",
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
        {
          id: "ep-b",
          name: "EP B",
          providerType: "openai-compat",
          apiUrl: "https://ep-b.example/v1/chat/completions",
          apiKey: "kb",
          model: "m-b",
          enabled: true,
          createdAt: "",
          updatedAt: "",
        },
      ]);

      let bCalls = 0;
      (globals.Zotero as Record<string, unknown>).HTTP = {
        request: async (_method: string, url: string) => {
          calledUrls.push(url);
          if (url.includes("ep-a.example")) {
            throw Object.assign(new Error("HTTP 401: unauthorized"), {
              status: 401,
              xmlhttp: { status: 401, response: '{"error":{"message":"bad"}}' },
            });
          }
          bCalls++;
          const text =
            bCalls === 1
              ? JSON.stringify({
                  chapters: [
                    {
                      id: "c1",
                      chapter_title_zh: "引言",
                      chapter_title_en: "Intro",
                    },
                  ],
                })
              : "Deep read output from B";
          return {
            status: 200,
            response: `data: ${JSON.stringify({
              choices: [{ delta: { content: text }, finish_reason: "stop" }],
            })}\n\ndata: [DONE]\n\n`,
          };
        },
      };

      const paper = env.createPaperItem({});
      const res = await executeTemplate(
        {
          id: "tpl-plan-failover",
          name: "PlanFailover",
          enabled: true,
          inputs: {
            metadataAndAbstract: true,
            itemFields: [],
            extraKeys: [],
            itemTags: false,
            libraryAllTags: false,
            libraryAllCollections: false,
            attachmentFulltext: true,
          },
          skipRules: { enabled: false, logic: "OR", conditions: [] },
          steps: [
            {
              id: "ch",
              name: "Chapters",
              mode: "chapter_loop",
              includeInMergedOutput: true,
              promptTemplate: "Read {{chapter_title_zh}}",
              chapterConfig: { maxChapters: 12, contextPolicy: "none" },
            },
          ],
          finalActions: [],
        },
        paper as unknown as Zotero.Item,
      );

      expect(res.status).to.equal("completed");
      expect(res.mergedOutput).to.include("Deep read output from B");
      expect(res.lastResponse?.endpointId).to.equal("ep-b");
      expect(calledUrls[0]).to.include("ep-a.example");
      expect(calledUrls[1]).to.include("ep-b.example");
    } finally {
      LLMEndpointManager.saveEndpoints = origSave;
      (globals.Zotero as Record<string, unknown>).HTTP = origHttp;
      if (prevStrategy === undefined) {
        clearPref("llmRoutingStrategy");
      } else {
        setPref("llmRoutingStrategy", prevStrategy);
      }
      if (prevMaxSwitch === undefined) {
        clearPref("maxApiSwitchCount");
      } else {
        setPref("maxApiSwitchCount", prevMaxSwitch);
      }
    }
  });

  it("aborts siblings and never starts chapter 4 when markDeepReadSlotRunning saveTx fails on chapter 2 (P1-2)", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Full paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const startedChapters: string[] = [];
    let callCount = 0;
    let ch3Aborted = false;
    let ch2SaveThrew = false;

    LLMService.chat = async (req) => {
      callCount++;
      const prompt = req.conversation[0]?.content || "";
      if (callCount === 1) {
        return {
          text: JSON.stringify({
            chapters: [
              { id: "c1", chapter_title_zh: "章1", chapter_title_en: "Ch1" },
              { id: "c2", chapter_title_zh: "章2", chapter_title_en: "Ch2" },
              { id: "c3", chapter_title_zh: "章3", chapter_title_en: "Ch3" },
              { id: "c4", chapter_title_zh: "章4", chapter_title_en: "Ch4" },
            ],
          }),
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
        };
      }
      startedChapters.push(prompt);
      if (prompt.includes("章1")) {
        return {
          text: "Ch1 done",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
        };
      }
      if (prompt.includes("章3")) {
        return new Promise((_resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("ch3-late")), 200);
          req.transport?.abortSignal?.addEventListener?.("abort", () => {
            clearTimeout(timer);
            ch3Aborted = true;
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        });
      }
      return {
        text: `Unexpected ${prompt}`,
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    const paper = env.createPaperItem({});
    let notePatched = false;
    const patchNoteSaveTx = () => {
      if (notePatched) return;
      const note = env.createdNotes[env.createdNotes.length - 1];
      if (!note) return;
      notePatched = true;
      const realSave = note.saveTx.bind(note);
      note.saveTx = async () => {
        if (!ch2SaveThrew && note.html.includes("zab:slot:ch_c2:running")) {
          ch2SaveThrew = true;
          throw new Error("saveTx-failed-on-ch2-running");
        }
        return realSave();
      };
    };

    let thrown: unknown;
    try {
      await executeTemplate(
        {
          id: "tpl-mark-running-fail",
          name: "MarkRunningFail",
          enabled: true,
          inputs: {
            metadataAndAbstract: true,
            itemFields: [],
            extraKeys: [],
            itemTags: false,
            libraryAllTags: false,
            libraryAllCollections: false,
            attachmentFulltext: true,
          },
          skipRules: { enabled: false, logic: "OR", conditions: [] },
          steps: [
            {
              id: "ch",
              name: "Chapters",
              mode: "chapter_loop",
              includeInMergedOutput: true,
              promptTemplate: "{{chapter_title_zh}}",
              chapterConfig: {
                maxChapters: 12,
                contextPolicy: "none",
                concurrency: 2,
              },
            },
          ],
          finalActions: [
            {
              type: "writeNote",
              titleTemplate: "[精读] {{title}}",
              writeMode: "overwrite",
              contentSource: "merged",
              enableSlotResume: true,
            },
          ],
        },
        paper as unknown as Zotero.Item,
        {
          onProgress: (info) => {
            if (info.stage === "chapter" && info.chapterIndex === 1) {
              patchNoteSaveTx();
            }
          },
        },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).to.be.instanceOf(Error);
    expect((thrown as Error).message).to.equal("saveTx-failed-on-ch2-running");
    expect(ch2SaveThrew).to.equal(true);
    expect(ch3Aborted || !startedChapters.includes("章3")).to.equal(true);
    expect(startedChapters).to.not.include("章4");

    const note = env.createdNotes[env.createdNotes.length - 1];
    const htmlAtThrow = note.html;
    await new Promise((r) => setTimeout(r, 80));
    expect(note.html).to.equal(htmlAtThrow);
  });

  it("does not read all notes when non-empty dynamic titlePattern renders to empty (P0-A)", async function () {
    const paper = env.createPaperItem({
      fields: { title: "No DOI Paper", DOI: "" },
    });
    paper._addExistingNote("<h1>PRIVATE</h1><p>ULTRA_PRIVATE_CONTENT</p>", []);
    paper._addExistingNote("<h1>B</h1><p>SAFE_CONTENT_OF_B</p>", []);

    const capturedPrompts: string[] = [];
    LLMService.generate = async (req) => {
      capturedPrompts.push(
        [
          req.generation?.systemPrompt || "",
          ...(req.generation?.staticPrefixBlocks || []),
          req.prompt || "",
        ].join("\n"),
      );
      return {
        text: "ok",
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
        warnings: [],
      };
    };

    const makeTpl = (id: string, titlePattern: string): ProcessingTemplate => ({
      id,
      name: id,
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern,
          matchMode: "template",
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Read {{existingNotes}}",
        },
      ],
      finalActions: [],
    });

    // Non-empty dynamic pattern rendering to "" must match 0 notes
    await executeTemplate(
      makeTpl("tpl-empty-dyn", "{{doi}}"),
      paper as unknown as Zotero.Item,
    );
    expect(capturedPrompts[0]).to.not.include("ULTRA_PRIVATE_CONTENT");
    expect(capturedPrompts[0]).to.not.include("SAFE_CONTENT_OF_B");

    // Explicitly empty pattern still intentionally reads all notes
    await executeTemplate(
      makeTpl("tpl-blank-pat", ""),
      paper as unknown as Zotero.Item,
    );
    expect(capturedPrompts[1]).to.include("ULTRA_PRIVATE_CONTENT");
    expect(capturedPrompts[1]).to.include("SAFE_CONTENT_OF_B");
  });

  it("leaves zero running slots when chapter 1 warmup saveTx fails on markRunning or markDone (P1-2)", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper text",
      isBase64: false,
      kind: "pdf",
      textSource: "zotero-pdf-text",
    });

    const planJson = JSON.stringify({
      chapters: [
        { id: "c1", chapter_title_zh: "章1", chapter_title_en: "Ch 1" },
        { id: "c2", chapter_title_zh: "章2", chapter_title_en: "Ch 2" },
      ],
    });

    const makeWarmupTemplate = (id: string): ProcessingTemplate => ({
      id,
      name: id,
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "ch",
          name: "Chapters",
          mode: "chapter_loop",
          includeInMergedOutput: true,
          promptTemplate: "{{chapter_title_zh}}",
          chapterConfig: {
            maxChapters: 12,
            contextPolicy: "none",
            concurrency: 2,
          },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: `[精读-${id}] {{title}}`,
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
    });

    // Case 1: saveTx fails while marking chapter 1 warmup running
    {
      const paper = env.createPaperItem({
        fields: { title: "Warmup Running Fail" },
      });
      let call = 0;
      LLMService.chat = async () => {
        call += 1;
        return {
          text: call === 1 ? planJson : "chapter body",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
          warnings: [],
        };
      };

      let patched = false;
      let threwOnRunning = false;
      let caught: unknown;
      try {
        await executeTemplate(
          makeWarmupTemplate("tpl-warmup-run-fail"),
          paper as unknown as Zotero.Item,
          {
            onProgress: (info) => {
              if (
                !patched &&
                info.stage === "chapter" &&
                info.chapterIndex === 1
              ) {
                const note = env.createdNotes[env.createdNotes.length - 1];
                if (!note) return;
                patched = true;
                const realSave = note.saveTx.bind(note);
                note.saveTx = async () => {
                  if (
                    !threwOnRunning &&
                    note.html.includes("zab:slot:ch_c1:running")
                  ) {
                    threwOnRunning = true;
                    throw new Error("warmup-mark-running-saveTx-failed");
                  }
                  return realSave();
                };
              }
            },
          },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message).to.equal(
        "warmup-mark-running-saveTx-failed",
      );
      expect(threwOnRunning).to.equal(true);
      const note = env.createdNotes[env.createdNotes.length - 1];
      expect(note.html).to.not.include(":running");
    }

    // Case 2: saveTx fails once while writing chapter 1 warmup done slot
    {
      const paper = env.createPaperItem({
        fields: { title: "Warmup Done Fail" },
      });
      let call = 0;
      LLMService.chat = async () => {
        call += 1;
        return {
          text: call === 1 ? planJson : "chapter 1 body",
          providerId: "openai",
          providerName: "Mock",
          model: "m",
          generatedAt: "2026-12-26T00:00:00.000Z",
          warnings: [],
        };
      };

      let patched = false;
      let threwOnDone = false;
      let caught: unknown;
      try {
        await executeTemplate(
          makeWarmupTemplate("tpl-warmup-done-fail"),
          paper as unknown as Zotero.Item,
          {
            onProgress: (info) => {
              if (
                !patched &&
                info.stage === "chapter" &&
                info.chapterIndex === 1
              ) {
                const note = env.createdNotes[env.createdNotes.length - 1];
                if (!note) return;
                patched = true;
                const realSave = note.saveTx.bind(note);
                note.saveTx = async () => {
                  if (
                    !threwOnDone &&
                    note.html.includes("zab:slot:ch_c1:done")
                  ) {
                    threwOnDone = true;
                    throw new Error("warmup-mark-done-saveTx-failed");
                  }
                  return realSave();
                };
              }
            },
          },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message).to.equal(
        "warmup-mark-done-saveTx-failed",
      );
      expect(threwOnDone).to.equal(true);
      const note = env.createdNotes[env.createdNotes.length - 1];
      expect(note.html).to.not.include(":running");
    }

    // Case 3 (Wave 9 P1-2): chapter 1 warmup model fails AND writing error slot fails once -> resets running slot and preserves original error
    {
      const paper = env.createPaperItem({
        fields: { title: "Warmup Model And Error Write Fail" },
      });
      let call = 0;
      LLMService.chat = async () => {
        call += 1;
        if (call === 1) {
          return {
            text: planJson,
            providerId: "openai",
            providerName: "Mock",
            model: "m",
            generatedAt: "2026-12-26T00:00:00.000Z",
            warnings: [],
          };
        }
        throw new Error("model-fail");
      };

      let patched = false;
      let threwOnErrorSlot = false;
      let caught: unknown;
      try {
        await executeTemplate(
          makeWarmupTemplate("tpl-warmup-error-slot-fail"),
          paper as unknown as Zotero.Item,
          {
            onProgress: (info) => {
              if (
                !patched &&
                info.stage === "chapter" &&
                info.chapterIndex === 1
              ) {
                const note = env.createdNotes[env.createdNotes.length - 1];
                if (!note) return;
                patched = true;
                const realSave = note.saveTx.bind(note);
                note.saveTx = async () => {
                  if (
                    !threwOnErrorSlot &&
                    note.html.includes("zab:slot:ch_c1:error")
                  ) {
                    threwOnErrorSlot = true;
                    throw new Error("error-slot-saveTx-failed");
                  }
                  return realSave();
                };
              }
            },
          },
        );
      } catch (err) {
        caught = err;
      }

      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message).to.equal("model-fail");
      expect(threwOnErrorSlot).to.equal(true);
      const note = env.createdNotes[env.createdNotes.length - 1];
      expect(note.html).to.not.include(":running");
    }
  });
});
