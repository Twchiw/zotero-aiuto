import { config } from "../../package.json";
import { getString } from "../utils/locale";
import {
  TEMPLATE_NOTE_TAG_PREFIX,
  isTemplateNote,
  type NoteTag,
} from "./aiNoteClassifier";
import { TaskQueueManager, TaskStatus, type TaskItem } from "./taskQueue";
import { buildItemContext } from "./templates/templateContext";
import { checkMarkdownOutputs } from "./templates/templateMarkdownWriter";
import {
  decideTemplateRun,
  needsNotes,
  type TemplateRunDecision,
} from "./templates/templateRunPolicy";
import { TemplateStore } from "./templates/templateStore";
import type { CollectionNode } from "./zoteroItemTaxonomy";
import {
  templateHasWriteMarkdownAction,
  type ProcessingTemplate,
} from "./templates/types";

export const OVERALL_STATUS_COLUMN_DATA_KEY = "zoteroAiutoOverallStatus";
export const TEMPLATE_STATUS_COLUMN_PREFIX = "zoteroAiutoTemplate_";

const STATUS_COLUMN_DEFAULTS = {
  pluginID: config.addonID,
  enabledTreeIDs: ["main"],
  fixedWidth: false,
  staticWidth: false,
  showInColumnPicker: true,
  columnPickerSubMenu: true,
  zoteroPersist: ["width", "hidden"],
};

export function getTemplateStatusColumnDataKey(templateId: string): string {
  return `${TEMPLATE_STATUS_COLUMN_PREFIX}${templateId}`;
}

export type TemplateColumnStatus =
  | "idle"
  | "queued"
  | "processing"
  | "completed"
  | "partial"
  | "failed"
  | "blocked"
  | "skipped";

export interface LibraryStatusColumnData {
  status: TemplateColumnStatus;
  progress: number;
  tooltip: string;
  completedCount?: number;
  totalCount?: number;
}

export type StatusTaskLike = Pick<
  TaskItem,
  | "id"
  | "itemId"
  | "status"
  | "progress"
  | "createdAt"
  | "completedAt"
  | "error"
  | "taskType"
  | "templateId"
  | "templateName"
  | "skipReason"
  | "blockedByTemplateIds"
>;

const DEFAULT_STATUS_JSON = JSON.stringify({
  status: "idle",
  progress: 0,
  tooltip: "",
} satisfies LibraryStatusColumnData);

interface RegisteredColumnEntry {
  templateId: string;
  dataKey: string;
  label: string;
}

let overallColumnDataKey: string | null = null;
/** Keyed by templateId so pluginID-prefixed Zotero dataKey returns never cause false diff churn */
const registeredTemplateColumns = new Map<string, RegisteredColumnEntry>();
let notifierID: string | null = null;
let unsubscribeProgress: (() => void) | null = null;
let unsubscribeComplete: (() => void) | null = null;
let unsubscribeRemoved: (() => void) | null = null;
let refreshTimer: number | null = null;
const DEFAULT_REFRESH_DELAY_MS = 1500;
const pendingRefreshItemIDs = new Set<number>();
let forceRefreshAll = false;
type ArtifactState =
  | boolean
  | Pick<
      TemplateRunDecision,
      "complete" | "shouldSkip" | "reason" | "decisionPending"
    >;
interface MarkdownCacheEntry {
  results: boolean[];
  checkedAt: number;
  pending: boolean;
}
const templateArtifactCache = new Map<
  number,
  Map<string, MarkdownCacheEntry>
>();
const MARKDOWN_CACHE_REVALIDATE_MS = 5000;
const collectionCache = new Map<number, CollectionNode[]>();

function getMarkdownResults(
  item: Zotero.Item,
  template: ProcessingTemplate,
  context: ReturnType<typeof buildItemContext>,
): boolean[] {
  let cache = templateArtifactCache.get(item.id);
  if (!cache) {
    cache = new Map();
    templateArtifactCache.set(item.id, cache);
  }
  let entry = cache.get(template.id);
  if (!entry) {
    entry = { results: [], checkedAt: 0, pending: false };
    cache.set(template.id, entry);
  }
  if (
    !entry.pending &&
    Date.now() - entry.checkedAt >= MARKDOWN_CACHE_REVALIDATE_MS
  ) {
    entry.pending = true;
    const current = entry;
    void checkMarkdownOutputs(template, item, context)
      .then((results) => {
        if (templateArtifactCache.get(item.id)?.get(template.id) !== current)
          return;
        const changed = results.some(
          (value, index) => value !== current.results[index],
        );
        current.results = results;
        if (changed) scheduleItemRefresh(item.id);
      })
      .catch((error) => logLibraryStatusColumn(error))
      .finally(() => {
        current.pending = false;
        current.checkedAt = Date.now();
      });
  }
  return entry.results;
}

