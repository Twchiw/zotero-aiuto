/**
 * ================================================================
 * 视图基类
 * ================================================================
 *
 * 主要职责:
 * 1. 定义视图的生命周期方法
 * 2. 提供通用的 DOM 操作方法（默认使用容器所属 Document）
 * 3. 管理视图的可见性和状态
 * 4. 复用 ui/theme.ts 统一主题切换与暗黑检测
 * 5. 提供可选的导航离开守卫 canLeave()
 *
 * 生命周期:
 * constructor -> render -> mount -> show -> hide -> unmount -> destroy
 *
 * @module BaseView
 */

import {
  applyThemeToElement,
  createHtmlElement,
  detectDarkMode,
} from "./ui/theme";

/**
 * 视图基类
 */
export abstract class BaseView {
  /** 视图的根 DOM 元素 */
  protected container: HTMLElement | null = null;

  /** 首次渲染前注入的宿主文档 */
  protected hostDocument: Document | null = null;

  /** 视图是否已渲染 */
  protected isRendered: boolean = false;

  /** 视图是否可见 */
  protected isVisible: boolean = false;

  /** 视图的唯一 ID */
  protected viewId: string;

  constructor(viewId: string) {
    this.viewId = viewId;
  }

  protected abstract renderContent(): HTMLElement;

  protected onMount(): void {
    // 子类可覆盖
  }

  protected onShow(): void {
    // 子类可覆盖
  }

  protected onHide(): void {
    // 子类可覆盖
  }

  protected onDestroy(): void {
    // 子类可覆盖
  }

  /**
   * 导航离开当前视图前的守卫（如未保存草稿确认）
   */
  public async canLeave(): Promise<boolean> {
    return true;
  }

  protected getDoc(): Document {
    return (
      this.container?.ownerDocument ||
      this.hostDocument ||
      Zotero.getMainWindow().document
    );
  }

  public render(doc?: Document): HTMLElement {
    if (doc) {
      this.hostDocument = doc;
    }
    if (!this.isRendered) {
      this.container = this.renderContent();
      this.isRendered = true;
      this.onMount();
    }
    return this.container!;
  }

  public show(): void {
    if (this.container && !this.isVisible) {
      this.container.style.display = "flex";
      this.isVisible = true;
      this.onShow();
    }
  }

  public hide(): void {
    if (this.container && this.isVisible) {
      this.container.style.display = "none";
      this.isVisible = false;
      this.onHide();
    }
  }

  public destroy(): void {
    this.onDestroy();
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    this.container = null;
    this.hostDocument = null;
    this.isRendered = false;
    this.isVisible = false;
  }

  public getViewId(): string {
    return this.viewId;
  }

  public getContainer(): HTMLElement | null {
    return this.container;
  }

  /**
   * 统一复用 theme.ts 应用亮/暗主题作用域类
   */
  protected applyTheme(): void {
    if (!this.container) return;
    const isDark = applyThemeToElement(
      this.container,
      this.container.ownerDocument?.defaultView || undefined,
    );
    ztoolkit.log(
      `[zotero-aiuto] 已应用${isDark ? "暗色" : "亮色"}主题到 ${this.viewId}`,
    );
  }

  protected applyDarkThemeStyles(_element: HTMLElement): void {
    // 已由 CSS 变量与类选择器统一处理
  }

  protected applyLightThemeStyles(_element: HTMLElement): void {
    // 已由 CSS 变量与类选择器统一处理
  }

  protected isDarkMode(): boolean {
    return detectDarkMode(
      this.container?.ownerDocument?.defaultView || undefined,
    );
  }

  protected createElement<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    options: {
      id?: string;
      className?: string;
      styles?: Partial<CSSStyleDeclaration>;
      attributes?: Record<string, string>;
      innerHTML?: string;
      textContent?: string;
      children?: HTMLElement[];
    } = {},
    doc?: Document,
  ): HTMLElementTagNameMap[K] {
    const targetDoc = doc || this.getDoc();
    const element = createHtmlElement(targetDoc, tag, {
      id: options.id,
      className: options.className,
      styles: options.styles,
      attributes: options.attributes,
      textContent: options.textContent,
      children: options.children,
    });

    if (options.innerHTML) {
      element.innerHTML = options.innerHTML;
    }

    return element;
  }
}
