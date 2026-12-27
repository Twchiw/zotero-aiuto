/**
 * 模型端点配置面板（v2 设计系统）
 *
 * - 顶部对称分区头（「大模型端点」+ 数量徽标 + 调用顺序）
 * - 每个端点独立成白底圆角卡片，默认展开第 1 张，折叠态显示默认模型与连接状态
 * - 正文 3 列网格（API 地址 / 默认模型与查看模型 / API 密钥）+ 无外框嵌入式端点高级选项
 * - 测试后在卡片底部局部刷新连接结果与复制详情操作，未测试时不渲染冗余底栏
 * - 所有端点下方独立挂载视觉降权的「全局默认参数」折叠条（应用于所有端点）
 */

import type { FluentMessageId } from "../../../../typings/i10n";
import { getString } from "../../../utils/locale";
import {
  getOutputLanguage,
  normalizeOutputLanguage,
} from "../../../utils/outputLanguage";
import { getPref, setPref } from "../../../utils/prefs";
import { DEFAULT_SYSTEM_ROLE_PROMPT } from "../../../utils/prompts";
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
  createCollapsedAdvancedBar,
  createFormGroup,
  createInput,
  createPopoverMenu,
  createSearchInput,
  createSelect,
  createSettingRow,
  createSlider,
  createTextarea,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type CollapsedAdvancedBarHandle,
} from "./components";
import { createIcon } from "./icons";
import { createHtmlElement } from "./theme";

export type EndpointPanelOptions = {
  modalHost?: HTMLElement;
  onChange?: () => void;
  showAddButton?: boolean;
};

type DraftEndpoint = {
  name: string;
  providerType: LLMEndpointProviderType;
};

type EndpointTestResult = {
  ok: boolean;
  latencyMs: number;
  timeText: string;
  details: string;
};

type EndpointHeaderRefs = {
  card: HTMLElement;
  statusPill: HTMLElement;
  modelSummary: HTMLElement;
};

function t(
  key: FluentMessageId | string,
  args?: Record<string, unknown>,
): string {
  return getString(key, args ? { args } : {});
}

function shortProviderLabel(providerType: LLMEndpointProviderType): string {
  const key = `settings-services-v2-provider-${providerType}`;
  const label = getString(key);
  if (label && label !== key) return label;
  return LLMEndpointManager.providerLabel(providerType);
}

function endpointProviderOptions(): Array<{ value: string; label: string }> {
  return LLMEndpointManager.providerTypes().map((providerType) => ({
    value: providerType,
    label: LLMEndpointManager.providerLabel(providerType),
  }));
}

function reasoningEffortOptions(): Array<{ value: string; label: string }> {
  return [
    { value: "none", label: t("endpoint-reasoning-none") },
    { value: "minimal", label: t("endpoint-reasoning-minimal") },
    { value: "low", label: t("endpoint-reasoning-low") },
    { value: "medium", label: t("endpoint-reasoning-medium") },
    { value: "high", label: t("endpoint-reasoning-high") },
    { value: "xhigh", label: t("endpoint-reasoning-xhigh") },
    { value: "max", label: t("endpoint-reasoning-max") },
  ];
}

function endpointSupportsReasoningEffort(endpoint: LLMEndpoint): boolean {
  return (
    endpoint.providerType === "openai" ||
    endpoint.providerType === "openai-compat" ||
    endpoint.providerType === "openrouter"
  );
}

function msToMinutes(raw: unknown, fallbackMinutes: number): number {
  const parsed = Number.parseFloat(String(raw ?? ""));
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMinutes;
  const mins = parsed / 60000;
  return Math.max(0.1, Math.round(mins * 10) / 10);
}

function minutesToMs(raw: string, fallbackMinutes: number): string {
  const parsed = Number.parseFloat((raw || "").trim());
  const mins = Number.isFinite(parsed) && parsed > 0 ? parsed : fallbackMinutes;
  return String(Math.max(6000, Math.round(mins * 60000)));
}

function parsePositiveMinutes(raw: string): number | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  const parsed = Number.parseFloat(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(0.1, Math.round(parsed * 10) / 10);
}

function readPrefString(key: string, fallback: string): string {
  const raw = getPref(key as any);
  if (raw === undefined || raw === null) return fallback;
  const str = String(raw).trim();
  return str === "" ? fallback : str;
}