function logLibraryStatusColumn(...args: Parameters<ZToolkit["log"]>): void {
  try {
    if (typeof ztoolkit !== "undefined") {
      ztoolkit.log(...args);
    }
  } catch {
    // UI refresh logging is best-effort.
  }
}

function invalidateItemCache(itemId: number): void {
  templateArtifactCache.delete(itemId);
}

/** 判断任务是否归属指定模板。 */
export function isTemplateTask(
  task: StatusTaskLike,
  templateId: string,
): boolean {
  return task.templateId === templateId;
}

/**
 * 纯函数：计算单个条目在单个模板下的状态。
 * 优先级：运行中/排队 > 失败/阻断 > 全部产物存在 > 跳过 > 未处理。
 */
export function resolveTemplateStatusFromTasks(
  tasks: StatusTaskLike[],
  template: Pick<ProcessingTemplate, "id" | "name" | "finalActions" | "steps">,
  artifacts: ArtifactState,
): LibraryStatusColumnData {
  const label = template.name || template.id;
  const matchedTasks = tasks.filter((task) =>
    isTemplateTask(task, template.id),
  );

  const activeTask = pickLatestTaskByStatus(matchedTasks, [
    TaskStatus.PROCESSING,
    TaskStatus.PRIORITY,
    TaskStatus.PENDING,
  ]);
  if (activeTask) {
    const progress = clampProgress(activeTask.progress);
    if (activeTask.status === TaskStatus.PROCESSING) {
      return {
        status: "processing",
        progress,
        tooltip: getString("library-status-tooltip-processing", {
          args: { label, progress },
        }),
      };
    }
    return {
      status: "queued",
      progress,
      tooltip:
        activeTask.status === TaskStatus.PRIORITY
          ? getString("library-status-tooltip-queued-priority", {
              args: { label },
            })
          : getString("library-status-tooltip-queued", { args: { label } }),
    };
  }

  const latestTerminal = matchedTasks
    .filter((task) =>
      [
        TaskStatus.FAILED,
        TaskStatus.BLOCKED,
        TaskStatus.COMPLETED,
        TaskStatus.SKIPPED,
      ].includes(task.status),
    )
    .sort((a, b) => getTaskTime(b) - getTaskTime(a))[0];

  if (latestTerminal?.status === TaskStatus.FAILED) {
    return {
      status: "failed",
      progress: clampProgress(latestTerminal.progress),
      tooltip: latestTerminal.error
        ? getString("library-status-tooltip-failed-with-error", {
            args: { label, error: latestTerminal.error },
          })
        : getString("library-status-tooltip-failed", { args: { label } }),
    };
  }

  if (latestTerminal?.status === TaskStatus.BLOCKED) {
    const deps = latestTerminal.blockedByTemplateIds?.join(", ") || "";
    return {
      status: "blocked",
      progress: 0,
      tooltip: deps
        ? getString("library-status-tooltip-blocked-with-deps", {
            args: { label, deps },
          })
        : getString("library-status-tooltip-blocked", { args: { label } }),
    };
  }

  if (typeof artifacts === "boolean" ? artifacts : artifacts.complete) {
    return {
      status: "completed",
      progress: 100,
      tooltip: getString("library-status-tooltip-completed", {
        args: { label },
      }),
    };
  }

  if (
    typeof artifacts === "boolean"
      ? latestTerminal?.status === TaskStatus.SKIPPED
      : artifacts.shouldSkip
  ) {
    const reason =
      typeof artifacts === "boolean"
        ? latestTerminal?.skipReason
        : artifacts.reason;
    return {
      status: "skipped",
      progress: 0,
      tooltip: reason
        ? getString("library-status-tooltip-skipped-with-reason", {
            args: { label, reason },
          })
        : getString("library-status-tooltip-skipped", { args: { label } }),
    };
  }

  return {
    status: "idle",
    progress: 0,
    tooltip: getString(
      typeof artifacts !== "boolean" && artifacts.decisionPending
        ? "library-status-tooltip-pending"
        : "library-status-tooltip-idle",
      {
        args: { label },
      },
    ),
  };
}

