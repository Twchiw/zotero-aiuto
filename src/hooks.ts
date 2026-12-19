/**
 * ================================================================
 * zotero-aiuto 插件生命周期钩子函数模块
 * ================================================================
 *
 * 主要职责:
 * 1. 插件启动初始化 - 加载国际化资源、初始化配置、注册偏好设置面板与状态列
 * 2. 主窗口生命周期管理 - 注册右键菜单与文献库工具栏按钮，卸载清理
 * 3. 用户交互处理 - 单次总结、AI 精读、合集 AI 笔记清理
 *
 * @module hooks
 */

import modelDefaults from "./utils/modelDefaults.json";
import { getString, initLocale } from "./utils/locale";
import { getSelectedCollection } from "./utils/collectionSelection";
import { registerPrefsScripts } from "./modules/preferenceScript";
import { createZToolkit } from "./utils/ztoolkit";
import { TaskQueueManager } from "./modules/taskQueue";
import {
  registerLibraryStatusColumn,
  unregisterLibraryStatusColumn,
} from "./modules/libraryStatusColumn";
import {
  CollectionAiNoteCleaner,
  type CleanableAiNoteType,
  type CollectionAiNoteCleanAction,
  type CollectionAiNoteCleanPlan,
  type CollectionAiNoteCleanScope,
  type RegeneratableAiNoteType,
} from "./modules/collectionAiNoteCleaner";
import { MainWindow } from "./modules/views/MainWindow";
import { openTemplateRunDialog } from "./modules/views/TemplateRunDialog";
import { AutoScanManager } from "./modules/autoScanManager";
import { TemplateStore } from "./modules/templates/templateStore";
import {
  CONTEXT_MENU_ITEMS,
  DEFAULT_CONTEXT_MENU_COLLAPSED,
  DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF,
  DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF,
  type ContextMenuItemId,
} from "./modules/uiCustomization";
import { config } from "../package.json";
import { getPref, setPref } from "./utils/prefs";
import { LLMEndpointManager } from "./modules/llmEndpointManager";
import {
  getDefaultSummaryPrompt,
  PROMPT_VERSION,
  shouldUpdatePrompt,
} from "./utils/prompts";

async function onStartup(isAppStartup = false) {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();
  initializeDefaultPrefsOnStartup();
  registerPrefsPane();

  await Promise.all(
    Zotero.getMainWindows().map((win) => onMainWindowLoad(win)),
  );

  registerLibraryStatusColumn();

  const autoScanManager = AutoScanManager.getInstance();
  autoScanManager.start();

  if (isAppStartup) TaskQueueManager.getInstance().resumePendingTasks();

  addon.data.initialized = true;
}

async function onMainWindowLoad(win: _ZoteroTypes.MainWindow): Promise<void> {
  if (!windowListenerCleanups.has(win)) windowListenerCleanups.set(win, []);
  addon.data.ztoolkit = createZToolkit();

  win.MozXULElement?.insertFTLIfNeeded?.(
    `${addon.data.config.addonRef}-addon.ftl`,
  );
  win.MozXULElement?.insertFTLIfNeeded?.(
    `${addon.data.config.addonRef}-mainWindow.ftl`,
  );
  win.MozXULElement?.insertFTLIfNeeded?.(
    `${addon.data.config.addonRef}-preferences.ftl`,
  );

  registerContextMenuItem(win);
  bindUICustomizationRefreshEvent(win);
  registerLibraryToolbarButton(win);

  if (!(addon.data as any).startupPopupShown) {
    (addon.data as any).startupPopupShown = true;
    const popupWin = new ztoolkit.ProgressWindow(addon.data.config.addonName, {
      closeOnClick: true,
      closeTime: -1,
    })
      .createLine({
        text: "" + getString("startup-begin"),
        type: "default",
        progress: 100,
      })
      .show();
    popupWin.startCloseTimer(3000);
  }
}

function registerPrefsPane() {
  const prefOptions = {
    pluginID: config.addonID,
    src: rootURI + "content/preferences.xhtml",
    label: getString("prefs-title"),
    image: `chrome://${config.addonRef}/content/icons/favicon.png`,
    defaultXUL: true,
    scripts: [rootURI + `content/scripts/${config.addonRef}-prefs.js`],
  };
  Zotero.PreferencePanes.register(prefOptions);
}

