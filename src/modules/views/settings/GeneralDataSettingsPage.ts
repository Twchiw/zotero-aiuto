/**
 * 通用与数据设置页
 *
 * 整合精简原 UiSettingsPage 与 DataSettingsPage，以及原提示词页的全局语言与学科口径：
 * - 输出语言与学科口径（promptLanguage、outputLanguage、outputLanguageDomain）
 * - 笔记 Markdown 样式主题（markdownTheme）与入队后打开任务面板（openTaskPanelOnSummon）
 * - 全量配置导入/导出（纳入 processingTemplates 与自动编排偏好，移除已退役键）
 * - 任务队列统计、清理、空 AI 笔记清理（兼容 AI-Template:* 与旧版 AI 笔记）与恢复默认
 */

import modelDefaults from "../../../utils/modelDefaults.json";
import { getString } from "../../../utils/locale";
import {
  OUTPUT_LANGUAGE_DOMAINS,
  getOutputLanguage,
  getOutputLanguageDomain,
  setOutputLanguage,
  setOutputLanguageDomain,
  type OutputLanguageDomain,
} from "../../../utils/outputLanguage";
import { clearPref, getPref, setPref } from "../../../utils/prefs";
import {
  getPromptLanguageOptions,
  normalizePromptLanguageSelection,
} from "../../../utils/promptLanguageSelect";
import {
  getDefaultPromptLanguagePreference,
  getDefaultSummaryPrompt,
  isKnownDefaultSummaryPrompt,
  PROMPT_VERSION,
} from "../../../utils/prompts";
import {
  isDeepReadNote,
  isRegularSummaryNote,
  isTemplateNote,
} from "../../aiNoteClassifier";
import { AutoScanManager } from "../../autoScanManager";
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import { TaskQueueManager } from "../../taskQueue";
import {
  createCard,
  createCheckbox,
  createFormGroup,
  createInput,
  createNotice,
  createSelect,
  createStyledButton,
} from "../ui/components";

const DEFAULT_MARKDOWN_THEME = "github";

const OUTPUT_LANGUAGE_DOMAIN_LABEL_IDS: Record<OutputLanguageDomain, string> = {
  general: "settings-output-language-domain-general",
  science: "settings-output-language-domain-science",
  engineering: "settings-output-language-domain-engineering",
  arts: "settings-output-language-domain-arts",
  business: "settings-output-language-domain-business",
  humanities: "settings-output-language-domain-humanities",
  medicine: "settings-output-language-domain-medicine",
  law: "settings-output-language-domain-law",
};

