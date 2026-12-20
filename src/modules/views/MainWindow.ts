/**
 * ================================================================
 * 主窗口容器（macOS Sequoia 单层左侧 Sidebar 导航版）
 * ================================================================
 *
 * 导航分组：
 * - 工作区: tasks（任务队列，含实时徽标）、scanner（批量扫描）
 * - 配置: settings:modelPlatform / api / templates / autoScan / generalData / about
 *
 * @module MainWindow
 */

import { config, version } from "../../../package.json";
import { TaskQueueView } from "./TaskQueueView";
import { SettingsView, type SettingCategory } from "./SettingsView";
import { LibraryScannerView } from "./LibraryScannerView";
import { AboutPage } from "./settings/AboutPage";
import { BaseView } from "./BaseView";
import type { AiNoteKind } from "../aiNoteService";
import { syncTemplateStatusColumns } from "../libraryStatusColumn";
import { TaskQueueManager } from "../taskQueue";
import { getString } from "../../utils/locale";
import {
  exportAllTemplatesJson,
  importTemplatesFromJson,
  TemplateStore,
} from "../templates/templateStore";
import { getBuiltinProcessingTemplates } from "../templates/builtinTemplates";
import type { ProcessingTemplate } from "../templates/types";
import {
  createUnifiedWindowScaffold,
  type SidebarSectionDescriptor,
  type UnifiedWindowScaffoldRefs,
} from "./layout/windowScaffold";
import {
  createButton,
  createPopoverMenu,
  openConfirmSheet,
  openModalSheet,
} from "./ui/components";
import {
  applyThemeToElement,
  createHtmlElement,
  ensureThemeStyles,
  THEME_COMPACT_CLASS,
} from "./ui/theme";

export const TEMPLATES_CHANGED_EVENT = "zotero-aiuto:templates-changed";

/**
 * 顶层视图类型（保持向后兼容）
 */
export type TabType = "tasks" | "settings" | "scanner";

/**
 * 统一左侧 Sidebar 路由键
 */
export type NavRoute =
  "tasks" | "scanner" | `settings:${SettingCategory}` | `template:${string}`;

type OpenDialogWindow = Window & {
  openDialog?: (
    url?: string,
    name?: string,
    features?: string,
    ...args: unknown[]
  ) => Window | null;
};

type AdaptiveDialogSize = {
  width: number;
  height: number;
  compact: boolean;
};

function parseRoute(route: NavRoute): {
  tab: TabType;
  category?: SettingCategory;
} {
  if (route.startsWith("settings:")) {
    return {
      tab: "settings",
      category: route.slice("settings:".length) as SettingCategory,
    };
  }
  if (route.startsWith("template:")) {
    return { tab: "settings", category: "templates" };
  }
  return { tab: route as TabType };
}

/**
 * 主窗口单例控制器
 */
export class MainWindow {
  private static _instance: MainWindow | null = null;
  private dialog: any = null;

  private isOpen: boolean = false;
  private isOpening: boolean = false;

  private initAttempts = 0;
  private readonly maxInitAttempts = 60;

  private uiInitialized: boolean = false;
  private uiInitializing: boolean = false;
  private useCompactLayout: boolean = false;

  private activeTab: TabType = "tasks";
  private activeSettingsCategory: SettingCategory = "modelServices";
  private activeTemplateId: string | null = null;
  private templatesCollapsed: boolean = false;
  private isNavigating: boolean = false;

  private navigationListeners = new Set<() => void>();

  private viewContainer: HTMLElement | null = null;
  private scaffold: UnifiedWindowScaffoldRefs<NavRoute> | null = null;

  private resizeCleanup: (() => void) | null = null;
  private eventCleanup: (() => void) | null = null;
  private queueUnsubscribers: Array<() => void> = [];

  private views: Map<TabType, BaseView> = new Map();
  private taskQueueView: TaskQueueView;
  private settingsView: SettingsView;
  private libraryScannerView: LibraryScannerView;

  private constructor() {
    this.taskQueueView = new TaskQueueView();
    this.settingsView = new SettingsView();
    this.libraryScannerView = new LibraryScannerView();

    this.views.set("tasks", this.taskQueueView);
    this.views.set("settings", this.settingsView);
    this.views.set("scanner", this.libraryScannerView);
  }