/**
 * 纯函数：聚合条目在所有启用模板下的总状态与 tooltip 明细。
 */
export function resolveOverallStatusFromTemplates(
  tasks: StatusTaskLike[],
  enabledTemplates: Array<
    Pick<ProcessingTemplate, "id" | "name" | "finalActions" | "steps">
  >,
  artifactMap: Map<string, ArtifactState> | Record<string, ArtifactState>,
): LibraryStatusColumnData {
  const totalCount = enabledTemplates.length;
  if (totalCount === 0) {
    return {
      status: "idle",
      progress: 0,
      tooltip: "",
      completedCount: 0,
      totalCount: 0,
    };
  }

  const perTemplate = enabledTemplates.map((template) => {
    const artifacts =
      artifactMap instanceof Map
        ? (artifactMap.get(template.id) ?? false)
        : (artifactMap[template.id] ?? false);
    return {
      template,
      data: resolveTemplateStatusFromTasks(tasks, template, artifacts),
    };
  });

  const completedCount = perTemplate.filter(
    (entry) => entry.data.status === "completed",
  ).length;
  const header = getString("library-status-overall-summary", {
    args: { completed: completedCount, total: totalCount },
  });
  const detailLines = perTemplate.map((entry) => entry.data.tooltip);
  const tooltip = [header, ...detailLines].join("\n");

  const processing = perTemplate.find(
    (entry) => entry.data.status === "processing",
  );
  if (processing) {
    return {
      status: "processing",
      progress: processing.data.progress,
      tooltip,
      completedCount,
      totalCount,
    };
  }

  const queued = perTemplate.find((entry) => entry.data.status === "queued");
  if (queued) {
    return {
      status: "queued",
      progress: queued.data.progress,
      tooltip,
      completedCount,
      totalCount,
    };
  }

  const failed = perTemplate.find((entry) => entry.data.status === "failed");
  if (failed) {
    return {
      status: "failed",
      progress: failed.data.progress,
      tooltip,
      completedCount,
      totalCount,
    };
  }

  const blocked = perTemplate.find((entry) => entry.data.status === "blocked");
  if (blocked) {
    return {
      status: "blocked",
      progress: 0,
      tooltip,
      completedCount,
      totalCount,
    };
  }

  if (perTemplate.every((entry) => entry.data.status === "skipped")) {
    return {
      status: "skipped",
      progress: 0,
      tooltip,
      completedCount,
      totalCount,
    };
  }
  if (completedCount === totalCount) {
    return {
      status: "completed",
      progress: 100,
      tooltip,
      completedCount,
      totalCount,
    };
  }

  if (completedCount > 0) {
    return {
      status: "partial",
      progress: Math.round((completedCount / totalCount) * 100),
      tooltip,
      completedCount,
      totalCount,
    };
  }

  return {
    status: "idle",
    progress: 0,
    tooltip,
    completedCount,
    totalCount,
  };
}

export function serializeStatusData(data: LibraryStatusColumnData): string {
  return JSON.stringify(data);
}

export function isAiStatusTrackedNote(
  tags: NoteTag[],
  _noteHtml: string,
): boolean {
  return isTemplateNote(tags);
}

/**
 * 注册总状态列与所有启用且开启 registerStatusColumn 的模板动态列。
 */
