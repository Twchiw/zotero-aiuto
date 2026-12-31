import { expect } from "chai";
import {
  AutoScanManager,
  isItemMatchingCollectionFilters,
  parseCollectionItemNotifyId,
  splitAutoRunTemplatesByAttachment,
} from "../src/modules/autoScanManager";
import { ContentExtractor } from "../src/modules/contentExtractor";
import {
  TaskQueueManager,
  type TemplatePipelineEntry,
} from "../src/modules/taskQueue";
import { TemplateStore } from "../src/modules/templates/templateStore";
import type { ProcessingTemplate } from "../src/modules/templates/types";
import {
  clearPluginCollectionAssignmentSuppression,
  type CollectionNode,
} from "../src/modules/zoteroItemTaxonomy";

function makeNode(
  id: number,
  name: string,
  parentId: number | null = null,
): CollectionNode {
  return {
    id,
    key: `K${id}`,
    name,
    parentId,
    libraryID: 1,
    depth: parentId ? 1 : 0,
    segments: [name],
    path: name,
  };
}

function makeTemplate(
  id: string,
  attachmentFulltext: boolean,
): ProcessingTemplate {
  return {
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
      attachmentFulltext,
    },
    skipRules: { enabled: false, logic: "OR", conditions: [] },
    steps: [
      {
        id: "s1",
        name: "S1",
        mode: "single",
        includeInMergedOutput: true,
        promptTemplate: "Run {{title}}",
      },
    ],
    finalActions: [],
  };
}

