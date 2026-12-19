/**
 * UI 个性化配置工具
 *
 * 统一管理右键菜单显示项和顺序，避免各个视图重复解析偏好。
 */

import { getPref, setPref } from "../utils/prefs";

export const CONTEXT_MENU_ITEMS = [
  {
    id: "runAutoPipeline",
    labelKey: "settings-ui-context-menu-runAutoPipeline-label",
    descriptionKey: "settings-ui-context-menu-runAutoPipeline-description",
    scope: "item",
  },
  {
    id: "runCustomPipeline",
    labelKey: "settings-ui-context-menu-runCustomPipeline-label",
    descriptionKey: "settings-ui-context-menu-runCustomPipeline-description",
    scope: "item",
  },
  {
    id: "scanCollectionTemplates",
    labelKey: "settings-ui-context-menu-scanCollectionTemplates-label",
    descriptionKey:
      "settings-ui-context-menu-scanCollectionTemplates-description",
    scope: "collection",
  },
  {
    id: "clearCollectionAiNotes",
    labelKey: "settings-ui-context-menu-clearCollectionAiNotes-label",
    descriptionKey:
      "settings-ui-context-menu-clearCollectionAiNotes-description",
    scope: "collection",
  },
] as const;

export type ContextMenuItemId = (typeof CONTEXT_MENU_ITEMS)[number]["id"];
export type ContextMenuVisibility = Record<ContextMenuItemId, boolean>;
export const DEFAULT_CONTEXT_MENU_COLLAPSED = true;

const CONTEXT_MENU_ITEM_IDS = CONTEXT_MENU_ITEMS.map((item) => item.id);

export const DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY: ContextMenuVisibility = {
  runAutoPipeline: true,
  runCustomPipeline: true,
  scanCollectionTemplates: true,
  clearCollectionAiNotes: true,
};

export const DEFAULT_CONTEXT_MENU_ITEM_ORDER: ContextMenuItemId[] = [
  "runAutoPipeline",
  "runCustomPipeline",
  "scanCollectionTemplates",
  "clearCollectionAiNotes",
];

export const DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF = JSON.stringify(
  DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY,
);
export const DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF = JSON.stringify(
  DEFAULT_CONTEXT_MENU_ITEM_ORDER,
);

function parseJson(raw: string | undefined): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch (error) {
    ztoolkit.log("[zotero-aiuto] UI 个性化配置解析失败:", error);
    return undefined;
  }
}

function normalizeVisibilityMap<T extends string>(
  source: Partial<Record<T, boolean>> | undefined,
  defaults: Record<T, boolean>,
): Record<T, boolean> {
  const result = { ...defaults };
  if (!source) return result;

  for (const key of Object.keys(defaults) as T[]) {
    if (typeof source[key] === "boolean") {
      result[key] = source[key];
    }
  }
  return result;
}

function parseVisibilityMap<T extends string>(
  raw: string | undefined,
  defaults: Record<T, boolean>,
): Record<T, boolean> {
  const parsed = parseJson(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ...defaults };
  }
  return normalizeVisibilityMap(
    parsed as Partial<Record<T, boolean>>,
    defaults,
  );
}

function normalizeOrder<T extends string>(
  source: readonly T[] | undefined,
  defaults: readonly T[],
  allowedIds: readonly T[],
): T[] {
  const allowed = new Set<T>(allowedIds);
  const result: T[] = [];

  if (source) {
    for (const id of source) {
      if (allowed.has(id) && !result.includes(id)) {
        result.push(id);
      }
    }
  }

  for (const id of defaults) {
    if (!result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

function parseOrder<T extends string>(
  raw: string | undefined,
  defaults: readonly T[],
  allowedIds: readonly T[],
): T[] {
  const parsed = parseJson(raw);
  if (!Array.isArray(parsed)) {
    return [...defaults];
  }

  const source: T[] = [];
  for (const item of parsed) {
    if (typeof item === "string") {
      source.push(item as T);
    }
  }
  return normalizeOrder(source, defaults, allowedIds);
}

export function getContextMenuItemVisibility(): ContextMenuVisibility {
  return parseVisibilityMap(
    getPref("contextMenuItemVisibility"),
    DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY,
  );
}

export function isContextMenuItemEnabled(id: ContextMenuItemId): boolean {
  return getContextMenuItemVisibility()[id];
}

export function setContextMenuItemVisibility(
  visibility: Partial<ContextMenuVisibility>,
): void {
  const normalized = normalizeVisibilityMap(
    visibility,
    DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY,
  );
  setPref("contextMenuItemVisibility", JSON.stringify(normalized));
}

export function getContextMenuItemOrder(): ContextMenuItemId[] {
  return parseOrder(
    getPref("contextMenuItemOrder"),
    DEFAULT_CONTEXT_MENU_ITEM_ORDER,
    CONTEXT_MENU_ITEM_IDS,
  );
}

export function setContextMenuItemOrder(
  order: readonly ContextMenuItemId[],
): void {
  const normalized = normalizeOrder(
    order,
    DEFAULT_CONTEXT_MENU_ITEM_ORDER,
    CONTEXT_MENU_ITEM_IDS,
  );
  setPref("contextMenuItemOrder", JSON.stringify(normalized));
}

export function isContextMenuCollapsed(): boolean {
  return getPref("contextMenuCollapsed") === true;
}

export function setContextMenuCollapsed(collapsed: boolean): void {
  setPref("contextMenuCollapsed", collapsed);
}

export function resetUICustomizationPrefs(): void {
  setPref(
    "contextMenuItemVisibility",
    DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF,
  );
  setPref("contextMenuItemOrder", DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF);
  setPref("contextMenuCollapsed", DEFAULT_CONTEXT_MENU_COLLAPSED);
}