export function registerLibraryStatusColumn(): void {
  if (typeof Zotero === "undefined") {
    return;
  }

  try {
    if (!overallColumnDataKey) {
      const result = Zotero.ItemTreeManager.registerColumn({
        ...STATUS_COLUMN_DEFAULTS,
        dataKey: OVERALL_STATUS_COLUMN_DATA_KEY,
        label: getString("library-status-column-overall"),
        width: "72",
        minWidth: 56,
        dataProvider: (item) => provideOverallStatusData(item),
        renderCell: renderOverallStatusCell,
      });

      if (result) {
        overallColumnDataKey = result;
      } else {
        logLibraryStatusColumn("[zotero-aiuto] AI 总状态列注册失败");
      }
    }

    syncTemplateStatusColumns();

    if (!unsubscribeProgress && !unsubscribeComplete && !unsubscribeRemoved) {
      bindQueueRefreshCallbacks();
    }
    if (!notifierID) {
      bindNoteRefreshNotifier();
    }

    logLibraryStatusColumn(
      "[zotero-aiuto] AI 状态列已注册",
      [
        overallColumnDataKey,
        ...Array.from(
          registeredTemplateColumns.values(),
          (entry) => entry.dataKey,
        ),
      ]
        .filter(Boolean)
        .join(", "),
    );
  } catch (error) {
    logLibraryStatusColumn("[zotero-aiuto] AI 状态列注册失败", error);
  }
}

/**
 * 对比当前已注册动态列与 templateStore 中 enabled && registerStatusColumn 的模板集合，
 * 通过 Zotero.ItemTreeManager.registerColumn / unregisterColumn 动态增删列。
 */
export function syncTemplateStatusColumns(): {
  registered: string[];
  unregistered: string[];
} {
  const registered: string[] = [];
  const unregistered: string[] = [];

  if (typeof Zotero === "undefined" || !Zotero.ItemTreeManager) {
    return { registered, unregistered };
  }

  const desiredTemplates = TemplateStore.listTemplates().filter(
    (tpl) => tpl.enabled && Boolean(tpl.registerStatusColumn),
  );
  const desiredByTemplateId = new Map<string, ProcessingTemplate>();
  for (const tpl of desiredTemplates) {
    desiredByTemplateId.set(tpl.id, tpl);
  }

  // 注销不再需要或标题发生变化的旧动态列（按 templateId 匹配，兼容 Zotero 返回带 pluginID 前缀的 dataKey）
  for (const [templateId, entry] of Array.from(
    registeredTemplateColumns.entries(),
  )) {
    const desired = desiredByTemplateId.get(templateId);
    if (!desired || desired.name !== entry.label) {
      try {
        Zotero.ItemTreeManager.unregisterColumn(entry.dataKey);
      } catch (error) {
        logLibraryStatusColumn(
          "[zotero-aiuto] 注销模板状态列失败",
          entry.dataKey,
          error,
        );
      }
      registeredTemplateColumns.delete(templateId);
      unregistered.push(entry.dataKey);
    }
  }

  // 注册新增或需要更新的动态列
  for (const [templateId, tpl] of desiredByTemplateId.entries()) {
    if (registeredTemplateColumns.has(templateId)) continue;
    const rawDataKey = getTemplateStatusColumnDataKey(tpl.id);
    try {
      const result = Zotero.ItemTreeManager.registerColumn({
        ...STATUS_COLUMN_DEFAULTS,
        dataKey: rawDataKey,
        label: tpl.name,
        width: "64",
        minWidth: 52,
        dataProvider: (item) => provideTemplateStatusData(item, tpl.id),
        renderCell: renderTemplateStatusCell,
      });
      if (result) {
        registeredTemplateColumns.set(templateId, {
          templateId: tpl.id,
          dataKey: result,
          label: tpl.name,
        });
        registered.push(result);
      }
    } catch (error) {
      logLibraryStatusColumn(
        "[zotero-aiuto] 注册模板状态列失败",
        rawDataKey,
        error,
      );
    }
  }

  templateArtifactCache.clear();
  scheduleRefreshAll();

  return { registered, unregistered };
}

export function getRegisteredTemplateStatusColumnKeys(): string[] {
  return Array.from(
    registeredTemplateColumns.values(),
    (entry) => entry.dataKey,
  );
}