function initializeDefaultPrefsOnStartup() {
  const defaults: Record<string, any> = {
    openaiApiKey: "",
    openaiApiUrl: "https://api.openai.com/v1/responses",
    openaiApiModel: modelDefaults.openaiApiModel,
    openaiCompatApiUrl: "https://api.openai.com/v1/chat/completions",
    openaiCompatApiKey: "",
    openaiCompatModel: LLMEndpointManager.legacyCompatibleModel(),
    openRouterApiUrl: "https://openrouter.ai/api/v1/chat/completions",
    openRouterApiKey: "",
    openRouterModel: "google/gemma-3-27b-it",
    ollamaApiUrl: "http://localhost:11434",
    ollamaApiKey: "",
    ollamaModel: "llama3.2",
    llmEndpoints: "[]",
    llmRoutingStrategy: "priority",
    llmRoundRobinCursor: "",
    openaiApiKeysFallback: "[]",
    openaiCompatApiKeysFallback: "[]",
    geminiApiKeysFallback: "[]",
    anthropicApiKeysFallback: "[]",
    openRouterApiKeysFallback: "[]",
    volcanoArkApiKeysFallback: "[]",
    ollamaApiKeysFallback: "[]",
    maxApiSwitchCount: "3",
    failedKeyCooldown: "300000",
    temperature: "0.7",
    reasoningEffort: "default",
    stream: true,
    promptLanguage: "auto",
    outputLanguage: "",
    outputLanguageDomain: "general",
    summaryPrompt: getDefaultSummaryPrompt(),
    promptVersion: PROMPT_VERSION,
    contextMenuCollapsed: DEFAULT_CONTEXT_MENU_COLLAPSED,
    contextMenuItemVisibility: DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF,
    contextMenuItemOrder: DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF,
    openTaskPanelOnSummon: false,
  };

  for (const [key, defaultValue] of Object.entries(defaults)) {
    try {
      const currentValue = getPref(key as any);

      if (key === "summaryPrompt") {
        const currentPromptVersion = getPref("promptVersion");
        const currentPrompt = currentValue as string | undefined;

        if (shouldUpdatePrompt(currentPromptVersion, currentPrompt)) {
          setPref("summaryPrompt", defaultValue);
          setPref("promptVersion", PROMPT_VERSION);
          continue;
        }
      }

      if (currentValue === undefined || currentValue === null) {
        setPref(key as any, defaultValue);
      } else if (
        typeof defaultValue === "string" &&
        typeof currentValue === "string" &&
        !currentValue.trim()
      ) {
        setPref(key as any, defaultValue);
      }
    } catch (error) {
      ztoolkit.log(`[zotero-aiuto] 启动时初始化配置失败: ${key}`, error);
      try {
        setPref(key as any, defaultValue);
      } catch (e) {
        ztoolkit.log(`[zotero-aiuto] 启动时强制设置配置失败: ${key}`, e);
      }
    }
  }

  LLMEndpointManager.getEndpoints();
}

async function openMainWindowTasks(): Promise<void> {
  const mainWin = MainWindow.getInstance();
  await mainWin.open("tasks");
}

const UI_CUSTOMIZATION_CHANGED_EVENT = "zotero-aiuto-ui-customization-changed";
const windowListenerCleanups = new Map<Window, (() => void)[]>();

const CONTEXT_MENU_DOM_IDS: Record<ContextMenuItemId, string> = {
  runAutoPipeline: "zotero-itemmenu-zotero-aiuto-auto-pipeline",
  runCustomPipeline: "zotero-itemmenu-zotero-aiuto-custom-pipeline",
  scanCollectionTemplates:
    "zotero-collectionmenu-zotero-aiuto-scan-collection-templates",
  clearCollectionAiNotes:
    "zotero-collectionmenu-zotero-aiuto-clear-collection-ai-notes",
};

const TEMPLATE_MENU_ITEM_ID_PREFIX = "zotero-itemmenu-zotero-aiuto-tpl-";
const TEMPLATE_MENU_SEPARATOR_ID = "zotero-itemmenu-zotero-aiuto-tpl-separator";

type ContextMenuScope = "item" | "collection";

const CONTEXT_MENU_ROOT_DOM_IDS: Record<ContextMenuScope, string> = {
  item: "zotero-itemmenu-zotero-aiuto-root",
  collection: "zotero-collectionmenu-zotero-aiuto-root",
};

const CONTEXT_MENU_POPUP_IDS: Record<ContextMenuScope, string[]> = {
  item: ["zotero-itemmenu"],
  collection: ["zotero-collectionmenu"],
};

function getContextMenuPopup(
  doc: Document,
  scope: ContextMenuScope,
): XUL.MenuPopup | null {
  for (const id of CONTEXT_MENU_POPUP_IDS[scope]) {
    const popup = doc.getElementById(id) as XUL.MenuPopup | null;
    if (popup) return popup;
  }
  return null;
}

function unregisterContextMenuItems(doc: Document): void {
  for (const menuId of Object.values(CONTEXT_MENU_ROOT_DOM_IDS)) {
    doc.getElementById(menuId)?.remove();
  }
  doc.getElementById(TEMPLATE_MENU_SEPARATOR_ID)?.remove();
  for (const item of CONTEXT_MENU_ITEMS) {
    doc.getElementById(CONTEXT_MENU_DOM_IDS[item.id])?.remove();
  }
  doc
    .querySelectorAll(`[id^="${TEMPLATE_MENU_ITEM_ID_PREFIX}"]`)
    .forEach((el: Element) => el.remove());
}

function setContextMenuElementVisibility(
  element: Element,
  visible: boolean,
): void {
  if (visible) {
    element.removeAttribute("hidden");
  } else {
    element.setAttribute("hidden", "true");
  }
}

function bindContextMenuVisibilityUpdater(popup: Element): void {
  const flagKey = "__zoteroAiutoContextMenuVisibilityBound";
  if ((popup as any)[flagKey]) return;
  (popup as any)[flagKey] = true;

  const updateVisibility = (event: Event) => {
    const root = event.currentTarget as Element;
    const candidates = Array.from(
      root.querySelectorAll("[data-zotero-aiuto-context-menu='true']"),
    ) as Element[];
    for (const element of candidates) {
      const getVisibility = (element as any).__zoteroAiutoGetVisibility as
        | ((element: Element, event: Event) => boolean | Promise<boolean>)
        | undefined;
      if (!getVisibility) continue;
      void Promise.resolve(getVisibility(element, event)).then(
        (visible) =>
          setContextMenuElementVisibility(element, visible !== false),
        (error) => {
          ztoolkit.log("[zotero-aiuto] 更新右键菜单可见性失败:", error);
          setContextMenuElementVisibility(element, false);
        },
      );
    }
  };
  popup.addEventListener("popupshowing", updateVisibility);
  windowListenerCleanups.get(popup.ownerDocument!.defaultView!)?.push(() => {
    popup.removeEventListener("popupshowing", updateVisibility);
    delete (popup as any)[flagKey];
  });
}

