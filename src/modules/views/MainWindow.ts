/**
 * ================================================================
 * 主窗口容器
 * ================================================================
 *
 * 精简后的 3 视图结构：
 * - TaskQueueView (tasks): 任务队列管理（默认入口）
 * - SettingsView (settings): 设置与提示词管理
 * - LibraryScannerView (scanner): 手动批量扫描
 *
 * @module MainWindow
 */

import { config } from "../../../package.json";
import { TaskQueueView } from "./TaskQueueView";
import { SettingsView } from "./SettingsView";
import { LibraryScannerView } from "./LibraryScannerView";
import { BaseView } from "./BaseView";
import type { AiNoteKind } from "../aiNoteService";
import { getString } from "../../utils/locale";
import {
  createMainWindowScaffold,
  type MainTabDescriptor,
  type MainWindowScaffoldRefs,
} from "./layout/windowScaffold";

/**
 * 标签页类型
 */
export type TabType = "tasks" | "settings" | "scanner";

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

/**
 * 主窗口类
 *
 * 管理插件的主界面,提供多标签页视图切换
 */
export class MainWindow {
  /** 单例实例 */
  private static _instance: MainWindow | null = null;
  /** 对话框实例 */
  private dialog: any = null;

  /** 窗口是否打开 */
  private isOpen: boolean = false;
  /** 是否正在打开窗口（防抖并发 open）*/
  private isOpening: boolean = false;

  /** UI 初始化重试次数（用于等待异步渲染完成）*/
  private initAttempts = 0;
  /** UI 初始化最大重试次数 */
  private readonly maxInitAttempts = 60;

  /** UI 是否已成功初始化 */
  private uiInitialized: boolean = false;
  /** 是否正在执行初始化，避免并发重复渲染 */
  private uiInitializing: boolean = false;
  /** 小屏/低分辨率下使用更紧凑的主窗口布局 */
  private useCompactLayout: boolean = false;

  /** 当前激活的标签页 */
  private activeTab: TabType = "tasks";

  private navigationListeners = new Set<() => void>();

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

  /** 视图容器 */
  private viewContainer: HTMLElement | null = null;

  /** 标签页按钮容器 */
  private tabBar: HTMLElement | null = null;

  /** 固定式主窗口脚手架 */
  private scaffold: MainWindowScaffoldRefs<TabType> | null = null;

  /** 所有视图实例 */
  private views: Map<TabType, BaseView> = new Map();

  /** 任务队列视图 */
  private taskQueueView: TaskQueueView;

  /** 设置视图 */
  private settingsView: SettingsView;

  /** 库扫描视图 */
  private libraryScannerView: LibraryScannerView;

  /**
   * 构造函数
   */
  private constructor() {
    this.taskQueueView = new TaskQueueView();
    this.settingsView = new SettingsView();
    this.libraryScannerView = new LibraryScannerView();

    this.views.set("tasks", this.taskQueueView);
    this.views.set("settings", this.settingsView);
    this.views.set("scanner", this.libraryScannerView);
  }

  /** 获取主窗口单例 */
  public static getInstance(): MainWindow {
    if (!MainWindow._instance) {
      MainWindow._instance = new MainWindow();
    }
    return MainWindow._instance;
  }

