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

import { TaskQueueView } from "./TaskQueueView";
import { SettingsView, type SettingCategory } from "./SettingsView";
import { LibraryScannerView } from "./LibraryScannerView";
import { BaseView } from "./BaseView";
import type { AiNoteKind } from "../aiNoteService";
import { TaskQueueManager } from "../taskQueue";
import { getString } from "../../utils/locale";
import { TemplateStore } from "../templates/templateStore";
import {
  createUnifiedWindowScaffold,
  type SidebarSectionDescriptor,
  type UnifiedWindowScaffoldRefs,
} from "./layout/windowScaffold";
import {
  applyThemeToElement,
  ensureThemeStyles,
  THEME_COMPACT_CLASS,
} from "./ui/theme";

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
  private activeSettingsCategory: SettingCategory = "modelPlatform";
  private isNavigating: boolean = false;

  private navigationListeners = new Set<() => void>();

  private viewContainer: HTMLElement | null = null;
  private scaffold: UnifiedWindowScaffoldRefs<NavRoute> | null = null;

  private resizeCleanup: (() => void) | null = null;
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

  private getCurrentRoute(): NavRoute {
    if (this.activeTab === "settings") {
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
      if (!root) return;
      applyThemeToElement(root, win);
      root.classList.toggle(THEME_COMPACT_CLASS, this.useCompactLayout);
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
        items: TemplateStore.listTemplates().map((template) => ({
          id: `template:${template.id}` as NavRoute,
          label: template.name,
          icon: "templates" as const,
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
          brandLabel: getString("main-window-title"),
          brandIcon: "sparkles",
        },
      );
      this.viewContainer = this.scaffold.viewPort;

      this.renderViews();
      this.commitRoute(this.getCurrentRoute(), true);
      this.bindResizeObserver(win, host);
      this.bindTaskQueueBadge();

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
    if (category) {
      this.activeSettingsCategory = category;
      this.settingsView.setCategory(category, force);
    }
    if (route.startsWith("template:")) {
      this.settingsView.selectTemplate(route.slice("template:".length));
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
