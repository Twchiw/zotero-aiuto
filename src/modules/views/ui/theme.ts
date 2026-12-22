/**
 * 主题检测、样式注入与 XHTML 元素创建辅助工具
 *
 * 统一封装暗黑模式检测与样式表幂等注入，确保主窗口对话框
 * 及挂载到 Zotero 主窗口上的模态弹窗都具备一致的亮/暗主题。
 */

import { config } from "../../../../package.json";
import { getPref } from "../../../utils/prefs";

export const HTML_NS = "http://www.w3.org/1999/xhtml";
export const SVG_NS = "http://www.w3.org/2000/svg";
export const THEME_STYLE_ELEMENT_ID = "zotero-aiuto-theme-css";
export const BASE_STYLE_ELEMENT_ID = "zotero-aiuto-output-css";
export const THEME_ROOT_CLASS = "zotero-aiuto-root";
export const THEME_DARK_CLASS = "zotero-aiuto-dark";
export const THEME_COMPACT_CLASS = "zotero-aiuto-compact";
const THEME_STYLE_CACHE_KEY = String(Date.now());

/**
 * 按插件主题设置 -> Zotero 主题偏好 -> 系统暗色偏好 -> matchMedia 顺序检测暗黑模式
 */
export function detectDarkMode(win?: Window): boolean {
  try {
    const userTheme = String(getPref("theme") || "")
      .trim()
      .toLowerCase();
    if (userTheme === "dark") return true;
    if (userTheme === "light") return false;
  } catch {
    // Ignore pref access errors in isolated tests
  }

  let isDark = false;

  try {
    try {
      isDark = Services.prefs.getBoolPref("zotero.theme.dark", false);
    } catch {
      // 偏好可能尚未初始化
    }

    if (!isDark) {
      try {
        // Gecko ui.systemUsesDarkTheme is an integer pref: 0=light, 1=dark, 2=system
        isDark = Services.prefs.getIntPref("ui.systemUsesDarkTheme", 2) === 1;
      } catch {
        // 使用系统主题作为默认值
      }
    }

    if (!isDark) {
      const targetWin =
        win ||
        (typeof Zotero !== "undefined" ? Zotero.getMainWindow?.() : undefined);
      if (targetWin && typeof targetWin.matchMedia === "function") {
        try {
          const mq = targetWin.matchMedia("(prefers-color-scheme: dark)");
          if (mq?.matches) {
            isDark = true;
          }
        } catch {
          // Ignore matchMedia failure in non-standard windows
        }
      }
    }
  } catch {
    // Ignore global access errors in tests
  }

  return isDark;
}

/**
 * 给指定根元素添加主题作用域类并根据暗黑模式切换 `.zotero-aiuto-dark`
 */
export function applyThemeToElement(el: HTMLElement, win?: Window): boolean {
  const isDark = detectDarkMode(
    win || el.ownerDocument?.defaultView || undefined,
  );
  el.classList.add(THEME_ROOT_CLASS);
  el.classList.toggle(THEME_DARK_CLASS, isDark);
  return isDark;
}

function getOrCreateHead(doc: Document): HTMLElement | null {
  if (doc.head) {
    return doc.head;
  }
  const existing = doc.querySelector?.("head") as HTMLElement | null;
  if (existing) {
    return existing;
  }
  const docEl = doc.documentElement as HTMLElement | null;
  if (!docEl) {
    return null;
  }
  const head = doc.createElementNS(HTML_NS, "head") as HTMLElement;
  docEl.insertBefore(head, doc.body || docEl.firstChild);
  return head;
}

/**
 * 幂等向指定 Document 注入主题样式表（可安全用于主窗口对话框和 Zotero 主窗口）
 */
export function ensureThemeStyles(
  doc: Document,
  options?: { includeBaseStyles?: boolean },
): void {
  if (!doc) return;
  const baseHref = `chrome://${config.addonRef}/content/outputWindow.css?v=${THEME_STYLE_CACHE_KEY}`;
  const themeHref = `chrome://${config.addonRef}/content/zotero-aiuto-theme.css?v=${THEME_STYLE_CACHE_KEY}`;

  const existingBase = doc.getElementById(
    BASE_STYLE_ELEMENT_ID,
  ) as HTMLLinkElement | null;
  const existingTheme = doc.getElementById(
    THEME_STYLE_ELEMENT_ID,
  ) as HTMLLinkElement | null;

  const needBase = Boolean(options?.includeBaseStyles) && !existingBase;
  const needTheme = !existingTheme;

  if (
    existingBase &&
    options?.includeBaseStyles &&
    existingBase.getAttribute("href") !== baseHref
  ) {
    existingBase.setAttribute("href", baseHref);
  }
  if (existingTheme && existingTheme.getAttribute("href") !== themeHref) {
    existingTheme.setAttribute("href", themeHref);
  }

  if (!needBase && !needTheme) {
    return;
  }

  const head = getOrCreateHead(doc);
  if (!head) return;

  if (needBase) {
    const baseLink = doc.createElementNS(HTML_NS, "link") as HTMLLinkElement;
    baseLink.id = BASE_STYLE_ELEMENT_ID;
    baseLink.rel = "stylesheet";
    baseLink.href = baseHref;
    head.appendChild(baseLink);
  }

  if (needTheme) {
    const themeLink = doc.createElementNS(HTML_NS, "link") as HTMLLinkElement;
    themeLink.id = THEME_STYLE_ELEMENT_ID;
    themeLink.rel = "stylesheet";
    themeLink.href = themeHref;
    head.appendChild(themeLink);
  }
}

export interface CreateHtmlElementOptions {
  id?: string;
  className?: string;
  textContent?: string;
  styles?: Partial<CSSStyleDeclaration>;
  attributes?: Record<string, string>;
  title?: string;
  children?: Array<Node | null | undefined>;
}

/**
 * 使用 XHTML 命名空间创建 HTML 元素，兼容 Zotero XUL/XML chrome 文档
 */
export function createHtmlElement<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  opts: CreateHtmlElementOptions = {},
): HTMLElementTagNameMap[K] {
  const el = doc.createElementNS(HTML_NS, tag) as HTMLElementTagNameMap[K];

  if (opts.id) {
    el.id = opts.id;
  }
  if (opts.className) {
    el.className = opts.className;
  }
  if (typeof opts.textContent === "string") {
    el.textContent = opts.textContent;
  }
  if (opts.title) {
    el.title = opts.title;
  }
  if (opts.styles) {
    Object.assign(el.style, opts.styles);
  }
  if (opts.attributes) {
    for (const [key, value] of Object.entries(opts.attributes)) {
      el.setAttribute(key, value);
    }
  }
  if (opts.children) {
    for (const child of opts.children) {
      if (child) {
        el.appendChild(child);
      }
    }
  }

  return el;
}