function createContextMenuElement(doc: Document, options: any): XULElement {
  if (options.tag === "menuseparator") {
    const sep = doc.createXULElement("menuseparator") as XULElement;
    if (options.id) sep.setAttribute("id", options.id);
    sep.setAttribute("data-zotero-aiuto-context-menu", "true");
    if (typeof options.getVisibility === "function") {
      (sep as any).__zoteroAiutoGetVisibility = options.getVisibility;
    }
    return sep;
  }

  const tag = options.tag === "menu" ? "menu" : "menuitem";
  const element = doc.createXULElement(tag) as XULElement;
  element.setAttribute("id", options.id);
  element.setAttribute("label", options.label);
  element.setAttribute("data-zotero-aiuto-context-menu", "true");

  if (options.icon) {
    element.setAttribute("image", options.icon);
    element.setAttribute(
      "class",
      tag === "menu" ? "menu-iconic" : "menuitem-iconic",
    );
  }

  if (typeof options.commandListener === "function") {
    element.addEventListener("command", options.commandListener);
  }

  if (typeof options.getVisibility === "function") {
    (element as any).__zoteroAiutoGetVisibility = options.getVisibility;
  }

  if (tag === "menu") {
    const popup = doc.createXULElement("menupopup") as XUL.MenuPopup;
    bindContextMenuVisibilityUpdater(popup);
    for (const child of options.children || []) {
      popup.appendChild(createContextMenuElement(doc, child));
    }
    element.appendChild(popup);
  }

  return element;
}

function registerContextMenuElement(
  doc: Document,
  scope: ContextMenuScope,
  options: any,
): void {
  const popup = getContextMenuPopup(doc, scope);
  if (!popup) {
    ztoolkit.log(`[zotero-aiuto] 找不到 ${scope} 右键菜单容器`);
    return;
  }
  bindContextMenuVisibilityUpdater(popup);
  popup.appendChild(createContextMenuElement(doc, options));
}

async function isContextMenuOptionVisible(
  option: any,
  ev: Event,
): Promise<boolean> {
  try {
    if (option.hidden) return false;
    if (typeof option.isHidden === "function") {
      return (await option.isHidden(undefined, ev)) !== true;
    }
    if (typeof option.getVisibility === "function") {
      return (await option.getVisibility(undefined, ev)) !== false;
    }
    return true;
  } catch (error) {
    ztoolkit.log("[zotero-aiuto] 判断右键菜单项可见性失败:", error);
    return false;
  }
}

export function refreshTemplateContextMenus(): void {
  registerContextMenuItem();
}

export function refreshZoteroAiutoContextMenuItems(): void {
  refreshTemplateContextMenus();
}

function bindUICustomizationRefreshEvent(win: Window): void {
  const flagKey = "__zoteroAiutoUICustomizationRefreshBound";
  if ((win as any)[flagKey]) return;
  (win as any)[flagKey] = true;

  const refreshMenus = () => {
    refreshZoteroAiutoContextMenuItems();
  };
  win.addEventListener(UI_CUSTOMIZATION_CHANGED_EVENT, refreshMenus);
  windowListenerCleanups.get(win)?.push(() => {
    win.removeEventListener(UI_CUSTOMIZATION_CHANGED_EVENT, refreshMenus);
    delete (win as any)[flagKey];
  });
}

function unregisterWindowListeners(win: Window): void {
  for (const cleanup of windowListenerCleanups.get(win) || []) cleanup();
  windowListenerCleanups.delete(win);
  unregisterContextMenuItems(win.document);
}

function showZoteroAiutoToast(
  text: string,
  type: "default" | "success" | "error" | "warning" = "default",
  closeTime: number = 3000,
): void {
  new ztoolkit.ProgressWindow("zotero-aiuto", {
    closeOnClick: true,
    closeTime,
  })
    .createLine({ text, type })
    .show();
}

function createModalButton(
  doc: Document,
  label: string,
  color: string,
): HTMLButtonElement {
  const button = doc.createElement("button");
  button.type = "button";
  button.textContent = label;
  Object.assign(button.style, {
    minWidth: "92px",
    border: `1px solid ${color}`,
    borderRadius: "5px",
    padding: "7px 12px",
    background: color,
    color: "#fff",
    cursor: "pointer",
    fontSize: "13px",
    fontWeight: "600",
  });
  return button;
}

