import { expect } from "chai";
import {
  appendItemsTags,
  appendItemTags,
  assignItemToCollections,
  buildCollectionTree,
  filterAndNormalizeTags,
  listLibraryTags,
  normalizeCollectionPath,
  planTagAppend,
  resolveEffectiveExcludeTagPrefixes,
  type FlatCollectionRecord,
} from "../../src/modules/zoteroItemTaxonomy";

interface MockCollectionRecord extends FlatCollectionRecord {
  saveCount: number;
  save: () => Promise<void>;
}

function createTaxonomyEnv(options?: {
  libraryEditable?: boolean;
  tags?: Array<{ tag: string; type?: number }>;
  collections?: FlatCollectionRecord[];
}) {
  const editable = options?.libraryEditable ?? true;
  const libraryTags = (options?.tags || []).map((entry) => ({
    tag: entry.tag,
    type: entry.type ?? 0,
  }));
  const collections = new Map<number, MockCollectionRecord>();
  let nextCollectionId = 100;

  for (const record of options?.collections || []) {
    collections.set(record.id, {
      ...record,
      saveCount: 0,
      async save() {
        this.saveCount++;
      },
    });
  }

  class MockZoteroCollection {
    id = 0;
    key = "";
    name = "";
    parentID: number | null = null;
    libraryID = 1;
    deleted = false;
    saveCount = 0;

    constructor(init: { name: string; libraryID: number; parentID?: number }) {
      this.id = nextCollectionId++;
      this.key = `COL${this.id}`;
      this.name = init.name;
      this.libraryID = init.libraryID;
      this.parentID = init.parentID ?? null;
    }

    async save() {
      this.saveCount++;
      collections.set(this.id, this as unknown as MockCollectionRecord);
    }
  }

  const prevZotero = globalThis.Zotero;
  globalThis.Zotero = {
    ...prevZotero,
    Collection: MockZoteroCollection,
    Libraries: {
      isEditable: () => editable,
    },
    DB: {
      executeTransaction: async <T>(fn: () => Promise<T>) => fn(),
    },
    Tags: {
      getAll: async () => [...libraryTags],
    },
    Collections: {
      getByLibrary: () => Array.from(collections.values()),
    },
  } as unknown as typeof Zotero;

  function createItem(init?: {
    id?: number;
    parentID?: number;
    tags?: Array<{ tag: string; type?: number }>;
    collections?: number[];
  }) {
    const tags = (init?.tags || []).map((t) => ({
      tag: t.tag,
      type: t.type ?? 0,
    }));
    const itemCollections = [...(init?.collections || [])];
    let saveTxCount = 0;
    let saveCount = 0;

    return {
      id: init?.id ?? 1,
      libraryID: 1,
      parentID: init?.parentID ?? 0,
      deleted: false,
      getTags: () => [...tags],
      setTags: (next: Array<{ tag: string; type: number }>) => {
        tags.splice(0, tags.length, ...next.map((t) => ({ ...t })));
      },
      getCollections: () => [...itemCollections],
      addToCollection: (colId: number) => {
        if (!itemCollections.includes(colId)) {
          itemCollections.push(colId);
        }
      },
      removeFromCollection: (colId: number) => {
        const idx = itemCollections.indexOf(colId);
        if (idx >= 0) itemCollections.splice(idx, 1);
      },
      async saveTx() {
        saveTxCount++;
      },
      async save() {
        saveCount++;
      },
      get saveTxCount() {
        return saveTxCount;
      },
      get saveCount() {
        return saveCount;
      },
    };
  }

  return {
    collections,
    createItem,
    restore() {
      globalThis.Zotero = prevZotero;
    },
  };
}