  public static getInstance(): MainWindow {
    if (!MainWindow._instance) {
      MainWindow._instance = new MainWindow();
    }
    return MainWindow._instance;
  }

  public onNavigationChange(listener: () => void): () => void {
    this.navigationListeners.add(listener);
    return () => this.navigationListeners.delete(listener);
  }

  private notifyNavigationChange(): void {
    for (const listener of Array.from(this.navigationListeners)) {
      try {
        listener();
      } catch (error) {
        ztoolkit.log("[zotero-aiuto] Navigation subscriber failed:", error);
      }
    }
  }

  public getCurrentRoute(): NavRoute {
    if (this.activeTab === "settings") {
      if (this.activeSettingsCategory === "templates") {
        const resolvedTemplateId =
          this.activeTemplateId || TemplateStore.listTemplates()[0]?.id || "";
        if (resolvedTemplateId) {
          this.activeTemplateId = resolvedTemplateId;
          return `template:${resolvedTemplateId}`;
        }
        return "settings:templates";
      }
      if (this.activeSettingsCategory === "modelPlatform") {
        return "settings:modelServices";
      }
      if (this.activeSettingsCategory === "autoScan") {
        return "settings:automation";
      }
      if (this.activeSettingsCategory === "generalData") {
        return "settings:general";
      }
      return `settings:${this.activeSettingsCategory}`;
    }
    return this.activeTab;
  }

  /**
   * 打开主窗口
   */
  public async open(
    initialTab: TabType = "tasks",
    options?: { collectionId?: number; settingsCategory?: SettingCategory },
  ): Promise<void> {
    if (options?.collectionId && options.collectionId > 0) {
      this.libraryScannerView.setPreselectedCollectionId(options.collectionId);
    }

    if (this.isOpening) {
      this.activeTab = initialTab;
      if (options?.settingsCategory) {
        this.activeSettingsCategory = options.settingsCategory;
        this.settingsView.setCategory(options.settingsCategory);
      }
      return;
    }

    if (this.isOpen) {
      if (!this.isDialogActive()) {
        this.onUnload();
      } else {
        if (options?.settingsCategory && initialTab === "settings") {
          void this.navigateToSettings(options.settingsCategory);
        } else {
          this.switchTab(initialTab, Boolean(options?.collectionId));
        }
        try {
          this.dialog?.window?.focus?.();
        } catch (e) {
          ztoolkit.log("[zotero-aiuto] 聚焦已打开窗口失败:", e);
        }
        return;
      }
    }

    if (options?.settingsCategory) {
      this.activeSettingsCategory = options.settingsCategory;
      this.settingsView.setCategory(options.settingsCategory);
    }

    this.isOpening = true;
    this.activeTab = initialTab;

    try {
      const dialogData: { [key: string]: any } = {
        loadCallback: () => {
          this.onLoad();
          try {
            this.initAttempts = 0;
            this.initializeUI();
            this.applyRootThemeClass();
          } catch (e) {
            ztoolkit.log("[zotero-aiuto] 初始化 UI 异常:", e);
          }
        },
        unloadCallback: () => {
          this.onUnload();
        },
      };
      const dialogSize = this.getAdaptiveDialogSize();
      this.useCompactLayout = dialogSize.compact;

      this.dialog = this.createToolkitDialog(1, 1)
        .addCell(0, 0, {
          tag: "div",
          id: "zotero-aiuto-main-window",
          styles: {
            width: "100%",
            height: "100%",
            minHeight: "0",
            overflow: "hidden",
            position: "relative",
            backgroundColor: "var(--ai-bg)",
            boxSizing: "border-box",
          },
        })
        .setDialogData(dialogData)
        .open(getString("main-window-title"), {
          width: dialogSize.width,
          height: dialogSize.height,
          centerscreen: true,
          resizable: true,
          noDialogMode: true,
        });
      this.isOpen = true;

      await Zotero.Promise.delay(150);
      if (this.isDialogActive() && !this.uiInitialized && !this.viewContainer) {
        this.initAttempts = 0;
        this.initializeUI();
      }
    } catch (error) {
      this.cleanupFailedOpen();
      throw error;
    } finally {
      this.isOpening = false;
    }
  }