function createModalShell(title: string): {
  doc: Document;
  win: Window;
  overlay: HTMLElement;
  body: HTMLElement;
  actions: HTMLElement;
  close: () => void;
} {
  const doc = Zotero.getMainWindow().document;
  const win = doc.defaultView || Zotero.getMainWindow();
  const overlay = doc.createElement("div");
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    background: "rgba(0, 0, 0, 0.35)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: "2147483647",
  });

  const panel = doc.createElement("div");
  Object.assign(panel.style, {
    width: "600px",
    maxWidth: "92vw",
    maxHeight: "88vh",
    overflow: "auto",
    borderRadius: "8px",
    background: "var(--ai-surface, #fff)",
    color: "var(--ai-text, #222)",
    boxShadow: "0 14px 40px rgba(0, 0, 0, 0.28)",
    padding: "20px",
    border: "1px solid rgba(128, 128, 128, 0.24)",
  });
  overlay.appendChild(panel);

  const heading = doc.createElement("div");
  heading.textContent = title;
  Object.assign(heading.style, {
    fontSize: "18px",
    fontWeight: "700",
    marginBottom: "14px",
  });
  panel.appendChild(heading);

  const body = doc.createElement("div");
  Object.assign(body.style, {
    display: "grid",
    gap: "12px",
    fontSize: "13px",
    lineHeight: "1.55",
  });
  panel.appendChild(body);

  const actions = doc.createElement("div");
  Object.assign(actions.style, {
    display: "flex",
    justifyContent: "flex-end",
    flexWrap: "wrap",
    gap: "10px",
    marginTop: "18px",
    paddingTop: "14px",
    borderTop: "1px solid rgba(128, 128, 128, 0.18)",
  });
  panel.appendChild(actions);

  const parent = doc.body || doc.documentElement;
  if (!parent) {
    throw new Error(getString("dialog-error-create-confirmation-failed"));
  }
  parent.appendChild(overlay);

  return {
    doc,
    win,
    overlay,
    body,
    actions,
    close: () => overlay.remove(),
  };
}

function truncateForDialog(value: string, maxLength: number = 42): string {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function getPlanTotalNotes(plan: CollectionAiNoteCleanPlan): number {
  return plan.notes.length;
}

function getRegenerationCounts(
  plan: CollectionAiNoteCleanPlan,
): Record<RegeneratableAiNoteType, number> {
  const counts: Record<RegeneratableAiNoteType, number> = {
    summary: 0,
    deepRead: 0,
    template: 0,
  };

  for (const itemPlan of plan.itemPlans) {
    for (const type of itemPlan.types) {
      if (type === "summary" || type === "deepRead") {
        counts[type] += 1;
      } else if (type === "template") {
        counts.template += itemPlan.templateIds?.length || 1;
      }
    }
  }

  return counts;
}

function getCleanTypeLabel(type: CleanableAiNoteType): string {
  return CollectionAiNoteCleaner.getTypeLabel(type);
}

function formatLocalizedList(parts: string[]): string {
  return parts.join(getString("collection-clean-list-separator"));
}

function formatCleanScope(plan: CollectionAiNoteCleanPlan): string {
  if (plan.scope === "summary") {
    return getString("collection-clean-scope-summary");
  }
  return getString("collection-clean-scope-all");
}

function formatPlanTypeCounts(plan: CollectionAiNoteCleanPlan): string {
  const parts = (Object.keys(plan.counts) as CleanableAiNoteType[])
    .filter((type) => plan.counts[type] > 0)
    .map((type) =>
      getString("collection-clean-plan-type-count", {
        args: { count: plan.counts[type], type: getCleanTypeLabel(type) },
      }),
    );
  return formatLocalizedList(parts);
}

function formatRegenerationCounts(plan: CollectionAiNoteCleanPlan): string {
  const counts = getRegenerationCounts(plan);
  const parts = [
    counts.template > 0
      ? getString("collection-clean-regen-template-count", {
          args: { count: counts.template },
        })
      : "",
    counts.summary > 0
      ? getString("collection-clean-regen-summary-count", {
          args: { count: counts.summary },
        })
      : "",
    counts.deepRead > 0
      ? getString("collection-clean-regen-deep-read-count", {
          args: { count: counts.deepRead },
        })
      : "",
  ].filter(Boolean);

  return parts.length > 0
    ? formatLocalizedList(parts)
    : getString("collection-clean-regen-none");
}

function buildPlanExamples(plan: CollectionAiNoteCleanPlan): string[] {
  return plan.itemPlans.slice(0, 3).map((itemPlan) => {
    const typeText = formatLocalizedList(
      itemPlan.types.map((type) => getCleanTypeLabel(type)),
    );
    return getString("collection-clean-plan-example", {
      args: { title: truncateForDialog(itemPlan.itemTitle), types: typeText },
    });
  });
}

function showCollectionCleanChoiceDialog(collectionName: string): Promise<{
  scope: CollectionAiNoteCleanScope;
  action: CollectionAiNoteCleanAction;
} | null> {
  return new Promise((resolve) => {
    const { doc, overlay, body, actions, close } = createModalShell(
      getString("collection-clean-dialog-title"),
    );
    let settled = false;
    const finish = (
      value: {
        scope: CollectionAiNoteCleanScope;
        action: CollectionAiNoteCleanAction;
      } | null,
    ) => {
      if (settled) return;
      settled = true;
      close();
      resolve(value);
    };

    const message = doc.createElement("div");
    message.textContent = getString("collection-clean-choice-message", {
      args: { collection: collectionName },
    });
    Object.assign(message.style, {
      color: "var(--ai-text-muted, #555)",
      lineHeight: "1.6",
    });
    body.appendChild(message);

    const scopeWrap = doc.createElement("div");
    Object.assign(scopeWrap.style, {
      display: "grid",
      gap: "10px",
    });

    const options: Array<{
      value: CollectionAiNoteCleanScope;
      label: string;
      checked: boolean;
    }> = [
      {
        value: "summary",
        label: getString("collection-clean-option-summary-title"),
        checked: true,
      },
      {
        value: "all",
        label: getString("collection-clean-option-all-title"),
        checked: false,
      },
    ];
    for (const option of options) {
      const label = doc.createElement("label");
      Object.assign(label.style, {
        display: "grid",
        gridTemplateColumns: "auto 1fr",
        gap: "10px",
        alignItems: "start",
        padding: "11px 12px",
        border: option.checked
          ? "1px solid rgba(89, 192, 188, 0.68)"
          : "1px solid rgba(128, 128, 128, 0.22)",
        borderRadius: "7px",
        background: option.checked
          ? "rgba(89, 192, 188, 0.1)"
          : "rgba(128, 128, 128, 0.04)",
        cursor: "pointer",
      });
      const input = doc.createElement("input");
      input.type = "radio";
      input.name = "zotero-aiuto-clean-scope";
      input.value = option.value;
      input.checked = option.checked;
      Object.assign(input.style, {
        marginTop: "2px",
      });
      label.appendChild(input);

      const textWrap = doc.createElement("div");
      const title = doc.createElement("div");
      title.textContent = option.label;
      Object.assign(title.style, {
        fontWeight: "650",
        color: "var(--ai-text, #222)",
      });
      const desc = doc.createElement("div");
      desc.textContent =
        option.value === "summary"
          ? getString("collection-clean-option-summary-description")
          : getString("collection-clean-option-all-description");
      Object.assign(desc.style, {
        marginTop: "3px",
        fontSize: "12px",
        color: "var(--ai-text-muted, #666)",
        lineHeight: "1.45",
      });
      textWrap.appendChild(title);
      textWrap.appendChild(desc);
      label.appendChild(textWrap);
      scopeWrap.appendChild(label);

      input.addEventListener("change", () => {
        updateChoiceLayout();
      });
    }
    body.appendChild(scopeWrap);

    const cancelBtn = createModalButton(
      doc,
      getString("dialog-button-cancel"),
      "#8a8f98",
    );
    const confirmBtn = createModalButton(
      doc,
      getString("dialog-button-confirm"),
      "#d97706",
    );
    const regenBtn = createModalButton(
      doc,
      getString("collection-clean-button-delete-and-regenerate"),
      "#c2410c",
    );
    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);
    actions.appendChild(regenBtn);

    const getScope = (): CollectionAiNoteCleanScope => {
      const selected = body.querySelector(
        'input[name="zotero-aiuto-clean-scope"]:checked',
      ) as HTMLInputElement | null;
      return selected?.value === "all" ? "all" : "summary";
    };
    const updateChoiceLayout = () => {
      const rows = scopeWrap.querySelectorAll("label");
      rows.forEach((row: Element) => {
        const input = row.querySelector("input") as HTMLInputElement | null;
        Object.assign((row as HTMLElement).style, {
          border:
            input?.checked === true
              ? "1px solid rgba(89, 192, 188, 0.68)"
              : "1px solid rgba(128, 128, 128, 0.22)",
          background:
            input?.checked === true
              ? "rgba(89, 192, 188, 0.1)"
              : "rgba(128, 128, 128, 0.04)",
        });
      });
    };

    cancelBtn.addEventListener("click", () => finish(null));
    confirmBtn.addEventListener("click", () =>
      finish({ scope: getScope(), action: "delete" }),
    );
    regenBtn.addEventListener("click", () =>
      finish({ scope: getScope(), action: "deleteAndRegenerate" }),
    );
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) finish(null);
    });
    updateChoiceLayout();
  });
}

