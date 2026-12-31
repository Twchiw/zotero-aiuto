/**
 * 通用设置页（v2 设计系统）
 *
 * 严格对照 design/v2/screens/general-v2.elyx：
 * - 移除重复的任务队列统计三联卡及清空任务按钮
 * - 卡片 1：外观与交互（Segmented Control 外观切换 + 入队打开主面板）
 * - 卡片 2：数据与维护（配置导出/导入 + 清理空 AI 笔记 + 恢复默认设置）
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { isTemplateNote } from "../../aiNoteClassifier";
import { AutoScanManager } from "../../autoScanManager";
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import {
  EXPORT_PREF_KEYS,
  PRIVATE_PREF_KEYS,
  sharedEndpoints,
  type ExportMode,
  previewSettings,
  applySettings,
  describeChanges,
  type ImportPreview,
} from "./settingsImport";
import { TaskQueueManager } from "../../taskQueue";
import { TemplateStore } from "../../templates/templateStore";
import {
  createButton,
  createSaveIndicator,
  createSegmentedControl,
  createSettingRow,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type SaveIndicatorHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { applyThemeToElement, createHtmlElement } from "../ui/theme";

const DEFAULT_UI_THEME = "auto";

function normalizeUiThemePref(raw: unknown): "auto" | "light" | "dark" {
  const val = String(raw || "")
    .trim()
    .toLowerCase();
  if (val === "light" || val === "dark") return val;
  return DEFAULT_UI_THEME;
}

export class GeneralDataSettingsPage {
  private container: HTMLElement;
  private saveIndicator: SaveIndicatorHandle | null = null;
  private dataCollapsed = false;

  constructor(container: HTMLElement) {
    this.container = container;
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
        control: themeControl.element,
        doc,
      }),
    );

    const openRow = createSettingRow({
      label: getString("settings-general-v2-open-panel-label"),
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

    const restoreRow = createSettingRow({
      label: getString("sidebar-templates-restore-builtins"),
      control: createButton({
        label: getString("sidebar-templates-restore-builtins"),
        variant: "secondary",
        size: "sm",
        doc,
        onClick: () => {
          void this.restoreBuiltinTemplates();
        },
      }),
      doc,
    });
    restoreRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(restoreRow);

    const resetRow = createSettingRow({
      label: getString("settings-general-v2-reset-label"),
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

  private async restoreBuiltinTemplates(): Promise<void> {
    const confirmed = await openConfirmSheet({
      title: getString("sidebar-templates-restore-builtins-title"),
      message: getString("sidebar-templates-restore-builtins-message"),
      confirmLabel: getString("sidebar-templates-restore-builtins"),
      doc: this.getDoc(),
    });
    if (!confirmed) return;
    TemplateStore.restoreBuiltinTemplates();
    syncTemplateStatusColumns();
    this.notifyTemplatesReloaded();
    this.notifySaved();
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

  public buildExportJson(mode: ExportMode = "shared"): string {
    const data: Record<string, unknown> = {};
    if (mode === "shared") data.exportMode = mode;
    EXPORT_PREF_KEYS.forEach((k) => {
      if (mode === "shared" && PRIVATE_PREF_KEYS.has(k)) return;
      try {
        const value = getPref(k);
        data[k] =
          mode === "shared" && k === "llmEndpoints"
            ? JSON.stringify(sharedEndpoints(value))
            : value;
      } catch {
        return;
      }
    });
    return JSON.stringify(data, null, 2);
  }

  public exportSettings(): void {
    const doc = this.getDoc();
    let json = this.buildExportJson();

    const body = createHtmlElement(doc, "div", {
      className: "ai-json-modal-body",
    });

    const textarea = createHtmlElement(doc, "textarea", {
      className: "ai-textarea ai-json-textarea",
      attributes: { readonly: "true", spellcheck: "false" },
    });
    textarea.value = json;

    const description = createHtmlElement(doc, "div", {
      className: "ai-setting-row__desc",
      textContent: getString("settings-data-export-shared-description"),
    });
    const modeControl = createSegmentedControl<ExportMode>({
      doc,
      ariaLabel: getString("settings-data-export-modal-title"),
      value: "shared",
      options: [
        { value: "shared", label: getString("settings-data-export-shared") },
        { value: "backup", label: getString("settings-data-export-backup") },
      ],
      onChange: (mode) => {
        json = this.buildExportJson(mode);
        textarea.value = json;
        description.textContent = getString(
          mode === "shared"
            ? "settings-data-export-shared-description"
            : "settings-data-export-backup-description",
        );
        statusEl.textContent = "";
      },
    });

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

    body.append(modeControl.element, description, toolbar, textarea, statusEl);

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

  public applyImportedJson(rawJson: string): {
    count: number;
    needsSetup: boolean;
  } {
    return this.commitImport(previewSettings(rawJson));
  }

  private commitImport(preview: ImportPreview) {
    const result = applySettings(preview);
    if (result.count) this.reloadImportedSettings();
    return result;
  }

  private reloadImportedSettings(): void {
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

    let preview: ImportPreview | undefined;
    let fileRequest = 0;
    const validateJson = () => {
      preview = undefined;
      confirmBtn.disabled = true;
      const raw = textarea.value.trim();
      if (!raw) {
        statusEl.className = "ai-json-status";
        statusEl.textContent = getString("settings-data-import-empty");
        confirmBtn.disabled = true;
        return false;
      }
      try {
        preview = previewSettings(raw);
        const count = preview.changes.length;
        statusEl.className = "ai-json-status ai-json-status--ok";
        statusEl.textContent = count
          ? getString("settings-data-import-valid", { args: { count } }) +
            "\n" +
            describeChanges(preview)
          : getString("settings-data-import-unchanged");
        confirmBtn.disabled = !count;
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
      const request = ++fileRequest;
      preview = undefined;
      confirmBtn.disabled = true;
      void file
        .text()
        .then((content) => {
          if (request !== fileRequest) return;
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
          if (request !== fileRequest) return;
          statusEl.className = "ai-json-status ai-json-status--error";
          statusEl.textContent = getString(
            "settings-templates-import-file-read-failed",
            {
              args: { message: error?.message || String(error) },
            },
          );
        });
    });

    textarea.addEventListener("input", () => {
      fileRequest++;
      validateJson();
    });
    statusEl.style.whiteSpace = "pre-wrap";
    statusEl.style.overflowWrap = "anywhere";
    statusEl.style.overflowY = "auto";
    statusEl.style.maxHeight = "180px";
    statusEl.style.display = "block";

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
      if (!preview || preview.raw !== textarea.value.trim()) {
        validateJson();
        return;
      }
      try {
        const { count, needsSetup } = this.commitImport(preview);
        handle.close();
        new ztoolkit.ProgressWindow(getString("settings-data-import-title"))
          .createLine({
            text: getString(
              needsSetup
                ? "settings-data-import-needs-setup"
                : "settings-data-import-success",
              { args: { count } },
            ),
            type: needsSetup ? "default" : "success",
          })
          .show();
        this.render();
      } catch (e: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        confirmBtn.disabled = true;
        preview = undefined;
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

    setPref("globalSystemPrompt", "");
    setPref("outputLanguage", "");
    setPref("maxTextChars", 500000);
    setPref("llmEndpoints", "[]");
    setPref("llmRoutingStrategy", "priority");
    setPref("maxApiSwitchCount", "3");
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
    setPref("autoDownloadMissingPdf", true);
    setPref("enablePdfSizeLimit", false);
    setPref("maxPdfSizeMB", 50);
    setPref("mineruRetryCount", 2);
    setPref("mineruFailureFallback", "text");
    setPref("newTemplatePdfProcessMode", "mineru");
    setPref("mineruServiceMode", "official");
    setPref("mineruCustomApiUrl", "");
    setPref("mineruCustomApiFormat", "file-parse");
    setPref("mineruCustomApiKey", "");
    setPref("mineruApiKey", "");
    setPref("mineruModelVersion", "vlm");
    setPref("mineruSaveMarkdown", false);
    setPref("mineruSaveAsAttachment", true);
    setPref("mineruFileNameMode", "citationKey-title");
    setPref("mineruMaxImages", 20);
    setPref("theme", DEFAULT_UI_THEME);
    setPref("openTaskPanelOnSummon", false);
    setPref("maxRetries", "3");
    setPref("batchSize", "1");
    setPref("batchInterval", "60");
    setPref("autoScan", false);
    setPref("processingTemplates", "[]");
    setPref("deletedBuiltinTemplateIds", "[]");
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
          const isTargetNote = isTemplateNote(tags);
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