export function unregisterLibraryStatusColumn(): void {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  unsubscribeProgress?.();
  unsubscribeProgress = null;
  unsubscribeComplete?.();
  unsubscribeComplete = null;
  unsubscribeRemoved?.();
  unsubscribeRemoved = null;

  if (notifierID) {
    try {
      Zotero.Notifier.unregisterObserver(notifierID);
    } catch (error) {
      logLibraryStatusColumn("[zotero-aiuto] 注销 AI 状态列监听失败", error);
    }
    notifierID = null;
  }

  if (overallColumnDataKey) {
    try {
      Zotero.ItemTreeManager.unregisterColumn(overallColumnDataKey);
    } catch (error) {
      logLibraryStatusColumn(
        "[zotero-aiuto] 注销 AI 总状态列失败",
        overallColumnDataKey,
        error,
      );
    }
    overallColumnDataKey = null;
  }

  for (const entry of Array.from(registeredTemplateColumns.values())) {
    try {
      Zotero.ItemTreeManager.unregisterColumn(entry.dataKey);
    } catch (error) {
      logLibraryStatusColumn(
        "[zotero-aiuto] 注销模板状态列失败",
        entry.dataKey,
        error,
      );
    }
  }
  registeredTemplateColumns.clear();

  pendingRefreshItemIDs.clear();
  forceRefreshAll = false;
  templateArtifactCache.clear();
  collectionCache.clear();
}

function provideOverallStatusData(item: Zotero.Item): string {
  try {
    const itemId = getRegularItemId(item);
    if (!itemId) {
      return DEFAULT_STATUS_JSON;
    }

    const enabledTemplates = TemplateStore.listTemplatesSnapshot().filter(
      (tpl) => tpl.enabled,
    );
    const tasks = TaskQueueManager.getInstance()
      .getAllTasks()
      .filter((task) => task.itemId === itemId);

    const artifactMap = new Map<string, ArtifactState>();
    const notes = enabledTemplates.some(needsNotes) ? loadNotesSync(item) : [];
    for (const tpl of enabledTemplates) {
      artifactMap.set(tpl.id, hasTemplateArtifactSync(item, tpl, notes));
    }

    return serializeStatusData(
      resolveOverallStatusFromTemplates(tasks, enabledTemplates, artifactMap),
    );
  } catch (error) {
    logLibraryStatusColumn("[zotero-aiuto] 读取 AI 总状态列失败", error);
    return DEFAULT_STATUS_JSON;
  }
}

function provideTemplateStatusData(
  item: Zotero.Item,
  templateId: string,
): string {
  try {
    const itemId = getRegularItemId(item);
    if (!itemId) {
      return DEFAULT_STATUS_JSON;
    }

    const template = TemplateStore.listTemplatesSnapshot().find(
      (tpl) => tpl.id === templateId,
    );
    if (!template) {
      return DEFAULT_STATUS_JSON;
    }

    const tasks = TaskQueueManager.getInstance()
      .getAllTasks()
      .filter((task) => task.itemId === itemId);
    const artifacts = hasTemplateArtifactSync(item, template);

    return serializeStatusData(
      resolveTemplateStatusFromTasks(tasks, template, artifacts),
    );
  } catch (error) {
    logLibraryStatusColumn(
      "[zotero-aiuto] 读取模板状态列失败",
      templateId,
      error,
    );
    return DEFAULT_STATUS_JSON;
  }
}

function renderOverallStatusCell(
  _index: number,
  data: string,
  column: _ZoteroTypes.ItemTreeManager.ItemTreeColumnOptions & {
    className: string;
  },
  _isFirstColumn: boolean,
  doc: Document,
): HTMLElement {
  const parsed = parseStatusData(data);
  const cell = doc.createElement("span");
  cell.className = `cell ${column.className}`;
  if (parsed.status === "idle" && !parsed.tooltip) {
    cell.title = "";
    return cell;
  }

  cell.title = parsed.tooltip;
  if (parsed.tooltip) {
    cell.setAttribute("aria-label", parsed.tooltip);
  }
  cell.style.display = "flex";
  cell.style.alignItems = "center";
  cell.style.justifyContent = "center";
  cell.style.gap = "4px";
  cell.style.width = "100%";
  cell.style.height = "100%";

  const circle = doc.createElement("span");
  circle.style.width = "12px";
  circle.style.height = "12px";
  circle.style.borderRadius = "50%";
  circle.style.boxSizing = "border-box";
  circle.style.display = "inline-block";
  circle.style.flex = "0 0 auto";
  applyCircleStyle(circle, parsed);
  cell.appendChild(circle);

  if (
    typeof parsed.completedCount === "number" &&
    typeof parsed.totalCount === "number" &&
    parsed.totalCount > 0 &&
    parsed.completedCount > 0
  ) {
    const badge = doc.createElement("span");
    badge.textContent = `${parsed.completedCount}/${parsed.totalCount}`;
    badge.style.fontSize = "11px";
    badge.style.lineHeight = "1";
    badge.style.opacity = "0.85";
    cell.appendChild(badge);
  }

  return cell;
}

