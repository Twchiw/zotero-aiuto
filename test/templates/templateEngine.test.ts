import { expect } from "chai";
import { ContentExtractor } from "../../src/modules/contentExtractor";
import { LLMEndpointManager } from "../../src/modules/llmEndpointManager";
import LLMService from "../../src/modules/llmService";
import {
  executeTemplate,
  extractSlotInnerMarkdown,
} from "../../src/modules/templates/templateEngine";
import {
  buildTemplateChapterSkeletonHtml,
  fillDeepReadSlot,
  findResumableTemplateNote,
} from "../../src/modules/templates/templateNoteWriter";
import { buildBuiltinMetadataExtractTemplate } from "../../src/modules/templates/builtinTemplates";
import { buildEmptyContextSnapshot } from "../../src/modules/templates/templateRenderer";
import { getTemplateNoteTag } from "../../src/modules/templates/types";
import type { ProcessingTemplate } from "../../src/modules/templates/types";
import { setPref } from "../../src/utils/prefs";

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

  return {
    createPaperItem,
    createdNotes,
    itemsById,
    restore() {
      globalThis.Zotero = prevZotero;
    },
  };
}

describe("templateEngine", function () {
  let env: ReturnType<typeof installFakeZotero>;
  let origGenerate: typeof LLMService.generate;
  let origGenerateWithEndpoint: typeof LLMService.generateWithEndpoint;
  let origChat: typeof LLMService.chat;
  let origChatWithEndpoint: typeof LLMService.chatWithEndpoint;
  let origExtract: typeof ContentExtractor.extractAnalyzableContentFromItem;
  let origGetMode: typeof LLMService.getEffectivePdfProcessMode;

  beforeEach(function () {
    setPref("enablePdfSizeLimit", false);
    setPref("enablePromptCacheOptimization", false);
    env = installFakeZotero();
    origGenerate = LLMService.generate;
    origGenerateWithEndpoint = LLMService.generateWithEndpoint;
    origChat = LLMService.chat;
    origChatWithEndpoint = LLMService.chatWithEndpoint;
    origExtract = ContentExtractor.extractAnalyzableContentFromItem;
    origGetMode = LLMService.getEffectivePdfProcessMode;
    LLMService.getEffectivePdfProcessMode = () => "text";
  });

  afterEach(function () {
    LLMService.generate = origGenerate;
    LLMService.generateWithEndpoint = origGenerateWithEndpoint;
    LLMService.chat = origChat;
    LLMService.chatWithEndpoint = origChatWithEndpoint;
    ContentExtractor.extractAnalyzableContentFromItem = origExtract;
    LLMService.getEffectivePdfProcessMode = origGetMode;
    env.restore();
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
      text: string;
      language?: string;
    }> = [];
    LLMService.generateWithEndpoint = async (endpointId, req) => {
      calls.push({
        endpointId,
        language: req.outputLanguage,
        prompt: req.prompt || "",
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
          preserveExisting: true,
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
    expect(calls[0].prompt).to.include("Tags=NLP");
    expect(calls[0].prompt).to.not.include("AI-Summary");
    expect(calls[0].prompt).to.include("Colls=AI\nAI / NLP");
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

  it("resumes unfinished chapter_loop zab:slot skeleton notes even when skipRules are enabled", async function () {
    ContentExtractor.extractAnalyzableContentFromItem = async () => ({
      content: "Paper fulltext",
      isBase64: false,
      kind: "pdf",
    });

    const paper = env.createPaperItem({});
    const chapters = [
      { id: "ch1", title_zh: "引言", title_en: "Introduction" },
      { id: "ch2", title_zh: "方法", title_en: "Method" },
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
          sectionTitleTemplate: "### {{chapter_index}}. {{title_zh}}",
          includeInMergedOutput: true,
          promptTemplate: "Read {{title_zh}} ({{title_en}})",
          chapterConfig: {
            planningPrompt: "Return JSON chapters",
            maxChapters: 12,
            contextPolicy: "last_round",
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
          promptTemplate: "Read {{title_zh}}",
          chapterConfig: {
            planningPrompt: "Plan JSON",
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
              { id: "ch1", title_zh: "一", title_en: "One" },
              { id: "ch2", title_zh: "二", title_en: "Two" },
              { id: "ch3", title_zh: "三", title_en: "Three" },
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
          promptTemplate: "Read {{title_zh}}",
          chapterConfig: {
            planningPrompt: "Plan JSON",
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
          preserveExisting: true,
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
              pdfProcessMode: "mineru",
              enabled: true,
              createdAt: "",
              updatedAt: "",
            } as ReturnType<typeof LLMEndpointManager.getEndpoint>)
          : undefined;
      LLMService.getEffectivePdfProcessMode = (ep) => {
        return ep?.pdfProcessMode === "mineru" ? "mineru" : "text";
      };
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
            preserveExisting: true,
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
      chapters: [{ id: "c1", title_zh: "一", title_en: "One" }],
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
        { id: "c1", title_zh: "引言", title_en: "Intro" },
        { id: "c2", title_zh: "方法", title_en: "Method" },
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
            promptTemplate: "Read {{title_zh}}",
            chapterConfig: {
              planningPrompt: "plan",
              maxChapters: 12,
              contextPolicy: "last_round",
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
      "template-fields-result-summary",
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
    expect(thrownMessage).to.include("template-error-missing-content-source");
  });
});
