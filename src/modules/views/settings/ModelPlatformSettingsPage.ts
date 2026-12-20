/**
 * 模型平台设置页面（macOS Sequoia 设计系统）
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { pickFolder } from "../../folderPicker";
import {
  getMineruCustomApiFormat,
  isCustomMineruServer,
} from "../../mineruConfig";
import { showSetupWizard } from "../SetupWizard";
import {
  createButton,
  createDisclosure,
  createInput,
  createInsetGroup,
  createSaveIndicator,
  createSelect,
  createSettingRow,
  createToggleSwitch,
} from "../ui/components";
import { EndpointSettingsPanel } from "../ui/EndpointSettingsPanel";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

export class ModelPlatformSettingsPage {
  private container: HTMLElement;
  private endpointPanel: EndpointSettingsPanel | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public flushPendingSave(): void {
    this.endpointPanel?.flushPendingPersist();
  }

  public render(): void {
    const doc = this.container.ownerDocument || Zotero.getMainWindow().document;
    this.endpointPanel?.cancelPendingPersist();
    this.container.textContent = "";

    const saveIndicator = createSaveIndicator(doc);

    const endpointPanel = new EndpointSettingsPanel({
      modalHost: this.container,
      showTitle: false,
      showAddButton: false,
      onChange: () => saveIndicator.showSaved(),
    });
    this.endpointPanel = endpointPanel;

    const wizardBtn = createButton({
      label: getString("settings-model-platform-wizard-btn"),
      icon: "wand",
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
      label: getString("endpoint-add-btn"),
      icon: "plus",
      variant: "primary",
      size: "sm",
      doc,
      onClick: () => endpointPanel.openAddEndpointDialog(),
    });

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-model-platform-clean-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-model-platform-description"),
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
      className: "ai-page__body",
    });
    body.appendChild(endpointPanel.getElement());
    body.appendChild(this.buildMineruGroup(doc));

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

  private buildMineruGroup(doc: Document): HTMLElement {
    const group = createInsetGroup({
      title: getString("settings-model-platform-mineru-title"),
      description: getString("settings-model-platform-mineru-description"),
      doc,
    });
    const form = createHtmlElement(doc, "div", {
      className: "ai-settings-disclosure-inner",
    });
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
      () => this.saveMineruSettings(form),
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
      () => this.saveMineruSettings(form),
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
      () => this.saveMineruSettings(form),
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
      onChange: () => this.saveMineruSettings(form),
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
      onChange: () => this.saveMineruSettings(form),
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
      onChange: () => this.saveMineruSettings(form),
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
            this.saveMineruSettings(form);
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
      () => this.saveMineruSettings(form),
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
    form.addEventListener("input", () => this.saveMineruSettings(form));
    updateVisibility();

    const disclosure = createDisclosure({
      title: getString("settings-api-mineru-disclosure-title"),
      content: form,
      expanded: isCustomMineruServer(),
      doc,
    });
    group.card.appendChild(disclosure.root);
    return group.root;
  }

  private saveMineruSettings(form: HTMLElement): void {
    const value = (id: string) =>
      (
        form.querySelector(`#setting-${id}`) as HTMLInputElement | null
      )?.value.trim() || "";
    const checked = (id: string) =>
      Boolean(
        (form.querySelector(`#setting-${id}`) as HTMLInputElement | null)
          ?.checked,
      );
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
    setPref("mineruSaveMarkdown", checked("mineruSaveMarkdown"));
    setPref("mineruSaveAsAttachment", checked("mineruSaveAsAttachment"));
    setPref("mineruSyncExternal", checked("mineruSyncExternal"));
    setPref("mineruExternalPath", value("mineruExternalPath"));
    setPref(
      "mineruFileNameMode",
      selected("mineruFileNameMode", "citationKey-title"),
    );
  }
}
