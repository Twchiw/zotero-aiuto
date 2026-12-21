/**
 * 模型与服务设置页面（v2 设计系统）
 *
 * 严格对照 design/v2/screens/model-services-v2.elyx：
 * - 页头：标题「模型与服务」+ 单行副标题 + 保存指示 + 快速配置 + 添加服务
 * - 卡片 1：大模型端点（EndpointSettingsPanel v2）
 * - 卡片 2：文档解析（MinerU 云端/自建解析折叠配置 + PDF 默认读取方式 + 高级解析选项折叠栏）
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { pickFolder } from "../../folderPicker";
import {
  getMineruCustomApiFormat,
  getMineruServiceConfig,
  isCustomMineruServer,
} from "../../mineruConfig";
import { showSetupWizard } from "../SetupWizard";
import {
  createButton,
  createCollapsedAdvancedBar,
  createInput,
  createSaveIndicator,
  createSelect,
  createSettingRow,
  createToggleSwitch,
  type CollapsedAdvancedBarHandle,
  type SaveIndicatorHandle,
} from "../ui/components";
import { EndpointSettingsPanel } from "../ui/EndpointSettingsPanel";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

function normalizeInteger(
  raw: string | undefined,
  fallback: number,
  min: number,
  max?: number,
): string {
  const parsed = Number.parseInt((raw || "").trim(), 10);
  if (!Number.isFinite(parsed)) return String(fallback);
  const clamped = Math.max(min, parsed);
  return String(typeof max === "number" ? Math.min(max, clamped) : clamped);
}

export class ModelPlatformSettingsPage {
  private container: HTMLElement;
  private endpointPanel: EndpointSettingsPanel | null = null;
  private parserCollapsed = false;
  private mineruExpanded = false;
  private parserAdvExpanded = false;
  private saveIndicator: SaveIndicatorHandle | null = null;
  private parserAdvBar: CollapsedAdvancedBarHandle | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public flushPendingSave(): void {
    this.endpointPanel?.flushPendingPersist();
  }

  private isMineruConfigured(): boolean {
    if (isCustomMineruServer()) {
      return Boolean(String(getPref("mineruCustomApiUrl") || "").trim());
    }
    return Boolean(String(getPref("mineruApiKey") || "").trim());
  }

  private buildParserAdvSummary(): string {
    const autoDownload =
      (getPref("autoDownloadMissingPdf") ?? true) === true
        ? getString("settings-services-v2-parser-adv-on")
        : getString("settings-services-v2-parser-adv-off");
    const sizeEnabled = Boolean(getPref("enablePdfSizeLimit") ?? false);
    const maxMB = Number(getPref("maxPdfSizeMB") || 50);
    const limit = sizeEnabled
      ? `${maxMB} MB`
      : getString("settings-services-v2-parser-adv-unlimited");
    return getString("settings-services-v2-parser-adv-summary", {
      args: { download: autoDownload, limit },
    });
  }

  public render(): void {
    const doc = this.container.ownerDocument || Zotero.getMainWindow().document;
    this.endpointPanel?.cancelPendingPersist();
    this.container.textContent = "";

    const saveIndicator = createSaveIndicator(doc);
    this.saveIndicator = saveIndicator;

    const endpointPanel = new EndpointSettingsPanel({
      modalHost: this.container,
      showTitle: false,
      showAddButton: false,
      onChange: () => saveIndicator.showSaved(),
    });
    this.endpointPanel = endpointPanel;

    const wizardBtn = createButton({
      label: getString("settings-services-v2-quick-setup"),
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        showSetupWizard(doc, {
          onApplied: () => {
            this.endpointPanel?.cancelPendingPersist();
            this.render();
          },
        });
      },
    });

    const addBtn = createButton({
      id: "zotero-aiuto-add-endpoint-button",
      label: getString("settings-services-v2-add-service"),
      variant: "primary",
      size: "sm",
      doc,
      onClick: () => endpointPanel.openAddEndpointDialog(),
    });

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header ai-v2-page-header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-services-v2-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-services-v2-subtitle"),
            }),
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-page__actions",
          children: [saveIndicator.element, wizardBtn, addBtn],
        }),
      ],
    });

    const body = createHtmlElement(doc, "div", {
      className: "ai-page__body ai-v2-page-body",
    });
    body.appendChild(endpointPanel.getElement());
    body.appendChild(this.buildParserCard(doc));

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, body],
    });

    this.container.appendChild(page);
  }

  private createPasswordControl(
    doc: Document,
    id: string,
    value: string,
    placeholder: string,
  ): HTMLElement {
    const input = createInput(id, "password", value, placeholder, doc);
    const toggle = createButton({
      icon: "eye",
      iconOnly: true,
      variant: "secondary",
      size: "md",
      label: getString("endpoint-toggle-key"),
      doc,
      onClick: () => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        toggle.textContent = "";
        toggle.appendChild(
          createIcon(hidden ? "eye-off" : "eye", { size: 15, doc }),
        );
      },
    });
    return createHtmlElement(doc, "div", {
      className: "ai-settings-inline ai-settings-inline--grow",
      children: [input, toggle],
    });
  }

  private buildParserCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    const collapseBtn = createHtmlElement(doc, "button", {
      className: "ai-v2-card__head-toggle",
      attributes: {
        type: "button",
        "aria-expanded": this.parserCollapsed ? "false" : "true",
      },
      children: [
        createIcon(this.parserCollapsed ? "chevron-right" : "chevron-down", {
          size: 13,
          doc,
        }),
        createHtmlElement(doc, "span", {
          className: "ai-v2-card__title",
          textContent: getString("settings-services-v2-parser-title"),
        }),
      ],
    });
    collapseBtn.addEventListener("click", () => {
      this.parserCollapsed = !this.parserCollapsed;
      this.render();
    });

    const configBtn = createButton({
      label: this.mineruExpanded
        ? getString("settings-services-v2-parser-collapse")
        : getString("settings-services-v2-parser-configure"),
      variant: "subtle",
      size: "sm",
      doc,
      onClick: () => {
        this.parserCollapsed = false;
        this.mineruExpanded = !this.mineruExpanded;
        this.render();
      },
    });

    card.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-v2-card__head",
        children: [collapseBtn, configBtn],
      }),
    );

    if (this.parserCollapsed) {
      return card;
    }

    // 行 1：MinerU 云端解析
    const statusPill = createHtmlElement(doc, "span", {
      className: this.isMineruConfigured()
        ? "ai-pill ai-pill--success"
        : "ai-pill",
      textContent: this.isMineruConfigured()
        ? getString("settings-services-v2-mineru-configured")
        : getString("settings-services-v2-mineru-unconfigured"),
    });

    const testBtn = createButton({
      label: getString("settings-services-v2-mineru-test"),
      variant: "secondary",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        this.testMineruConfig();
      },
    });

    const mineruRow = createSettingRow({
      label: isCustomMineruServer()
        ? getString("settings-services-v2-mineru-custom-title")
        : getString("settings-services-v2-mineru-title"),
      description: getString("settings-services-v2-mineru-desc"),
      control: createHtmlElement(doc, "div", {
        className: "ai-v2-row-actions",
        children: [statusPill, testBtn],
      }),
      doc,
    });
    mineruRow.classList.add("ai-v2-parser-row", "ai-v2-card__row-divided");
    mineruRow.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("button")) return;
      this.mineruExpanded = !this.mineruExpanded;
      this.render();
    });
    card.appendChild(mineruRow);

    if (this.mineruExpanded) {
      const mineruForm = this.buildMineruForm(doc, statusPill);
      const wrap = createHtmlElement(doc, "div", {
        className: "ai-v2-parser-detail",
        children: [mineruForm],
      });
      card.appendChild(wrap);
    }

    // 行 2：PDF 默认读取方式
    const pdfModeValue = String(
      (getPref as (key: string) => unknown)("newTemplatePdfProcessMode") ||
        "mineru",
    );
    const pdfSelect = createSelect(
      "newTemplatePdfProcessMode",
      [
        {
          value: "base64",
          label: getString("settings-services-v2-pdf-mode-base64"),
        },
        {
          value: "text",
          label: getString("settings-services-v2-pdf-mode-text"),
        },
        {
          value: "mineru",
          label: getString("settings-services-v2-pdf-mode-mineru"),
        },
      ],
      pdfModeValue === "text" ||
        pdfModeValue === "base64" ||
        pdfModeValue === "mineru"
        ? pdfModeValue
        : "mineru",
      (val) => {
        (setPref as (key: string, value: string) => void)(
          "newTemplatePdfProcessMode",
          val,
        );
        this.saveIndicator?.showSaved();
      },
      doc,
    );
    pdfSelect.classList.add("ai-v2-control-w-180");

    const pdfRow = createSettingRow({
      label: getString("settings-services-v2-pdf-default-label"),
      description: getString("settings-services-v2-pdf-default-desc"),
      control: pdfSelect,
      doc,
    });
    pdfRow.classList.add("ai-v2-card__row-divided");
    card.appendChild(pdfRow);

    // 底部折叠区：高级解析选项（PDF 解析基础设施设置）
    const advContent = this.buildParserAdvancedContent(doc);
    const advBar = createCollapsedAdvancedBar({
      title: getString("settings-services-v2-parser-adv-title"),
      summary: this.buildParserAdvSummary(),
      expanded: this.parserAdvExpanded,
      content: advContent,
      doc,
      onToggle: (expanded) => {
        this.parserAdvExpanded = expanded;
      },
    });
    this.parserAdvBar = advBar;

    card.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-v2-card__adv-wrap",
        children: [advBar.root],
      }),
    );

    return card;
  }

  private testMineruConfig(): void {
    try {
      const config = getMineruServiceConfig();
      const modeText = isCustomMineruServer()
        ? getString("settings-services-v2-mineru-mode-custom", {
            args: { url: config.apiUrl },
          })
        : getString("settings-services-v2-mineru-mode-official");
      new ztoolkit.ProgressWindow(
        getString("settings-services-v2-mineru-title"),
        { closeTime: 2400 },
      )
        .createLine({
          text: getString("settings-services-v2-mineru-test-ok", {
            args: { mode: modeText },
          }),
          type: "success",
        })
        .show();
    } catch (error: any) {
      new ztoolkit.ProgressWindow(
        getString("settings-services-v2-mineru-title"),
        { closeTime: 3000 },
      )
        .createLine({
          text: getString("settings-services-v2-mineru-test-fail", {
            args: { message: error?.message || String(error) },
          }),
          type: "fail",
        })
        .show();
    }
  }

  private buildParserAdvancedContent(doc: Document): HTMLElement {
    const inner = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-rows",
    });

    const refreshSummary = () => {
      this.parserAdvBar?.setSummary(this.buildParserAdvSummary());
      this.saveIndicator?.showSaved();
    };

    inner.appendChild(
      createSettingRow({
        label: getString("settings-services-v2-parser-adv-download-label"),
        description: getString("settings-services-v2-parser-adv-download-desc"),
        control: createToggleSwitch({
          id: "setting-autoDownloadMissingPdf",
          checked: (getPref("autoDownloadMissingPdf") ?? true) === true,
          doc,
          onChange: (checked) => {
            setPref("autoDownloadMissingPdf", checked);
            refreshSummary();
          },
        }),
        doc,
      }),
    );

    const enableSizeLimit = Boolean(getPref("enablePdfSizeLimit") ?? false);
    const maxSizeInput = createInput(
      "maxPdfSizeMB",
      "number",
      String(getPref("maxPdfSizeMB") || 50),
      "50",
      doc,
    );
    maxSizeInput.min = "1";
    maxSizeInput.classList.add("ai-v2-unit-input__field");
    maxSizeInput.disabled = !enableSizeLimit;
    maxSizeInput.addEventListener("change", () => {
      const normalized = Number.parseInt(
        normalizeInteger(maxSizeInput.value, 50, 1),
        10,
      );
      maxSizeInput.value = String(normalized);
      setPref("maxPdfSizeMB", normalized);
      refreshSummary();
    });

    inner.appendChild(
      createSettingRow({
        label: getString("settings-services-v2-parser-adv-size-label"),
        description: getString("settings-services-v2-parser-adv-size-desc"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [
            createToggleSwitch({
              id: "setting-enablePdfSizeLimit",
              checked: enableSizeLimit,
              doc,
              onChange: (checked) => {
                maxSizeInput.disabled = !checked;
                setPref("enablePdfSizeLimit", checked);
                refreshSummary();
              },
            }),
            createHtmlElement(doc, "div", {
              className: "ai-v2-unit-input",
              children: [
                maxSizeInput,
                createHtmlElement(doc, "span", {
                  className: "ai-v2-unit-input__suffix",
                  textContent: "MB",
                }),
              ],
            }),
          ],
        }),
        doc,
      }),
    );

    const pdfAttachmentModeValue =
      String(getPref("pdfAttachmentMode") || "") || "default";
    const attachSelect = createSelect(
      "pdfAttachmentMode",
      [
        {
          value: "default",
          label: getString("settings-api-pdf-attachment-default"),
        },
        {
          value: "all",
          label: getString("settings-api-pdf-attachment-all"),
        },
      ],
      pdfAttachmentModeValue,
      (val) => {
        setPref("pdfAttachmentMode", val);
        refreshSummary();
      },
      doc,
    );
    attachSelect.classList.add("ai-v2-control-w-md");

    inner.appendChild(
      createSettingRow({
        label: getString("settings-services-v2-parser-adv-attach-label"),
        description: getString("settings-services-v2-parser-adv-attach-desc"),
        control: attachSelect,
        doc,
      }),
    );

    return inner;
  }

  private buildMineruForm(doc: Document, statusPill: HTMLElement): HTMLElement {
    const form = createHtmlElement(doc, "div", {
      className: "ai-settings-disclosure-inner",
    });

    const syncStatusPill = () => {
      const ok = this.isMineruConfigured();
      statusPill.className = ok ? "ai-pill ai-pill--success" : "ai-pill";
      statusPill.textContent = ok
        ? getString("settings-services-v2-mineru-configured")
        : getString("settings-services-v2-mineru-unconfigured");
    };

    const saveMineru = () =>
      this.saveMineruSettings(
        form,
        {
          markdownToggle,
          attachmentToggle,
          syncToggle,
        },
        syncStatusPill,
      );

    const serviceSelect = createSelect(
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
      isCustomMineruServer() ? "custom" : "official",
      saveMineru,
      doc,
    );
    serviceSelect.classList.add("ai-settings-control-w-lg");
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-service-label"),
        description: getString("settings-api-mineru-service-help"),
        control: serviceSelect,
        doc,
      }),
    );

    const retryInput = createInput(
      "mineruRetryCount",
      "number",
      String((getPref as (key: string) => unknown)("mineruRetryCount") ?? 2),
      "2",
      doc,
    );
    retryInput.min = "0";
    retryInput.step = "1";
    retryInput.addEventListener("change", () => {
      const count = Number.parseInt(retryInput.value, 10);
      const normalized = Number.isFinite(count) ? Math.max(0, count) : 2;
      retryInput.value = String(normalized);
      (setPref as (key: string, value: number) => void)(
        "mineruRetryCount",
        normalized,
      );
      this.saveIndicator?.showSaved();
    });
    form.appendChild(
      createSettingRow({
        label: getString("settings-mineru-retry-label"),
        control: retryInput,
        doc,
      }),
    );
    const fallbackSelect = createSelect(
      "mineruFailureFallback",
      [
        { value: "text", label: getString("settings-mineru-fallback-text") },
        { value: "stop", label: getString("settings-mineru-fallback-stop") },
      ],
      String(
        (getPref as (key: string) => unknown)("mineruFailureFallback") ||
          "text",
      ),
      (val) => {
        (setPref as (key: string, value: string) => void)(
          "mineruFailureFallback",
          val,
        );
        this.saveIndicator?.showSaved();
      },
      doc,
    );
    form.appendChild(
      createSettingRow({
        label: getString("settings-mineru-fallback-label"),
        description: getString("settings-mineru-fallback-help"),
        control: fallbackSelect,
        doc,
      }),
    );

    const customWrap = createHtmlElement(doc, "div", {
      id: "mineru-platform-custom",
    });
    const customUrl = createInput(
      "mineruCustomApiUrl",
      "url",
      String(getPref("mineruCustomApiUrl") || ""),
      "http://127.0.0.1:8000",
      doc,
    );
    customWrap.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-server-url-label"),
        description: getString("settings-api-mineru-server-url-help"),
        control: customUrl,
        stacked: true,
        doc,
      }),
    );
    const formatSelect = createSelect(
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
      saveMineru,
      doc,
    );
    formatSelect.classList.add("ai-settings-control-w-lg");
    customWrap.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-format-label"),
        description: getString("settings-api-mineru-format-help"),
        control: formatSelect,
        doc,
      }),
    );
    customWrap.appendChild(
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
    form.appendChild(customWrap);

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
    form.appendChild(officialKeyRow);

    const modelSelect = createSelect(
      "mineruModelVersion",
      [
        { value: "vlm", label: getString("settings-api-mineru-model-vlm") },
        {
          value: "pipeline",
          label: getString("settings-api-mineru-model-pipeline"),
        },
      ],
      String(getPref("mineruModelVersion") || "vlm"),
      saveMineru,
      doc,
    );
    modelSelect.classList.add("ai-settings-control-w-lg");
    const modelRow = createSettingRow({
      label: getString("settings-api-mineru-model-version-label"),
      description: getString("settings-api-mineru-model-version-help"),
      control: modelSelect,
      doc,
    });
    form.appendChild(modelRow);

    const markdownToggle = createToggleSwitch({
      id: "mineruSaveMarkdown",
      checked: Boolean(getPref("mineruSaveMarkdown")),
      doc,
      onChange: () => saveMineru(),
    });
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-save-markdown-label"),
        description: getString("settings-api-mineru-save-markdown-help"),
        control: markdownToggle,
        doc,
      }),
    );
    const attachmentToggle = createToggleSwitch({
      id: "mineruSaveAsAttachment",
      checked: Boolean(getPref("mineruSaveAsAttachment") ?? true),
      doc,
      onChange: () => saveMineru(),
    });
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-save-attachment-label"),
        description: getString("settings-api-mineru-save-attachment-help"),
        control: attachmentToggle,
        doc,
      }),
    );
    const syncToggle = createToggleSwitch({
      id: "mineruSyncExternal",
      checked: Boolean(getPref("mineruSyncExternal")),
      doc,
      onChange: () => saveMineru(),
    });
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-sync-external-label"),
        description: getString("settings-api-mineru-sync-external-help"),
        control: syncToggle,
        doc,
      }),
    );

    const externalPath = createInput(
      "mineruExternalPath",
      "text",
      String(getPref("mineruExternalPath") || ""),
      getString("settings-api-mineru-external-path-placeholder"),
      doc,
    );
    const browse = createButton({
      label: getString("settings-api-mineru-browse-button"),
      icon: "folder-open",
      variant: "secondary",
      size: "md",
      doc,
      onClick: () => {
        void pickFolder(
          getString("settings-api-mineru-pick-folder-title"),
          doc.defaultView || null,
        ).then((selected) => {
          if (selected) {
            externalPath.value = selected;
            saveMineru();
          }
        });
      },
    });
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-external-path-label"),
        description: getString("settings-api-mineru-external-path-help"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline ai-settings-inline--grow",
          children: [externalPath, browse],
        }),
        stacked: true,
        doc,
      }),
    );

    const fileNameSelect = createSelect(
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
      String(getPref("mineruFileNameMode") || "citationKey-title"),
      saveMineru,
      doc,
    );
    fileNameSelect.classList.add("ai-settings-control-w-lg");
    form.appendChild(
      createSettingRow({
        label: getString("settings-api-mineru-filename-mode-label"),
        description: getString("settings-api-mineru-filename-mode-help"),
        control: fileNameSelect,
        doc,
      }),
    );

    const updateVisibility = () => {
      const custom = serviceSelect.getValue() === "custom";
      customWrap.style.display = custom ? "" : "none";
      officialKeyRow.style.display = custom ? "none" : "";
      modelRow.style.display =
        !custom || formatSelect.getValue() === "v4" ? "" : "none";
    };
    serviceSelect.addEventListener("change", updateVisibility);
    formatSelect.addEventListener("change", updateVisibility);
    form.addEventListener("input", () => saveMineru());
    updateVisibility();

    return form;
  }

  private saveMineruSettings(
    form: HTMLElement,
    toggles: {
      markdownToggle: { getChecked: () => boolean };
      attachmentToggle: { getChecked: () => boolean };
      syncToggle: { getChecked: () => boolean };
    },
    onSaved?: () => void,
  ): void {
    const value = (id: string) =>
      (
        form.querySelector(`#setting-${id}`) as HTMLInputElement | null
      )?.value.trim() || "";
    const selected = (id: string, fallback: string) => {
      const el = form.querySelector(`#setting-${id}`) as
        (HTMLElement & { getValue?: () => string }) | null;
      return el?.getValue?.() || fallback;
    };
    setPref(
      "mineruServiceMode",
      selected("mineruServiceMode", "official") === "custom"
        ? "custom"
        : "official",
    );
    setPref("mineruCustomApiUrl", value("mineruCustomApiUrl"));
    setPref(
      "mineruCustomApiFormat",
      selected("mineruCustomApiFormat", "file-parse"),
    );
    setPref("mineruCustomApiKey", value("mineruCustomApiKey"));
    setPref("mineruApiKey", value("mineruApiKey"));
    setPref(
      "mineruModelVersion",
      selected("mineruModelVersion", "vlm") === "pipeline" ? "pipeline" : "vlm",
    );
    setPref("mineruSaveMarkdown", toggles.markdownToggle.getChecked());
    setPref("mineruSaveAsAttachment", toggles.attachmentToggle.getChecked());
    setPref("mineruSyncExternal", toggles.syncToggle.getChecked());
    setPref("mineruExternalPath", value("mineruExternalPath"));
    setPref(
      "mineruFileNameMode",
      selected("mineruFileNameMode", "citationKey-title"),
    );
    onSaved?.();
    this.saveIndicator?.showSaved();
  }
}
