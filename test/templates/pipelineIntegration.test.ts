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
import {
  executeTemplate,
  isTemplateCompatibleWithExistingGroup,
} from "../../src/modules/templates/templateEngine";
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
  let prevZtoolkit: unknown;
  let originalGenerate: typeof LLMService.generate;
  let prefs: Map<string, unknown>;

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevAddon = globals.addon;
    prevZtoolkit = globals.ztoolkit;
    globals.ztoolkit = prevZtoolkit ?? { log() {} };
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
    if (prevZtoolkit === undefined) {
      delete globals.ztoolkit;
    } else {
      globals.ztoolkit = prevZtoolkit;
    }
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

      const taskGlobal = manager.getTask(taskGlobalId);
      expect(taskGlobal?.status, taskGlobal?.error || "").to.equal(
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

  it("keeps detached fallback endpoint sticky across Step 2 and subsequent global template under 3-endpoint roundRobin (P0-B, P2)", async function () {
    const origGen = LLMService.generate;
    const origGenEndpoint = LLMService.generateWithEndpoint;
    const origGenPref = LLMService.generateWithPreferredEndpoint;
    const origHttp = (globals.Zotero as Record<string, unknown>).HTTP;
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origExtract = ContentExtractor.extractAnalyzableContentFromItem;

    try {
      const recordedHttp: Array<{ url: string; body: string }> = [];
      const zotInit: Record<string, unknown> = {
        Prefs: {
          get: (key: string) => prefs.get(key),
          set: (key: string, value: unknown) => prefs.set(key, value),
          clear: (key: string) => prefs.delete(key),
        },
        Libraries: {
          userLibraryID: 1,
          get: (id: number) => ({ libraryID: id, editable: true }),
          isEditable: () => true,
        },
        Tags: { getAll: () => [] },
        Collections: {
          getByLibrary: () => [],
          get: () => null,
          getAsync: async () => null,
        },
      };
      globals.Zotero = zotInit;

      setPref("enablePromptCacheOptimization", true);
      setPref("llmRoutingStrategy", "roundRobin");
      setPref("llmRoundRobinCursor", "ep-a");
      setPref("maxApiSwitchCount", "3");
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
          {
            id: "ep-c",
            name: "Endpoint C",
            providerType: "openai-compat",
            apiUrl: "https://ep-c.example/v1/chat/completions",
            apiKey: "key-c",
            model: "model-c",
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
            throw Object.assign(new Error("HTTP 401: unauthorized"), {
              status: 401,
              xmlhttp: { status: 401, responseText: "unauthorized" },
            });
          }
          return {
            status: 200,
            response: JSON.stringify({
              id: "resp-ok",
              choices: [
                {
                  message: { content: "ok-from-backup" },
                  finish_reason: "stop",
                },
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
            promptTemplate:
              "Second step on title {{title}} / {{previousOutput}}",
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
        { pipelineRunId: "p0b-rr-sticky-run" },
      );
      manager.stop();
      await manager.executeNextBatch();
      await manager.executeNextBatch();

      const taskG1 = manager.getTask(taskG1Id);
      const taskG2 = manager.getTask(taskG2Id);
      expect(taskG1?.status, taskG1?.error || "").to.equal(
        TaskStatus.COMPLETED,
      );
      expect(taskG2?.status, taskG2?.error || "").to.equal(
        TaskStatus.COMPLETED,
      );

      const sentToA = recordedHttp.filter((r) =>
        r.url.includes("ep-a.example"),
      );
      const sentToB = recordedHttp.filter((r) =>
        r.url.includes("ep-b.example"),
      );
      const sentToC = recordedHttp.filter((r) =>
        r.url.includes("ep-c.example"),
      );
      // G1 step 1 fails on A (1), detaches to B (1), G1 step 2 stays on B (1), G2 stays on B (1); C is never touched
      expect(sentToA).to.have.lengthOf(1);
      expect(sentToB).to.have.lengthOf(3);
      expect(sentToC).to.have.lengthOf(0);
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

  it("blocks Step 2 failover, full_history Chapter 2 failover, and tainted slot-resume failover after A consumes explicit-bound peer data, and strips MinerU headingTree on Chapter Planning detach (P0-B, P2)", async function () {
    const origHttp = (globals.Zotero as Record<string, unknown>).HTTP;
    const origHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    const origHasAnalyzable = ContentExtractor.hasAnalyzableAttachment;
    const origExtract = ContentExtractor.extractAnalyzableContentFromItem;

    try {
      const zot: Record<string, unknown> = {
        Prefs: {
          get: (key: string) => prefs.get(key),
          set: (key: string, value: unknown) => prefs.set(key, value),
          clear: (key: string) => prefs.delete(key),
        },
        Libraries: {
          userLibraryID: 1,
          get: (id: number) => ({ libraryID: id, editable: true }),
          isEditable: () => true,
        },
        Tags: { getAll: () => [] },
        Collections: {
          getByLibrary: () => [],
          get: () => null,
          getAsync: async () => null,
        },
      };
      globals.Zotero = zot;

      setPref("enablePromptCacheOptimization", true);
      setPref("llmRoutingStrategy", "priority");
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

      const privateNote = {
        id: 811,
        deleted: false,
        getNote: () => "<h1>PRIVATE</h1><p>ULTRA_PRIVATE_NOTE_TEXT</p>",
        getTags: () => [],
      };
      const createdSlotNotes: Array<{
        id: number;
        parentID: number;
        libraryID: number;
        deleted: boolean;
        html: string;
        tags: string[];
        isNote: () => boolean;
        isAttachment: () => boolean;
        getNote: () => string;
        setNote: (h: string) => void;
        getTags: () => Array<{ tag: string }>;
        addTag: (t: string) => void;
        removeTag: (t: string) => void;
        saveTx: () => Promise<void>;
      }> = [];
      let nextNoteId = 900;
      const item = {
        id: 220,
        key: "ITEM220",
        libraryID: 1,
        library: { editable: true },
        itemType: "journalArticle",
        deleted: false,
        isRegularItem: () => true,
        isNote: () => false,
        isAttachment: () => false,
        getField: (f: string) => (f === "title" ? "Isolated Paper" : ""),
        getCreators: () => [],
        getTags: () => [],
        getCollections: () => [],
        getNotes: () => [811, ...createdSlotNotes.map((n) => n.id)],
        getAttachments: () => [920],
        saveTx: async () => {},
      } as unknown as Zotero.Item;

      class MockSlotNote {
        id = nextNoteId++;
        parentID = 0;
        libraryID = 1;
        deleted = false;
        html = "";
        tags: string[] = [];
        isNote() {
          return true;
        }
        isAttachment() {
          return false;
        }
        getNote() {
          return this.html;
        }
        setNote(h: string) {
          this.html = h;
        }
        getTags() {
          return this.tags.map((tag) => ({ tag }));
        }
        addTag(t: string) {
          if (!this.tags.includes(t)) this.tags.push(t);
        }
        removeTag(t: string) {
          this.tags = this.tags.filter((x) => x !== t);
        }
        async saveTx() {
          if (!createdSlotNotes.includes(this)) createdSlotNotes.push(this);
        }
      }

      const origItemCtor = zot.Item;
      zot.Item = MockSlotNote;
      zot.Items = {
        get: (id: number) =>
          id === 220
            ? item
            : id === 811
              ? privateNote
              : createdSlotNotes.find((n) => n.id === id),
        getAsync: async (id: number) =>
          id === 220
            ? item
            : id === 811
              ? privateNote
              : createdSlotNotes.find((n) => n.id === id) || null,
      };
      ContentExtractor.hasUsableAnalyzableAttachment = async () => true;
      ContentExtractor.hasAnalyzableAttachment = async () => true;
      ContentExtractor.extractAnalyzableContentFromItem = async () => ({
        content: [
          "# 1. Introduction",
          "SECRET_FULLTEXT_BODY_FOR_EP_A ".repeat(20),
          "",
          "# 2. Method",
          "Method body details ".repeat(20),
          "",
          "# 3. Experiments",
          "Experiment results details ".repeat(20),
        ].join("\n"),
        isBase64: false,
        kind: "pdf",
        textSource: "mineru-markdown",
      });

      const tplExplicitA: ProcessingTemplate = {
        id: "tpl-p0b-v2-explicit-a",
        name: "Explicit A",
        enabled: true,
        endpointId: "ep-a",
        pdfModeOverride: "mineru",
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
            promptTemplate: "Analyze",
          },
        ],
        finalActions: [],
      };

      try {
        // Case A: Shared MinerU fulltext, chapter planning A(401) -> B(200) must NOT leak A's headingTree preview
        {
          setPref("taskQueue", "[]");
          setPref("maxApiSwitchCount", "2");
          const recorded: Array<{ url: string; body: string }> = [];
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              recorded.push({ url, body: String(opts?.body || "") });
              if (url.includes("ep-a.example")) {
                throw Object.assign(new Error("HTTP 401: unauthorized"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              const body = String(opts?.body || "");
              const text =
                body.includes("JSON") || body.includes("chapters")
                  ? JSON.stringify({
                      chapters: [
                        {
                          id: "c1",
                          chapter_title_zh: "安全章节",
                          chapter_title_en: "Safe Chapter",
                        },
                      ],
                    })
                  : "safe chapter output";
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: text }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplPlan: ProcessingTemplate = {
            id: "tpl-p0b-plan-global",
            name: "Global Plan",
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
                name: "Chapters",
                mode: "chapter_loop",
                includeInMergedOutput: true,
                promptTemplate: "Read {{chapter_title_zh}}",
                chapterConfig: {
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [],
          };
          TemplateStore.saveTemplate(tplPlan);
          TemplateStore.saveTemplate(tplExplicitA);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };
          const [planTaskId] = await manager.addTemplatePipeline(
            item,
            [{ templateId: tplPlan.id }, { templateId: tplExplicitA.id }],
            { pipelineRunId: "p0b-plan-detach" },
          );
          manager.stop();
          await manager.executeNextBatch();

          const planTask = manager.getTask(planTaskId);
          expect(planTask?.status, planTask?.error || "").to.equal(
            TaskStatus.COMPLETED,
          );
          const toA = recorded.filter((r) => r.url.includes("ep-a.example"));
          const toB = recorded.filter((r) => r.url.includes("ep-b.example"));
          expect(toA).to.have.lengthOf(1);
          expect(toA[0].body).to.include("SECRET_FULLTEXT_BODY_FOR_EP_A");
          expect(toB.length).to.be.greaterThan(0);
          for (const req of toB) {
            expect(req.body).to.not.include("SECRET_FULLTEXT_BODY_FOR_EP_A");
            expect(req.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
          }
        }

        // Case B: Step 1 succeeds on A (returns ULTRA_PRIVATE_NOTE_TEXT), Step 2 fails on A -> MUST NOT fail over to B
        {
          setPref("taskQueue", "[]");
          setPref("maxRetries", "1");
          setPref("maxApiSwitchCount", "2");
          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              recorded.push({ url, body: String(opts?.body || "") });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: "Derived from ULTRA_PRIVATE_NOTE_TEXT",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: unauthorized"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: "from-b" }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplMulti: ProcessingTemplate = {
            id: "tpl-p0b-step2-block",
            name: "Global Step2 Block",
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
                promptTemplate: "Step 2 refine {{previousOutput}}",
              },
            ],
            finalActions: [],
          };
          TemplateStore.saveTemplate(tplMulti);
          TemplateStore.saveTemplate(tplExplicitA);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };
          const [multiTaskId] = await manager.addTemplatePipeline(
            item,
            [{ templateId: tplMulti.id }, { templateId: tplExplicitA.id }],
            { pipelineRunId: "p0b-step2-block-run" },
          );
          manager.stop();
          const task = manager.getTask(multiTaskId);
          if (task) task.maxRetries = 1;
          await manager.executeNextBatch();

          expect(manager.getTask(multiTaskId)?.status).to.equal(
            TaskStatus.FAILED,
          );
          const toB = recorded.filter((r) => r.url.includes("ep-b.example"));
          expect(toB).to.have.lengthOf(0);
        }

        // Case C: full_history Ch1 succeeds on A, Ch2 fails on A -> 0 calls to B; resumed retry also sends 0 calls to B
        {
          setPref("maxApiSwitchCount", "2");
          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              recorded.push({ url, body: String(opts?.body || "") });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: JSON.stringify({
                              chapters: [
                                {
                                  id: "c1",
                                  chapter_title_zh: "章1",
                                  chapter_title_en: "Ch 1",
                                },
                                {
                                  id: "c2",
                                  chapter_title_zh: "章2",
                                  chapter_title_en: "Ch 2",
                                },
                              ],
                            }),
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                if (epACalls === 2) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content:
                              "Ch1 summary mentioning ULTRA_PRIVATE_NOTE_TEXT",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: unauthorized"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: "from-b" }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplHist: ProcessingTemplate = {
            id: "tpl-p0b-full-history",
            name: "Global FullHistory",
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
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "[精读-Hist] {{title}}",
                writeMode: "overwrite",
                contentSource: "merged",
                enableSlotResume: true,
              },
            ],
          };

          const sharedCtx = {
            pipelineRunId: "p0b-hist-run",
            pinnedEndpointId: "ep-a",
            hasExplicitBoundPeers: true,
            sameEndpointTemplateCount: 2,
            hasSharedFulltext: true,
            sharedPdfMode: "mineru" as const,
            sharedSendMineruImages: false,
            sharedInputs: {
              ...tplHist.inputs,
              existingNotes: {
                enabled: true,
                titlePattern: "^PRIVATE$",
                matchMode: "regex" as const,
              },
            },
          };

          let firstErr: unknown;
          try {
            await executeTemplate(tplHist, item, {
              pipelineContext: sharedCtx,
            });
          } catch (e) {
            firstErr = e;
          }
          expect(firstErr).to.be.instanceOf(Error);
          expect(
            recorded.filter((r) => r.url.includes("ep-b.example")),
          ).to.have.lengthOf(0);

          // Second retry resuming tainted slot note must ALSO never send resumed history to B
          let secondErr: unknown;
          try {
            await executeTemplate(tplHist, item, {
              pipelineContext: sharedCtx,
            });
          } catch (e) {
            secondErr = e;
          }
          expect(secondErr).to.be.instanceOf(Error);
          expect(
            recorded.filter((r) => r.url.includes("ep-b.example")),
          ).to.have.lengthOf(0);
        }

        // Case D: maxApiSwitchCount budget deduction on detached failover (1 => A only; 2 => A then B once)
        {
          const tplBudget: ProcessingTemplate = {
            id: "tpl-p2-budget",
            name: "Budget Test",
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

          for (const [maxCount, expectedHosts] of [
            ["1", ["ep-a"]],
            ["2", ["ep-a", "ep-b"]],
          ] as const) {
            setPref("maxApiSwitchCount", maxCount);
            const hosts: string[] = [];
            zot.HTTP = {
              request: async (_method: string, url: string) => {
                hosts.push(url.includes("ep-a.example") ? "ep-a" : "ep-b");
                throw Object.assign(new Error("HTTP 500: fail"), {
                  status: 500,
                  xmlhttp: { status: 500, responseText: "fail" },
                });
              },
            };

            let err: unknown;
            try {
              await executeTemplate(tplBudget, item, {
                pipelineContext: {
                  pipelineRunId: `budget-${maxCount}`,
                  pinnedEndpointId: "ep-a",
                  hasExplicitBoundPeers: true,
                  sameEndpointTemplateCount: 2,
                  sharedInputs: {
                    ...tplBudget.inputs,
                    existingNotes: {
                      enabled: true,
                      titlePattern: "^PRIVATE$",
                      matchMode: "regex",
                    },
                  },
                },
              });
            } catch (e) {
              err = e;
            }
            expect(err).to.be.instanceOf(Error);
            expect(hosts).to.deep.equal(expectedHosts);
          }
        }

        // Case E (Wave 9 P0-1): Real TaskQueueManager cleanup + manual retryTask() must NOT leak Ch1 history to B
        {
          setPref("taskQueue", "[]");
          setPref("maxRetries", "1");
          setPref("maxApiSwitchCount", "2");
          createdSlotNotes.length = 0;

          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              recorded.push({ url, body: String(opts?.body || "") });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: JSON.stringify({
                              chapters: [
                                {
                                  id: "c1",
                                  chapter_title_zh: "章1",
                                  chapter_title_en: "Ch 1",
                                },
                                {
                                  id: "c2",
                                  chapter_title_zh: "章2",
                                  chapter_title_en: "Ch 2",
                                },
                              ],
                            }),
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                if (epACalls === 2) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content:
                              "Ch1 summary mentioning ULTRA_PRIVATE_NOTE_TEXT",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: unauthorized"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: "from-b" }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplGlobalDeep: ProcessingTemplate = {
            id: "tpl-p0-retry-global-deep",
            name: "Global Deep Retry",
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
                name: "Chapters",
                mode: "chapter_loop",
                includeInMergedOutput: true,
                promptTemplate: "Read {{chapter_title_zh}}",
                chapterConfig: {
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "[精读-Retry] {{title}}",
                writeMode: "overwrite",
                contentSource: "merged",
                enableSlotResume: true,
              },
            ],
          };
          TemplateStore.saveTemplate(tplGlobalDeep);
          TemplateStore.saveTemplate(tplExplicitA);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              pipelineGroupContexts: Map<string, unknown>;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };

          const [deepTaskId] = await manager.addTemplatePipeline(
            item,
            [
              { templateId: tplGlobalDeep.id },
              {
                templateId: tplExplicitA.id,
                dependsOnTemplateIds: [tplGlobalDeep.id],
              },
            ],
            { pipelineRunId: "p0-retry-cleanup-run" },
          );
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(deepTaskId)?.status).to.equal(
            TaskStatus.FAILED,
          );
          // Verify pipelineGroupContexts was actually cleaned up in real queue lifecycle
          expect(manager.pipelineGroupContexts.size).to.equal(0);

          // Manual retryTask() after cleanup must still stay locked to ep-a and NEVER send Ch1 history to ep-b
          await manager.retryTask(deepTaskId);
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(deepTaskId)?.status).to.equal(
            TaskStatus.FAILED,
          );
          const toB = recorded.filter((r) => r.url.includes("ep-b.example"));
          expect(toB).to.have.lengthOf(0);
        }

        // Case F (Wave 9 P0-2): Dynamic failover re-grouping into existing explicit-B group must NOT leak PRIVATE notes
        {
          const publicNote = {
            id: 812,
            deleted: false,
            getNote: () => "<h1>PUBLIC</h1><p>SAFE_PUBLIC_NOTE_TEXT</p>",
            getTags: () => [],
          };
          const itemWithBothNotes = {
            ...item,
            id: 221,
            key: "ITEM221",
            getField: (f: string) =>
              f === "title" ? "Regroup Paper" : f === "DOI" ? "" : "",
            getNotes: () => [811, 812],
          } as unknown as Zotero.Item;
          zot.Items = {
            get: (id: number) =>
              id === 221
                ? itemWithBothNotes
                : id === 811
                  ? privateNote
                  : id === 812
                    ? publicNote
                    : undefined,
            getAsync: async (id: number) =>
              id === 221
                ? itemWithBothNotes
                : id === 811
                  ? privateNote
                  : id === 812
                    ? publicNote
                    : null,
          };

          for (const g2NotePattern of ["^PUBLIC$", "{{doi}}"] as const) {
            setPref("taskQueue", "[]");
            setPref("maxRetries", "1");
            setPref("maxApiSwitchCount", "2");
            setPref("llmRoutingStrategy", "priority");

            const recorded: Array<{ url: string; body: string }> = [];
            let aFailFirst = true;
            let bCalls = 0;
            zot.HTTP = {
              request: async (
                _method: string,
                url: string,
                opts: { body?: string },
              ) => {
                const body = String(opts?.body || "");
                recorded.push({ url, body });
                if (url.includes("ep-a.example")) {
                  if (aFailFirst) {
                    aFailFirst = false;
                    throw Object.assign(new Error("HTTP 401: A down for G1"), {
                      status: 401,
                      xmlhttp: { status: 401, responseText: "unauthorized" },
                    });
                  }
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        { message: { content: "ok-a" }, finish_reason: "stop" },
                      ],
                    }),
                  };
                }
                bCalls += 1;
                // B succeeds for E_B (call 1) and G1 (call 2), then fails on G2 (call 3) forcing G2 -> A
                if (bCalls >= 3) {
                  throw Object.assign(new Error("HTTP 401: B down for G2"), {
                    status: 401,
                    xmlhttp: { status: 401, responseText: "unauthorized" },
                  });
                }
                return {
                  status: 200,
                  response: JSON.stringify({
                    choices: [
                      { message: { content: "ok-b" }, finish_reason: "stop" },
                    ],
                  }),
                };
              },
            };

            const tplExplicitB: ProcessingTemplate = {
              id: "tpl-p02-explicit-b",
              name: "Explicit B Private",
              enabled: true,
              endpointId: "ep-b",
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
                  promptTemplate: "EB_PROMPT {{existingNotes}}",
                },
              ],
              finalActions: [],
            };
            const tplG1: ProcessingTemplate = {
              id: "tpl-p02-g1",
              name: "Global G1",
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
                  promptTemplate: "G1_PROMPT {{title}}",
                },
              ],
              finalActions: [],
            };
            const tplG2: ProcessingTemplate = {
              id: `tpl-p02-g2-${g2NotePattern === "^PUBLIC$" ? "pub" : "doi"}`,
              name: "Global G2",
              enabled: true,
              inputs: {
                metadataAndAbstract: true,
                itemFields: [],
                extraKeys: [],
                existingNotes: {
                  enabled: true,
                  titlePattern: g2NotePattern,
                  matchMode:
                    g2NotePattern === "^PUBLIC$" ? "regex" : "template",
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
                  promptTemplate: "G2_PROMPT {{existingNotes}}",
                },
              ],
              finalActions: [],
            };

            TemplateStore.saveTemplate(tplExplicitB);
            TemplateStore.saveTemplate(tplG1);
            TemplateStore.saveTemplate(tplG2);

            const QueueCtor =
              TaskQueueManager as unknown as new () => TaskQueueManager & {
                isRunning: boolean;
                executeNextBatch(): Promise<void>;
              };
            const manager = new QueueCtor();
            manager.start = () => {
              manager.isRunning = true;
            };

            const [idEB, idG1, idG2] = await manager.addTemplatePipeline(
              itemWithBothNotes,
              [
                { templateId: tplExplicitB.id },
                { templateId: tplG1.id },
                { templateId: tplG2.id },
              ],
              { pipelineRunId: `p02-regroup-${g2NotePattern}` },
            );
            manager.stop();
            await manager.executeNextBatch();
            await manager.executeNextBatch();
            await manager.executeNextBatch();

            expect(manager.getTask(idEB)?.status).to.equal(
              TaskStatus.COMPLETED,
            );
            expect(manager.getTask(idG1)?.status).to.equal(
              TaskStatus.COMPLETED,
            );
            expect(manager.getTask(idG2)?.status).to.equal(
              TaskStatus.COMPLETED,
            );

            const g2Requests = recorded.filter((r) =>
              r.body.includes("G2_PROMPT"),
            );
            expect(g2Requests).to.have.lengthOf(2);
            // Neither G2->B nor G2->A may ever contain E_B's PRIVATE note
            for (const req of g2Requests) {
              expect(req.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
              if (g2NotePattern === "^PUBLIC$") {
                expect(req.body).to.include("SAFE_PUBLIC_NOTE_TEXT");
              } else {
                expect(req.body).to.not.include("SAFE_PUBLIC_NOTE_TEXT");
              }
            }
          }

          // Wave 10 P2-1: direct comparison of pdfMode and sendMineruImages when rejoining an existing fulltext group
          const fulltextGroup = {
            endpointGroupKey: "ep-b",
            hasExplicitBoundPeers: true,
            hasSharedFulltext: true,
            sharedPdfMode: "mineru" as const,
            sharedSendMineruImages: true,
            sharedInputs: {
              metadataAndAbstract: true,
              itemFields: [],
              extraKeys: [],
              itemTags: false,
              libraryAllTags: false,
              libraryAllCollections: false,
              attachmentFulltext: true,
            },
          };
          const makeFulltextTpl = (
            pdfModeOverride: "mineru" | "text",
            sendMineruImages: boolean,
          ): ProcessingTemplate => ({
            id: `tpl-compat-${pdfModeOverride}-${sendMineruImages}`,
            name: "Compat",
            enabled: true,
            pdfModeOverride,
            sendMineruImages,
            inputs: { ...fulltextGroup.sharedInputs },
            skipRules: { enabled: false, logic: "OR", conditions: [] },
            steps: [],
            finalActions: [],
          });
          expect(
            isTemplateCompatibleWithExistingGroup(
              makeFulltextTpl("text", true),
              fulltextGroup,
            ),
          ).to.equal(false);
          expect(
            isTemplateCompatibleWithExistingGroup(
              makeFulltextTpl("mineru", false),
              fulltextGroup,
            ),
          ).to.equal(false);
          expect(
            isTemplateCompatibleWithExistingGroup(
              makeFulltextTpl("mineru", true),
              fulltextGroup,
            ),
          ).to.equal(true);
        }

        // Case G (Wave 10 P0-1): roundRobin retry picking B group must detach from B's private inputs when slot note locks back to A
        {
          setPref("taskQueue", "[]");
          setPref("maxRetries", "1");
          setPref("maxApiSwitchCount", "2");
          setPref("llmRoutingStrategy", "roundRobin");
          setPref("llmRoundRobinCursor", "ep-a");
          createdSlotNotes.length = 0;

          const bOnlyNote = {
            id: 813,
            deleted: false,
            getNote: () => "<h1>B-ONLY</h1><p>PRIVATE_B_NOTE</p>",
            getTags: () => [],
          };
          const itemRR = {
            ...item,
            id: 222,
            key: "ITEM222",
            getField: (f: string) => (f === "title" ? "RR Retry Paper" : ""),
            getTags: () => [{ tag: "SECRET_TAG_FOR_B_ONLY", type: 0 }],
            getNotes: () => [811, 813, ...createdSlotNotes.map((n) => n.id)],
          } as unknown as Zotero.Item;
          zot.Items = {
            get: (id: number) =>
              id === 222
                ? itemRR
                : id === 811
                  ? privateNote
                  : id === 813
                    ? bOnlyNote
                    : createdSlotNotes.find((n) => n.id === id),
            getAsync: async (id: number) =>
              id === 222
                ? itemRR
                : id === 811
                  ? privateNote
                  : id === 813
                    ? bOnlyNote
                    : createdSlotNotes.find((n) => n.id === id) || null,
          };

          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              recorded.push({ url, body: String(opts?.body || "") });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: JSON.stringify({
                              chapters: [
                                {
                                  id: "c1",
                                  chapter_title_zh: "章1",
                                  chapter_title_en: "Ch 1",
                                },
                                {
                                  id: "c2",
                                  chapter_title_zh: "章2",
                                  chapter_title_en: "Ch 2",
                                },
                              ],
                            }),
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                if (epACalls === 2) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content:
                              "Ch1 summary mentioning SECRET_FULLTEXT_BODY_FOR_EP_A",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: A down"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: "from-b" }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplGlobalRR: ProcessingTemplate = {
            id: "tpl-p01-rr-global",
            name: "Global RR Deep",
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
                name: "Chapters",
                mode: "chapter_loop",
                includeInMergedOutput: true,
                promptTemplate: "Read {{chapter_title_zh}}",
                chapterConfig: {
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "[精读-RR] {{title}}",
                writeMode: "overwrite",
                contentSource: "merged",
                enableSlotResume: true,
              },
            ],
          };
          const tplExplicitBRR: ProcessingTemplate = {
            id: "tpl-p01-rr-explicit-b",
            name: "Explicit B RR",
            enabled: true,
            endpointId: "ep-b",
            inputs: {
              metadataAndAbstract: true,
              itemFields: [],
              extraKeys: [],
              existingNotes: {
                enabled: true,
                titlePattern: "^B-ONLY$",
                matchMode: "regex",
              },
              itemTags: true,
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
                promptTemplate: "B only {{existingNotes}} {{itemTags}}",
              },
            ],
            finalActions: [],
          };
          TemplateStore.saveTemplate(tplGlobalRR);
          TemplateStore.saveTemplate(tplExplicitA);
          TemplateStore.saveTemplate(tplExplicitBRR);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              pipelineGroupContexts: Map<string, unknown>;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };

          const [rrTaskId] = await manager.addTemplatePipeline(
            itemRR,
            [
              { templateId: tplGlobalRR.id },
              {
                templateId: tplExplicitA.id,
                dependsOnTemplateIds: [tplGlobalRR.id],
              },
              {
                templateId: tplExplicitBRR.id,
                dependsOnTemplateIds: [tplGlobalRR.id],
              },
            ],
            { pipelineRunId: "p01-rr-retry-run" },
          );
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(rrTaskId)?.status).to.equal(TaskStatus.FAILED);
          expect(manager.pipelineGroupContexts.size).to.equal(0);

          const beforeRetryCount = recorded.length;
          await manager.retryTask(rrTaskId);
          manager.stop();
          await manager.executeNextBatch();

          const retryRequests = recorded.slice(beforeRetryCount);
          expect(retryRequests.length).to.be.greaterThan(0);
          for (const req of retryRequests) {
            // Retry stays strictly on A and must NEVER carry B-group private notes or tags
            expect(req.url).to.include("ep-a.example");
            expect(req.body).to.not.include("PRIVATE_B_NOTE");
            expect(req.body).to.not.include("SECRET_TAG_FOR_B_ONLY");
          }
        }

        // Case H (Wave 10 P0-2): Re-binding template from A to B must NOT read restricted A skeleton via existingNotes
        {
          setPref("taskQueue", "[]");
          setPref("maxRetries", "1");
          setPref("maxApiSwitchCount", "2");
          setPref("llmRoutingStrategy", "priority");
          createdSlotNotes.length = 0;

          const itemRebind = {
            ...item,
            id: 223,
            key: "ITEM223",
            getField: (f: string) => (f === "title" ? "Rebind Paper" : ""),
            getNotes: () => [811, ...createdSlotNotes.map((n) => n.id)],
          } as unknown as Zotero.Item;
          zot.Items = {
            get: (id: number) =>
              id === 223
                ? itemRebind
                : id === 811
                  ? privateNote
                  : createdSlotNotes.find((n) => n.id === id),
            getAsync: async (id: number) =>
              id === 223
                ? itemRebind
                : id === 811
                  ? privateNote
                  : createdSlotNotes.find((n) => n.id === id) || null,
          };

          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              const body = String(opts?.body || "");
              recorded.push({ url, body });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: JSON.stringify({
                              chapters: [
                                {
                                  id: "c1",
                                  chapter_title_zh: "章1",
                                  chapter_title_en: "Ch 1",
                                },
                                {
                                  id: "c2",
                                  chapter_title_zh: "章2",
                                  chapter_title_en: "Ch 2",
                                },
                              ],
                            }),
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                if (epACalls === 2) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content:
                              "Ch1 summary mentioning ULTRA_PRIVATE_NOTE_TEXT",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: A down"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              const text =
                body.includes("JSON") || body.includes("chapters")
                  ? JSON.stringify({
                      chapters: [
                        {
                          id: "c1",
                          chapter_title_zh: "安全重建章1",
                          chapter_title_en: "Safe Ch 1",
                        },
                      ],
                    })
                  : "safe B chapter output";
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: text }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplRebind: ProcessingTemplate = {
            id: "tpl-p02-rebind-notes",
            name: "Rebind Notes Deep",
            enabled: true,
            inputs: {
              metadataAndAbstract: true,
              itemFields: [],
              extraKeys: [],
              existingNotes: {
                enabled: true,
                titlePattern: "精读-Rebind",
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
                id: "ch",
                name: "Chapters",
                mode: "chapter_loop",
                includeInMergedOutput: true,
                promptTemplate: "Read {{chapter_title_zh}} {{existingNotes}}",
                chapterConfig: {
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "[精读-Rebind] {{title}}",
                writeMode: "overwrite",
                contentSource: "merged",
                enableSlotResume: true,
              },
            ],
          };
          TemplateStore.saveTemplate(tplRebind);
          TemplateStore.saveTemplate(tplExplicitA);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };

          const [rebindTaskId] = await manager.addTemplatePipeline(
            itemRebind,
            [
              { templateId: tplRebind.id },
              {
                templateId: tplExplicitA.id,
                dependsOnTemplateIds: [tplRebind.id],
              },
            ],
            { pipelineRunId: "p02-rebind-run" },
          );
          manager.stop();
          await manager.executeNextBatch();
          expect(manager.getTask(rebindTaskId)?.status).to.equal(
            TaskStatus.FAILED,
          );
          expect(createdSlotNotes).to.have.lengthOf(1);
          expect(createdSlotNotes[0].html).to.include("restrictedEndpointId");

          // Re-bind template explicitly to ep-b and retry -> B must NEVER receive A's restricted skeleton via existingNotes
          TemplateStore.saveTemplate({ ...tplRebind, endpointId: "ep-b" });
          const beforeRebindRetry = recorded.length;
          await manager.retryTask(rebindTaskId);
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(rebindTaskId)?.status).to.equal(
            TaskStatus.COMPLETED,
          );
          const toB = recorded
            .slice(beforeRebindRetry)
            .filter((r) => r.url.includes("ep-b.example"));
          expect(toB.length).to.be.greaterThan(0);
          for (const req of toB) {
            expect(req.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
          }
        }

        // Case I (Wave 11 P0-1): Shared baseItemSnapshot created by explicit-A must NOT leak restricted A note to global G on failover
        {
          const restrictedNoteHtml = [
            `<!-- zab:template-plan:${encodeURIComponent(
              JSON.stringify({
                templateId: "tpl-origin",
                stepId: "ch",
                chapters: [
                  { id: "c1", chapter_title_zh: "章1", chapter_title_en: "C1" },
                ],
                restrictedEndpointId: "ep-a",
              }),
            )} -->`,
            "<h1>Restricted Skeleton</h1>",
            "<p>ULTRA_PRIVATE_NOTE_TEXT</p>",
          ].join("\n");
          const restrictedNote = {
            id: 814,
            deleted: false,
            getNote: () => restrictedNoteHtml,
            getTags: () => [],
          };
          const itemSharedSnap = {
            ...item,
            id: 224,
            key: "ITEM224",
            getField: (f: string) =>
              f === "title" ? "Shared Snap Restricted Paper" : "",
            getNotes: () => [814],
          } as unknown as Zotero.Item;
          zot.Items = {
            get: (id: number) =>
              id === 224
                ? itemSharedSnap
                : id === 814
                  ? restrictedNote
                  : undefined,
            getAsync: async (id: number) =>
              id === 224 ? itemSharedSnap : id === 814 ? restrictedNote : null,
          };

          for (const withFulltext of [false, true]) {
            setPref("taskQueue", "[]");
            setPref("maxRetries", "1");
            setPref("maxApiSwitchCount", "2");
            setPref("llmRoutingStrategy", "priority");

            const recorded: Array<{ url: string; body: string }> = [];
            let epACalls = 0;
            zot.HTTP = {
              request: async (
                _method: string,
                url: string,
                opts: { body?: string },
              ) => {
                const body = String(opts?.body || "");
                recorded.push({ url, body });
                if (url.includes("ep-a.example")) {
                  epACalls += 1;
                  if (epACalls === 1) {
                    return {
                      status: 200,
                      response: JSON.stringify({
                        choices: [
                          {
                            message: { content: "ok-a" },
                            finish_reason: "stop",
                          },
                        ],
                      }),
                    };
                  }
                  throw Object.assign(new Error("HTTP 401: A down for G"), {
                    status: 401,
                    xmlhttp: { status: 401, responseText: "unauthorized" },
                  });
                }
                return {
                  status: 200,
                  response: JSON.stringify({
                    choices: [
                      { message: { content: "ok-b" }, finish_reason: "stop" },
                    ],
                  }),
                };
              },
            };

            const sharedNoteInputs = {
              metadataAndAbstract: true,
              itemFields: [],
              extraKeys: [],
              existingNotes: {
                enabled: true,
                titlePattern: "Restricted Skeleton",
                matchMode: "template" as const,
              },
              itemTags: false,
              libraryAllTags: false,
              libraryAllCollections: false,
              attachmentFulltext: withFulltext,
            };
            const tplEA: ProcessingTemplate = {
              id: `tpl-w11-p01-ea-${withFulltext}`,
              name: "EA",
              enabled: true,
              endpointId: "ep-a",
              inputs: sharedNoteInputs,
              skipRules: { enabled: false, logic: "OR", conditions: [] },
              steps: [
                {
                  id: "s1",
                  name: "S1",
                  mode: "single",
                  includeInMergedOutput: true,
                  promptTemplate: "EA_STEP {{existingNotes}}",
                },
              ],
              finalActions: [],
            };
            const tplG: ProcessingTemplate = {
              id: `tpl-w11-p01-g-${withFulltext}`,
              name: "G",
              enabled: true,
              inputs: sharedNoteInputs,
              skipRules: { enabled: false, logic: "OR", conditions: [] },
              steps: [
                {
                  id: "s1",
                  name: "S1",
                  mode: "single",
                  includeInMergedOutput: true,
                  promptTemplate: "G_STEP {{existingNotes}}",
                },
              ],
              finalActions: [],
            };
            TemplateStore.saveTemplate(tplEA);
            TemplateStore.saveTemplate(tplG);

            const QueueCtor =
              TaskQueueManager as unknown as new () => TaskQueueManager & {
                isRunning: boolean;
                executeNextBatch(): Promise<void>;
              };
            const manager = new QueueCtor();
            manager.start = () => {
              manager.isRunning = true;
            };
            const [idEA, idG] = await manager.addTemplatePipeline(
              itemSharedSnap,
              [{ templateId: tplEA.id }, { templateId: tplG.id }],
              { pipelineRunId: `w11-p01-${withFulltext}` },
            );
            manager.stop();
            await manager.executeNextBatch();
            await manager.executeNextBatch();

            expect(manager.getTask(idEA)?.status).to.equal(
              TaskStatus.COMPLETED,
            );
            expect(manager.getTask(idG)?.status).to.equal(TaskStatus.COMPLETED);

            const eaReq = recorded.find((r) => r.body.includes("EA_STEP"));
            const gReqs = recorded.filter((r) => r.body.includes("G_STEP"));
            expect(eaReq?.body).to.include("ULTRA_PRIVATE_NOTE_TEXT");
            expect(gReqs).to.have.lengthOf(2);
            for (const req of gReqs) {
              expect(req.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
            }
          }
        }

        // Case J (Wave 11 P0-2): Derivative skeleton created after explicit-A reads restricted note must inherit restrictedEndpointId
        {
          setPref("taskQueue", "[]");
          setPref("maxRetries", "1");
          setPref("maxApiSwitchCount", "2");
          setPref("llmRoutingStrategy", "priority");
          createdSlotNotes.length = 0;

          const sourceRestrictedHtml = [
            `<!-- zab:template-plan:${encodeURIComponent(
              JSON.stringify({
                templateId: "tpl-src",
                stepId: "ch",
                chapters: [
                  {
                    id: "c1",
                    chapter_title_zh: "源章",
                    chapter_title_en: "S1",
                  },
                ],
                restrictedEndpointId: "ep-a",
              }),
            )} -->`,
            "<h1>Source Restricted</h1>",
            "<p>ULTRA_PRIVATE_NOTE_TEXT</p>",
          ].join("\n");
          const sourceRestrictedNote = {
            id: 815,
            deleted: false,
            getNote: () => sourceRestrictedHtml,
            getTags: () => [],
          };
          const itemDeriv = {
            ...item,
            id: 225,
            key: "ITEM225",
            getField: (f: string) => (f === "title" ? "Derivative Paper" : ""),
            getNotes: () => [815, ...createdSlotNotes.map((n) => n.id)],
          } as unknown as Zotero.Item;
          zot.Items = {
            get: (id: number) =>
              id === 225
                ? itemDeriv
                : id === 815
                  ? sourceRestrictedNote
                  : createdSlotNotes.find((n) => n.id === id),
            getAsync: async (id: number) =>
              id === 225
                ? itemDeriv
                : id === 815
                  ? sourceRestrictedNote
                  : createdSlotNotes.find((n) => n.id === id) || null,
          };

          const recorded: Array<{ url: string; body: string }> = [];
          let epACalls = 0;
          zot.HTTP = {
            request: async (
              _method: string,
              url: string,
              opts: { body?: string },
            ) => {
              const body = String(opts?.body || "");
              recorded.push({ url, body });
              if (url.includes("ep-a.example")) {
                epACalls += 1;
                if (epACalls === 1) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: JSON.stringify({
                              chapters: [
                                {
                                  id: "c1",
                                  chapter_title_zh: "章1",
                                  chapter_title_en: "C1",
                                },
                                {
                                  id: "c2",
                                  chapter_title_zh: "章2",
                                  chapter_title_en: "C2",
                                },
                              ],
                            }),
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                if (epACalls === 2) {
                  return {
                    status: 200,
                    response: JSON.stringify({
                      choices: [
                        {
                          message: {
                            content: "Echoing ULTRA_PRIVATE_NOTE_TEXT",
                          },
                          finish_reason: "stop",
                        },
                      ],
                    }),
                  };
                }
                throw Object.assign(new Error("HTTP 401: A down"), {
                  status: 401,
                  xmlhttp: { status: 401, responseText: "unauthorized" },
                });
              }
              const text =
                body.includes("JSON") || body.includes("chapters")
                  ? JSON.stringify({
                      chapters: [
                        {
                          id: "c1",
                          chapter_title_zh: "干净章",
                          chapter_title_en: "Clean",
                        },
                      ],
                    })
                  : "clean-b";
              return {
                status: 200,
                response: JSON.stringify({
                  choices: [
                    { message: { content: text }, finish_reason: "stop" },
                  ],
                }),
              };
            },
          };

          const tplDeriv: ProcessingTemplate = {
            id: "tpl-w11-p02-deriv",
            name: "Deriv Deep",
            enabled: true,
            endpointId: "ep-a",
            inputs: {
              metadataAndAbstract: true,
              itemFields: [],
              extraKeys: [],
              existingNotes: {
                enabled: true,
                titlePattern: "Source Restricted",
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
                id: "ch",
                name: "Chapters",
                mode: "chapter_loop",
                includeInMergedOutput: true,
                promptTemplate: "Read {{chapter_title_zh}} {{existingNotes}}",
                chapterConfig: {
                  maxChapters: 6,
                  contextPolicy: "full_history",
                },
              },
            ],
            finalActions: [
              {
                type: "writeNote",
                titleTemplate: "[衍生精读] {{title}}",
                writeMode: "overwrite",
                contentSource: "merged",
                enableSlotResume: true,
              },
            ],
          };
          TemplateStore.saveTemplate(tplDeriv);

          const QueueCtor =
            TaskQueueManager as unknown as new () => TaskQueueManager & {
              isRunning: boolean;
              executeNextBatch(): Promise<void>;
            };
          const manager = new QueueCtor();
          manager.start = () => {
            manager.isRunning = true;
          };
          const [derivTaskId] = await manager.addTemplatePipeline(
            itemDeriv,
            [{ templateId: tplDeriv.id }],
            { pipelineRunId: "w11-p02-deriv-run" },
          );
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(derivTaskId)?.status).to.equal(
            TaskStatus.FAILED,
          );
          expect(createdSlotNotes).to.have.lengthOf(1);
          expect(createdSlotNotes[0].html).to.include("restrictedEndpointId");

          // Re-bind to ep-b AND disable existingNotes -> retryTask() must drop tainted skeleton and never send Ch1 history to B
          TemplateStore.saveTemplate({
            ...tplDeriv,
            endpointId: "ep-b",
            inputs: {
              ...tplDeriv.inputs,
              existingNotes: { enabled: false },
            },
          });
          const beforeRetry = recorded.length;
          await manager.retryTask(derivTaskId);
          manager.stop();
          await manager.executeNextBatch();

          expect(manager.getTask(derivTaskId)?.status).to.equal(
            TaskStatus.COMPLETED,
          );
          const toB = recorded
            .slice(beforeRetry)
            .filter((r) => r.url.includes("ep-b.example"));
          expect(toB.length).to.be.greaterThan(0);
          for (const req of toB) {
            expect(req.body).to.not.include("ULTRA_PRIVATE_NOTE_TEXT");
          }
        }
      } finally {
        zot.Item = origItemCtor;
      }
    } finally {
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