function renderTemplateStatusCell(
  _index: number,
  data: string,
  column: _ZoteroTypes.ItemTreeManager.ItemTreeColumnOptions & {
    className: string;
  },
  _isFirstColumn: boolean,
  doc: Document,
): HTMLElement {
  const parsed = parseStatusData(data);
  const cell = doc.createElement("span");
  cell.className = `cell ${column.className}`;
  if (parsed.status === "idle" && !parsed.tooltip) {
    cell.title = "";
    return cell;
  }

  cell.title = parsed.tooltip;
  if (parsed.tooltip) {
    cell.setAttribute("aria-label", parsed.tooltip);
  }
  cell.style.display = "flex";
  cell.style.alignItems = "center";
  cell.style.justifyContent = "center";
  cell.style.width = "100%";
  cell.style.height = "100%";

  const circle = doc.createElement("span");
  circle.style.width = "12px";
  circle.style.height = "12px";
  circle.style.borderRadius = "50%";
  circle.style.boxSizing = "border-box";
  circle.style.display = "inline-block";
  circle.style.flex = "0 0 auto";
  applyCircleStyle(circle, parsed);
  cell.appendChild(circle);
  return cell;
}

function applyCircleStyle(
  circle: HTMLElement,
  data: LibraryStatusColumnData,
): void {
  const progress = clampProgress(data.progress);

  if (data.status === "completed") {
    circle.style.background = "#34a853";
    circle.style.border = "none";
    circle.style.boxShadow = "inset 0 0 0 1px rgba(0, 0, 0, 0.12)";
    return;
  }

  if (data.status === "skipped") {
    circle.style.background = "#9aa0a6";
    circle.style.border = "none";
    return;
  }
  if (data.status === "partial") {
    const visibleProgress = Math.max(progress, 15);
    circle.style.background = `radial-gradient(circle at center, Canvas 0 44%, transparent 46%), conic-gradient(#34a853 ${visibleProgress}%, rgba(52, 168, 83, 0.22) 0)`;
    circle.style.border = "none";
    return;
  }

  if (data.status === "processing") {
    const visibleProgress = Math.max(progress, 10);
    circle.style.background = `radial-gradient(circle at center, Canvas 0 48%, transparent 50%), conic-gradient(#4f8df7 ${visibleProgress}%, rgba(79, 141, 247, 0.22) 0)`;
    circle.style.border = "none";
    return;
  }

  if (data.status === "queued") {
    circle.style.background = "#8ab4f8";
    circle.style.border = "none";
    circle.style.boxShadow = "inset 0 0 0 1px rgba(26, 88, 180, 0.18)";
    return;
  }

  if (data.status === "failed") {
    circle.style.background = "#f85149";
    circle.style.border = "none";
    circle.style.boxShadow = "inset 0 0 0 1px rgba(0, 0, 0, 0.12)";
    return;
  }

  if (data.status === "blocked") {
    circle.style.background = "#f59e0b";
    circle.style.border = "none";
    circle.style.boxShadow = "inset 0 0 0 1px rgba(0, 0, 0, 0.12)";
    return;
  }

  circle.style.background = "transparent";
  circle.style.border = "1px solid rgba(95, 99, 104, 0.42)";
  circle.style.boxShadow = "none";
}

function parseStatusData(data: string): LibraryStatusColumnData {
  try {
    const parsed = JSON.parse(data) as Partial<LibraryStatusColumnData>;
    const status = parsed.status || "idle";
    if (
      ![
        "idle",
        "queued",
        "processing",
        "completed",
        "partial",
        "failed",
        "blocked",
        "skipped",
      ].includes(status)
    ) {
      return JSON.parse(DEFAULT_STATUS_JSON) as LibraryStatusColumnData;
    }
    return {
      status,
      progress: clampProgress(parsed.progress || 0),
      tooltip: parsed.tooltip || "",
      ...(typeof parsed.completedCount === "number"
        ? { completedCount: parsed.completedCount }
        : {}),
      ...(typeof parsed.totalCount === "number"
        ? { totalCount: parsed.totalCount }
        : {}),
    };
  } catch {
    return JSON.parse(DEFAULT_STATUS_JSON) as LibraryStatusColumnData;
  }
}

