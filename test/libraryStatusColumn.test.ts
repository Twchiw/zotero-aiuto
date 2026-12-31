import { expect } from "chai";
import {
  OVERALL_STATUS_COLUMN_DATA_KEY,
  getRegisteredTemplateStatusColumnKeys,
  getTemplateStatusColumnDataKey,
  isAiStatusTrackedNote,
  isTemplateTask,
  registerLibraryStatusColumn,
  resolveOverallStatusFromTemplates,
  resolveTemplateStatusFromTasks,
  shouldRefreshParentForChildItem,
  syncTemplateStatusColumns,
  unregisterLibraryStatusColumn,
  type StatusTaskLike,
} from "../src/modules/libraryStatusColumn";
import { TaskStatus } from "../src/modules/taskQueue";
import { TemplateStore } from "../src/modules/templates/templateStore";
import type { ProcessingTemplate } from "../src/modules/templates/types";

function makeTemplate(
  id: string,
  name: string,
  overrides: Partial<ProcessingTemplate> = {},
): ProcessingTemplate {
  return {
    id,
    name,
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
        name: "Step 1",
        mode: "single",
        includeInMergedOutput: true,
        promptTemplate: "Run {{title}}",
      },
    ],
    finalActions: [
      {
        type: "writeNote",
        titleTemplate: `[${name}] {{title}}`,
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ],
    registerStatusColumn: true,
    ...overrides,
  };
}

function makeTask(
  status: TaskStatus,
  options: Partial<StatusTaskLike> = {},
): StatusTaskLike {
  return {
    id:
      options.id ||
      `task-${options.itemId || 1}-${options.templateId || "x"}-${status}`,
    itemId: options.itemId || 1,
    status,
    progress: options.progress ?? 0,
    createdAt: options.createdAt || new Date("2026-01-01T00:00:00Z"),
    completedAt: options.completedAt,
    error: options.error,
    taskType: options.taskType,
    templateId: options.templateId,
    templateName: options.templateName,
    skipReason: options.skipReason,
    blockedByTemplateIds: options.blockedByTemplateIds,
  };
}

