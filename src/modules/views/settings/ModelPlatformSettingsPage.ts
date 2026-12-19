/**
 * 模型平台设置页面（macOS Sequoia 设计系统）
 */

import { getString } from "../../../utils/locale";
import { showSetupWizard } from "../SetupWizard";
import { createButton, createSaveIndicator } from "../ui/components";
import { EndpointSettingsPanel } from "../ui/EndpointSettingsPanel";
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
      children: [endpointPanel.getElement()],
    });

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, body],
    });

    this.container.appendChild(page);
  }
}