export class GeneralDataSettingsPage {
  private container: HTMLElement;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public render(): void {
    this.container.innerHTML = "";
    const doc = Zotero.getMainWindow().document;

    const title = doc.createElement("h2");
    title.textContent = getString("settings-general-data-title");
    Object.assign(title.style, {
      color: "#59c0bc",
      marginBottom: "20px",
      fontSize: "20px",
      borderBottom: "2px solid #59c0bc",
      paddingBottom: "10px",
    });
    this.container.appendChild(title);

    this.container.appendChild(
      createNotice(getString("settings-general-data-description"), "info"),
    );

    const section = doc.createElement("div");
    Object.assign(section.style, {
      maxWidth: "840px",
      display: "flex",
      flexDirection: "column",
      gap: "18px",
    });

    // 1. 语言与外观设置
    const prefsBody = doc.createElement("div");
    prefsBody.appendChild(this.renderDefaultPromptLanguageSetting());
    prefsBody.appendChild(this.renderOutputLanguageSetting());

    const currentTheme = (
      (getPref("markdownTheme") as string) || DEFAULT_MARKDOWN_THEME
    ).toString();
    const themeSelect = createSelect(
      "markdownTheme",
      [
        { value: "github", label: getString("settings-ui-theme-github") },
        {
          value: "redstriking",
          label: getString("settings-ui-theme-redstriking"),
        },
      ],
      currentTheme,
      (val) => {
        setPref("markdownTheme", val);
        void import("../../themeManager").then(({ themeManager }) => {
          themeManager.setCurrentTheme(val);
          themeManager.clearCache();
        });
      },
    );
    prefsBody.appendChild(
      createFormGroup(
        getString("settings-ui-sidebar-note-theme"),
        themeSelect,
        getString("settings-ui-sidebar-note-theme-help"),
      ),
    );

    const openTaskPanelOnSummon =
      (getPref("openTaskPanelOnSummon") as boolean) ?? false;
    const openPanelBox = createCheckbox(
      "openTaskPanelOnSummon",
      !!openTaskPanelOnSummon,
    );
    const openPanelCb = openPanelBox.querySelector(
      "#setting-openTaskPanelOnSummon",
    ) as HTMLInputElement | null;
    openPanelCb?.addEventListener("change", () => {
      setPref("openTaskPanelOnSummon", openPanelCb.checked);
    });
    prefsBody.appendChild(
      createFormGroup(
        getString("settings-ui-open-task-panel-on-summon"),
        openPanelBox,
        getString("settings-ui-open-task-panel-on-summon-help"),
      ),
    );

    section.appendChild(
      createCard(
        "generic",
        getString("settings-general-section-preferences"),
        prefsBody,
      ),
    );

    // 2. 任务统计与数据维护
    const dataBody = doc.createElement("div");
    const stats = this.getStats();
    const statsBox = doc.createElement("div");
    Object.assign(statsBox.style, {
      display: "grid",
      gridTemplateColumns: "repeat(3, 1fr)",
      gap: "12px",
      marginBottom: "16px",
    });

    const statConfigs = [
      {
        label: getString("settings-data-stat-total"),
        val: stats.total.toString(),
        icon: "📊",
      },
      {
        label: getString("settings-data-stat-completed"),
        val: stats.completed.toString(),
        icon: "✅",
      },
      {
        label: getString("settings-data-stat-failed"),
        val: stats.failed.toString(),
        icon: "⚠️",
      },
    ];
    statConfigs.forEach((s) => {
      statsBox.appendChild(
        createCard("stat", s.label, undefined, {
          value: s.val,
          icon: s.icon,
          accentColor: "#59c0bc",
        }),
      );
    });
    dataBody.appendChild(statsBox);

    const row1 = doc.createElement("div");
    Object.assign(row1.style, {
      display: "flex",
      flexWrap: "wrap",
      gap: "10px",
      marginBottom: "12px",
    });
    const btnClearDone = createStyledButton(
      getString("settings-data-clear-completed"),
      "#9e9e9e",
      "small",
    );
    btnClearDone.addEventListener("click", async () => {
      await TaskQueueManager.getInstance().clearCompleted();
      this.render();
      new ztoolkit.ProgressWindow(getString("settings-data-progress-title"))
        .createLine({
          text: getString("settings-data-clear-completed-done"),
          type: "success",
        })
        .show();
    });
    const btnClearAll = createStyledButton(
      getString("settings-data-clear-all"),
      "#f44336",
      "small",
    );
    btnClearAll.addEventListener("click", async () => {
      const ok = Services.prompt.confirm(
        Zotero.getMainWindow() as any,
        getString("settings-data-clear-all-title"),
        getString("settings-data-clear-all-confirm"),
      );
      if (!ok) return;
      await TaskQueueManager.getInstance().clearAll();
      this.render();
      new ztoolkit.ProgressWindow(getString("settings-data-progress-title"))
        .createLine({
          text: getString("settings-data-clear-all-done"),
          type: "success",
        })
        .show();
    });
    const btnClearEmpty = createStyledButton(
      getString("settings-data-clear-empty-all"),
      "#ff9800",
      "small",
    );
    btnClearEmpty.addEventListener("click", () => this.clearEmptyNotes());
    row1.appendChild(btnClearDone);
    row1.appendChild(btnClearAll);
    row1.appendChild(btnClearEmpty);
    dataBody.appendChild(row1);

    const row2 = doc.createElement("div");
    Object.assign(row2.style, {
      display: "flex",
      flexWrap: "wrap",
      gap: "10px",
    });
    const btnExport = createStyledButton(
      getString("settings-data-export-json"),
      "#2196f3",
      "small",
    );
    btnExport.addEventListener("click", () => this.exportSettings());
    const btnImport = createStyledButton(
      getString("settings-data-import-json"),
      "#673ab7",
      "small",
    );
    btnImport.addEventListener("click", () => this.importSettings());
    const btnResetAll = createStyledButton(
      getString("settings-data-reset-all"),
      "#9e9e9e",
      "small",
    );
    btnResetAll.addEventListener("click", () => this.resetAll());
    row2.appendChild(btnExport);
    row2.appendChild(btnImport);
    row2.appendChild(btnResetAll);
    dataBody.appendChild(row2);

    section.appendChild(
      createCard(
        "generic",
        getString("settings-general-section-data"),
        dataBody,
      ),
    );

    this.container.appendChild(section);
  }

