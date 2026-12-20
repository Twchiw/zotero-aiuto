/**
 * 模型端点配置面板（macOS Sequoia 设计系统）
 *
 * 支持多端点增删改排序、实时配置就绪状态检测、模型列表搜索过滤、
 * 端点级 PDF 模式局部更新，以及全局路由与容错策略设置。
 */

import type { FluentMessageId } from "../../../../typings/i10n";
import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import {
  LLMEndpointManager,
  type LLMEndpoint,
  type LLMEndpointProviderType,
  type LLMRoutingStrategy,
} from "../../llmEndpointManager";
import { defaultCompatibleModel } from "../../llmproviders/shared/generationParams";
import { normalizeReasoningEffortSetting } from "../../llmproviders/shared/reasoning";
import { parseCustomRequestHeaders } from "../../llmproviders/shared/requestHeaders";
import type { LLMModelInfo } from "../../llmproviders/types";
import LLMService from "../../llmService";
import {
  createButton,
  createFormGroup,
  createInput,
  createInsetGroup,
  createSearchInput,
  createSelect,
  createSettingRow,
  createTextarea,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
} from "./components";
import { createIcon } from "./icons";
import { createHtmlElement } from "./theme";

export type EndpointPanelOptions = {
  modalHost?: HTMLElement;
  onChange?: () => void;
  showTitle?: boolean;
  showAddButton?: boolean;
};

type DraftEndpoint = {
  name: string;
  providerType: LLMEndpointProviderType;
};

type EndpointHeaderRefs = {
  card: HTMLElement;
  subtitle: HTMLElement;
  modelChip: HTMLElement;
  statusPill: HTMLElement;
};

function t(
  key: FluentMessageId | string,
  args?: Record<string, unknown>,
): string {
  return getString(key, args ? { args } : {});
}

function endpointProviderOptions(): Array<{ value: string; label: string }> {
  return LLMEndpointManager.providerTypes().map((providerType) => ({
    value: providerType,
    label: LLMEndpointManager.providerLabel(providerType),
  }));
}

function reasoningEffortOptions(): Array<{ value: string; label: string }> {
  return [
    { value: "default", label: t("endpoint-reasoning-default") },
    { value: "none", label: t("endpoint-reasoning-none") },
    { value: "low", label: t("endpoint-reasoning-low") },
    { value: "medium", label: t("endpoint-reasoning-medium") },
    { value: "high", label: t("endpoint-reasoning-high") },
    { value: "xhigh", label: t("endpoint-reasoning-xhigh") },
  ];
}

function localizedPdfProcessModeLabel(mode: string): string {
  if (mode === "text") return t("endpoint-pdf-text-short");
  if (mode === "mineru") return t("endpoint-pdf-mineru-short");
  return t("endpoint-pdf-base64-short");
}

function pdfProcessModeOptions(): Array<{ value: string; label: string }> {
  const globalLabel = localizedPdfProcessModeLabel(
    LLMEndpointManager.getGlobalPdfProcessMode(),
  );
  return [
    { value: "global", label: t("endpoint-pdf-global", { mode: globalLabel }) },
    { value: "base64", label: t("endpoint-pdf-base64") },
    { value: "text", label: t("endpoint-pdf-text") },
    { value: "mineru", label: t("endpoint-pdf-mineru") },
  ];
}

function endpointSupportsReasoningEffort(endpoint: LLMEndpoint): boolean {
  return (
    endpoint.providerType === "openai" ||
    endpoint.providerType === "openai-compat" ||
    endpoint.providerType === "openrouter"
  );
}

export class EndpointSettingsPanel {
  private root: HTMLElement;
  private endpoints: LLMEndpoint[];
  private expandedEndpointIds = new Set<string>();
  private options: EndpointPanelOptions;
  private headerRefs = new Map<string, EndpointHeaderRefs>();
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRetryValue: string | null = null;

  constructor(options: EndpointPanelOptions = {}) {
    this.options = options;
    const baseDoc =
      options.modalHost?.ownerDocument || Zotero.getMainWindow().document;
    this.root = createHtmlElement(baseDoc, "section", {
      id: "zotero-aiuto-endpoint-settings-panel",
      className: "ai-endpoint-panel",
    });
    this.endpoints = LLMEndpointManager.getEndpoints();
    this.render();
  }

  private getDoc(): Document {
    return (
      this.root.ownerDocument ||
      this.options.modalHost?.ownerDocument ||
      Zotero.getMainWindow().document
    );
  }

  public getElement(): HTMLElement {
    return this.root;
  }

