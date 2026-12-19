/**
 * 全局与解析设置页面（macOS Sequoia 设计系统）
 *
 * 整合模型生成参数、队列调度配置、PDF 与附件解析策略，
 * 以及可条件披露的 MinerU 服务配置。采用即时静默保存模型。
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { pickFolder } from "../../folderPicker";
import {
  getMineruCustomApiFormat,
  isCustomMineruServer,
} from "../../mineruConfig";
import { TaskQueueManager } from "../../taskQueue";
import {
  createButton,
  createDisclosure,
  createInput,
  createInsetGroup,
  createSaveIndicator,
  createSelect,
  createSettingRow,
  createSlider,
  createToggleSwitch,
  openConfirmSheet,
  type SaveIndicatorHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

function normalizeInteger(
  raw: string | undefined,
  fallback: number,
  min: number,
  max?: number,
): string {
  const parsed = Number.parseInt((raw || "").trim(), 10);
  if (!Number.isFinite(parsed)) {
    return String(fallback);
  }
  const clampedMin = Math.max(min, parsed);
  const finalValue =
    typeof max === "number" ? Math.min(max, clampedMin) : clampedMin;
  return String(finalValue);
}

export class ApiSettingsPage {
  private container: HTMLElement;
  private saveIndicator: SaveIndicatorHandle | null = null;
  private pendingSave: {
    form: HTMLElement;
    timer: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  private getDoc(): Document {
    return this.container.ownerDocument || Zotero.getMainWindow().document;
  }

  /** Commit edits before the settings view replaces this form. */
  public flushPendingSave(): void {
    if (this.pendingSave) {
      this.saveSettings(this.pendingSave.form);
    }
  }

  private cancelPendingSave(): void {
    if (!this.pendingSave) return;
    clearTimeout(this.pendingSave.timer);
    this.pendingSave = null;
  }

  private scheduleAutoSave(form: HTMLElement, delayMs: number = 500): void {
    if (!this.container.contains(form)) return;
    this.cancelPendingSave();
    this.saveIndicator?.setState("saving");
    this.pendingSave = {
      form,
      timer: setTimeout(() => this.flushPendingSave(), delayMs),
    };
  }

  private bindAutoSave(form: HTMLElement): void {
    form.addEventListener("input", (event: Event) => {
      const target = event.target as HTMLInputElement | null;
      if (!target || target.closest("button")) return;
      if (target.type === "checkbox") return;
      this.scheduleAutoSave(form, 500);
    });

    form.addEventListener("change", (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("button")) return;
      this.saveSettings(form);
    });
  }

  private createPasswordControl(
    doc: Document,
    id: string,
    value: string,
    placeholder: string,
  ): HTMLElement {
    const row = createHtmlElement(doc, "div", {
      className: "ai-settings-inline ai-settings-inline--grow",
    });

    const input = createInput(id, "password", value, placeholder);

    const toggleBtn = createButton({
      icon: "eye",
      iconOnly: true,
      variant: "secondary",
      size: "md",
      label: getString("endpoint-toggle-key"),
      doc,
      onClick: () => {
        const isHidden = input.type === "password";
        input.type = isHidden ? "text" : "password";
        toggleBtn.textContent = "";
        toggleBtn.appendChild(
          createIcon(isHidden ? "eye-off" : "eye", { size: 15, doc }),
        );
      },
    });

    row.append(input, toggleBtn);
    return row;
  }

  public render(): void {
    const doc = this.getDoc();
    this.cancelPendingSave();
    this.container.textContent = "";

    const saveIndicator = createSaveIndicator(doc);
    this.saveIndicator = saveIndicator;

    const resetBtn = createButton({
      label: getString("settings-api-reset-btn"),
      icon: "rotate-ccw",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        void this.resetSettings();
      },
    });

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-api-clean-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-api-clean-subtitle"),
            }),
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-page__actions",
          children: [saveIndicator.element, resetBtn],
        }),
      ],
    });

    const form = createHtmlElement(doc, "div", {
      className: "ai-page__body",
    });

    // 1. 模型生成参数
    const genGroup = createInsetGroup({
      title: getString("settings-api-group-generation"),
      description: getString("settings-api-group-generation-desc"),
      doc,
    });

    const enableTemp = Boolean(getPref("enableTemperature") ?? false);
    const tempSliderWrap = createSlider(
      "temperature",
      0,
      2,
      0.1,
      parseFloat((getPref("temperature") as string) || "0.7"),
    );
    const tempSliderEl = tempSliderWrap.querySelector(
      "#setting-temperature",
    ) as HTMLInputElement | null;
    if (tempSliderEl) tempSliderEl.disabled = !enableTemp;
    const tempToggle = createToggleSwitch({
      id: "setting-enableTemperature",
      checked: enableTemp,
      doc,
      onChange: (checked) => {
        if (tempSliderEl) tempSliderEl.disabled = !checked;
      },
    });
    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-temperature-label"),
        description: getString("settings-api-temperature-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [tempToggle, tempSliderWrap],
        }),
        doc,
      }),
    );

    const enableMax = Boolean(getPref("enableMaxTokens") ?? false);
    const maxInput = createInput(
      "maxTokens",
      "number",
      String(getPref("maxTokens") || "81920"),
      "81920",
    );
    maxInput.classList.add("ai-settings-control-w-sm");
    maxInput.disabled = !enableMax;
    const maxToggle = createToggleSwitch({
      id: "setting-enableMaxTokens",
      checked: enableMax,
      doc,
      onChange: (checked) => {
        maxInput.disabled = !checked;
      },
    });
    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-max-tokens-label"),
        description: getString("settings-api-max-tokens-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [maxToggle, maxInput],
        }),
        doc,
      }),
    );

    const enableTopP = Boolean(getPref("enableTopP") ?? false);
    const topPSliderWrap = createSlider(
      "topP",
      0,
      1,
      0.05,
      parseFloat((getPref("topP") as string) || "1.0"),
    );
    const topPSliderEl = topPSliderWrap.querySelector(
      "#setting-topP",
    ) as HTMLInputElement | null;
    if (topPSliderEl) topPSliderEl.disabled = !enableTopP;
    const topPToggle = createToggleSwitch({
      id: "setting-enableTopP",
      checked: enableTopP,
      doc,
      onChange: (checked) => {
        if (topPSliderEl) topPSliderEl.disabled = !checked;
      },
    });
    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-top-p-label"),
        description: getString("settings-api-top-p-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [topPToggle, topPSliderWrap],
        }),
        doc,
      }),
    );

    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-stream-label"),
        description: getString("settings-api-stream-help"),
        control: createToggleSwitch({
          id: "setting-stream",
          checked: Boolean(getPref("stream")),
          doc,
        }),
        doc,
      }),
    );

    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-prompt-cache-label"),
        description: getString("settings-api-prompt-cache-help"),
        control: createToggleSwitch({
          id: "setting-enablePromptCacheOptimization",
          checked:
            (getPref("enablePromptCacheOptimization" as any) as boolean) ===
            true,
          doc,
        }),
        doc,
      }),
    );

    const timeoutInput = createInput(
      "requestTimeout",
      "number",
      String(getPref("requestTimeout") || "300000"),
      "300000",
    );
    timeoutInput.min = "1000";
    timeoutInput.step = "1000";
    timeoutInput.classList.add("ai-settings-control-w-sm");
    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-request-timeout-label"),
        description: getString("settings-api-request-timeout-help"),
        control: timeoutInput,
        doc,
      }),
    );

    const autoContinuationInput = createInput(
      "autoContinuationRounds",
      "number",
      String(getPref("autoContinuationRounds" as any) || "2"),
      "2",
    );
    autoContinuationInput.min = "0";
    autoContinuationInput.max = "10";
    autoContinuationInput.step = "1";
    autoContinuationInput.classList.add("ai-settings-control-w-sm");
    genGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-auto-continuation-rounds-label"),
        description: getString("settings-api-auto-continuation-rounds-help"),
        control: autoContinuationInput,
        doc,
      }),
    );

    form.appendChild(genGroup.root);

    // 2. 队列调度配置
    const scheduleGroup = createInsetGroup({
      title: getString("settings-api-group-schedule"),
      description: getString("settings-api-group-schedule-desc"),
      doc,
    });

    const batchSizeInput = createInput(
      "batchSize",
      "number",
      String(getPref("batchSize") || "1"),
      "1",
    );
    batchSizeInput.min = "1";
    batchSizeInput.step = "1";
    batchSizeInput.classList.add("ai-settings-control-w-sm");
    scheduleGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-batch-size-label"),
        description: getString("settings-api-batch-size-help"),
        control: batchSizeInput,
        doc,
      }),
    );

    const batchIntervalInput = createInput(
      "batchInterval",
      "number",
      String(getPref("batchInterval") || "60"),
      "60",
    );
    batchIntervalInput.min = "0";
    batchIntervalInput.step = "1";
    batchIntervalInput.classList.add("ai-settings-control-w-sm");
    scheduleGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-batch-interval-label"),
        description: getString("settings-api-batch-interval-help"),
        control: batchIntervalInput,
        doc,
      }),
    );

    form.appendChild(scheduleGroup.root);

    // 3. PDF 与附件解析
    const pdfGroup = createInsetGroup({
      title: getString("settings-api-group-pdf"),
      description: getString("settings-api-group-pdf-desc"),
      doc,
    });

    const pdfModeValue = (getPref("pdfProcessMode") as string) || "base64";
    const mineruDisclosureWrap = createHtmlElement(doc, "div", {
      className: "ai-settings-divider-note",
    });

    const mineruContent = this.buildMineruSettingsContent(doc, form);
    const mineruDisclosure = createDisclosure({
      title: getString("settings-api-mineru-disclosure-title"),
      content: mineruContent,
      expanded: pdfModeValue === "mineru",
      doc,
    });

    const mineruActiveBadge = createHtmlElement(doc, "span", {
      className: "ai-pill ai-pill--info",
      textContent: getString("settings-api-mineru-disclosure-active"),
    });
    const disclosureTrigger = mineruDisclosure.root.querySelector(
      ".ai-disclosure__trigger",
    );
    disclosureTrigger?.appendChild(mineruActiveBadge);

    const syncMineruHighlight = (mode: string) => {
      const isMineru = mode === "mineru";
      mineruActiveBadge.style.display = isMineru ? "" : "none";
      mineruDisclosureWrap.classList.toggle(
        "ai-settings-disclosure-active",
        isMineru,
      );
      if (isMineru) {
        mineruDisclosure.setExpanded(true);
      }
    };
    syncMineruHighlight(pdfModeValue);

    const pdfModeSelect = createSelect(
      "pdfProcessMode",
      [
        { value: "base64", label: getString("settings-api-pdf-mode-base64") },
        { value: "text", label: getString("settings-api-pdf-mode-text") },
        { value: "mineru", label: getString("settings-api-pdf-mode-mineru") },
      ],
      pdfModeValue,
      (newVal) => {
        syncMineruHighlight(newVal);
      },
    );
    pdfModeSelect.classList.add("ai-settings-control-w-lg");

    pdfGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-pdf-mode-label"),
        description: getString("settings-api-pdf-mode-help"),
        control: pdfModeSelect,
        doc,
      }),
    );

    const enableSizeLimit = Boolean(
      getPref("enablePdfSizeLimit" as any) ?? false,
    );
    const maxSizeInput = createInput(
      "maxPdfSizeMB",
      "number",
      String(getPref("maxPdfSizeMB" as any) || "50"),
      "50",
    );
    maxSizeInput.min = "1";
    maxSizeInput.classList.add("ai-settings-control-w-sm");
    maxSizeInput.disabled = !enableSizeLimit;
    const sizeLimitToggle = createToggleSwitch({
      id: "setting-enablePdfSizeLimit",
      checked: enableSizeLimit,
      doc,
      onChange: (checked) => {
        maxSizeInput.disabled = !checked;
      },
    });
    pdfGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-pdf-size-limit-label"),
        description: getString("settings-api-pdf-size-limit-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [
            sizeLimitToggle,
            maxSizeInput,
            createHtmlElement(doc, "span", {
              className: "ai-settings-unit",
              textContent: "MB",
            }),
          ],
        }),
        doc,
      }),
    );

    const pdfAttachmentModeValue =
      (getPref("pdfAttachmentMode" as any) as string) || "default";
    const pdfAttachmentModeSelect = createSelect(
      "pdfAttachmentMode",
      [
        {
          value: "default",
          label: getString("settings-api-pdf-attachment-default"),
        },
        { value: "all", label: getString("settings-api-pdf-attachment-all") },
      ],
      pdfAttachmentModeValue,
    );
    pdfAttachmentModeSelect.classList.add("ai-settings-control-w-lg");
    pdfGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-pdf-attachment-mode-label"),
        description: getString("settings-api-pdf-attachment-mode-help"),
        control: pdfAttachmentModeSelect,
        doc,
      }),
    );

    pdfGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-auto-download-missing-pdf-label"),
        description: getString("settings-api-auto-download-missing-pdf-help"),
        control: createToggleSwitch({
          id: "setting-autoDownloadMissingPdf",
          checked:
            ((getPref("autoDownloadMissingPdf" as any) as
              boolean | undefined) ?? true) === true,
          doc,
        }),
        doc,
      }),
    );

    mineruDisclosureWrap.appendChild(mineruDisclosure.root);
    pdfGroup.card.appendChild(mineruDisclosureWrap);
    form.appendChild(pdfGroup.root);

    this.bindAutoSave(form);

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, form],
    });
    this.container.appendChild(page);
  }

  private buildMineruSettingsContent(
    doc: Document,
    form: HTMLElement,
  ): HTMLElement {
    const inner = createHtmlElement(doc, "div", {
      className: "ai-settings-disclosure-inner",
    });

    const subtitleRow = createHtmlElement(doc, "div", {
      className: "ai-setting-row",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-setting-row__desc",
          textContent: getString("settings-api-mineru-section-subtitle"),
        }),
      ],
    });
    inner.appendChild(subtitleRow);

    const mineruServiceMode = isCustomMineruServer() ? "custom" : "official";
    const customRowsWrap = createHtmlElement(doc, "div", {
      id: "mineru-custom-server-settings",
    });

    const mineruServiceSelect = createSelect(
      "mineruServiceMode",
      [
        {
          value: "official",
          label: getString("settings-api-mineru-service-official"),
        },
        {
          value: "custom",
          label: getString("settings-api-mineru-service-custom"),
        },
      ],
      mineruServiceMode,
      () => {
        updateVisibility();
      },
    );
    mineruServiceSelect.classList.add("ai-settings-control-w-lg");
    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-service-label"),
        description: getString("settings-api-mineru-service-help"),
        control: mineruServiceSelect,
        doc,
      }),
    );

    const customUrlInput = createInput(
      "mineruCustomApiUrl",
      "url",
      String(getPref("mineruCustomApiUrl") || ""),
      "http://127.0.0.1:8000",
    );
    customRowsWrap.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-server-url-label"),
        description: getString("settings-api-mineru-server-url-help"),
        control: customUrlInput,
        stacked: true,
        doc,
      }),
    );

    const customFormatSelect = createSelect(
      "mineruCustomApiFormat",
      [
        {
          value: "file-parse",
          label: getString("settings-api-mineru-format-file-parse"),
        },
        { value: "v1", label: getString("settings-api-mineru-format-v1") },
        { value: "v4", label: getString("settings-api-mineru-format-v4") },
        {
          value: "v4.1.7",
          label: getString("settings-api-mineru-format-v417"),
        },
      ],
      getMineruCustomApiFormat(),
      () => {
        updateVisibility();
      },
    );
    customFormatSelect.classList.add("ai-settings-control-w-lg");
    customRowsWrap.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-format-label"),
        description: getString("settings-api-mineru-format-help"),
        control: customFormatSelect,
        doc,
      }),
    );

    customRowsWrap.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-custom-key-label"),
        description: getString("settings-api-mineru-custom-key-help"),
        control: this.createPasswordControl(
          doc,
          "mineruCustomApiKey",
          String(getPref("mineruCustomApiKey") || ""),
          getString("settings-api-mineru-custom-key-placeholder"),
        ),
        stacked: true,
        doc,
      }),
    );
    inner.appendChild(customRowsWrap);

    const officialKeyRow = createSettingRow({
      label: getString("settings-api-mineru-key-label"),
      description: getString("settings-api-mineru-key-help"),
      control: this.createPasswordControl(
        doc,
        "mineruApiKey",
        String(getPref("mineruApiKey") || ""),
        getString("settings-api-mineru-key-placeholder"),
      ),
      stacked: true,
      doc,
    });
    inner.appendChild(officialKeyRow);

    const mineruModelVersion = String(getPref("mineruModelVersion") || "vlm");
    const mineruModelSelect = createSelect(
      "mineruModelVersion",
      [
        { value: "vlm", label: getString("settings-api-mineru-model-vlm") },
        {
          value: "pipeline",
          label: getString("settings-api-mineru-model-pipeline"),
        },
      ],
      mineruModelVersion === "pipeline" ? "pipeline" : "vlm",
    );
    mineruModelSelect.classList.add("ai-settings-control-w-lg");
    const modelRow = createSettingRow({
      label: getString("settings-api-mineru-model-version-label"),
      description: getString("settings-api-mineru-model-version-help"),
      control: mineruModelSelect,
      doc,
    });
    inner.appendChild(modelRow);

    const updateVisibility = () => {
      const custom = mineruServiceSelect.getValue() === "custom";
      customRowsWrap.style.display = custom ? "" : "none";
      officialKeyRow.style.display = custom ? "none" : "";
      modelRow.style.display =
        !custom || customFormatSelect.getValue() === "v4" ? "" : "none";
    };
    updateVisibility();

    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-save-markdown-label"),
        description: getString("settings-api-mineru-save-markdown-help"),
        control: createToggleSwitch({
          id: "setting-mineruSaveMarkdown",
          checked: Boolean(getPref("mineruSaveMarkdown" as any)),
          doc,
        }),
        doc,
      }),
    );

    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-save-attachment-label"),
        description: getString("settings-api-mineru-save-attachment-help"),
        control: createToggleSwitch({
          id: "setting-mineruSaveAsAttachment",
          checked: Boolean(getPref("mineruSaveAsAttachment" as any) ?? true),
          doc,
        }),
        doc,
      }),
    );

    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-sync-external-label"),
        description: getString("settings-api-mineru-sync-external-help"),
        control: createToggleSwitch({
          id: "setting-mineruSyncExternal",
          checked: Boolean(getPref("mineruSyncExternal" as any)),
          doc,
        }),
        doc,
      }),
    );

    const externalPathInput = createInput(
      "mineruExternalPath",
      "text",
      String(getPref("mineruExternalPath" as any) || ""),
      getString("settings-api-mineru-external-path-placeholder"),
    );
    const browseBtn = createButton({
      label: getString("settings-api-mineru-browse-button"),
      icon: "folder-open",
      variant: "secondary",
      size: "md",
      doc,
      onClick: () => {
        void (async () => {
          try {
            const selected = await pickFolder(
              getString("settings-api-mineru-pick-folder-title"),
              doc.defaultView || null,
            );
            if (!this.container.contains(form)) return;
            if (selected) {
              externalPathInput.value = selected;
              this.saveSettings(form);
            }
          } catch (error) {
            ztoolkit.log(
              "[API Settings] 选择 MinerU Markdown 同步目录失败:",
              error,
            );
          }
        })();
      },
    });
    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-external-path-label"),
        description: getString("settings-api-mineru-external-path-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline ai-settings-inline--grow",
          children: [externalPathInput, browseBtn],
        }),
        stacked: true,
        doc,
      }),
    );

    const fileNameModeSelect = createSelect(
      "mineruFileNameMode",
      [
        {
          value: "citationKey-title",
          label: getString("settings-api-mineru-filename-citation-title"),
        },
        {
          value: "citationKey",
          label: getString("settings-api-mineru-filename-citation"),
        },
        {
          value: "title",
          label: getString("settings-api-mineru-filename-title"),
        },
      ],
      String(getPref("mineruFileNameMode" as any) || "citationKey-title"),
    );
    fileNameModeSelect.classList.add("ai-settings-control-w-lg");
    inner.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-filename-mode-label"),
        description: getString("settings-api-mineru-filename-mode-help"),
        control: fileNameModeSelect,
        doc,
      }),
    );

    return inner;
  }

  private saveSettings(form: HTMLElement = this.container): void {
    this.cancelPendingSave();
    try {
      const inputValue = (id: string, fallback: string) => {
        const input = form.querySelector(
          `#setting-${id}`,
        ) as HTMLInputElement | null;
        const value = input?.value?.trim();
        return value || fallback;
      };
      const rawInputValue = (id: string) => {
        const input = form.querySelector(
          `#setting-${id}`,
        ) as HTMLInputElement | null;
        return input ? input.value.trim() : null;
      };
      const checkboxValue = (id: string, fallback: boolean) => {
        const input = form.querySelector(
          `#setting-${id}`,
        ) as HTMLInputElement | null;
        return input ? input.checked : fallback;
      };
      const selectValue = (id: string, fallback: string) => {
        const select = form.querySelector(
          `#setting-${id}`,
        ) as HTMLElement | null;
        if (select && typeof (select as any).getValue === "function") {
          return String((select as any).getValue() || fallback);
        }
        return fallback;
      };

      setPref("temperature", inputValue("temperature", "0.7"));
      setPref(
        "maxTokens",
        normalizeInteger(inputValue("maxTokens", "81920"), 81920, 1),
      );
      setPref("topP", inputValue("topP", "1.0"));
      setPref(
        "enableTemperature",
        checkboxValue("enableTemperature", false) as any,
      );
      setPref(
        "enableMaxTokens",
        checkboxValue("enableMaxTokens", false) as any,
      );
      setPref("enableTopP", checkboxValue("enableTopP", false) as any);
      setPref("stream", checkboxValue("stream", true));
      setPref(
        "enablePromptCacheOptimization" as any,
        checkboxValue("enablePromptCacheOptimization", true),
      );
      setPref(
        "requestTimeout",
        normalizeInteger(inputValue("requestTimeout", "300000"), 300000, 1000),
      );
      const rawContinuation = rawInputValue("autoContinuationRounds");
      const normalizedContinuation = normalizeInteger(
        rawContinuation ?? undefined,
        2,
        0,
        10,
      );
      setPref("autoContinuationRounds" as any, normalizedContinuation as any);

      setPref(
        "batchSize",
        normalizeInteger(inputValue("batchSize", "1"), 1, 1),
      );
      setPref(
        "batchInterval",
        normalizeInteger(inputValue("batchInterval", "60"), 60, 0),
      );
      TaskQueueManager.getInstance().reloadSettings();

      setPref("pdfProcessMode", selectValue("pdfProcessMode", "base64"));
      setPref(
        "mineruServiceMode",
        selectValue("mineruServiceMode", "official") === "custom"
          ? "custom"
          : "official",
      );
      const customUrl = rawInputValue("mineruCustomApiUrl");
      if (customUrl !== null) setPref("mineruCustomApiUrl", customUrl);
      setPref(
        "mineruCustomApiFormat",
        selectValue("mineruCustomApiFormat", "file-parse"),
      );
      const customKey = rawInputValue("mineruCustomApiKey");
      if (customKey !== null) setPref("mineruCustomApiKey", customKey);
      setPref(
        "mineruSaveMarkdown" as any,
        checkboxValue("mineruSaveMarkdown", false),
      );
      setPref(
        "mineruSaveAsAttachment" as any,
        checkboxValue("mineruSaveAsAttachment", true),
      );
      setPref(
        "mineruSyncExternal" as any,
        checkboxValue("mineruSyncExternal", false),
      );
      const externalPath = rawInputValue("mineruExternalPath");
      if (externalPath !== null) {
        setPref("mineruExternalPath" as any, externalPath);
      }
      setPref(
        "mineruFileNameMode" as any,
        selectValue("mineruFileNameMode", "citationKey-title"),
      );

      setPref(
        "enablePdfSizeLimit" as any,
        checkboxValue("enablePdfSizeLimit", false),
      );
      setPref(
        "maxPdfSizeMB" as any,
        normalizeInteger(inputValue("maxPdfSizeMB", "50"), 50, 1),
      );
      setPref(
        "pdfAttachmentMode" as any,
        selectValue("pdfAttachmentMode", "default"),
      );
      setPref(
        "autoDownloadMissingPdf" as any,
        checkboxValue("autoDownloadMissingPdf", true),
      );
      setPref(
        "mineruModelVersion",
        selectValue("mineruModelVersion", "vlm") === "pipeline"
          ? "pipeline"
          : "vlm",
      );
      const mineruKey = rawInputValue("mineruApiKey");
      if (mineruKey !== null) {
        setPref("mineruApiKey" as any, mineruKey);
      }

      this.saveIndicator?.showSaved();
    } catch (error: any) {
      ztoolkit.log(`[API Settings] Save error: ${error}`);
      this.saveIndicator?.setState("unsaved");
      new ztoolkit.ProgressWindow(getString("settings-api-clean-title"), {
        closeTime: 3000,
      })
        .createLine({
          text: getString("settings-api-save-failed", {
            args: { message: error.message },
          }),
          type: "fail",
        })
        .show();
    }
  }

  private async resetSettings(): Promise<void> {
    const confirmed = await openConfirmSheet({
      title: getString("settings-api-reset-global-title"),
      message: getString("settings-api-reset-global-confirm"),
      confirmLabel: getString("settings-api-reset-confirm-action"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) {
      return;
    }

    this.cancelPendingSave();
    setPref("temperature", "0.7");
    setPref("maxTokens", "81920");
    setPref("topP", "1.0");
    setPref("enableTemperature", false as any);
    setPref("enableMaxTokens", false as any);
    setPref("enableTopP", false as any);
    setPref("stream", true);
    setPref("enablePromptCacheOptimization" as any, true);
    setPref("requestTimeout", "300000");
    setPref("autoContinuationRounds" as any, "2" as any);
    setPref("batchSize", "1");
    setPref("batchInterval", "60");
    TaskQueueManager.getInstance().reloadSettings();
    setPref("pdfProcessMode", "base64");
    setPref("mineruServiceMode", "official");
    setPref("mineruCustomApiUrl", "");
    setPref("mineruCustomApiFormat", "file-parse");
    setPref("mineruCustomApiKey", "");
    setPref("mineruApiKey" as any, "");
    setPref("mineruModelVersion", "vlm");
    setPref("mineruSaveMarkdown" as any, false);
    setPref("mineruSaveAsAttachment" as any, true);
    setPref("mineruSyncExternal" as any, false);
    setPref("mineruExternalPath" as any, "");
    setPref("mineruFileNameMode" as any, "citationKey-title");
    setPref("enablePdfSizeLimit" as any, false);
    setPref("maxPdfSizeMB" as any, "50");
    setPref("pdfAttachmentMode" as any, "default");
    setPref("autoDownloadMissingPdf" as any, true);

    this.render();
    this.saveIndicator?.showSaved();

    new ztoolkit.ProgressWindow(getString("settings-api-clean-title"), {
      closeTime: 2000,
    })
      .createLine({
        text: getString("settings-api-reset-global-success"),
        type: "success",
      })
      .show();
  }
}
