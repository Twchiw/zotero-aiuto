import { expect } from "chai";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import LLMService from "../../src/modules/llmService";
import { buildBuiltinAutoTaxonomyTemplate } from "../../src/modules/templates/builtinTemplates";
import {
  executeAddTagsAction,
  executeAssignCollectionsAction,
  parseCollectionsFromLlmOutput,
  parseTagsFromLlmOutput,
  type AddTagsActionData,
  type AssignCollectionsActionData,
} from "../../src/modules/templates/taxonomyActionExecutor";
import { executeTemplate } from "../../src/modules/templates/templateEngine";
import { inspectTemplateRun } from "../../src/modules/templates/templateRunPolicy";
import {
  closeTaxonomyHistory,
  hasTaxonomyResult,
  initializeTaxonomyHistory,
} from "../../src/modules/templates/taxonomyHistory";
import type { TemplateContextSnapshot } from "../../src/modules/templates/types";
import type { FlatCollectionRecord } from "../../src/modules/zoteroItemTaxonomy";
import { setPref } from "../../src/utils/prefs";

const longTag = "生成式人工智能与地域公共品牌视觉系统".repeat(10);

interface MockCollectionRecord extends FlatCollectionRecord {
  save: () => Promise<void>;
}

function createMockHost(options?: {
  tags?: Array<{ tag: string; type?: number }>;
  collections?: FlatCollectionRecord[];
}) {
  const libraryTags = (options?.tags || []).map((t) => ({
    tag: t.tag,
    type: t.type ?? 0,
  }));
  const collections = new Map<number, MockCollectionRecord>();
  let nextCollectionId = 200;

  for (const col of options?.collections || []) {
    collections.set(col.id, {
      ...col,
      async save() {},
    });
  }

  class MockZoteroCollection {
    id = 0;
    key = "";
    name = "";
    parentID: number | null = null;
    libraryID = 1;
    deleted = false;

    constructor(init: { name: string; libraryID: number; parentID?: number }) {
      this.id = nextCollectionId++;
      this.key = `C${this.id}`;
      this.name = init.name;
      this.libraryID = init.libraryID;
      this.parentID = init.parentID ?? null;
    }

    async save() {
      collections.set(this.id, this as unknown as MockCollectionRecord);
    }
  }

  const prevZotero = globalThis.Zotero;
  globalThis.Zotero = {
    ...prevZotero,
    Collection: MockZoteroCollection,
    Libraries: {
      isEditable: () => true,
    },
    DB: {
      executeTransaction: async <T>(fn: () => Promise<T>) => fn(),
    },
    ItemFields: {
      getID: (name: string) => (name ? 1 : 0),
      isValidForType: () => true,
    },
    ItemTypes: {
      getName: () => "journalArticle",
    },
    Tags: {
      getAll: async () => [...libraryTags],
    },
    Collections: {
      getByLibrary: () => Array.from(collections.values()),
    },
  } as unknown as typeof Zotero;

  function createPaper(init?: {
    fields?: Record<string, string>;
    tags?: string[];
    collections?: number[];
  }) {
    const fields: Record<string, string> = {
      title: "Efficient Multimodal Reasoning",
      abstractNote: "We study fast inference for vision-language models.",
      date: "2025",
      publicationTitle: "ICLR",
      ...(init?.fields || {}),
    };
    const tags = (init?.tags || []).map((tag) => ({ tag, type: 0 }));
    const itemCollections = [...(init?.collections || [])];

    return {
      id: 42,
      libraryID: 1,
      itemTypeID: 1,
      parentID: 0,
      deleted: false,
      isAttachment: () => false,
      isNote: () => false,
      getField: (name: string) => fields[name] ?? "",
      setField: (name: string, value: string) => {
        fields[name] = value;
      },
      getCreators: () => [
        { creatorType: "author", firstName: "Lin", lastName: "Chen" },
      ],
      getTags: () => [...tags],
      setTags: (next: Array<{ tag: string; type: number }>) => {
        tags.splice(0, tags.length, ...next.map((t) => ({ ...t })));
      },
      getNotes: () => [],
      getCollections: () => [...itemCollections],
      addToCollection: (id: number) => {
        if (!itemCollections.includes(id)) itemCollections.push(id);
      },
      removeFromCollection: (id: number) => {
        const idx = itemCollections.indexOf(id);
        if (idx >= 0) itemCollections.splice(idx, 1);
      },
      async saveTx() {},
      async save() {},
    };
  }

  return {
    collections,
    createPaper,
    restore() {
      globalThis.Zotero = prevZotero;
    },
  };
}

