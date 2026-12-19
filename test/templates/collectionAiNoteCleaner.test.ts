import { expect } from "chai";
import { classifyZoteroAiutoNote } from "../../src/modules/aiNoteClassifier";
import { CollectionAiNoteCleaner } from "../../src/modules/collectionAiNoteCleaner";
import { TaskQueueManager } from "../../src/modules/taskQueue";

interface MockNote {
  id: number;
  tags: Array<{ tag: string }>;
  html: string;
  deleted: boolean;
  getTags: () => Array<{ tag: string }>;
  getNote: () => string;
  eraseTx: () => Promise<void>;
}

describe("collectionAiNoteCleaner & aiNoteClassifier regression", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevCollections: unknown;
  let notes: Map<number, MockNote>;
  let clearedCalls: Array<{ itemIds: number[]; types: string[] }>;
  let originalGetInstance: typeof TaskQueueManager.getInstance;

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

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevCollections = (globals.Zotero as Record<string, unknown> | undefined)
      ?.Collections;
    notes = new Map();
    clearedCalls = [];

    originalGetInstance = TaskQueueManager.getInstance;
    TaskQueueManager.getInstance = () =>
      ({
        clearTasksForItems: async (itemIds: number[], types: string[]) => {
          clearedCalls.push({ itemIds, types });
          return types.length;
        },
        addTask: async () => "legacy-summary",
        addDeepReadTask: async () => "legacy-deepread",
        addTemplateTask: async () => "tpl-task",
      }) as unknown as TaskQueueManager;

    globals.Zotero = {
      Prefs: (prevZotero as { Prefs?: unknown } | undefined)?.Prefs,
      Items: {
        getAsync: async (id: number) => notes.get(id) || null,
      },
      Collections: {
        getByParent: () => [],
      },
    };
  });

  afterEach(function () {
    TaskQueueManager.getInstance = originalGetInstance;
    if (prevZotero && typeof prevZotero === "object" && prevCollections) {
      (prevZotero as Record<string, unknown>).Collections = prevCollections;
    }
    globals.Zotero = prevZotero;
  });

  it("classifies new AI-Template:* notes and legacy AI-Summary/AI-DeepRead/AI-Butler notes", function () {
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-summary" }, { tag: "AI-Summary" }],
        "<h1>[总结] Paper</h1><p>Content</p>",
      ),
    ).to.equal("template");
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-Summary" }],
        "<h1>AI 总结 - Paper</h1><p>Summary</p>",
      ),
    ).to.equal("summary");
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-DeepRead" }],
        "<h2>AI 精读 - Paper</h2><p>Deep read</p>",
      ),
    ).to.equal("deepRead");
    expect(
      classifyZoteroAiutoNote([], "<h2>AI Butler - Paper</h2><p>Legacy</p>"),
    ).to.equal("summary");
    expect(
      classifyZoteroAiutoNote(
        [],
        "<h2>Reading thoughts</h2><p>Manual note</p>",
      ),
    ).to.equal(null);
  });

  it("inspects and cleans template + legacy AI notes while leaving user notes untouched", async function () {
    makeNote(
      101,
      ["AI-Template:custom-tpl-1"],
      "<h1>[自定义] Paper</h1><p>Template output</p>",
    );
    makeNote(
      102,
      ["AI-Summary"],
      "<h1>AI 总结 - Paper</h1><p>Legacy summary</p>",
    );
    makeNote(
      103,
      ["AI-DeepRead"],
      "<h2>AI 精读 - Paper</h2><p>Legacy deep read</p>",
    );
    makeNote(
      104,
      [],
      "<h2>AI Butler - Legacy Title</h2><p>Legacy butler note</p>",
    );
    makeNote(105, ["reading"], "<h2>My Manual Note</h2><p>Do not delete</p>");

    const paper = {
      id: 1,
      isRegularItem: () => true,
      getField: () => "Sample Paper",
      getNotes: () => [101, 102, 103, 104, 105],
    } as unknown as Zotero.Item;

    const collection = {
      id: 10,
      name: "Test Collection",
      getChildItems: () => [paper],
    } as unknown as Zotero.Collection;

    const summaryPlan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      "summary",
    );
    expect(summaryPlan.notes.map((n) => n.noteId)).to.deep.equal([102, 104]);

    const allPlan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      "all",
    );
    expect(allPlan.notes.map((n) => n.noteId)).to.deep.equal([
      101, 102, 103, 104,
    ]);
    expect(allPlan.counts.template).to.equal(1);
    expect(allPlan.counts.summary).to.equal(2);
    expect(allPlan.counts.deepRead).to.equal(1);
    expect(allPlan.itemPlans[0].templateIds).to.deep.equal(["custom-tpl-1"]);

    const result = await CollectionAiNoteCleaner.applyPlan(allPlan, "delete");
    expect(result.deletedNotes).to.equal(4);
    expect(result.failedDeletes).to.equal(0);
    expect(clearedCalls).to.have.lengthOf(1);
    expect(clearedCalls[0].types).to.include.members([
      "template",
      "summary",
      "deepRead",
    ]);

    expect(notes.get(101)?.deleted).to.equal(true);
    expect(notes.get(102)?.deleted).to.equal(true);
    expect(notes.get(103)?.deleted).to.equal(true);
    expect(notes.get(104)?.deleted).to.equal(true);
    expect(notes.get(105)?.deleted).to.equal(false);
  });
});