  public renderDefaultPromptLanguageSetting(): HTMLElement {
    const currentSelection = getDefaultPromptLanguagePreference();
    const select = createSelect(
      "promptLanguage",
      getPromptLanguageOptions((key) => getString(key as any)),
      currentSelection,
      (value) => {
        const nextSelection = normalizePromptLanguageSelection(value);
        setPref("promptLanguage", nextSelection);

        const currentPrompt = getPref("summaryPrompt") as string | undefined;
        if (
          !currentPrompt?.trim() ||
          isKnownDefaultSummaryPrompt(currentPrompt)
        ) {
          setPref("summaryPrompt", getDefaultSummaryPrompt());
          setPref("promptVersion", PROMPT_VERSION);
        }
      },
    );

    return createFormGroup(
      getString("settings-prompts-language-label"),
      select,
      getString("settings-prompts-language-help"),
    );
  }

  public renderOutputLanguageSetting(): HTMLElement {
    const doc = Zotero.getMainWindow().document;
    const wrapper = doc.createElement("div");

    const input = createInput(
      "outputLanguage",
      "text",
      getOutputLanguage(),
      getString("settings-output-language-placeholder"),
    );
    const saveOutputLanguage = () => {
      setOutputLanguage(input.value);
    };
    input.addEventListener("change", saveOutputLanguage);
    input.addEventListener("blur", saveOutputLanguage);

    wrapper.appendChild(
      createFormGroup(
        getString("settings-output-language-label"),
        input,
        getString("settings-output-language-help"),
      ),
    );

    const domainSelect = createSelect(
      "outputLanguageDomain",
      OUTPUT_LANGUAGE_DOMAINS.map((domain) => ({
        value: domain,
        label: getString(OUTPUT_LANGUAGE_DOMAIN_LABEL_IDS[domain]),
      })),
      getOutputLanguageDomain(),
      (value) => {
        setOutputLanguageDomain(value);
      },
    );
    wrapper.appendChild(
      createFormGroup(
        getString("settings-output-language-domain-label"),
        domainSelect,
        getString("settings-output-language-domain-help"),
      ),
    );

    return wrapper;
  }

  private getStats() {
    const q = TaskQueueManager.getInstance();
    q.refreshFromStorage();
    const all = q.getAllTasks();
    return {
      total: all.length,
      completed: all.filter((t) => t.status === "completed").length,
      failed: all.filter((t) => t.status === "failed").length,
    };
  }