describe("taxonomyActionExecutor", function () {
  let host: ReturnType<typeof createMockHost> | null = null;
  let origGenerate: typeof LLMService.generate;
  let origExtract: typeof ContentExtractor.extractAnalyzableContentFromItem;
  let databasePath: string;
  let failWrite: boolean;
  let originalZotero: typeof Zotero;
  let originalPathUtils: typeof PathUtils;

  beforeEach(async function () {
    databasePath = ":memory:";
    failWrite = false;
    originalZotero = Zotero;
    originalPathUtils = globalThis.PathUtils;
    Object.assign(globalThis, { PathUtils: { join } });
    const DBConnection = class {
      db = new DatabaseSync(databasePath);
      constructor(path: string) {
        expect(path).to.equal(join(tmpdir(), "zotero-aiuto-taxonomy.sqlite"));
      }
      async queryAsync(sql: string, params: (string | number)[] = []) {
        if (failWrite && sql.startsWith("INSERT")) throw new Error("disk full");
        return this.db.prepare(sql).all(...params);
      }
      async closeDatabase() {
        this.db.close();
      }
    };
    globalThis.Zotero = {
      ...originalZotero,
      DBConnection,
      DataDirectory: { dir: tmpdir() },
    } as unknown as typeof Zotero;
    await initializeTaxonomyHistory();
    setPref("enablePdfSizeLimit", false);
    setPref("enablePromptCacheOptimization", false);
    origGenerate = LLMService.generate;
    origExtract = ContentExtractor.extractAnalyzableContentFromItem;
  });

  afterEach(async function () {
    await closeTaxonomyHistory();
    LLMService.generate = origGenerate;
    ContentExtractor.extractAnalyzableContentFromItem = origExtract;
    host?.restore();
    globalThis.Zotero = originalZotero;
    Object.assign(globalThis, { PathUtils: originalPathUtils });
    host = null;
  });

  describe("parseTagsFromLlmOutput", function () {
    it("parses fenced JSON, compound objects, pure arrays, and mixed prose with cleaning/dedupe", function () {
      expect(
        parseTagsFromLlmOutput(
          '{"tags": [" NLP ", "nlp", "", "   ", "Multimodal"]}',
        ),
      ).to.deep.equal(["NLP", "Multimodal"]);

      expect(
        parseTagsFromLlmOutput(
          [
            "以下是推荐结果：",
            "```json",
            '{ "tags": ["LLM", "Reasoning", "llm"], "collections": ["AI / NLP"] }',
            "```",
            "供参考。",
          ].join("\n"),
        ),
      ).to.deep.equal(["LLM", "Reasoning"]);

      expect(parseTagsFromLlmOutput('["CV", "cv", "  "]')).to.deep.equal([
        "CV",
      ]);

      expect(
        parseTagsFromLlmOutput('说明 [注]：{"tags": ["RL", "Planning"]} 结束'),
      ).to.deep.equal(["RL", "Planning"]);

      expect(parseTagsFromLlmOutput('{"tags": []}')).to.deep.equal([]);
      expect(parseTagsFromLlmOutput("[]")).to.deep.equal([]);
    });

    it("throws TaxonomyOutputParseError on malformed or invalid payloads", function () {
      const invalidSamples = [
        "",
        "   ",
        "I recommend NLP and Multimodal tags.",
        '{ "tags": ["NLP"',
        '"just a string"',
        "123",
        '{ "collections": ["AI / NLP"] }',
        '{ "tags": "NLP" }',
        '{ "tags": [123, 456] }',
      ];

      for (const sample of invalidSamples) {
        let caught: Error | null = null;
        try {
          parseTagsFromLlmOutput(sample);
        } catch (error) {
          caught = error as Error;
        }
        expect(caught, `expected error for: ${sample}`).to.not.equal(null);
        expect(caught?.name).to.equal("TaxonomyOutputParseError");
      }
    });
  });

  describe("parseCollectionsFromLlmOutput", function () {
    it("parses objects, arrays, fenced JSON, empty arrays, and normalizes separators", function () {
      expect(
        parseCollectionsFromLlmOutput(
          JSON.stringify({
            tags: ["VLM"],
            collections: [
              "领域/多模态",
              "领域 > 多模态",
              "方法\\高效推理",
              " 方法 /  高效推理 ",
              "",
              " / ",
            ],
          }),
        ),
      ).to.deep.equal(["领域 / 多模态", "方法 / 高效推理"]);

      expect(
        parseCollectionsFromLlmOutput(
          '推荐：\n```json\n["AI > Agents", "AI/Agents"]\n```',
        ),
      ).to.deep.equal(["AI / Agents"]);

      expect(parseCollectionsFromLlmOutput("[]")).to.deep.equal([]);
      expect(
        parseCollectionsFromLlmOutput('{"collections": []}'),
      ).to.deep.equal([]);
    });

    it("throws TaxonomyOutputParseError on malformed or missing collections field", function () {
      const invalidSamples = [
        "",
        "No collection needed, just plain text.",
        '{"collections": "AI / NLP"}',
        '{"tags": ["NLP"]}',
        '{"collections": [1, 2]}',
        '{"collections": ["AI / NLP"',
      ];

      for (const sample of invalidSamples) {
        let caught: Error | null = null;
        try {
          parseCollectionsFromLlmOutput(sample);
        } catch (error) {
          caught = error as Error;
        }
        expect(caught, `expected error for: ${sample}`).to.not.equal(null);
        expect(caught?.name).to.equal("TaxonomyOutputParseError");
      }
    });
  });

  describe("taxonomy history", function () {
    const context = { templateId: "classify" } as TemplateContextSnapshot;
    const tags = {
      type: "addTags",
      sourceStepId: "step",
      writeMode: "append",
      allowCreateNew: true,
    } as const;

    beforeEach(function () {
      host = createMockHost({
        tags: [{ tag: longTag }],
        collections: [
          { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
        ],
      });
    });

    it("requires a matching successful action and all accepted tags", async function () {
      const paper = host!.createPaper({ tags: ["Manual"] });
      const item = paper as unknown as Zotero.Item;
      const output = { step: '["Manual","New","AI-Excluded"]' };
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(false);
      await executeAddTagsAction(tags, item, output, context);
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(true);
      expect(hasTaxonomyResult(item, "another", tags)).to.equal(false);
      expect(
        hasTaxonomyResult(item, context.templateId, {
          ...tags,
          writeMode: "overwrite",
        }),
      ).to.equal(false);
      paper.libraryID = 2;
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(false);
      paper.libraryID = 1;
      paper.setTags([{ tag: "New", type: 0 }]);
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(false);
    });

    it("records an existing collection only after successful assignment", async function () {
      const paper = host!.createPaper({ collections: [2] });
      const item = paper as unknown as Zotero.Item;
      const action = {
        type: "assignCollections",
        sourceStepId: "step",
        writeMode: "append",
        allowMultiple: true,
        allowCreateSubcollection: false,
      } as const;
      expect(hasTaxonomyResult(item, context.templateId, action)).to.equal(
        false,
      );
      await executeAssignCollectionsAction(
        action,
        item,
        { step: '["AI"]' },
        context,
      );
      expect(hasTaxonomyResult(item, context.templateId, action)).to.equal(
        true,
      );
      paper.removeFromCollection(2);
      expect(hasTaxonomyResult(item, context.templateId, action)).to.equal(
        false,
      );
    });

    it("ignores failed saves and tolerates unavailable history storage", async function () {
      const paper = host!.createPaper();
      const item = paper as unknown as Zotero.Item;
      paper.saveTx = async () => {
        throw new Error("save failed");
      };
      try {
        await executeAddTagsAction(tags, item, { step: '["New"]' }, context);
        expect.fail("Expected save failure");
      } catch (error) {
        expect(error).to.have.property("message", "save failed");
      }
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(false);
      failWrite = true;
      const result = await executeAddTagsAction(
        tags,
        item,
        { step: '["New"]' },
        context,
      );
      expect(result.status).to.equal("completed");
      expect(result.warning).to.include("未能保存完成记录");
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(false);
      failWrite = false;
      await executeAddTagsAction(tags, item, { step: '["New"]' }, context);
      expect(hasTaxonomyResult(item, context.templateId, tags)).to.equal(true);
    });

    it("restores both actions for the earliest 100 of 5,000 items from SQLite", async function () {
      await closeTaxonomyHistory();
      databasePath = join(
        mkdtempSync(join(tmpdir(), "aiuto-taxonomy-")),
        "history.sqlite",
      );
      await initializeTaxonomyHistory();
      const template = buildBuiltinAutoTaxonomyTemplate();
      const tagAction = template.finalActions.find(
        (a) => a.type === "addTags",
      )!;
      const collectionAction = template.finalActions.find(
        (a) => a.type === "assignCollections",
      )!;
      const tag = longTag;
      const papers = Array.from({ length: 5000 }, (_, index) => ({
        ...host!.createPaper(),
        id: index + 1,
        key: "A" + String(index + 1).padStart(7, "0"),
      }));
      const output = {
        classify_taxonomy: JSON.stringify({ tags: [tag], collections: ["AI"] }),
      };
      const context = { templateId: template.id } as TemplateContextSnapshot;
      const start = performance.now();
      for (const paper of papers) {
        const item = paper as unknown as Zotero.Item;
        await executeAddTagsAction(tagAction, item, output, context);
        await executeAssignCollectionsAction(
          collectionAction,
          item,
          output,
          context,
        );
      }
      const elapsed = performance.now() - start;
      await closeTaxonomyHistory();
      expect(statSync(databasePath).size).to.be.greaterThan(512 * 1024);
      await initializeTaxonomyHistory();
      for (const paper of papers.slice(0, 100)) {
        const decision = await inspectTemplateRun(
          template,
          paper as unknown as Zotero.Item,
        );
        expect(decision.shouldSkip).to.equal(true);
        expect(decision.outputs.map((o) => o.exists)).to.deep.equal([
          true,
          true,
        ]);
      }
      const paper = papers[0];
      const item = paper as unknown as Zotero.Item;
      paper.setTags([]);
      expect(hasTaxonomyResult(item, template.id, tagAction)).to.equal(false);
      expect(hasTaxonomyResult(item, template.id, collectionAction)).to.equal(
        true,
      );
      paper.setTags([{ tag, type: 0 }]);
      paper.removeFromCollection(2);
      expect(hasTaxonomyResult(item, template.id, tagAction)).to.equal(true);
      expect(hasTaxonomyResult(item, template.id, collectionAction)).to.equal(
        false,
      );
      console.log(`    10,000 taxonomy writes: ${elapsed.toFixed(1)} ms`);
    });
  });

  describe("default action executors", function () {
    it("executes addTags with detailed stats (reused/created/skipped) and skips cleanly on empty list", async function () {
      host = createMockHost({
        tags: [{ tag: "Multimodal" }, { tag: "AI-Summary" }],
      });
      const paper = host.createPaper({ tags: ["ToRead"] });

      const result = await executeAddTagsAction(
        {
          type: "addTags",
          sourceStepId: "classify",
          allowCreateNew: true,
          writeMode: "append",
          excludeTagPrefixes: ["AI-"],
        },
        paper as unknown as Zotero.Item,
        {
          classify: JSON.stringify({
            tags: ["multimodal", "FastInference", "AI-Summary"],
          }),
        },
      );

      expect(result.status).to.equal("completed");
      expect(result.valueChanged).to.equal(true);
      const data = result.data as AddTagsActionData;
      expect(data.reused).to.deep.equal(["Multimodal"]);
      expect(data.created).to.deep.equal(["FastInference"]);
      expect(data.skipped).to.deep.equal(["AI-Summary"]);
      expect(data.finalTags).to.deep.equal([
        "ToRead",
        "Multimodal",
        "FastInference",
      ]);

      const emptyRes = await executeAddTagsAction(
        {
          type: "addTags",
          sourceStepId: "classify",
          allowCreateNew: false,
          writeMode: "append",
        },
        paper as unknown as Zotero.Item,
        { classify: '{"tags": []}' },
      );
      expect(emptyRes.status).to.equal("skipped");
      expect(emptyRes.valueChanged).to.equal(false);
    });

    it("reports actual removals and skips rejected overwrite results", async function () {
      host = createMockHost({
        tags: [{ tag: "Topic" }],
        collections: [
          { id: 1, key: "C1", name: "Old", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "New", parentID: null, libraryID: 1 },
        ],
      });
      const item = host.createPaper({
        tags: ["Old", "AI-Status"],
        collections: [1],
      }) as unknown as Zotero.Item;
      const write = (tags: string[]) =>
        executeAddTagsAction(
          {
            type: "addTags",
            sourceStepId: "s",
            writeMode: "overwrite",
            allowCreateNew: false,
          },
          item,
          { s: JSON.stringify({ tags }) },
        );
      expect((await write(["Unknown"])).status).to.equal("skipped");
      const tags = (await write(["Topic"])).data as AddTagsActionData;
      expect(tags.removed).to.deep.equal(["Old"]);
      expect(tags.finalTags).to.deep.equal(["AI-Status", "Topic"]);
      const result = await executeAssignCollectionsAction(
        {
          type: "assignCollections",
          sourceStepId: "s",
          writeMode: "overwrite",
          allowMultiple: true,
          allowCreateSubcollection: false,
        },
        item,
        { s: '{"collections":["New"]}' },
      );
      expect(
        (result.data as AssignCollectionsActionData).removedIds,
      ).to.deep.equal([1]);
      expect(item.getCollections()).to.deep.equal([2]);
    });

    it("executes assignCollections without removing source inbox on empty or all-rejected outputs", async function () {
      host = createMockHost({
        collections: [
          { id: 1, key: "C1", name: "Inbox", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "AI", parentID: null, libraryID: 1 },
        ],
      });
      const paper = host.createPaper({ collections: [1] });

      const emptyRes = await executeAssignCollectionsAction(
        {
          type: "assignCollections",
          writeMode: "append",
          sourceStepId: "classify",
          allowMultiple: true,
          allowCreateSubcollection: false,
          removeFromSourceCollectionIds: [1],
        },
        paper as unknown as Zotero.Item,
        { classify: '{"collections": []}' },
      );
      expect(emptyRes.status).to.equal("skipped");
      expect(paper.getCollections()).to.deep.equal([1]);

      const rejectedRes = await executeAssignCollectionsAction(
        {
          type: "assignCollections",
          writeMode: "append",
          sourceStepId: "classify",
          allowMultiple: true,
          allowCreateSubcollection: true,
          createUnderParentIds: [2],
          maxNewDepth: 1,
          removeFromSourceCollectionIds: [1],
        },
        paper as unknown as Zotero.Item,
        { classify: '{"collections": ["AI / Too / Deep"]}' },
      );
      expect(rejectedRes.status).to.equal("skipped");
      const rejectedData = rejectedRes.data as AssignCollectionsActionData;
      expect(rejectedData.removedIds).to.deep.equal([]);
      expect(rejectedData.skippedTargets).to.have.lengthOf(1);
      expect(paper.getCollections()).to.deep.equal([1]);
    });
  });

  describe("end-to-end builtin-auto-taxonomy", function () {
    it("runs metadata-only item through builtin-auto-taxonomy, injects filtered taxonomy, tags, creates subcollection, and removes inbox", async function () {
      host = createMockHost({
        tags: [
          { tag: "AI-Summary" },
          { tag: "Multimodal" },
          { tag: "Efficient Inference" },
        ],
        collections: [
          { id: 1, key: "C1", name: "00-Inbox", parentID: null, libraryID: 1 },
          { id: 2, key: "C2", name: "领域", parentID: null, libraryID: 1 },
          { id: 3, key: "C3", name: "多模态", parentID: 2, libraryID: 1 },
          { id: 4, key: "C4", name: "归档", parentID: null, libraryID: 1 },
        ],
      });

      let extractCalled = false;
      ContentExtractor.extractAnalyzableContentFromItem = async () => {
        extractCalled = true;
        throw new Error("Should not extract attachment for auto-taxonomy!");
      };

      let capturedPrompt = "";
      let capturedStaticBlocks: string[] = [];
      LLMService.generate = async (req) => {
        capturedPrompt = req.prompt || "";
        capturedStaticBlocks = req.generation?.staticPrefixBlocks || [];
        return {
          text: [
            "分析完成：",
            "```json",
            JSON.stringify({
              tags: ["multimodal", "AI-Template:hack", "UnlistedTag"],
              collections: ["领域 > 多模态", "领域 / 高效推理"],
            }),
            "```",
          ].join("\n"),
          providerId: "openai",
          providerName: "Mock",
          model: "mock-model",
          generatedAt: "2026-12-19T00:00:00.000Z",
          warnings: [],
        };
      };

      const template = buildBuiltinAutoTaxonomyTemplate();
      // 开启指定父合集下建 1 级子合集并移出收件箱，同时排除“归档”合集
      const assignAction = template.finalActions.find(
        (action) => action.type === "assignCollections",
      );
      if (assignAction && assignAction.type === "assignCollections") {
        assignAction.excludedCollectionIds = [4];
        assignAction.allowCreateSubcollection = true;
        assignAction.createUnderParentIds = [2];
        assignAction.maxNewDepth = 1;
        assignAction.removeFromSourceCollectionIds = [1];
      }

      const paper = host.createPaper({
        tags: ["ToRead"],
        collections: [1],
      });

      const result = await executeTemplate(
        template,
        paper as unknown as Zotero.Item,
      );

      expect(extractCalled).to.equal(false);
      expect(result.status).to.equal("completed");

      // 上下文注入校验：过滤 AI- 系统标签与黑名单合集，结构化注入到 staticPrefixBlocks
      const prefixText = capturedStaticBlocks.join("\n\n");
      expect(prefixText).to.include("<LibraryContext>");
      expect(prefixText).to.include("Multimodal");
      expect(prefixText).to.include("Efficient Inference");
      expect(prefixText).to.not.include("AI-Summary");
      expect(prefixText).to.include("领域 / 多模态");
      expect(prefixText).to.not.include("归档");
      expect(capturedPrompt).to.include("<LibraryContext>");

      // 标签落盘校验：默认 allowCreateNew=false，归一复用 + 拦截系统/未收录标签 + 保留原标签
      const addTagsRes = result.actionResults.find((r) => r.type === "addTags");
      expect(addTagsRes?.status).to.equal("completed");
      const tagData = addTagsRes?.data as AddTagsActionData;
      expect(tagData.reused).to.deep.equal(["Multimodal"]);
      expect(tagData.skipped).to.deep.equal([
        "AI-Template:hack",
        "UnlistedTag",
      ]);
      expect(paper.getTags().map((t) => t.tag)).to.deep.equal([
        "ToRead",
        "Multimodal",
      ]);

      // 合集落盘校验：归入已有“领域 / 多模态”，在父合集“领域”下新建“高效推理”，移出“00-Inbox”
      const assignRes = result.actionResults.find(
        (r) => r.type === "assignCollections",
      );
      expect(assignRes?.status).to.equal("completed");
      const colData = assignRes?.data as AssignCollectionsActionData;
      expect(colData.createdCollections.map((c) => c.path)).to.deep.equal([
        "领域 / 高效推理",
      ]);
      expect(colData.removedIds).to.deep.equal([1]);
      expect(paper.getCollections()).to.not.include(1);
      expect(paper.getCollections()).to.include(3);
      expect(paper.getCollections()).to.include(
        colData.createdCollections[0].id,
      );
    });
  });
});