describe("zoteroItemTaxonomy", function () {
  let env: ReturnType<typeof createTaxonomyEnv> | null = null;

  afterEach(function () {
    env?.restore();
    env = null;
  });

  describe("tags helpers", function () {
    it("filters excludePrefixes/includePrefixes, dedupes case-insensitively, and sorts", async function () {
      env = createTaxonomyEnv({
        tags: [
          { tag: "AI-Summary", type: 0 },
          { tag: "ai-deepread", type: 0 },
          { tag: "nlp", type: 0 },
          { tag: "NLP", type: 0 },
          { tag: "Computer Vision", type: 0 },
          { tag: "AutoTag", type: 1 },
        ],
      });

      const list = await listLibraryTags(1, {
        excludePrefixes: ["AI-"],
        types: [0],
      });
      expect(list).to.deep.equal(["Computer Vision", "nlp"]);

      const included = filterAndNormalizeTags(
        ["AI-Summary", "AI-DeepRead", "NLP"],
        { includePrefixes: ["ai-"] },
      );
      expect(included).to.deep.equal(["AI-DeepRead", "AI-Summary"]);
    });

    it("resolves effective exclude tag prefixes with AI- default unless explicitly cleared", function () {
      expect(resolveEffectiveExcludeTagPrefixes(undefined)).to.deep.equal([
        "AI-",
      ]);
      expect(resolveEffectiveExcludeTagPrefixes([])).to.deep.equal([]);
      expect(resolveEffectiveExcludeTagPrefixes(["TMP-"])).to.deep.equal([
        "AI-",
        "TMP-",
      ]);
    });

    it("planTagAppend & appendItemTags enforce allowCreateNew=false with canonical casing and preserveExisting=true", async function () {
      env = createTaxonomyEnv({
        tags: [{ tag: "NLP" }, { tag: "Deep Learning" }, { tag: "AI-Summary" }],
      });
      const item = env.createItem({
        tags: [{ tag: "MyOriginal", type: 0 }],
      });

      const res = await appendItemTags(
        item as unknown as Zotero.Item,
        ["nlp", "deep learning", "InventedTag", "AI-Summary", "myoriginal"],
        {
          allowCreateNew: false,
          excludePrefixes: ["AI-"],
          // 即使调用方误传 false，appendItemTags 仍强制保留原标签
          preserveExisting: false,
        },
      );

      expect(res.existing).to.deep.equal(["MyOriginal"]);
      expect(res.reused).to.deep.equal(["NLP", "Deep Learning"]);
      expect(res.created).to.deep.equal([]);
      expect(res.added).to.deep.equal(["NLP", "Deep Learning"]);
      expect(res.alreadyPresent).to.deep.equal(["myoriginal"]);
      expect(res.skipped).to.deep.equal(["InventedTag", "AI-Summary"]);
      expect(res.finalTags).to.deep.equal([
        "MyOriginal",
        "NLP",
        "Deep Learning",
      ]);
      expect(res.changed).to.equal(true);
      expect(item.saveTxCount).to.equal(1);
    });

    it("appendItemTags with allowCreateNew=true canonicalizes existing library tags before creating new ones", async function () {
      env = createTaxonomyEnv({
        tags: [{ tag: "NLP" }, { tag: "Transformers" }],
      });
      const item = env.createItem({
        tags: [{ tag: "Existing", type: 0 }],
      });

      const res = await appendItemTags(
        item as unknown as Zotero.Item,
        ["nlp", "FreshTopic", "AI-Blocked"],
        {
          allowCreateNew: true,
          excludePrefixes: ["AI-"],
        },
      );

      expect(res.reused).to.deep.equal(["NLP"]);
      expect(res.created).to.deep.equal(["FreshTopic"]);
      expect(res.added).to.deep.equal(["NLP", "FreshTopic"]);
      expect(res.skipped).to.deep.equal(["AI-Blocked"]);
      expect(res.finalTags).to.deep.equal(["Existing", "NLP", "FreshTopic"]);
      expect(item.saveTxCount).to.equal(1);
    });

    it("does not call saveTx when nothing changed and updates multiple items in batch", async function () {
      env = createTaxonomyEnv({
        tags: [{ tag: "NLP" }],
      });
      const item1 = env.createItem({ id: 1, tags: [{ tag: "NLP", type: 0 }] });
      const item2 = env.createItem({ id: 2, tags: [] });

      const single = await appendItemTags(
        item1 as unknown as Zotero.Item,
        ["nlp", "Unknown"],
        { allowCreateNew: false },
      );
      expect(single.changed).to.equal(false);
      expect(item1.saveTxCount).to.equal(0);

      const batch = await appendItemsTags(
        [item1, item2] as unknown as Zotero.Item[],
        ["nlp"],
        { allowCreateNew: false },
      );
      expect(batch[0].result.changed).to.equal(false);
      expect(batch[1].result.changed).to.equal(true);
      expect(item2.getTags().map((t) => t.tag)).to.deep.equal(["NLP"]);
    });

    it("planTagAppend supports pure unit evaluation without Zotero global", function () {
      const { plan } = planTagAppend(
        [{ tag: "Alpha", type: 0 }],
        ["alpha", "beta", "gamma"],
        {
          allowCreateNew: false,
          knownLibraryTags: ["Alpha", "Beta"],
        },
      );
      expect(plan.reused).to.deep.equal(["Beta"]);
      expect(plan.alreadyPresent).to.deep.equal(["Alpha"]);
      expect(plan.skipped).to.deep.equal(["gamma"]);
      expect(plan.finalTags).to.deep.equal(["Alpha", "Beta"]);
    });
  });

  describe("collections helpers", function () {
    it("normalizes path separators (/, ' / ', >, \\) cleanly", function () {
      expect(normalizeCollectionPath("AI/NLP/LLM")).to.deep.equal([
        "AI",
        "NLP",
        "LLM",
      ]);
      expect(normalizeCollectionPath("AI / NLP / LLM")).to.deep.equal([
        "AI",
        "NLP",
        "LLM",
      ]);
      expect(normalizeCollectionPath("AI > NLP > LLM")).to.deep.equal([
        "AI",
        "NLP",
        "LLM",
      ]);
      expect(normalizeCollectionPath("AI\\NLP\\LLM")).to.deep.equal([
        "AI",
        "NLP",
        "LLM",
      ]);
      expect(normalizeCollectionPath(" / AI > / NLP \\ ")).to.deep.equal([
        "AI",
        "NLP",
      ]);
      expect(normalizeCollectionPath("   /  >  ")).to.deep.equal([]);
    });

    it("builds hierarchical collection tree with scope/exclude filters and cycle protection", function () {
      const records: FlatCollectionRecord[] = [
        { id: 1, key: "C1", name: "Inbox", parentID: null, libraryID: 1 },
        { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
        { id: 3, key: "C3", name: "NLP", parentID: 2, libraryID: 1 },
        { id: 4, key: "C4", name: "Archive", parentID: 2, libraryID: 1 },
        { id: 5, key: "C5", name: "Old", parentID: 4, libraryID: 1 },
        { id: 6, key: "C6", name: "LoopA", parentID: 7, libraryID: 1 },
        { id: 7, key: "C7", name: "LoopB", parentID: 6, libraryID: 1 },
      ];

      const filtered = buildCollectionTree(records, {
        scopeCollectionIds: [2],
        excludedCollectionIds: [4],
      });
      expect(filtered.map((n) => n.path)).to.deep.equal(["AI", "AI / NLP"]);

      const all = buildCollectionTree(records);
      expect(all.length).to.equal(7);
    });

    it("assigns multiple collections, respects allowMultiple=false truncation, and filters scope/blacklist", async function () {
      env = createTaxonomyEnv({
        collections: [
          { id: 1, key: "C1", name: "Inbox", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
          { id: 3, key: "C3", name: "NLP", parentID: 2, libraryID: 1 },
          { id: 4, key: "C4", name: "Vision", parentID: 2, libraryID: 1 },
          { id: 5, key: "C5", name: "Archive", parentID: 2, libraryID: 1 },
          { id: 6, key: "C6", name: "Other", parentID: null, libraryID: 1 },
        ],
      });

      const item = env.createItem({ collections: [1] });
      const resMulti = await assignItemToCollections(
        item as unknown as Zotero.Item,
        ["AI / NLP", "AI > Vision", "AI / Archive", "Other"],
        {
          allowMultiple: true,
          scopeCollectionIds: [2],
          excludedCollectionIds: [5],
        },
      );
      expect(resMulti.assignedIds).to.deep.equal([3, 4]);
      expect(resMulti.addedIds).to.deep.equal([3, 4]);
      expect(resMulti.skippedTargets).to.deep.equal([
        { target: "AI / Archive", reason: "collection-out-of-scope" },
        { target: "Other", reason: "collection-out-of-scope" },
      ]);

      const itemSingle = env.createItem({ collections: [1] });
      const resSingle = await assignItemToCollections(
        itemSingle as unknown as Zotero.Item,
        ["NonExistent", "AI / NLP", "AI / Vision"],
        {
          allowMultiple: false,
          allowCreateSubcollection: false,
        },
      );
      // 跳过无效项后归入首个有效目标合集，截断后续
      expect(resSingle.assignedIds).to.deep.equal([3]);
      expect(resSingle.skippedTargets).to.deep.equal([
        { target: "NonExistent", reason: "collection-not-found" },
        { target: "AI / Vision", reason: "multiple-not-allowed" },
      ]);
    });

    it("enforces createUnderParentIds, maxNewDepth, and duplicate-name safety when creating subcollections", async function () {
      env = createTaxonomyEnv({
        collections: [
          { id: 1, key: "C1", name: "Inbox", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
          { id: 3, key: "C3", name: "Other", parentID: null, libraryID: 1 },
        ],
      });

      const item = env.createItem({ collections: [1] });
      const res = await assignItemToCollections(
        item as unknown as Zotero.Item,
        [
          "AI / Agents / Planning",
          "AI / agents / Memory",
          "AI / Too / Deep / Path",
          "Other / Unauthorized",
          "NewRoot / Sub",
        ],
        {
          allowMultiple: true,
          allowCreateSubcollection: true,
          createUnderParentIds: [2],
          maxNewDepth: 2,
          removeFromSourceCollectionIds: [1],
        },
      );

      // 仅创建了 Agents、Planning、Memory 三个（agents 复用了同父下已创建的 Agents）
      expect(res.createdCollections.map((c) => c.path)).to.deep.equal([
        "AI / Agents",
        "AI / Agents / Planning",
        "AI / Agents / Memory",
      ]);
      expect(res.removedIds).to.deep.equal([1]);
      expect(res.skippedTargets).to.deep.equal([
        { target: "AI / Too / Deep / Path", reason: "exceeds-max-new-depth" },
        {
          target: "Other / Unauthorized",
          reason: "create-parent-not-allowed",
        },
        { target: "NewRoot / Sub", reason: "create-parent-not-allowed" },
      ]);

      // 允许在根目录创建（null），但仍受 maxNewDepth 限制
      const item2 = env.createItem({ collections: [] });
      const rootRes = await assignItemToCollections(
        item2 as unknown as Zotero.Item,
        ["Methods", "Too / Deep"],
        {
          allowCreateSubcollection: true,
          createUnderParentIds: [null],
          maxNewDepth: 1,
        },
      );
      expect(rootRes.createdCollections.map((c) => c.path)).to.deep.equal([
        "Methods",
      ]);
      expect(rootRes.skippedTargets).to.deep.equal([
        { target: "Too / Deep", reason: "exceeds-max-new-depth" },
      ]);
    });

    it("protects source collections from accidental removal when no target matches or target overlaps source", async function () {
      env = createTaxonomyEnv({
        collections: [
          { id: 1, key: "C1", name: "Inbox", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
        ],
      });

      // 情况 1：全部目标被拒绝时，绝不移出 Inbox
      const itemNoMatch = env.createItem({ collections: [1] });
      const noMatchRes = await assignItemToCollections(
        itemNoMatch as unknown as Zotero.Item,
        ["Missing / Collection"],
        {
          allowCreateSubcollection: false,
          removeFromSourceCollectionIds: [1],
        },
      );
      expect(noMatchRes.assignedIds).to.deep.equal([]);
      expect(noMatchRes.removedIds).to.deep.equal([]);
      expect(noMatchRes.afterIds).to.deep.equal([1]);
      expect(noMatchRes.changed).to.equal(false);

      // 情况 2：条目已位于目标合集中时，仍可移出来源 Inbox
      const itemAlreadyInTarget = env.createItem({ collections: [1, 2] });
      const alreadyRes = await assignItemToCollections(
        itemAlreadyInTarget as unknown as Zotero.Item,
        ["AI"],
        {
          removeFromSourceCollectionIds: [1],
        },
      );
      expect(alreadyRes.assignedIds).to.deep.equal([2]);
      expect(alreadyRes.addedIds).to.deep.equal([]);
      expect(alreadyRes.removedIds).to.deep.equal([1]);
      expect(alreadyRes.afterIds).to.deep.equal([2]);
      expect(alreadyRes.changed).to.equal(true);

      // 情况 3：目标本身在 removeFromSourceCollectionIds 中时，不自相矛盾地移出
      const itemOverlap = env.createItem({ collections: [1] });
      const overlapRes = await assignItemToCollections(
        itemOverlap as unknown as Zotero.Item,
        ["Inbox", "AI"],
        {
          removeFromSourceCollectionIds: [1],
        },
      );
      expect(overlapRes.assignedIds).to.deep.equal([1, 2]);
      expect(overlapRes.removedIds).to.deep.equal([]);
      expect(overlapRes.afterIds).to.deep.equal([1, 2]);
    });

    it("rejects read-only library and child items", async function () {
      env = createTaxonomyEnv({ libraryEditable: false });
      const topItem = env.createItem({ parentID: 0 });
      let readOnlyError: Error | null = null;
      try {
        await assignItemToCollections(topItem as unknown as Zotero.Item, [
          "AI",
        ]);
      } catch (error) {
        readOnlyError = error as Error;
      }
      expect(readOnlyError).to.not.equal(null);

      env.restore();
      env = createTaxonomyEnv({ libraryEditable: true });
      const childItem = env.createItem({ parentID: 99 });
      let childError: Error | null = null;
      try {
        await assignItemToCollections(childItem as unknown as Zotero.Item, [
          "AI",
        ]);
      } catch (error) {
        childError = error as Error;
      }
      expect(childError).to.not.equal(null);
    });
  });
});
