import { getPref, setPref } from "../utils/prefs";
import { getString } from "../utils/locale";
import { getDefaultSummaryPrompt } from "../utils/prompts";
import { MainWindow } from "./views/MainWindow";
import { config } from "../../package.json";
import {
  DEFAULT_CONTEXT_MENU_COLLAPSED,
  DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF,
  DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF,
} from "./uiCustomization";

export async function registerPrefsScripts(_window: Window) {
  const slog = (...args: any[]) => {
    try {
      ztoolkit?.log?.(...args);
    } catch {
      console.log(...args);
    }
  };

  const logError = (label: string, error: any) => {
    try {
      const name = error?.name ? String(error.name) : "";
      const message = error?.message ? String(error.message) : String(error);
      const stack = error?.stack ? String(error.stack) : "";
      slog(`[zotero-aiuto][Prefs] ${label} failed: ${name} ${message}`);
      if (stack) {
        slog(`[zotero-aiuto][Prefs] ${label} stack:`, stack);
      }
    } catch {
      // ignore
    }
  };

  // Run each step independently so a failure doesn't break the "Open Main Window" button.
  try {
    initializeDefaultPrefs();
  } catch (e) {
    logError("initializeDefaultPrefs", e);
  }

  try {
    bindOpenMainWindowButton(_window); // 绑定打开主窗口按钮
  } catch (e) {
    logError("bindOpenMainWindowButton", e);
  }
}

/**
 * 初始化默认配置 - 在插件加载时立即执行
 * 确保即使 prefs.js 没有加载，也能有默认值
 */
function initializeDefaultPrefs() {
  const defaults: Record<string, any> = {
    temperature: "0.7",
    reasoningEffort: "default",
    stream: true,
    promptLanguage: "auto",
    outputLanguage: "",
    outputLanguageDomain: "general",
    summaryPrompt: getDefaultSummaryPrompt(),
    openTaskPanelOnSummon: false,
    contextMenuCollapsed: DEFAULT_CONTEXT_MENU_COLLAPSED,
    contextMenuItemVisibility: DEFAULT_CONTEXT_MENU_ITEM_VISIBILITY_PREF,
    contextMenuItemOrder: DEFAULT_CONTEXT_MENU_ITEM_ORDER_PREF,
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
      ztoolkit.log(`[zotero-aiuto][Prefs] 初始化配置失败: ${key}`, error);
      try {
        setPref(key as any, defaultValue);
      } catch (e) {
        ztoolkit.log(`[zotero-aiuto][Prefs] 强制设置配置失败: ${key}`, e);
      }
    }
  }
}

/**
 * 绑定"打开 zotero-aiuto 控制面板"按钮的点击事件
 *
 * 由主脚本主动找到 preferences.xhtml 中的按钮并绑定事件监听器，
 * 符合当前 Zotero 的 CSP 与偏好设置窗格加载规范。
 */
function bindOpenMainWindowButton(win: Window) {
  try {
    const doc = win.document;

    const slog = (...args: any[]) => {
      try {
        ztoolkit?.log?.(...args);
      } catch {
        console.log(...args);
      }
    };

    const buttonId = `${config.addonRef}-openMainWindow`;
    const maxAttempts = 50; // ~5s at 100ms interval
    let attempts = 0;

    let lastActivatedAt = 0;
    const handler = (event: Event) => {
      try {
        event.preventDefault?.();
        event.stopPropagation?.();
      } catch {
        // ignore
      }

      const now = Date.now();
      if (now - lastActivatedAt < 150) {
        return;
      }
      lastActivatedAt = now;

      slog("[zotero-aiuto][Prefs] Open main window button activated");

      try {
        const mainWindow = MainWindow.getInstance();
        void mainWindow.open("settings").catch((error) => {
          slog("[zotero-aiuto][Prefs] Failed to open main window:", error);

          const message =
            error instanceof Error ? error.message : String(error);
          new ztoolkit.ProgressWindow("zotero-aiuto", {
            closeOnClick: true,
            closeTime: 5000,
          })
            .createLine({
              text: getString("preferences-open-main-window-failed", {
                args: { message },
              }),
              type: "error",
            })
            .show();
        });
      } catch (error) {
        slog("[zotero-aiuto][Prefs] Failed to open main window:", error);

        const message = error instanceof Error ? error.message : String(error);
        new ztoolkit.ProgressWindow("zotero-aiuto", {
          closeOnClick: true,
          closeTime: 5000,
        })
          .createLine({
            text: getString("preferences-open-main-window-failed", {
              args: { message },
            }),
            type: "error",
          })
          .show();
      }
    };

    const tryBind = () => {
      attempts++;
      const button = doc.getElementById(buttonId) as any;

      if (!button) {
        if (attempts === 1) {
          slog(`[zotero-aiuto][Prefs] Waiting for button: ${buttonId}`);
        }
        if (attempts < maxAttempts) {
          win.setTimeout(tryBind, 100);
          return;
        }

        slog(
          `[zotero-aiuto][Prefs] Button not found after retries: ${buttonId}`,
        );
        return;
      }

      const oldListener = (button as any).__zoteroAiutoListener;
      if (oldListener) {
        try {
          button.removeEventListener("click", oldListener);
        } catch {
          // ignore
        }
        try {
          button.removeEventListener("command", oldListener);
        } catch {
          // ignore
        }
      }

      (button as any).__zoteroAiutoListener = handler;

      // XUL buttons trigger "command", while the current preference page uses "click".
      button.addEventListener("command", handler);
      button.addEventListener("click", handler);

      slog(`[zotero-aiuto][Prefs] Button bound: ${buttonId}`);
    };

    win.setTimeout(tryBind, 0);
  } catch (error) {
    try {
      ztoolkit?.log?.("[zotero-aiuto][Prefs] 绑定按钮事件时出错:", error);
    } catch {
      console.error("[zotero-aiuto][Prefs] 绑定按钮事件时出错:", error);
    }
  }
}