  private createToolkitDialog(row: number, column: number): any {
    const opener = this.getOpenDialogHost();
    const dialog = new ztoolkit.Dialog(row, column) as any;
    const originalGetGlobal =
      typeof dialog.getGlobal === "function"
        ? dialog.getGlobal.bind(dialog)
        : null;

    dialog.getGlobal = (key: string) => {
      if (key === "openDialog") {
        return opener.openDialog!.bind(opener);
      }
      return originalGetGlobal ? originalGetGlobal(key) : undefined;
    };

    return dialog;
  }

  private getOpenDialogHost(): OpenDialogWindow {
    const mainWindow = Zotero.getMainWindow();
    const opener = (mainWindow.document?.defaultView ||
      mainWindow) as OpenDialogWindow;

    if (!opener || typeof opener.openDialog !== "function") {
      const error = new Error(
        getString("main-window-error-open-dialog-unavailable"),
      );
      ztoolkit.log("[zotero-aiuto] 打开主窗口失败:", error);
      throw error;
    }

    return opener;
  }

  private getAdaptiveDialogSize(): AdaptiveDialogSize {
    const { width: screenWidth, height: screenHeight } =
      this.getAvailableScreenSize();
    const lowResolution = screenWidth <= 1440 || screenHeight <= 900;
    const targetWidth = 1140;
    const targetHeight = 820;
    const horizontalMargin = lowResolution ? 96 : 160;
    const verticalMargin = lowResolution ? 128 : 160;
    const width = this.clampDialogDimension(
      screenWidth,
      targetWidth,
      horizontalMargin,
      680,
    );
    const height = this.clampDialogDimension(
      screenHeight,
      targetHeight,
      verticalMargin,
      480,
    );

    return {
      width,
      height,
      compact: lowResolution || width < 900 || height < 700,
    };
  }

  private getAvailableScreenSize(): { width: number; height: number } {
    const fallback = { width: 1280, height: 800 };
    try {
      const mainWindow = Zotero.getMainWindow() as Window | null;
      const screenInfo = mainWindow?.screen;
      const width =
        this.getPositiveNumber(screenInfo?.availWidth) ||
        this.getPositiveNumber(screenInfo?.width) ||
        fallback.width;
      const height =
        this.getPositiveNumber(screenInfo?.availHeight) ||
        this.getPositiveNumber(screenInfo?.height) ||
        fallback.height;
      return { width, height };
    } catch {
      return fallback;
    }
  }