function showDelayedConfirmDialog(params: {
  title: string;
  message: string;
  details: string[];
  confirmLabel: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    const { doc, win, overlay, body, actions, close } = createModalShell(
      params.title,
    );
    let settled = false;
    let remaining = 3;
    let timer: number | null = null;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) {
        win.clearInterval(timer);
        timer = null;
      }
      close();
      resolve(value);
    };

    const messageEl = doc.createElement("div");
    messageEl.textContent = params.message;
    Object.assign(messageEl.style, {
      color: "var(--ai-text, #222)",
      lineHeight: "1.6",
      fontWeight: "600",
    });
    body.appendChild(messageEl);

    for (const detail of params.details) {
      const line = doc.createElement("div");
      line.textContent = detail;
      Object.assign(line.style, {
        color: "var(--ai-text-muted, #555)",
        fontSize: "12.5px",
        padding: "6px 10px",
        borderRadius: "5px",
        background: "rgba(128, 128, 128, 0.08)",
      });
      body.appendChild(line);
    }

    const cancelBtn = createModalButton(
      doc,
      getString("dialog-button-cancel"),
      "#8a8f98",
    );
    const confirmBtn = createModalButton(
      doc,
      `${params.confirmLabel} (${remaining})`,
      "#c2410c",
    );
    confirmBtn.disabled = true;
    confirmBtn.style.opacity = "0.55";
    confirmBtn.style.cursor = "not-allowed";

    actions.appendChild(cancelBtn);
    actions.appendChild(confirmBtn);

    timer = win.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        if (timer) {
          win.clearInterval(timer);
          timer = null;
        }
        confirmBtn.disabled = false;
        confirmBtn.style.opacity = "1";
        confirmBtn.style.cursor = "pointer";
        confirmBtn.textContent = params.confirmLabel;
      } else {
        confirmBtn.textContent = `${params.confirmLabel} (${remaining})`;
      }
    }, 1000);

    cancelBtn.addEventListener("click", () => finish(false));
    confirmBtn.addEventListener("click", () => {
      if (!confirmBtn.disabled) finish(true);
    });
    overlay.addEventListener("click", (event) => {
      if (event.target === overlay) finish(false);
    });
  });
}