describe("AutoScanManager (Phase 4A)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let originalGetTemplate: typeof TemplateStore.getTemplate;
  let originalGetOrder: typeof TemplateStore.getAutoRunTemplateOrder;
  let originalGetInclude: typeof TemplateStore.getAutoScanIncludeCollections;
  let originalGetExclude: typeof TemplateStore.getAutoScanExcludeCollections;
  let originalHasUsable: typeof ContentExtractor.hasUsableAnalyzableAttachment;
  let originalGetQueue: typeof TaskQueueManager.getInstance;
  let items: Map<number, Zotero.Item>;
  let enqueued: Array<{
    itemId: number;
    entries: TemplatePipelineEntry[];
    pipelineRunId?: string;
    source?: string;
  }>;
  let hasAttachment: boolean;
  let templates: Map<string, ProcessingTemplate>;
  let includeCols: number[];
  let excludeCols: number[];

  beforeEach(function () {
    prevZotero = globals.Zotero;
    originalGetTemplate = TemplateStore.getTemplate;
    originalGetOrder = TemplateStore.getAutoRunTemplateOrder;
    originalGetInclude = TemplateStore.getAutoScanIncludeCollections;
    originalGetExclude = TemplateStore.getAutoScanExcludeCollections;
    originalHasUsable = ContentExtractor.hasUsableAnalyzableAttachment;
    originalGetQueue = TaskQueueManager.getInstance;

    items = new Map();
    enqueued = [];
    hasAttachment = false;
    includeCols = [];
    excludeCols = [];
    templates = new Map([
      ["tpl-meta", makeTemplate("tpl-meta", false)],
      ["tpl-summary", makeTemplate("tpl-summary", true)],
      ["tpl-post", makeTemplate("tpl-post", false)],
    ]);

    TemplateStore.getTemplate = (id: string) => templates.get(id) || null;
    TemplateStore.getAutoRunTemplateOrder = () => [
      { templateId: "tpl-meta", enabled: true },
      {
        templateId: "tpl-summary",
        enabled: true,
        dependsOnTemplateIds: ["tpl-meta"],
      },
      { templateId: "tpl-post", enabled: true },
    ];
    TemplateStore.getAutoScanIncludeCollections = () => includeCols;
    TemplateStore.getAutoScanExcludeCollections = () => excludeCols;
    ContentExtractor.hasUsableAnalyzableAttachment = async () => hasAttachment;
    TaskQueueManager.getInstance = () =>
      ({
        getAllTasks: () => [],
        finishPipeline: async () => {},
        addTemplatePipeline: async (
          item: Zotero.Item,
          entries: TemplatePipelineEntry[],
          opts?: { pipelineRunId?: string; source?: string },
        ) => {
          enqueued.push({
            itemId: item.id,
            entries,
            pipelineRunId: opts?.pipelineRunId,
            source: opts?.source,
          });
          return entries.map((e) => `${item.id}-${e.templateId}`);
        },
      }) as unknown as TaskQueueManager;

    globals.Zotero = {
      Prefs: { get: () => undefined, set() {}, clear() {} },
      Items: {
        getAsync: async (id: number) => items.get(id),
      },
      Collections: {
        getByLibrary: () => [
          { id: 10, key: "C10", name: "Parent", parentID: null, libraryID: 1 },
          { id: 11, key: "C11", name: "Child", parentID: 10, libraryID: 1 },
          {
            id: 20,
            key: "C20",
            name: "Excluded",
            parentID: null,
            libraryID: 1,
          },
          {
            id: 21,
            key: "C21",
            name: "ExcludedChild",
            parentID: 20,
            libraryID: 1,
          },
        ],
      },
    };
  });

  afterEach(function () {
    AutoScanManager.getInstance().stop();
    TemplateStore.getTemplate = originalGetTemplate;
    TemplateStore.getAutoRunTemplateOrder = originalGetOrder;
    TemplateStore.getAutoScanIncludeCollections = originalGetInclude;
    TemplateStore.getAutoScanExcludeCollections = originalGetExclude;
    ContentExtractor.hasUsableAnalyzableAttachment = originalHasUsable;
    TaskQueueManager.getInstance = originalGetQueue;
    globals.Zotero = prevZotero;
  });

  function createPaper(id: number, collectionIds: number[] = []): Zotero.Item {
    const item = {
      id,
      libraryID: 1,
      parentID: null,
      itemType: "journalArticle",
      isNote: () => false,
      isAttachment: () => false,
      getField: () => `Paper ${id}`,
      getCollections: () => collectionIds,
    } as unknown as Zotero.Item;
    items.set(id, item);
    return item;
  }

  function pauseAttachmentCheck() {
    let finish!: (ready: boolean) => void;
    const started = new Promise<void>((resolve) => {
      ContentExtractor.hasUsableAnalyzableAttachment = () =>
        new Promise<boolean>((complete) => {
          finish = complete;
          resolve();
        });
    });
    return { started, finish: (ready: boolean) => finish(ready) };
  }

  it("applies include/exclude collection filters with subcollections and exclude precedence", function () {
    const nodes = [
      makeNode(10, "IncludeRoot", null),
      makeNode(11, "IncludeChild", 10),
      makeNode(12, "ExcludedInsideInclude", 10),
      makeNode(20, "ExcludeRoot", null),
      makeNode(21, "ExcludeChild", 20),
    ];

    expect(isItemMatchingCollectionFilters([], nodes, [], [])).to.equal(true);
    expect(isItemMatchingCollectionFilters([], nodes, [10], [])).to.equal(
      false,
    );
    expect(isItemMatchingCollectionFilters([11], nodes, [10], [])).to.equal(
      true,
    );
    // Exclude wins over include
    expect(isItemMatchingCollectionFilters([12], nodes, [10], [12])).to.equal(
      false,
    );
    expect(
      isItemMatchingCollectionFilters([11, 21], nodes, [10], [20]),
    ).to.equal(false);
  });

  it("splits auto-run templates at the first attachmentFulltext template", function () {
    const plan = splitAutoRunTemplatesByAttachment([
      {
        entry: { templateId: "tpl-meta", enabled: true },
        template: makeTemplate("tpl-meta", false),
      },
      {
        entry: {
          templateId: "tpl-summary",
          enabled: true,
          dependsOnTemplateIds: ["tpl-meta"],
        },
        template: makeTemplate("tpl-summary", true),
      },
      {
        entry: { templateId: "tpl-post", enabled: true },
        template: makeTemplate("tpl-post", false),
      },
    ]);

    expect(plan.immediatePrefix.map((x) => x.template.id)).to.deep.equal([
      "tpl-meta",
    ]);
    expect(plan.attachmentSuffix.map((x) => x.template.id)).to.deep.equal([
      "tpl-summary",
      "tpl-post",
    ]);
    expect(plan.attachmentSuffix[0].entry.dependsOnTemplateIds).to.deep.equal([
      "tpl-meta",
    ]);
  });

  it("parses collection-item notifier IDs", function () {
    expect(parseCollectionItemNotifyId("12-345")).to.equal(345);
    expect(parseCollectionItemNotifyId("bad")).to.equal(null);
  });

  it("avoids attachment retries when every template already has its output", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    createPaper(1, [11]);
    for (const template of templates.values()) {
      template.finalActions = [
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "title",
          contentSource: "merged",
          writeMode: "fillEmpty",
        },
      ];
    }
    await scanner.handleCandidateItem(1);
    expect(enqueued).to.have.length(0);
    expect(scanner.getPendingParentIds()).to.deep.equal([]);
  });

  it("does not wait for a PDF when the library-derived output is already present", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    createPaper(1);
    TemplateStore.getAutoRunTemplateOrder = () => [
      { templateId: "tpl-summary", enabled: true },
    ];
    const template = templates.get("tpl-summary")!;
    template.inputs.libraryAllTags = true;
    template.finalActions = [
      {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "{{allTags}}.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ];
    const originalIO = globals.IOUtils;
    globals.Zotero = {
      ...Zotero,
      Tags: { getAll: async () => [{ tag: "design", type: 0 }] },
    };
    globals.IOUtils = {
      exists: async (path: string) => path === "/vault/design.md",
      stat: async () => ({ size: 10 }),
    };
    try {
      await scanner.handleCandidateItem(1);
      expect(scanner.getPendingParentIds()).to.deep.equal([]);
      expect(enqueued).to.have.length(0);
    } finally {
      globals.IOUtils = originalIO;
    }
  });

  for (const strict of [true, false]) {
    it(`rechecks completed fulltext without PDF (strict dependencies: ${strict})`, async function () {
      const scanner = AutoScanManager.getInstance();
      scanner.stop();
      const order = [
        { templateId: "tpl-summary", enabled: true },
        {
          templateId: "tpl-post",
          enabled: true,
          ...(strict ? { dependsOnTemplateIds: ["tpl-summary"] } : {}),
        },
      ];
      TemplateStore.getAutoRunTemplateOrder = () => order;
      createPaper(1);
      createPaper(2);
      await scanner.handleCandidateItem(1);
      expect(scanner.getPendingParentIds()).to.deep.equal([1]);
      templates.get("tpl-summary")!.finalActions = [
        {
          type: "writeField",
          targetType: "standardField",
          fieldName: "title",
          contentSource: "merged",
          writeMode: "fillEmpty",
        },
      ];
      await scanner.handleCandidateItem(2);
      await scanner.handleCandidateItem(1);
      expect(scanner.getPendingParentIds()).to.deep.equal([]);
      expect(enqueued.map((run) => run.itemId)).to.deep.equal([2, 1]);
      for (const run of enqueued) {
        expect(run.entries).to.deep.equal(
          order.map(({ enabled, ...entry }) => entry),
        );
      }
    });
  }

  it("immediately enqueues metadata-only prefix and waits for attachment for remaining suffix", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    createPaper(1, [11]);
    includeCols = [10];

    await scanner.handleCandidateItem(1);
    expect(enqueued).to.have.length(1);
    expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
      "tpl-meta",
    ]);
    expect(enqueued[0].source).to.equal("auto");
    expect(scanner.getPendingParentIds()).to.deep.equal([1]);

    // Simulate attachment becoming ready
    hasAttachment = true;
    await scanner.handleCandidateItem(1);
    expect(enqueued).to.have.length(2);
    expect(enqueued[1].entries.map((e) => e.templateId)).to.deep.equal([
      "tpl-summary",
      "tpl-post",
    ]);
    expect(enqueued[1].entries[0].dependsOnTemplateIds).to.deep.equal([
      "tpl-meta",
    ]);
    expect(enqueued[1].pipelineRunId).to.equal(enqueued[0].pipelineRunId);
    expect(scanner.getPendingParentIds()).to.deep.equal([]);
  });

  it("enqueues the entire chain in one pipelineRunId when attachment is already ready", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    hasAttachment = true;
    createPaper(2, [10]);
    includeCols = [10];

    await scanner.handleCandidateItem(2);
    expect(enqueued).to.have.length(1);
    expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
      "tpl-meta",
      "tpl-summary",
      "tpl-post",
    ]);
    expect(scanner.getPendingParentIds()).to.deep.equal([]);
  });

  it("skips items in excluded collections even if matched by whitelist", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    createPaper(3, [11, 21]);
    includeCols = [10];
    excludeCols = [20];

    await scanner.handleCandidateItem(3);
    expect(enqueued).to.have.length(0);
    expect(scanner.getPendingParentIds()).to.deep.equal([]);
  });

  it("ignores plugin-initiated collection-item notifications and deleted/non-regular items", async function () {
    clearPluginCollectionAssignmentSuppression();
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    const paper = createPaper(4, [10]);
    includeCols = [10];

    // Suppress collection-item events as assignItemToCollections does
    scanner.suppressCollectionItemEvents(paper.id, 5000);
    let scheduled = false;
    const origSchedule = (
      scanner as unknown as { scheduleDebouncedCheck: (id: number) => void }
    ).scheduleDebouncedCheck;
    (
      scanner as unknown as { scheduleDebouncedCheck: (id: number) => void }
    ).scheduleDebouncedCheck = () => {
      scheduled = true;
    };
    const prevPrefsGet = (
      globals.Zotero as { Prefs: { get: (k: string) => unknown } }
    ).Prefs.get;
    (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get =
      () => true;

    try {
      await (
        scanner as unknown as {
          handleNotify: (
            event: string,
            type: string,
            ids: Array<string | number>,
            extra: unknown,
          ) => Promise<void>;
        }
      ).handleNotify("add", "collection-item", ["10-4"], {});
      expect(scheduled).to.equal(false);

      clearPluginCollectionAssignmentSuppression();
      await (
        scanner as unknown as {
          handleNotify: (
            event: string,
            type: string,
            ids: Array<string | number>,
            extra: unknown,
          ) => Promise<void>;
        }
      ).handleNotify("add", "collection-item", ["10-4"], {});
      expect(scheduled).to.equal(true);
    } finally {
      (
        scanner as unknown as { scheduleDebouncedCheck: (id: number) => void }
      ).scheduleDebouncedCheck = origSchedule;
      (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get =
        prevPrefsGet;
      clearPluginCollectionAssignmentSuppression();
    }

    // Deleted or non-regular items are skipped cleanly
    const deletedPaper = {
      id: 5,
      libraryID: 1,
      parentID: null,
      deleted: true,
      isRegularItem: () => true,
      isNote: () => false,
      isAttachment: () => false,
      getField: () => "Deleted Paper",
      getCollections: () => [10],
    } as unknown as Zotero.Item;
    items.set(5, deletedPaper);
    await scanner.handleCandidateItem(5);
    expect(enqueued).to.have.length(0);
  });

  it("waits briefly for PDF when cache optimization is enabled and prefix shares endpoint with fulltext suffix", async function () {
    const prevPrefsGet = (
      globals.Zotero as { Prefs: { get: (k: string) => unknown } }
    ).Prefs.get;
    (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get = (
      key: string,
    ) => (key.endsWith(".enablePromptCacheOptimization") ? true : undefined);

    const scanner = AutoScanManager.getInstance();
    const scannerInternals = scanner as unknown as { pdfGraceDelayMs: number };
    const prevGrace = scannerInternals.pdfGraceDelayMs;
    const handleCandidate = scanner.handleCandidateItem;
    scannerInternals.pdfGraceDelayMs = 80;
    scanner.stop();
    try {
      // Case A: PDF arrives within grace window -> whole chain merged in one pipelineRunId
      createPaper(10, [10]);
      includeCols = [10];
      await scanner.handleCandidateItem(10);
      expect(enqueued).to.have.length(0);
      hasAttachment = true;
      await scanner.handleCandidateItem(10);
      expect(enqueued).to.have.length(1);
      expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
        "tpl-meta",
        "tpl-summary",
        "tpl-post",
      ]);

      // Case B: grace window times out without PDF -> falls back to immediate prefix + pendingParents
      hasAttachment = false;
      enqueued = [];
      createPaper(11, [10]);
      await scanner.handleCandidateItem(11);
      expect(enqueued).to.have.length(0);
      // The timer starts a second async check. Wait for it to register
      // the pending suffix as well as enqueueing the prefix.
      await new Promise<void>((resolve) => {
        scanner.handleCandidateItem = (id) => {
          const check = handleCandidate.call(scanner, id);
          resolve(check);
          return check;
        };
      });
      scanner.handleCandidateItem = handleCandidate;
      expect(enqueued).to.have.length(1);
      expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
        "tpl-meta",
      ]);
      expect(scanner.getPendingParentIds()).to.deep.equal([11]);

      // Case C: different explicit endpoints -> splits immediately without waiting
      enqueued = [];
      templates.set("tpl-meta", {
        ...makeTemplate("tpl-meta", false),
        endpointId: "ep-1",
      });
      templates.set("tpl-summary", {
        ...makeTemplate("tpl-summary", true),
        endpointId: "ep-2",
      });
      createPaper(12, [10]);
      await scanner.handleCandidateItem(12);
      expect(enqueued).to.have.length(1);
      expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
        "tpl-meta",
      ]);
      expect(scanner.getPendingParentIds()).to.include(12);
    } finally {
      scanner.handleCandidateItem = handleCandidate;
      scannerInternals.pdfGraceDelayMs = prevGrace;
      (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get =
        prevPrefsGet;
    }
  });

  it("matches global-route prefix with explicit endpoint suffix via previewDefaultEndpointId without advancing roundRobin cursor (P1-4)", async function () {
    const prefsMap = new Map<string, unknown>([
      ["extensions.zotero.zotero-aiuto.enablePromptCacheOptimization", true],
      ["extensions.zotero.zotero-aiuto.llmRoutingStrategy", "roundRobin"],
      ["extensions.zotero.zotero-aiuto.llmRoundRobinCursor", "ep-a"],
      [
        "extensions.zotero.zotero-aiuto.llmEndpoints",
        JSON.stringify([
          {
            id: "ep-a",
            name: "EP A",
            providerType: "openai-compat",
            apiUrl: "https://a.example/v1/chat/completions",
            apiKey: "ka",
            model: "ma",
            enabled: true,
          },
          {
            id: "ep-b",
            name: "EP B",
            providerType: "openai-compat",
            apiUrl: "https://b.example/v1/chat/completions",
            apiKey: "kb",
            model: "mb",
            enabled: true,
          },
        ]),
      ],
    ]);
    const prevPrefs = (globals.Zotero as { Prefs: unknown }).Prefs;
    (globals.Zotero as { Prefs: unknown }).Prefs = {
      get: (k: string) => prefsMap.get(k),
      set: (k: string, v: unknown) => prefsMap.set(k, v),
      clear: (k: string) => prefsMap.delete(k),
    };
    const scanner = AutoScanManager.getInstance();
    const scannerInternals = scanner as unknown as { pdfGraceDelayMs: number };
    const prevGrace = scannerInternals.pdfGraceDelayMs;
    scannerInternals.pdfGraceDelayMs = 200;
    scanner.stop();
    try {
      templates.set("tpl-meta", makeTemplate("tpl-meta", false));
      templates.set("tpl-summary", {
        ...makeTemplate("tpl-summary", true),
        endpointId: "ep-a",
      });
      createPaper(30, [10]);
      includeCols = [10];
      await scanner.handleCandidateItem(30);
      // Should wait for PDF grace period because global route previews ep-a matching tpl-summary
      expect(enqueued).to.have.length(0);
      // Must NOT advance roundRobin cursor
      expect(
        prefsMap.get("extensions.zotero.zotero-aiuto.llmRoundRobinCursor"),
      ).to.equal("ep-a");
    } finally {
      scanner.stop();
      scannerInternals.pdfGraceDelayMs = prevGrace;
      (globals.Zotero as { Prefs: unknown }).Prefs = prevPrefs;
    }
  });

  it("does not enqueue when stop() is called during in-flight async attachment check and clears state on empty template list (P1-9)", async function () {
    const prevPrefsGet = (
      globals.Zotero as { Prefs: { get: (k: string) => unknown } }
    ).Prefs.get;
    (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get = (
      key: string,
    ) => (key.endsWith(".enablePromptCacheOptimization") ? true : undefined);

    const scanner = AutoScanManager.getInstance();
    const scannerInternals = scanner as unknown as {
      pdfGraceDelayMs: number;
      pdfGraceTimers: Map<number, number>;
      graceExpiredItems: Set<number>;
    };
    const prevGrace = scannerInternals.pdfGraceDelayMs;
    scannerInternals.pdfGraceDelayMs = 20;
    scanner.stop();
    try {
      // Case 1: stop() during in-flight async hasUsableAnalyzableAttachment must prevent enqueue
      const check = pauseAttachmentCheck();

      createPaper(40, [10]);
      includeCols = [10];
      const pending = scanner.handleCandidateItem(40);
      await check.started;
      scanner.stop();
      check.finish(true);
      await pending;
      expect(enqueued).to.have.length(0);
      expect(scanner.getPendingParentIds()).to.deep.equal([]);

      // Case 2: empty resolved template list clears graceExpiredItems and pdfGraceTimers
      scannerInternals.graceExpiredItems.add(41);
      scannerInternals.pdfGraceTimers.set(
        41,
        globalThis.setTimeout(() => {}, 1000) as unknown as number,
      );
      TemplateStore.getAutoRunTemplateOrder = () => [];
      createPaper(41, [10]);
      await scanner.handleCandidateItem(41);
      expect(scannerInternals.graceExpiredItems.has(41)).to.equal(false);
      expect(scannerInternals.pdfGraceTimers.has(41)).to.equal(false);
    } finally {
      scanner.stop();
      scannerInternals.pdfGraceDelayMs = prevGrace;
      (globals.Zotero as { Prefs: { get: (k: string) => unknown } }).Prefs.get =
        prevPrefsGet;
    }
  });

  it("re-reads enabled auto-run templates before enqueueing pending attachment suffix (P1-9)", async function () {
    const scanner = AutoScanManager.getInstance();
    scanner.stop();
    try {
      // Case 1: enters pendingParents, then user clears autoRunTemplateOrder -> attachment ready -> must NOT enqueue
      enqueued = [];
      hasAttachment = false;
      includeCols = [10];
      createPaper(50, [10]);
      await scanner.handleCandidateItem(50);
      expect(enqueued).to.have.length(1);
      expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
        "tpl-meta",
      ]);
      expect(scanner.getPendingParentIds()).to.include(50);

      enqueued = [];
      TemplateStore.getAutoRunTemplateOrder = () => [];
      hasAttachment = true;
      await scanner.handleCandidateItem(50);
      expect(enqueued).to.have.length(0);
      expect(scanner.getPendingParentIds()).to.not.include(50);

      // Case 2: enters pendingParents with [tpl-summary, tpl-post], user disables tpl-summary -> only tpl-post enqueues
      enqueued = [];
      hasAttachment = false;
      TemplateStore.getAutoRunTemplateOrder = () => [
        { templateId: "tpl-meta", enabled: true },
        { templateId: "tpl-summary", enabled: true },
        { templateId: "tpl-post", enabled: true },
      ];
      createPaper(51, [10]);
      await scanner.handleCandidateItem(51);
      expect(scanner.getPendingParentIds()).to.include(51);

      enqueued = [];
      TemplateStore.getAutoRunTemplateOrder = () => [
        { templateId: "tpl-meta", enabled: true },
        { templateId: "tpl-summary", enabled: false },
        { templateId: "tpl-post", enabled: true },
      ];
      hasAttachment = true;
      await scanner.handleCandidateItem(51);
      expect(enqueued).to.have.length(1);
      expect(enqueued[0].entries.map((e) => e.templateId)).to.deep.equal([
        "tpl-post",
      ]);

      // Case 3: user clears autoRunTemplateOrder while initial handleCandidateItem awaits attachment check
      enqueued = [];
      includeCols = [10];
      TemplateStore.getAutoRunTemplateOrder = () => [
        { templateId: "tpl-meta", enabled: true },
        { templateId: "tpl-summary", enabled: true },
        { templateId: "tpl-post", enabled: true },
      ];
      const check = pauseAttachmentCheck();
      createPaper(52, [10]);
      const pendingInitial = scanner.handleCandidateItem(52);
      await check.started;
      TemplateStore.getAutoRunTemplateOrder = () => [];
      check.finish(true);
      await pendingInitial;
      expect(enqueued).to.have.length(0);
      expect(scanner.getPendingParentIds()).to.not.include(52);

      // Case 4 (Wave 11 P2-1): itemCheckGenerations releases completed check tokens instead of growing unboundedly
      const scannerInternals = scanner as unknown as {
        itemCheckGenerations: Map<number, number>;
      };
      TemplateStore.getAutoRunTemplateOrder = () => [];
      for (let i = 1000; i < 1200; i++) {
        createPaper(i, [10]);
        await scanner.handleCandidateItem(i);
      }
      expect(scannerInternals.itemCheckGenerations.size).to.equal(0);
    } finally {
      scanner.stop();
    }
  });
});