  private getPositiveNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0
      ? value
      : 0;
  }

  private clampDialogDimension(
    available: number,
    target: number,
    margin: number,
    minimum: number,
  ): number {
    const safeMaximum = Math.max(
      Math.min(minimum, available),
      available - margin,
    );
    return Math.round(Math.min(target, safeMaximum));
  }

  public refreshTheme(): void {
    this.applyRootThemeClass();
  }

  private applyRootThemeClass(): void {
    try {
      const win = this.dialog?.window as Window | undefined;
      const root = win?.document.getElementById(
        "zotero-aiuto-main-window",
      ) as HTMLElement | null;
      if (root) {
        applyThemeToElement(root, win);
        root.classList.toggle(THEME_COMPACT_CLASS, this.useCompactLayout);
      }
      const portal = win?.document.getElementById(
        "zotero-aiuto-select-portal",
      ) as HTMLElement | null;
      if (portal) {
        applyThemeToElement(portal, win);
      }
    } catch (e) {
      ztoolkit.log("[zotero-aiuto] 初始化主题类失败", e);
    }
  }

  private cleanupFailedOpen(): void {
    const dialog = this.dialog;
    this.dialog = null;
    this.isOpen = false;
    this.resetUIState();
    this.notifyNavigationChange();

    if (this.isDialogHandleActive(dialog)) {
      try {
        dialog.window.close();
      } catch (e) {
        ztoolkit.log("[zotero-aiuto] 清理失败的主窗口时关闭窗口失败:", e);
      }
    }
  }

  private isDialogActive(): boolean {
    return this.isDialogHandleActive(this.dialog);
  }

  private isDialogHandleActive(dialog: any): boolean {
    try {
      return !!dialog?.window && !dialog.window.closed;
    } catch {
      return false;
    }
  }

  private teardownListeners(): void {
    if (this.resizeCleanup) {
      this.resizeCleanup();
      this.resizeCleanup = null;
    }
    if (this.eventCleanup) {
      this.eventCleanup();
      this.eventCleanup = null;
    }
    for (const unsub of this.queueUnsubscribers) {
      try {
        unsub();
      } catch {
        // Ignore unsubscribe error
      }
    }
    this.queueUnsubscribers = [];
  }

  private resetUIState(): void {
    this.teardownListeners();
    this.isNavigating = false;
    this.uiInitialized = false;
    this.uiInitializing = false;
    this.initAttempts = 0;
    this.viewContainer = null;
    this.scaffold = null;

    this.views.forEach((view) => {
      view.destroy();
    });
  }

  private buildSidebarSections(): Array<SidebarSectionDescriptor<NavRoute>> {
    const templates = TemplateStore.listTemplates();
    return [
      {
        id: "workspace",
        label: getString("sidebar-section-workspace"),
        items: [
          {
            id: "tasks",
            label: getString("main-window-tab-tasks"),
            icon: "tasks",
          },
          {
            id: "scanner",
            label: getString("main-window-tab-scanner"),
            icon: "scanner",
          },
        ],
      },
      {
        id: "templates",
        label: getString("settings-nav-templates"),
        collapsible: true,
        collapsed: this.templatesCollapsed,
        toggleLabel: getString("sidebar-templates-toggle"),
        scrollable: true,
        emptyText: getString("sidebar-templates-empty"),
        onToggleCollapse: (collapsed) => {
          this.templatesCollapsed = collapsed;
        },
        headerActions: [
          {
            id: "sidebar-templates-add-btn",
            icon: "plus",
            title: getString("sidebar-templates-add"),
            onClick: () => {
              void this.handleCreateTemplateFromSidebar();
            },
          },
          {
            id: "sidebar-templates-more-btn",
            icon: "more-horizontal",
            title: getString("sidebar-templates-more"),
            onClick: (_event, button) => {
              this.openTemplatesMoreMenu(button);
            },
          },
        ],
        items: templates.map((template) => ({
          id: `template:${template.id}` as NavRoute,
          label: template.name,
          statusDot: template.enabled ? "enabled" : "disabled",
          indented: true,
        })),
      },
      {
        id: "settings",
        label: getString("sidebar-section-settings"),
        items: [
          {
            id: "settings:modelServices",
            label: getString("settings-nav-model-services"),
            icon: "models",
          },
          {
            id: "settings:automation",
            label: getString("settings-nav-automation"),
            icon: "autoscan",
          },
          {
            id: "settings:general",
            label: getString("settings-nav-general"),
            icon: "general",
          },
        ],
      },
    ];
  }

  /**
   * 刷新侧边栏模板子列表（保留折叠状态并同步高亮）
   */
  public refreshSidebarTemplates(activeTemplateId?: string): void {
    if (activeTemplateId !== undefined) {
      this.activeTemplateId = activeTemplateId || null;
    }
    if (!this.scaffold) return;
    this.scaffold.updateSections(
      this.buildSidebarSections(),
      this.getCurrentRoute(),
    );
  }

  /**
   * 模板变更后统一同步：状态列 + 右键菜单 + 侧边栏
   */
  public notifyTemplatesChanged(activeTemplateId?: string): void {
    this.refreshSidebarTemplates(activeTemplateId);
    try {
      syncTemplateStatusColumns();
    } catch {
      // Ignore in headless environments
    }
    void import("../../hooks")
      .then(({ refreshTemplateContextMenus }) => {
        refreshTemplateContextMenus();
      })
      .catch((error) => {
        ztoolkit.log("[zotero-aiuto] 刷新右键菜单失败:", error);
      });
  }

  /**
   * 以模态弹窗打开「关于」页面
   */
  public openAboutModal(): void {
    const doc = this.dialog?.window?.document as Document | undefined;
    if (!doc) {
      void this.navigateToSettings("about");
      return;
    }
    const contentHost = createHtmlElement(doc, "div", {
      className: "ai-about-modal-host",
    });
    const aboutPage = new AboutPage(contentHost);
    aboutPage.render();

    const closeBtn = createButton({
      label: getString("ui-modal-close"),
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => handle.close(),
    });

    const handle = openModalSheet({
      title: getString("settings-about-clean-title"),
      body: contentHost,
      footer: [closeBtn],
      width: "680px",
      doc,
    });
  }

  private async handleCreateTemplateFromSidebar(): Promise<void> {
    if (!(await this.canLeaveActiveView())) return;
    const existingIds = new Set(TemplateStore.listTemplates().map((t) => t.id));
    let id = `custom-${Date.now()}`;
    while (existingIds.has(id)) {
      id = `custom-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    }
    const newTemplate: ProcessingTemplate = {
      id,
      name: getString("settings-templates-default-new-name"),
      description: "",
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
        enabled: false,
        logic: "OR",
        conditions: [],
      },
      steps: [
        {
          id: "step-1",
          name: getString("settings-templates-default-new-name"),
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}\n\n{{abstract}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[AI] {{title}}",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      registerStatusColumn: true,
    };

    const saved = TemplateStore.saveTemplate(newTemplate);
    this.activeTemplateId = saved.id;
    this.settingsView.reloadTemplatesPage(saved.id);
    this.notifyTemplatesChanged(saved.id);
    this.commitRoute(`template:${saved.id}`, true);
  }

  private openTemplatesMoreMenu(anchor: HTMLButtonElement): void {
    const doc =
      anchor.ownerDocument || (this.dialog?.window?.document as Document);
    if (!doc) return;
    createPopoverMenu(
      anchor,
      [
        {
          label: getString("settings-templates-import"),
          icon: "upload",
          onClick: () => {
            void this.openSidebarImportTemplatesModal(doc);
          },
        },
        {
          label: getString("settings-templates-export-all"),
          icon: "download",
          onClick: () => {
            this.openSidebarExportAllTemplatesModal(doc);
          },
        },
        { separator: true },
        {
          label: getString("sidebar-templates-restore-builtins"),
          icon: "rotate-ccw",
          onClick: () => {
            void this.confirmRestoreBuiltinTemplates(doc);
          },
        },
      ],
      doc,
    );
  }

  private async openSidebarImportTemplatesModal(doc: Document): Promise<void> {
    if (!(await this.canLeaveActiveView())) return;

    const body = createHtmlElement(doc, "div", {
      className: "ai-json-modal-body",
    });
    const descEl = createHtmlElement(doc, "p", {
      className: "ai-json-modal-desc",
      textContent: getString("settings-templates-import-desc"),
    });
    const textarea = createHtmlElement(doc, "textarea", {
      className: "ai-textarea ai-json-textarea",
      attributes: {
        rows: "12",
        placeholder: getString("settings-templates-import-placeholder"),
      },
    });
    const statusEl = createHtmlElement(doc, "div", {
      className: "ai-json-status",
      textContent: getString("settings-templates-import-status-empty"),
    });

    const fileInput = createHtmlElement(doc, "input", {
      attributes: {
        type: "file",
        accept: ".json,application/json",
      },
      styles: { display: "none" },
    });
    const fileNameLabel = createHtmlElement(doc, "span", {
      className: "ai-json-file-name",
    });
    const chooseFileBtn = createButton({
      label: getString("settings-templates-import-choose-file"),
      icon: "folder-open",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => fileInput.click(),
    });

    const cancelBtn = createButton({
      label: getString("ui-confirm-cancel"),
      variant: "secondary",
      doc,
    });
    const importBtn = createButton({
      label: getString("settings-templates-import-confirm"),
      icon: "upload",
      variant: "primary",
      disabled: true,
      doc,
    });

    const validateJson = (): boolean => {
      const raw = textarea.value.trim();
      if (!raw) {
        statusEl.className = "ai-json-status";
        statusEl.textContent = getString(
          "settings-templates-import-status-empty",
        );
        importBtn.disabled = true;
        return false;
      }
      try {
        const parsed = importTemplatesFromJson(raw);
        statusEl.className = "ai-json-status ai-json-status--ok";
        statusEl.textContent =
          parsed.length === 1
            ? getString("settings-templates-import-status-valid-single", {
                args: { name: parsed[0].name },
              })
            : getString("settings-templates-import-status-valid-collection", {
                args: { count: parsed.length },
              });
        importBtn.disabled = false;
        return true;
      } catch (error: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString(
          "settings-templates-import-status-invalid",
          { args: { message: error?.message || String(error) } },
        );
        importBtn.disabled = true;
        return false;
      }
    };

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      file
        .text()
        .then((text) => {
          textarea.value = text;
          fileNameLabel.textContent = getString(
            "settings-templates-import-file-loaded",
            { args: { name: file.name } },
          );
          validateJson();
        })
        .catch((error: any) => {
          statusEl.className = "ai-json-status ai-json-status--error";
          statusEl.textContent = getString(
            "settings-templates-import-file-read-failed",
            { args: { message: error?.message || String(error) } },
          );
        });
    });

    textarea.addEventListener("input", validateJson);

    const toolbar = createHtmlElement(doc, "div", {
      className: "ai-json-modal-toolbar",
      children: [chooseFileBtn, fileInput, fileNameLabel],
    });
    body.append(descEl, toolbar, textarea, statusEl);

    const handle = openModalSheet({
      title: getString("settings-templates-import-title"),
      body,
      footer: [cancelBtn, importBtn],
      width: "640px",
      doc,
    });

    cancelBtn.addEventListener("click", () => handle.close());
    importBtn.addEventListener("click", () => {
      if (!validateJson()) return;
      try {
        const imported = TemplateStore.importTemplates(textarea.value.trim());
        const targetId = imported[0]?.id;
        if (targetId) {
          this.settingsView.reloadTemplatesPage(targetId);
          this.notifyTemplatesChanged(targetId);
          this.commitRoute(`template:${targetId}`, true);
        } else {
          this.notifyTemplatesChanged();
        }
        handle.close();
        new ztoolkit.ProgressWindow(config.addonName, { closeTime: 2200 })
          .createLine({
            text: getString("settings-templates-import-success", {
              args: { count: imported.length },
            }),
            type: "success",
          })
          .show();
      } catch (error: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString("settings-templates-import-failed", {
          args: { message: error?.message || String(error) },
        });
      }
    });
  }

  private openSidebarExportAllTemplatesModal(doc: Document): void {
    const json = exportAllTemplatesJson(TemplateStore.listTemplates());
    const textarea = createHtmlElement(doc, "textarea", {
      className: "ai-textarea ai-json-textarea",
      attributes: {
        rows: "14",
        readonly: "true",
      },
    });
    textarea.value = json;

    const copyBtn = createButton({
      label: getString("task-queue-action-copy-error"),
      icon: "copy",
      variant: "secondary",
      doc,
      onClick: () => {
        try {
          Zotero.Utilities.Internal.copyTextToClipboard(json);
          new ztoolkit.ProgressWindow(config.addonName, { closeTime: 1800 })
            .createLine({
              text: getString("library-scanner-copied"),
              type: "success",
            })
            .show();
        } catch {
          textarea.select();
        }
      },
    });
    const closeBtn = createButton({
      label: getString("ui-modal-close"),
      variant: "primary",
      doc,
      onClick: () => handle.close(),
    });

    const handle = openModalSheet({
      title: getString("settings-templates-export-all-title"),
      body: textarea,
      footer: [copyBtn, closeBtn],
      width: "640px",
      doc,
    });
  }

  private async confirmRestoreBuiltinTemplates(doc: Document): Promise<void> {
    if (!(await this.canLeaveActiveView())) return;
    const confirmed = await openConfirmSheet({
      title: getString("sidebar-templates-restore-builtins-title"),
      message: getString("sidebar-templates-restore-builtins-message"),
      confirmLabel: getString("sidebar-templates-restore-builtins"),
      doc,
    });
    if (!confirmed) return;

    const builtins = getBuiltinProcessingTemplates();
    for (const builtin of builtins) {
      TemplateStore.resetBuiltinTemplate(builtin.id);
    }
    const nextId =
      this.activeTemplateId && TemplateStore.getTemplate(this.activeTemplateId)
        ? this.activeTemplateId
        : builtins[0]?.id;
    this.settingsView.reloadTemplatesPage(nextId);
    this.notifyTemplatesChanged(nextId);
    new ztoolkit.ProgressWindow(config.addonName, { closeTime: 2200 })
      .createLine({
        text: getString("sidebar-templates-restore-builtins-success", {
          args: { count: builtins.length },
        }),
        type: "success",
      })
      .show();
  }

  private initializeUI(): void {
    if (this.uiInitialized || this.uiInitializing) return;
    this.uiInitializing = true;

    const dialog = this.dialog;
    if (!this.isDialogHandleActive(dialog)) {
      this.uiInitializing = false;
      return;
    }

    const win = dialog.window as Window;
    const doc = win.document;
    const tryInit = () => {
      if (this.dialog !== dialog || !this.isDialogHandleActive(dialog)) {
        this.uiInitializing = false;
        return;
      }

      const host = doc.getElementById(
        "zotero-aiuto-main-window",
      ) as HTMLElement;

      if (!host) {
        if (this.initAttempts < this.maxInitAttempts) {
          this.initAttempts++;
          setTimeout(tryInit, 50);
          return;
        }

        ztoolkit.log("[zotero-aiuto] 无法找到主窗口脚手架宿主元素");
        this.uiInitializing = false;
        return;
      }

      applyThemeToElement(host, win);
      host.classList.toggle(THEME_COMPACT_CLASS, this.useCompactLayout);

      this.injectStyles();

      this.scaffold = createUnifiedWindowScaffold(
        host,
        this.buildSidebarSections(),
        (route) => {
          void this.navigateToRoute(route);
        },
        {
          brandLabel: config.addonName,
          brandIcon: "sparkles",
          footer: {
            label: `${config.addonName} v${version}`,
            icon: "about",
            title: getString("sidebar-footer-about-title", {
              args: { name: config.addonName },
            }),
            onClick: () => this.openAboutModal(),
          },
        },
      );
      this.viewContainer = this.scaffold.viewPort;

      this.renderViews();
      this.commitRoute(this.getCurrentRoute(), true);
      this.bindResizeObserver(win, host);
      this.bindTaskQueueBadge();
      this.bindTemplateEvents(doc);

      this.uiInitialized = true;
      this.uiInitializing = false;
      this.notifyNavigationChange();
    };

    this.initAttempts = 0;
    tryInit();
  }

  private bindResizeObserver(win: Window, host: HTMLElement): void {
    if (this.resizeCleanup) {
      this.resizeCleanup();
    }
    const updateCompact = () => {
      const compact = win.innerWidth < 900 || win.innerHeight < 700;
      this.useCompactLayout = compact;
      host.classList.toggle(THEME_COMPACT_CLASS, compact);
    };
    win.addEventListener("resize", updateCompact);
    this.resizeCleanup = () => win.removeEventListener("resize", updateCompact);
  }

  private bindTemplateEvents(doc: Document): void {
    if (this.eventCleanup) {
      this.eventCleanup();
    }
    const onTemplatesChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ activeTemplateId?: string }>)
        ?.detail;
      this.refreshSidebarTemplates(detail?.activeTemplateId);
    };
    doc.addEventListener(TEMPLATES_CHANGED_EVENT, onTemplatesChanged);
    this.eventCleanup = () => {
      doc.removeEventListener(TEMPLATES_CHANGED_EVENT, onTemplatesChanged);
    };
  }

  private bindTaskQueueBadge(): void {
    try {
      const manager = TaskQueueManager.getInstance();
      const refreshBadge = () => {
        if (!this.scaffold) return;
        try {
          const stats = manager.getStats();
          const activeCount = stats.pending + stats.priority + stats.processing;
          this.scaffold.setBadge("tasks", activeCount);
        } catch {
          // Ignore badge refresh errors during teardown
        }
      };

      refreshBadge();
      this.queueUnsubscribers.push(
        manager.onProgress(refreshBadge),
        manager.onComplete(refreshBadge),
        manager.onRemoved(refreshBadge),
      );
    } catch (error) {
      ztoolkit.log("[zotero-aiuto] 订阅任务队列徽标失败:", error);
    }
  }

  private injectStyles(): void {
    if (!this.isDialogActive()) return;
    const doc = this.dialog.window.document as Document;
    const documentElement = doc.documentElement as HTMLElement | null;
    if (documentElement) {
      documentElement.style.height = "100%";
    }
    if (doc.body) {
      doc.body.style.height = "100%";
      doc.body.style.margin = "0";
    }
    ensureThemeStyles(doc, { includeBaseStyles: true });
  }

  private renderViews(): void {
    if (!this.viewContainer) return;

    const hostDoc = this.viewContainer.ownerDocument || undefined;
    this.views.forEach((view) => {
      const viewElement = view.render(hostDoc);
      viewElement.classList.add("ai-view-pane");
      viewElement.style.display = "none";
      this.viewContainer!.appendChild(viewElement);
    });
  }

  private async canLeaveActiveView(): Promise<boolean> {
    const currentView = this.views.get(this.activeTab);
    if (!currentView) return true;
    return await currentView.canLeave();
  }

  /**
   * 异步导航到指定 Sidebar 路由（带未保存草稿 canLeave 守卫）
   */
  public async navigateToRoute(
    route: NavRoute,
    force: boolean = false,
  ): Promise<void> {
    if (this.isNavigating) return;
    if (!force && route === this.getCurrentRoute()) return;

    this.isNavigating = true;
    try {
      if (!force && route !== this.getCurrentRoute()) {
        const allowed = await this.canLeaveActiveView();
        if (!allowed) return;
      }
      this.commitRoute(route, force);
    } finally {
      this.isNavigating = false;
    }
  }

  private commitRoute(route: NavRoute, force: boolean = false): void {
    const { tab, category } = parseRoute(route);
    const prevTab = this.activeTab;

    if (prevTab !== tab) {
      this.views.get(prevTab)?.hide();
    }

    this.activeTab = tab;
    if (route.startsWith("template:")) {
      this.activeTemplateId = route.slice("template:".length) || null;
      this.activeSettingsCategory = "templates";
      if (this.activeTemplateId) {
        this.settingsView.selectTemplate(this.activeTemplateId);
      }
      this.settingsView.setCategory("templates", force);
    } else if (category) {
      this.activeSettingsCategory = category;
      if (category === "templates") {
        if (!this.activeTemplateId) {
          this.activeTemplateId = TemplateStore.listTemplates()[0]?.id || null;
        }
        if (this.activeTemplateId) {
          this.settingsView.selectTemplate(this.activeTemplateId);
        }
        this.settingsView.setCategory("templates", force);
      } else {
        this.activeTemplateId = null;
        this.settingsView.setCategory(category, force);
      }
    }

    this.scaffold?.setActive(this.getCurrentRoute());

    const nextView = this.views.get(tab);
    if (nextView) {
      nextView.show();
    }

    if (this.uiInitialized) {
      this.notifyNavigationChange();
    }
  }

  /**
   * 切换顶层标签页（保持同步向后兼容；若当前视图重写了 canLeave 则走异步守卫）
   */
  public switchTab(tabId: TabType, force: boolean = false): void {
    const targetRoute: NavRoute =
      tabId === "settings" ? `settings:${this.activeSettingsCategory}` : tabId;

    if (!force && targetRoute === this.getCurrentRoute()) {
      return;
    }

    const currentView = this.views.get(this.activeTab);
    const hasCustomGuard =
      !force &&
      currentView &&
      currentView.canLeave !== BaseView.prototype.canLeave;

    if (hasCustomGuard) {
      void this.navigateToRoute(targetRoute, force);
      return;
    }

    this.commitRoute(targetRoute, force);
  }

  /**
   * 导航到指定设置分类
   */
  public async navigateToSettings(
    category: SettingCategory,
    force: boolean = false,
  ): Promise<void> {
    await this.navigateToRoute(`settings:${category}`, force);
  }

  /**
   * 打开主窗口并直达指定设置分类
   */
  public async openSettingsCategory(category: SettingCategory): Promise<void> {
    await this.open("settings", { settingsCategory: category });
  }

  public openLibraryScanner(target: AiNoteKind): void {
    this.libraryScannerView.setScanTarget(target);
    this.switchTab("scanner", true);
  }

  public async openLibraryScannerForCollection(
    collectionId: number,
  ): Promise<void> {
    await this.open("scanner", { collectionId });
  }

  public close(): void {
    if (this.dialog) {
      this.dialog.window?.close?.();
    }
  }

  private onLoad(): void {
    ztoolkit.log("[zotero-aiuto] 主窗口已加载");
  }

  private onUnload(): void {
    this.isOpen = false;
    this.isOpening = false;
    this.dialog = null;
    this.resetUIState();
    this.notifyNavigationChange();

    ztoolkit.log("[zotero-aiuto] 主窗口已关闭");
  }

  public getTaskQueueView(): TaskQueueView {
    return this.taskQueueView;
  }

  public getSettingsView(): SettingsView {
    return this.settingsView;
  }

  public getLibraryScannerView(): LibraryScannerView {
    return this.libraryScannerView;
  }

  public isWindowOpen(): boolean {
    return this.isOpen && this.isDialogActive();
  }

  public getDialogWindow(): Window | null {
    return this.isDialogActive() ? (this.dialog.window as Window) : null;
  }
}