function loadNotesSync(item: Zotero.Item) {
  const notes = [];
  for (const id of new Set(getNoteIds(item))) {
    try {
      const note = Zotero.Items.get(id);
      if (!note || !note.isNote?.() || note.deleted) continue;
      notes.push({
        id,
        note,
        tags: note.getTags(),
        html: note.getNote(),
        dateModifiedMs: Date.parse(note.dateModified) || 0,
      });
    } catch {
      continue;
    }
  }
  return notes;
}

function hasTemplateArtifactSync(
  item: Zotero.Item,
  template: ProcessingTemplate,
  notes = needsNotes(template) ? loadNotesSync(item) : [],
): TemplateRunDecision {
  const context = buildItemContext(template, item);
  const markdown = templateHasWriteMarkdownAction(template)
    ? getMarkdownResults(item, template, context)
    : [];
  return decideTemplateRun(
    template,
    item,
    context,
    notes,
    markdown,
    false,
    collectionCache,
  );
}

function getNoteIds(item: Zotero.Item): number[] {
  const noteIDs = ((
    item as { getNotes?: () => Array<number | string> }
  ).getNotes?.() || []) as Array<number | string>;
  return noteIDs
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
}

function getRegularItemId(item: Zotero.Item): number | null {
  if (!item?.isRegularItem?.()) {
    return null;
  }
  return Number.isInteger(item.id) && item.id > 0 ? item.id : null;
}

function bindQueueRefreshCallbacks(): void {
  const manager = TaskQueueManager.getInstance();
  unsubscribeProgress = manager.onProgress((taskId) => {
    refreshTaskRow(taskId);
  });
  unsubscribeComplete = manager.onComplete((taskId) => {
    refreshTaskRow(taskId);
  });
  unsubscribeRemoved = manager.onRemoved(() => {
    templateArtifactCache.clear();
    scheduleRefreshAll();
  });
}

function bindNoteRefreshNotifier(): void {
  notifierID = Zotero.Notifier.registerObserver(
    {
      notify: async (event, type, ids) => {
        if (type === "collection") {
          collectionCache.clear();
          scheduleRefreshAll();
          return;
        }
        if (!["add", "modify", "delete", "trash", "remove"].includes(event)) {
          return;
        }

        if (type === "item-tag") {
          templateArtifactCache.clear();
          scheduleRefreshAll();
          return;
        }

        if (type === "collection-item") {
          for (const rawId of ids) {
            const parts = String(rawId).split("-");
            const itemID = Number(parts[parts.length - 1]);
            if (Number.isInteger(itemID) && itemID > 0) {
              invalidateItemCache(itemID);
              scheduleItemRefresh(itemID);
            }
          }
          return;
        }

        if (type !== "item") {
          return;
        }

        const itemIDs = ids.map((id) => Number(id)).filter(Number.isInteger);
        await refreshItemsAndParents(itemIDs, event);
      },
    },
    ["item", "item-tag", "collection-item", "collection"],
    "zotero-aiuto-library-status-column",
  );
}

function refreshTaskRow(taskId: string): void {
  const task = TaskQueueManager.getInstance().getTask(taskId);
  if (!task) {
    return;
  }
  if (task.status !== TaskStatus.PROCESSING) invalidateItemCache(task.itemId);
  scheduleItemRefresh(task.itemId);
}

async function refreshItemsAndParents(
  itemIDs: number[],
  event?: string,
): Promise<void> {
  if (!itemIDs.length) {
    return;
  }

  if (event === "delete") {
    templateArtifactCache.clear();
    scheduleRefreshAll();
    return;
  }

  for (const itemID of itemIDs) {
    invalidateItemCache(itemID);
    try {
      const item = await Zotero.Items.getAsync(itemID);
      if (!item) {
        // 条目（可能是子笔记）已被彻底删除，无法反查 parentID，退化为全量缓存失效与刷新
        templateArtifactCache.clear();
        scheduleRefreshAll();
        return;
      }
      const parentID = Number(
        (item as { parentID?: number; parentItemID?: number })?.parentID ||
          (item as { parentItemID?: number })?.parentItemID,
      );
      if (Number.isInteger(parentID) && parentID > 0) {
        invalidateItemCache(parentID);
        if (shouldRefreshParentForChildItem(item)) {
          scheduleItemRefresh(parentID);
        }
      }
      if (item?.isRegularItem?.()) {
        scheduleItemRefresh(itemID);
      }
    } catch {
      scheduleRefreshAll();
    }
  }
}

