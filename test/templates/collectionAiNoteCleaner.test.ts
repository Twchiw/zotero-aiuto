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
}

describe("collectionAiNoteCleaner (pure AI-Template mode)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevCollections: unknown;
  let notes: Map<number, MockNote>;
  let clearedCalls: Array<{ itemIds: number[]; templateIds?: string[] }>;
  let queuedCalls: Array<{ itemId: number; templateId: string }>;
  let existingTemplates: Set<string>;
  let originalGetInstance: typeof TaskQueueManager.getInstance;
  let originalGetTemplate: typeof TemplateStore.getTemplate;

  function makeNote(id: number, tags: string[], html: string): MockNote {
    const note: MockNote = {
      id,
      tags: tags.map((tag) => ({ tag })),
      html,
      deleted: false,
      getTags: () => note.tags,
      getNote: () => note.html,
      eraseTx: async () => {
        note.deleted = true;
      },
    };
    notes.set(id, note);
    return note;
  }

  function makeCollection() {
    const paper = {
      id: 1,
      isRegularItem: () => true,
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

    originalGetTemplate = TemplateStore.getTemplate;
    TemplateStore.getTemplate = (id: string) =>
      existingTemplates.has(id)
        ? ({ id, name: id } as ProcessingTemplate)
        : null;

    globals.Zotero = {
      Prefs: (prevZotero as { Prefs?: unknown } | undefined)?.Prefs,
      Items: {
        getAsync: async (id: number) =>
          notes.get(id) ||
          (id === 1
            ? {
                id: 1,
                isRegularItem: () => true,
              }
            : null),
      },
      Collections: {
        getByParent: () => [],
      },
    };
  });

  afterEach(function () {
    TaskQueueManager.getInstance = originalGetInstance;
    TemplateStore.getTemplate = originalGetTemplate;
    if (prevZotero && typeof prevZotero === "object" && prevCollections) {
      (prevZotero as Record<string, unknown>).Collections = prevCollections;
    }
    globals.Zotero = prevZotero;
  });

  it("inspects and cleans all AI-Template notes including incomplete drafts and deleted templates", async function () {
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
    expect(result.deletedNotes).to.equal(3);
    expect(result.failedDeletes).to.equal(0);
    expect(clearedCalls).to.deep.equal([{ itemIds: [1] }]);

    // Deleted template is cleaned but not re-queued
    expect(queuedCalls).to.deep.equal([
      { itemId: 1, templateId: "custom-tpl-1" },
      { itemId: 1, templateId: "builtin-summary" },
    ]);
    expect(result.queuedCount).to.equal(2);
    expect(result.queuedTemplateCounts).to.deep.equal({
      "custom-tpl-1": 1,
      "builtin-summary": 1,
    });

    expect(notes.get(101)?.deleted).to.equal(true);
    expect(notes.get(102)?.deleted).to.equal(true);
    expect(notes.get(103)?.deleted).to.equal(true);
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

  it("filters and regenerates only selected template IDs in templates mode", async function () {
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
    expect(result.deletedNotes).to.equal(2);
    expect(clearedCalls).to.deep.equal([
      { itemIds: [1], templateIds: ["custom-tpl-1"] },
    ]);
    expect(result.queuedCount).to.equal(1);
    expect(result.queuedTemplateCounts).to.deep.equal({
      "custom-tpl-1": 1,
    });
    // Deduplicated: only one regenerate task for custom-tpl-1 on item 1
    expect(queuedCalls).to.deep.equal([
      { itemId: 1, templateId: "custom-tpl-1" },
    ]);
    expect(notes.get(201)?.deleted).to.equal(true);
    expect(notes.get(202)?.deleted).to.equal(true);
    expect(notes.get(203)?.deleted).to.equal(false);
  });
});