  /**
   * 打开主窗口
   *
   * @param initialTab 初始显示的标签页,默认为 tasks
   * @param options 可选参数（例如打开 scanner 时预选合集）
   */
  public async open(
    initialTab: TabType = "tasks",
    options?: { collectionId?: number },
  ): Promise<void> {
    if (options?.collectionId && options.collectionId > 0) {
      this.libraryScannerView.setPreselectedCollectionId(options.collectionId);
    }

    if (this.isOpening) {
      this.activeTab = initialTab;
      return;
    }

    if (this.isOpen) {
      if (!this.isDialogActive()) {
        this.onUnload();
      } else {
        this.switchTab(initialTab, Boolean(options?.collectionId));
        try {
          this.dialog?.window?.focus?.();
        } catch (e) {
          ztoolkit.log("[zotero-aiuto] 聚焦已打开窗口失败:", e);
        }
        return;
      }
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
      if (
        this.isDialogActive() &&
        !this.uiInitialized &&
        (!this.tabBar || !this.viewContainer)
      ) {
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

  /**
   * 为当前 Dialog 实例绑定 openDialog，避免 toolkit 取出方法后脱离 Window 调用。
   */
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
    const targetWidth = 1100;
    const targetHeight = 800;
    const horizontalMargin = lowResolution ? 96 : 160;
    const verticalMargin = lowResolution ? 128 : 160;
    const width = this.clampDialogDimension(
      screenWidth,
      targetWidth,
      horizontalMargin,
      640,
    );
    const height = this.clampDialogDimension(
      screenHeight,
      targetHeight,
      verticalMargin,
      460,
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

  private applyRootThemeClass(): void {
    try {
      const root = this.dialog?.window.document.getElementById(
        "zotero-aiuto-main-window",
      );
      if (root && !root.classList.contains("zotero-aiuto-root")) {
        root.classList.add("zotero-aiuto-root");
      }

      let isDark = false;
      try {
        isDark = Services.prefs.getBoolPref("zotero.theme.dark", false);
      } catch {
        // Ignored
      }
      if (!isDark) {
        try {
          isDark = Services.prefs.getBoolPref("ui.systemUsesDarkTheme", false);
        } catch {
          // Ignored
        }
      }

      const win = Zotero.getMainWindow();
      if (!isDark && win && typeof win.matchMedia === "function") {
        try {
          const mq = win.matchMedia("(prefers-color-scheme: dark)");
          if (mq) {
            isDark = mq.matches;
          }
        } catch {
          // Ignored
        }
      }

      if (root) {
        root.classList.toggle("zotero-aiuto-compact", this.useCompactLayout);
        if (isDark) root.classList.add("zotero-aiuto-dark");
        else root.classList.remove("zotero-aiuto-dark");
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

  private resetUIState(): void {
    this.uiInitialized = false;
    this.uiInitializing = false;
    this.initAttempts = 0;
    this.tabBar = null;
    this.viewContainer = null;
    this.scaffold = null;

    this.views.forEach((view) => {
      view.destroy();
    });
  }

  /**
   * 初始化 UI
   */
  private initializeUI(): void {
    if (this.uiInitialized || this.uiInitializing) return;
    this.uiInitializing = true;

    const dialog = this.dialog;
    if (!this.isDialogHandleActive(dialog)) {
      this.uiInitializing = false;
      return;
    }

    const doc = dialog.window.document;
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

      host.classList.add("zotero-aiuto-root");
      host.classList.toggle("zotero-aiuto-compact", this.useCompactLayout);

      this.injectStyles();

      const tabs: Array<MainTabDescriptor<TabType>> = [
        { id: "tasks", label: getString("main-window-tab-tasks"), icon: "📋" },
        {
          id: "scanner",
          label: getString("main-window-tab-scanner"),
          icon: "🔍",
        },
        {
          id: "settings",
          label: getString("main-window-tab-settings"),
          icon: "⚙️",
        },
      ];
      this.scaffold = createMainWindowScaffold(host, tabs, (tabId) => {
        this.switchTab(tabId);
      });
      this.tabBar = this.scaffold.topNav;
      this.viewContainer = this.scaffold.viewPort;

      this.renderViews();
      this.switchTab(this.activeTab, true);

      this.uiInitialized = true;
      this.uiInitializing = false;
      this.notifyNavigationChange();
    };

    this.initAttempts = 0;
    tryInit();
  }

  /**
   * 注入样式
   */
  private injectStyles(): void {
    if (!this.isDialogActive()) return;
    const doc = this.dialog.window.document;
    const documentElement = doc.documentElement as HTMLElement | null;
    if (documentElement) {
      documentElement.style.height = "100%";
    }
    if (doc.body) {
      doc.body.style.height = "100%";
      doc.body.style.margin = "0";
    }
    let head = doc.head;
    if (!head && documentElement) {
      head = doc.createElement("head");
      documentElement.insertBefore(
        head,
        doc.body || documentElement.firstChild,
      );
    }
    if (!head) return;

    const baseLink = doc.createElement("link");
    baseLink.rel = "stylesheet";
    baseLink.href = `chrome://${config.addonRef}/content/outputWindow.css`;
    head.appendChild(baseLink);
    if (!doc.getElementById("zotero-aiuto-theme-css")) {
      const themeLink = doc.createElement("link");
      themeLink.id = "zotero-aiuto-theme-css";
      themeLink.rel = "stylesheet";
      themeLink.href = `chrome://${config.addonRef}/content/zotero-aiuto-theme.css`;
      head.appendChild(themeLink);
    }
  }

  /**
   * 渲染所有视图
   */
  private renderViews(): void {
    if (!this.viewContainer) return;

    this.views.forEach((view) => {
      const viewElement = view.render();
      viewElement.style.position = "absolute";
      viewElement.style.inset = "0";
      viewElement.style.width = "100%";
      viewElement.style.height = "100%";
      viewElement.style.minHeight = "0";
      viewElement.style.display = "none";
      this.viewContainer!.appendChild(viewElement);
    });
  }

  /**
   * 切换标签页
   */
  public switchTab(tabId: TabType, force: boolean = false): void {
    if (this.activeTab === tabId && !force) return;

    const currentView = this.views.get(this.activeTab);
    if (currentView && this.activeTab !== tabId) {
      currentView.hide();
    }

    this.activeTab = tabId;
    this.scaffold?.setMainNavVisible(true);
    this.updateTabButtons();

    const newView = this.views.get(tabId);
    if (newView) {
      newView.show();
    }
    if (this.uiInitialized) this.notifyNavigationChange();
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

  private updateTabButtons(): void {
    this.scaffold?.setActiveTab(this.activeTab);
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