function formatTestTime(date: Date): string {
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function buildAdvancedSummary(
  pendingPrefs?: Map<string, string | boolean | number>,
): string {
  const parts: string[] = [t("settings-services-v2-adv-global-scope")];
  const streamVal = pendingPrefs?.has("stream")
    ? pendingPrefs.get("stream")
    : getPref("stream");
  if (streamVal !== false) {
    parts.push(t("settings-services-v2-adv-stream"));
  }
  const cacheVal = pendingPrefs?.has("enablePromptCacheOptimization")
    ? pendingPrefs.get("enablePromptCacheOptimization")
    : getPref("enablePromptCacheOptimization");
  if (cacheVal === true) {
    parts.push(t("settings-services-v2-adv-cache"));
  }
  const timeoutRaw = pendingPrefs?.has("requestTimeout")
    ? pendingPrefs.get("requestTimeout")
    : getPref("requestTimeout");
  const timeoutMinutes = msToMinutes(timeoutRaw, 5);
  parts.push(
    t("settings-services-v2-adv-timeout-summary", { minutes: timeoutMinutes }),
  );
  return parts.join(" · ");
}

function buildEndpointAdvancedSummary(endpoint: LLMEndpoint): string {
  const parts: string[] = [];
  if (endpoint.customHeaders && endpoint.customHeaders.trim()) {
    parts.push(t("settings-services-v2-adv-ep-summary-headers"));
  }
  return parts.join(" · ");
}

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

export class EndpointSettingsPanel {
  private root: HTMLElement;
  private endpoints: LLMEndpoint[];
  private expandedEndpointIds = new Set<string>();
  private expandedAdvancedIds = new Set<string>();
  private globalAdvancedExpanded = false;
  private testResults = new Map<string, EndpointTestResult>();
  private headerRefs = new Map<string, EndpointHeaderRefs>();
  private endpointAdvancedBars = new Map<string, CollapsedAdvancedBarHandle>();
  private globalAdvancedBar: CollapsedAdvancedBarHandle | null = null;
  private options: EndpointPanelOptions;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private prefTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPrefs = new Map<string, string | boolean | number>();

  constructor(options: EndpointPanelOptions = {}) {
    this.options = options;
    const baseDoc =
      options.modalHost?.ownerDocument || Zotero.getMainWindow().document;
    this.root = createHtmlElement(baseDoc, "section", {
      id: "zotero-aiuto-endpoint-settings-panel",
      className: "ai-v2-endpoints-panel",
    });
    this.endpoints = LLMEndpointManager.getEndpoints();
    // 默认仅展开第 1 张端点卡片，保持首屏清爽
    if (this.endpoints.length > 0) {
      this.expandedEndpointIds.add(this.endpoints[0].id);
    }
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
    let changed = false;
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
      LLMEndpointManager.saveEndpoints(this.endpoints);
      changed = true;
    }
    if (this.prefTimer) {
      clearTimeout(this.prefTimer);
      this.prefTimer = null;
      if (this.pendingPrefs.size > 0) {
        for (const [k, v] of this.pendingPrefs.entries()) {
          setPref(k as any, v as any);
        }
        this.pendingPrefs.clear();
        changed = true;
      }
    }
    if (changed) {
      this.options.onChange?.();
    }
  }

  public cancelPendingPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = null;
    }
    if (this.prefTimer) {
      clearTimeout(this.prefTimer);
      this.prefTimer = null;
    }
    this.pendingPrefs.clear();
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

  private commitGlobalPref(
    key: string,
    value: string | boolean | number,
  ): void {
    this.pendingPrefs.delete(key);
    setPref(key as any, value as any);
    this.refreshAdvancedSummaries();
    this.options.onChange?.();
  }

  private scheduleGlobalPref(
    key: string,
    value: string | boolean | number,
    delayMs: number = 450,
  ): void {
    this.pendingPrefs.set(key, value);
    if (this.prefTimer) clearTimeout(this.prefTimer);
    this.prefTimer = setTimeout(() => {
      this.prefTimer = null;
      if (this.pendingPrefs.size === 0) return;
      for (const [k, v] of this.pendingPrefs.entries()) {
        setPref(k as any, v as any);
      }
      this.pendingPrefs.clear();
      this.refreshAdvancedSummaries();
      this.options.onChange?.();
    }, delayMs);
  }

  private refreshAdvancedSummaries(): void {
    this.globalAdvancedBar?.setSummary(buildAdvancedSummary(this.pendingPrefs));
  }

  private refreshEndpointAdvancedSummary(endpoint: LLMEndpoint): void {
    this.endpointAdvancedBars
      .get(endpoint.id)
      ?.setSummary(buildEndpointAdvancedSummary(endpoint));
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

  private applyStatusPill(
    endpoint: LLMEndpoint,
    statusPill: HTMLElement,
  ): void {
    statusPill.className = "ai-pill";
    const result = this.testResults.get(endpoint.id);
    if (!endpoint.enabled) {
      statusPill.textContent = t("settings-services-v2-status-disabled");
      return;
    }
    if (result) {
      if (result.ok) {
        statusPill.classList.add("ai-pill--success");
        statusPill.textContent = t("settings-services-v2-status-connected");
      } else {
        statusPill.classList.add("ai-pill--error");
        statusPill.textContent = t("settings-services-v2-status-failed");
      }
      return;
    }
    if (this.isEndpointReady(endpoint)) {
      statusPill.textContent = t("settings-services-v2-status-untested");
    } else {
      statusPill.classList.add("ai-pill--warn");
      statusPill.textContent = t("endpoint-status-incomplete");
    }
  }

  private updateHeaderStatus(endpoint: LLMEndpoint): void {
    const refs = this.headerRefs.get(endpoint.id);
    if (!refs) return;
    refs.card.classList.toggle("is-disabled", !endpoint.enabled);
    this.applyStatusPill(endpoint, refs.statusPill);
    const model = this.getEndpointModelSummary(endpoint);
    refs.modelSummary.textContent = model;
    refs.modelSummary.title = model;
  }

  private getEndpointModelSummary(endpoint: LLMEndpoint): string {
    const configuredModel = (endpoint.model || "").trim();
    if (configuredModel) return configuredModel;
    if (endpoint.providerType === "openai-compat") {
      return defaultCompatibleModel(endpoint.apiUrl);
    }
    return LLMEndpointManager.providerDefaults(endpoint.providerType).model;
  }

  private render(): void {
    this.flushPendingPersist();
    const doc = this.getDoc();
    this.root.textContent = "";
    this.headerRefs.clear();
    this.endpointAdvancedBars.clear();
    this.globalAdvancedBar = null;

    const routeSelect = createSelect(
      "llmRoutingStrategy",
      [
        {
          value: "priority",
          label: t("settings-services-v2-routing-priority"),
        },
        {
          value: "roundRobin",
          label: t("settings-services-v2-routing-round-robin"),
        },
      ],
      LLMEndpointManager.getRoutingStrategy(),
      (value) => {
        LLMEndpointManager.setRoutingStrategy(value as LLMRoutingStrategy);
        this.options.onChange?.();
      },
      doc,
    );
    routeSelect.classList.add("ai-v2-route-select");

    const sectionHeadLeft = createHtmlElement(doc, "div", {
      className: "ai-v2-section-head__left",
      children: [
        createHtmlElement(doc, "h3", {
          className: "ai-v2-card__title ai-v2-section-head__title",
          textContent: t("settings-services-v2-endpoints-title"),
        }),
        createHtmlElement(doc, "span", {
          className: "ai-pill ai-pill--info",
          textContent: t("settings-services-v2-endpoints-count", {
            count: this.endpoints.length,
          }),
        }),
      ],
    });

    const sectionHeadRight = createHtmlElement(doc, "div", {
      className: "ai-v2-card__head-right",
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-v2-card__head-label",
          textContent: t("settings-services-v2-routing-label"),
        }),
        routeSelect,
      ],
    });

    if (this.options.showAddButton) {
      sectionHeadRight.appendChild(
        createButton({
          id: "zotero-aiuto-add-endpoint-button",
          label: t("settings-services-v2-add-service"),
          icon: "plus",
          variant: "primary",
          size: "sm",
          doc,
          onClick: () => this.openAddEndpointDialog(),
        }),
      );
    }

    const sectionHead = createHtmlElement(doc, "div", {
      className: "ai-v2-section-head",
      children: [sectionHeadLeft, sectionHeadRight],
    });

    const list = createHtmlElement(doc, "div", {
      className: "ai-v2-ep-list",
    });
    this.endpoints.forEach((endpoint, index) => {
      list.appendChild(this.renderEndpointCard(endpoint, index));
    });

    const globalAdvBar = createCollapsedAdvancedBar({
      title: t("settings-services-v2-adv-global-title"),
      summary: buildAdvancedSummary(this.pendingPrefs),
      expanded: this.globalAdvancedExpanded,
      content: this.buildGlobalAdvancedContent(doc),
      doc,
      onToggle: (expanded) => {
        this.globalAdvancedExpanded = expanded;
      },
    });
    globalAdvBar.root.classList.add("ai-v2-global-defaults-card");
    this.globalAdvancedBar = globalAdvBar;
    this.root.append(sectionHead, list, globalAdvBar.root);
  }

  private renderEndpointCard(
    endpoint: LLMEndpoint,
    index: number,
  ): HTMLElement {
    const doc = this.getDoc();
    const isExpanded = this.expandedEndpointIds.has(endpoint.id);
    const hasFooter = this.testResults.has(endpoint.id);
    const card = createHtmlElement(doc, "article", {
      id: `endpoint-card-${endpoint.id}`,
      className: `ai-v2-ep${isExpanded ? " is-expanded" : ""}${
        endpoint.enabled ? "" : " is-disabled"
      }${hasFooter ? " has-footer" : ""}`,
      attributes: {
        "data-zotero-aiuto-endpoint-name": endpoint.name || "",
      },
    });

    const toggleExpand = () => {
      if (isExpanded) this.expandedEndpointIds.delete(endpoint.id);
      else this.expandedEndpointIds.add(endpoint.id);
      this.render();
    };

    const statusPill = createHtmlElement(doc, "span", {
      className: "ai-pill",
    });

    const modelSummary = createHtmlElement(doc, "span", {
      className: "ai-v2-ep__model",
      textContent: this.getEndpointModelSummary(endpoint),
      title: this.getEndpointModelSummary(endpoint),
    });

    const identity = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__identity",
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-v2-ep__chevron",
          children: [
            createIcon(isExpanded ? "chevron-down" : "chevron-right", {
              size: 13,
              doc,
            }),
          ],
        }),
        createHtmlElement(doc, "span", {
          className: "ai-v2-ep__name",
          textContent: endpoint.name || t("endpoint-unnamed-provider"),
          title: endpoint.name || t("endpoint-unnamed-provider"),
        }),
        createHtmlElement(doc, "span", {
          className: "ai-pill",
          textContent: shortProviderLabel(endpoint.providerType),
        }),
        modelSummary,
      ],
    });

    const toggle = createToggleSwitch({
      checked: endpoint.enabled,
      doc,
      onChange: (checked) => {
        endpoint.enabled = checked;
        this.persist();
        this.updateHeaderStatus(endpoint);
      },
    });
    toggle.input.setAttribute(
      "aria-label",
      `${endpoint.name || t("endpoint-unnamed-provider")} — ${
        endpoint.enabled ? t("endpoint-enabled") : t("endpoint-disabled")
      }`,
    );

    const testButton = createButton({
      id: `endpoint-test-button-${endpoint.id}`,
      label: t("settings-services-v2-test-btn"),
      variant: "secondary",
      size: "sm",
      className: "zotero-aiuto-endpoint-test-button",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.testEndpoint(endpoint, testButton);
      },
    });

    const moreButton = createButton({
      icon: "more-horizontal",
      iconOnly: true,
      variant: "subtle",
      size: "sm",
      label: t("settings-services-v2-more-menu"),
      doc,
      onClick: (event) => {
        event.stopPropagation();
        this.openEndpointMenu(endpoint, index, moreButton);
      },
    });
    moreButton.setAttribute("aria-haspopup", "menu");
    moreButton.setAttribute("aria-expanded", "false");

    const actions = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__actions",
      children: [statusPill, toggle, testButton, moreButton],
    });

    const header = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__head",
      children: [identity, actions],
    });
    header.addEventListener("click", (event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest?.("button, input, label, .ai-toggle")) return;
      toggleExpand();
    });

    card.appendChild(header);

    this.headerRefs.set(endpoint.id, {
      card,
      statusPill,
      modelSummary,
    });
    this.updateHeaderStatus(endpoint);

    if (isExpanded) {
      card.appendChild(this.renderEndpointBody(endpoint));
    }
    if (this.testResults.has(endpoint.id)) {
      card.appendChild(this.renderEndpointFooter(endpoint));
    }

    return card;
  }

  private openEndpointMenu(
    endpoint: LLMEndpoint,
    index: number,
    anchor: HTMLButtonElement,
  ): void {
    createPopoverMenu(
      anchor,
      [
        {
          label: t("settings-services-v2-menu-edit"),
          icon: "sliders",
          onClick: () => this.openEditEndpointDialog(endpoint),
        },
        {
          label: t("endpoint-move-up"),
          icon: "arrow-up",
          disabled: index === 0,
          onClick: () => {
            if (index <= 0) return;
            const [item] = this.endpoints.splice(index, 1);
            this.endpoints.splice(index - 1, 0, item);
            this.persist();
            this.rerender();
          },
        },
        {
          label: t("endpoint-move-down"),
          icon: "arrow-down",
          disabled: index === this.endpoints.length - 1,
          onClick: () => {
            if (index >= this.endpoints.length - 1) return;
            const [item] = this.endpoints.splice(index, 1);
            this.endpoints.splice(index + 1, 0, item);
            this.persist();
            this.rerender();
          },
        },
        {
          label: t("settings-services-v2-menu-duplicate"),
          icon: "copy",
          onClick: () => this.duplicateEndpoint(endpoint),
        },
        { separator: true },
        {
          label: t("endpoint-delete"),
          icon: "trash",
          danger: true,
          onClick: () => {
            void this.confirmDeleteEndpoint(endpoint);
          },
        },
      ],
      this.getDoc(),
    );
  }

  private duplicateEndpoint(source: LLMEndpoint): void {
    const copy = LLMEndpointManager.createEndpoint(source.providerType);
    const suffix = t("settings-services-v2-copy-suffix");
    let candidateName = `${source.name} (${suffix})`;
    let counter = 2;
    while (!this.isNameUnique(candidateName)) {
      candidateName = `${source.name} (${suffix} ${counter++})`;
    }
    copy.name = candidateName;
    copy.apiUrl = source.apiUrl;
    copy.apiKey = source.apiKey;
    copy.model = source.model;
    copy.customHeaders = source.customHeaders;
    copy.reasoningEffort = source.reasoningEffort;
    copy.enabled = source.enabled;
    this.endpoints.push(copy);
    this.expandedEndpointIds.add(copy.id);
    this.persist();
    this.rerender();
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
      this.expandedAdvancedIds.delete(endpoint.id);
      this.testResults.delete(endpoint.id);
    }
    this.persist();
    this.rerender();
  }

  private renderEndpointBody(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();

    // 1. 三列核心配置网格：API 地址 / 默认模型 / API 密钥
    const urlInput = createInput(
      `endpoint-${endpoint.id}-url`,
      "text",
      endpoint.apiUrl,
      LLMEndpointManager.providerDefaults(endpoint.providerType).apiUrl,
      doc,
    );
    urlInput.title = this.buildEndpointPreview(endpoint);
    urlInput.addEventListener("input", () => {
      endpoint.apiUrl = urlInput.value;
      urlInput.title = this.buildEndpointPreview(endpoint);
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    urlInput.addEventListener("blur", () => this.persist());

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
      urlInput.title = this.buildEndpointPreview(endpoint);
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    modelInput.addEventListener("blur", () => this.persist());

    if (endpoint.providerType === "openai-compat") {
      let previousDefault = defaultCompatibleModel(endpoint.apiUrl);
      urlInput.addEventListener("change", () => {
        const nextDefault = defaultCompatibleModel(urlInput.value);
        modelInput.placeholder = nextDefault;
        if (
          previousDefault !== nextDefault &&
          endpoint.model === previousDefault
        ) {
          endpoint.model = nextDefault;
          modelInput.value = nextDefault;
          this.updateHeaderStatus(endpoint);
          this.persist();
        }
        previousDefault = nextDefault;
      });
    }

    const allowsEmptyKey = LLMEndpointManager.providerAllowsEmptyApiKey(
      endpoint.providerType,
    );
    const keyInput = createInput(
      `endpoint-${endpoint.id}-key`,
      "password",
      endpoint.apiKey,
      allowsEmptyKey ? t("endpoint-optional") : "sk-••••••••",
      doc,
    );
    keyInput.addEventListener("input", () => {
      endpoint.apiKey = keyInput.value;
      this.updateHeaderStatus(endpoint);
      this.schedulePersist();
    });
    keyInput.addEventListener("blur", () => this.persist());

    const keyEyeBtn = createButton({
      icon: "eye",
      iconOnly: true,
      variant: "subtle",
      size: "sm",
      label: t("endpoint-toggle-key"),
      className: "ai-v2-input-eye-btn",
      doc,
      onClick: () => {
        const isHidden = keyInput.type === "password";
        keyInput.type = isHidden ? "text" : "password";
        keyEyeBtn.textContent = "";
        keyEyeBtn.appendChild(
          createIcon(isHidden ? "eye-off" : "eye", { size: 14, doc }),
        );
      },
    });

    const keyWrap = createHtmlElement(doc, "div", {
      className: "ai-v2-input-with-action",
      children: [keyInput, keyEyeBtn],
    });

    const browseBtn = createButton({
      label: t("settings-services-v2-browse-models"),
      variant: "subtle",
      size: "sm",
      className: "ai-v2-field__action",
      doc,
    });
    browseBtn.setAttribute("aria-expanded", "false");

    const makeCompactField = (
      label: string,
      control: HTMLElement,
      htmlFor?: string,
      action?: HTMLElement,
    ) =>
      createHtmlElement(doc, "div", {
        className: "ai-v2-field",
        children: [
          createHtmlElement(doc, "div", {
            className: "ai-v2-field__label-row",
            children: [
              createHtmlElement(doc, "label", {
                className: "ai-v2-field__label",
                textContent: label,
                ...(htmlFor ? { attributes: { for: htmlFor } } : {}),
              }),
              action || null,
            ],
          }),
          control,
        ],
      });

    const grid = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__grid",
      children: [
        makeCompactField(
          t("settings-services-v2-field-url"),
          urlInput,
          urlInput.id,
        ),
        makeCompactField(
          t("settings-services-v2-field-model"),
          modelInput,
          modelInput.id,
          browseBtn,
        ),
        makeCompactField(
          t("settings-services-v2-field-key"),
          keyWrap,
          keyInput.id,
        ),
      ],
    });

    // 2. 折叠式当前端点高级连接选项（仅含端点专属配置，无外围边框）
    const advContent = this.buildEndpointAdvancedContent(doc, endpoint);
    const advBar = createCollapsedAdvancedBar({
      title: t("settings-services-v2-adv-group-endpoint"),
      summary: buildEndpointAdvancedSummary(endpoint),
      expanded: this.expandedAdvancedIds.has(endpoint.id),
      content: advContent,
      doc,
      onToggle: (expanded) => {
        if (expanded) this.expandedAdvancedIds.add(endpoint.id);
        else this.expandedAdvancedIds.delete(endpoint.id);
      },
    });
    advBar.root.classList.add("ai-v2-endpoint-advanced");
    this.endpointAdvancedBars.set(endpoint.id, advBar);

    // 3. 按需展开的模型列表抽屉（紧跟默认模型网格下方）
    const modelDrawer = createHtmlElement(doc, "div", {
      className: "ai-endpoint-models",
    });
    browseBtn.addEventListener("click", () => {
      if (modelDrawer.classList.contains("is-open")) {
        modelDrawer.classList.remove("is-open");
        browseBtn.setAttribute("aria-expanded", "false");
        const span = browseBtn.querySelector("span") || browseBtn;
        span.textContent = t("settings-services-v2-browse-models");
        return;
      }
      void this.fetchModels(endpoint, modelDrawer, modelInput, browseBtn);
    });

    const fieldsWrap = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__fields",
      children: [grid, modelDrawer],
    });

    return createHtmlElement(doc, "div", {
      className: "ai-v2-ep__body",
      children: [fieldsWrap, advBar.root],
    });
  }

  private renderEndpointFooter(endpoint: LLMEndpoint): HTMLElement {
    const doc = this.getDoc();
    const testResult = this.testResults.get(endpoint.id);
    if (!testResult) {
      return createHtmlElement(doc, "div");
    }

    const footLeft = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__foot-left",
      children: [
        createHtmlElement(doc, "span", {
          className: `ai-v2-ep__foot-text ${testResult.ok ? "is-ok" : "is-error"}`,
          textContent: testResult.ok
            ? t("settings-services-v2-foot-ok", {
                time: testResult.timeText,
                ms: testResult.latencyMs,
              })
            : t("settings-services-v2-foot-fail", {
                time: testResult.timeText,
                ms: testResult.latencyMs,
              }),
          title: testResult.details,
        }),
      ],
    });

    if (testResult && !testResult.ok && testResult.details) {
      footLeft.appendChild(
        createButton({
          label: t("endpoint-copy-details"),
          variant: "subtle",
          size: "sm",
          doc,
          onClick: () => {
            void this.copyText(testResult.details);
          },
        }),
      );
    }

    const footer = createHtmlElement(doc, "div", {
      className: "ai-v2-ep__foot",
      children: [footLeft],
    });

    return footer;
  }

  private buildEndpointAdvancedContent(
    doc: Document,
    endpoint: LLMEndpoint,
  ): HTMLElement {
    const epGroup = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-group",
    });

    if (endpointSupportsReasoningEffort(endpoint)) {
      const defaults = LLMEndpointManager.providerDefaults(
        endpoint.providerType,
      );
      const reasoningSelect = createSelect(
        `endpoint-${endpoint.id}-reasoningEffort`,
        reasoningEffortOptions(),
        normalizeReasoningEffortSetting(
          endpoint.reasoningEffort,
          defaults.reasoningEffort || "default",
        ),
        (newValue) => {
          endpoint.reasoningEffort = normalizeReasoningEffortSetting(
            newValue,
            "default",
          );
          this.persist();
        },
        doc,
      );
      reasoningSelect.classList.add("ai-v2-control-w-md");
      epGroup.appendChild(
        createSettingRow({
          label: t("endpoint-reasoning-label"),
          control: reasoningSelect,
          doc,
        }),
      );
    }

    const headersTextarea = createTextarea(
      `endpoint-${endpoint.id}-customHeaders`,
      endpoint.customHeaders || "",
      2,
      t("endpoint-custom-headers-placeholder"),
      doc,
    );
    headersTextarea.spellcheck = false;
    const headersErr = createHtmlElement(doc, "div", {
      className: "ai-settings-error-text",
      attributes: { role: "status" },
    });
    const validateHeaders = () => {
      try {
        parseCustomRequestHeaders(headersTextarea.value);
        headersErr.textContent = "";
        headersTextarea.setAttribute("aria-invalid", "false");
      } catch (cause) {
        headersErr.textContent =
          cause instanceof Error ? cause.message : String(cause);
        headersTextarea.setAttribute("aria-invalid", "true");
      }
    };
    headersTextarea.addEventListener("input", () => {
      endpoint.customHeaders = headersTextarea.value;
      validateHeaders();
      this.refreshEndpointAdvancedSummary(endpoint);
      this.schedulePersist();
    });
    headersTextarea.addEventListener("blur", () => this.persist());
    validateHeaders();
    epGroup.appendChild(
      createSettingRow({
        label: t("endpoint-custom-headers-label"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-stack",
          children: [headersTextarea, headersErr],
        }),
        stacked: true,
        doc,
      }),
    );

    return epGroup;
  }

  private appendOutputLanguageRows(doc: Document, parent: HTMLElement): void {
    const currentValue = getOutputLanguage();
    const zhCN = "\u7b80\u4f53\u4e2d\u6587";
    const japanese = "\u65e5\u672c\u8a9e";
    const presets = ["", zhCN, "English", japanese];
    const customValue = "__custom__";
    const initialPreset = presets.includes(currentValue)
      ? currentValue
      : customValue;
    const customInput = createInput(
      "outputLanguage",
      "text",
      currentValue,
      t("settings-output-language-placeholder"),
      doc,
    );
    customInput.classList.add("ai-v2-control-w-180");
    const customRow = createSettingRow({
      label: t("settings-output-language-custom-label"),
      control: customInput,
      doc,
    });
    customRow.style.display = initialPreset === customValue ? "" : "none";
    const commit = (value: string) =>
      this.commitGlobalPref("outputLanguage", normalizeOutputLanguage(value));
    customInput.addEventListener("input", () =>
      this.scheduleGlobalPref(
        "outputLanguage",
        normalizeOutputLanguage(customInput.value),
        500,
      ),
    );
    customInput.addEventListener("change", () => commit(customInput.value));
    customInput.addEventListener("blur", () => commit(customInput.value));
    const select = createSelect(
      "outputLanguagePreset",
      [
        { value: "", label: t("settings-output-language-preset-follow") },
        {
          value: zhCN,
          label: t("settings-output-language-preset-zh-cn"),
        },
        { value: "English", label: t("settings-output-language-preset-en") },
        { value: japanese, label: t("settings-output-language-preset-ja") },
        {
          value: customValue,
          label: t("settings-output-language-preset-custom"),
        },
      ],
      initialPreset,
      (value) => {
        if (value === customValue) {
          customRow.style.display = "";
          customInput.focus();
          return;
        }
        customRow.style.display = "none";
        customInput.value = value;
        commit(value);
      },
      doc,
    );
    select.classList.add("ai-v2-control-w-180");
    parent.appendChild(
      createSettingRow({
        label: t("settings-general-v2-lang-label"),
        control: select,
        doc,
      }),
    );
    parent.appendChild(customRow);
  }

  private buildGlobalAdvancedContent(doc: Document): HTMLElement {
    const root = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-sections",
    });

    // 数字输入统一使用带单位的等宽外框，保证各行控件宽高与右缘对齐
    const wrapUnitField = (input: HTMLInputElement, unit?: string) => {
      input.classList.add("ai-v2-unit-input__field");
      return createHtmlElement(doc, "div", {
        className: "ai-v2-unit-input",
        children: [
          input,
          unit
            ? createHtmlElement(doc, "span", {
                className: "ai-v2-unit-input__suffix",
                textContent: unit,
              })
            : null,
        ],
      });
    };

    const makeUnitNumber = (
      id: string,
      value: string,
      unit: string,
      opts: { min: string; max?: string; step: string },
      onInput: (val: string) => void,
      onChange: (val: string, input: HTMLInputElement) => void,
      onBlur?: (val: string, input: HTMLInputElement) => void,
    ) => {
      const input = createInput(id, "number", value, value, doc);
      input.min = opts.min;
      if (opts.max) input.max = opts.max;
      input.step = opts.step;
      input.addEventListener("input", () => onInput(input.value));
      input.addEventListener("change", () => onChange(input.value, input));
      if (onBlur) {
        input.addEventListener("blur", () => onBlur(input.value, input));
      }
      return wrapUnitField(input, unit);
    };

    const languageGroup = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-group",
    });
    this.appendOutputLanguageRows(doc, languageGroup);
    const savedSystemPrompt = getPref("globalSystemPrompt");
    const systemPrompt = createTextarea(
      "globalSystemPrompt",
      typeof savedSystemPrompt === "string" && savedSystemPrompt.trim()
        ? savedSystemPrompt
        : DEFAULT_SYSTEM_ROLE_PROMPT,
      5,
      t("settings-global-system-prompt-placeholder"),
      doc,
    );
    systemPrompt.classList.add("ai-v2-prompt-textarea");
    const promptPrefValue = () =>
      systemPrompt.value.trim() === DEFAULT_SYSTEM_ROLE_PROMPT
        ? ""
        : systemPrompt.value;
    const commitSystemPrompt = () =>
      this.commitGlobalPref("globalSystemPrompt", promptPrefValue());
    const resetSystemPrompt = createButton({
      label: t("settings-global-system-prompt-reset"),
      variant: "subtle",
      size: "sm",
      className: "ai-v2-field__action",
      doc,
      onClick: () => {
        this.commitGlobalPref("globalSystemPrompt", "");
        systemPrompt.value = DEFAULT_SYSTEM_ROLE_PROMPT;
        syncResetState();
      },
    });
    const syncResetState = () => {
      const value = systemPrompt.value.trim();
      resetSystemPrompt.disabled =
        !value || value === DEFAULT_SYSTEM_ROLE_PROMPT;
    };
    syncResetState();
    systemPrompt.addEventListener("input", () => {
      this.scheduleGlobalPref("globalSystemPrompt", promptPrefValue());
      syncResetState();
    });
    systemPrompt.addEventListener("change", commitSystemPrompt);
    systemPrompt.addEventListener("blur", () => {
      commitSystemPrompt();
      if (!systemPrompt.value.trim()) {
        systemPrompt.value = DEFAULT_SYSTEM_ROLE_PROMPT;
      }
      syncResetState();
    });
    languageGroup.appendChild(
      createSettingRow({
        label: t("settings-global-system-prompt"),
        description: t("settings-global-system-prompt-desc"),
        action: resetSystemPrompt,
        stacked: true,
        doc,
        control: systemPrompt,
      }),
    );
    const maxTextFallback = String(getPref("maxTextChars") ?? 500000);
    const maxTextControl = makeUnitNumber(
      "maxTextChars",
      maxTextFallback,
      t("settings-max-text-chars-unit"),
      { min: "0", step: "1" },
      () => undefined,
      (val, input) => commitMaxText(val, input),
      (val, input) => commitMaxText(val, input),
    );
    const commitMaxText = (val: string, input: HTMLInputElement) => {
      const n = Number(val);
      if (val.trim() === "" || !Number.isFinite(n) || n < 0) {
        this.pendingPrefs.delete("maxTextChars");
        input.value = String(getPref("maxTextChars") ?? 500000);
        return;
      }
      const normalized = Math.floor(n);
      input.value = String(normalized);
      this.commitGlobalPref("maxTextChars", normalized);
    };
    languageGroup.appendChild(
      createSettingRow({
        label: t("settings-max-text-chars"),
        description: t("settings-max-text-chars-desc"),
        control: maxTextControl,
        doc,
      }),
    );
    root.appendChild(languageGroup);

    // --- 组 1：全局传输与容错（卡片底部唯一共享实例，无重复 DOM ID） ---
    const globalGroup = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-group",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-v2-adv-group__title",
          textContent: t("settings-services-v2-adv-group-global"),
        }),
      ],
    });

    globalGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-stream"),
        control: createToggleSwitch({
          id: "setting-stream",
          checked: getPref("stream") !== false,
          doc,
          onChange: (checked) => this.commitGlobalPref("stream", checked),
        }),
        doc,
      }),
    );

    globalGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-cache-label"),
        control: createToggleSwitch({
          id: "setting-enablePromptCacheOptimization",
          checked: getPref("enablePromptCacheOptimization") === true,
          doc,
          onChange: (checked) =>
            this.commitGlobalPref("enablePromptCacheOptimization", checked),
        }),
        doc,
      }),
    );

    const getCurrentValidMinutes = (
      prefKey: "requestTimeout",
      fallbackMinutes: number,
    ): number => {
      const raw = this.pendingPrefs.has(prefKey)
        ? this.pendingPrefs.get(prefKey)
        : getPref(prefKey);
      return msToMinutes(raw, fallbackMinutes);
    };

    const makeMinutePrefControl = (
      id: string,
      prefKey: "requestTimeout",
      fallbackMinutes: number,
    ) => {
      const restoreCurrent = (input: HTMLInputElement) => {
        input.value = String(getCurrentValidMinutes(prefKey, fallbackMinutes));
      };
      return makeUnitNumber(
        id,
        String(msToMinutes(getPref(prefKey), fallbackMinutes)),
        t("settings-services-v2-adv-unit-min"),
        { min: "0.1", step: "0.1" },
        (val) => {
          const parsed = parsePositiveMinutes(val);
          if (parsed === null) return;
          this.scheduleGlobalPref(
            prefKey,
            minutesToMs(String(parsed), fallbackMinutes),
          );
          this.refreshAdvancedSummaries();
        },
        (val, input) => {
          const parsed = parsePositiveMinutes(val);
          if (parsed === null) {
            restoreCurrent(input);
            return;
          }
          const ms = minutesToMs(String(parsed), fallbackMinutes);
          input.value = String(msToMinutes(ms, fallbackMinutes));
          this.commitGlobalPref(prefKey, ms);
        },
        (val, input) => {
          if (parsePositiveMinutes(val) === null) {
            restoreCurrent(input);
          }
        },
      );
    };

    globalGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-timeout-label"),
        control: makeMinutePrefControl(
          "requestTimeoutMinutes",
          "requestTimeout",
          5,
        ),
        doc,
      }),
    );

    globalGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-continuation-label"),
        control: makeUnitNumber(
          "autoContinuationRounds",
          String(getPref("autoContinuationRounds") ?? "2"),
          t("settings-services-v2-adv-unit-rounds"),
          { min: "0", max: "10", step: "1" },
          (val) =>
            this.scheduleGlobalPref(
              "autoContinuationRounds",
              normalizeInteger(val, 2, 0, 10),
            ),
          (val, input) => {
            const normalized = normalizeInteger(val, 2, 0, 10);
            input.value = normalized;
            this.commitGlobalPref("autoContinuationRounds", normalized);
          },
        ),
        doc,
      }),
    );

    globalGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-max-switch-label"),
        control: makeUnitNumber(
          "maxApiSwitchCount",
          readPrefString("maxApiSwitchCount", "3"),
          t("settings-services-v2-adv-unit-times"),
          { min: "1", step: "1" },
          (val) =>
            this.scheduleGlobalPref(
              "maxApiSwitchCount",
              normalizeInteger(val, 3, 1),
            ),
          (val, input) => {
            const normalized = normalizeInteger(val, 3, 1);
            input.value = normalized;
            this.commitGlobalPref("maxApiSwitchCount", normalized);
          },
        ),
        doc,
      }),
    );

    root.appendChild(globalGroup);

    // --- 组 2：全局采样默认值（唯一共享实例，无重复 DOM ID） ---
    const samplingGroup = createHtmlElement(doc, "div", {
      className: "ai-v2-adv-group",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-v2-adv-group__title",
          textContent: t("settings-services-v2-adv-group-sampling"),
        }),
      ],
    });

    const enableTemp = Boolean(getPref("enableTemperature") ?? false);
    const tempRaw = readPrefString("temperature", "0.7");
    const tempParsed = Number.parseFloat(tempRaw);
    const tempSliderWrap = createSlider(
      "global-temp",
      0,
      2,
      0.1,
      Number.isFinite(tempParsed) ? tempParsed : 0.7,
      doc,
    );
    const tempSlider = tempSliderWrap.querySelector(
      "input",
    ) as HTMLInputElement | null;
    if (tempSlider) {
      tempSlider.disabled = !enableTemp;
      tempSlider.addEventListener("input", () =>
        this.scheduleGlobalPref("temperature", tempSlider.value),
      );
      tempSlider.addEventListener("change", () =>
        this.commitGlobalPref("temperature", tempSlider.value),
      );
    }
    samplingGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-temp-label"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [
            createToggleSwitch({
              id: "setting-enableTemperature",
              checked: enableTemp,
              doc,
              onChange: (checked) => {
                if (tempSlider) tempSlider.disabled = !checked;
                this.commitGlobalPref("enableTemperature", checked);
              },
            }),
            tempSliderWrap,
          ],
        }),
        doc,
      }),
    );

    const enableMax = Boolean(getPref("enableMaxTokens") ?? false);
    const maxInput = createInput(
      "global-maxTokens",
      "number",
      readPrefString("maxTokens", "81920"),
      "81920",
      doc,
    );
    maxInput.min = "1";
    maxInput.disabled = !enableMax;
    maxInput.addEventListener("input", () =>
      this.scheduleGlobalPref(
        "maxTokens",
        normalizeInteger(maxInput.value, 81920, 1),
      ),
    );
    maxInput.addEventListener("change", () => {
      const normalized = normalizeInteger(maxInput.value, 81920, 1);
      maxInput.value = normalized;
      this.commitGlobalPref("maxTokens", normalized);
    });
    samplingGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-max-tokens-label"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [
            createToggleSwitch({
              id: "setting-enableMaxTokens",
              checked: enableMax,
              doc,
              onChange: (checked) => {
                maxInput.disabled = !checked;
                this.commitGlobalPref("enableMaxTokens", checked);
              },
            }),
            wrapUnitField(maxInput),
          ],
        }),
        doc,
      }),
    );

    const enableTopP = Boolean(getPref("enableTopP") ?? false);
    const topPRaw = readPrefString("topP", "1.0");
    const topPParsed = Number.parseFloat(topPRaw);
    const topPSliderWrap = createSlider(
      "global-topP",
      0,
      1,
      0.05,
      Number.isFinite(topPParsed) ? topPParsed : 1.0,
      doc,
    );
    const topPSlider = topPSliderWrap.querySelector(
      "input",
    ) as HTMLInputElement | null;
    if (topPSlider) {
      topPSlider.disabled = !enableTopP;
      topPSlider.addEventListener("input", () =>
        this.scheduleGlobalPref("topP", topPSlider.value),
      );
      topPSlider.addEventListener("change", () =>
        this.commitGlobalPref("topP", topPSlider.value),
      );
    }
    samplingGroup.appendChild(
      createSettingRow({
        label: t("settings-services-v2-adv-top-p-label"),
        control: createHtmlElement(doc, "div", {
          className: "ai-settings-inline",
          children: [
            createToggleSwitch({
              id: "setting-enableTopP",
              checked: enableTopP,
              doc,
              onChange: (checked) => {
                if (topPSlider) topPSlider.disabled = !checked;
                this.commitGlobalPref("enableTopP", checked);
              },
            }),
            topPSliderWrap,
          ],
        }),
        doc,
      }),
    );

    root.appendChild(samplingGroup);
    return root;
  }

  private async fetchModels(
    endpoint: LLMEndpoint,
    drawer: HTMLElement,
    modelInput: HTMLInputElement,
    browseBtn: HTMLButtonElement,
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

    const btnLabel = browseBtn.querySelector("span") || browseBtn;
    btnLabel.textContent = t("settings-services-v2-hide-models");
    browseBtn.setAttribute("aria-expanded", "true");
    browseBtn.disabled = true;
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
      this.renderModelList(models, drawer, endpoint, modelInput, browseBtn);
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
      if (drawer.isConnected && browseBtn.isConnected) {
        browseBtn.disabled = false;
      }
    }
  }

  private renderModelList(
    models: LLMModelInfo[],
    drawer: HTMLElement,
    endpoint: LLMEndpoint,
    modelInput: HTMLInputElement,
    browseBtn: HTMLButtonElement,
  ): void {
    const doc = this.getDoc();
    drawer.textContent = "";

    const resetBrowseLabel = () => {
      const span = browseBtn.querySelector("span") || browseBtn;
      span.textContent = t("settings-services-v2-browse-models");
      browseBtn.setAttribute("aria-expanded", "false");
    };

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
        resetBrowseLabel();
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
          this.updateHeaderStatus(endpoint);
          this.persist();
          drawer.classList.remove("is-open");
          resetBrowseLabel();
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
    this.openEndpointModal();
  }

  private openEditEndpointDialog(endpoint: LLMEndpoint): void {
    this.openEndpointModal(endpoint);
  }

  private openEndpointModal(existing?: LLMEndpoint): void {
    const doc = this.getDoc();
    const draft: DraftEndpoint = {
      name: existing?.name || "",
      providerType: existing?.providerType || "openai-compat",
    };

    const body = createHtmlElement(doc, "div", {
      className: "ai-settings-stack",
    });

    const nameInput = createInput(
      existing ? "edit-endpoint-name" : "new-endpoint-name",
      "text",
      draft.name,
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
      existing ? "edit-endpoint-provider" : "new-endpoint-provider",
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
      label: existing ? t("settings-services-v2-save") : t("endpoint-ok"),
      variant: "primary",
      disabled: !existing,
      doc,
    });

    const validate = () => {
      draft.name = nameInput.value.trim();
      let message = "";
      if (!draft.name) {
        message = t("endpoint-name-required");
      } else if (!this.isNameUnique(draft.name, existing?.id)) {
        message = t("endpoint-name-unique");
      }
      errorEl.textContent = message;
      confirmButton.disabled = Boolean(message);
    };

    const handle = openModalSheet({
      title: existing
        ? t("settings-services-v2-edit-title")
        : t("endpoint-add-provider-title"),
      body,
      footer: [cancelButton, confirmButton],
      width: "440px",
      doc,
    });

    const submit = () => {
      validate();
      if (confirmButton.disabled) return;
      if (existing) {
        existing.name = draft.name;
        if (existing.providerType !== draft.providerType) {
          existing.providerType = draft.providerType;
        }
        existing.updatedAt = new Date().toISOString();
      } else {
        const endpoint = LLMEndpointManager.createEndpoint(draft.providerType);
        endpoint.name = draft.name;
        this.endpoints.push(endpoint);
        this.expandedEndpointIds.clear();
        this.expandedEndpointIds.add(endpoint.id);
      }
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

  private async testEndpoint(
    endpoint: LLMEndpoint,
    testButton: HTMLButtonElement,
  ): Promise<void> {
    const labelEl = testButton.querySelector("span") || testButton;
    labelEl.textContent = t("settings-services-v2-testing");
    testButton.disabled = true;
    const startedAt = Date.now();

    try {
      this.persist();
      const result = await LLMService.testEndpointConnection(endpoint);
      const latencyMs = Math.max(1, Date.now() - startedAt);
      if (this.endpoints.some((item) => item.id === endpoint.id)) {
        this.testResults.set(endpoint.id, {
          ok: true,
          latencyMs,
          timeText: formatTestTime(new Date()),
          details: result || t("endpoint-connection-success"),
        });
      }
    } catch (error: any) {
      const latencyMs = Math.max(1, Date.now() - startedAt);
      if (this.endpoints.some((item) => item.id === endpoint.id)) {
        this.testResults.set(endpoint.id, {
          ok: false,
          latencyMs,
          timeText: formatTestTime(new Date()),
          details: error?.message || String(error),
        });
      }
    } finally {
      if (testButton.isConnected) {
        testButton.disabled = false;
        labelEl.textContent = t("settings-services-v2-test-btn");
      }
      const card = this.headerRefs.get(endpoint.id)?.card;
      if (card?.isConnected) {
        this.updateHeaderStatus(endpoint);
        card.classList.add("has-footer");
        const previous = card.querySelector(".ai-v2-ep__foot");
        const footer = this.renderEndpointFooter(endpoint);
        if (previous) previous.replaceWith(footer);
        else card.appendChild(footer);
      }
    }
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

  private async copyText(text: string): Promise<void> {
    const doc = this.getDoc();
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
      const win = doc.defaultView as (Window & typeof globalThis) | null;
      try {
        if (win?.navigator?.clipboard?.writeText) {
          await win.navigator.clipboard.writeText(text);
          copied = true;
        }
      } catch {
        copied = false;
      }
    }
    new ztoolkit.ProgressWindow(t("endpoint-connection-test"), {
      closeTime: 1600,
    })
      .createLine({
        text: copied ? t("endpoint-copy-success") : t("endpoint-copy-failed"),
        type: copied ? "success" : "fail",
      })
      .show();
  }
}

export default EndpointSettingsPanel;
