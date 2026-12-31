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
  type CollectionAiNoteCleanAction,
  type CollectionAiNoteCleanPlan,
  type CollectionAiNoteCleanResult,
  type CollectionAiNoteCleanScope,
} from "./modules/collectionAiNoteCleaner";
import { MainWindow } from "./modules/views/MainWindow";
import { openTemplateRunDialog } from "./modules/views/TemplateRunDialog";
import { confirmMarkdownBatch } from "./modules/views/MarkdownBatchPreflight";
import { createButton, openModalSheet } from "./modules/views/ui/components";
import { createHtmlElement } from "./modules/views/ui/theme";
import { AutoScanManager } from "./modules/autoScanManager";
import { TemplateStore } from "./modules/templates/templateStore";
import {
  closeTaxonomyHistory,
  initializeTaxonomyHistory,
} from "./modules/templates/taxonomyHistory";
import { config } from "../package.json";
import { getPref, setPref } from "./utils/prefs";
import { LLMEndpointManager } from "./modules/llmEndpointManager";

async function onStartup(isAppStartup = false) {
  await Promise.all([
    Zotero.initializationPromise,
    Zotero.unlockPromise,
    Zotero.uiReadyPromise,
  ]);

  initLocale();
  initializeDefaultPrefsOnStartup();
  try {
    TemplateStore.listTemplatesSnapshot();
  } catch (error) {
    Services.prompt.alert(
      Zotero.getMainWindow() as any,
      config.addonName,
      getString("template-error-stored-data"),
    );
    throw error;
  }
  await TaskQueueManager.getInstance().initializeStorage();
  try {
    await initializeTaxonomyHistory();
    Zotero.addShutdownListener(closeTaxonomyHistory);
  } catch (error) {
    Zotero.logError(error as Error);
    Services.prompt.alert(
      Zotero.getMainWindow() as any,
      config.addonName,
      getString("taxonomy-history-unavailable"),
    );
  }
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
  for (const libraryView of getLoadedLibraryViews(win)) {
    registerLibraryToolbarButton(win, libraryView);
  }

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
    llmEndpoints: "[]",
    llmRoutingStrategy: "priority",
    llmRoundRobinCursor: "",
    maxApiSwitchCount: "3",
    temperature: "0.7",
    reasoningEffort: "default",
    stream: true,
    outputLanguage: "",
    openTaskPanelOnSummon: false,
  };

  for (const [key, defaultValue] of Object.entries(defaults)) {
    try {
      const currentValue = getPref(key as any);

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

type ZoteroLibraryViewLike = Element & {
  ownerDocument: Document;
  tabID?: string;
  loaded?: boolean;
  getElement?: (id: string) => Element | null;
};

const LIBRARY_TOOLBAR_BUTTON_ID = "zotero-aiuto-library-toolbar-btn";
const LIBRARY_TOOLBAR_BUTTON_ATTR = "data-zotero-aiuto-library-toolbar-btn";
const LIBRARY_TOOLBAR_BUTTON_SELECTOR = `[${LIBRARY_TOOLBAR_BUTTON_ATTR}="true"]`;
const LIBRARY_TOOLBAR_BUTTON_FALLBACK_SELECTOR = `${LIBRARY_TOOLBAR_BUTTON_SELECTOR}, [id^="${LIBRARY_TOOLBAR_BUTTON_ID}"]`;

const windowListenerCleanups = new Map<Window, (() => void)[]>();
const libraryViewCleanups = new Map<Element, () => void>();

const CONTEXT_MENU_DOM_IDS = {
  runAutoPipeline: "zotero-itemmenu-zotero-aiuto-auto-pipeline",
  runCustomPipeline: "zotero-itemmenu-zotero-aiuto-custom-pipeline",
  scanCollectionTemplates:
    "zotero-collectionmenu-zotero-aiuto-scan-collection-templates",
  clearCollectionAiNotes:
    "zotero-collectionmenu-zotero-aiuto-clear-collection-ai-notes",
} as const;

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
  for (const menuId of Object.values(CONTEXT_MENU_DOM_IDS)) {
    doc.getElementById(menuId)?.remove();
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

function truncateForDialog(value: string, maxLength: number = 42): string {
  return value.length > maxLength
    ? `${value.slice(0, maxLength - 3)}...`
    : value;
}

function getPlanTotalNotes(plan: CollectionAiNoteCleanPlan): number {
  return plan.notes.length;
}

function getTemplateLabel(templateId: string): string {
  return TemplateStore.getTemplate(templateId)?.name || templateId;
}

function getRegenerationTemplateCounts(
  plan: CollectionAiNoteCleanPlan,
): Record<string, number> {
  const counts: Record<string, number> = {};

  for (const record of plan.notes) {
    if (!record.rebuildable) continue;
    const [id] = record.templateIds;
    counts[id] = (counts[id] || 0) + 1;
  }
  return counts;
}

function formatLocalizedList(parts: string[]): string {
  return parts.join(getString("collection-clean-list-separator"));
}

function formatTemplateCountMap(counts: Record<string, number>): string {
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([templateId, count]) =>
      getString("collection-clean-plan-type-count", {
        args: { count, type: getTemplateLabel(templateId) },
      }),
    );
  return formatLocalizedList(parts);
}

function formatCleanScope(plan: CollectionAiNoteCleanPlan): string {
  if (plan.scope.mode === "templates") {
    const names = plan.scope.templateIds.map((id) => getTemplateLabel(id));
    return getString("collection-clean-scope-templates", {
      args: { templates: formatLocalizedList(names) },
    });
  }
  return getString("collection-clean-scope-all-templates");
}

function formatPlanTemplateCounts(plan: CollectionAiNoteCleanPlan): string {
  return formatTemplateCountMap(plan.templateCounts);
}

function formatRegenerationTemplateCounts(
  counts: Record<string, number>,
): string {
  const parts = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .map(([templateId, count]) =>
      getString("collection-clean-regen-item-template-count", {
        args: { count, template: getTemplateLabel(templateId) },
      }),
    );

  return parts.length > 0
    ? formatLocalizedList(parts)
    : getString("collection-clean-regen-none");
}

function buildPlanExamples(plan: CollectionAiNoteCleanPlan): string[] {
  return plan.itemPlans.slice(0, 3).map((itemPlan) => {
    const typeText = formatLocalizedList(
      itemPlan.templateIds.map((templateId) => getTemplateLabel(templateId)),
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
    const doc =
      Zotero.getActiveZoteroPane()?.ownerDocument ||
      Zotero.getMainWindow().document;
    let settled = false;
    let sheet: ReturnType<typeof openModalSheet> | null = null;
    const templates = TemplateStore.listTemplates();

    const finish = (
      value: {
        scope: CollectionAiNoteCleanScope;
        action: CollectionAiNoteCleanAction;
      } | null,
    ) => {
      if (settled) return;
      settled = true;
      sheet?.close();
      resolve(value);
    };

    const body = createHtmlElement(doc, "div", { className: "ai-clean-modal" });
    body.appendChild(
      createHtmlElement(doc, "p", {
        className: "ai-clean-modal__message",
        textContent: getString("collection-clean-choice-message", {
          args: { collection: collectionName },
        }),
      }),
    );

    body.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-clean-modal__legend",
        textContent: getString("collection-clean-scope-legend"),
      }),
    );

    const scopeWrap = createHtmlElement(doc, "div", {
      className: "ai-clean-modal__options",
    });

    const options: Array<{
      value: "all" | "templates";
      label: string;
      description: string;
      checked: boolean;
    }> = [
      {
        value: "all",
        label: getString("collection-clean-option-all-templates-title"),
        description: getString(
          "collection-clean-option-all-templates-description",
        ),
        checked: true,
      },
      {
        value: "templates",
        label: getString("collection-clean-option-templates-title"),
        description: getString("collection-clean-option-templates-description"),
        checked: false,
      },
    ];

    const optionRows: Array<{ labelEl: HTMLElement; input: HTMLInputElement }> =
      [];

    for (const option of options) {
      const input = createHtmlElement(doc, "input", {
        className: "ai-clean-modal__radio",
        attributes: {
          type: "radio",
          name: "zotero-aiuto-clean-scope",
          value: option.value,
        },
      });
      input.checked = option.checked;

      const labelEl = createHtmlElement(doc, "label", {
        className: option.checked
          ? "ai-clean-modal__option is-selected"
          : "ai-clean-modal__option",
        children: [
          input,
          createHtmlElement(doc, "div", {
            children: [
              createHtmlElement(doc, "div", {
                className: "ai-clean-modal__option-title",
                textContent: option.label,
              }),
              createHtmlElement(doc, "div", {
                className: "ai-clean-modal__option-desc",
                textContent: option.description,
              }),
            ],
          }),
        ],
      });

      optionRows.push({ labelEl, input });
      scopeWrap.appendChild(labelEl);
    }
    body.appendChild(scopeWrap);

    // 按指定模板清空时展示模板复选框列表
    const templateSection = createHtmlElement(doc, "div", {
      className: "ai-clean-modal__options",
      styles: {
        maxHeight: "220px",
        overflowY: "auto",
      },
    });
    const templateCheckboxes: Array<{
      id: string;
      input: HTMLInputElement;
      labelEl: HTMLElement;
    }> = [];

    if (templates.length === 0) {
      templateSection.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-clean-modal__detail-row",
          textContent: getString("collection-clean-templates-empty"),
        }),
      );
    } else {
      for (const tpl of templates) {
        const cb = createHtmlElement(doc, "input", {
          className: "ai-clean-modal__radio",
          attributes: {
            type: "checkbox",
            value: tpl.id,
          },
        });
        cb.checked = true;
        const labelEl = createHtmlElement(doc, "label", {
          className: "ai-clean-modal__option is-selected",
          children: [
            cb,
            createHtmlElement(doc, "div", {
              children: [
                createHtmlElement(doc, "div", {
                  className: "ai-clean-modal__option-title",
                  textContent: tpl.name,
                }),
              ],
            }),
          ],
        });
        templateCheckboxes.push({ id: tpl.id, input: cb, labelEl });
        templateSection.appendChild(labelEl);
      }
    }

    const templateHint = createHtmlElement(doc, "div", {
      className: "ai-clean-modal__detail-row",
      textContent: getString("collection-clean-templates-select-required"),
    });
    templateHint.hidden = true;
    body.appendChild(templateSection);
    body.appendChild(templateHint);

    const getScopeMode = (): "all" | "templates" => {
      const selected = optionRows.find((item) => item.input.checked);
      return selected?.input.value === "templates" ? "templates" : "all";
    };

    const getSelectedTemplateIds = (): string[] =>
      templateCheckboxes
        .filter((item) => item.input.checked)
        .map((item) => item.id);

    const getScope = (): CollectionAiNoteCleanScope => {
      if (getScopeMode() === "templates") {
        return { mode: "templates", templateIds: getSelectedTemplateIds() };
      }
      return { mode: "all" };
    };

    const cancelBtn = createButton({
      label: getString("dialog-button-cancel"),
      variant: "secondary",
      doc,
      onClick: () => finish(null),
    });
    const confirmBtn = createButton({
      label: getString("dialog-button-confirm"),
      variant: "danger-outline",
      doc,
      onClick: () => {
        if (!confirmBtn.disabled) {
          finish({ scope: getScope(), action: "delete" });
        }
      },
    });
    const regenBtn = createButton({
      label: getString("collection-clean-button-delete-and-regenerate"),
      variant: "danger",
      doc,
      onClick: () => {
        if (!regenBtn.disabled) {
          finish({ scope: getScope(), action: "deleteAndRegenerate" });
        }
      },
    });

    const updateChoiceLayout = () => {
      const isTemplateMode = getScopeMode() === "templates";
      for (const item of optionRows) {
        item.labelEl.classList.toggle("is-selected", item.input.checked);
      }
      for (const item of templateCheckboxes) {
        item.labelEl.classList.toggle("is-selected", item.input.checked);
      }
      templateSection.hidden = !isTemplateMode;
      const missingSelection =
        isTemplateMode && getSelectedTemplateIds().length === 0;
      templateHint.hidden = !missingSelection || templates.length === 0;
      confirmBtn.disabled = missingSelection;
      regenBtn.disabled = missingSelection;
    };

    for (const item of optionRows) {
      item.input.addEventListener("change", updateChoiceLayout);
    }
    for (const item of templateCheckboxes) {
      item.input.addEventListener("change", updateChoiceLayout);
    }

    sheet = openModalSheet({
      title: getString("collection-clean-dialog-title"),
      body,
      footer: [cancelBtn, confirmBtn, regenBtn],
      width: "560px",
      doc,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      },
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
    const doc =
      Zotero.getActiveZoteroPane()?.ownerDocument ||
      Zotero.getMainWindow().document;
    const win = doc.defaultView || Zotero.getMainWindow();
    let settled = false;
    let remaining = 3;
    let timer: number | null = null;
    let sheet: ReturnType<typeof openModalSheet> | null = null;

    const cleanupTimer = () => {
      if (timer !== null) {
        win.clearInterval(timer);
        timer = null;
      }
    };

    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      cleanupTimer();
      sheet?.close();
      resolve(value);
    };

    const body = createHtmlElement(doc, "div", { className: "ai-clean-modal" });
    body.appendChild(
      createHtmlElement(doc, "p", {
        className: "ai-clean-modal__message ai-clean-modal__message--strong",
        textContent: params.message,
      }),
    );

    if (params.details.length > 0) {
      const detailsWrap = createHtmlElement(doc, "div", {
        className: "ai-clean-modal__details",
      });
      for (const detail of params.details) {
        detailsWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-clean-modal__detail-row",
            textContent: detail,
          }),
        );
      }
      body.appendChild(detailsWrap);
    }

    const cancelBtn = createButton({
      label: getString("dialog-button-cancel"),
      variant: "secondary",
      doc,
      onClick: () => finish(false),
    });
    const confirmBtn = createButton({
      label: getString("ui-confirm-countdown", {
        args: { label: params.confirmLabel, seconds: remaining },
      }),
      variant: "danger",
      disabled: true,
      doc,
      onClick: () => {
        if (!confirmBtn.disabled) finish(true);
      },
    });
    const labelSpan = confirmBtn.querySelector("span") || confirmBtn;

    sheet = openModalSheet({
      title: params.title,
      body,
      footer: [cancelBtn, confirmBtn],
      width: "560px",
      doc,
      onClose: () => {
        if (!settled) {
          settled = true;
          cleanupTimer();
          resolve(false);
        }
      },
    });

    timer = win.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        cleanupTimer();
        confirmBtn.disabled = false;
        labelSpan.textContent = params.confirmLabel;
      } else {
        labelSpan.textContent = getString("ui-confirm-countdown", {
          args: { label: params.confirmLabel, seconds: remaining },
        });
      }
    }, 1000);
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
        counts: formatPlanTemplateCounts(plan),
      },
    }),
    getString("collection-clean-confirm-detail-running", {
      args: { count: plan.runningTasks },
    }),
  ];

  if (action === "deleteAndRegenerate") {
    details.push(
      getString("collection-clean-confirm-detail-regenerate", {
        args: {
          ready: plan.notes.filter((note) => note.rebuildable).length,
          skipped: plan.notes.filter((note) => !note.rebuildable).length,
          counts: formatRegenerationTemplateCounts(
            getRegenerationTemplateCounts(plan),
          ),
        },
      }),
    );
    const skipped = plan.notes.filter((note) => !note.rebuildable);
    if (skipped.length) {
      details.push(
        getString("collection-clean-confirm-detail-skipped", {
          args: {
            examples: formatLocalizedList(
              skipped
                .slice(0, 3)
                .map(
                  (note) =>
                    truncateForDialog(note.itemTitle) +
                    " · " +
                    note.templateIds.map(getTemplateLabel).join(" / "),
                ),
            ),
          },
        }),
      );
    }
    details.push(getString("collection-clean-confirm-detail-token-cost"));
  } else {
    details.push(getString("collection-clean-confirm-detail-clear-queue"));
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

function getLoadedLibraryViews(win: Window): ZoteroLibraryViewLike[] {
  const views = new Set<ZoteroLibraryViewLike>();
  const addIfLoaded = (candidate: unknown) => {
    if (!candidate || typeof candidate !== "object") return;
    const view = candidate as ZoteroLibraryViewLike;
    if (!view.ownerDocument || view.loaded === false) return;
    views.add(view);
  };
  const rawPaneViews = (win as any).ZoteroPane?.libraryViews;
  if (rawPaneViews && typeof rawPaneViews[Symbol.iterator] === "function") {
    for (const view of rawPaneViews) {
      addIfLoaded(view);
    }
  }
  const domViews = win.document?.querySelectorAll?.("library-view") || [];
  for (const view of Array.from(domViews) as Element[]) {
    addIfLoaded(view);
  }
  return Array.from(views);
}

function unregisterLibraryToolbarButton(libraryView: Element): void {
  const cleanup = libraryViewCleanups.get(libraryView);
  if (cleanup) {
    libraryViewCleanups.delete(libraryView);
    try {
      cleanup();
    } catch {
      // 忽略已销毁视图的清理错误
    }
  }
  try {
    libraryView
      .querySelectorAll?.(LIBRARY_TOOLBAR_BUTTON_SELECTOR)
      ?.forEach((el: Element) => el.remove());
  } catch {
    // 忽略已销毁视图的查询错误
  }
}

function registerLibraryToolbarButton(
  win: Window,
  libraryView: ZoteroLibraryViewLike,
) {
  try {
    if (!libraryView) return;

    if (!addon.data.locale?.current) {
      try {
        initLocale();
      } catch (error) {
        ztoolkit.log("[zotero-aiuto] 初始化文献库工具栏本地化失败:", error);
      }
    }

    const doc = libraryView.ownerDocument || win.document;

    unregisterLibraryToolbarButton(libraryView);

    const toolbar =
      libraryView.getElement?.("zotero-items-toolbar") ||
      libraryView.querySelector?.(".zotero-items-toolbar");
    if (!toolbar) {
      if (libraryView.isConnected) {
        ztoolkit.log("[zotero-aiuto] 找不到文献库工具栏");
      }
      return;
    }

    toolbar
      .querySelectorAll?.(LIBRARY_TOOLBAR_BUTTON_SELECTOR)
      ?.forEach((el: Element) => el.remove());

    const rawSuffix =
      libraryView.tabID ||
      toolbar.id?.replace(/^zotero-items-toolbar-?/, "") ||
      "";
    const suffix = rawSuffix.replace(/[^a-zA-Z0-9_-]/g, "_");
    const buttonId =
      toolbar.id === "zotero-items-toolbar" || !suffix
        ? LIBRARY_TOOLBAR_BUTTON_ID
        : `${LIBRARY_TOOLBAR_BUTTON_ID}-${suffix}`;

    const buttonContainer = doc.createXULElement("hbox") as XULElement;
    buttonContainer.id = buttonId;
    buttonContainer.setAttribute(LIBRARY_TOOLBAR_BUTTON_ATTR, "true");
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
    libraryViewCleanups.set(libraryView, () => buttonContainer.remove());

    ztoolkit.log("[zotero-aiuto] 文献库工具栏按钮已添加");
  } catch (error) {
    ztoolkit.log("[zotero-aiuto] 注册文献库工具栏按钮失败:", error);
  }
}

async function onLibraryViewLoad(
  win: _ZoteroTypes.MainWindow,
  libraryView: ZoteroLibraryViewLike,
): Promise<void> {
  if (!win || !libraryView) return;
  registerLibraryToolbarButton(win, libraryView);
}

async function onLibraryViewUnload(
  _win: Window,
  libraryView: ZoteroLibraryViewLike,
): Promise<void> {
  if (!libraryView) return;
  unregisterLibraryToolbarButton(libraryView);
}

function ensureUsableEndpointForMenu(): boolean {
  const enabledEndpoints = LLMEndpointManager.getEnabledEndpoints();
  const hasUsableEndpoint = enabledEndpoints.some((endpoint) =>
    LLMEndpointManager.isEndpointUsable(endpoint),
  );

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
    if (
      items.length > 1 &&
      !(await confirmMarkdownBatch(
        Zotero.getMainWindow().document,
        items,
        TemplateStore.listEnabledAutoRunTemplates(),
      ))
    )
      return;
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
    if (
      items.length > 1 &&
      !(await confirmMarkdownBatch(Zotero.getMainWindow().document, items, [
        template,
      ]))
    )
      return;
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
  for (const [view] of Array.from(libraryViewCleanups.entries())) {
    if (view.ownerDocument === win.document) {
      unregisterLibraryToolbarButton(view);
    }
  }
  try {
    win.document
      .querySelectorAll(LIBRARY_TOOLBAR_BUTTON_FALLBACK_SELECTOR)
      .forEach((el: Element) => el.remove());
  } catch {
    // 忽略清理错误
  }

  const remainingMainWindows = (Zotero.getMainWindows?.() || []).filter(
    (w) => w !== win,
  );
  if (remainingMainWindows.length === 0) {
    ztoolkit.unregisterAll();
    addon.data.dialog?.window?.close();
  }
}

async function onShutdown(): Promise<void> {
  for (const win of windowListenerCleanups.keys())
    unregisterWindowListeners(win);
  for (const view of Array.from(libraryViewCleanups.keys())) {
    unregisterLibraryToolbarButton(view);
  }
  libraryViewCleanups.clear();
  for (const win of Zotero.getMainWindows?.() || []) {
    try {
      win.document
        .querySelectorAll(LIBRARY_TOOLBAR_BUTTON_FALLBACK_SELECTOR)
        .forEach((el: Element) => el.remove());
    } catch {
      // 忽略清理错误
    }
  }
  AutoScanManager.getInstance().stop();
  TaskQueueManager.getInstance().shutdown();
  MainWindow.getInstance().close();
  unregisterLibraryStatusColumn();
  ztoolkit.unregisterAll();
  addon.data.dialog?.window?.close();
  addon.data.alive = false;
  // @ts-expect-error - Zotero 全局对象的插件实例属性未在类型定义中声明
  delete Zotero[addon.data.config.addonInstance];
  await closeTaxonomyHistory();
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

function formatAppliedRegenerationCounts(
  result: CollectionAiNoteCleanResult,
): string {
  return formatRegenerationTemplateCounts(result.queuedTemplateCounts);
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

    if (
      choice.action === "deleteAndRegenerate" &&
      !ensureUsableEndpointForMenu()
    ) {
      return;
    }

    showZoteroAiutoToast(
      getString("collection-clean-toast-scanning"),
      "default",
      1800,
    );
    const plan = await CollectionAiNoteCleaner.inspectCollection(
      collection,
      choice.scope,
      choice.action,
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
    if (choice.action === "deleteAndRegenerate") {
      const skipped = plan.notes.length - result.queuedCount;
      showZoteroAiutoToast(
        getString("collection-clean-toast-queued", {
          args: { counts: formatAppliedRegenerationCounts(result), skipped },
        }),
        skipped ? "warning" : "success",
        5200,
      );
      return;
    }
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
          queued: "",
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

export default {
  onOpenSettings: () => MainWindow.getInstance().open("settings"),
  onStartup,
  onShutdown,
  onMainWindowLoad,
  onMainWindowUnload,
  onLibraryViewLoad,
  onLibraryViewUnload,
  onPrefsEvent,
};
