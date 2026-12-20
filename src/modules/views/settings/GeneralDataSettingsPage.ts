/**
 * 通用设置页（v2 设计系统）
 *
 * 严格对照 design/v2/screens/general-v2.elyx：
 * - 移除重复的任务队列统计三联卡及清空任务按钮
 * - 卡片 1：外观与交互（Segmented Control 外观切换 + 入队打开主面板 + 笔记渲染主题）
 * - 卡片 2：全局默认（输出语言 + 学科口径 + 内置提示词语言）
 * - 卡片 3：数据与维护（配置导出/导入 + 清理空 AI 笔记 + 恢复默认设置）
 */

import { getString } from "../../../utils/locale";
import modelDefaults from "../../../utils/modelDefaults.json";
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
  DEEP_READ_NOTE_TAG,
  SUMMARY_NOTE_TAG,
  hasNoteTag,
  isTemplateNote,
} from "../../aiNoteClassifier";
import { AutoScanManager } from "../../autoScanManager";
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import { TaskQueueManager } from "../../taskQueue";
import { ThemeManager } from "../../themeManager";
import {
  createButton,
  createInput,
  createInsetGroup,
  createSaveIndicator,
  createSegmentedControl,
  createSelect,
  createSettingRow,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type SaveIndicatorHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { applyThemeToElement, createHtmlElement } from "../ui/theme";

const DEFAULT_MARKDOWN_THEME = "github";
const DEFAULT_UI_THEME = "auto";

const EXPORT_PREF_KEYS = [
  "provider",
  "llmEndpoints",
  "llmRoutingStrategy",
  "openaiApiKey",
  "openaiApiUrl",
  "openaiApiModel",
  "openaiCompatApiKey",
  "openaiCompatApiUrl",
  "openaiCompatModel",
  "geminiApiUrl",
  "geminiApiKey",
  "geminiModel",
  "anthropicApiUrl",
  "anthropicApiKey",
  "anthropicModel",
  "openRouterApiUrl",
  "openRouterApiKey",
  "openRouterModel",
  "volcanoArkApiUrl",
  "volcanoArkApiKey",
  "volcanoArkModel",
  "ollamaApiUrl",
  "ollamaApiKey",
  "ollamaModel",
  "maxApiSwitchCount",
  "failedKeyCooldown",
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
  "mineruServiceMode",
  "mineruCustomApiUrl",
  "mineruCustomApiFormat",
  "mineruCustomApiKey",
  "mineruApiKey",
  "mineruModelVersion",
  "mineruSaveMarkdown",
  "mineruSaveAsAttachment",
  "mineruSyncExternal",
  "mineruExternalPath",
  "mineruFileNameMode",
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

const BOOLEAN_PREF_KEYS = new Set([
  "enableTemperature",
  "enableMaxTokens",
  "enableTopP",
  "stream",
  "enablePromptCacheOptimization",
  "migratedToGlobalV2",
  "mineruSaveMarkdown",
  "mineruSaveAsAttachment",
  "mineruSyncExternal",
  "multiRoundIndependentParallelEnabled",
  "autoScan",
  "autoDownloadMissingPdf",
  "enablePdfSizeLimit",
  "autoScroll",
  "openTaskPanelOnSummon",
  "contextMenuCollapsed",
]);

const INTEGER_PREF_KEYS = new Set([
  "promptVersion",
  "multiRoundIndependentMaxConcurrency",
  "maxPdfSizeMB",
]);

function normalizeUiThemePref(raw: unknown): "auto" | "light" | "dark" {
  const val = String(raw || "")
    .trim()
    .toLowerCase();
  if (val === "light" || val === "dark") return val;
  return DEFAULT_UI_THEME;
}

function coerceImportedPrefValue(key: string, value: unknown): unknown {
  if (BOOLEAN_PREF_KEYS.has(key)) {
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const lower = value.trim().toLowerCase();
      if (lower === "true") return true;
      if (lower === "false") return false;
    }
    return Boolean(value);
  }
  if (INTEGER_PREF_KEYS.has(key)) {
    const parsed =
      typeof value === "number"
        ? value
        : Number.parseInt(String(value ?? "").trim(), 10);
    return Number.isFinite(parsed) ? Math.round(parsed) : undefined;
  }
  return value === undefined || value === null ? "" : String(value);
}

const OUTPUT_LANGUAGE_ZH_CN = "\u7b80\u4f53\u4e2d\u6587";
const OUTPUT_LANGUAGE_JA = "\u65e5\u672c\u8a9e";
const OUTPUT_LANGUAGE_PRESET_VALUES = new Set([
  "",
  OUTPUT_LANGUAGE_ZH_CN,
  "English",
  OUTPUT_LANGUAGE_JA,
]);
const CUSTOM_PRESET_VALUE = "__custom__";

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
  private saveIndicator: SaveIndicatorHandle | null = null;
  private defaultsCollapsed = false;
  private dataCollapsed = false;
  private outputLangTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingOutputLanguage: string | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public flushPendingSave(): void {
    if (!this.outputLangTimer) return;
    clearTimeout(this.outputLangTimer);
    this.outputLangTimer = null;
    const value = this.pendingOutputLanguage;
    this.pendingOutputLanguage = null;
    if (value !== null) {
      setOutputLanguage(value);
      this.notifySaved();
    }
  }

  private cancelPendingSave(): void {
    if (this.outputLangTimer) {
      clearTimeout(this.outputLangTimer);
      this.outputLangTimer = null;
    }
    this.pendingOutputLanguage = null;
  }

  private getDoc(): Document {
    return this.container?.ownerDocument || Zotero.getMainWindow().document;
  }

  private notifySaved(): void {
    this.saveIndicator?.showSaved();
  }

  private buildCardHead(
    doc: Document,
    title: string,
    collapsed: boolean,
    onToggle: () => void,
  ): HTMLElement {
    const toggleBtn = createHtmlElement(doc, "button", {
      className: "ai-v2-card__head-toggle",
      attributes: {
        type: "button",
        "aria-expanded": collapsed ? "false" : "true",
      },
      children: [
        createIcon(collapsed ? "chevron-right" : "chevron-down", {
          size: 13,
          doc,
        }),
        createHtmlElement(doc, "span", {
          className: "ai-v2-card__title",
          textContent: title,
        }),
      ],
    });
    toggleBtn.addEventListener("click", onToggle);
    return createHtmlElement(doc, "div", {
      className: "ai-v2-card__head",
      children: [toggleBtn],
    });
  }

  public render(): void {
    const doc = this.getDoc();
    this.cancelPendingSave();
    this.container.textContent = "";

    const saveIndicator = createSaveIndicator(doc);
    this.saveIndicator = saveIndicator;

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header ai-v2-page-header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-general-v2-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-general-v2-subtitle"),
            }),
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-page__actions",
          children: [saveIndicator.element],
        }),
      ],
    });

    const body = createHtmlElement(doc, "div", {
      className: "ai-page__body ai-v2-page-body",
    });

    body.appendChild(this.buildAppearanceCard(doc));
    body.appendChild(this.buildDefaultsCard(doc));
    body.appendChild(this.buildDataCard(doc));

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, body],
    });
    this.container.appendChild(page);
  }

  private buildAppearanceCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    const currentUiTheme = normalizeUiThemePref(getPref("theme"));
    const themeControl = createSegmentedControl<"auto" | "light" | "dark">({
      ariaLabel: getString("settings-general-v2-appearance-label"),
      value: currentUiTheme,
      doc,
      options: [
        { value: "auto", label: getString("settings-general-v2-theme-auto") },
        { value: "light", label: getString("settings-general-v2-theme-light") },
        { value: "dark", label: getString("settings-general-v2-theme-dark") },
      ],
      onChange: (nextTheme) => {
        setPref("theme", nextTheme);
        this.notifySaved();
        this.applyLiveUiTheme(doc);
      },
    });

    card.appendChild(
      createSettingRow({
        label: getString("settings-general-v2-appearance-label"),
        description: getString("settings-general-v2-appearance-desc"),
        control: themeControl.element,
        doc,
      }),
    );

    const openRow = createSettingRow({
      label: getString("settings-general-v2-open-panel-label"),
      description: getString("settings-general-v2-open-panel-desc"),
      control: createToggleSwitch({
        id: "setting-openTaskPanelOnSummon",
        checked: Boolean(getPref("openTaskPanelOnSummon") ?? false),
        doc,
        onChange: (checked) => {
          setPref("openTaskPanelOnSummon", checked);
          this.notifySaved();
        },
      }),
      doc,
    });
    openRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(openRow);

    const currentMdTheme =
      String(getPref("markdownTheme") || "") || DEFAULT_MARKDOWN_THEME;
    const mdSelect = createSelect(
      "markdownTheme",
      [
        { value: "github", label: getString("settings-ui-theme-github") },
        {
          value: "redstriking",
          label: getString("settings-ui-theme-redstriking"),
        },
      ],
      currentMdTheme === "redstriking" ? "redstriking" : "github",
      (val) => {
        setPref("markdownTheme", val);
        try {
          ThemeManager.getInstance().setCurrentTheme(val);
        } catch {
          // Best effort in tests
        }
        this.notifySaved();
      },
      doc,
    );
    mdSelect.classList.add("ai-v2-control-w-180");

    const mdRow = createSettingRow({
      label: getString("settings-general-v2-markdown-theme-label"),
      description: getString("settings-general-v2-markdown-theme-desc"),
      control: mdSelect,
      doc,
    });
    mdRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(mdRow);

    return card;
  }

  private buildDefaultsCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    card.appendChild(
      this.buildCardHead(
        doc,
        getString("settings-general-v2-card-defaults"),
        this.defaultsCollapsed,
        () => {
          this.defaultsCollapsed = !this.defaultsCollapsed;
          this.render();
        },
      ),
    );

    if (this.defaultsCollapsed) return card;

    this.appendOutputLanguageRowsTo(doc, card, true);

    const promptSelect = this.buildPromptLanguageSelect(doc);
    promptSelect.classList.add("ai-v2-control-w-180");
    const promptRow = createSettingRow({
      label: getString("settings-general-v2-prompt-lang-label"),
      description: getString("settings-general-v2-prompt-lang-desc"),
      control: promptSelect,
      doc,
    });
    promptRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(promptRow);

    return card;
  }

  private buildDataCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    card.appendChild(
      this.buildCardHead(
        doc,
        getString("settings-general-v2-card-data"),
        this.dataCollapsed,
        () => {
          this.dataCollapsed = !this.dataCollapsed;
          this.render();
        },
      ),
    );

    if (this.dataCollapsed) return card;

    const exportRow = createSettingRow({
      label: getString("settings-general-v2-config-label"),
      description: getString("settings-general-v2-config-desc"),
      control: createHtmlElement(doc, "div", {
        className: "ai-v2-row-actions",
        children: [
          createButton({
            label: getString("settings-general-v2-export-btn"),
            variant: "secondary",
            size: "sm",
            doc,
            onClick: () => this.exportSettings(),
          }),
          createButton({
            label: getString("settings-general-v2-import-btn"),
            variant: "subtle",
            size: "sm",
            doc,
            onClick: () => this.importSettings(),
          }),
        ],
      }),
      doc,
    });
    exportRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(exportRow);

    const emptyNotesRow = createSettingRow({
      label: getString("settings-general-v2-empty-notes-label"),
      description: getString("settings-general-v2-empty-notes-desc"),
      control: createButton({
        label: getString("settings-general-v2-empty-notes-btn"),
        variant: "secondary",
        size: "sm",
        doc,
        onClick: () => {
          void this.clearEmptyNotes();
        },
      }),
      doc,
    });
    emptyNotesRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(emptyNotesRow);

    const resetRow = createSettingRow({
      label: getString("settings-general-v2-reset-label"),
      description: getString("settings-general-v2-reset-desc"),
      control: createButton({
        label: getString("settings-general-v2-reset-btn"),
        variant: "danger-outline",
        size: "sm",
        doc,
        onClick: () => {
          void this.resetAll();
        },
      }),
      doc,
    });
    resetRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(resetRow);

    return card;
  }

  private applyLiveUiTheme(doc: Document): void {
    try {
      const root = doc.getElementById(
        "zotero-aiuto-main-window",
      ) as HTMLElement | null;
      if (root) {
        applyThemeToElement(root, doc.defaultView || undefined);
      }
      const portal = doc.getElementById(
        "zotero-aiuto-select-portal",
      ) as HTMLElement | null;
      if (portal) {
        applyThemeToElement(portal, doc.defaultView || undefined);
      }
    } catch {
      // Best effort
    }
    void import("../MainWindow")
      .then(({ MainWindow }) => MainWindow.getInstance().refreshTheme())
      .catch(() => {});
  }

  private notifyTemplatesReloaded(): void {
    const doc = this.getDoc();
    try {
      const view = doc.defaultView as (Window & typeof globalThis) | null;
      const EventCtor = view?.CustomEvent || CustomEvent;
      if (typeof EventCtor === "function") {
        doc.dispatchEvent?.(
          new EventCtor("zotero-aiuto:templates-changed", {
            bubbles: true,
          }),
        );
      }
    } catch {
      // Best effort in isolated tests
    }
    void import("../MainWindow")
      .then(({ MainWindow }) => {
        const mw = MainWindow.getInstance();
        mw.getSettingsView().reloadTemplatesPage();
        mw.notifyTemplatesChanged();
      })
      .catch(() => {});
  }

  private appendOutputLanguageRowsTo(
    doc: Document,
    parent: HTMLElement,
    compact: boolean,
  ): void {
    const currentValue = getOutputLanguage();
    const initialPreset = OUTPUT_LANGUAGE_PRESET_VALUES.has(currentValue)
      ? currentValue
      : CUSTOM_PRESET_VALUE;

    const customInput = createInput(
      "outputLanguage",
      "text",
      currentValue,
      getString("settings-output-language-placeholder"),
      doc,
    );
    customInput.classList.add(
      compact ? "ai-v2-control-w-180" : "ai-settings-control-w-lg",
    );

    const customRow = createSettingRow({
      label: getString("settings-output-language-custom-label"),
      control: customInput,
      doc,
    });
    if (compact) customRow.classList.add("ai-v2-card__row-divided");
    customRow.style.display =
      initialPreset === CUSTOM_PRESET_VALUE ? "" : "none";

    const commitOutputLanguage = (value: string) => {
      this.cancelPendingSave();
      setOutputLanguage(value);
      this.notifySaved();
    };

    customInput.addEventListener("input", () => {
      this.pendingOutputLanguage = customInput.value;
      if (this.outputLangTimer) clearTimeout(this.outputLangTimer);
      this.outputLangTimer = setTimeout(() => {
        commitOutputLanguage(this.pendingOutputLanguage ?? customInput.value);
      }, 500);
    });
    customInput.addEventListener("change", () =>
      commitOutputLanguage(customInput.value),
    );
    customInput.addEventListener("blur", () =>
      commitOutputLanguage(customInput.value),
    );

    const presetSelect = createSelect(
      "outputLanguagePreset",
      [
        {
          value: "",
          label: getString("settings-output-language-preset-follow"),
        },
        {
          value: OUTPUT_LANGUAGE_ZH_CN,
          label: getString("settings-output-language-preset-zh-cn"),
        },
        {
          value: "English",
          label: getString("settings-output-language-preset-en"),
        },
        {
          value: OUTPUT_LANGUAGE_JA,
          label: getString("settings-output-language-preset-ja"),
        },
        {
          value: CUSTOM_PRESET_VALUE,
          label: getString("settings-output-language-preset-custom"),
        },
      ],
      initialPreset,
      (val) => {
        if (val === CUSTOM_PRESET_VALUE) {
          customRow.style.display = "";
          customInput.focus();
          return;
        }
        customRow.style.display = "none";
        customInput.value = val;
        commitOutputLanguage(val);
      },
      doc,
    );
    presetSelect.classList.add(
      compact ? "ai-v2-control-w-180" : "ai-settings-control-w-lg",
    );

    const langRow = createSettingRow({
      label: getString("settings-general-v2-lang-label"),
      description: getString("settings-general-v2-lang-desc"),
      control: presetSelect,
      doc,
    });
    if (compact) langRow.classList.add("ai-v2-card__row-divided");
    parent.appendChild(langRow);
    parent.appendChild(customRow);

    const domainSelect = createSelect(
      "outputLanguageDomain",
      OUTPUT_LANGUAGE_DOMAINS.map((domain) => ({
        value: domain,
        label: getString(OUTPUT_LANGUAGE_DOMAIN_LABEL_IDS[domain]),
      })),
      getOutputLanguageDomain(),
      (value) => {
        setOutputLanguageDomain(value);
        this.notifySaved();
      },
      doc,
    );
    domainSelect.classList.add(
      compact ? "ai-v2-control-w-180" : "ai-settings-control-w-lg",
    );
    const domainRow = createSettingRow({
      label: getString("settings-general-v2-domain-label"),
      description: getString("settings-general-v2-domain-desc"),
      control: domainSelect,
      doc,
    });
    if (compact) domainRow.classList.add("ai-v2-card__row-divided");
    parent.appendChild(domainRow);
  }

  private buildPromptLanguageSelect(doc?: Document) {
    const currentSelection = getDefaultPromptLanguagePreference();
    return createSelect(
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
        this.notifySaved();
      },
      doc || this.getDoc(),
    );
  }

  /**
   * 保留给既有调用/测试的辅助渲染方法
   */
  public renderDefaultPromptLanguageSetting(): HTMLElement {
    const doc = this.getDoc();
    const group = createInsetGroup({ doc });
    const select = this.buildPromptLanguageSelect(doc);
    select.classList.add("ai-settings-control-w-lg");
    group.appendRow(
      createSettingRow({
        label: getString("settings-prompts-language-label"),
        description: getString("settings-prompts-language-help"),
        control: select,
        doc,
      }),
    );
    return group.root;
  }

  /**
   * 保留给既有调用/测试的辅助渲染方法
   */
  public renderOutputLanguageSetting(): HTMLElement {
    const doc = this.getDoc();
    const group = createInsetGroup({ doc });
    this.appendOutputLanguageRowsTo(doc, group.card, false);
    return group.root;
  }

  public buildExportJson(): string {
    const data: Record<string, unknown> = {};
    EXPORT_PREF_KEYS.forEach((k) => {
      try {
        data[k] = getPref(k as any);
      } catch {
        return;
      }
    });
    return JSON.stringify(data, null, 2);
  }

  public exportSettings(): void {
    const doc = this.getDoc();
    const json = this.buildExportJson();

    const body = createHtmlElement(doc, "div", {
      className: "ai-json-modal-body",
    });

    const textarea = createHtmlElement(doc, "textarea", {
      className: "ai-textarea ai-json-textarea",
      attributes: { readonly: "true", spellcheck: "false" },
    });
    textarea.value = json;

    const statusEl = createHtmlElement(doc, "div", {
      className: "ai-json-status",
      attributes: { role: "status" },
    });

    const copyBtn = createButton({
      label: getString("settings-data-export-copy"),
      icon: "copy",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        void this.copyText(doc, json).then((ok) => {
          statusEl.className = ok
            ? "ai-json-status ai-json-status--ok"
            : "ai-json-status ai-json-status--error";
          statusEl.textContent = ok
            ? getString("settings-data-export-copied")
            : getString("endpoint-copy-failed");
        });
      },
    });

    const downloadBtn = createButton({
      label: getString("settings-data-export-download"),
      icon: "download",
      variant: "primary",
      size: "sm",
      doc,
      onClick: () => {
        void this.saveJsonFile(
          doc,
          json,
          "zotero-aiuto-settings.json",
          getString("settings-data-export-modal-title"),
        ).then((outcome) => {
          if (outcome === "saved") {
            statusEl.className = "ai-json-status ai-json-status--ok";
            statusEl.textContent = getString("settings-data-export-downloaded");
          } else if (outcome === "failed") {
            statusEl.className = "ai-json-status ai-json-status--error";
            statusEl.textContent = getString(
              "settings-data-export-save-failed",
            );
          }
        });
      },
    });

    const toolbar = createHtmlElement(doc, "div", {
      className: "ai-json-modal-toolbar",
      children: [downloadBtn, copyBtn],
    });

    body.append(toolbar, textarea, statusEl);

    const closeBtn = createButton({
      label: getString("settings-data-close"),
      variant: "secondary",
      doc,
    });

    const handle = openModalSheet({
      title: getString("settings-data-export-modal-title"),
      body,
      footer: [closeBtn],
      width: "680px",
      doc,
    });

    closeBtn.addEventListener("click", () => handle.close());
  }

  public applyImportedJson(rawJson: string): number {
    this.cancelPendingSave();
    const obj = JSON.parse(rawJson);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error(getString("settings-data-import-object-required"));
    }
    const entries = Object.entries(obj as Record<string, unknown>);
    entries.forEach(([k, v]) => {
      try {
        const coerced = coerceImportedPrefValue(k, v);
        if (coerced === undefined) return;
        setPref(k as any, coerced as any);
      } catch {
        return;
      }
    });
    TaskQueueManager.getInstance().reloadSettings();
    this.applyLiveUiTheme(this.getDoc());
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
    this.notifyTemplatesReloaded();
    void import("../../../hooks")
      .then(({ refreshTemplateContextMenus }) =>
        refreshTemplateContextMenus?.(),
      )
      .catch(() => {});
    return entries.length;
  }

  public importSettings(): void {
    const doc = this.getDoc();
    const body = createHtmlElement(doc, "div", {
      className: "ai-json-modal-body",
    });

    const fileInput = createHtmlElement(doc, "input", {
      attributes: {
        type: "file",
        accept: ".json,application/json",
      },
      styles: { display: "none" },
    });

    const fileNameLabel = createHtmlElement(doc, "span", {
      className: "ai-setting-row__desc",
    });

    const textarea = createHtmlElement(doc, "textarea", {
      className: "ai-textarea ai-json-textarea",
      attributes: { spellcheck: "false" },
    });
    textarea.placeholder = getString("settings-data-import-paste-placeholder");

    const statusEl = createHtmlElement(doc, "div", {
      className: "ai-json-status",
      attributes: { role: "status" },
    });

    const cancelBtn = createButton({
      label: getString("ui-confirm-cancel"),
      variant: "secondary",
      doc,
    });
    const confirmBtn = createButton({
      label: getString("settings-data-import-confirm"),
      variant: "primary",
      disabled: true,
      doc,
    });

    const validateJson = (): boolean => {
      const raw = textarea.value.trim();
      if (!raw) {
        statusEl.className = "ai-json-status";
        statusEl.textContent = getString("settings-data-import-empty");
        confirmBtn.disabled = true;
        return false;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(getString("settings-data-import-object-required"));
        }
        const count = Object.keys(parsed).length;
        statusEl.className = "ai-json-status ai-json-status--ok";
        statusEl.textContent = getString("settings-data-import-valid", {
          args: { count },
        });
        confirmBtn.disabled = false;
        return true;
      } catch (e: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString("settings-data-import-invalid", {
          args: { message: e?.message || String(e) },
        });
        confirmBtn.disabled = true;
        return false;
      }
    };

    const chooseFileBtn = createButton({
      label: getString("settings-data-import-choose-file"),
      icon: "folder-open",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => fileInput.click(),
    });

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void file
        .text()
        .then((content) => {
          textarea.value = content;
          fileNameLabel.textContent = getString(
            "settings-data-import-file-loaded",
            {
              args: { name: file.name },
            },
          );
          validateJson();
        })
        .catch((error: any) => {
          statusEl.className = "ai-json-status ai-json-status--error";
          statusEl.textContent = getString(
            "settings-templates-import-file-read-failed",
            {
              args: { message: error?.message || String(error) },
            },
          );
        });
    });

    textarea.addEventListener("input", validateJson);

    const toolbar = createHtmlElement(doc, "div", {
      className: "ai-json-modal-toolbar",
      children: [chooseFileBtn, fileInput, fileNameLabel],
    });

    body.append(toolbar, textarea, statusEl);
    validateJson();

    const handle = openModalSheet({
      title: getString("settings-data-import-modal-title"),
      body,
      footer: [cancelBtn, confirmBtn],
      width: "680px",
      doc,
    });

    cancelBtn.addEventListener("click", () => handle.close());
    confirmBtn.addEventListener("click", () => {
      if (!validateJson()) return;
      try {
        this.applyImportedJson(textarea.value.trim());
        handle.close();
        new ztoolkit.ProgressWindow(getString("settings-data-import-title"))
          .createLine({
            text: getString("settings-data-import-success"),
            type: "success",
          })
          .show();
        this.render();
      } catch (e: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString("settings-data-import-parse-failed", {
          args: { message: e?.message || String(e) },
        });
      }
    });
  }

  public async resetAll(): Promise<void> {
    const ok = await openConfirmSheet({
      title: getString("settings-data-reset-title"),
      message: getString("settings-data-reset-confirm"),
      confirmLabel: getString("settings-data-reset-all-clean"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!ok) return;

    this.cancelPendingSave();
    setPref("promptLanguage", "auto");
    setPref("outputLanguage", "");
    setPref("outputLanguageDomain", "general");
    setPref("summaryPrompt", getDefaultSummaryPrompt());
    setPref("provider", "openai-compat");
    setPref("llmEndpoints", "[]");
    setPref("llmRoutingStrategy", "priority");
    setPref("maxApiSwitchCount", "3");
    setPref("failedKeyCooldown", "300000");
    setPref("openaiApiUrl", "https://api.openai.com/v1/responses");
    setPref("openaiApiKey", "");
    setPref("openaiApiModel", modelDefaults.openaiApiModel);
    setPref("openaiCompatApiUrl", "");
    setPref("openaiCompatApiKey", "");
    setPref("openaiCompatModel", "");
    setPref("geminiApiKey", "");
    setPref("anthropicApiKey", "");
    setPref("openRouterApiKey", "");
    setPref("volcanoArkApiKey", "");
    setPref("ollamaApiKey", "");
    clearPref("openaiApiKeysFallback");
    clearPref("openaiCompatApiKeysFallback");
    clearPref("geminiApiKeysFallback");
    clearPref("anthropicApiKeysFallback");
    clearPref("openRouterApiKeysFallback");
    clearPref("volcanoArkApiKeysFallback");
    clearPref("ollamaApiKeysFallback");
    setPref("temperature", "0.7");
    setPref("maxTokens", "81920");
    setPref("topP", "1.0");
    setPref("reasoningEffort", "default");
    setPref("enableTemperature", false);
    setPref("enableMaxTokens", false);
    setPref("enableTopP", false);
    setPref("stream", true);
    setPref("enablePromptCacheOptimization", true);
    setPref("requestTimeout", "300000");
    setPref("autoContinuationRounds", "2");
    setPref("pdfProcessMode", "base64");
    setPref("pdfAttachmentMode", "default");
    setPref("autoDownloadMissingPdf", true);
    setPref("enablePdfSizeLimit", false);
    setPref("maxPdfSizeMB", 50);
    setPref("mineruServiceMode", "official");
    setPref("mineruCustomApiUrl", "");
    setPref("mineruCustomApiFormat", "file-parse");
    setPref("mineruCustomApiKey", "");
    setPref("mineruApiKey", "");
    setPref("mineruModelVersion", "vlm");
    setPref("mineruSaveMarkdown", false);
    setPref("mineruSaveAsAttachment", true);
    setPref("mineruSyncExternal", false);
    setPref("mineruExternalPath", "");
    setPref("mineruFileNameMode", "citationKey-title");
    setPref("theme", DEFAULT_UI_THEME);
    setPref("markdownTheme", DEFAULT_MARKDOWN_THEME);
    setPref("fontSize", "14");
    setPref("autoScroll", true);
    setPref("openTaskPanelOnSummon", false);
    setPref("noteStrategy", "skip");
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
    this.applyLiveUiTheme(this.getDoc());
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
    this.notifyTemplatesReloaded();
    void import("../../../hooks")
      .then(({ refreshTemplateContextMenus }) =>
        refreshTemplateContextMenus?.(),
      )
      .catch(() => {});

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
    const ok = await openConfirmSheet({
      title: getString("settings-data-clear-empty-title", { args: { label } }),
      message: getString("settings-data-clear-empty-confirm", {
        args: { label },
      }),
      confirmLabel: getString("settings-data-clear-empty-all"),
      danger: true,
      doc: this.getDoc(),
    });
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
            hasNoteTag(tags, SUMMARY_NOTE_TAG) ||
            hasNoteTag(tags, DEEP_READ_NOTE_TAG);
          if (!isTargetNote) continue;
          if (/<img\b/i.test(noteHtml)) continue;

          const contentWithoutTitle = noteHtml
            .replace(/<!--[\s\S]*?-->/g, "")
            .replace(/<h[12]\b[^>]*>[\s\S]*?<\/h[12]>/gi, "")
            .replace(/<[^>]+>/g, "")
            .replace(/&nbsp;/gi, " ")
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

  private async copyText(doc: Document, text: string): Promise<boolean> {
    try {
      if (Zotero.Utilities?.Internal?.copyTextToClipboard) {
        Zotero.Utilities.Internal.copyTextToClipboard(text);
        return true;
      }
    } catch {
      // Fallback below
    }

    const win = doc.defaultView as (Window & typeof globalThis) | null;
    try {
      if (win?.navigator?.clipboard?.writeText) {
        await win.navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }

    try {
      const host = doc.body || doc.documentElement;
      if (!host) return false;
      const temp = createHtmlElement(doc, "textarea", {
        styles: { position: "fixed", left: "-9999px", top: "0" },
      });
      temp.value = text;
      host.appendChild(temp);
      temp.select();
      const copied = doc.execCommand("copy");
      temp.remove();
      return copied;
    } catch {
      return false;
    }
  }

  private async saveJsonFile(
    doc: Document,
    json: string,
    filename: string,
    dialogTitle: string,
  ): Promise<"saved" | "cancelled" | "failed"> {
    try {
      if (
        typeof ChromeUtils !== "undefined" &&
        typeof ChromeUtils.importESModule === "function"
      ) {
        const { FilePicker } = ChromeUtils.importESModule(
          "chrome://zotero/content/modules/filePicker.mjs",
        );
        const fp = new FilePicker();
        const parentWin = doc.defaultView || Zotero.getMainWindow();
        fp.init(parentWin, dialogTitle, fp.modeSave);
        fp.defaultString = filename;
        fp.defaultExtension = "json";
        fp.appendFilter("JSON (*.json)", "*.json");
        const result = await fp.show();
        if (result !== fp.returnOK && result !== fp.returnReplace) {
          return "cancelled";
        }
        const targetPath =
          typeof fp.file === "string" ? fp.file : fp.file?.path;
        if (targetPath) {
          if (typeof Zotero?.File?.putContentsAsync === "function") {
            await Zotero.File.putContentsAsync(targetPath, json);
            return "saved";
          }
          if (typeof IOUtils?.writeUTF8 === "function") {
            await IOUtils.writeUTF8(targetPath, json);
            return "saved";
          }
        }
      }
    } catch (error) {
      ztoolkit?.log?.(
        "[GeneralDataSettingsPage] 原生文件保存失败，尝试回退下载:",
        error,
      );
    }

    const win = doc.defaultView as (Window & typeof globalThis) | null;
    const BlobCtor = win?.Blob || globalThis.Blob;
    const URLApi = win?.URL || globalThis.URL;
    if (!BlobCtor || !URLApi?.createObjectURL) {
      return "failed";
    }
    const blob = new BlobCtor([json], {
      type: "application/json;charset=utf-8",
    });
    const url = URLApi.createObjectURL(blob);
    const link = createHtmlElement(doc, "a", {
      attributes: {
        href: url,
        download: filename,
      },
      styles: { display: "none" },
    });
    const host = doc.body || doc.documentElement;
    host?.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => {
      try {
        URLApi.revokeObjectURL(url);
      } catch {
        // Ignore cleanup failure
      }
    }, 1000);
    return "saved";
  }
}