export function shouldRefreshParentForChildItem(
  item: Zotero.Item | false,
): boolean {
  if (!item) {
    return true;
  }

  // 未标记的历史笔记和自定义标题条件也可能影响父条目。
  if (item.isNote?.()) return true;

  if (item.isAttachment?.()) {
    const fileName = String(
      (item as { attachmentFilename?: unknown }).attachmentFilename ?? "",
    ).trim();
    const title = String(item.getField?.("title") ?? "").trim();
    const contentType = String(
      (item as { attachmentContentType?: unknown }).attachmentContentType ?? "",
    )
      .trim()
      .toLowerCase();
    if (
      /\.md$/i.test(fileName) ||
      /\.md$/i.test(title) ||
      contentType === "text/markdown"
    ) {
      return true;
    }
    const tags = ((item as { getTags?: () => NoteTag[] }).getTags?.() ||
      []) as NoteTag[];
    return tags.some((entry) =>
      String(entry?.tag || "")
        .trim()
        .startsWith(TEMPLATE_NOTE_TAG_PREFIX),
    );
  }

  return false;
}

function scheduleItemRefresh(itemId: number): void {
  if (!Number.isInteger(itemId) || itemId <= 0) {
    return;
  }
  pendingRefreshItemIDs.add(itemId);
  scheduleFlushRefresh();
}

function scheduleRefreshAll(): void {
  forceRefreshAll = true;
  scheduleFlushRefresh();
}

function scheduleFlushRefresh(delayMs = DEFAULT_REFRESH_DELAY_MS): void {
  if (refreshTimer !== null) {
    return;
  }
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    void flushRefresh();
  }, delayMs) as unknown as number;
}

async function flushRefresh(): Promise<void> {
  const itemIDs = Array.from(pendingRefreshItemIDs);
  pendingRefreshItemIDs.clear();
  const shouldRefreshAll = forceRefreshAll;
  forceRefreshAll = false;

  if (!shouldRefreshAll && !itemIDs.length) return;

  invalidateStatusRowCaches(shouldRefreshAll ? null : itemIDs);
  try {
    await Zotero.Notifier.trigger(
      "redraw",
      "item",
      shouldRefreshAll ? [] : itemIDs,
      {},
      true,
    );
  } catch (error) {
    logLibraryStatusColumn("[zotero-aiuto] AI status row redraw failed", error);
  }
}

function invalidateStatusRowCaches(itemIDs: number[] | null): void {
  try {
    for (const pane of Zotero.getZoteroPanes?.() || []) {
      const itemsView = pane.itemsView as
        false | { _rowCache?: Record<string, unknown> };
      if (!itemsView || !itemsView._rowCache) continue;
      if (itemIDs) {
        for (const itemID of itemIDs) delete itemsView._rowCache[itemID];
      } else {
        itemsView._rowCache = {};
      }
    }
  } catch (error) {
    logLibraryStatusColumn(
      "[zotero-aiuto] AI status row cache invalidation failed",
      error,
    );
  }
}

function pickLatestTaskByStatus(
  tasks: StatusTaskLike[],
  statuses: TaskStatus[],
): StatusTaskLike | undefined {
  const statusSet = new Set(statuses);
  return tasks
    .filter((task) => statusSet.has(task.status))
    .sort((a, b) => getTaskTime(b) - getTaskTime(a))[0];
}

function getTaskTime(task: StatusTaskLike): number {
  return (
    normalizeDate(task.completedAt)?.getTime() ||
    normalizeDate(task.createdAt)?.getTime() ||
    0
  );
}

function normalizeDate(value: Date | string | undefined): Date | null {
  if (!value) {
    return null;
  }
  if (value instanceof Date) {
    return value;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

function clampProgress(progress: number): number {
  if (!Number.isFinite(progress)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(progress)));
}
