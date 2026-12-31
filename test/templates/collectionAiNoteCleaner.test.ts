import {
  rebuildNote,
  noteRevision,
} from "../../src/modules/collectionNoteRebuild";
import { LLMEndpointManager } from "../../src/modules/llmEndpointManager";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import { expect } from "chai";
import { CollectionAiNoteCleaner } from "../../src/modules/collectionAiNoteCleaner";
import { TaskQueueManager } from "../../src/modules/taskQueue";
import { TemplateStore } from "../../src/modules/templates/templateStore";
import type { ProcessingTemplate } from "../../src/modules/templates/types";

interface MockNote {
  id: number;
  tags: Array<{ tag: string }>;
  html: string;
  deleted: boolean;
  getTags: () => Array<{ tag: string }>;
  getNote: () => string;
  eraseTx: () => Promise<void>;
  saveTx: () => Promise<void>;
}

describe("collectionAiNoteCleaner (pure AI-Template mode)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevCollections: unknown;
  let notes: Map<number, MockNote>;
  let clearedCalls: Array<{ itemIds: number[]; templateIds?: string[] }>;
  let queuedCalls: Array<{ itemId: number; templateId: string }>;
  let existingTemplates: Set<string>;
  let originalEndpoints: typeof LLMEndpointManager.getEnabledEndpoints;
  let originalAttachment: typeof ContentExtractor.hasUsableAnalyzableAttachment;
  let originalGetInstance: typeof TaskQueueManager.getInstance;
  let originalGetTemplate: typeof TemplateStore.getTemplate;

  function makeNote(
    id: number,
    tags: string[],
    html: string,
    persisted = true,
  ): MockNote {
    const note = {
      id,
      key: String(id),
      parentID: 1,
      dateModified: "2026-12-31",
      isNote: () => true,
      isEditable: () => true,
      addTag: (tag: string) => note.tags.push({ tag }),
      removeTag: (tag: string) => {
        note.tags = note.tags.filter((t) => t.tag !== tag);
      },
      setNote: (html: string) => {
        note.html = html;
      },
      saveTx: async () => {},
      tags: tags.map((tag) => ({ tag })),
      html,
      deleted: false,
      getTags: () => note.tags,
      getNote: () => note.html,
      eraseTx: async () => {
        note.deleted = true;
      },
    };
    if (persisted) notes.set(id, note);
    return note;
  }

  function makeCollection() {
    const paper = {
      id: 1,
      isRegularItem: () => true,
      isEditable: () => true,
      libraryID: 1,
      getField: () => "Sample Paper",
      getNotes: () => Array.from(notes.keys()),
    } as unknown as Zotero.Item;

    return {
      paper,
      collection: {
        id: 10,
        name: "Test Collection",
        getChildItems: () => [paper],
      } as unknown as Zotero.Collection,
    };
  }

  beforeEach(function () {
    originalEndpoints = LLMEndpointManager.getEnabledEndpoints;
    originalAttachment = ContentExtractor.hasUsableAnalyzableAttachment;
    prevZotero = globals.Zotero;
    prevCollections = (globals.Zotero as Record<string, unknown> | undefined)
      ?.Collections;
    notes = new Map();
    clearedCalls = [];
    queuedCalls = [];
    existingTemplates = new Set(["builtin-summary", "custom-tpl-1"]);

    originalGetInstance = TaskQueueManager.getInstance;
    TaskQueueManager.getInstance = () =>
      ({
        getAllTasks: () => [],
        clearTasksForItems: async (
          itemIds: number[],
          templateIds?: string[],
        ) => {
          clearedCalls.push(
            templateIds !== undefined ? { itemIds, templateIds } : { itemIds },
          );
          return itemIds.length;
        },
        addTemplateTask: async (item: Zotero.Item, templateId: string) => {
          queuedCalls.push({ itemId: item.id, templateId });
          return `tpl-task-${templateId}`;
        },
      }) as unknown as TaskQueueManager;

    LLMEndpointManager.getEnabledEndpoints = () =>
      [
        {
          id: "ready",
          apiUrl: "https://example.org",
          model: "test",
          apiKey: "test",
        },
      ] as ReturnType<typeof LLMEndpointManager.getEnabledEndpoints>;
    originalGetTemplate = TemplateStore.getTemplate;
    TemplateStore.getTemplate = (id: string) =>
      existingTemplates.has(id)
        ? ({
            id,
            name: id,
            enabled: true,
            inputs: {},
            steps: [{ id: "step" }],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "{{title}}",
                contentSource: "merged",
                writeMode: "overwrite",
              },
            ],
          } as ProcessingTemplate)
        : null;

    globals.Zotero = {
      Prefs: (prevZotero as { Prefs?: unknown } | undefined)?.Prefs,
      Libraries: { isEditable: () => true },
      Item: class {
        constructor() {
          return makeNote(999, [], "");
        }
      },
      Items: {
        getAsync: async (id: number) =>
          notes.get(id) ||
          (id === 1
            ? {
                id: 1,
                isRegularItem: () => true,
                isEditable: () => true,
                libraryID: 1,
              }
            : null),
      },
      Collections: {
        getByParent: () => [],
      },
    };
  });

  afterEach(function () {
    LLMEndpointManager.getEnabledEndpoints = originalEndpoints;
    ContentExtractor.hasUsableAnalyzableAttachment = originalAttachment;
    TaskQueueManager.getInstance = originalGetInstance;
    TemplateStore.getTemplate = originalGetTemplate;
    if (prevZotero && typeof prevZotero === "object" && prevCollections) {
      (prevZotero as Record<string, unknown>).Collections = prevCollections;
    }
    globals.Zotero = prevZotero;
  });

  it("preserves all originals and queues only available templates", async function () {
    makeNote(
      101,
      ["AI-Template:custom-tpl-1"],
      "<h1>[自定义] Paper</h1><p>Template output</p>",
    );
    makeNote(
      102,
      ["AI-Template:builtin-summary"],
      "<h1>[总结] Paper</h1><p>Summary</p>",
    );
    makeNote(
      103,
      ["AI-Template:deleted-tpl", "AI-Incomplete"],
      "<h1>[旧模板] Paper</h1><p>Draft</p>",
    );
    makeNote(104, ["AI-Summary"], "<h1>Legacy Summary</h1>");
    makeNote(105, ["AI-DeepRead"], "<h2>Legacy Deep Read</h2>");
    makeNote(106, ["reading"], "<h2>My Manual Note</h2><p>Do not delete</p>");

    const { collection } = makeCollection();
    const allPlan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      { mode: "all" },
      "deleteAndRegenerate",
    );

    expect(allPlan.notes.map((n) => n.noteId)).to.deep.equal([101, 102, 103]);
    expect(allPlan.templateCounts).to.deep.equal({
      "custom-tpl-1": 1,
      "builtin-summary": 1,
      "deleted-tpl": 1,
    });
    expect(allPlan.itemPlans[0].templateIds).to.deep.equal([
      "custom-tpl-1",
      "builtin-summary",
      "deleted-tpl",
    ]);

    const result = await CollectionAiNoteCleaner.applyPlan(
      allPlan,
      "deleteAndRegenerate",
    );
    expect(result.deletedNotes).to.equal(0);
    expect(result.failedDeletes).to.equal(0);
    expect(clearedCalls).to.deep.equal([]);

    // 原稿保留，缺失模板跳过
    expect(queuedCalls).to.deep.equal([
      { itemId: 1, templateId: "custom-tpl-1" },
      { itemId: 1, templateId: "builtin-summary" },
    ]);
    expect(result.queuedCount).to.equal(2);
    expect(result.queuedTemplateCounts).to.deep.equal({
      "custom-tpl-1": 1,
      "builtin-summary": 1,
    });

    expect(notes.get(101)?.deleted).to.equal(false);
    expect(notes.get(102)?.deleted).to.equal(false);
    expect(notes.get(103)?.deleted).to.equal(false);
    expect(notes.get(104)?.deleted).to.equal(false);
    expect(notes.get(105)?.deleted).to.equal(false);
    expect(notes.get(106)?.deleted).to.equal(false);
  });

  it("maps old identifiers to their template and excludes notes owned by another template", async function () {
    const originalList = TemplateStore.listTemplates;
    TemplateStore.listTemplates = () => [
      {
        id: "custom-tpl-1",
        identifier: "current",
        identifierAliases: ["old"],
      } as ProcessingTemplate,
      { id: "builtin-summary" } as ProcessingTemplate,
    ];
    try {
      makeNote(301, ["AI-Template:old"], "<p>old</p>");
      makeNote(
        302,
        ["AI-Template:current", "AI-Template:builtin-summary"],
        "<p>shared</p>",
      );
      const { collection } = makeCollection();
      const plan = await CollectionAiNoteCleaner.inspectCollection(collection, {
        mode: "templates",
        templateIds: ["custom-tpl-1"],
      });
      expect(plan.notes.map((note) => note.noteId)).to.deep.equal([301]);
      expect(plan.notes[0].templateIds).to.deep.equal(["custom-tpl-1"]);
    } finally {
      TemplateStore.listTemplates = originalList;
    }
  });

  it("skips ambiguous drafts for the same template in templates mode", async function () {
    makeNote(201, ["AI-Template:custom-tpl-1"], "<h1>[自定义] Paper 1</h1>");
    makeNote(
      202,
      ["AI-Template:custom-tpl-1", "AI-Incomplete"],
      "<h1>[自定义] Paper 1 draft</h1>",
    );
    makeNote(203, ["AI-Template:builtin-summary"], "<h1>[总结] Paper 1</h1>");

    const { collection } = makeCollection();
    const scopedPlan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      { mode: "templates", templateIds: ["custom-tpl-1"] },
      "deleteAndRegenerate",
    );

    expect(scopedPlan.notes.map((n) => n.noteId)).to.deep.equal([201, 202]);
    expect(scopedPlan.templateCounts).to.deep.equal({
      "custom-tpl-1": 2,
    });
    expect(scopedPlan.itemPlans[0].templateIds).to.deep.equal(["custom-tpl-1"]);

    const result = await CollectionAiNoteCleaner.applyPlan(
      scopedPlan,
      "deleteAndRegenerate",
    );
    expect(result.deletedNotes).to.equal(0);
    expect(clearedCalls).to.deep.equal([]);
    expect(result.queuedCount).to.equal(0);
    expect(queuedCalls).to.deep.equal([]);
    expect(notes.get(201)?.deleted).to.equal(false);
    expect(notes.get(202)?.deleted).to.equal(false);
    expect(notes.get(203)?.deleted).to.equal(false);
  });

  it("deletes only in explicit delete mode", async function () {
    const draft = makeNote(301, ["AI-Template:missing"], "original");
    const plan = await CollectionAiNoteCleaner.inspectCollection(
      makeCollection().collection,
      { mode: "all" },
    );
    const result = await CollectionAiNoteCleaner.applyPlan(plan, "delete");
    expect(result.deletedNotes).to.equal(1);
    expect(draft.deleted).to.equal(true);
    expect(queuedCalls).to.deep.equal([]);
  });

  it("skips unavailable endpoints, attachments and edits after confirmation", async function () {
    const draft = makeNote(301, ["AI-Template:custom-tpl-1"], "original");
    const template = TemplateStore.getTemplate("custom-tpl-1")!;
    TemplateStore.getTemplate = () => template;
    const inspect = () =>
      CollectionAiNoteCleaner.inspectCollection(
        makeCollection().collection,
        { mode: "all" },
        "deleteAndRegenerate",
      );
    template.endpointId = "missing";
    expect((await inspect()).notes[0].rebuildable).to.equal(false);
    template.endpointId = "ready";
    template.inputs.attachmentFulltext = true;
    ContentExtractor.hasUsableAnalyzableAttachment = async () => false;
    expect((await inspect()).notes[0].rebuildable).to.equal(false);
    template.inputs.attachmentFulltext = false;
    const plan = await inspect();
    draft.html = "edited";
    expect(
      (await CollectionAiNoteCleaner.applyPlan(plan, "deleteAndRegenerate"))
        .queuedCount,
    ).to.equal(0);
    expect(draft.deleted).to.equal(false);
  });

  it("archives only after successful generation and readable save", async function () {
    const draft = makeNote(
      301,
      ["AI-Template:custom-tpl-1", "reading"],
      "original",
    );
    const template = TemplateStore.getTemplate("custom-tpl-1")!;
    template.finalActions.push({
      type: "addTags",
    } as (typeof template.finalActions)[number]);
    const revision = await noteRevision(draft as unknown as Zotero.Item);
    const run = (fail: boolean, aborted = false) =>
      rebuildNote(
        makeCollection().paper,
        template,
        revision,
        { abortSignal: { aborted } },
        async (projected) => {
          expect(projected.finalActions).to.deep.equal([]);
          if (fail) throw new Error("model failed");
          return {
            status: "completed",
            mergedOutput: "new content",
            contextSnapshot: { title: "Paper", stepOutputs: {} },
          } as Awaited<ReturnType<typeof rebuildNote>>;
        },
      );
    await run(true).then(
      () => expect.fail(),
      (error) => expect(error.message).to.equal("model failed"),
    );
    expect(draft.tags[0].tag).to.equal("AI-Template:custom-tpl-1");
    await run(false, true).then(
      () => expect.fail(),
      () => {},
    );
    expect(notes.has(999)).to.equal(false);
    const originalItem = (globals.Zotero as { Item: unknown }).Item;
    (globals.Zotero as { Item: unknown }).Item = class {
      constructor() {
        const note = makeNote(998, [], "", false);
        note.saveTx = async () => {
          throw new Error("save failed");
        };
        return note;
      }
    };
    await run(false).then(
      () => expect.fail(),
      (error) => expect(error.message).to.equal("save failed"),
    );
    expect(draft.tags[0].tag).to.equal("AI-Template:custom-tpl-1");
    (globals.Zotero as { Item: unknown }).Item = originalItem;
    await run(false);
    expect(notes.get(999)?.html).to.contain("new content");
    expect(draft.html).to.equal("original");
    expect(draft.tags.map((t) => t.tag)).to.deep.equal([
      "reading",
      "AI-Archived:custom-tpl-1",
    ]);
  });
});