describe("library status column (Phase 4A)", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  let prevZotero: unknown;
  let prevAddon: unknown;
  let registeredCols: Map<
    string,
    {
      dataKey: string;
      label: string;
      hidden?: boolean;
      showInColumnPicker?: boolean;
    }
  >;
  let unregisteredLog: string[];
  let registeredLog: string[];
  let originalListTemplates: typeof TemplateStore.listTemplates;

  beforeEach(function () {
    prevZotero = globals.Zotero;
    prevAddon = globals.addon;
    registeredCols = new Map();
    unregisteredLog = [];
    registeredLog = [];
    originalListTemplates = TemplateStore.listTemplates;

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

    globals.Zotero = {
      Prefs: { get: () => undefined, set() {}, clear() {} },
      ItemTreeManager: {
        registerColumn(col: { dataKey: string; label: string }) {
          registeredCols.set(col.dataKey, col);
          registeredLog.push(col.dataKey);
          return col.dataKey;
        },
        unregisterColumn(dataKey: string) {
          registeredCols.delete(dataKey);
          unregisteredLog.push(dataKey);
          return true;
        },
      },
      Notifier: {
        registerObserver: () => "obs-1",
        unregisterObserver() {},
        trigger: async () => {},
      },
      getZoteroPanes: () => [],
    };
  });

  afterEach(function () {
    unregisterLibraryStatusColumn();
    TemplateStore.listTemplates = originalListTemplates;
    globals.Zotero = prevZotero;
    globals.addon = prevAddon;
  });

  it("matches tasks by their template ID", function () {
    expect(
      isTemplateTask(
        makeTask(TaskStatus.PENDING, {
          taskType: "template",
          templateId: "custom-a",
        }),
        "custom-a",
      ),
    ).to.equal(true);
    expect(
      isTemplateTask(
        makeTask(TaskStatus.PENDING, {
          taskType: "template",
          templateId: "custom-b",
        }),
        "custom-a",
      ),
    ).to.equal(false);
  });

  it("resolves single template status with queue priority over artifacts", function () {
    const tpl = makeTemplate("tpl-a", "Summary");

    expect(resolveTemplateStatusFromTasks([], tpl, false).status).to.equal(
      "idle",
    );
    expect(resolveTemplateStatusFromTasks([], tpl, true).status).to.equal(
      "completed",
    );

    const processing = resolveTemplateStatusFromTasks(
      [
        makeTask(TaskStatus.PROCESSING, {
          taskType: "template",
          templateId: "tpl-a",
          progress: 55,
        }),
      ],
      tpl,
      true,
    );
    expect(processing.status).to.equal("processing");
    expect(processing.progress).to.equal(55);

    const queued = resolveTemplateStatusFromTasks(
      [
        makeTask(TaskStatus.PRIORITY, {
          taskType: "template",
          templateId: "tpl-a",
        }),
      ],
      tpl,
      false,
    );
    expect(queued.status).to.equal("queued");

    const failed = resolveTemplateStatusFromTasks(
      [
        makeTask(TaskStatus.FAILED, {
          taskType: "template",
          templateId: "tpl-a",
          error: "boom",
        }),
      ],
      tpl,
      true,
    );
    expect(failed.status).to.equal("failed");

    const blocked = resolveTemplateStatusFromTasks(
      [
        makeTask(TaskStatus.BLOCKED, {
          taskType: "template",
          templateId: "tpl-a",
          blockedByTemplateIds: ["tpl-0"],
        }),
      ],
      tpl,
      false,
    );
    expect(blocked.status).to.equal("blocked");
    expect(blocked.tooltip).to.contain("tpl-0");

    const skipped = resolveTemplateStatusFromTasks(
      [
        makeTask(TaskStatus.SKIPPED, {
          taskType: "template",
          templateId: "tpl-a",
          skipReason: "already done",
        }),
      ],
      tpl,
      false,
    );
    expect(skipped.status).to.equal("skipped");
    expect(skipped.tooltip).to.contain("already done");
  });

  it("does not treat stale completed writeNote tasks as completed without artifact", function () {
    const noteTpl = makeTemplate("tpl-note", "NoteTpl");
    expect(
      resolveTemplateStatusFromTasks(
        [
          makeTask(TaskStatus.COMPLETED, {
            taskType: "template",
            templateId: "tpl-note",
          }),
        ],
        noteTpl,
        false,
      ).status,
    ).to.equal("idle");

    const tagOnlyTpl = makeTemplate("tpl-tag", "TagTpl", {
      finalActions: [
        {
          type: "addTags",
          sourceStepId: "s1",
          allowCreateNew: false,
          writeMode: "append",
        },
      ],
    });
    expect(
      resolveTemplateStatusFromTasks(
        [
          makeTask(TaskStatus.COMPLETED, {
            taskType: "template",
            templateId: "tpl-tag",
          }),
        ],
        tagOnlyTpl,
        false,
      ).status,
    ).to.equal("idle");
  });

  it("does not count a custom skip or a stale task as a completed result", function () {
    const template = makeTemplate("tpl", "Summary");
    const skipped = { complete: false, shouldSkip: true, reason: "tag" };
    const status = resolveOverallStatusFromTemplates([], [template], {
      tpl: skipped,
    });
    expect(status.status).to.equal("skipped");
    expect(status.completedCount).to.equal(0);
    expect(
      resolveTemplateStatusFromTasks(
        [
          makeTask(TaskStatus.SKIPPED, {
            templateId: "tpl",
            taskType: "template",
          }),
        ],
        template,
        { complete: false, shouldSkip: false },
      ).status,
    ).to.equal("idle");
  });

  it("aggregates overall status and tooltip across enabled templates", function () {
    const t1 = makeTemplate("t1", "T1");
    const t2 = makeTemplate("t2", "T2");
    const t3 = makeTemplate("t3", "T3");

    const partial = resolveOverallStatusFromTemplates([], [t1, t2, t3], {
      t1: true,
      t2: false,
      t3: false,
    });
    expect(partial.status).to.equal("partial");
    expect(partial.completedCount).to.equal(1);
    expect(partial.totalCount).to.equal(3);
    expect(partial.progress).to.equal(33);
    expect(partial.tooltip).to.contain("1");
    expect(partial.tooltip).to.contain("T1");
    expect(partial.tooltip).to.contain("T2");
    expect(partial.tooltip).to.contain("T3");

    const allDone = resolveOverallStatusFromTemplates([], [t1, t2], {
      t1: true,
      t2: true,
    });
    expect(allDone.status).to.equal("completed");
    expect(allDone.progress).to.equal(100);

    const hasProcessing = resolveOverallStatusFromTemplates(
      [
        makeTask(TaskStatus.PROCESSING, {
          taskType: "template",
          templateId: "t2",
          progress: 42,
        }),
      ],
      [t1, t2],
      { t1: true, t2: false },
    );
    expect(hasProcessing.status).to.equal("processing");
    expect(hasProcessing.progress).to.equal(42);

    const hasFailed = resolveOverallStatusFromTemplates(
      [
        makeTask(TaskStatus.FAILED, {
          taskType: "template",
          templateId: "t2",
          error: "timeout",
        }),
      ],
      [t1, t2],
      { t1: true, t2: false },
    );
    expect(hasFailed.status).to.equal("failed");
  });

  it("tracks AI-Template note tags only", function () {
    expect(isAiStatusTrackedNote([], "<p>plain</p>")).to.equal(false);
    expect(
      isAiStatusTrackedNote([{ tag: "AI-Template:custom-1" }], "<p>ok</p>"),
    ).to.equal(true);
    expect(
      isAiStatusTrackedNote([{ tag: "AI-Generated" }], "<p>summary</p>"),
    ).to.equal(false);
    expect(
      isAiStatusTrackedNote([{ tag: "AI-Summary" }], "<p>summary</p>"),
    ).to.equal(false);
    expect(
      isAiStatusTrackedNote([{ tag: "AI-DeepRead" }], "<p>deep</p>"),
    ).to.equal(false);
  });

  it("shares collection trees across rows and columns until the hierarchy changes", async function () {
    const template = makeTemplate("tpl-root", "Root", {
      runStrategy: "custom",
      skipRules: {
        enabled: true,
        logic: "OR",
        conditions: [
          { enabled: true, type: "inTargetCollections", rootCollectionId: 10 },
        ],
      },
    });
    const originalSnapshot = TemplateStore.listTemplatesSnapshot;
    TemplateStore.listTemplates = () => [template];
    TemplateStore.listTemplatesSnapshot = () => [template];
    const reads: number[] = [];
    let parentID: number | null = 10;
    type Observer = Parameters<typeof Zotero.Notifier.registerObserver>[0];
    let notify!: Observer["notify"];
    globals.Zotero = {
      ...Zotero,
      Notifier: {
        ...Zotero.Notifier,
        registerObserver(observer: Observer, types: string[]) {
          if (types.includes("collection")) notify = observer.notify;
          return "obs-1";
        },
      },
      Collections: {
        getByLibrary(libraryID: number) {
          reads.push(libraryID);
          return [
            { id: 10, key: "C10", name: "Root", libraryID, parentID: null },
            { id: 11, key: "C11", name: "Child", libraryID, parentID },
          ];
        },
      },
    };
    try {
      registerLibraryStatusColumn();
      const keys = [
        OVERALL_STATUS_COLUMN_DATA_KEY,
        getTemplateStatusColumnDataKey(template.id),
      ];
      const read = (id: number, libraryID: number) =>
        keys.map((key) => {
          const column = registeredCols.get(key) as unknown as {
            dataProvider: (item: Zotero.Item) => string;
          };
          const item = {
            id,
            libraryID,
            isRegularItem: () => true,
            getCollections: () => [11],
          } as unknown as Zotero.Item;
          return JSON.parse(column.dataProvider(item)).status;
        });
      for (const id of [1, 2, 3, 4])
        expect(read(id, 1)).to.deep.equal(["skipped", "skipped"]);
      read(5, 2);
      expect(reads).to.deep.equal([1, 2]);
      parentID = null;
      await notify("move", "collection", [11], {});
      expect(read(1, 1)).to.deep.equal(["idle", "idle"]);
      expect(reads).to.deep.equal([1, 2, 1]);
    } finally {
      TemplateStore.listTemplatesSnapshot = originalSnapshot;
    }
  });

  it("shares one Markdown read between columns and ignores stale asynchronous checks", async function () {
    const template = makeTemplate("tpl-md", "MD", {
      finalActions: [
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "/folder",
          fileNameTemplate: "old.md",
          contentSource: "merged",
          writeMode: "overwrite",
        },
      ],
    });
    const originalSnapshot = TemplateStore.listTemplatesSnapshot;
    const previousIO = globals.IOUtils;
    const pending: Array<(value: boolean) => void> = [];
    globals.IOUtils = {
      exists: () => new Promise<boolean>((resolve) => pending.push(resolve)),
      stat: async () => ({ size: 8 }),
    };
    TemplateStore.listTemplates = () => [template];
    TemplateStore.listTemplatesSnapshot = () => [template];
    try {
      registerLibraryStatusColumn();
      const item = {
        id: 1,
        isRegularItem: () => true,
        getField: () => "Paper",
      } as unknown as Zotero.Item;
      const read = (key: string) => {
        const column = registeredCols.get(key) as unknown as {
          dataProvider: (item: Zotero.Item) => string;
        };
        return JSON.parse(column.dataProvider(item)).status;
      };
      const key = getTemplateStatusColumnDataKey(template.id);
      expect(read(key)).to.equal("idle");
      expect(read(OVERALL_STATUS_COLUMN_DATA_KEY)).to.equal("idle");
      expect(pending).to.have.lengthOf(1);
      template.finalActions[0] = {
        ...template.finalActions[0],
        fileNameTemplate: "new.md",
      } as ProcessingTemplate["finalActions"][number];
      syncTemplateStatusColumns();
      expect(read(key)).to.equal("idle");
      expect(pending).to.have.lengthOf(2);
      pending[1](true);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(read(key)).to.equal("completed");
      pending[0](false);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(read(key)).to.equal("completed");
      expect(pending).to.have.lengthOf(2);
    } finally {
      TemplateStore.listTemplatesSnapshot = originalSnapshot;
      globals.IOUtils = previousIO;
    }
  });

  it("registers columns without setting their visibility and dynamically diffs template columns", function () {
    let templates: ProcessingTemplate[] = [
      makeTemplate("tpl-a", "Alpha", { registerStatusColumn: true }),
      makeTemplate("tpl-b", "Beta", { registerStatusColumn: false }),
      makeTemplate("tpl-c", "Gamma", {
        enabled: false,
        registerStatusColumn: true,
      }),
    ];
    TemplateStore.listTemplates = () => templates;

    registerLibraryStatusColumn();
    const overallColumn = registeredCols.get(OVERALL_STATUS_COLUMN_DATA_KEY);
    const templateColumn = registeredCols.get(
      getTemplateStatusColumnDataKey("tpl-a"),
    );
    expect(overallColumn?.showInColumnPicker).to.equal(true);
    expect(templateColumn?.showInColumnPicker).to.equal(true);
    expect(Object.hasOwn(overallColumn || {}, "hidden")).to.equal(false);
    expect(Object.hasOwn(templateColumn || {}, "hidden")).to.equal(false);
    expect(getRegisteredTemplateStatusColumnKeys()).to.deep.equal([
      getTemplateStatusColumnDataKey("tpl-a"),
    ]);

    // Toggle tpl-b on, rename tpl-a, enable tpl-c
    templates = [
      makeTemplate("tpl-a", "Alpha Renamed", { registerStatusColumn: true }),
      makeTemplate("tpl-b", "Beta", { registerStatusColumn: true }),
      makeTemplate("tpl-c", "Gamma", {
        enabled: true,
        registerStatusColumn: true,
      }),
    ];
    const diff1 = syncTemplateStatusColumns();
    expect(diff1.unregistered).to.deep.equal([
      getTemplateStatusColumnDataKey("tpl-a"),
    ]);
    expect(diff1.registered).to.have.members([
      getTemplateStatusColumnDataKey("tpl-a"),
      getTemplateStatusColumnDataKey("tpl-b"),
      getTemplateStatusColumnDataKey("tpl-c"),
    ]);
    expect(
      registeredCols.get(getTemplateStatusColumnDataKey("tpl-a"))?.label,
    ).to.equal("Alpha Renamed");

    // Unchanged call performs no churn
    const diff2 = syncTemplateStatusColumns();
    expect(diff2.registered).to.deep.equal([]);
    expect(diff2.unregistered).to.deep.equal([]);

    // Disable tpl-b column
    templates = [
      makeTemplate("tpl-a", "Alpha Renamed", { registerStatusColumn: true }),
    ];
    const diff3 = syncTemplateStatusColumns();
    expect(diff3.unregistered).to.have.members([
      getTemplateStatusColumnDataKey("tpl-b"),
      getTemplateStatusColumnDataKey("tpl-c"),
    ]);

    // Shutdown cleans everything
    unregisterLibraryStatusColumn();
    expect(registeredCols.size).to.equal(0);
    expect(unregisteredLog).to.include(OVERALL_STATUS_COLUMN_DATA_KEY);
  });

  it("never rewrites saved column visibility on startup, rename, or re-enable", function () {
    const key = getTemplateStatusColumnDataKey("tpl-a");
    const template = makeTemplate("tpl-a", "Alpha");
    TemplateStore.listTemplates = () => [template];
    let prefs = {
      [key]: { hidden: true, width: 98, ordinal: 4 },
      title: { hidden: false, width: 230, ordinal: 0 },
    };
    let writes = 0;
    Object.assign(globals.Zotero as object, {
      getZoteroPanes: () => [
        {
          itemsView: {
            _getColumnPrefs: () => prefs,
            _storeColumnPrefs: (next: typeof prefs) => {
              prefs = next;
              writes++;
            },
          },
        },
      ],
    });

    registerLibraryStatusColumn();
    expect(prefs[key].hidden).to.equal(true);
    expect(writes).to.equal(0);

    template.name = "Renamed";
    syncTemplateStatusColumns();
    expect(prefs[key].hidden).to.equal(true);
    expect(writes).to.equal(0);

    template.registerStatusColumn = false;
    syncTemplateStatusColumns();
    template.registerStatusColumn = true;
    syncTemplateStatusColumns();
    syncTemplateStatusColumns();
    expect(writes).to.equal(0);
    expect(prefs[key]).to.deep.equal({ hidden: true, width: 98, ordinal: 4 });
    expect(prefs.title).to.deep.equal({
      hidden: false,
      width: 230,
      ordinal: 0,
    });
  });

  it("handles pluginID-prefixed registerColumn return values without unregister/re-register churn", function () {
    const prefixedCols = new Map<string, { dataKey: string; label: string }>();
    const regCalls: string[] = [];
    const unregCalls: string[] = [];
    (
      globals.Zotero as {
        ItemTreeManager: {
          registerColumn: (col: {
            dataKey: string;
            label: string;
            pluginID?: string;
          }) => string;
          unregisterColumn: (dataKey: string) => boolean;
        };
      }
    ).ItemTreeManager = {
      registerColumn(col) {
        const prefixed = col.pluginID
          ? `${col.pluginID}-${col.dataKey}`
          : col.dataKey;
        prefixedCols.set(prefixed, { dataKey: prefixed, label: col.label });
        regCalls.push(prefixed);
        return prefixed;
      },
      unregisterColumn(dataKey) {
        prefixedCols.delete(dataKey);
        unregCalls.push(dataKey);
        return true;
      },
    };

    let templates: ProcessingTemplate[] = [
      makeTemplate("tpl-p", "Prefixed", { registerStatusColumn: true }),
    ];
    TemplateStore.listTemplates = () => templates;

    const first = syncTemplateStatusColumns();
    expect(first.registered).to.have.lengthOf(1);
    expect(first.registered[0]).to.include(
      getTemplateStatusColumnDataKey("tpl-p"),
    );
    expect(first.unregistered).to.deep.equal([]);

    // Second sync with unchanged templates must cause zero churn!
    const second = syncTemplateStatusColumns();
    expect(second.registered).to.deep.equal([]);
    expect(second.unregistered).to.deep.equal([]);
    expect(regCalls).to.have.lengthOf(1);
    expect(unregCalls).to.have.lengthOf(0);

    // Disabling column unregisters using the exact prefixed dataKey
    templates = [
      makeTemplate("tpl-p", "Prefixed", { registerStatusColumn: false }),
    ];
    const third = syncTemplateStatusColumns();
    expect(third.unregistered).to.deep.equal([first.registered[0]]);
    expect(prefixedCols.size).to.equal(0);
  });

  it("refreshes parent row when a markdown attachment is added or trashed", function () {
    const mdAttachment = {
      deleted: true,
      attachmentFilename: "duan2026 - Summary.md",
      attachmentContentType: "text/plain",
      isNote: () => false,
      isAttachment: () => true,
      getField: () => "duan2026 - Summary.md",
      getTags: () => [],
    } as unknown as Zotero.Item;
    expect(shouldRefreshParentForChildItem(mdAttachment)).to.equal(true);

    const taggedAttachment = {
      deleted: true,
      attachmentFilename: "notes.txt",
      attachmentContentType: "text/plain",
      isNote: () => false,
      isAttachment: () => true,
      getField: () => "notes.txt",
      getTags: () => [{ tag: "AI-Template:tpl-1" }],
    } as unknown as Zotero.Item;
    expect(shouldRefreshParentForChildItem(taggedAttachment)).to.equal(true);

    const contentTypeAttachment = {
      deleted: false,
      attachmentFilename: "summary",
      attachmentContentType: "text/markdown",
      isNote: () => false,
      isAttachment: () => true,
      getField: () => "summary",
      getTags: () => [],
    } as unknown as Zotero.Item;
    expect(shouldRefreshParentForChildItem(contentTypeAttachment)).to.equal(
      true,
    );

    const pdfAttachment = {
      deleted: true,
      attachmentFilename: "paper.pdf",
      attachmentContentType: "application/pdf",
      isNote: () => false,
      isAttachment: () => true,
      getField: () => "paper.pdf",
      getTags: () => [],
    } as unknown as Zotero.Item;
    expect(shouldRefreshParentForChildItem(pdfAttachment)).to.equal(false);
  });
});
