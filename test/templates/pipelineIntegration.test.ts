import { expect } from "chai";
import { config } from "../../package.json";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import LLMService, {
  type LLMGenerateRequest,
} from "../../src/modules/llmService";
import {
  TaskQueueManager,
  TaskStatus,
  type TaskItem,
} from "../../src/modules/taskQueue";
import { TemplateStore } from "../../src/modules/templates/templateStore";
import {
  getTemplateNoteTag,
  type ProcessingTemplate,
} from "../../src/modules/templates/types";
import { setPref } from "../../src/utils/prefs";

interface FakeNote {
  id: number;
  libraryID: number;
  parentID: number;
  itemType: string;
  deleted: boolean;
  html: string;
  tags: Array<{ tag: string; type?: number }>;
  isNote: () => boolean;
  isRegularItem: () => boolean;
  getNote: () => string;
  setNote: (html: string) => void;
  getTags: () => Array<{ tag: string; type?: number }>;
  setTags: (tags: Array<{ tag: string; type?: number }>) => void;
  addTag: (tag: string, type?: number) => void;
  saveTx: () => Promise<void>;
}

describe("end-to-end cross-template pipeline integration", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevAddon: unknown;
  let originalGenerate: typeof LLMService.generate;
  let prefs: Map<string, unknown>;

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevAddon = globals.addon;
    originalGenerate = LLMService.generate;
    prefs = new Map([
      [`${config.prefsPrefix}.maxRetries`, "1"],
      [`${config.prefsPrefix}.batchSize`, "1"],
      [`${config.prefsPrefix}.batchInterval`, "60"],
      [`${config.prefsPrefix}.processingTemplates`, "[]"],
      [`${config.prefsPrefix}.autoRunTemplateOrder`, "[]"],
    ]);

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
  });

  afterEach(function () {
    LLMService.generate = originalGenerate;
    globals.Zotero = prevZotero;
    globals.addon = prevAddon;
  });

  it("passes Extra custom key and note written by Template A into Template B for tagging and collection assignment", async function () {
    const libraryID = 1;
    let nextNoteId = 500;
    const notesById = new Map<number, FakeNote>();
    const fields = new Map<string, string>([
      ["title", "Attention Is All You Need"],
      ["abstractNote", "We propose the Transformer architecture."],
      ["date", "2017"],
      ["extra", "Citation Key: vaswani2017"],
    ]);
    let itemTags: Array<{ tag: string; type?: number }> = [
      { tag: "Classic", type: 0 },
    ];
    let itemCollectionIds: number[] = [];

    const collections = [
      {
        id: 11,
        key: "COL11",
        name: "NLP",
        parentID: null,
        libraryID,
        deleted: false,
      },
      {
        id: 12,
        key: "COL12",
        name: "Transformers",
        parentID: 11,
        libraryID,
        deleted: false,
      },
    ];

    const item = {
      id: 42,
      key: "ITEM42",
      libraryID,
      library: { editable: true },
      itemType: "journalArticle",
      deleted: false,
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      getField: (name: string) => fields.get(name) || "",
      setField: (name: string, val: string) => {
        fields.set(name, val);
      },
      getCreators: () => [
        { creatorType: "author", firstName: "Ashish", lastName: "Vaswani" },
      ],
      getNotes: () =>
        Array.from(notesById.values())
          .filter((n) => n.parentID === 42 && !n.deleted)
          .map((n) => n.id),
      getTags: () => [...itemTags],
      setTags: (next: Array<{ tag: string; type?: number }>) => {
        itemTags = next.map((t) => ({ ...t }));
      },
      addTag: (tag: string, type = 0) => {
        if (!itemTags.some((t) => t.tag === tag)) {
          itemTags.push({ tag, type });
        }
      },
      getCollections: () => [...itemCollectionIds],
      addToCollection: (colId: number) => {
        if (!itemCollectionIds.includes(colId)) {
          itemCollectionIds.push(colId);
        }
      },
      removeFromCollection: (colId: number) => {
        itemCollectionIds = itemCollectionIds.filter((id) => id !== colId);
      },
      save: async () => undefined,
      saveTx: async () => undefined,
    } as unknown as Zotero.Item;

    const itemsById = new Map<number, unknown>([[42, item]]);

    class FakeItemCtor {
      public libraryID = 1;
      public parentID = 0;
      public itemType = "note";
      public id = 0;
      public deleted = false;
      public html = "";
      public tags: Array<{ tag: string; type?: number }> = [];

      constructor(type: string) {
        this.itemType = type;
        this.id = nextNoteId++;
      }

      isNote() {
        return this.itemType === "note";
      }
      isRegularItem() {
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
      setTags(tags: Array<{ tag: string; type?: number }>) {
        this.tags = tags.map((t) => ({ ...t }));
      }
      addTag(tag: string, type = 0) {
        if (!this.tags.some((t) => t.tag === tag)) {
          this.tags.push({ tag, type });
        }
      }
      async save() {
        await this.saveTx();
      }
      async saveTx() {
        notesById.set(this.id, this as unknown as FakeNote);
        itemsById.set(this.id, this);
      }
    }

    globals.Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      Item: FakeItemCtor,
      Items: {
        get: (id: number) => itemsById.get(id),
        getAsync: async (id: number) => itemsById.get(id) || null,
      },
      Libraries: {
        userLibraryID: libraryID,
        get: (id: number) => ({ libraryID: id, editable: true }),
        isEditable: () => true,
      },
      Tags: {
        getAll: () => [
          { tag: "Transformer" },
          { tag: "Sequence Modeling" },
          { tag: "AI-Summary" },
        ],
      },
      Collections: {
        getByLibrary: () => collections,
        get: (id: number) => collections.find((c) => c.id === id) || null,
        getAsync: async (id: number) =>
          collections.find((c) => c.id === id) || null,
      },
      DB: {
        executeTransaction: async (fn: () => Promise<void>) => fn(),
      },
      ItemTypes: {
        isValidForType: () => true,
      },
      ItemFields: {
        getID: () => 1,
        isValidForType: () => true,
      },
    };

    setPref("processingTemplates", "[]");
    setPref("enablePromptCacheOptimization", true);

    const templateA: ProcessingTemplate = {
      id: "tpl-a-extract",
      name: "Extract Topic",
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
          id: "extract_topic",
          name: "Extract Topic",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Extract core topic for {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          targetType: "extraKey",
          fieldName: "AI-Topic",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "extract_topic",
        },
        {
          type: "writeNote",
          titleTemplate: "[Topic] {{title}}",
          noteTags: [getTemplateNoteTag("tpl-a-extract")],
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
    };

    const templateB: ProcessingTemplate = {
      id: "tpl-b-classify",
      name: "Classify from Extra",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: ["AI-Topic"],
        itemTags: true,
        libraryAllTags: true,
        libraryAllCollections: true,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "classify",
          name: "Classify",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate:
            "TopicFromA={{extra.AI-Topic}}\nTags={{allTags}}\nCols={{allCollections}}",
        },
      ],
      finalActions: [
        {
          type: "addTags",
          sourceStepId: "classify",
          allowCreateNew: false,
          preserveExisting: true,
          excludeTagPrefixes: ["AI-"],
        },
        {
          type: "assignCollections",
          sourceStepId: "classify",
          allowMultiple: true,
          allowCreateSubcollection: false,
          maxNewDepth: 1,
        },
      ],
    };

    TemplateStore.saveTemplate(templateA);
    TemplateStore.saveTemplate(templateB);

    const seenRequests: Array<{
      prompt: string;
      staticPrefixBlocks?: string[];
      outputLanguagePlacement?: string;
    }> = [];
    LLMService.generate = async (request: LLMGenerateRequest) => {
      const prompt = String(
        request.contents?.[0] &&
          typeof request.contents[0] === "object" &&
          "text" in request.contents[0]
          ? request.contents[0].text
          : request.prompt || "",
      );
      seenRequests.push({
        prompt,
        staticPrefixBlocks: request.generation?.staticPrefixBlocks,
        outputLanguagePlacement: request.generation?.outputLanguagePlacement,
      });
      if (seenRequests.length === 1) {
        return {
          text: "Neural Attention & Transformers",
          provider: "openai-compat",
          model: "mock-model",
        };
      }
      return {
        text: JSON.stringify({
          tags: ["Transformer", "HallucinatedTag"],
          collections: ["NLP / Transformers"],
        }),
        provider: "openai-compat",
        model: "mock-model",
      };
    };

    type PipelineQueue = TaskQueueManager & {
      isRunning: boolean;
      executeNextBatch(): Promise<void>;
      tasks: Map<string, TaskItem>;
    };
    const QueueCtor = TaskQueueManager as unknown as new () => PipelineQueue;
    const manager = new QueueCtor();
    manager.start = () => {
      manager.isRunning = true;
    };

    const [taskIdA, taskIdB] = await manager.addTemplatePipeline(
      item,
      [
        { templateId: templateA.id },
        { templateId: templateB.id, dependsOnTemplateIds: [templateA.id] },
      ],
      { pipelineRunId: "e2e-run-1" },
    );

    manager.stop();
    await manager.executeNextBatch();
    await manager.executeNextBatch();

    expect(
      manager.getTask(taskIdA)?.status,
      manager.getTask(taskIdA)?.error,
    ).to.equal(TaskStatus.COMPLETED);
    expect(
      manager.getTask(taskIdB)?.status,
      manager.getTask(taskIdB)?.error,
    ).to.equal(TaskStatus.COMPLETED);

    // 验证模板 A 写入了 Extra 自定义键（保留原有 Citation Key 行）与子笔记
    const extraAfter = fields.get("extra") || "";
    expect(extraAfter).to.include("Citation Key: vaswani2017");
    expect(extraAfter).to.include("AI-Topic: Neural Attention & Transformers");
    expect(notesById.size).to.equal(1);
    const createdNote = Array.from(notesById.values())[0];
    expect(createdNote.tags.map((t) => t.tag)).to.include(
      getTemplateNoteTag(templateA.id),
    );
    expect(createdNote.html).to.include("Neural Attention &amp; Transformers");

    // 验证模板 B 实时读到了模板 A 写入的 Extra 自定义键，且第 1/2 层共享前缀字节一致
    expect(seenRequests).to.have.lengthOf(2);
    expect(seenRequests[0].staticPrefixBlocks).to.deep.equal(
      seenRequests[1].staticPrefixBlocks,
    );
    expect(seenRequests[1].prompt).to.include("<ItemUpdates>");
    expect(seenRequests[1].prompt).to.include(
      "TopicFromA=Neural Attention & Transformers",
    );

    // 验证模板 B 完成打标签（复用库内标签、过滤臆造标签、保留原标签）并归入合集
    expect(itemTags.map((t) => t.tag)).to.have.members([
      "Classic",
      "Transformer",
    ]);
    expect(itemCollectionIds).to.deep.equal([12]);
  });

  it("excludes diverged collection/tag filters from shared LibraryContext so Template B never sees excluded collections (P1-5)", async function () {
    const libraryID = 1;
    const collections = [
      {
        id: 1,
        key: "C1",
        name: "AI",
        parentID: null,
        libraryID,
        deleted: false,
      },
      { id: 2, key: "C2", name: "NLP", parentID: 1, libraryID, deleted: false },
      { id: 3, key: "C3", name: "CV", parentID: 1, libraryID, deleted: false },
    ];
    const item = {
      id: 99,
      key: "ITEM99",
      libraryID,
      library: { editable: true },
      itemType: "journalArticle",
      deleted: false,
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      getField: (name: string) => (name === "title" ? "Paper 99" : ""),
      getCreators: () => [],
      getNotes: () => [],
      getTags: () => [],
      getCollections: () => [],
      saveTx: async () => undefined,
    } as unknown as Zotero.Item;

    globals.Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      Items: {
        get: (id: number) => (id === 99 ? item : undefined),
        getAsync: async (id: number) => (id === 99 ? item : null),
      },
      Libraries: {
        userLibraryID: libraryID,
        get: (id: number) => ({ libraryID: id, editable: true }),
        isEditable: () => true,
      },
      Tags: {
        getAll: () => [{ tag: "DeepLearning" }, { tag: "Internal-Draft" }],
      },
      Collections: {
        getByLibrary: () => collections,
        get: (id: number) => collections.find((c) => c.id === id) || null,
        getAsync: async (id: number) =>
          collections.find((c) => c.id === id) || null,
      },
    };

    setPref("processingTemplates", "[]");
    setPref("enablePromptCacheOptimization", true);

    const tplA: ProcessingTemplate = {
      id: "tpl-p15-a",
      name: "No Exclusion",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: true,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "ColsA={{allCollections}} TagsA={{allTags}}",
        },
      ],
      finalActions: [
        {
          type: "addTags",
          sourceStepId: "s1",
          allowCreateNew: false,
          preserveExisting: true,
          excludeTagPrefixes: [],
        },
      ],
    };

    const tplB: ProcessingTemplate = {
      id: "tpl-p15-b",
      name: "Exclude AI / NLP",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: true,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "S1",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "ColsB={{allCollections}} TagsB={{allTags}}",
        },
      ],
      finalActions: [
        {
          type: "addTags",
          sourceStepId: "s1",
          allowCreateNew: false,
          preserveExisting: true,
          excludeTagPrefixes: ["Internal-"],
        },
        {
          type: "assignCollections",
          sourceStepId: "s1",
          allowMultiple: true,
          excludedCollectionIds: [2],
          allowCreateSubcollection: false,
        },
      ],
    };

    TemplateStore.saveTemplate(tplA);
    TemplateStore.saveTemplate(tplB);

    const captured: Array<{ allText: string; staticBlocks: string[] }> = [];
    LLMService.generate = async (req) => {
      const staticBlocks = req.generation?.staticPrefixBlocks || [];
      const allText = [
        req.generation?.systemPrompt || "",
        ...staticBlocks,
        req.generation?.postDocumentPrefix || "",
        req.prompt || "",
      ].join("\n");
      captured.push({ allText, staticBlocks });
      return {
        text: JSON.stringify({ tags: [], collections: [] }),
        providerId: "openai",
        providerName: "Mock",
        model: "m",
        generatedAt: "2026-12-26T00:00:00.000Z",
      };
    };

    type PipelineQueue = TaskQueueManager & {
      isRunning: boolean;
      executeNextBatch(): Promise<void>;
    };
    const QueueCtor = TaskQueueManager as unknown as new () => PipelineQueue;
    const manager = new QueueCtor();
    manager.start = () => {
      manager.isRunning = true;
    };

    await manager.addTemplatePipeline(
      item,
      [{ templateId: tplA.id }, { templateId: tplB.id }],
      { pipelineRunId: "p15-run" },
    );
    manager.stop();
    await manager.executeNextBatch();
    await manager.executeNextBatch();

    expect(captured).to.have.lengthOf(2);
    expect(captured[0].allText).to.include("AI / NLP");
    expect(captured[0].allText).to.include("Internal-Draft");
    expect(captured[1].staticBlocks.join("\n")).to.not.include("AI / NLP");
    expect(captured[1].allText).to.not.include("AI / NLP");
    expect(captured[1].allText).to.include("AI / CV");
    expect(captured[1].allText).to.not.include("Internal-Draft");
  });

  it("detaches global template from explicit-bound peer on A(401) -> B(200) so PRIVATE notes and fulltext never reach B (P0-B)", async function () {
    const libraryID = 1;
    const privateNote = {
      id: 700,
      key: "NOTE700",
      parentID: 120,
      deleted: false,
      isNote: () => true,
      isAttachment: () => false,
      getNote: () => "<h1>PRIVATE</h1><p>ULTRA_PRIVATE_NOTE_TEXT</p>",
      getTags: () => [],
    };
    const item = {
      id: 120,
      key: "ITEM120",
      libraryID,
      library: { editable: true },
      itemType: "journalArticle",
      deleted: false,
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      getField: (name: string) => (name === "title" ? "Paper 120" : ""),
      getCreators: () => [],
      getNotes: () => [700],
      getTags: () => [],
      getCollections: () => [],
      saveTx: async () => undefined,
    } as unknown as Zotero.Item;

    const origHttp = (globals.Zotero as Record<string, unknown>)?.HTTP;
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origExtract = ContentExtractor.extractAnalyzableContentFromItem;

    globals.Zotero = {
      Prefs: {
        get: (key: string) => prefs.get(key),
        set: (key: string, value: unknown) => prefs.set(key, value),
        clear: (key: string) => prefs.delete(key),
      },
      Items: {
        get: (id: number) =>
          id === 120 ? item : id === 700 ? privateNote : undefined,
        getAsync: async (id: number) =>
          id === 120 ? item : id === 700 ? privateNote : null,
      },
      Libraries: {
        userLibraryID: libraryID,
        get: (id: number) => ({ libraryID: id, editable: true }),
        isEditable: () => true,
      },
      Tags: { getAll: () => [] },
      Collections: {
        getByLibrary: () => [],
        get: () => null,
        getAsync: async () => null,
      },
      HTTP: {
        request: async (_method: string, url: string, reqOpts?: unknown) => {
          const bodyText =
            typeof (reqOpts as { body?: unknown })?.body === "string"
              ? ((reqOpts as { body: string }).body ?? "")
              : "";
          recordedHttp.push({ url, body: bodyText });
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
                { delta: { content: "from-b-safe" }, finish_reason: "stop" },
              ],
            })}\n\ndata: [DONE]\n\n`,
          };
        },
      },
    };

    const recordedHttp: Array<{ url: string; body: string }> = [];
    const origGen = LLMService.generate;
    const origGenEndpoint = LLMService.generateWithEndpoint;
    const origGenPref = LLMService.generateWithPreferredEndpoint;

    try {
      setPref("processingTemplates", "[]");
      setPref("enablePromptCacheOptimization", true);
      setPref("llmRoutingStrategy", "priority");
      setPref("maxApiSwitchCount", "2");
      setPref(
        "llmEndpoints",
        JSON.stringify([
          {
            id: "ep-a",
            name: "EP A",
            providerType: "openai-compat",
            apiUrl: "https://ep-a.example/v1/chat/completions",
            apiKey: "ka",
            model: "ma",
            enabled: true,
          },
          {
            id: "ep-b",
            name: "EP B",
            providerType: "openai-compat",
            apiUrl: "https://ep-b.example/v1/chat/completions",
            apiKey: "kb",
            model: "mb",
            enabled: true,
          },
        ]),
      );

      ContentExtractor.hasUsableAnalyzableAttachment = async () => true;
      ContentExtractor.hasAnalyzableAttachment = async () => true;
      ContentExtractor.extractAnalyzableContentFromItem = async () => ({
        content: "SECRET_FULLTEXT_BODY_FOR_EP_A",
        isBase64: false,
        kind: "pdf",
        textSource: "zotero-pdf-text",
      });

      const tplGlobal: ProcessingTemplate = {
        id: "tpl-p0b-global",
        name: "GlobalNoNotesNoFulltext",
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
            promptTemplate: "Summarize title: {{title}}",
          },
        ],
        finalActions: [],
      };
      const tplExplicitA: ProcessingTemplate = {
        id: "tpl-p0b-explicit-a",
        name: "ExplicitA",
        enabled: true,
        endpointId: "ep-a",
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          existingNotes: {
            enabled: true,
            titlePattern: "^PRIVATE$",
            matchMode: "regex",
          },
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
            promptTemplate: "Analyze private note and fulltext",
          },
        ],
        finalActions: [],
      };

      TemplateStore.saveTemplate(tplGlobal);
      TemplateStore.saveTemplate(tplExplicitA);

      type PipelineQueue = TaskQueueManager & {
        isRunning: boolean;
        executeNextBatch(): Promise<void>;
      };
      const QueueCtor = TaskQueueManager as unknown as new () => PipelineQueue;
      const manager = new QueueCtor();
      manager.start = () => {
        manager.isRunning = true;
      };

      const [taskGlobalId] = await manager.addTemplatePipeline(
        item,
        [{ templateId: tplGlobal.id }, { templateId: tplExplicitA.id }],
        { pipelineRunId: "p0b-e2e-run" },
      );
      manager.stop();
      await manager.executeNextBatch();

      expect(manager.getTask(taskGlobalId)?.status).to.equal(
        TaskStatus.COMPLETED,
      );
      const sentToA = recordedHttp.filter((r) =>
        r.url.includes("ep-a.example"),
      );
      const sentToB = recordedHttp.filter((r) =>
        r.url.includes("ep-b.example"),
      );
      expect(sentToA).to.have.lengthOf(1);
      expect(sentToB).to.have.lengthOf(1);
      // Request to A is allowed to carry shared prefix/fulltext
      expect(sentToA[0].body).to.include("ULTRA_PRIVATE_NOTE_TEXT");
      expect(sentToA[0].body).to.include("SECRET_FULLTEXT_BODY_FOR_EP_A");
      // Failover request to B must NEVER carry E's private notes or fulltext
      expect(sentToB[0].body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
      expect(sentToB[0].body).to.not.include("SECRET_FULLTEXT_BODY_FOR_EP_A");
    } finally {
      LLMService.generate = origGen;
      LLMService.generateWithEndpoint = origGenEndpoint;
      LLMService.generateWithPreferredEndpoint = origGenPref;
      ContentExtractor.hasUsableAnalyzableAttachment = origHasUsable;
      ContentExtractor.hasAnalyzableAttachment = origHasAnalyzable;
      ContentExtractor.extractAnalyzableContentFromItem = origExtract;
      if (origHttp === undefined) {
        delete (globals.Zotero as Record<string, unknown>).HTTP;
      } else {
        (globals.Zotero as Record<string, unknown>).HTTP = origHttp;
      }
    }
  });

  it("strips explicit-bound peer data when Step 1 succeeds on A, Step 2 fails over to B, and subsequent global template runs on B (P0-B multi-step)", async function () {
    const origGen = LLMService.generate;
    const origGenEndpoint = LLMService.generateWithEndpoint;
    const origGenPref = LLMService.generateWithPreferredEndpoint;
    const origHttp = (globals.Zotero as Record<string, unknown>).HTTP;
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origExtract = ContentExtractor.extractAnalyzableContentFromItem;

    try {
      const recordedHttp: Array<{ url: string; body: string }> = [];
      let epACalls = 0;

      setPref("enablePromptCacheOptimization", true);
      setPref("llmRoutingStrategy", "priority");
      setPref("maxApiSwitchCount", "2");
      setPref("stream", false);
      setPref(
        "llmEndpoints",
        JSON.stringify([
          {
            id: "ep-a",
            name: "Endpoint A",
            providerType: "openai-compat",
            apiUrl: "https://ep-a.example/v1/chat/completions",
            apiKey: "key-a",
            model: "model-a",
            enabled: true,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
          {
            id: "ep-b",
            name: "Endpoint B",
            providerType: "openai-compat",
            apiUrl: "https://ep-b.example/v1/chat/completions",
            apiKey: "key-b",
            model: "model-b",
            enabled: true,
            createdAt: "2026-01-01T00:00:00Z",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ]),
      );

      (globals.Zotero as Record<string, unknown>).HTTP = {
        request: async (
          _method: string,
          url: string,
          opts: { body?: string },
        ) => {
          recordedHttp.push({ url, body: String(opts?.body || "") });
          if (url.includes("ep-a.example")) {
            epACalls += 1;
            if (epACalls === 1) {
              return {
                status: 200,
                response: JSON.stringify({
                  id: "resp-a-1",
                  choices: [
                    {
                      message: { content: "step1-ok-from-a" },
                      finish_reason: "stop",
                    },
                  ],
                  usage: { prompt_tokens: 100, completion_tokens: 10 },
                }),
              };
            }
            const err = Object.assign(new Error("HTTP 401: unauthorized"), {
              status: 401,
              xmlhttp: { status: 401, responseText: "unauthorized" },
            });
            throw err;
          }
          return {
            status: 200,
            response: JSON.stringify({
              id: "resp-b",
              choices: [
                { message: { content: "ok-from-b" }, finish_reason: "stop" },
              ],
              usage: { prompt_tokens: 50, completion_tokens: 10 },
            }),
          };
        },
      };

      const privateNote = {
        id: 801,
        deleted: false,
        getNote: () => "<h1>PRIVATE</h1><p>ULTRA_PRIVATE_NOTE_TEXT</p>",
        getTags: () => [],
      };
      const item = {
        id: 210,
        key: "ITEM210",
        libraryID: 1,
        library: { editable: true },
        itemType: "journalArticle",
        deleted: false,
        isRegularItem: () => true,
        isNote: () => false,
        isAttachment: () => false,
        getField: (f: string) => (f === "title" ? "Multi-Step Paper" : ""),
        getCreators: () => [],
        getTags: () => [],
        getCollections: () => [],
        getNotes: () => [801],
        getAttachments: () => [910],
        saveTx: async () => {},
      } as unknown as Zotero.Item;

      (globals.Zotero as Record<string, unknown>).Items = {
        getAsync: async (id: number) =>
          id === 210 ? item : id === 801 ? privateNote : null,
      };
      ContentExtractor.hasUsableAnalyzableAttachment = async () => true;
      ContentExtractor.hasAnalyzableAttachment = async () => true;
      ContentExtractor.extractAnalyzableContentFromItem = async () => ({
        content: "SECRET_FULLTEXT_BODY_FOR_EP_A",
        isBase64: false,
        kind: "pdf",
        textSource: "zotero-pdf-text",
      });

      const tplGlobal1: ProcessingTemplate = {
        id: "tpl-p0b-ms-g1",
        name: "Global Multi-Step",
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
            promptTemplate: "First step on title {{title}}",
          },
          {
            id: "s2",
            name: "S2",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Second step on title {{title}}",
          },
        ],
        finalActions: [],
      };
      const tplGlobal2: ProcessingTemplate = {
        id: "tpl-p0b-ms-g2",
        name: "Global Followup",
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
            promptTemplate: "Followup step on title {{title}}",
          },
        ],
        finalActions: [],
      };
      const tplExplicitA: ProcessingTemplate = {
        id: "tpl-p0b-ms-explicit-a",
        name: "Explicit A Peer",
        enabled: true,
        endpointId: "ep-a",
        pdfModeOverride: "text",
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          existingNotes: {
            enabled: true,
            titlePattern: "^PRIVATE$",
            matchMode: "regex",
          },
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
            promptTemplate: "Analyze private note and fulltext",
          },
        ],
        finalActions: [],
      };

      TemplateStore.saveTemplate(tplGlobal1);
      TemplateStore.saveTemplate(tplGlobal2);
      TemplateStore.saveTemplate(tplExplicitA);

      type PipelineQueue = TaskQueueManager & {
        isRunning: boolean;
        executeNextBatch(): Promise<void>;
      };
      const QueueCtor = TaskQueueManager as unknown as new () => PipelineQueue;
      const manager = new QueueCtor();
      manager.start = () => {
        manager.isRunning = true;
      };

      const [taskG1Id, taskG2Id] = await manager.addTemplatePipeline(
        item,
        [
          { templateId: tplGlobal1.id },
          { templateId: tplGlobal2.id },
          { templateId: tplExplicitA.id },
        ],
        { pipelineRunId: "p0b-ms-e2e-run" },
      );
      manager.stop();
      await manager.executeNextBatch();
      await manager.executeNextBatch();

      expect(manager.getTask(taskG1Id)?.status).to.equal(TaskStatus.COMPLETED);
      expect(manager.getTask(taskG2Id)?.status).to.equal(TaskStatus.COMPLETED);

      const sentToA = recordedHttp.filter((r) =>
        r.url.includes("ep-a.example"),
      );
      const sentToB = recordedHttp.filter((r) =>
        r.url.includes("ep-b.example"),
      );
      // A saw G1 step 1 (200) and G1 step 2 (401); G2 skipped dead A and went straight to B
      expect(sentToA).to.have.lengthOf(2);
      expect(sentToB).to.have.lengthOf(2);
      for (const reqToB of sentToB) {
        expect(reqToB.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
        expect(reqToB.body).to.not.include("SECRET_FULLTEXT_BODY_FOR_EP_A");
      }
    } finally {
      LLMService.generate = origGen;
      LLMService.generateWithEndpoint = origGenEndpoint;
      LLMService.generateWithPreferredEndpoint = origGenPref;
      ContentExtractor.hasUsableAnalyzableAttachment = origHasUsable;
      ContentExtractor.hasAnalyzableAttachment = origHasAnalyzable;
      ContentExtractor.extractAnalyzableContentFromItem = origExtract;
      if (origHttp === undefined) {
        delete (globals.Zotero as Record<string, unknown>).HTTP;
      } else {
        (globals.Zotero as Record<string, unknown>).HTTP = origHttp;
      }
    }
  });
});