  public exportSettings(): void {
    const keys = [
      "provider",
      "llmEndpoints",
      "llmRoutingStrategy",
      "openaiApiKey",
      "openaiApiUrl",
      "openaiApiModel",
      "geminiApiUrl",
      "geminiApiKey",
      "geminiModel",
      "temperature",
      "enableTemperature",
      "maxTokens",
      "enableMaxTokens",
      "topP",
      "enableTopP",
      "reasoningEffort",
      "stream",
      "enablePromptCacheOptimization",
      "requestTimeout",
      "autoContinuationRounds",
      "promptLanguage",
      "outputLanguage",
      "outputLanguageDomain",
      "summaryPrompt",
      "customPrompts",
      "multiRoundPromptTemplates",
      "multiRoundPromptTemplateId",
      "processingTemplates",
      "autoRunTemplateOrder",
      "autoScanIncludeCollections",
      "autoScanExcludeCollections",
      "maxRetries",
      "batchSize",
      "batchInterval",
      "autoScan",
      "pdfProcessMode",
      "pdfAttachmentMode",
      "autoDownloadMissingPdf",
      "enablePdfSizeLimit",
      "maxPdfSizeMB",
      "theme",
      "markdownTheme",
      "fontSize",
      "autoScroll",
      "windowWidth",
      "windowHeight",
      "openTaskPanelOnSummon",
      "noteStrategy",
    ];
    const data: Record<string, unknown> = {};
    keys.forEach((k) => {
      try {
        data[k] = getPref(k as any);
      } catch {
        return;
      }
    });
    const json = JSON.stringify(data, null, 2);

    const doc = Zotero.getMainWindow().document;
    const overlay = doc.createElement("div");
    Object.assign(overlay.style, {
      position: "fixed",
      inset: "0",
      background: "rgba(0,0,0,0.35)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      zIndex: "9999",
    });
    const modal = doc.createElement("div");
    Object.assign(modal.style, {
      width: "720px",
      maxWidth: "90vw",
      background: "var(--ai-surface, #fff)",
      borderRadius: "8px",
      padding: "16px",
      boxShadow: "0 10px 30px rgba(0,0,0,.2)",
    });
    const ta = doc.createElement("textarea");
    Object.assign(ta.style, {
      width: "100%",
      height: "360px",
      fontFamily: "Consolas, monospace",
      fontSize: "12px",
    });
    ta.value = json;
    const close = createStyledButton(
      getString("settings-data-close"),
      "#9e9e9e",
    );
    close.addEventListener("click", () => overlay.remove());
    modal.appendChild(ta);
    modal.appendChild(close);
    overlay.appendChild(modal);
    (doc.body ?? doc.documentElement)!.appendChild(overlay);
  }

  public importSettings(): void {
    const win = Zotero.getMainWindow() as any;
    const text = { value: "" } as any;
    const ok = Services.prompt.prompt(
      win,
      getString("settings-data-import-title"),
      getString("settings-data-import-prompt"),
      text,
      "",
      { value: false },
    );
    if (!ok || !text.value) return;
    try {
      const obj = JSON.parse(text.value);
      Object.entries(obj).forEach(([k, v]) => {
        try {
          setPref(k as any, v as any);
        } catch {
          return;
        }
      });
      TaskQueueManager.getInstance().reloadSettings();
      try {
        AutoScanManager.getInstance().reload();
      } catch {
        // Best effort in headless test environments
      }
      try {
        syncTemplateStatusColumns();
      } catch {
        // Best effort
      }
      new ztoolkit.ProgressWindow(getString("settings-data-import-title"))
        .createLine({
          text: getString("settings-data-import-success"),
          type: "success",
        })
        .show();
      this.render();
    } catch (e: any) {
      new ztoolkit.ProgressWindow(getString("settings-data-import-title"))
        .createLine({
          text: getString("settings-data-import-parse-failed", {
            args: { message: e.message },
          }),
          type: "fail",
        })
        .show();
    }
  }