function buildFinalConfirmDetails(
  plan: CollectionAiNoteCleanPlan,
  action: CollectionAiNoteCleanAction,
): string[] {
  const details = [
    getString("collection-clean-confirm-detail-scope", {
      args: { scope: formatCleanScope(plan) },
    }),
    getString("collection-clean-confirm-detail-found", {
      args: {
        scanned: plan.scannedItemCount,
        notes: getPlanTotalNotes(plan),
        counts: formatPlanTypeCounts(plan),
      },
    }),
    getString("collection-clean-confirm-detail-clear-queue"),
  ];

  if (action === "deleteAndRegenerate") {
    details.push(
      getString("collection-clean-confirm-detail-regenerate", {
        args: { counts: formatRegenerationCounts(plan) },
      }),
    );
    details.push(getString("collection-clean-confirm-detail-token-cost"));
  }

  const examples = buildPlanExamples(plan);
  if (examples.length > 0) {
    details.push(
      getString("collection-clean-confirm-detail-examples", {
        args: {
          examples: examples.join(
            getString("collection-clean-example-separator"),
          ),
        },
      }),
    );
  }

  return details;
}

async function maybeOpenTaskPanelAfterQueue(): Promise<void> {
  if (getPref("openTaskPanelOnSummon") !== true) {
    return;
  }
  await MainWindow.getInstance().open("tasks");
}