  public flushPendingPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      LLMEndpointManager.saveEndpoints(this.endpoints);
      this.options.onChange?.();
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
      const raw = this.pendingRetryValue;
      this.pendingRetryValue = null;
      if (raw !== null) {
        this.commitMaxApiSwitchCount(raw);
      }
    }
  }

  public cancelPendingPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.pendingRetryValue = null;
  }

  private commitMaxApiSwitchCount(rawValue: string): number {
    const value = Math.max(1, parseInt(rawValue || "3", 10) || 3);
    setPref("maxApiSwitchCount" as any, String(value));
    this.options.onChange?.();
    return value;
  }

  private persist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    LLMEndpointManager.saveEndpoints(this.endpoints);
    this.options.onChange?.();
  }

  private schedulePersist(delayMs: number = 450): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
    }
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      LLMEndpointManager.saveEndpoints(this.endpoints);
      this.options.onChange?.();
    }, delayMs);
  }

  private rerender(): void {
    this.endpoints = LLMEndpointManager.getEndpoints();
    this.render();
  }

  private isNameUnique(name: string, currentId?: string): boolean {
    const normalized = name.trim().toLowerCase();
    if (!normalized) return false;
    return !this.endpoints.some(
      (endpoint) =>
        endpoint.id !== currentId &&
        endpoint.name.trim().toLowerCase() === normalized,
    );
  }

  private isEndpointReady(endpoint: LLMEndpoint): boolean {
    const urlOk = Boolean((endpoint.apiUrl || "").trim());
    const modelOk = Boolean((endpoint.model || "").trim());
    const allowsEmptyKey = LLMEndpointManager.providerAllowsEmptyApiKey(
      endpoint.providerType,
    );
    const keyOk = allowsEmptyKey || Boolean((endpoint.apiKey || "").trim());
    return urlOk && modelOk && keyOk;
  }

  private updateHeaderStatus(endpoint: LLMEndpoint): void {
    const refs = this.headerRefs.get(endpoint.id);
    if (!refs) return;

    refs.card.classList.toggle("is-disabled", !endpoint.enabled);

    refs.subtitle.textContent = t("endpoint-card-subtitle", {
      provider: LLMEndpointManager.providerLabel(endpoint.providerType),
      pdf: this.describeEndpointPdfMode(endpoint),
    });

    const modelName = (endpoint.model || "").trim();
    refs.modelChip.textContent = modelName || t("endpoint-model-badge-empty");
    refs.modelChip.title = modelName;

    refs.statusPill.className = "ai-pill";
    if (!endpoint.enabled) {
      refs.statusPill.textContent = t("endpoint-status-disabled");
    } else if (this.isEndpointReady(endpoint)) {
      refs.statusPill.classList.add("ai-pill--success");
      refs.statusPill.textContent = t("endpoint-status-ready");
    } else {
      refs.statusPill.classList.add("ai-pill--warn");
      refs.statusPill.textContent = t("endpoint-status-incomplete");
    }
  }

  private render(): void {
    const doc = this.getDoc();
    this.root.textContent = "";
    this.headerRefs.clear();

    const showTitle = this.options.showTitle !== false;
    const showAddButton = this.options.showAddButton !== false;

    if (showTitle || showAddButton) {
      const header = createHtmlElement(doc, "div", {
        className: "ai-endpoint-panel__header",
      });

      if (showTitle) {
        const titleWrap = createHtmlElement(doc, "div", {
          children: [
            createHtmlElement(doc, "h3", {
              className: "ai-group__title",
              textContent: t("endpoint-panel-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-group__desc",
              textContent: t("endpoint-panel-description"),
            }),
          ],
        });
        header.appendChild(titleWrap);
      }

      if (showAddButton) {
        const addButton = createButton({
          id: "zotero-aiuto-add-endpoint-button",
          label: t("endpoint-add-btn"),
          icon: "plus",
          variant: "primary",
          size: "sm",
          doc,
          onClick: () => this.openAddEndpointDialog(),
        });
        header.appendChild(addButton);
      }

      this.root.appendChild(header);
    }

    const list = createHtmlElement(doc, "div", {
      className: "ai-endpoint-list",
    });

    this.endpoints.forEach((endpoint, index) => {
      list.appendChild(this.renderEndpointCard(endpoint, index));
    });

    this.root.appendChild(list);
    this.root.appendChild(this.renderRoutingControls());
  }

  private renderRoutingControls(): HTMLElement {
    const doc = this.getDoc();
    const group = createInsetGroup({
      title: t("endpoint-routing-section-title"),
      description: t("endpoint-routing-section-desc"),
      doc,
    });

    const strategy = LLMEndpointManager.getRoutingStrategy();
    const strategySelect = createSelect(
      "llmRoutingStrategy",
      [
        { value: "priority", label: t("endpoint-routing-priority") },
        { value: "roundRobin", label: t("endpoint-routing-round-robin") },
      ],
      strategy,
      (value) => {
        LLMEndpointManager.setRoutingStrategy(value as LLMRoutingStrategy);
        this.options.onChange?.();
      },
      doc,
    );
    strategySelect.classList.add("ai-settings-control-w-lg");
    group.appendRow(
      createSettingRow({
        label: t("endpoint-routing-strategy"),
        description: t("endpoint-routing-help"),
        control: strategySelect,
        doc,
      }),
    );

    const retryInput = createInput(
      "maxApiSwitchCount",
      "number",
      String(getPref("maxApiSwitchCount" as any) || "3"),
      "3",
      doc,
    );
    retryInput.min = "1";
    retryInput.step = "1";
    retryInput.classList.add("ai-settings-control-w-sm");

    retryInput.addEventListener("input", () => {
      this.pendingRetryValue = retryInput.value;
      if (this.retryTimer) clearTimeout(this.retryTimer);
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        const raw = this.pendingRetryValue ?? retryInput.value;
        this.pendingRetryValue = null;
        const value = this.commitMaxApiSwitchCount(raw);
        if (retryInput.isConnected) {
          retryInput.value = String(value);
        }
      }, 500);
    });
    retryInput.addEventListener("change", () => {
      if (this.retryTimer) {
        clearTimeout(this.retryTimer);
        this.retryTimer = null;
      }
      this.pendingRetryValue = null;
      const value = this.commitMaxApiSwitchCount(retryInput.value);
      retryInput.value = String(value);
    });

    group.appendRow(
      createSettingRow({
        label: t("endpoint-max-api-switch"),
        description: t("endpoint-max-api-switch-help"),
        control: retryInput,
        doc,
      }),
    );

    return group.root;
  }

  private renderEndpointCard(
    endpoint: LLMEndpoint,
    index: number,
  ): HTMLElement {
    const doc = this.getDoc();
    const isExpanded = this.expandedEndpointIds.has(endpoint.id);
    const card = createHtmlElement(doc, "article", {
      id: `endpoint-card-${endpoint.id}`,
      className: `ai-endpoint-card${isExpanded ? " is-expanded" : ""}${
        endpoint.enabled ? "" : " is-disabled"
      }`,
      attributes: {
        "data-zotero-aiuto-endpoint-name": endpoint.name || "",
      },
      styles: isExpanded ? { zIndex: String(100 - index) } : undefined,
    });

    const header = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__header",
    });
    header.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("button, input, label, .ai-toggle")) return;
      if (isExpanded) this.expandedEndpointIds.delete(endpoint.id);
      else this.expandedEndpointIds.add(endpoint.id);
      this.render();
    });

    const identity = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__identity",
    });

    const syncToggleA11y = () => {
      const stateLabel = endpoint.enabled
        ? t("endpoint-enabled")
        : t("endpoint-disabled");
      toggle.title = stateLabel;
      toggle.input.setAttribute(
        "aria-label",
        `${endpoint.name || t("endpoint-unnamed-provider")} — ${stateLabel}`,
      );
    };
    const toggle = createToggleSwitch({
      checked: endpoint.enabled,
      doc,
      onChange: (checked) => {
        endpoint.enabled = checked;
        syncToggleA11y();
        this.persist();
        this.updateHeaderStatus(endpoint);
      },
    });
    syncToggleA11y();

    const nameEl = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__name",
      textContent: endpoint.name || t("endpoint-unnamed-provider"),
      title: endpoint.name || t("endpoint-unnamed-provider"),
    });

    const modelChip = createHtmlElement(doc, "span", {
      className: "ai-chip",
    });
    const statusPill = createHtmlElement(doc, "span", {
      className: "ai-pill",
    });

    const titleRow = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__title-row",
      children: [nameEl, modelChip, statusPill],
    });

    const subtitle = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__subtitle",
    });

    const meta = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__meta",
      children: [titleRow, subtitle],
    });

    identity.append(toggle, meta);
    header.appendChild(identity);

    const actions = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__actions",
    });

    actions.appendChild(
      createButton({
        icon: "arrow-up",
        iconOnly: true,
        variant: "subtle",
        size: "sm",
        label: t("endpoint-move-up"),
        disabled: index === 0,
        doc,
        onClick: (event) => {
          event.stopPropagation();
          if (index <= 0) return;
          const [item] = this.endpoints.splice(index, 1);
          this.endpoints.splice(index - 1, 0, item);
          this.persist();
          this.rerender();
        },
      }),
    );

    actions.appendChild(
      createButton({
        icon: "arrow-down",
        iconOnly: true,
        variant: "subtle",
        size: "sm",
        label: t("endpoint-move-down"),
        disabled: index === this.endpoints.length - 1,
        doc,
        onClick: (event) => {
          event.stopPropagation();
          if (index >= this.endpoints.length - 1) return;
          const [item] = this.endpoints.splice(index, 1);
          this.endpoints.splice(index + 1, 0, item);
          this.persist();
          this.rerender();
        },
      }),
    );

    const expandButton = createButton({
      id: `endpoint-expand-${endpoint.id}`,
      label: isExpanded
        ? t("endpoint-collapse-details")
        : t("endpoint-details"),
      icon: isExpanded ? "chevron-down" : "chevron-right",
      variant: isExpanded ? "secondary" : "subtle",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        if (isExpanded) this.expandedEndpointIds.delete(endpoint.id);
        else this.expandedEndpointIds.add(endpoint.id);
        this.render();
      },
    });
    actions.appendChild(expandButton);

    actions.appendChild(
      createButton({
        icon: "trash",
        iconOnly: true,
        variant: "subtle",
        size: "sm",
        label: t("endpoint-delete"),
        doc,
        onClick: (event) => {
          event.stopPropagation();
          void this.confirmDeleteEndpoint(endpoint);
        },
      }),
    );

    header.appendChild(actions);
    card.appendChild(header);

    this.headerRefs.set(endpoint.id, {
      card,
      subtitle,
      modelChip,
      statusPill,
    });
    this.updateHeaderStatus(endpoint);

    if (isExpanded) {
      card.appendChild(this.renderEndpointDetails(endpoint));
    }

    return card;
  }

  private async confirmDeleteEndpoint(endpoint: LLMEndpoint): Promise<void> {
    const doc = this.getDoc();
    const displayName = endpoint.name || t("endpoint-unnamed-provider");
    const isLast = this.endpoints.length <= 1;

    const confirmed = await openConfirmSheet({
      title: isLast
        ? t("endpoint-delete-last-confirm-title")
        : t("endpoint-delete-confirm-title"),
      message: isLast
        ? t("endpoint-delete-last-confirm-message", { name: displayName })
        : t("endpoint-delete-confirm-message", { name: displayName }),
      confirmLabel: isLast
        ? t("endpoint-delete-last-confirm-action")
        : t("endpoint-delete"),
      danger: true,
      doc,
    });
    if (!confirmed) return;

    if (isLast) {
      endpoint.enabled = false;
    } else {
      this.endpoints = this.endpoints.filter((item) => item.id !== endpoint.id);
      this.expandedEndpointIds.delete(endpoint.id);
    }
    this.persist();
    this.rerender();
  }

  private renderEndpointDetails(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const details = createHtmlElement(doc, "div", {
      className: "ai-endpoint-card__body",
    });

    const connSection = createHtmlElement(doc, "div", {
      className: "ai-endpoint-section",
      children: [
        createHtmlElement(doc, "h4", {
          className: "ai-endpoint-section__title",
          textContent: t("endpoint-group-connection"),
        }),
      ],
    });
    connSection.appendChild(this.renderApiUrlField(endpoint));
    connSection.appendChild(this.renderApiKeyField(endpoint));
    connSection.appendChild(this.renderModelField(endpoint));
    details.appendChild(connSection);

    const advSection = createHtmlElement(doc, "div", {
      className: "ai-endpoint-section",
      children: [
        createHtmlElement(doc, "h4", {
          className: "ai-endpoint-section__title",
          textContent: t("endpoint-group-advanced"),
        }),
      ],
    });
    advSection.appendChild(this.renderCustomHeadersField(endpoint));
    advSection.appendChild(this.renderPdfProcessModeField(endpoint));
    if (endpointSupportsReasoningEffort(endpoint)) {
      advSection.appendChild(this.renderReasoningEffortField(endpoint));
    }
    advSection.appendChild(this.renderConnectionTest(endpoint));
    details.appendChild(advSection);

    return details;
  }

  private renderApiUrlField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const stack = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const apiUrlInput = createInput(
      `endpoint-${endpoint.id}-url`,
      "text",
      endpoint.apiUrl,
      LLMEndpointManager.providerDefaults(endpoint.providerType).apiUrl,
      doc,
    );
    apiUrlInput.addEventListener("input", () => {
      endpoint.apiUrl = apiUrlInput.value;
      this.updateEndpointPreview(endpoint);
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    apiUrlInput.addEventListener("blur", () => this.persist());

    if (endpoint.providerType === "openai-compat") {
      let previousDefault = defaultCompatibleModel(endpoint.apiUrl);
      apiUrlInput.addEventListener("change", () => {
        const nextDefault = defaultCompatibleModel(apiUrlInput.value);
        const field = doc.getElementById(
          `setting-endpoint-${endpoint.id}-model`,
        ) as HTMLInputElement | null;
        if (field) field.placeholder = nextDefault;
        if (
          previousDefault !== nextDefault &&
          endpoint.model === previousDefault
        ) {
          endpoint.model = nextDefault;
          if (field) field.value = nextDefault;
          this.updateHeaderStatus(endpoint);
          this.persist();
        }
        previousDefault = nextDefault;
      });
    }

    const preview = createHtmlElement(doc, "span", {
      className: "ai-settings-preview-url",
      attributes: { "data-endpoint-preview": endpoint.id },
    });

    const hintRow = createHtmlElement(doc, "div", {
      className: "ai-settings-hint-row",
      children: [
        createHtmlElement(doc, "span", {
          textContent: t("endpoint-required"),
        }),
        preview,
      ],
    });

    stack.append(apiUrlInput, hintRow);
    this.updateEndpointPreview(endpoint, preview);

    return createFormGroup(t("endpoint-api-url-label"), stack, undefined, doc);
  }

  private renderApiKeyField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const allowsEmptyKey = LLMEndpointManager.providerAllowsEmptyApiKey(
      endpoint.providerType,
    );

    const row = createHtmlElement(doc, "div", {
      className: "ai-settings-inline ai-settings-inline--grow",
    });

    const apiKeyInput = createInput(
      `endpoint-${endpoint.id}-key`,
      "password",
      endpoint.apiKey,
      allowsEmptyKey ? t("endpoint-optional") : "sk-...",
      doc,
    );
    apiKeyInput.addEventListener("input", () => {
      endpoint.apiKey = apiKeyInput.value;
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    apiKeyInput.addEventListener("blur", () => this.persist());

    const toggleButton = createButton({
      icon: "eye",
      iconOnly: true,
      variant: "secondary",
      size: "md",
      label: t("endpoint-toggle-key"),
      doc,
      onClick: () => {
        const isHidden = apiKeyInput.type === "password";
        apiKeyInput.type = isHidden ? "text" : "password";
        toggleButton.textContent = "";
        toggleButton.appendChild(
          createIcon(isHidden ? "eye-off" : "eye", { size: 15, doc }),
        );
      },
    });

    row.append(apiKeyInput, toggleButton);
    return createFormGroup(
      allowsEmptyKey
        ? t("endpoint-api-key-label")
        : t("endpoint-api-key-required-label"),
      row,
      allowsEmptyKey
        ? t("endpoint-ollama-key-help")
        : t("endpoint-api-key-help"),
      doc,
    );
  }

  private renderModelField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const stack = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const row = createHtmlElement(doc, "div", {
      className: "ai-settings-inline ai-settings-inline--grow",
    });

    const modelInput = createInput(
      `endpoint-${endpoint.id}-model`,
      "text",
      endpoint.model,
      endpoint.providerType === "openai-compat"
        ? defaultCompatibleModel(endpoint.apiUrl)
        : LLMEndpointManager.providerDefaults(endpoint.providerType).model,
      doc,
    );
    modelInput.addEventListener("input", () => {
      endpoint.model = modelInput.value;
      this.updateEndpointPreview(endpoint);
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    modelInput.addEventListener("blur", () => this.persist());

    const fetchButton = createButton({
      label: t("endpoint-fetch-models"),
      icon: "refresh",
      variant: "secondary",
      size: "md",
      doc,
    });

    row.append(modelInput, fetchButton);

    const modelDrawer = createHtmlElement(doc, "div", {
      className: "ai-endpoint-models",
    });

    fetchButton.addEventListener("click", () => {
      void this.fetchModels(endpoint, modelDrawer, modelInput, fetchButton);
    });

    stack.append(row, modelDrawer);
    return createFormGroup(
      t("endpoint-model-label"),
      stack,
      t("endpoint-model-help"),
      doc,
    );
  }

  private renderCustomHeadersField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const stack = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const input = createTextarea(
      `endpoint-${endpoint.id}-customHeaders`,
      endpoint.customHeaders || "",
      3,
      t("endpoint-custom-headers-placeholder"),
      doc,
    );
    input.spellcheck = false;

    const error = createHtmlElement(doc, "div", {
      id: `${input.id}-error`,
      className: "ai-settings-error-text",
      attributes: { role: "status" },
    });
    input.setAttribute("aria-describedby", error.id);

    const validate = () => {
      try {
        parseCustomRequestHeaders(input.value);
        error.textContent = "";
        input.setAttribute("aria-invalid", "false");
      } catch (cause) {
        error.textContent =
          cause instanceof Error ? cause.message : String(cause);
        input.setAttribute("aria-invalid", "true");
      }
    };

    input.addEventListener("input", () => {
      endpoint.customHeaders = input.value;
      validate();
      this.schedulePersist();
    });
    input.addEventListener("blur", () => this.persist());
    validate();

    stack.append(input, error);
    const group = createFormGroup(
      t("endpoint-custom-headers-label"),
      stack,
      t("endpoint-custom-headers-help"),
      doc,
    );
    group.querySelector("label")?.setAttribute("for", input.id);
    return group;
  }

  private renderPdfProcessModeField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const value = LLMEndpointManager.normalizePdfProcessMode(
      endpoint.pdfProcessMode,
    );
    endpoint.pdfProcessMode = value;

    const stack = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const status = createHtmlElement(doc, "div", {
      className: "ai-settings-hint-row",
    });
    const badge = createHtmlElement(doc, "span", {
      className: "ai-pill",
    });
    const hint = createHtmlElement(doc, "span");
    status.append(badge, hint);

    const refreshPdfBadge = () => {
      const configured = LLMEndpointManager.normalizePdfProcessMode(
        endpoint.pdfProcessMode,
      );
      const effectiveMode =
        LLMEndpointManager.getEffectivePdfProcessMode(endpoint);
      const effectiveLabel = localizedPdfProcessModeLabel(effectiveMode);
      const supportsBase64 = this.endpointSupportsPdfBase64(endpoint);
      const unsupported = effectiveMode === "base64" && !supportsBase64;

      badge.className = unsupported
        ? "ai-pill ai-pill--warn"
        : "ai-pill ai-pill--info";
      badge.textContent = t("endpoint-effective-pdf-mode", {
        mode: effectiveLabel,
      });

      if (unsupported) {
        hint.textContent = t("endpoint-pdf-unsupported");
      } else if (configured === "global") {
        hint.textContent = t("endpoint-pdf-global-help");
      } else {
        hint.textContent = t("endpoint-pdf-override-help");
      }
    };

    const select = createSelect(
      `endpoint-${endpoint.id}-pdfProcessMode`,
      pdfProcessModeOptions(),
      value,
      (newValue) => {
        endpoint.pdfProcessMode =
          LLMEndpointManager.normalizePdfProcessMode(newValue);
        this.persist();
        refreshPdfBadge();
        this.updateHeaderStatus(endpoint);
      },
      doc,
    );

    refreshPdfBadge();
    stack.append(select, status);

    return createFormGroup(
      t("endpoint-pdf-mode-label"),
      stack,
      t("endpoint-pdf-mode-help"),
      doc,
    );
  }

  private renderReasoningEffortField(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const defaults = LLMEndpointManager.providerDefaults(endpoint.providerType);
    const value = normalizeReasoningEffortSetting(
      endpoint.reasoningEffort,
      defaults.reasoningEffort || "default",
    );
    endpoint.reasoningEffort = value;

    const select = createSelect(
      `endpoint-${endpoint.id}-reasoningEffort`,
      reasoningEffortOptions(),
      value,
      (newValue) => {
        endpoint.reasoningEffort = normalizeReasoningEffortSetting(
          newValue,
          "default",
        );
        this.persist();
      },
      doc,
    );

    return createFormGroup(
      t("endpoint-reasoning-label"),
      select,
      undefined,
      doc,
    );
  }

  private renderConnectionTest(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const stack = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const actions = createHtmlElement(doc, "div", {
      className: "ai-settings-inline",
    });

    const status = createHtmlElement(doc, "pre", {
      id: `endpoint-status-${endpoint.id}`,
      className: "ai-code-output",
    });

    const testButton = createButton({
      id: `endpoint-test-button-${endpoint.id}`,
      label: t("endpoint-test-connection"),
      icon: "play",
      variant: "primary",
      size: "sm",
      className: "zotero-aiuto-endpoint-test-button",
      doc,
      onClick: () => {
        void this.testEndpoint(endpoint, status, testButton);
      },
    });

    const copyButton = createButton({
      label: t("endpoint-copy-details"),
      icon: "copy",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        void this.copyConnectionDetails(status);
      },
    });

    actions.append(testButton, copyButton);
    stack.append(actions, status);

    return createFormGroup(
      t("endpoint-connection-test"),
      stack,
      t("endpoint-test-help"),
      doc,
    );
  }

  private async fetchModels(
    endpoint: LLMEndpoint,
    drawer: HTMLElement,
    modelInput: HTMLInputElement,
    fetchButton: HTMLButtonElement,
  ): Promise<void> {
    const doc = this.getDoc();
    drawer.classList.add("is-open");
    drawer.textContent = "";
    drawer.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-endpoint-models__empty",
        textContent: t("endpoint-fetching-models"),
      }),
    );

    fetchButton.disabled = true;
    try {
      this.persist();
      const models = await LLMService.listModels(endpoint.providerType, {
        apiUrl: endpoint.apiUrl,
        apiKey: endpoint.apiKey,
        model: endpoint.model,
        customHeaders: parseCustomRequestHeaders(endpoint.customHeaders),
        stream: false,
      });
      if (!drawer.isConnected) return;
      this.renderModelList(models, drawer, endpoint, modelInput);
    } catch (error: any) {
      if (!drawer.isConnected) return;
      drawer.textContent = "";
      drawer.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-endpoint-models__error",
          textContent: error?.message || String(error),
        }),
      );
    } finally {
      if (drawer.isConnected && fetchButton.isConnected) {
        fetchButton.disabled = false;
      }
    }
  }

  private renderModelList(
    models: LLMModelInfo[],
    drawer: HTMLElement,
    endpoint: LLMEndpoint,
    modelInput: HTMLInputElement,
  ): void {
    const doc = this.getDoc();
    drawer.textContent = "";

    if (models.length === 0) {
      drawer.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-endpoint-models__empty",
          textContent: t("endpoint-no-models"),
        }),
      );
      return;
    }

    const meta = createHtmlElement(doc, "div", {
      className: "ai-endpoint-models__meta",
    });
    const countLabel = createHtmlElement(doc, "span", {
      textContent: t("endpoint-model-count", { count: models.length }),
    });
    const closeBtn = createButton({
      icon: "x",
      iconOnly: true,
      variant: "subtle",
      size: "sm",
      label: getString("ui-modal-close"),
      doc,
      onClick: () => {
        drawer.classList.remove("is-open");
      },
    });
    meta.append(countLabel, closeBtn);

    const listEl = createHtmlElement(doc, "div", {
      className: "ai-endpoint-models__list",
    });

    const renderFiltered = (query: string) => {
      const q = query.trim().toLowerCase();
      const filtered = q
        ? models.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              (m.name && m.name.toLowerCase().includes(q)),
          )
        : models;

      countLabel.textContent = t("endpoint-model-count", {
        count: filtered.length,
      });
      listEl.textContent = "";

      if (filtered.length === 0) {
        listEl.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-endpoint-models__empty",
            textContent: t("endpoint-model-search-empty"),
          }),
        );
        return;
      }

      for (const model of filtered) {
        const item = createHtmlElement(doc, "button", {
          className: "ai-endpoint-models__item",
          attributes: { type: "button" },
          children: [
            createHtmlElement(doc, "span", {
              textContent: model.name
                ? `${model.id} — ${model.name}`
                : model.id,
            }),
          ],
        });
        item.addEventListener("click", () => {
          endpoint.model = model.id;
          modelInput.value = model.id;
          this.updateEndpointPreview(endpoint);
          this.updateHeaderStatus(endpoint);
          this.persist();
          drawer.classList.remove("is-open");
        });
        listEl.appendChild(item);
      }
    };

    const search = createSearchInput({
      placeholder: t("endpoint-model-search-placeholder"),
      doc,
      onInput: (val) => renderFiltered(val),
    });

    drawer.append(search.container, meta, listEl);
    renderFiltered("");
    search.input.focus();
  }

  public openAddEndpointDialog(): void {
    const doc = this.getDoc();
    const draft: DraftEndpoint = {
      name: "",
      providerType: "openai-compat",
    };

    const body = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const nameInput = createInput(
      "new-endpoint-name",
      "text",
      "",
      t("endpoint-provider-name-placeholder"),
      doc,
    );
    const nameGroup = createFormGroup(
      t("endpoint-provider-name"),
      nameInput,
      undefined,
      doc,
    );
    nameGroup.style.marginBottom = "10px";

    const providerSelect = createSelect(
      "new-endpoint-provider",
      endpointProviderOptions(),
      draft.providerType,
      (value) => {
        draft.providerType = value as LLMEndpointProviderType;
      },
      doc,
    );
    const providerGroup = createFormGroup(
      t("endpoint-provider-type"),
      providerSelect,
      undefined,
      doc,
    );
    providerGroup.style.marginBottom = "6px";

    const errorEl = createHtmlElement(doc, "div", {
      className: "ai-settings-error-text",
      attributes: { role: "status" },
    });

    body.append(nameGroup, providerGroup, errorEl);

    const cancelButton = createButton({
      label: t("endpoint-cancel"),
      variant: "secondary",
      doc,
    });
    const confirmButton = createButton({
      label: t("endpoint-ok"),
      variant: "primary",
      disabled: true,
      doc,
    });

    const validate = () => {
      draft.name = nameInput.value.trim();
      let message = "";
      if (!draft.name) {
        message = t("endpoint-name-required");
      } else if (!this.isNameUnique(draft.name)) {
        message = t("endpoint-name-unique");
      }
      errorEl.textContent = message;
      confirmButton.disabled = Boolean(message);
    };

    const handle = openModalSheet({
      title: t("endpoint-add-provider-title"),
      body,
      footer: [cancelButton, confirmButton],
      width: "440px",
      doc,
    });

    const submit = () => {
      validate();
      if (confirmButton.disabled) return;
      const endpoint = LLMEndpointManager.createEndpoint(draft.providerType);
      endpoint.name = draft.name;
      this.endpoints.push(endpoint);
      this.expandedEndpointIds.add(endpoint.id);
      this.persist();
      handle.close();
      this.rerender();
    };

    nameInput.addEventListener("input", validate);
    nameInput.addEventListener("keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    cancelButton.addEventListener("click", () => handle.close());
    confirmButton.addEventListener("click", submit);

    setTimeout(() => nameInput.focus(), 0);
  }

  private endpointSupportsPdfBase64(endpoint: LLMEndpoint): boolean {
    try {
      return LLMService.endpointSupportsPdfBase64(endpoint);
    } catch {
      return true;
    }
  }

  private describeEndpointPdfMode(endpoint: LLMEndpoint): string {
    const configured = LLMEndpointManager.normalizePdfProcessMode(
      endpoint.pdfProcessMode,
    );
    const effective = LLMEndpointManager.getEffectivePdfProcessMode(endpoint);
    const effectiveLabel = localizedPdfProcessModeLabel(effective);
    return configured === "global"
      ? t("endpoint-follow-global", { mode: effectiveLabel })
      : effectiveLabel;
  }

  private async testEndpoint(
    endpoint: LLMEndpoint,
    status: HTMLElement,
    testButton: HTMLButtonElement,
  ): Promise<void> {
    status.className = "ai-code-output";
    status.textContent = t("endpoint-testing");
    testButton.disabled = true;

    try {
      this.persist();
      const result = await LLMService.testEndpointConnection(endpoint);
      if (!status.isConnected) return;
      status.className = "ai-code-output ai-code-output--success";
      status.textContent = result || t("endpoint-connection-success");
    } catch (error: any) {
      if (!status.isConnected) return;
      status.className = "ai-code-output ai-code-output--error";
      status.textContent = error?.message || String(error);
    } finally {
      if (status.isConnected && testButton.isConnected) {
        testButton.disabled = false;
      }
    }
  }

  private updateEndpointPreview(
    endpoint: LLMEndpoint,
    target?: HTMLElement | null,
  ): void {
    const preview =
      target ||
      (this.root.querySelector(
        `[data-endpoint-preview="${endpoint.id}"]`,
      ) as HTMLElement | null);
    if (!preview) return;
    const endpointUrl = this.buildEndpointPreview(endpoint);
    preview.textContent = t("endpoint-preview", { url: endpointUrl });
    preview.title = endpointUrl;
  }

  private buildEndpointPreview(endpoint: LLMEndpoint): string {
    const defaults = LLMEndpointManager.providerDefaults(endpoint.providerType);
    const rawUrl = (endpoint.apiUrl || defaults.apiUrl).trim();
    const model = (endpoint.model || defaults.model)
      .trim()
      .replace(/^models\//, "");

    if (endpoint.providerType === "openai") {
      return this.toResponsesEndpoint(rawUrl, "/v1");
    }
    if (
      endpoint.providerType === "openai-compat" ||
      endpoint.providerType === "openrouter"
    ) {
      return this.toChatCompletionsEndpoint(rawUrl);
    }
    if (endpoint.providerType === "google") {
      const base = rawUrl
        .replace(/\/+$/, "")
        .replace(/\/v1beta(?:\/.*)?$/i, "");
      return `${base}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    }
    if (endpoint.providerType === "anthropic") {
      const base = rawUrl.replace(/\/+$/, "").replace(/\/v1(?:\/.*)?$/i, "");
      return `${base}/v1/messages`;
    }
    if (endpoint.providerType === "ollama") {
      return this.toOllamaChatEndpoint(rawUrl);
    }
    return this.toResponsesEndpoint(rawUrl, "");
  }

  private toResponsesEndpoint(url: string, defaultVersionPath: string): string {
    const raw = url.trim().replace(/\/+$/, "");
    if (!raw) return "";
    if (/\/responses$/i.test(raw)) return raw;
    if (/\/v\d+(?:beta)?$/i.test(raw)) return `${raw}/responses`;
    if (/\/v\d+(?:beta)?\/.+$/i.test(raw)) {
      return raw.replace(/(\/v\d+(?:beta)?)(?:\/.*)?$/i, "$1/responses");
    }
    return `${raw}${defaultVersionPath}/responses`;
  }

  private toChatCompletionsEndpoint(url: string): string {
    const raw = url.trim().replace(/\/+$/, "");
    if (!raw) return "";
    if (/\/(?:v\d+(?:beta)?\/)?chat\/completions$/i.test(raw)) return raw;
    if (/\/v\d+(?:beta)?$/i.test(raw)) return `${raw}/chat/completions`;
    if (/\/v\d+(?:beta)?\/.+$/i.test(raw)) {
      return raw.replace(/(\/v\d+(?:beta)?)(?:\/.*)?$/i, "$1/chat/completions");
    }
    return `${raw}/v1/chat/completions`;
  }

  private toOllamaChatEndpoint(url: string): string {
    const raw = url.trim().replace(/\/+$/, "");
    if (!raw) return "";
    const base = raw
      .replace(/\/v1(?:\/chat\/completions)?$/i, "")
      .replace(/\/api(?:\/chat|\/generate|\/tags)?$/i, "")
      .replace(/\/chat$/i, "")
      .replace(/\/generate$/i, "");
    return `${base}/api/chat`;
  }

  private async copyConnectionDetails(status: HTMLElement): Promise<void> {
    const text = (status.textContent || "").trim();
    if (!text) {
      new ztoolkit.ProgressWindow(t("endpoint-connection-test"), {
        closeTime: 1800,
      })
        .createLine({ text: t("endpoint-no-test-details"), type: "default" })
        .show();
      return;
    }

    const doc = status.ownerDocument || this.getDoc();
    const win = doc.defaultView as (Window & typeof globalThis) | null;
    const clipboard = win?.navigator?.clipboard;

    let copied = false;
    try {
      if (Zotero.Utilities?.Internal?.copyTextToClipboard) {
        Zotero.Utilities.Internal.copyTextToClipboard(text);
        copied = true;
      }
    } catch {
      copied = false;
    }

    if (!copied) {
      try {
        if (clipboard?.writeText) {
          await clipboard.writeText(text);
          copied = true;
        }
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      try {
        const host = doc.body || doc.documentElement;
        if (!host) throw new Error("document host unavailable");
        const textarea = createHtmlElement(doc, "textarea", {
          styles: {
            position: "fixed",
            left: "-9999px",
            top: "0",
          },
        });
        textarea.value = text;
        host.appendChild(textarea);
        textarea.select();
        copied = Boolean(doc.execCommand("copy"));
        textarea.remove();
      } catch {
        copied = false;
      }
    }

    if (!copied) {
      new ztoolkit.ProgressWindow(t("endpoint-connection-test"), {
        closeTime: 2200,
      })
        .createLine({ text: t("endpoint-copy-failed"), type: "fail" })
        .show();
      return;
    }

    new ztoolkit.ProgressWindow(t("endpoint-connection-test"), {
      closeTime: 1500,
    })
      .createLine({ text: t("endpoint-copy-success"), type: "success" })
      .show();
  }
}

export default EndpointSettingsPanel;