  public async resetAll(): Promise<void> {
    const ok = Services.prompt.confirm(
      Zotero.getMainWindow() as any,
      getString("settings-data-reset-title"),
      getString("settings-data-reset-confirm"),
    );
    if (!ok) return;

    setPref("promptLanguage", "auto");
    setPref("outputLanguage", "");
    setPref("outputLanguageDomain", "general");
    setPref("summaryPrompt", getDefaultSummaryPrompt());
    setPref("provider", "openai-compat");
    setPref("openaiApiUrl", "https://api.openai.com/v1/responses");
    setPref("openaiApiKey", "");
    setPref("openaiApiModel", modelDefaults.openaiApiModel);
    setPref("temperature", "0.7");
    setPref("maxTokens", "81920");
    setPref("topP", "1.0");
    setPref("reasoningEffort", "default");
    setPref("enableTemperature", false);
    setPref("enableMaxTokens", false);
    setPref("enableTopP", false);
    setPref("stream", true);
    setPref("autoContinuationRounds", "2");
    setPref("theme", "system");
    setPref("markdownTheme", DEFAULT_MARKDOWN_THEME);
    setPref("fontSize", "14");
    setPref("autoScroll", true);
    setPref("openTaskPanelOnSummon", false);
    setPref("windowWidth", "900");
    setPref("windowHeight", "650");
    setPref("maxRetries", "3");
    setPref("batchSize", "1");
    setPref("batchInterval", "60");
    setPref("autoScan", false);
    clearPref("customPrompts");
    clearPref("multiRoundPromptTemplates");
    clearPref("multiRoundPromptTemplateId");
    setPref("processingTemplates", "[]");
    setPref("autoRunTemplateOrder", "[]");
    setPref("autoScanIncludeCollections", "[]");
    setPref("autoScanExcludeCollections", "[]");

    TaskQueueManager.getInstance().reloadSettings();
    try {
      AutoScanManager.getInstance().reload();
    } catch {
      // Best effort
    }
    try {
      syncTemplateStatusColumns();
    } catch {
      // Best effort
    }

    await TaskQueueManager.getInstance().clearAll();

    new ztoolkit.ProgressWindow(getString("settings-data-progress-title"))
      .createLine({
        text: getString("settings-data-reset-done"),
        type: "success",
      })
      .show();
    this.render();
  }

  private async clearEmptyNotes(): Promise<void> {
    const label = getString("settings-data-note-kind-all-ai");
    const ok = Services.prompt.confirm(
      Zotero.getMainWindow() as any,
      getString("settings-data-clear-empty-title", { args: { label } }),
      getString("settings-data-clear-empty-confirm", { args: { label } }),
    );
    if (!ok) return;

    let deletedCount = 0;
    let scannedCount = 0;

    try {
      const allItems = await Zotero.Items.getAll(
        Zotero.Libraries.userLibraryID,
      );

      for (const item of allItems) {
        if (!item.isRegularItem()) continue;
        scannedCount++;
        const noteIDs = (item as any).getNotes?.() || [];

        for (const noteID of noteIDs) {
          const note = await Zotero.Items.getAsync(noteID);
          if (!note) continue;

          const tags: Array<{ tag: string }> = (note as any).getTags?.() || [];
          const noteHtml: string = (note as any).getNote?.() || "";
          const isTargetNote =
            isTemplateNote(tags) ||
            isRegularSummaryNote(tags, noteHtml) ||
            isDeepReadNote(tags, noteHtml);
          if (!isTargetNote) continue;

          const contentWithoutTitle = noteHtml
            .replace(/<h2>.*?<\/h2>/gi, "")
            .replace(/<div>|<\/div>/gi, "")
            .replace(/<[^>]+>/g, "")
            .trim();

          if (!contentWithoutTitle) {
            await (note as any).eraseTx?.();
            deletedCount++;
          }
        }
      }

      new ztoolkit.ProgressWindow(getString("settings-data-progress-title"))
        .createLine({
          text: getString("settings-data-clear-empty-done", {
            args: { scanned: scannedCount, deleted: deletedCount, label },
          }),
          type: "success",
        })
        .show();
    } catch (error: any) {
      ztoolkit.log(`[zotero-aiuto] 清空空 ${label} 失败:`, error);
      new ztoolkit.ProgressWindow(getString("settings-data-progress-title"))
        .createLine({
          text: getString("settings-data-operation-failed", {
            args: { message: error.message },
          }),
          type: "fail",
        })
        .show();
    }
  }
}