function registerContextMenuItem(win?: Window) {
  const menuIcon = `chrome://${config.addonRef}/content/icons/favicon.png`;
  const targetWindows = win ? [win] : Zotero.getMainWindows();
  for (const targetWin of targetWindows) {
    unregisterContextMenuItems(targetWin.document);
  }

  const isRegularItemSelection = () => {
    const selectedItems =
      Zotero.getActiveZoteroPane()?.getSelectedItems() ?? [];
    return (
      selectedItems.length > 0 &&
      selectedItems.every((item: Zotero.Item) => item.isRegularItem())
    );
  };

  const enabledTemplates = TemplateStore.listTemplates().filter(
    (tpl) => tpl.enabled,
  );

  const itemChildren: any[] = [
    {
      tag: "menuitem",
      id: CONTEXT_MENU_DOM_IDS.runAutoPipeline,
      label: getString("menuitem-runAutoPipeline"),
      icon: menuIcon,
      commandListener: () => void handleRunAutoPipeline(),
      getVisibility: () => isRegularItemSelection(),
    },
    {
      tag: "menuitem",
      id: CONTEXT_MENU_DOM_IDS.runCustomPipeline,
      label: getString("menuitem-runCustomPipeline"),
      icon: menuIcon,
      commandListener: () => handleRunCustomPipeline(),
      getVisibility: () => isRegularItemSelection(),
    },
  ];

  if (enabledTemplates.length > 0) {
    itemChildren.push({
      tag: "menuseparator",
      id: TEMPLATE_MENU_SEPARATOR_ID,
      getVisibility: () => isRegularItemSelection(),
    });
    for (const tpl of enabledTemplates) {
      itemChildren.push({
        tag: "menuitem",
        id: `${TEMPLATE_MENU_ITEM_ID_PREFIX}${tpl.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
        label: tpl.name,
        icon: menuIcon,
        commandListener: () => void handleRunSingleTemplate(tpl.id),
        getVisibility: () => isRegularItemSelection(),
      });
    }
  }

  const collectionChildren: any[] = [
    {
      tag: "menuitem",
      id: CONTEXT_MENU_DOM_IDS.scanCollectionTemplates,
      label: getString("menuitem-scanCollectionTemplates"),
      icon: menuIcon,
      commandListener: () => void handleScanCollectionTemplates(),
      getVisibility: () => true,
    },
    {
      tag: "menuitem",
      id: CONTEXT_MENU_DOM_IDS.clearCollectionAiNotes,
      label: getString("menuitem-clearCollectionAiNotes"),
      icon: menuIcon,
      commandListener: async () => {
        await handleClearCollectionAiNotes();
      },
      getVisibility: () => true,
    },
  ];

  for (const targetWin of targetWindows) {
    registerContextMenuElement(targetWin.document, "item", {
      tag: "menu",
      id: CONTEXT_MENU_ROOT_DOM_IDS.item,
      label: getString("menu-root-zotero-aiuto"),
      icon: menuIcon,
      children: itemChildren,
      getVisibility: async (_elem: XUL.Menu, ev: Event) => {
        for (const child of itemChildren) {
          if (child.tag === "menuseparator") continue;
          if (await isContextMenuOptionVisible(child, ev)) return true;
        }
        return false;
      },
    });
    registerContextMenuElement(targetWin.document, "collection", {
      tag: "menu",
      id: CONTEXT_MENU_ROOT_DOM_IDS.collection,
      label: getString("menu-root-zotero-aiuto"),
      icon: menuIcon,
      children: collectionChildren,
      getVisibility: async (_elem: XUL.Menu, ev: Event) => {
        for (const child of collectionChildren) {
          if (await isContextMenuOptionVisible(child, ev)) return true;
        }
        return false;
      },
    });
  }
}

function registerLibraryToolbarButton(win: Window) {
  try {
    const doc = win.document;
    const buttonId = "zotero-aiuto-library-toolbar-btn";

    const existing = doc.getElementById(buttonId);
    if (existing) {
      existing.remove();
    }

    const toolbar = doc.getElementById("zotero-items-toolbar");
    if (!toolbar) {
      ztoolkit.log("[zotero-aiuto] 找不到文献库工具栏");
      return;
    }

    const buttonContainer = doc.createXULElement("hbox") as XULElement;
    buttonContainer.id = buttonId;
    buttonContainer.setAttribute("align", "center");
    (buttonContainer as any).style.cssText = `
      margin-left: 4px;
      margin-right: 4px;
    `;

    const button = doc.createXULElement("toolbarbutton") as XULElement;
    const iconURI = `chrome://${config.addonRef}/content/icons/icon24.png`;
    button.setAttribute("image", iconURI);
    button.setAttribute(
      "tooltiptext",
      getString("library-toolbar-zotero-aiuto"),
    );
    button.setAttribute("class", "zotero-tb-button");
    (button as any).style.cssText = `
      list-style-image: url("${iconURI}");
      cursor: pointer;
    `;

    button.addEventListener("click", async () => {
      try {
        await openMainWindowTasks();
      } catch (error: any) {
        ztoolkit.log("[zotero-aiuto] 打开 zotero-aiuto 失败:", error);
        new ztoolkit.ProgressWindow("zotero-aiuto", {
          closeOnClick: true,
          closeTime: 3000,
        })
          .createLine({
            text: getString("reader-toolbar-error-open-failed", {
              args: { error: error.message || error },
            }),
            type: "error",
          })
          .show();
      }
    });

    buttonContainer.appendChild(button);
    toolbar.appendChild(buttonContainer);
    windowListenerCleanups.get(win)?.push(() => buttonContainer.remove());

    ztoolkit.log("[zotero-aiuto] 文献库工具栏按钮已添加");
  } catch (error) {
    ztoolkit.log("[zotero-aiuto] 注册文献库工具栏按钮失败:", error);
  }
}

function ensureUsableEndpointForMenu(): boolean {
  let enabledEndpoints = LLMEndpointManager.getEnabledEndpoints();
  let hasUsableEndpoint = enabledEndpoints.some((endpoint) =>
    LLMEndpointManager.isEndpointUsable(endpoint),
  );
  if (!hasUsableEndpoint) {
    LLMEndpointManager.syncLegacyPrimaryEndpointFromPrefs();
    enabledEndpoints = LLMEndpointManager.getEnabledEndpoints();
    hasUsableEndpoint = enabledEndpoints.some((endpoint) =>
      LLMEndpointManager.isEndpointUsable(endpoint),
    );
  }

  if (!hasUsableEndpoint) {
    const endpointDetails =
      enabledEndpoints.length > 0
        ? enabledEndpoints
            .map((endpoint) => {
              const missing = LLMEndpointManager.validateEndpoint(endpoint);
              return getString("summary-endpoint-missing-line", {
                args: {
                  name: endpoint.name,
                  provider: LLMEndpointManager.providerLabel(
                    endpoint.providerType,
                  ),
                  missing:
                    missing.join(", ") ||
                    getString("summary-endpoint-missing-unknown"),
                },
              });
            })
            .join("\n")
        : getString("summary-endpoint-none-enabled");
    new ztoolkit.ProgressWindow("zotero-aiuto", {
      closeOnClick: true,
      closeTime: 5000,
    })
      .createLine({
        text: getString("summary-error-no-usable-endpoint", {
          args: { details: endpointDetails },
        }),
        type: "error",
      })
      .show();
    return false;
  }
  return true;
}

async function handleRunAutoPipeline(): Promise<void> {
  if (!ensureUsableEndpointForMenu()) return;

  const items = (Zotero.getActiveZoteroPane()?.getSelectedItems() ?? []).filter(
    (item: Zotero.Item) => item.isRegularItem(),
  );
  if (items.length === 0) {
    showZoteroAiutoToast(getString("summary-error-no-items"), "error");
    return;
  }

  try {
    const manager = TaskQueueManager.getInstance();
    const priority = items.length === 1;
    let enqueued = 0;
    for (const item of items) {
      const ids = await manager.addAutoTemplatePipeline(item, {
        priority,
        source: "manual",
      });
      enqueued += ids.length;
    }

    if (enqueued === 0) {
      showZoteroAiutoToast(
        getString("menuitem-auto-pipeline-empty"),
        "warning",
        4000,
      );
      return;
    }

    await maybeOpenTaskPanelAfterQueue();
    showZoteroAiutoToast(
      getString("menuitem-auto-pipeline-enqueued", {
        args: { count: enqueued, items: items.length },
      }),
      "success",
      3500,
    );
  } catch (error: any) {
    ztoolkit.log("[zotero-aiuto] 运行自动模板链失败:", error);
    showZoteroAiutoToast(
      getString("queue-add-failed", {
        args: { error: error?.message || String(error) },
      }),
      "error",
      5000,
    );
  }
}

function handleRunCustomPipeline(): void {
  const items = (Zotero.getActiveZoteroPane()?.getSelectedItems() ?? []).filter(
    (item: Zotero.Item) => item.isRegularItem(),
  );
  openTemplateRunDialog({ items });
}

async function handleRunSingleTemplate(templateId: string): Promise<void> {
  if (!ensureUsableEndpointForMenu()) return;

  const items = (Zotero.getActiveZoteroPane()?.getSelectedItems() ?? []).filter(
    (item: Zotero.Item) => item.isRegularItem(),
  );
  if (items.length === 0) {
    showZoteroAiutoToast(getString("summary-error-no-items"), "error");
    return;
  }

  const template = TemplateStore.getTemplate(templateId);
  if (!template) {
    showZoteroAiutoToast(
      getString("template-error-invalid-template", {
        args: { reason: templateId },
      }),
      "error",
    );
    return;
  }

  try {
    const manager = TaskQueueManager.getInstance();
    const priority = items.length === 1;
    let enqueued = 0;
    for (const item of items) {
      await manager.addTemplateTask(item, templateId, {
        priority,
        source: "manual",
      });
      enqueued += 1;
    }

    await maybeOpenTaskPanelAfterQueue();
    showZoteroAiutoToast(
      getString("menuitem-single-template-enqueued", {
        args: { name: template.name, count: enqueued },
      }),
      "success",
      3500,
    );
  } catch (error: any) {
    ztoolkit.log("[zotero-aiuto] 单模板入队失败:", error);
    showZoteroAiutoToast(
      getString("queue-add-failed", {
        args: { error: error?.message || String(error) },
      }),
      "error",
      5000,
    );
  }
}

async function handleScanCollectionTemplates(): Promise<void> {
  const zoteroPane = Zotero.getActiveZoteroPane();
  const collection = getSelectedCollection(zoteroPane);
  if (!collection) {
    showZoteroAiutoToast(getString("collection-error-no-collection"), "error");
    return;
  }
  await MainWindow.getInstance().open("scanner", {
    collectionId: collection.id,
  });
}

async function onMainWindowUnload(win: Window): Promise<void> {
  unregisterWindowListeners(win);
  try {
    const button = win.document.getElementById(
      "zotero-aiuto-library-toolbar-btn",
    );
    if (button) {
      button.remove();
    }
  } catch {
    // 忽略清理错误
  }

  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
}

function onShutdown(): void {
  for (const win of windowListenerCleanups.keys())
    unregisterWindowListeners(win);
  AutoScanManager.getInstance().stop();
  TaskQueueManager.getInstance().shutdown();
  MainWindow.getInstance().close();
  unregisterLibraryStatusColumn();
  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
  addon.data.alive = false;
  // @ts-expect-error - Zotero 全局对象的插件实例属性未在类型定义中声明
  delete Zotero[addon.data.config.addonInstance];
}

async function onNotify(
  _event: string,
  _type: string,
  _ids: Array<string | number>,
  _extraData: { [key: string]: any },
) {
  // 预留
}

async function onPrefsEvent(type: string, data: { [key: string]: any }) {
  switch (type) {
    case "load":
      registerPrefsScripts(data.window);
      break;
    default:
      return;
  }
}

function onShortcuts(_type: string) {
  // 预留
}

async function handleClearCollectionAiNotes() {
  try {
    const zoteroPane = Zotero.getActiveZoteroPane();
    const collection = getSelectedCollection(zoteroPane);

    if (!collection) {
      showZoteroAiutoToast(
        getString("collection-error-no-collection"),
        "error",
      );
      return;
    }

    const choice = await showCollectionCleanChoiceDialog(collection.name);
    if (!choice) return;

    showZoteroAiutoToast(
      getString("collection-clean-toast-scanning"),
      "default",
      1800,
    );
    const plan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      choice.scope,
    );

    if (plan.notes.length === 0) {
      showZoteroAiutoToast(
        getString("collection-clean-toast-none-found", {
          args: { collection: collection.name },
        }),
        "warning",
        3500,
      );
      return;
    }

    const confirmed = await showDelayedConfirmDialog({
      title:
        choice.action === "deleteAndRegenerate"
          ? getString("collection-clean-confirm-title-regenerate")
          : getString("collection-clean-confirm-title-delete"),
      message:
        choice.action === "deleteAndRegenerate"
          ? getString("collection-clean-confirm-message-regenerate")
          : getString("collection-clean-confirm-message-delete"),
      details: buildFinalConfirmDetails(plan, choice.action),
      confirmLabel:
        choice.action === "deleteAndRegenerate"
          ? getString("collection-clean-confirm-label-regenerate")
          : getString("collection-clean-confirm-label-delete"),
    });
    if (!confirmed) return;

    const result = await CollectionAiNoteCleaner.applyPlan(plan, choice.action);
    const queuedText =
      choice.action === "deleteAndRegenerate"
        ? getString("collection-clean-toast-queued", {
            args: { counts: formatRegenerationCounts(plan) },
          })
        : "";
    const failedText =
      result.failedDeletes > 0
        ? getString("collection-clean-toast-failed-deletes", {
            args: { count: result.failedDeletes },
          })
        : "";

    showZoteroAiutoToast(
      getString("collection-clean-toast-complete", {
        args: {
          deleted: result.deletedNotes,
          tasks: result.clearedTasks,
          queued: queuedText,
          failed: failedText,
        },
      }),
      result.failedDeletes > 0 ? "warning" : "success",
      5200,
    );
  } catch (error: any) {
    ztoolkit.log("[zotero-aiuto] Failed to clear collection AI notes:", error);
    showZoteroAiutoToast(
      getString("collection-clean-toast-failed", {
        args: { error: error.message || error },
      }),
      "error",
      5000,
    );
  }
}

function onDialogEvents(_type: string) {
  // 预留
}

export default {
  onOpenSettings: () => MainWindow.getInstance().open("settings"),
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onNotify,
  onPrefsEvent,
  onShortcuts,
  onDialogEvents,
};
