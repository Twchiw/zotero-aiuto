/**
 * 模板编辑页（v2 单页流水线与实时自动保存版）
 *
 * - 移除顶部模板下拉切换器、3-Tab 拆分与底部黄色保存条；模板切换由左侧侧边栏承担。
 * - 单页垂直流：1. 读什么 → 2. 怎么分析 → 3. 写到哪。
 * - 全实时静默自动保存：开关/下拉/胶囊/结构增删立即落盘，文本/提示词 450ms 防抖自动保存。
 * - 校验失败（如非法正则或空提示词）时在字段下方显示内联错误提示，不阻断编辑且不写入损坏数据。
 * - 每次持久化后在 document 上派发 zotero-aiuto:templates-changed 事件通知侧边栏刷新，
 *   并同步文献列表状态列与右键菜单。
 */

import { getString } from "../../../utils/locale";
import { getPref } from "../../../utils/prefs";
import { LLMEndpointManager, type LLMEndpoint } from "../../llmEndpointManager";
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import {
  cloneProcessingTemplate,
  DEFAULT_DEEP_READ_CHAPTER_PROMPT,
  getBuiltinProcessingTemplateById,
} from "../../templates/builtinTemplates";
import {
  exportTemplateJson,
  TemplateStore,
  validateProcessingTemplate,
} from "../../templates/templateStore";
import {
  clearLibraryExtraKeysCache,
  listLibraryExtraKeys,
  listStandardFieldOptions,
  STANDARD_FIELD_SHORT_VARIABLE_MAP,
  type ExtraKeyOption,
  type StandardFieldOption,
} from "../../templates/itemFieldService";
import {
  getTemplateNoteTag,
  type ProcessingTemplate,
  type SkipCondition,
  type TemplateAction,
  type TemplateChapterConfig,
  type TemplateStep,
  type WriteFieldAction,
  type WriteFieldActionMode,
  type WriteFieldMapping,
} from "../../templates/types";
import {
  listLibraryCollections,
  type CollectionNode,
} from "../../zoteroItemTaxonomy";
import {
  createButton,
  createCollapsedAdvancedBar,
  createDisclosure,
  createFormGroup,
  createInput,
  createPopoverMenu,
  createSaveIndicator,
  createSearchInput,
  createSegmentedControl,
  createSelect,
  createTextarea,
  createToggleChip,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type CollapsedAdvancedBarHandle,
  type PopoverMenuItem,
  type SaveIndicatorHandle,
  type ToggleChipElement,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import {
  applyThemeToElement,
  createHtmlElement,
  THEME_DARK_CLASS,
  THEME_ROOT_CLASS,
} from "../ui/theme";

const METADATA_DEPENDENT_FIELDS = new Set([
  "abstractNote",
  "publicationTitle",
  "DOI",
]);

const TEMPLATES_CHANGED_EVENT = "zotero-aiuto:templates-changed";
const AUTOSAVE_DEBOUNCE_MS = 450;

const OUTPUT_LANGUAGE_ZH_CN = "\u7b80\u4f53\u4e2d\u6587";
const OUTPUT_LANGUAGE_JA = "\u65e5\u672c\u8a9e";

const PRIMARY_VARIABLE_CHIPS: string[] = [
  "{{title}}",
  "{{authors}}",
  "{{abstract}}",
];

const CHAPTER_PRIMARY_CHIPS: string[] = [
  "{{chapter_index}}",
  "{{chapter_title_zh}}",
  "{{chapter_title_en}}",
];

const CHAPTER_TITLE_TEMPLATE_CHIPS: string[] = [
  "{{chapter_index}}",
  "{{chapter_title_zh}}",
  "{{chapter_title_en}}",
  "{{stepName}}",
];

const STEP_TITLE_TEMPLATE_CHIPS: string[] = [
  "{{stepName}}",
  "{{title}}",
  "{{date}}",
];

const NOTE_TITLE_TEMPLATE_CHIPS: string[] = [
  "{{title}}",
  "{{shortTitle}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{date}}",
  "{{templateName}}",
];

const BLANK_TEMPLATE_DEFAULT_PROMPT = "{{title}}\n\n{{abstract}}";

const EXTRA_VARIABLE_CHIPS: string[] = [
  "{{shortTitle}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{publicationTitle}}",
  "{{doi}}",
  "{{itemType}}",
  "{{templateName}}",
  "{{date}}",
  "{{existingNotes}}",
  "{{itemTags}}",
  "{{allTags}}",
  "{{allCollections}}",
  "{{previousOutput}}",
  "{{mergedOutput}}",
];

/** 与 templateRenderer.ts 保持一致的支持 Unicode/中文的变量匹配正则 */
const TEMPLATE_VARIABLE_RE =
  /\{\{\s*([\p{L}\p{N}_.-]+(?:[ \t]+[\p{L}\p{N}_.-]+)*)\s*\}\}/gu;

const FLOAT_PORTAL_ID = "zotero-aiuto-select-portal";

function getShortVariableForField(fieldName: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(
    STANDARD_FIELD_SHORT_VARIABLE_MAP,
    fieldName,
  )
    ? STANDARD_FIELD_SHORT_VARIABLE_MAP[fieldName]
    : undefined;
}

function formatStandardFieldLabel(option: StandardFieldOption): string {
  const label = (option.label || "").trim();
  const name = option.name.trim();
  if (!label || label === name) return name;
  return `${label} (${name})`;
}

function matchesSearchQuery(
  query: string,
  ...values: Array<string | undefined>
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return values.some((v) =>
    String(v || "")
      .toLowerCase()
      .includes(q),
  );
}

const METADATA_REQUIRED_VARIABLES = new Set([
  "authors",
  "firstAuthor",
  "publicationTitle",
  "abstract",
  "doi",
  "itemType",
]);

interface UnreadTemplateVariables {
  missingTokens: string[];
  needsMetadataAndAbstract: boolean;
  needsItemTags: boolean;
  needsExistingNotes: boolean;
  needsLibraryAllTags: boolean;
  needsLibraryAllCollections: boolean;
  missingItemFields: string[];
  missingExtraKeys: string[];
}

function buildStandardFieldLabelMap(
  options: StandardFieldOption[] = listStandardFieldOptions(),
): Map<string, string> {
  const map = new Map<string, string>();
  for (const opt of options) {
    const name = opt.name.trim();
    const label = (opt.label || "").trim();
    if (name && label) {
      map.set(name, label);
    }
  }
  return map;
}

function getLocalizedStandardFieldLabel(
  fieldName: string,
  fieldLabelMap?: Map<string, string>,
): string {
  const fromMap = fieldLabelMap?.get(fieldName)?.trim();
  if (fromMap) return fromMap;
  try {
    const zoteroRef = (
      globalThis as {
        Zotero?: {
          ItemFields?: { getLocalizedString?: (name: string) => string };
        };
      }
    ).Zotero;
    const localized = zoteroRef?.ItemFields?.getLocalizedString?.(fieldName);
    if (typeof localized === "string" && localized.trim()) {
      return localized.trim();
    }
  } catch {
    // Ignore localization lookup failures
  }
  return "";
}

function resolveVariableTooltip(
  token: string,
  context: {
    steps?: TemplateStep[];
    fieldLabelMap?: Map<string, string>;
  } = {},
): string {
  const inner = token
    .trim()
    .replace(/^\{\{\s*/, "")
    .replace(/\s*\}\}$/, "")
    .trim();

  switch (inner) {
    case "title":
      return getString("settings-templates-v2-var-tip-title");
    case "shortTitle":
      return getString("settings-templates-v2-var-tip-short-title");
    case "authors":
      return getString("settings-templates-v2-var-tip-authors");
    case "firstAuthor":
      return getString("settings-templates-v2-var-tip-first-author");
    case "year":
      return getString("settings-templates-v2-var-tip-year");
    case "publicationTitle":
      return getString("settings-templates-v2-var-tip-publication-title");
    case "abstract":
      return getString("settings-templates-v2-var-tip-abstract");
    case "doi":
      return getString("settings-templates-v2-var-tip-doi");
    case "itemType":
      return getString("settings-templates-v2-var-tip-item-type");
    case "templateName":
      return getString("settings-templates-v2-var-tip-template-name");
    case "date":
      return getString("settings-templates-v2-var-tip-date");
    case "existingNotes":
      return getString("settings-templates-v2-var-tip-existing-notes");
    case "itemTags":
      return getString("settings-templates-v2-var-tip-item-tags");
    case "allTags":
      return getString("settings-templates-v2-var-tip-all-tags");
    case "allCollections":
      return getString("settings-templates-v2-var-tip-all-collections");
    case "previousOutput":
      return getString("settings-templates-v2-var-tip-previous-output");
    case "mergedOutput":
      return getString("settings-templates-v2-var-tip-merged-output");
    case "stepName":
      return getString("settings-templates-v2-var-tip-step-name");
    case "chapter_index":
      return getString("settings-templates-v2-var-tip-chapter-index");
    case "chapter_title_zh":
      return getString("settings-templates-v2-var-tip-chapter-title-zh");
    case "chapter_title_en":
      return getString("settings-templates-v2-var-tip-chapter-title-en");
    default:
      break;
  }

  if (inner.startsWith("field.")) {
    const fieldName = inner.slice("field.".length).trim();
    if (fieldName) {
      const label = getLocalizedStandardFieldLabel(
        fieldName,
        context.fieldLabelMap,
      );
      if (label && label !== fieldName) {
        return getString("settings-templates-v2-var-tip-field-localized", {
          args: { label, field: fieldName },
        });
      }
      return getString("settings-templates-v2-var-tip-field", {
        args: { field: fieldName },
      });
    }
  }

  if (inner.startsWith("extra.")) {
    const key = inner.slice("extra.".length).trim();
    if (key) {
      return getString("settings-templates-v2-var-tip-extra", {
        args: { key },
      });
    }
  }

  if (inner.startsWith("steps.") && inner.endsWith(".output")) {
    const stepId = inner
      .slice("steps.".length, inner.length - ".output".length)
      .trim();
    if (stepId) {
      const step = context.steps?.find((s) => s.id.trim() === stepId);
      const stepName = step?.name?.trim() || "";
      if (stepName) {
        return getString("settings-templates-v2-var-tip-step-output-named", {
          args: { name: stepName, id: stepId },
        });
      }
      return getString("settings-templates-v2-var-tip-step-output", {
        args: { id: stepId },
      });
    }
  }

  return token;
}

function findUnreadTemplateVariables(
  promptTemplate: string,
  inputs: ProcessingTemplate["inputs"],
): UnreadTemplateVariables {
  const source = String(promptTemplate || "");
  const result: UnreadTemplateVariables = {
    missingTokens: [],
    needsMetadataAndAbstract: false,
    needsItemTags: false,
    needsExistingNotes: false,
    needsLibraryAllTags: false,
    needsLibraryAllCollections: false,
    missingItemFields: [],
    missingExtraKeys: [],
  };
  if (!source) return result;

  const selectedFields = new Set(
    (inputs.itemFields || []).map((s) => s.trim()).filter(Boolean),
  );
  const selectedExtraLower = new Set(
    (inputs.extraKeys || []).map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const seenTokens = new Set<string>();
  const missingFieldsSeen = new Set<string>();
  const missingExtraSeen = new Set<string>();

  const pushToken = (displayToken: string) => {
    if (!seenTokens.has(displayToken)) {
      seenTokens.add(displayToken);
      result.missingTokens.push(displayToken);
    }
  };

  TEMPLATE_VARIABLE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TEMPLATE_VARIABLE_RE.exec(source)) !== null) {
    const token = match[1].trim();
    if (!token) continue;
    if (METADATA_REQUIRED_VARIABLES.has(token)) {
      if (!inputs.metadataAndAbstract) {
        result.needsMetadataAndAbstract = true;
        pushToken(`{{${token}}}`);
      }
    } else if (token === "itemTags") {
      if (!inputs.itemTags) {
        result.needsItemTags = true;
        pushToken("{{itemTags}}");
      }
    } else if (token === "existingNotes") {
      if (!inputs.existingNotes?.enabled) {
        result.needsExistingNotes = true;
        pushToken("{{existingNotes}}");
      }
    } else if (token === "allTags") {
      if (!inputs.libraryAllTags) {
        result.needsLibraryAllTags = true;
        pushToken("{{allTags}}");
      }
    } else if (token === "allCollections") {
      if (!inputs.libraryAllCollections) {
        result.needsLibraryAllCollections = true;
        pushToken("{{allCollections}}");
      }
    } else if (token.startsWith("field.")) {
      const name = token.slice("field.".length).trim();
      if (name && !selectedFields.has(name) && !missingFieldsSeen.has(name)) {
        missingFieldsSeen.add(name);
        result.missingItemFields.push(name);
        pushToken(`{{field.${name}}}`);
      }
    } else if (token.startsWith("extra.")) {
      const key = token.slice("extra.".length).trim();
      const lower = key.toLowerCase();
      if (
        key &&
        !selectedExtraLower.has(lower) &&
        !missingExtraSeen.has(lower)
      ) {
        missingExtraSeen.add(lower);
        result.missingExtraKeys.push(key);
        pushToken(`{{extra.${key}}}`);
      }
    }
  }

  return result;
}

function mergeExtraKeyCandidates(
  scanned: ExtraKeyOption[],
  configuredKeys: string[],
  pinnedKeys: string[] = [],
): { pinned: ExtraKeyOption[]; others: ExtraKeyOption[] } {
  const countMap = new Map<string, number>();
  for (const entry of scanned) {
    const lower = entry.key.toLowerCase();
    if (!countMap.has(lower)) {
      countMap.set(lower, entry.count);
    }
  }

  const seenLower = new Set<string>();
  const pinned: ExtraKeyOption[] = [];
  for (const rawKey of pinnedKeys) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || seenLower.has(lower)) continue;
    seenLower.add(lower);
    pinned.push({ key, count: countMap.get(lower) ?? 0 });
  }

  const others: ExtraKeyOption[] = [];
  for (const entry of scanned) {
    const lower = entry.key.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    others.push(entry);
  }
  for (const rawKey of configuredKeys) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || seenLower.has(lower)) continue;
    seenLower.add(lower);
    others.push({ key, count: countMap.get(lower) ?? 0 });
  }

  return { pinned, others };
}

const CHAPTER_EXTRA_CHIPS: string[] = ["{{stepName}}"];

function createDefaultChapterConfig(): TemplateChapterConfig {
  return {
    planningPreference: "",
    chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
    maxChapters: 12,
    contextPolicy: "full_history",
    concurrency: 1,
    confirmChaptersBeforeRun: false,
  };
}

function applyChapterLoopDefaults(step: TemplateStep): void {
  if (!step.chapterConfig) {
    step.chapterConfig = createDefaultChapterConfig();
  }
  const trimmed = step.promptTemplate.trim();
  if (!trimmed || trimmed === BLANK_TEMPLATE_DEFAULT_PROMPT) {
    step.promptTemplate = DEFAULT_DEEP_READ_CHAPTER_PROMPT;
  }
}

type GenerationOverrideKey = "temperature" | "maxOutputTokens" | "topP";

function parseCommaList(raw: string): string[] {
  return String(raw || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function readNumericPrefString(
  key: "temperature" | "maxTokens" | "topP",
  fallback: string,
): string {
  const raw = getPref(key);
  if (raw === undefined || raw === null) return fallback;
  const str = String(raw).trim();
  return str === "" ? fallback : str;
}

function validateGenerationOverride(
  key: GenerationOverrideKey,
  value: number,
): string | null {
  if (key === "temperature") {
    return Number.isFinite(value) && value >= 0 && value <= 2
      ? null
      : getString("settings-templates-v2-error-temperature");
  }
  if (key === "maxOutputTokens") {
    return Number.isInteger(value) && value >= 1
      ? null
      : getString("settings-templates-v2-error-max-tokens");
  }
  return Number.isFinite(value) && value > 0 && value <= 1
    ? null
    : getString("settings-templates-v2-error-top-p");
}

function getAllLibraryCollections(): CollectionNode[] {
  try {
    const libraryID = Zotero.Libraries.userLibraryID;
    return listLibraryCollections(libraryID);
  } catch {
    return [];
  }
}

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 60) || "template";
}

function checkRegexError(pattern: string): string | null {
  const trimmed = pattern.trim();
  if (!trimmed) return null;
  try {
    new RegExp(trimmed, "i");
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function insertTextAtCursor(
  control: HTMLTextAreaElement | HTMLInputElement,
  snippet: string,
  onAfterInsert: (nextValue: string) => void,
): void {
  const prevScrollTop = control.scrollTop;
  const start =
    typeof control.selectionStart === "number"
      ? control.selectionStart
      : control.value.length;
  const end =
    typeof control.selectionEnd === "number"
      ? control.selectionEnd
      : control.value.length;
  const before = control.value.slice(0, start);
  const after = control.value.slice(end);
  control.value = `${before}${snippet}${after}`;
  const nextCursor = start + snippet.length;
  try {
    control.focus();
    control.setSelectionRange(nextCursor, nextCursor);
  } catch {
    // Ignore selection errors in headless/unfocused environments
  }
  control.scrollTop = prevScrollTop;
  onAfterInsert(control.value);
}

async function notifyTemplateMenusChanged(): Promise<void> {
  try {
    const { refreshTemplateContextMenus } = await import("../../../hooks");
    refreshTemplateContextMenus();
  } catch (error) {
    ztoolkit.log("[TemplatesSettingsPage] 刷新右键菜单失败:", error);
  }
}

function getLanguageDisplayLabel(lang: string): string {
  const trimmed = lang.trim();
  if (!trimmed) return getString("settings-templates-v2-inherit-unset");
  if (trimmed === OUTPUT_LANGUAGE_ZH_CN) {
    return getString("settings-output-language-preset-zh-cn");
  }
  if (trimmed === "English") {
    return getString("settings-output-language-preset-en");
  }
  if (trimmed === OUTPUT_LANGUAGE_JA) {
    return getString("settings-output-language-preset-ja");
  }
  return trimmed;
}

function getPrimaryEndpoint(endpoints: LLMEndpoint[]): LLMEndpoint | null {
  return endpoints.find((ep) => ep.enabled) || endpoints[0] || null;
}

export class TemplatesSettingsPage {
  private container: HTMLElement;
  private readonly doc: Document;
  private selectedTemplateId: string | null = null;
  private draft: ProcessingTemplate | null = null;
  private lastSavedName = "";
  private collectionNodes: CollectionNode[] = [];

  // UI-only transient disclosure states
  private skipEditorExpanded = false;
  private advancedExpanded = false;
  private customFieldsExpanded = false;
  private extraKeyMultiPanelExpanded = false;
  private expandedVarsStepIds = new Set<string>();
  private expandedStepMoreIds = new Set<string>();
  private expandedPlanPrefStepIds = new Set<string>();
  private touchedPlanPrefStepIds = new Set<string>();
  private expandedActionMoreKeys = new Set<string>();

  // Lazy-loaded library Extra keys cache (never scanned on initial render)
  private extraKeyOptionsCache: ExtraKeyOption[] | null = null;
  private extraKeyLoading = false;
  private extraKeyLoadError = false;
  private extraKeyLoadPromise: Promise<ExtraKeyOption[]> | null = null;
  private extraKeyLoadRequestId = 0;
  private extraKeyListeners = new Set<() => void>();
  private activeFloatingClose: (() => void) | null = null;

  // Live DOM handles for targeted in-place updates (preserve focus during typing)
  private saveIndicator: SaveIndicatorHandle | null = null;
  private stepsBadgeEl: HTMLElement | null = null;
  private nameErrorEl: HTMLElement | null = null;
  private existingNotesErrorEl: HTMLElement | null = null;
  private skipErrorEls = new Map<number, HTMLElement>();
  private promptErrorEls = new Map<string, HTMLElement>();
  private generationErrorEls = new Map<GenerationOverrideKey, HTMLElement>();
  private advancedBarHandle: CollapsedAdvancedBarHandle | null = null;
  private skipSummaryBtnEl: HTMLButtonElement | null = null;
  private metadataChipEl: ToggleChipElement | null = null;
  private itemTagsChipEl: ToggleChipElement | null = null;
  private existingNotesChipEl: ToggleChipElement | null = null;
  private existingNotesRowEl: HTMLElement | null = null;
  private taxonomyChipEl: ToggleChipElement | null = null;
  private taxonomySubRowEl: HTMLElement | null = null;
  private libraryAllTagsCbEl: HTMLInputElement | null = null;
  private libraryAllCollectionsCbEl: HTMLInputElement | null = null;
  private customFieldsChipEl: ToggleChipElement | null = null;
  private customFieldsSubRowEl: HTMLElement | null = null;
  private refreshCustomFieldsContent: (() => void) | null = null;
  private stepVarsRefreshers = new Map<
    string,
    {
      refreshChips: () => void;
      refreshChipsAndWarning: () => void;
      refreshWarning: () => void;
    }
  >();
  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPersist = false;
  private hasValidationError = false;

  constructor(container: HTMLElement) {
    this.container = container;
    this.doc = container.ownerDocument || Zotero.getMainWindow().document;
  }

  public selectTemplate(templateId: string): void {
    const trimmed = templateId.trim();
    if (!trimmed || trimmed === this.selectedTemplateId) return;
    this.flushPendingSave();
    const next = TemplateStore.getTemplate(trimmed);
    this.loadTemplateState(next);
    this.resetTransientUiState();
    this.render();
  }

  public flushPendingSave(): void {
    this.closeActiveFloatingPanel();
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (this.pendingPersist) {
      this.persistDraft();
    }
  }

  public isDirty(): boolean {
    return this.hasValidationError;
  }

  public async canLeave(): Promise<boolean> {
    this.closeActiveFloatingPanel();
    this.flushPendingSave();
    if (!this.hasValidationError) return true;
    const confirmed = await openConfirmSheet({
      title: getString("settings-templates-v2-error-leave-title"),
      message: getString("settings-templates-v2-error-leave-message"),
      confirmLabel: getString("settings-templates-v2-error-leave-confirm"),
      danger: true,
      doc: this.doc,
    });
    if (!confirmed) return false;
    this.hasValidationError = false;
    if (this.selectedTemplateId) {
      const persisted = TemplateStore.getTemplate(this.selectedTemplateId);
      this.loadTemplateState(persisted);
    }
    return true;
  }

  private resetTransientUiState(): void {
    this.closeActiveFloatingPanel();
    this.skipEditorExpanded = false;
    this.advancedExpanded = false;
    this.customFieldsExpanded = false;
    this.extraKeyMultiPanelExpanded = false;
    this.expandedVarsStepIds.clear();
    this.expandedStepMoreIds.clear();
    this.expandedPlanPrefStepIds.clear();
    this.touchedPlanPrefStepIds.clear();
    this.expandedActionMoreKeys.clear();
  }

  private loadTemplateState(template: ProcessingTemplate | null): void {
    this.draft = template ? cloneProcessingTemplate(template) : null;
    this.selectedTemplateId = template ? template.id : null;
    this.lastSavedName = template?.name || "";
    this.pendingPersist = false;
    this.hasValidationError = false;
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
  }

  private clearLiveRefs(): void {
    this.closeActiveFloatingPanel();
    this.extraKeyListeners.clear();
    this.saveIndicator = null;
    this.stepsBadgeEl = null;
    this.nameErrorEl = null;
    this.existingNotesErrorEl = null;
    this.skipErrorEls.clear();
    this.promptErrorEls.clear();
    this.generationErrorEls.clear();
    this.advancedBarHandle = null;
    this.skipSummaryBtnEl = null;
    this.metadataChipEl = null;
    this.itemTagsChipEl = null;
    this.existingNotesChipEl = null;
    this.existingNotesRowEl = null;
    this.taxonomyChipEl = null;
    this.taxonomySubRowEl = null;
    this.libraryAllTagsCbEl = null;
    this.libraryAllCollectionsCbEl = null;
    this.customFieldsChipEl = null;
    this.customFieldsSubRowEl = null;
    this.refreshCustomFieldsContent = null;
    this.stepVarsRefreshers.clear();
  }

  private dispatchTemplatesChanged(activeTemplateId?: string): void {
    try {
      const view = this.doc.defaultView as (Window & typeof globalThis) | null;
      const EventCtor = view?.CustomEvent || CustomEvent;
      if (typeof EventCtor !== "function") return;
      const event = new EventCtor(TEMPLATES_CHANGED_EVENT, {
        bubbles: true,
        detail: { activeTemplateId },
      });
      this.doc.dispatchEvent?.(event);
    } catch {
      // Ignore dispatch failures in restricted environments
    }
  }

  private showToast(
    text: string,
    type: "success" | "error" | "info" | "warning" = "success",
  ): void {
    new ztoolkit.ProgressWindow(getString("settings-templates-title"), {
      closeOnClick: true,
      closeTime: 2400,
    })
      .createLine({ text, type })
      .show();
  }

  private setInlineError(
    el: HTMLElement | null | undefined,
    message: string | null,
  ): void {
    if (!el) return;
    if (message) {
      el.textContent = message;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  }

  private validateAndDisplayErrors(draft: ProcessingTemplate): boolean {
    let valid = true;

    if (!draft.name.trim()) {
      this.setInlineError(
        this.nameErrorEl,
        getString("settings-templates-v2-error-empty-name"),
      );
      valid = false;
    } else {
      this.setInlineError(this.nameErrorEl, null);
    }

    const existing = draft.inputs.existingNotes;
    if (existing?.enabled && existing.matchMode === "regex") {
      const regexErr = checkRegexError(existing.titlePattern || "");
      this.setInlineError(
        this.existingNotesErrorEl,
        regexErr
          ? getString("settings-templates-v2-error-invalid-regex", {
              args: { message: regexErr },
            })
          : null,
      );
      if (regexErr) valid = false;
    } else {
      this.setInlineError(this.existingNotesErrorEl, null);
    }

    draft.skipRules.conditions.forEach((cond, idx) => {
      const errEl = this.skipErrorEls.get(idx);
      if (cond.type === "noteTitleMatch" && cond.matchMode === "regex") {
        const regexErr = checkRegexError(cond.pattern || "");
        this.setInlineError(
          errEl,
          regexErr
            ? getString("settings-templates-v2-error-invalid-regex", {
                args: { message: regexErr },
              })
            : null,
        );
        if (regexErr) valid = false;
      } else {
        this.setInlineError(errEl, null);
      }
    });

    for (const step of draft.steps) {
      const promptErrEl = this.promptErrorEls.get(step.id);
      if (!step.promptTemplate.trim()) {
        this.setInlineError(
          promptErrEl,
          getString("settings-templates-v2-error-empty-prompt"),
        );
        valid = false;
      } else {
        this.setInlineError(promptErrEl, null);
      }
    }

    if (draft.generationOverrides) {
      for (const key of [
        "temperature",
        "maxOutputTokens",
        "topP",
      ] as GenerationOverrideKey[]) {
        const val = draft.generationOverrides[key];
        const errEl = this.generationErrorEls.get(key);
        if (val !== undefined) {
          const msg = validateGenerationOverride(key, val);
          this.setInlineError(errEl, msg);
          if (msg) valid = false;
        } else {
          this.setInlineError(errEl, null);
        }
      }
    } else {
      for (const errEl of this.generationErrorEls.values()) {
        this.setInlineError(errEl, null);
      }
    }

    if (valid) {
      const errors = validateProcessingTemplate(draft);
      if (errors.length > 0) {
        valid = false;
      }
    }

    this.hasValidationError = !valid;
    return valid;
  }

  private persistDraft(): boolean {
    if (!this.draft) return false;
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }

    const isValid = this.validateAndDisplayErrors(this.draft);
    if (!isValid) {
      this.pendingPersist = false;
      this.hasValidationError = true;
      this.saveIndicator?.setState(
        "unsaved",
        getString("settings-templates-v2-validation-pending"),
      );
      return false;
    }

    try {
      const saved = TemplateStore.saveTemplate(this.draft);
      this.lastSavedName = saved.name;
      this.draft.builtin = saved.builtin;
      this.pendingPersist = false;
      this.hasValidationError = false;
      try {
        syncTemplateStatusColumns();
      } catch {
        // Ignore in headless environments
      }
      void notifyTemplateMenusChanged();
      this.dispatchTemplatesChanged(saved.id);
      this.saveIndicator?.showSaved();
      return true;
    } catch (error: unknown) {
      this.pendingPersist = false;
      this.hasValidationError = true;
      const message = error instanceof Error ? error.message : String(error);
      this.saveIndicator?.setState(
        "unsaved",
        getString("settings-templates-v2-save-error", { args: { message } }),
      );
      return false;
    }
  }

  private saveImmediately(): void {
    this.updateDynamicSummaries();
    this.persistDraft();
  }

  private scheduleDebouncedSave(): void {
    if (!this.draft) return;
    this.updateDynamicSummaries();
    this.pendingPersist = true;
    this.saveIndicator?.setState("saving");
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
    }
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      this.persistDraft();
    }, AUTOSAVE_DEBOUNCE_MS);
  }

  private updateDynamicSummaries(): void {
    if (!this.draft) return;
    if (this.advancedBarHandle) {
      this.advancedBarHandle.setSummary(this.buildAdvancedSummary(this.draft));
    }
    if (this.skipSummaryBtnEl) {
      this.skipSummaryBtnEl.textContent = this.formatSkipSummaryText(
        this.draft,
      );
      this.skipSummaryBtnEl.classList.toggle(
        "is-muted",
        this.draft.skipRules.conditions.length === 0,
      );
    }
  }

  private buildAdvancedSummary(draft: ProcessingTemplate): string {
    const overrides = draft.generationOverrides;
    const hasCustomSampling = Boolean(
      overrides &&
      (overrides.temperature !== undefined ||
        overrides.topP !== undefined ||
        overrides.maxOutputTokens !== undefined),
    );
    const sampling = getString(
      hasCustomSampling
        ? "settings-templates-v2-adv-sampling-custom"
        : "settings-templates-v2-adv-sampling-auto",
    );
    const column = getString(
      draft.registerStatusColumn
        ? "settings-templates-v2-adv-col-on"
        : "settings-templates-v2-adv-col-off",
    );
    return getString("settings-templates-v2-adv-summary", {
      args: { sampling, column },
    });
  }

  private formatSkipSummaryText(draft: ProcessingTemplate): string {
    const conditions = draft.skipRules.conditions;
    if (conditions.length === 0) {
      return getString("settings-templates-v2-skip-none");
    }
    if (conditions.length === 1) {
      const cond = conditions[0];
      if (cond.type === "noteTitleMatch") {
        return getString(
          cond.matchMode === "regex"
            ? "settings-templates-v2-skip-summary-note-regex"
            : "settings-templates-v2-skip-summary-note-template",
          { args: { pattern: cond.pattern || "" } },
        );
      }
      if (cond.type === "fieldNotEmpty") {
        const field =
          cond.targetType === "extraKey"
            ? `Extra: ${cond.fieldName || "..."}`
            : cond.fieldName || "...";
        return getString("settings-templates-v2-skip-summary-field", {
          args: { field },
        });
      }
      if (cond.type === "hasNonEmptyTags") {
        return getString("settings-templates-v2-skip-summary-tags");
      }
      return getString("settings-templates-v2-skip-summary-collections");
    }
    const logic = getString(
      draft.skipRules.logic === "AND"
        ? "settings-templates-v2-skip-logic-and-short"
        : "settings-templates-v2-skip-logic-or-short",
    );
    return getString("settings-templates-v2-skip-summary-multi", {
      args: { count: conditions.length, logic },
    });
  }

  private createPill(
    text: string,
    tone: "default" | "info" | "indigo" | "success" = "default",
    extraClass?: string,
  ): HTMLElement {
    const classes = ["ai-pill"];
    if (tone !== "default") {
      classes.push(`ai-pill--${tone}`);
    }
    if (extraClass) {
      classes.push(extraClass);
    }
    return createHtmlElement(this.doc, "span", {
      className: classes.join(" "),
      textContent: text,
    });
  }

  public render(): void {
    this.container.innerHTML = "";
    this.clearLiveRefs();
    this.collectionNodes = getAllLibraryCollections();

    const templates = TemplateStore.listTemplates();
    if (!this.selectedTemplateId && templates.length > 0) {
      this.loadTemplateState(templates[0]);
    } else if (this.selectedTemplateId) {
      const found = templates.find((t) => t.id === this.selectedTemplateId);
      if (found) {
        if (!this.draft || this.draft.id !== this.selectedTemplateId) {
          this.loadTemplateState(found);
        }
      } else if (templates.length > 0) {
        this.loadTemplateState(templates[0]);
      } else {
        this.loadTemplateState(null);
      }
    }

    const page = createHtmlElement(this.doc, "div", {
      className: "ai-page ai-settings-page ai-tpl-v2-page",
    });

    const draft = this.draft;
    if (!draft) {
      page.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-empty-state",
          textContent: getString("settings-templates-switcher-empty"),
        }),
      );
      this.container.appendChild(page);
      return;
    }

    page.appendChild(this.renderHeader(draft));
    page.appendChild(this.renderInputCard(draft));
    page.appendChild(this.renderAnalyzeCard(draft));
    page.appendChild(this.renderOutputCard(draft));

    this.container.appendChild(page);
    this.validateAndDisplayErrors(draft);
  }

  /* =====================================================================
   * Header: Title + Builtin/Steps pills | SaveIndicator + Toggle + More
   * ===================================================================== */

  private renderHeader(draft: ProcessingTemplate): HTMLElement {
    const header = createHtmlElement(this.doc, "header", {
      className: "ai-tpl-v2-header",
    });

    const titleInput = createHtmlElement(this.doc, "input", {
      id: "setting-tpl-name",
      className: "ai-tpl-v2-title-input",
      attributes: {
        type: "text",
        placeholder: getString("settings-templates-name-placeholder"),
        "aria-label": getString("settings-templates-name-label"),
      },
    });
    titleInput.value = draft.name;
    titleInput.addEventListener("input", () => {
      draft.name = titleInput.value;
      this.scheduleDebouncedSave();
    });
    titleInput.addEventListener("blur", () => {
      if (!draft.name.trim()) {
        const fallback =
          this.lastSavedName.trim() ||
          getString("settings-templates-default-new-name");
        draft.name = fallback;
        titleInput.value = fallback;
        this.setInlineError(this.nameErrorEl, null);
      }
      this.flushPendingSave();
    });

    const left = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-header__left",
      children: [titleInput],
    });

    if (draft.builtin) {
      left.appendChild(
        this.createPill(getString("settings-templates-badge-builtin"), "info"),
      );
    }

    if (draft.steps.length > 1) {
      this.stepsBadgeEl = this.createPill(
        getString("settings-templates-v2-steps-badge", {
          args: { count: draft.steps.length },
        }),
        "indigo",
      );
      left.appendChild(this.stepsBadgeEl);
    }

    this.saveIndicator = createSaveIndicator(this.doc);

    const enabledToggle = createToggleSwitch({
      id: "setting-tpl-enabled",
      checked: draft.enabled,
      doc: this.doc,
      onChange: (checked) => {
        draft.enabled = checked;
        this.saveImmediately();
      },
    });

    const enableWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-enable-wrap",
      children: [
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-v2-enable-label",
          textContent: getString("settings-templates-v2-enable"),
        }),
        enabledToggle,
      ],
    });

    const moreBtn = createButton({
      icon: "more-horizontal",
      iconOnly: true,
      label: getString("settings-templates-v2-more"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => this.openMoreMenu(moreBtn, draft),
    });

    const right = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-header__right",
      children: [this.saveIndicator.element, enableWrap, moreBtn],
    });

    const topRow = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-header__top",
      children: [left, right],
    });

    this.nameErrorEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    this.nameErrorEl.hidden = true;

    const descInput = createHtmlElement(this.doc, "input", {
      id: "setting-tpl-desc",
      className: "ai-tpl-v2-desc-input",
      attributes: {
        type: "text",
        placeholder: getString("settings-templates-v2-desc-placeholder"),
        "aria-label": getString("settings-templates-desc-label"),
      },
    });
    descInput.value = draft.description || "";
    descInput.addEventListener("input", () => {
      draft.description = descInput.value;
      this.scheduleDebouncedSave();
    });

    header.append(topRow, this.nameErrorEl, descInput);
    return header;
  }

  private openMoreMenu(
    anchor: HTMLButtonElement,
    draft: ProcessingTemplate,
  ): void {
    const items: PopoverMenuItem[] = [
      {
        label: getString("settings-templates-duplicate"),
        icon: "copy",
        onClick: () => this.handleDuplicate(),
      },
      {
        label: getString("settings-templates-export-single"),
        icon: "download",
        onClick: () => this.handleExportSingle(draft),
      },
      { separator: true },
    ];

    if (draft.builtin) {
      items.push({
        label: getString("settings-templates-reset-builtin"),
        icon: "rotate-ccw",
        onClick: () => void this.handleResetBuiltin(),
      });
    }
    {
      items.push({
        label: getString("settings-templates-delete"),
        icon: "trash",
        danger: true,
        onClick: () => void this.handleDelete(),
      });
    }

    createPopoverMenu(anchor, items, this.doc);
  }

  private handleDuplicate(): void {
    if (!this.draft) return;
    this.flushPendingSave();
    const oldId = this.draft.id;
    const oldNoteTag = getTemplateNoteTag(oldId);
    const id = `tpl-${Date.now().toString(36)}`;
    const newNoteTag = getTemplateNoteTag(id);
    const copy = cloneProcessingTemplate(this.draft);
    copy.id = id;
    copy.name = `${copy.name} ${getString("settings-templates-copy-suffix")}`;
    delete copy.builtin;

    const rewriteNoteTags = (actions?: TemplateAction[]) => {
      if (!actions) return;
      for (const action of actions) {
        if (action.type === "writeNote" && Array.isArray(action.noteTags)) {
          action.noteTags = action.noteTags.map((tag) =>
            tag === oldNoteTag ? newNoteTag : tag,
          );
        }
      }
    };
    rewriteNoteTags(copy.finalActions);
    for (const step of copy.steps) {
      rewriteNoteTags(step.actions);
    }

    try {
      const saved = TemplateStore.saveTemplate(copy);
      this.loadTemplateState(saved);
      this.resetTransientUiState();
      try {
        syncTemplateStatusColumns();
      } catch {
        // Ignore in headless environments
      }
      void notifyTemplateMenusChanged();
      this.dispatchTemplatesChanged(saved.id);
      this.showToast(
        getString("settings-templates-duplicate-success"),
        "success",
      );
      this.render();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      this.showToast(
        getString("settings-templates-save-failed", { args: { message } }),
        "error",
      );
    }
  }

  private handleExportSingle(draft: ProcessingTemplate): void {
    this.flushPendingSave();
    let json = TemplateStore.exportTemplate(draft.id);
    if (!json) {
      try {
        json = exportTemplateJson(draft);
      } catch {
        json = JSON.stringify(draft, null, 2);
      }
    }
    const slug = sanitizeFilenameSegment(draft.name || draft.id);
    this.openJsonModal(
      getString("settings-templates-export-single-title", {
        args: { name: draft.name },
      }),
      json,
      `zotero-aiuto-template-${slug}.json`,
    );
  }

  private async handleDelete(): Promise<void> {
    if (!this.draft) return;
    const ok = await openConfirmSheet({
      title: getString("settings-templates-delete-title"),
      message: getString("settings-templates-delete-confirm", {
        args: { name: this.draft.name },
      }),
      confirmLabel: getString("settings-templates-delete"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
    if (!ok) return;

    TemplateStore.deleteTemplate(this.draft.id);
    try {
      syncTemplateStatusColumns();
    } catch {
      // Ignore in headless environments
    }
    void notifyTemplateMenusChanged();
    const remaining = TemplateStore.listTemplates();
    const next = remaining[0] || null;
    this.loadTemplateState(next);
    this.resetTransientUiState();
    this.dispatchTemplatesChanged(next?.id);
    this.showToast(getString("settings-templates-delete-success"), "success");
    this.render();
  }

  private async handleResetBuiltin(): Promise<void> {
    if (!this.draft?.builtin) return;
    if (!getBuiltinProcessingTemplateById(this.draft.id)) return;
    const ok = await openConfirmSheet({
      title: getString("settings-templates-reset-builtin-title"),
      message: getString("settings-templates-reset-builtin-confirm", {
        args: { name: this.draft.name },
      }),
      confirmLabel: getString("settings-templates-reset-builtin"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
    if (!ok) return;

    const restored = TemplateStore.resetBuiltinTemplate(this.draft.id);
    this.loadTemplateState(restored);
    this.resetTransientUiState();
    try {
      syncTemplateStatusColumns();
    } catch {
      // Ignore in headless environments
    }
    void notifyTemplateMenusChanged();
    this.dispatchTemplatesChanged(restored.id);
    this.showToast(
      getString("settings-templates-reset-builtin-success"),
      "success",
    );
    this.render();
  }

  /* =====================================================================
   * Card 1 · 1 读什么
   * ===================================================================== */

  private renderInputCard(draft: ProcessingTemplate): HTMLElement {
    const card = createHtmlElement(this.doc, "section", {
      className: "ai-tpl-v2-card",
    });

    const head = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__head",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-card__head-left",
          children: [
            this.createPill("1", "info", "ai-tpl-v2-card__num"),
            createHtmlElement(this.doc, "h3", {
              className: "ai-tpl-v2-card__title",
              textContent: getString("settings-templates-v2-step1-title"),
            }),
          ],
        }),
      ],
    });

    const ensureExistingNotes = () => {
      if (!draft.inputs.existingNotes) {
        draft.inputs.existingNotes = {
          enabled: false,
          titlePattern: "",
          matchMode: "template",
          maxChars: 12000,
        };
      }
      return draft.inputs.existingNotes;
    };

    const existingNotesRow = this.renderExistingNotesRow(draft);
    this.existingNotesRowEl = existingNotesRow;
    const hasCustomFields =
      draft.inputs.itemFields.length > 0 || draft.inputs.extraKeys.length > 0;
    const customFieldsSubRow = this.renderCustomFieldsSubRow(draft);
    customFieldsSubRow.hidden = !(hasCustomFields || this.customFieldsExpanded);

    const taxonomyChip = createToggleChip({
      label: getString("settings-templates-v2-chip-library-taxonomy"),
      checked: Boolean(
        draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections,
      ),
      doc: this.doc,
      onChange: (checked) => {
        draft.inputs.libraryAllTags = checked;
        draft.inputs.libraryAllCollections = checked;
        taxonomySubRow.hidden = !checked;
        if (this.libraryAllTagsCbEl) {
          this.libraryAllTagsCbEl.checked = checked;
        }
        if (this.libraryAllCollectionsCbEl) {
          this.libraryAllCollectionsCbEl.checked = checked;
        }
        this.refreshAllStepWarnings();
        this.saveImmediately();
      },
    });
    this.taxonomyChipEl = taxonomyChip;
    const taxonomySubRow = this.renderTaxonomySubRow(draft, () => {
      taxonomyChip.setChecked(
        Boolean(
          draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections,
        ),
        false,
      );
    });
    this.taxonomySubRowEl = taxonomySubRow;

    const customFieldsChip = createToggleChip({
      label: getString("settings-templates-v2-chip-custom-fields"),
      checked: hasCustomFields || this.customFieldsExpanded,
      doc: this.doc,
      onChange: (checked) => {
        this.customFieldsExpanded = checked;
        customFieldsSubRow.hidden = !checked;
      },
    });
    this.customFieldsChipEl = customFieldsChip;
    this.customFieldsSubRowEl = customFieldsSubRow;

    const imagesRow = createHtmlElement(this.doc, "div", {
      children: [
        createToggleSwitch({
          id: "setting-tpl-send-mineru-images",
          label: getString("settings-template-send-mineru-images"),
          checked: draft.sendMineruImages !== false,
          doc: this.doc,
          onChange: (checked) => {
            draft.sendMineruImages = checked;
            this.saveImmediately();
          },
        }),
      ],
    });
    imagesRow.hidden = (draft.pdfModeOverride || "mineru") !== "mineru";
    const pdfSelect = createSelect(
      "tpl-pdf-mode",
      [
        { value: "mineru", label: "MinerU" },
        { value: "base64", label: getString("endpoint-pdf-base64") },
        { value: "text", label: getString("endpoint-pdf-text") },
      ],
      draft.pdfModeOverride || "mineru",
      (val) => {
        if (val === "base64" || val === "text" || val === "mineru") {
          draft.pdfModeOverride = val;
          imagesRow.hidden = val !== "mineru";
          this.saveImmediately();
        }
      },
      this.doc,
    );
    const pdfRow = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow",
      children: [
        createHtmlElement(this.doc, "label", {
          textContent: getString("settings-templates-v2-adv-pdf-label"),
        }),
        pdfSelect,
        createHtmlElement(this.doc, "p", {
          textContent: getString("settings-templates-attachment-help"),
        }),
      ],
    });
    pdfRow.appendChild(imagesRow);
    pdfRow.hidden = !draft.inputs.attachmentFulltext;

    const metadataChip = createToggleChip({
      label: getString("settings-templates-input-metadata"),
      checked: draft.inputs.metadataAndAbstract,
      doc: this.doc,
      onChange: (checked) => {
        draft.inputs.metadataAndAbstract = checked;
        this.refreshAllStepWarnings();
        this.saveImmediately();
      },
    });
    this.metadataChipEl = metadataChip;

    const itemTagsChip = createToggleChip({
      label: getString("settings-templates-v2-chip-item-tags"),
      checked: draft.inputs.itemTags,
      doc: this.doc,
      onChange: (checked) => {
        draft.inputs.itemTags = checked;
        this.refreshAllStepWarnings();
        this.saveImmediately();
      },
    });
    this.itemTagsChipEl = itemTagsChip;

    const existingNotesChip = createToggleChip({
      label: getString("settings-templates-v2-chip-existing-notes"),
      checked: Boolean(draft.inputs.existingNotes?.enabled),
      doc: this.doc,
      onChange: (checked) => {
        ensureExistingNotes().enabled = checked;
        existingNotesRow.hidden = !checked;
        this.refreshAllStepWarnings();
        this.saveImmediately();
      },
    });
    this.existingNotesChipEl = existingNotesChip;

    const chipRow = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-chip-row",
      children: [
        metadataChip,
        createToggleChip({
          label: getString("settings-templates-v2-chip-pdf"),
          checked: draft.inputs.attachmentFulltext,
          doc: this.doc,
          onChange: (checked) => {
            draft.inputs.attachmentFulltext = checked;
            pdfRow.hidden = !checked;
            this.saveImmediately();
          },
        }),
        itemTagsChip,
        existingNotesChip,
        taxonomyChip,
        customFieldsChip,
      ],
    });

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__body",
      children: [head, chipRow],
    });

    card.appendChild(body);
    card.appendChild(pdfRow);
    card.appendChild(taxonomySubRow);
    card.appendChild(customFieldsSubRow);

    card.appendChild(existingNotesRow);
    card.appendChild(this.renderSkipBar(draft));

    return card;
  }

  private renderTaxonomySubRow(
    draft: ProcessingTemplate,
    onSyncParentChip?: () => void,
  ): HTMLElement {
    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow",
    });
    row.hidden = !(
      draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections
    );

    const tagsCb = createHtmlElement(this.doc, "input", {
      id: "setting-tpl-input-all-tags",
      attributes: { type: "checkbox" },
    });
    this.libraryAllTagsCbEl = tagsCb;
    tagsCb.checked = draft.inputs.libraryAllTags;
    tagsCb.addEventListener("change", () => {
      draft.inputs.libraryAllTags = tagsCb.checked;
      onSyncParentChip?.();
      this.refreshAllStepWarnings();
      this.saveImmediately();
    });

    const colsCb = createHtmlElement(this.doc, "input", {
      id: "setting-tpl-input-all-collections",
      attributes: { type: "checkbox" },
    });
    this.libraryAllCollectionsCbEl = colsCb;
    colsCb.checked = draft.inputs.libraryAllCollections;
    colsCb.addEventListener("change", () => {
      draft.inputs.libraryAllCollections = colsCb.checked;
      onSyncParentChip?.();
      this.refreshAllStepWarnings();
      this.saveImmediately();
    });

    const line = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow__line",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-taxonomy-sub",
          children: [
            createHtmlElement(this.doc, "label", {
              className: "ai-tpl-v2-mini-check",
              children: [
                tagsCb,
                createHtmlElement(this.doc, "span", {
                  textContent: getString(
                    "settings-templates-v2-chip-library-tags",
                  ),
                }),
              ],
            }),
            createHtmlElement(this.doc, "label", {
              className: "ai-tpl-v2-mini-check",
              children: [
                colsCb,
                createHtmlElement(this.doc, "span", {
                  textContent: getString(
                    "settings-templates-v2-chip-library-collections",
                  ),
                }),
              ],
            }),
          ],
        }),
      ],
    });
    row.appendChild(line);
    return row;
  }

  private renderCustomFieldsSubRow(draft: ProcessingTemplate): HTMLElement {
    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow ai-tpl-v2-custom-fields-subrow",
    });

    const fieldsPicker = this.createStandardFieldMultiPicker(
      draft.inputs.itemFields,
      (nextFields) => {
        draft.inputs.itemFields = nextFields;
        this.customFieldsExpanded = true;
        this.customFieldsChipEl?.setChecked(true, false);
        this.refreshAllStepVarsRows();
        this.saveImmediately();
      },
    );

    const extraPicker = this.createExtraKeyMultiPicker(
      draft.inputs.extraKeys,
      (nextKeys) => {
        draft.inputs.extraKeys = nextKeys;
        this.customFieldsExpanded = true;
        this.customFieldsChipEl?.setChecked(true, false);
        this.refreshAllStepVarsRows();
        this.saveImmediately();
      },
    );

    this.refreshCustomFieldsContent = () => {
      fieldsPicker.sync(draft.inputs.itemFields);
      extraPicker.sync(draft.inputs.extraKeys);
    };

    row.appendChild(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-fields-inline",
        children: [
          createHtmlElement(this.doc, "div", {
            className:
              "ai-tpl-v2-fields-inline__item ai-tpl-v2-fields-inline__item--stacked",
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-v2-subrow__label",
                textContent: getString(
                  "settings-templates-v2-input-fields-short",
                ),
              }),
              fieldsPicker.element,
            ],
          }),
          createHtmlElement(this.doc, "div", {
            className:
              "ai-tpl-v2-fields-inline__item ai-tpl-v2-fields-inline__item--stacked",
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-v2-subrow__label",
                textContent: getString(
                  "settings-templates-v2-input-extra-short",
                ),
              }),
              extraPicker.element,
            ],
          }),
        ],
      }),
    );

    return row;
  }

  private renderExistingNotesRow(draft: ProcessingTemplate): HTMLElement {
    const existing = draft.inputs.existingNotes;
    const ensureExistingNotes = () => {
      if (!draft.inputs.existingNotes) {
        draft.inputs.existingNotes = {
          enabled: false,
          titlePattern: "",
          matchMode: "template",
          maxChars: 12000,
        };
      }
      return draft.inputs.existingNotes;
    };

    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow ai-tpl-v2-in-notes",
    });
    row.hidden = !existing?.enabled;

    const patternInput = createInput(
      "tpl-existing-note-pattern",
      "text",
      existing?.titlePattern || "",
      getString("settings-templates-input-existing-pattern-placeholder"),
      this.doc,
    );
    patternInput.classList.add("ai-tpl-v2-subrow__pattern");
    patternInput.addEventListener("input", () => {
      ensureExistingNotes().titlePattern = patternInput.value;
      this.scheduleDebouncedSave();
    });

    const modeSelect = createSelect(
      "tpl-existing-note-mode",
      [
        {
          value: "template",
          label: getString("settings-templates-v2-notes-match-contains"),
        },
        {
          value: "regex",
          label: getString("settings-templates-v2-notes-match-regex"),
        },
      ],
      existing?.matchMode === "regex" ? "regex" : "template",
      (val) => {
        ensureExistingNotes().matchMode =
          val === "regex" ? "regex" : "template";
        this.saveImmediately();
      },
      this.doc,
    );
    modeSelect.classList.add("ai-tpl-v2-subrow__select");

    const maxCharsInput = createInput(
      "tpl-existing-note-max-chars",
      "number",
      String(existing?.maxChars || 12000),
      "12000",
      this.doc,
    );
    maxCharsInput.classList.add("ai-tpl-v2-subrow__max-input");
    maxCharsInput.min = "100";
    maxCharsInput.addEventListener("input", () => {
      const n = parseInt(maxCharsInput.value, 10);
      ensureExistingNotes().maxChars =
        Number.isFinite(n) && n > 0 ? n : undefined;
      this.scheduleDebouncedSave();
    });

    const maxWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow__max-wrap",
      children: [
        createHtmlElement(this.doc, "span", {
          textContent: getString("settings-templates-v2-notes-max-prefix"),
        }),
        maxCharsInput,
        createHtmlElement(this.doc, "span", {
          textContent: getString("settings-templates-v2-notes-max-unit"),
        }),
      ],
    });

    const line = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-subrow__line",
      children: [
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-v2-subrow__label",
          textContent: getString("settings-templates-v2-notes-inject-label"),
        }),
        patternInput,
        modeSelect,
        maxWrap,
      ],
    });

    this.existingNotesErrorEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    this.existingNotesErrorEl.hidden = true;

    row.append(line, this.existingNotesErrorEl);
    return row;
  }

  private renderSkipBar(draft: ProcessingTemplate): HTMLElement {
    const bar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-skip-bar",
    });

    const editor = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-skip-editor",
    });
    editor.hidden =
      !this.skipEditorExpanded || draft.skipRules.conditions.length === 0;

    const refreshSkipEditor = () => {
      this.skipErrorEls.clear();
      editor.textContent = "";
      const conditions = draft.skipRules.conditions;
      if (conditions.length === 0 || !this.skipEditorExpanded) {
        editor.hidden = true;
        this.updateDynamicSummaries();
        return;
      }
      editor.hidden = false;

      if (conditions.length >= 2) {
        const logicRow = createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-skip-logic-row",
          children: [
            createHtmlElement(this.doc, "span", {
              textContent: getString("settings-templates-skip-logic-label"),
            }),
            createSelect(
              "tpl-skip-logic",
              [
                {
                  value: "OR",
                  label: getString("settings-templates-v2-skip-logic-or-short"),
                },
                {
                  value: "AND",
                  label: getString(
                    "settings-templates-v2-skip-logic-and-short",
                  ),
                },
              ],
              draft.skipRules.logic,
              (val) => {
                draft.skipRules.logic = val === "AND" ? "AND" : "OR";
                this.saveImmediately();
              },
              this.doc,
            ),
          ],
        });
        editor.appendChild(logicRow);
      }

      conditions.forEach((cond, idx) => {
        editor.appendChild(
          this.renderSkipConditionRow(draft, cond, idx, refreshSkipEditor),
        );
      });

      this.updateDynamicSummaries();
      this.validateAndDisplayErrors(draft);
    };

    const enabledCb = createHtmlElement(this.doc, "input", {
      id: "setting-tpl-skip-enabled",
      className: "ai-tpl-v2-skip-checkbox",
      attributes: {
        type: "checkbox",
        "aria-label": getString("settings-templates-skip-enabled"),
      },
    });
    enabledCb.checked = draft.skipRules.enabled;
    enabledCb.addEventListener("change", () => {
      draft.skipRules.enabled = enabledCb.checked;
      this.saveImmediately();
    });

    const summaryBtn = createHtmlElement(this.doc, "button", {
      className:
        draft.skipRules.conditions.length === 0
          ? "ai-tpl-v2-skip-summary is-muted"
          : "ai-tpl-v2-skip-summary",
      textContent: this.formatSkipSummaryText(draft),
      title:
        draft.skipRules.conditions.length > 0
          ? getString("settings-templates-v2-skip-edit-hint")
          : undefined,
      attributes: { type: "button" },
    });
    summaryBtn.addEventListener("click", () => {
      if (draft.skipRules.conditions.length === 0) return;
      this.skipEditorExpanded = !this.skipEditorExpanded;
      refreshSkipEditor();
    });
    this.skipSummaryBtnEl = summaryBtn;

    const addCondition = (cond: SkipCondition) => {
      draft.skipRules.conditions.push(cond);
      draft.skipRules.enabled = true;
      enabledCb.checked = true;
      this.skipEditorExpanded = true;
      refreshSkipEditor();
      this.saveImmediately();
    };

    const addBtn = createButton({
      label: getString("settings-templates-v2-skip-add"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        createPopoverMenu(
          addBtn,
          [
            {
              label: getString("settings-templates-skip-type-note"),
              onClick: () =>
                addCondition({
                  type: "noteTitleMatch",
                  pattern: "[AI] {{title}}",
                  matchMode: "template",
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-field"),
              onClick: () =>
                addCondition({
                  type: "fieldNotEmpty",
                  targetType: "extraKey",
                  fieldName: "",
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-tags"),
              onClick: () =>
                addCondition({
                  type: "hasNonEmptyTags",
                  ignorePrefixes: ["AI-"],
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-collections"),
              onClick: () =>
                addCondition({
                  type: "inTargetCollections",
                  collectionIds: [],
                  enabled: true,
                }),
            },
          ],
          this.doc,
        );
      },
    });

    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-skip-bar__row",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-skip-bar__left",
          children: [
            enabledCb,
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-v2-skip-prefix",
              textContent: getString("settings-templates-v2-skip-prefix"),
            }),
            summaryBtn,
          ],
        }),
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-skip-bar__right",
          children: [addBtn],
        }),
      ],
    });

    bar.append(row, editor);
    refreshSkipEditor();
    return bar;
  }

  private renderSkipConditionRow(
    draft: ProcessingTemplate,
    cond: SkipCondition,
    idx: number,
    onListChanged: () => void,
  ): HTMLElement {
    const item = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-skip-item",
    });

    const condCb = createHtmlElement(this.doc, "input", {
      id: `setting-skip-enabled-${idx}`,
      className: "ai-tpl-v2-skip-checkbox",
      attributes: { type: "checkbox" },
    });
    condCb.checked = cond.enabled;
    condCb.addEventListener("change", () => {
      cond.enabled = condCb.checked;
      this.saveImmediately();
    });

    const fieldsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-skip-item__fields",
    });

    const errorEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    errorEl.hidden = true;
    this.skipErrorEls.set(idx, errorEl);

    if (cond.type === "noteTitleMatch") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-note-mode-${idx}`,
          [
            {
              value: "template",
              label: getString("settings-templates-v2-notes-match-contains"),
            },
            {
              value: "regex",
              label: getString("settings-templates-v2-notes-match-regex"),
            },
          ],
          cond.matchMode,
          (val) => {
            cond.matchMode = val === "regex" ? "regex" : "template";
            this.saveImmediately();
          },
          this.doc,
        ),
      );
      const patInput = createInput(
        `skip-note-pat-${idx}`,
        "text",
        cond.pattern,
        getString("settings-templates-input-existing-pattern-placeholder"),
        this.doc,
      );
      patInput.addEventListener("input", () => {
        cond.pattern = patInput.value;
        this.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(patInput);
    } else if (cond.type === "fieldNotEmpty") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-field-target-${idx}`,
          [
            {
              value: "standardField",
              label: getString("settings-templates-target-standard-field"),
            },
            {
              value: "extraKey",
              label: getString("settings-templates-target-extra-key"),
            },
          ],
          cond.targetType,
          (val) => {
            cond.targetType = val === "extraKey" ? "extraKey" : "standardField";
            this.saveImmediately();
          },
          this.doc,
        ),
      );
      const nameInput = createInput(
        `skip-field-name-${idx}`,
        "text",
        cond.fieldName,
        "abstractNote / Rating",
        this.doc,
      );
      nameInput.addEventListener("input", () => {
        cond.fieldName = nameInput.value;
        this.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(nameInput);
    } else if (cond.type === "hasNonEmptyTags") {
      const prefixInput = createInput(
        `skip-tag-prefixes-${idx}`,
        "text",
        (cond.ignorePrefixes || []).join(", "),
        "AI-",
        this.doc,
      );
      prefixInput.addEventListener("input", () => {
        cond.ignorePrefixes = parseCommaList(prefixInput.value);
        this.scheduleDebouncedSave();
      });
      fieldsWrap.append(
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-v2-subrow__label",
          textContent: getString("settings-templates-skip-ignore-prefixes"),
        }),
        prefixInput,
      );
    } else if (cond.type === "inTargetCollections") {
      const rootOptions = [
        { value: "", label: getString("settings-templates-no-root-limit") },
        ...this.collectionNodes.map((n) => ({
          value: String(n.id),
          label: n.path,
        })),
      ];
      fieldsWrap.appendChild(
        createSelect(
          `skip-col-root-${idx}`,
          rootOptions,
          cond.rootCollectionId ? String(cond.rootCollectionId) : "",
          (val) => {
            const num = parseInt(val, 10);
            cond.rootCollectionId =
              Number.isInteger(num) && num > 0 ? num : undefined;
            this.saveImmediately();
          },
          this.doc,
        ),
      );
    }

    const deleteBtn = createButton({
      icon: "trash",
      iconOnly: true,
      label: getString("settings-templates-skip-delete-label"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        draft.skipRules.conditions.splice(idx, 1);
        onListChanged();
        this.saveImmediately();
      },
    });

    item.appendChild(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-skip-item__top",
        children: [condCb, fieldsWrap, deleteBtn],
      }),
    );

    if (cond.type === "inTargetCollections") {
      item.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-skip-collections-hint",
          textContent: getString("settings-templates-skip-collections-hint"),
        }),
      );
      item.appendChild(
        this.createCollectionMultiPicker(cond.collectionIds || [], (ids) => {
          cond.collectionIds = ids;
        }),
      );
    }

    item.appendChild(errorEl);
    return item;
  }

  /* =====================================================================
   * Card 2 · 2 怎么分析
   * ===================================================================== */

  private renderAnalyzeCard(draft: ProcessingTemplate): HTMLElement {
    const card = createHtmlElement(this.doc, "section", {
      className: "ai-tpl-v2-card",
    });

    const isMultiStep = draft.steps.length > 1;
    const addStepBtn = createButton({
      label: getString(
        isMultiStep
          ? "settings-templates-step-add"
          : "settings-templates-v2-add-followup-step",
      ),
      variant: isMultiStep ? "secondary" : "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        const stepId = `step_${draft.steps.length + 1}_${Date.now().toString(36).slice(-3)}`;
        draft.steps.push({
          id: stepId,
          name: getString("settings-templates-default-step-name"),
          mode: "single",
          sectionTitleTemplate: "## {{stepName}}",
          includeInMergedOutput: true,
          promptTemplate: "{{previousOutput}}",
        });
        this.saveImmediately();
        this.render();
      },
    });

    const head = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__head",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-card__head-left",
          children: [
            this.createPill("2", "info", "ai-tpl-v2-card__num"),
            createHtmlElement(this.doc, "h3", {
              className: "ai-tpl-v2-card__title",
              textContent: getString("settings-templates-v2-step2-title"),
            }),
          ],
        }),
        addStepBtn,
      ],
    });

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__body",
      children: [head, this.renderInheritGrid(draft)],
    });

    const isSingleMinimal =
      draft.steps.length === 1 && draft.steps[0].mode === "single";

    if (isSingleMinimal) {
      body.appendChild(this.renderMinimalPrompt(draft, draft.steps[0], 0));
    } else {
      const stepsList = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-steps-list",
      });
      draft.steps.forEach((step, idx) => {
        stepsList.appendChild(this.renderStepCard(draft, step, idx));
      });
      body.appendChild(stepsList);
    }

    const advContent = this.renderAdvancedContent(draft, isSingleMinimal);
    this.advancedBarHandle = createCollapsedAdvancedBar({
      title: getString("settings-templates-v2-adv-title"),
      summary: this.buildAdvancedSummary(draft),
      expanded: this.advancedExpanded,
      content: advContent,
      doc: this.doc,
      onToggle: (expanded) => {
        this.advancedExpanded = expanded;
      },
    });
    this.advancedBarHandle.root.classList.add("ai-tpl-v2-adv-bar");

    card.append(body, this.advancedBarHandle.root);
    return card;
  }

  private renderInheritGrid(draft: ProcessingTemplate): HTMLElement {
    const grid = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inherit-grid",
    });

    // 1. Model / Endpoint
    const endpoints = LLMEndpointManager.getEndpoints();
    const primaryEp = getPrimaryEndpoint(endpoints);
    const primaryLabel = primaryEp
      ? getString("settings-templates-v2-follow-model", {
          args: { name: primaryEp.name },
        })
      : getString("settings-templates-endpoint-global");

    const endpointOptions = [
      { value: "", label: primaryLabel },
      ...endpoints.map((ep) => ({
        value: ep.id,
        label: ep.enabled
          ? `${ep.name} (${ep.model || ep.providerType})`
          : `${ep.name} (${ep.model || ep.providerType}) [${getString("endpoint-disabled")}]`,
      })),
    ];
    const boundEndpointId = draft.endpointId?.trim() || "";
    if (boundEndpointId && !endpoints.some((ep) => ep.id === boundEndpointId)) {
      endpointOptions.push({
        value: boundEndpointId,
        label: getString("settings-templates-endpoint-missing", {
          args: { id: boundEndpointId },
        }),
      });
    }

    const modelSelect = createSelect(
      "tpl-endpoint",
      endpointOptions,
      boundEndpointId,
      (val) => {
        draft.endpointId = val || undefined;
        this.saveImmediately();
        this.render();
      },
      this.doc,
    );

    const modelField = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(this.doc, "label", {
          className: "ai-tpl-v2-field__label",
          textContent: getString("settings-templates-v2-field-model"),
        }),
        modelSelect,
      ],
    });

    // 2. Output Language
    const globalLang = String(getPref("outputLanguage") || "").trim();
    const followLangLabel = getString(
      "settings-templates-v2-follow-global-val",
      {
        args: { value: getLanguageDisplayLabel(globalLang) },
      },
    );

    const language = draft.outputLanguage?.trim() || "";
    const presets = new Set([
      "",
      OUTPUT_LANGUAGE_ZH_CN,
      "English",
      OUTPUT_LANGUAGE_JA,
    ]);
    const languagePreset = presets.has(language) ? language : "__custom__";

    const customLangInput = createInput(
      "tpl-output-language-custom",
      "text",
      languagePreset === "__custom__" ? language : "",
      getString("settings-output-language-placeholder"),
      this.doc,
    );
    customLangInput.hidden = languagePreset !== "__custom__";

    const langSelect = createSelect(
      "tpl-output-language",
      [
        { value: "", label: followLangLabel },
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
          value: "__custom__",
          label: getString("settings-output-language-preset-custom"),
        },
      ],
      languagePreset,
      (value) => {
        if (value === "__custom__") {
          customLangInput.hidden = false;
          customLangInput.focus();
          draft.outputLanguage = customLangInput.value.trim() || undefined;
        } else {
          customLangInput.hidden = true;
          customLangInput.value = "";
          draft.outputLanguage = value || undefined;
        }
        this.saveImmediately();
      },
      this.doc,
    );
    customLangInput.addEventListener("input", () => {
      if (langSelect.getValue() === "__custom__") {
        draft.outputLanguage = customLangInput.value.trim() || undefined;
        this.scheduleDebouncedSave();
      }
    });

    const langField = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(this.doc, "label", {
          className: "ai-tpl-v2-field__label",
          textContent: getString("settings-templates-v2-field-language"),
        }),
        langSelect,
        customLangInput,
      ],
    });

    // Template override is optional: omitting it preserves the endpoint/global
    // ?? inheritance chain in LLMService.
    const reasoningEffort = draft.generationOverrides?.reasoningEffort;
    const inheritedEndpoint = boundEndpointId
      ? endpoints.find((endpoint) => endpoint.id === boundEndpointId)
      : primaryEp;
    const inheritedEffort = inheritedEndpoint
      ? inheritedEndpoint.reasoningEffort || "default"
      : getString("settings-templates-v2-inherit-unset");
    const reasoningField = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(this.doc, "label", {
          className: "ai-tpl-v2-field__label",
          textContent: getString(
            "settings-templates-v2-field-reasoning-effort",
          ),
        }),
        createSelect(
          "tpl-reasoning-effort",
          [
            {
              value: "",
              label: getString(
                boundEndpointId
                  ? "settings-templates-v2-reasoning-inherit-selected"
                  : "settings-templates-v2-reasoning-inherit",
                { args: { value: inheritedEffort } },
              ),
            },
            ...["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(
              (value) => ({ value, label: value }),
            ),
          ],
          reasoningEffort || "",
          (value) => {
            if (value) {
              draft.generationOverrides = {
                ...(draft.generationOverrides || {}),
                reasoningEffort: value as NonNullable<typeof reasoningEffort>,
              };
            } else if (draft.generationOverrides) {
              delete draft.generationOverrides.reasoningEffort;
              if (Object.keys(draft.generationOverrides).length === 0) {
                draft.generationOverrides = undefined;
              }
            }
            this.saveImmediately();
          },
          this.doc,
        ),
      ],
    });

    const promptInput = createTextarea(
      "tpl-system-prompt",
      draft.systemPrompt || "",
      4,
      "",
      this.doc,
    );
    const promptHelp = createHtmlElement(this.doc, "p", {
      textContent: getString("settings-template-system-prompt-cache-help"),
    });
    const syncPromptVisibility = (mode: string) => {
      promptInput.hidden = mode === "inherit";
      promptHelp.hidden = mode === "inherit";
    };
    const promptMode = createSelect(
      "tpl-system-prompt-mode",
      [
        {
          value: "inherit",
          label: getString("settings-template-system-prompt-inherit"),
        },
        {
          value: "append",
          label: getString("settings-template-system-prompt-append"),
        },
        {
          value: "override",
          label: getString("settings-template-system-prompt-override"),
        },
      ],
      draft.systemPromptMode || "inherit",
      (value) => {
        draft.systemPromptMode =
          value === "append" || value === "override" ? value : "inherit";
        syncPromptVisibility(draft.systemPromptMode);
        this.saveImmediately();
      },
      this.doc,
    );
    promptInput.addEventListener("input", () => {
      draft.systemPrompt = promptInput.value;
      this.scheduleDebouncedSave();
    });
    promptInput.addEventListener("blur", () => {
      draft.systemPrompt = promptInput.value;
      this.saveImmediately();
    });
    syncPromptVisibility(draft.systemPromptMode || "inherit");
    const promptField = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-field ai-tpl-v2-field--system-prompt",
      children: [
        createHtmlElement(this.doc, "label", {
          className: "ai-tpl-v2-field__label",
          textContent: getString("settings-template-system-prompt"),
        }),
        promptMode,
        promptInput,
        promptHelp,
      ],
    });
    grid.append(modelField, langField, reasoningField, promptField);
    return grid;
  }

  private renderVariableChipsRow(
    draft: ProcessingTemplate,
    step: TemplateStep,
    stepIdx: number,
    textarea: HTMLTextAreaElement,
    onInserted: (nextValue: string) => void,
  ): HTMLElement {
    const container = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-vars-container",
    });
    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-vars-row",
    });
    const warningBar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-vars-warning",
      attributes: { role: "status" },
    });
    warningBar.hidden = true;

    const isExpanded = this.expandedVarsStepIds.has(step.id);

    const renderWarning = () => {
      warningBar.textContent = "";
      const unread = findUnreadTemplateVariables(
        step.promptTemplate,
        draft.inputs,
      );
      if (unread.missingTokens.length === 0) {
        warningBar.hidden = true;
        return;
      }

      const iconWrap = createHtmlElement(this.doc, "span", {
        className: "ai-tpl-v2-vars-warning__icon",
        attributes: { "aria-hidden": "true" },
        children: [createIcon("alert-triangle", { size: 13, doc: this.doc })],
      });

      const textEl = createHtmlElement(this.doc, "span", {
        className: "ai-tpl-v2-vars-warning__text",
        textContent: getString("settings-templates-v2-vars-unread-warning", {
          args: { vars: unread.missingTokens.join("、") },
        }),
      });

      const addBtn = createButton({
        label: getString("settings-templates-v2-vars-add-to-step1"),
        variant: "subtle",
        size: "sm",
        className: "ai-tpl-v2-vars-warning__action",
        doc: this.doc,
        onClick: () => {
          this.ensureInputsInclude(draft, {
            metadataAndAbstract: unread.needsMetadataAndAbstract,
            itemTags: unread.needsItemTags,
            existingNotes: unread.needsExistingNotes,
            libraryAllTags: unread.needsLibraryAllTags,
            libraryAllCollections: unread.needsLibraryAllCollections,
            itemFields: unread.missingItemFields,
            extraKeys: unread.missingExtraKeys,
          });
        },
      });

      warningBar.append(iconWrap, textEl, addBtn);
      warningBar.hidden = false;
    };

    const renderChips = () => {
      row.textContent = "";
      row.appendChild(
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-v2-vars-label",
          textContent: getString("settings-templates-v2-vars-label"),
        }),
      );

      const fieldLabelMap = buildStandardFieldLabelMap();
      const primaryTokens =
        step.mode === "chapter_loop"
          ? [...CHAPTER_PRIMARY_CHIPS, ...PRIMARY_VARIABLE_CHIPS]
          : [...PRIMARY_VARIABLE_CHIPS];
      const dynamicTokens: string[] = [];
      const seenDynamic = new Set<string>();
      for (const fieldName of draft.inputs.itemFields) {
        const trimmed = fieldName.trim();
        if (!trimmed || getShortVariableForField(trimmed)) continue;
        const token = `{{field.${trimmed}}}`;
        if (!seenDynamic.has(token)) {
          seenDynamic.add(token);
          dynamicTokens.push(token);
        }
      }
      for (const keyName of draft.inputs.extraKeys) {
        const trimmed = keyName.trim();
        if (!trimmed) continue;
        const token = `{{extra.${trimmed}}}`;
        if (!seenDynamic.has(token)) {
          seenDynamic.add(token);
          dynamicTokens.push(token);
        }
      }

      const extraTokens = [...EXTRA_VARIABLE_CHIPS];
      if (step.mode === "chapter_loop") {
        extraTokens.unshift(...CHAPTER_EXTRA_CHIPS);
      }

      const prevSteps: string[] = [];
      draft.steps.forEach((candidate, idx) => {
        if (idx < stepIdx && candidate.id.trim()) {
          prevSteps.push(`{{steps.${candidate.id}.output}}`);
        }
      });

      const addChip = (
        token: string,
        variant: "default" | "step" | "dynamic" = "default",
      ) => {
        const classes = ["ai-tpl-var-chip"];
        if (variant === "step") classes.push("ai-tpl-var-chip--step");
        if (variant === "dynamic") classes.push("ai-tpl-var-chip--dynamic");
        const btn = createHtmlElement(this.doc, "button", {
          className: classes.join(" "),
          textContent: token,
          title: resolveVariableTooltip(token, {
            steps: draft.steps,
            fieldLabelMap,
          }),
          attributes: { type: "button" },
        });
        btn.addEventListener("click", () => {
          insertTextAtCursor(textarea, token, (nextVal) => {
            onInserted(nextVal);
            renderWarning();
          });
        });
        row.appendChild(btn);
      };

      primaryTokens.forEach((token) => addChip(token));
      dynamicTokens.forEach((token) => addChip(token, "dynamic"));
      if (this.expandedVarsStepIds.has(step.id)) {
        extraTokens.forEach((token) => addChip(token));
        prevSteps.forEach((token) => addChip(token, "step"));
      }

      const insertFieldBtn = createHtmlElement(this.doc, "button", {
        className: "ai-tpl-v2-vars-insert-btn",
        textContent: getString("settings-templates-v2-vars-insert-field"),
        attributes: {
          type: "button",
          "aria-haspopup": "dialog",
          "aria-expanded": "false",
        },
      });
      insertFieldBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openFieldInsertPanel(
          insertFieldBtn,
          draft,
          textarea,
          (nextVal) => {
            onInserted(nextVal);
            renderWarning();
          },
        );
      });
      row.appendChild(insertFieldBtn);

      const toggleBtn = createHtmlElement(this.doc, "button", {
        className: "ai-tpl-v2-vars-more-btn",
        textContent: getString(
          this.expandedVarsStepIds.has(step.id)
            ? "settings-templates-v2-vars-less"
            : "settings-templates-v2-vars-more",
        ),
        attributes: { type: "button" },
      });
      toggleBtn.addEventListener("click", () => {
        if (this.expandedVarsStepIds.has(step.id)) {
          this.expandedVarsStepIds.delete(step.id);
        } else {
          this.expandedVarsStepIds.add(step.id);
        }
        renderChips();
      });
      row.appendChild(toggleBtn);
    };

    if (isExpanded) {
      this.expandedVarsStepIds.add(step.id);
    }
    this.stepVarsRefreshers.set(step.id, {
      refreshChips: () => {
        renderChips();
      },
      refreshChipsAndWarning: () => {
        renderChips();
        renderWarning();
      },
      refreshWarning: () => {
        renderWarning();
      },
    });
    renderChips();
    renderWarning();
    container.append(row, warningBar);
    return container;
  }

  private renderMinimalPrompt(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
  ): HTMLElement {
    const wrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-prompt-wrap",
    });

    const textarea = createHtmlElement(this.doc, "textarea", {
      id: `setting-step-prompt-${idx}`,
      className: "ai-textarea ai-tpl-v2-prompt-ta",
      attributes: { rows: "6" },
    });
    textarea.value = step.promptTemplate;
    textarea.addEventListener("input", () => {
      step.promptTemplate = textarea.value;
      this.stepVarsRefreshers.get(step.id)?.refreshWarning();
      this.scheduleDebouncedSave();
    });

    const errorEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    errorEl.hidden = true;
    this.promptErrorEls.set(step.id, errorEl);

    const varsRow = this.renderVariableChipsRow(
      draft,
      step,
      idx,
      textarea,
      (nextValue) => {
        step.promptTemplate = nextValue;
        this.saveImmediately();
      },
    );

    const promptLabel = createHtmlElement(this.doc, "label", {
      className: "ai-tpl-v2-prompt-label",
      textContent: getString("settings-templates-v2-step-prompt-label"),
      attributes: { for: `setting-step-prompt-${idx}` },
    });

    wrap.append(promptLabel, textarea, errorEl, varsRow);
    return wrap;
  }

  private renderTitleTemplateVariableRow(
    draft: ProcessingTemplate,
    input: HTMLInputElement,
    tokens: string[],
    onInserted: (nextValue: string) => void,
  ): HTMLElement {
    const fieldLabelMap = buildStandardFieldLabelMap();
    const row = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-vars-row ai-tpl-v2-title-vars-row",
    });
    row.appendChild(
      createHtmlElement(this.doc, "span", {
        className: "ai-tpl-v2-vars-label",
        textContent: getString("settings-templates-v2-title-vars-label"),
      }),
    );
    for (const token of tokens) {
      const btn = createHtmlElement(this.doc, "button", {
        className: "ai-tpl-var-chip",
        textContent: token,
        title: resolveVariableTooltip(token, {
          steps: draft.steps,
          fieldLabelMap,
        }),
        attributes: { type: "button" },
      });
      btn.addEventListener("click", () => {
        insertTextAtCursor(input, token, (nextVal) => {
          onInserted(nextVal);
        });
      });
      row.appendChild(btn);
    }
    return row;
  }

  private renderStepCard(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
  ): HTMLElement {
    const isChapter = step.mode === "chapter_loop";
    const card = createHtmlElement(this.doc, "article", {
      className: isChapter
        ? "ai-tpl-v2-step-card is-chapter"
        : "ai-tpl-v2-step-card",
    });

    const nameInput = createHtmlElement(this.doc, "input", {
      id: `setting-step-name-${idx}`,
      className: "ai-tpl-v2-step-name-input",
      attributes: {
        type: "text",
        "aria-label": getString("settings-templates-step-name-label"),
      },
    });
    nameInput.value = step.name;
    nameInput.addEventListener("input", () => {
      step.name = nameInput.value;
      this.refreshDownstreamStepVarsRows(idx);
      this.scheduleDebouncedSave();
    });

    const modeSelect = createSelect(
      `step-mode-${idx}`,
      [
        {
          value: "single",
          label: getString("settings-templates-v2-step-mode-single"),
        },
        {
          value: "chapter_loop",
          label: getString("settings-templates-v2-step-mode-chapter"),
        },
      ],
      step.mode,
      (val) => {
        step.mode = val === "chapter_loop" ? "chapter_loop" : "single";
        if (step.mode === "chapter_loop") {
          applyChapterLoopDefaults(step);
        }
        this.saveImmediately();
        this.render();
      },
      this.doc,
    );
    modeSelect.classList.add("ai-tpl-v2-step-mode-select");

    const controls = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-step-card__right",
      children: [
        createButton({
          icon: "arrow-up",
          iconOnly: true,
          label: getString("settings-templates-step-move-up"),
          variant: "subtle",
          size: "sm",
          disabled: idx === 0,
          doc: this.doc,
          onClick: () => {
            [draft.steps[idx - 1], draft.steps[idx]] = [
              draft.steps[idx],
              draft.steps[idx - 1],
            ];
            this.saveImmediately();
            this.render();
          },
        }),
        createButton({
          icon: "arrow-down",
          iconOnly: true,
          label: getString("settings-templates-step-move-down"),
          variant: "subtle",
          size: "sm",
          disabled: idx === draft.steps.length - 1,
          doc: this.doc,
          onClick: () => {
            [draft.steps[idx], draft.steps[idx + 1]] = [
              draft.steps[idx + 1],
              draft.steps[idx],
            ];
            this.saveImmediately();
            this.render();
          },
        }),
      ],
    });

    if (draft.steps.length > 1) {
      controls.appendChild(
        createButton({
          icon: "trash",
          iconOnly: true,
          label: getString("settings-templates-step-delete"),
          variant: "subtle",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            const removedId = step.id;
            draft.steps.splice(idx, 1);
            this.expandedStepMoreIds.delete(removedId);
            this.expandedPlanPrefStepIds.delete(removedId);
            this.touchedPlanPrefStepIds.delete(removedId);
            const fallbackId = draft.steps[draft.steps.length - 1]?.id || "";
            const cleanupActions = (list?: TemplateAction[]) => {
              if (!list) return;
              for (const act of list) {
                if (
                  (act.type === "writeNote" || act.type === "writeField") &&
                  act.contentSource === "step" &&
                  act.stepId === removedId
                ) {
                  act.stepId = fallbackId || undefined;
                }
                if (
                  act.type === "writeField" &&
                  act.sourceStepId === removedId
                ) {
                  act.sourceStepId = fallbackId || undefined;
                } else if (
                  (act.type === "addTags" ||
                    act.type === "assignCollections") &&
                  act.sourceStepId === removedId
                ) {
                  act.sourceStepId = fallbackId;
                }
              }
            };
            cleanupActions(draft.finalActions);
            for (const remainingStep of draft.steps) {
              cleanupActions(remainingStep.actions);
            }
            this.saveImmediately();
            this.render();
          },
        }),
      );
    }

    const head = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-step-card__head",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-step-card__left",
          children: [
            this.createPill(
              getString("settings-templates-v2-step-badge", {
                args: { index: idx + 1 },
              }),
              isChapter ? "indigo" : "info",
            ),
            nameInput,
            modeSelect,
          ],
        }),
        controls,
      ],
    });
    card.appendChild(head);

    if (isChapter) {
      const ensureCfg = () => {
        if (!step.chapterConfig) {
          step.chapterConfig = createDefaultChapterConfig();
        }
        return step.chapterConfig;
      };
      const cfg = step.chapterConfig;

      const concInput = createInput(
        `step-conc-${idx}`,
        "number",
        String(cfg?.concurrency || 1),
        "1",
        this.doc,
      );
      concInput.min = "1";
      concInput.max = "8";
      const concField = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-field",
        children: [
          createHtmlElement(this.doc, "label", {
            className: "ai-tpl-v2-field__label",
            textContent: getString(
              "settings-templates-v2-chapter-concurrency-label",
            ),
          }),
          concInput,
        ],
      });
      const concHintEl = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-chapter-inline-hint",
        textContent: getString(
          "settings-templates-step-concurrency-disabled-hint",
        ),
      });
      const chapterBar = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-chapter-bar",
      });
      const syncConcState = (policy: string) => {
        const allowParallel = policy === "none";
        concInput.disabled = !allowParallel;
        concField.hidden = !allowParallel;
        concHintEl.hidden = allowParallel;
        chapterBar.classList.toggle("is-sequential", !allowParallel);
      };
      syncConcState(cfg?.contextPolicy || "full_history");
      concInput.addEventListener("input", () => {
        const n = parseInt(concInput.value, 10);
        ensureCfg().concurrency =
          Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 1;
        this.scheduleDebouncedSave();
      });

      const maxChInput = createInput(
        `step-max-ch-${idx}`,
        "number",
        String(cfg?.maxChapters || 12),
        "12",
        this.doc,
      );
      maxChInput.min = "1";
      maxChInput.max = "24";
      maxChInput.addEventListener("input", () => {
        const n = parseInt(maxChInput.value, 10);
        ensureCfg().maxChapters =
          Number.isFinite(n) && n >= 1 ? Math.min(24, n) : 12;
        this.scheduleDebouncedSave();
      });

      const ctxSelect = createSelect(
        `step-ctx-${idx}`,
        [
          {
            value: "none",
            label: getString("settings-templates-v2-ctx-none"),
          },
          {
            value: "full_history",
            label: getString("settings-templates-v2-ctx-full-history"),
          },
        ],
        cfg?.contextPolicy || "full_history",
        (val) => {
          const next = val === "none" ? "none" : "full_history";
          ensureCfg().contextPolicy = next;
          if (next !== "none") {
            ensureCfg().concurrency = 1;
            concInput.value = "1";
          }
          syncConcState(next);
          this.saveImmediately();
        },
        this.doc,
      );

      chapterBar.append(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(this.doc, "label", {
              className: "ai-tpl-v2-field__label",
              textContent: getString("settings-templates-step-context-policy"),
            }),
            ctxSelect,
          ],
        }),
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(this.doc, "label", {
              className: "ai-tpl-v2-field__label",
              textContent: getString("settings-templates-v2-chapter-max-label"),
            }),
            maxChInput,
          ],
        }),
        concField,
      );
      card.appendChild(chapterBar);
      card.appendChild(concHintEl);

      const confirmToggle = createToggleSwitch({
        id: `setting-step-confirm-chapters-${idx}`,
        checked: Boolean(cfg?.confirmChaptersBeforeRun),
        label: getString("settings-templates-v2-chapter-confirm-label"),
        doc: this.doc,
        onChange: (checked) => {
          ensureCfg().confirmChaptersBeforeRun = checked;
          this.saveImmediately();
        },
      });
      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-chapter-confirm-row",
          children: [
            confirmToggle,
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-v2-chapter-confirm-desc",
              textContent: getString(
                "settings-templates-v2-chapter-confirm-desc",
              ),
            }),
          ],
        }),
      );
    }

    const promptTa = createHtmlElement(this.doc, "textarea", {
      id: `setting-step-prompt-${idx}`,
      className: "ai-textarea ai-tpl-v2-prompt-ta ai-tpl-v2-prompt-ta--compact",
      attributes: { rows: isChapter ? "4" : "3" },
    });
    promptTa.value = step.promptTemplate;
    promptTa.addEventListener("input", () => {
      step.promptTemplate = promptTa.value;
      this.stepVarsRefreshers.get(step.id)?.refreshWarning();
      this.scheduleDebouncedSave();
    });

    const promptErr = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    promptErr.hidden = true;
    this.promptErrorEls.set(step.id, promptErr);

    const promptHeaderChildren: HTMLElement[] = [
      createHtmlElement(this.doc, "label", {
        className: "ai-tpl-v2-prompt-label",
        textContent: getString(
          isChapter
            ? "settings-templates-v2-chapter-prompt-label"
            : "settings-templates-v2-step-prompt-label",
        ),
        attributes: { for: `setting-step-prompt-${idx}` },
      }),
    ];
    if (isChapter) {
      promptHeaderChildren.push(
        createHtmlElement(this.doc, "p", {
          className: "ai-tpl-v2-prompt-desc",
          textContent: getString("settings-templates-v2-chapter-prompt-desc"),
        }),
      );
    }

    card.appendChild(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-prompt-wrap",
        children: [
          ...promptHeaderChildren,
          promptTa,
          promptErr,
          this.renderVariableChipsRow(draft, step, idx, promptTa, (val) => {
            step.promptTemplate = val;
            this.saveImmediately();
          }),
        ],
      }),
    );

    if (isChapter) {
      const ensureCfg = () => {
        if (!step.chapterConfig) {
          step.chapterConfig = createDefaultChapterConfig();
        }
        return step.chapterConfig;
      };
      const cfg = step.chapterConfig;
      const planPrefTa = createHtmlElement(this.doc, "textarea", {
        id: `setting-step-plan-pref-${idx}`,
        className: "ai-textarea ai-tpl-v2-prompt-ta ai-tpl-v2-prompt-ta--plan",
        attributes: {
          rows: "2",
          placeholder: getString(
            "settings-templates-v2-chapter-plan-pref-placeholder",
          ),
        },
      });
      planPrefTa.value = cfg?.planningPreference || "";
      planPrefTa.addEventListener("input", () => {
        ensureCfg().planningPreference = planPrefTa.value;
        this.scheduleDebouncedSave();
      });

      const planPrefBody = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-plan-pref-body",
        children: [
          createHtmlElement(this.doc, "p", {
            className: "ai-tpl-v2-prompt-desc",
            textContent: getString(
              "settings-templates-v2-chapter-plan-pref-desc",
            ),
          }),
          planPrefTa,
        ],
      });

      const hasPlanPref = Boolean(cfg?.planningPreference?.trim());
      const planPrefExpanded = this.touchedPlanPrefStepIds.has(step.id)
        ? this.expandedPlanPrefStepIds.has(step.id)
        : hasPlanPref;

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-step-disclosure ai-tpl-v2-plan-pref-disclosure",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-chapter-plan-pref-title"),
              content: planPrefBody,
              expanded: planPrefExpanded,
              doc: this.doc,
              onToggle: (open) => {
                this.touchedPlanPrefStepIds.add(step.id);
                if (open) this.expandedPlanPrefStepIds.add(step.id);
                else this.expandedPlanPrefStepIds.delete(step.id);
              },
            }).root,
          ],
        }),
      );
    }

    // Compact disclosure for heading templates / merge toggle
    const moreContent = createHtmlElement(this.doc, "div", {});
    if (isChapter) {
      const ensureCfg = () => {
        if (!step.chapterConfig) {
          step.chapterConfig = createDefaultChapterConfig();
        }
        return step.chapterConfig;
      };
      const chapterTitleInput = createInput(
        `step-chapter-title-${idx}`,
        "text",
        step.chapterConfig?.chapterTitleTemplate || "",
        "## {{chapter_index}}. {{chapter_title_zh}}",
        this.doc,
      );
      chapterTitleInput.addEventListener("input", () => {
        ensureCfg().chapterTitleTemplate = chapterTitleInput.value;
        this.scheduleDebouncedSave();
      });
      const chapterTitleWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-title-field-wrap",
        children: [
          chapterTitleInput,
          this.renderTitleTemplateVariableRow(
            draft,
            chapterTitleInput,
            CHAPTER_TITLE_TEMPLATE_CHIPS,
            (val) => {
              ensureCfg().chapterTitleTemplate = val;
              this.saveImmediately();
            },
          ),
        ],
      });
      moreContent.appendChild(
        createFormGroup(
          getString("settings-templates-v2-chapter-title-template-label"),
          chapterTitleWrap,
          undefined,
          this.doc,
        ),
      );
    }

    const secInput = createInput(
      `step-section-title-${idx}`,
      "text",
      step.sectionTitleTemplate || "",
      "## {{stepName}}",
      this.doc,
    );
    secInput.addEventListener("input", () => {
      step.sectionTitleTemplate = secInput.value;
      this.scheduleDebouncedSave();
    });
    const secWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-title-field-wrap",
      children: [
        secInput,
        this.renderTitleTemplateVariableRow(
          draft,
          secInput,
          STEP_TITLE_TEMPLATE_CHIPS,
          (val) => {
            step.sectionTitleTemplate = val;
            this.saveImmediately();
          },
        ),
      ],
    });
    moreContent.appendChild(
      createFormGroup(
        getString(
          isChapter
            ? "settings-templates-v2-step-group-title-label"
            : "settings-templates-v2-step-section-title-label",
        ),
        secWrap,
        isChapter
          ? getString("settings-templates-v2-step-group-title-desc")
          : undefined,
        this.doc,
      ),
    );
    moreContent.appendChild(
      createToggleSwitch({
        id: `setting-step-include-merged-${idx}`,
        checked: step.includeInMergedOutput,
        label: getString("settings-templates-step-include-merged"),
        doc: this.doc,
        onChange: (checked) => {
          step.includeInMergedOutput = checked;
          this.saveImmediately();
        },
      }),
    );

    const stepMoreWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-step-disclosure",
      children: [
        createDisclosure({
          title: getString("settings-templates-v2-step-more"),
          content: moreContent,
          expanded: this.expandedStepMoreIds.has(step.id),
          doc: this.doc,
          onToggle: (open) => {
            if (open) this.expandedStepMoreIds.add(step.id);
            else this.expandedStepMoreIds.delete(step.id);
          },
        }).root,
      ],
    });
    card.appendChild(stepMoreWrap);

    return card;
  }

  private renderAdvancedContent(
    draft: ProcessingTemplate,
    isSingleMinimal: boolean,
  ): HTMLElement {
    const wrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-adv-content",
    });

    const grid = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-adv-grid",
    });

    // 2-4. Generation overrides (auto vs custom)
    const buildOverrideSelect = (
      key: GenerationOverrideKey,
      label: string,
      fallbackDefault: string,
      min: string,
      max?: string,
      step?: string,
    ): HTMLElement => {
      const currentVal = draft.generationOverrides?.[key];
      const isCustom = currentVal !== undefined;

      const numInput = createInput(
        `tpl-generation-${key}`,
        "number",
        isCustom ? String(currentVal) : fallbackDefault,
        fallbackDefault,
        this.doc,
      );
      numInput.classList.add("ai-tpl-v2-adv-custom-input");
      numInput.min = min;
      if (max) numInput.max = max;
      if (step) numInput.step = step;
      numInput.hidden = !isCustom;

      const errEl = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-inline-error",
        attributes: { role: "alert" },
      });
      errEl.hidden = true;
      this.generationErrorEls.set(key, errEl);

      const modeSelect = createSelect(
        `tpl-generation-${key}-mode`,
        [
          {
            value: "auto",
            label: getString("settings-templates-v2-adv-auto-option"),
          },
          {
            value: "custom",
            label: getString("settings-templates-v2-adv-custom-option"),
          },
        ],
        isCustom ? "custom" : "auto",
        (val) => {
          if (val === "custom") {
            const rawTrimmed = numInput.value.trim();
            const parsed =
              rawTrimmed === "" ? Number(fallbackDefault) : Number(rawTrimmed);
            const isValid =
              Number.isFinite(parsed) &&
              validateGenerationOverride(key, parsed) === null;
            const nextNum = isValid ? parsed : Number(fallbackDefault);
            draft.generationOverrides = {
              ...(draft.generationOverrides || {}),
              [key]: nextNum,
            };
            numInput.value = String(nextNum);
            numInput.hidden = false;
            this.setInlineError(errEl, null);
          } else {
            numInput.hidden = true;
            this.setInlineError(errEl, null);
            if (draft.generationOverrides) {
              delete draft.generationOverrides[key];
              if (Object.keys(draft.generationOverrides).length === 0) {
                draft.generationOverrides = undefined;
              }
            }
          }
          this.saveImmediately();
        },
        this.doc,
      );

      numInput.addEventListener("input", () => {
        if (numInput.hidden) return;
        const rawTrimmed = numInput.value.trim();
        if (rawTrimmed === "") return;
        const parsed = Number(rawTrimmed);
        const validationMsg = validateGenerationOverride(key, parsed);
        if (validationMsg) {
          if (this.autoSaveTimer) {
            clearTimeout(this.autoSaveTimer);
            this.autoSaveTimer = null;
          }
          this.setInlineError(errEl, validationMsg);
          this.hasValidationError = true;
          this.saveIndicator?.setState(
            "unsaved",
            getString("settings-templates-v2-validation-pending"),
          );
          return;
        }
        this.setInlineError(errEl, null);
        draft.generationOverrides = {
          ...(draft.generationOverrides || {}),
          [key]: parsed,
        };
        this.scheduleDebouncedSave();
      });

      numInput.addEventListener("blur", () => {
        if (numInput.hidden) return;
        const rawTrimmed = numInput.value.trim();
        const fallback =
          draft.generationOverrides?.[key] !== undefined
            ? String(draft.generationOverrides[key])
            : fallbackDefault;
        if (rawTrimmed === "") {
          numInput.value = fallback;
          this.setInlineError(errEl, null);
          this.validateAndDisplayErrors(draft);
          return;
        }
        const parsed = Number(rawTrimmed);
        if (validateGenerationOverride(key, parsed) !== null) {
          numInput.value = fallback;
          this.setInlineError(errEl, null);
          this.validateAndDisplayErrors(draft);
        }
      });

      return createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-field",
        children: [
          createHtmlElement(this.doc, "label", {
            className: "ai-tpl-v2-field__label",
            textContent: label,
          }),
          modeSelect,
          numInput,
          errEl,
        ],
      });
    };

    grid.append(
      buildOverrideSelect(
        "temperature",
        "Temperature",
        readNumericPrefString("temperature", "0.7"),
        "0",
        "2",
        "0.1",
      ),
      buildOverrideSelect(
        "maxOutputTokens",
        "Max Tokens",
        readNumericPrefString("maxTokens", "81920"),
        "1",
        undefined,
        "1",
      ),
      buildOverrideSelect(
        "topP",
        "Top P",
        readNumericPrefString("topP", "1.0"),
        "0.05",
        "1",
        "0.05",
      ),
    );

    wrap.appendChild(grid);

    if (isSingleMinimal) {
      wrap.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-adv-col-row",
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-v2-adv-col-label",
              textContent: getString("settings-templates-v2-step-mode-chapter"),
            }),
            createButton({
              label: getString("settings-templates-v2-step-switch-chapter"),
              variant: "secondary",
              size: "sm",
              doc: this.doc,
              onClick: () => {
                draft.steps[0].mode = "chapter_loop";
                applyChapterLoopDefaults(draft.steps[0]);
                this.saveImmediately();
                this.render();
              },
            }),
          ],
        }),
      );
    }

    const colToggle = createToggleSwitch({
      id: "setting-tpl-register-column",
      checked: Boolean(draft.registerStatusColumn),
      doc: this.doc,
      onChange: (checked) => {
        draft.registerStatusColumn = checked;
        this.saveImmediately();
      },
    });

    wrap.appendChild(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-adv-col-row",
        children: [
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-v2-adv-col-label",
            textContent: getString("settings-templates-v2-adv-column-label"),
          }),
          colToggle,
        ],
      }),
    );

    return wrap;
  }

  /* =====================================================================
   * Card 3 · 3 写到哪
   * ===================================================================== */

  private renderOutputCard(draft: ProcessingTemplate): HTMLElement {
    const card = createHtmlElement(this.doc, "section", {
      className: "ai-tpl-v2-card",
    });

    const head = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__head",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-card__head-left",
          children: [
            this.createPill("3", "info", "ai-tpl-v2-card__num"),
            createHtmlElement(this.doc, "h3", {
              className: "ai-tpl-v2-card__title",
              textContent: getString("settings-templates-v2-step3-title"),
            }),
          ],
        }),
      ],
    });

    const actionsList = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-actions-list",
    });

    if (draft.finalActions.length === 0) {
      actionsList.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-empty",
          textContent: getString("settings-templates-v2-output-empty"),
        }),
      );
    } else {
      draft.finalActions.forEach((action, idx) => {
        actionsList.appendChild(this.renderActionCard(draft, action, idx));
      });
    }

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-card__body",
      children: [head, actionsList],
    });

    const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";
    const outAdd = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-out-add",
      children: [
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-v2-out-add__label",
          textContent: getString("settings-templates-v2-output-add-label"),
        }),
        createButton({
          label: getString("settings-templates-action-add-note"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            draft.finalActions.push({
              type: "writeNote",
              titleTemplate: "[AI] {{title}}",
              noteTags: [getTemplateNoteTag(draft.id)],
              writeMode: "overwrite",
              contentSource: "merged",
            });
            this.saveImmediately();
            this.render();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-tags"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            draft.finalActions.push({
              type: "addTags",
              sourceStepId: lastStepId,
              allowCreateNew: false,
              preserveExisting: true,
              excludeTagPrefixes: ["AI-"],
            });
            this.saveImmediately();
            this.render();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-collections"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            draft.finalActions.push({
              type: "assignCollections",
              sourceStepId: lastStepId,
              allowMultiple: true,
              allowCreateSubcollection: false,
              maxNewDepth: 1,
            });
            this.saveImmediately();
            this.render();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-field"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            draft.finalActions.push({
              type: "writeField",
              mode: "text",
              targetType: "extraKey",
              fieldName: "",
              writeMode: "overwrite",
              contentSource: "merged",
              sourceStepId: lastStepId,
              mappings: [],
            });
            this.saveImmediately();
            this.render();
          },
        }),
      ],
    });

    card.append(body, outAdd);
    return card;
  }

  private renderActionCard(
    draft: ProcessingTemplate,
    action: TemplateAction,
    idx: number,
  ): HTMLElement {
    const card = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-v2-action-card",
    });

    const stepOptions = draft.steps.map((s) => ({
      value: s.id,
      label: `${s.name} (${s.id})`,
    }));

    const buildStepSelectOptions = (
      currentStepId: string | undefined,
      allowEmpty: boolean,
    ) => {
      const opts = [...stepOptions];
      const trimmed = (currentStepId || "").trim();
      if (!trimmed && allowEmpty) {
        opts.unshift({
          value: "",
          label: getString("settings-templates-action-step-unselected"),
        });
      } else if (trimmed && !opts.some((o) => o.value === trimmed)) {
        opts.push({
          value: trimmed,
          label: getString("settings-templates-action-step-missing", {
            args: { id: trimmed },
          }),
        });
      }
      return opts;
    };

    const makeDeleteBtn = () =>
      createButton({
        icon: "trash",
        iconOnly: true,
        label: getString("settings-templates-action-delete"),
        variant: "subtle",
        size: "sm",
        doc: this.doc,
        onClick: () => {
          draft.finalActions.splice(idx, 1);
          this.saveImmediately();
          this.render();
        },
      });

    const moreKey = `${draft.id}:${idx}:${action.type}`;

    if (action.type === "writeNote") {
      const titleInput = createInput(
        `act-note-title-final-${idx}`,
        "text",
        action.titleTemplate,
        getString("settings-templates-v2-action-note-title-placeholder"),
        this.doc,
      );
      titleInput.addEventListener("input", () => {
        action.titleTemplate = titleInput.value;
        this.scheduleDebouncedSave();
      });

      const modeSelect = createSelect(
        `act-note-mode-final-${idx}`,
        [
          {
            value: "overwrite",
            label: getString("settings-templates-v2-mode-overwrite"),
          },
          {
            value: "append",
            label: getString("settings-templates-v2-mode-append"),
          },
          {
            value: "createNew",
            label: getString("settings-templates-v2-mode-create-new"),
          },
        ],
        action.writeMode,
        (val) => {
          action.writeMode =
            val === "append" || val === "createNew" ? val : "overwrite";
          this.saveImmediately();
        },
        this.doc,
      );

      const tagsInput = createInput(
        `act-note-tags-final-${idx}`,
        "text",
        (action.noteTags || []).join(", "),
        getString("settings-templates-v2-action-note-tags-placeholder"),
        this.doc,
      );
      tagsInput.addEventListener("input", () => {
        action.noteTags = parseCommaList(tagsInput.value);
        this.scheduleDebouncedSave();
      });

      const noteField = (label: string, input: HTMLInputElement) =>
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(this.doc, "label", {
              className: "ai-tpl-v2-field__label",
              textContent: label,
              attributes: { for: input.id },
            }),
            input,
          ],
        });

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-note-grid",
          children: [
            this.createPill(
              getString("settings-templates-v2-action-note-pill"),
              "info",
            ),
            noteField(
              getString("settings-templates-v2-action-note-title-label"),
              titleInput,
            ),
            modeSelect,
            noteField(
              getString("settings-templates-v2-action-note-tags-label"),
              tagsInput,
            ),
            makeDeleteBtn(),
          ],
        }),
      );
      card.appendChild(
        this.renderTitleTemplateVariableRow(
          draft,
          titleInput,
          NOTE_TITLE_TEMPLATE_CHIPS,
          (val) => {
            action.titleTemplate = val;
            this.saveImmediately();
          },
        ),
      );

      const hasChapterLoop = draft.steps.some((s) => s.mode === "chapter_loop");
      if (hasChapterLoop || action.enableSlotResume) {
        const slotToggle = createToggleSwitch({
          id: `setting-act-note-slot-final-${idx}`,
          checked: Boolean(action.enableSlotResume),
          doc: this.doc,
          onChange: (checked) => {
            action.enableSlotResume = checked;
            this.saveImmediately();
          },
        });
        card.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-v2-slot-resume-short",
                ),
              }),
              slotToggle,
            ],
          }),
        );
      }

      if (draft.steps.length > 1 || action.contentSource === "step") {
        const stepSelect = createSelect(
          `act-note-step-final-${idx}`,
          buildStepSelectOptions(action.stepId, false),
          action.stepId || stepOptions[0]?.value || "",
          (val) => {
            action.stepId = val;
            this.saveImmediately();
          },
          this.doc,
        );
        stepSelect.hidden = action.contentSource !== "step";

        const srcSelect = createSelect(
          `act-note-src-final-${idx}`,
          [
            {
              value: "merged",
              label: getString("settings-templates-source-merged"),
            },
            {
              value: "step",
              label: getString("settings-templates-source-step"),
            },
          ],
          action.contentSource,
          (val) => {
            action.contentSource = val === "step" ? "step" : "merged";
            if (
              action.contentSource === "step" &&
              !action.stepId &&
              stepOptions.length > 0
            ) {
              action.stepId = stepOptions[0].value;
              stepSelect.setValue(action.stepId);
            }
            stepSelect.hidden = action.contentSource !== "step";
            this.saveImmediately();
          },
          this.doc,
        );

        card.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-action-content-source",
                ),
              }),
              createHtmlElement(this.doc, "div", {
                className: "ai-tpl-v2-action-inline-left",
                children: [srcSelect, stepSelect],
              }),
            ],
          }),
        );
      }
    } else if (action.type === "addTags") {
      const sourceSelect = createSelect(
        `act-tag-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val;
          this.saveImmediately();
        },
        this.doc,
      );
      const allowCreateToggle = createToggleSwitch({
        id: `setting-act-tag-create-final-${idx}`,
        checked: action.allowCreateNew,
        label: getString("settings-templates-action-allow-create-tag"),
        doc: this.doc,
        onChange: (checked) => {
          action.allowCreateNew = checked;
          this.saveImmediately();
        },
      });

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-inline-row",
          children: [
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [
                this.createPill(
                  getString("settings-templates-v2-action-tags-pill"),
                  "indigo",
                ),
                sourceSelect,
                allowCreateToggle,
              ],
            }),
            makeDeleteBtn(),
          ],
        }),
      );

      const exInput = createInput(
        `act-tag-ex-final-${idx}`,
        "text",
        (action.excludeTagPrefixes || []).join(", "),
        "AI-",
        this.doc,
      );
      exInput.addEventListener("input", () => {
        action.excludeTagPrefixes = parseCommaList(exInput.value);
        this.scheduleDebouncedSave();
      });

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-more",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-action-more"),
              content: createFormGroup(
                getString("settings-templates-skip-ignore-prefixes"),
                exInput,
                undefined,
                this.doc,
              ),
              expanded: this.expandedActionMoreKeys.has(moreKey),
              doc: this.doc,
              onToggle: (open) => {
                if (open) this.expandedActionMoreKeys.add(moreKey);
                else this.expandedActionMoreKeys.delete(moreKey);
              },
            }).root,
          ],
        }),
      );
    } else if (action.type === "assignCollections") {
      const sourceSelect = createSelect(
        `act-col-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val;
          this.saveImmediately();
        },
        this.doc,
      );
      const allowMultipleToggle = createToggleSwitch({
        id: `setting-act-col-multi-final-${idx}`,
        checked: action.allowMultiple,
        label: getString("settings-templates-action-allow-multiple"),
        doc: this.doc,
        onChange: (checked) => {
          action.allowMultiple = checked;
          this.saveImmediately();
        },
      });

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-inline-row",
          children: [
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [
                this.createPill(
                  getString("settings-templates-v2-action-collections-pill"),
                  "indigo",
                ),
                sourceSelect,
                allowMultipleToggle,
              ],
            }),
            makeDeleteBtn(),
          ],
        }),
      );

      const moreBody = createHtmlElement(this.doc, "div", {});
      moreBody.appendChild(
        createFormGroup(
          getString("settings-templates-action-scope-collections"),
          this.createCollectionMultiPicker(
            action.scopeCollectionIds || [],
            (ids) => {
              action.scopeCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );
      moreBody.appendChild(
        createFormGroup(
          getString("settings-templates-action-exclude-collections"),
          this.createCollectionMultiPicker(
            action.excludedCollectionIds || [],
            (ids) => {
              action.excludedCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );

      const createSubWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-conditional-wrap",
      });
      createSubWrap.hidden = !action.allowCreateSubcollection;
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-create-parents"),
          this.createCollectionMultiPicker([], () => {}, {
            allowRootNull: true,
            selectedNullableIds: action.createUnderParentIds || [],
            onChangeNullable: (ids) => {
              action.createUnderParentIds = ids;
            },
          }),
          undefined,
          this.doc,
        ),
      );

      const depthInput = createInput(
        `act-col-depth-final-${idx}`,
        "number",
        String(action.maxNewDepth || 1),
        "1",
        this.doc,
      );
      depthInput.min = "1";
      depthInput.addEventListener("input", () => {
        const n = parseInt(depthInput.value, 10);
        action.maxNewDepth = Number.isFinite(n) && n >= 1 ? n : 1;
        this.scheduleDebouncedSave();
      });
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-max-depth"),
          depthInput,
          undefined,
          this.doc,
        ),
      );

      moreBody.appendChild(
        createToggleSwitch({
          id: `setting-act-col-create-sub-final-${idx}`,
          checked: action.allowCreateSubcollection,
          label: getString("settings-templates-action-allow-create-sub"),
          doc: this.doc,
          onChange: (checked) => {
            action.allowCreateSubcollection = checked;
            createSubWrap.hidden = !checked;
            this.saveImmediately();
          },
        }),
      );
      moreBody.appendChild(createSubWrap);

      moreBody.appendChild(
        createFormGroup(
          getString("settings-templates-action-remove-sources"),
          this.createCollectionMultiPicker(
            action.removeFromSourceCollectionIds || [],
            (ids) => {
              action.removeFromSourceCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-more",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-action-more"),
              content: moreBody,
              expanded: this.expandedActionMoreKeys.has(moreKey),
              doc: this.doc,
              onToggle: (open) => {
                if (open) this.expandedActionMoreKeys.add(moreKey);
                else this.expandedActionMoreKeys.delete(moreKey);
              },
            }).root,
          ],
        }),
      );
    } else if (action.type === "writeField") {
      this.renderWriteFieldActionCard(
        card,
        draft,
        action,
        idx,
        stepOptions,
        buildStepSelectOptions,
        makeDeleteBtn,
      );
    }

    return card;
  }

  private renderWriteFieldActionCard(
    card: HTMLElement,
    draft: ProcessingTemplate,
    action: WriteFieldAction,
    idx: number,
    stepOptions: Array<{ value: string; label: string }>,
    buildStepSelectOptions: (
      currentStepId: string | undefined,
      allowEmpty: boolean,
    ) => Array<{ value: string; label: string }>,
    makeDeleteBtn: () => HTMLButtonElement,
  ): void {
    const currentMode: WriteFieldActionMode =
      action.mode === "json" ? "json" : "text";
    const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";

    const modeSwitch = createSegmentedControl<WriteFieldActionMode>({
      ariaLabel: getString("settings-templates-v2-writefield-mode-aria"),
      value: currentMode,
      options: [
        {
          value: "text",
          label: getString("settings-templates-v2-writefield-mode-text"),
        },
        {
          value: "json",
          label: getString("settings-templates-v2-writefield-mode-json"),
        },
      ],
      doc: this.doc,
      onChange: (nextMode) => {
        action.mode = nextMode;
        if (nextMode === "json") {
          if (!Array.isArray(action.mappings) || action.mappings.length === 0) {
            action.mappings = [
              {
                jsonKey: "",
                targetType: "extraKey",
                fieldName: "",
                writeMode: "overwrite",
              },
            ];
          }
          if (!action.sourceStepId?.trim() && lastStepId) {
            action.sourceStepId = lastStepId;
          }
        }
        this.saveImmediately();
        this.render();
      },
    });
    modeSwitch.element.classList.add("ai-tpl-v2-wf-mode-switch");

    card.appendChild(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-action-inline-row ai-tpl-v2-wf-header",
        children: [
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-v2-action-inline-left",
            children: [
              this.createPill(
                getString("settings-templates-v2-action-field-pill"),
                "default",
              ),
              modeSwitch.element,
            ],
          }),
          makeDeleteBtn(),
        ],
      }),
    );

    if (currentMode === "json") {
      if (!Array.isArray(action.mappings)) {
        action.mappings = [];
      }

      const sourceStepSelect = createSelect(
        `act-fld-source-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val || "";
          delete action.stepId;
          this.saveImmediately();
        },
        this.doc,
      );

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-subrow ai-tpl-v2-wf-source-row",
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-v2-writefield-source-step",
              ),
            }),
            sourceStepSelect,
          ],
        }),
      );

      const table = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-mapping-table",
      });

      const tableHeader = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-v2-mapping-head",
        children: [
          createHtmlElement(this.doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-json-key",
            ),
          }),
          createHtmlElement(this.doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-target-type",
            ),
          }),
          createHtmlElement(this.doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-target-field",
            ),
          }),
          createHtmlElement(this.doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-write-mode",
            ),
          }),
          createHtmlElement(this.doc, "span"),
        ],
      });
      table.appendChild(tableHeader);

      const mappings = action.mappings;
      mappings.forEach((mapping: WriteFieldMapping, mIdx: number) => {
        const jsonKeyInput = createInput(
          `act-fld-map-key-${idx}-${mIdx}`,
          "text",
          mapping.jsonKey,
          "Summary",
          this.doc,
        );
        jsonKeyInput.addEventListener("input", () => {
          mapping.jsonKey = jsonKeyInput.value;
          this.scheduleDebouncedSave();
        });

        const targetSelect = createSelect(
          `act-fld-map-target-${idx}-${mIdx}`,
          [
            {
              value: "standardField",
              label: getString("settings-templates-target-standard-field"),
            },
            {
              value: "extraKey",
              label: getString("settings-templates-target-extra-key"),
            },
          ],
          mapping.targetType,
          (val) => {
            const nextType = val === "extraKey" ? "extraKey" : "standardField";
            mapping.targetType = nextType;
            if (
              nextType === "standardField" &&
              !listStandardFieldOptions().some(
                (opt) => opt.name === mapping.fieldName,
              )
            ) {
              mapping.fieldName = "";
            }
            this.saveImmediately();
            this.render();
          },
          this.doc,
        );

        const fieldPickerEl =
          mapping.targetType === "standardField"
            ? this.createStandardFieldSinglePicker(
                mapping.fieldName,
                (val) => {
                  mapping.fieldName = val;
                  this.saveImmediately();
                },
                `act-fld-map-name-${idx}-${mIdx}`,
              )
            : this.createExtraKeySinglePicker(
                mapping.fieldName,
                (val) => {
                  mapping.fieldName = val;
                  this.scheduleDebouncedSave();
                },
                () => this.saveImmediately(),
                `act-fld-map-name-${idx}-${mIdx}`,
                () => draft.inputs.extraKeys,
              );

        const writeModeSelect = createSelect(
          `act-fld-map-mode-${idx}-${mIdx}`,
          [
            {
              value: "overwrite",
              label: getString("settings-templates-v2-mode-overwrite"),
            },
            {
              value: "append",
              label: getString("settings-templates-v2-mode-append"),
            },
          ],
          mapping.writeMode,
          (val) => {
            mapping.writeMode = val === "append" ? "append" : "overwrite";
            this.saveImmediately();
          },
          this.doc,
        );

        const deleteRowBtn = createButton({
          icon: "trash",
          iconOnly: true,
          label: getString("settings-templates-v2-mapping-delete"),
          variant: "subtle",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            mappings.splice(mIdx, 1);
            this.saveImmediately();
            this.render();
          },
        });

        table.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-v2-mapping-row",
            children: [
              jsonKeyInput,
              targetSelect,
              fieldPickerEl,
              writeModeSelect,
              deleteRowBtn,
            ],
          }),
        );
      });

      const addMappingBtn = createButton({
        label: getString("settings-templates-v2-mapping-add"),
        variant: "secondary",
        size: "sm",
        className: "ai-tpl-v2-mapping-add-btn",
        doc: this.doc,
        onClick: () => {
          mappings.push({
            jsonKey: "",
            targetType: "extraKey",
            fieldName: "",
            writeMode: "overwrite",
          });
          this.saveImmediately();
          this.render();
        },
      });

      card.append(
        table,
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-mapping-footer",
          children: [addMappingBtn],
        }),
      );
      return;
    }

    // Plain text single-target mode
    const targetSelect = createSelect(
      `act-fld-target-final-${idx}`,
      [
        {
          value: "standardField",
          label: getString("settings-templates-target-standard-field"),
        },
        {
          value: "extraKey",
          label: getString("settings-templates-target-extra-key"),
        },
      ],
      action.targetType,
      (val) => {
        const nextType = val === "extraKey" ? "extraKey" : "standardField";
        action.targetType = nextType;
        if (
          nextType === "standardField" &&
          !listStandardFieldOptions().some(
            (opt) => opt.name === action.fieldName,
          )
        ) {
          action.fieldName = "";
        }
        this.saveImmediately();
        this.render();
      },
      this.doc,
    );

    const targetPickerEl =
      action.targetType === "standardField"
        ? this.createStandardFieldSinglePicker(
            action.fieldName,
            (val) => {
              action.fieldName = val;
              this.saveImmediately();
            },
            `act-fld-name-final-${idx}`,
          )
        : this.createExtraKeySinglePicker(
            action.fieldName,
            (val) => {
              action.fieldName = val;
              this.scheduleDebouncedSave();
            },
            () => this.saveImmediately(),
            `act-fld-name-final-${idx}`,
            () => draft.inputs.extraKeys,
          );

    const modeSelect = createSelect(
      `act-fld-mode-final-${idx}`,
      [
        {
          value: "overwrite",
          label: getString("settings-templates-v2-mode-overwrite"),
        },
        {
          value: "append",
          label: getString("settings-templates-v2-mode-append"),
        },
      ],
      action.writeMode,
      (val) => {
        action.writeMode = val === "append" ? "append" : "overwrite";
        this.saveImmediately();
      },
      this.doc,
    );

    card.appendChild(
      createHtmlElement(this.doc, "div", {
        className:
          "ai-tpl-v2-action-field-grid ai-tpl-v2-action-field-grid--text",
        children: [targetSelect, targetPickerEl, modeSelect],
      }),
    );

    if (draft.steps.length > 1 || action.contentSource === "step") {
      const stepSelect = createSelect(
        `act-fld-step-final-${idx}`,
        buildStepSelectOptions(action.stepId, false),
        action.stepId || stepOptions[0]?.value || "",
        (val) => {
          action.stepId = val;
          this.saveImmediately();
        },
        this.doc,
      );
      stepSelect.hidden = action.contentSource !== "step";

      const srcSelect = createSelect(
        `act-fld-src-final-${idx}`,
        [
          {
            value: "merged",
            label: getString("settings-templates-source-merged"),
          },
          {
            value: "step",
            label: getString("settings-templates-source-step"),
          },
        ],
        action.contentSource,
        (val) => {
          action.contentSource = val === "step" ? "step" : "merged";
          if (
            action.contentSource === "step" &&
            !action.stepId &&
            stepOptions.length > 0
          ) {
            action.stepId = stepOptions[0].value;
            stepSelect.setValue(action.stepId);
          }
          stepSelect.hidden = action.contentSource !== "step";
          this.saveImmediately();
        },
        this.doc,
      );

      card.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-v2-action-subrow",
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-action-content-source",
              ),
            }),
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [srcSelect, stepSelect],
            }),
          ],
        }),
      );
    }
  }

  /* =====================================================================
   * Shared helpers: Field & Extra lazy pickers, floating panel
   * ===================================================================== */

  private getUserLibraryId(): number | null {
    try {
      const zoteroRef = (
        globalThis as {
          Zotero?: { Libraries?: { userLibraryID?: number } };
        }
      ).Zotero;
      const id = zoteroRef?.Libraries?.userLibraryID;
      return typeof id === "number" && Number.isFinite(id) ? id : null;
    } catch {
      return null;
    }
  }

  private notifyExtraKeyListeners(): void {
    for (const listener of Array.from(this.extraKeyListeners)) {
      try {
        listener();
      } catch {
        // Ignore stale listener errors
      }
    }
  }

  private async ensureLibraryExtraKeysLoaded(
    forceRefresh = false,
  ): Promise<ExtraKeyOption[]> {
    const libraryID = this.getUserLibraryId();
    if (libraryID === null) {
      this.extraKeyLoadRequestId++;
      this.extraKeyLoadPromise = null;
      this.extraKeyOptionsCache = [];
      this.extraKeyLoading = false;
      this.extraKeyLoadError = false;
      this.notifyExtraKeyListeners();
      return [];
    }

    if (!forceRefresh && this.extraKeyOptionsCache !== null) {
      return this.extraKeyOptionsCache;
    }
    if (!forceRefresh && this.extraKeyLoadPromise) {
      return this.extraKeyLoadPromise;
    }

    if (forceRefresh) {
      clearLibraryExtraKeysCache(libraryID);
    }

    const requestId = ++this.extraKeyLoadRequestId;
    this.extraKeyLoading = true;
    this.extraKeyLoadError = false;
    this.notifyExtraKeyListeners();

    const task = listLibraryExtraKeys(libraryID, { forceRefresh })
      .then((options) => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return this.extraKeyOptionsCache || [];
        }
        this.extraKeyOptionsCache = Array.isArray(options) ? options : [];
        this.extraKeyLoadError = false;
        return this.extraKeyOptionsCache;
      })
      .catch(() => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return this.extraKeyOptionsCache || [];
        }
        this.extraKeyLoadError = true;
        return this.extraKeyOptionsCache || [];
      })
      .finally(() => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return;
        }
        if (this.extraKeyLoadPromise === task) {
          this.extraKeyLoadPromise = null;
        }
        this.extraKeyLoading = false;
        this.notifyExtraKeyListeners();
      });

    this.extraKeyLoadPromise = task;
    return task;
  }

  private getOrCreatePortal(anchor: HTMLElement): HTMLElement | null {
    const body = this.doc.body;
    if (!body) return null;

    let portal = this.doc.getElementById(FLOAT_PORTAL_ID) as HTMLElement | null;
    if (!portal) {
      portal = createHtmlElement(this.doc, "div", {
        id: FLOAT_PORTAL_ID,
        className: `ai-select-portal ${THEME_ROOT_CLASS}`,
      });
      body.appendChild(portal);
    } else if (portal.parentNode !== body) {
      body.appendChild(portal);
    }

    const scopedRoot = anchor.closest?.(
      `.${THEME_ROOT_CLASS}`,
    ) as HTMLElement | null;
    if (scopedRoot) {
      portal.classList.toggle(
        THEME_DARK_CLASS,
        scopedRoot.classList.contains(THEME_DARK_CLASS),
      );
    } else {
      applyThemeToElement(portal, this.doc.defaultView || undefined);
    }
    return portal;
  }

  private closeActiveFloatingPanel(): void {
    const closer = this.activeFloatingClose;
    this.activeFloatingClose = null;
    if (closer) closer();
  }

  private openFloatingPanel(
    anchor: HTMLElement,
    content: HTMLElement,
    options?: {
      minWidth?: number;
      maxWidth?: number;
      matchAnchorWidth?: boolean;
      className?: string;
      ariaTarget?: HTMLElement;
      focusTarget?: HTMLElement;
      onClose?: () => void;
    },
  ): () => void {
    this.closeActiveFloatingPanel();

    const ariaTarget = options?.ariaTarget ?? anchor;
    const focusTarget = options?.focusTarget ?? ariaTarget;
    const win = this.doc.defaultView || null;
    const panel = createHtmlElement(this.doc, "div", {
      className: options?.className
        ? `ai-tpl-float-panel ${options.className}`
        : "ai-tpl-float-panel",
      attributes: { role: "dialog" },
      children: [content],
    });

    let closed = false;
    const detach = () => {
      this.doc.removeEventListener("mousedown", onOutsideClick, true);
      this.doc.removeEventListener("keydown", onKeyDown, true);
      this.doc.removeEventListener("scroll", onScroll, true);
      win?.removeEventListener?.("resize", onResize);
    };

    const close = () => {
      if (closed) return;
      closed = true;
      if (this.activeFloatingClose === close) {
        this.activeFloatingClose = null;
      }
      detach();
      ariaTarget.setAttribute("aria-expanded", "false");
      if (panel.parentNode) {
        panel.parentNode.removeChild(panel);
      }
      options?.onClose?.();
    };

    const onOutsideClick = (e: Event) => {
      if (closed) return;
      if (!anchor.isConnected) {
        close();
        return;
      }
      const target = e.target as Node | null;
      if (target && (panel.contains(target) || anchor.contains(target))) {
        return;
      }
      close();
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (closed) return;
      if (!anchor.isConnected) {
        close();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        focusTarget.focus?.();
      }
    };

    const onScroll = (e: Event) => {
      if (closed) return;
      if (!anchor.isConnected) {
        close();
        return;
      }
      const target = e.target as Node | null;
      if (target && (target === panel || panel.contains(target))) {
        return;
      }
      close();
    };

    const onResize = () => {
      if (closed) return;
      if (!anchor.isConnected) {
        close();
        return;
      }
      close();
    };

    const portal = this.getOrCreatePortal(anchor);
    if (portal) {
      portal.appendChild(panel);
    } else {
      (this.doc.body || this.doc.documentElement)?.appendChild(panel);
    }

    const rect = anchor.getBoundingClientRect?.();
    if (rect) {
      const viewportW =
        win?.innerWidth || this.doc.documentElement?.clientWidth || 1024;
      const viewportH =
        win?.innerHeight || this.doc.documentElement?.clientHeight || 768;
      const minW = options?.minWidth ?? 240;
      const maxW = options?.maxWidth ?? 380;
      const width = options?.matchAnchorWidth
        ? Math.min(maxW, Math.max(minW, rect.width))
        : Math.min(maxW, Math.max(minW, 280));
      panel.style.width = `${Math.round(width)}px`;

      let left = rect.left;
      if (left + width > viewportW - 8) {
        left = Math.max(8, viewportW - width - 8);
      }
      if (left < 8) left = 8;

      const gap = 5;
      const spaceBelow = viewportH - rect.bottom - gap - 8;
      const spaceAbove = rect.top - gap - 8;
      const flip = spaceBelow < 220 && spaceAbove > spaceBelow;
      if (flip) {
        panel.style.top = "auto";
        panel.style.bottom = `${Math.round(viewportH - rect.top + gap)}px`;
        panel.style.maxHeight = `${Math.max(120, Math.min(340, spaceAbove))}px`;
      } else {
        panel.style.bottom = "auto";
        panel.style.top = `${Math.round(rect.bottom + gap)}px`;
        panel.style.maxHeight = `${Math.max(120, Math.min(340, spaceBelow))}px`;
      }
      panel.style.left = `${Math.round(left)}px`;
    }

    ariaTarget.setAttribute("aria-expanded", "true");
    this.activeFloatingClose = close;
    this.doc.addEventListener("mousedown", onOutsideClick, true);
    this.doc.addEventListener("keydown", onKeyDown, true);
    this.doc.addEventListener("scroll", onScroll, true);
    if (win && typeof win.addEventListener === "function") {
      win.addEventListener("resize", onResize);
    }

    return close;
  }

  private ensureInputsInclude(
    draft: ProcessingTemplate,
    patch: {
      metadataAndAbstract?: boolean;
      itemTags?: boolean;
      existingNotes?: boolean;
      libraryAllTags?: boolean;
      libraryAllCollections?: boolean;
      itemFields?: string[];
      extraKeys?: string[];
    },
    options?: { skipSave?: boolean },
  ): boolean {
    let changed = false;
    let customFieldsChanged = false;

    if (patch.metadataAndAbstract && !draft.inputs.metadataAndAbstract) {
      draft.inputs.metadataAndAbstract = true;
      this.metadataChipEl?.setChecked(true, false);
      changed = true;
    }

    if (patch.itemTags && !draft.inputs.itemTags) {
      draft.inputs.itemTags = true;
      this.itemTagsChipEl?.setChecked(true, false);
      changed = true;
    }

    if (patch.existingNotes && !draft.inputs.existingNotes?.enabled) {
      if (!draft.inputs.existingNotes) {
        draft.inputs.existingNotes = {
          enabled: true,
          titlePattern: "",
          matchMode: "template",
          maxChars: 12000,
        };
      } else {
        draft.inputs.existingNotes.enabled = true;
      }
      this.existingNotesChipEl?.setChecked(true, false);
      if (this.existingNotesRowEl) {
        this.existingNotesRowEl.hidden = false;
      }
      changed = true;
    }

    let taxonomyChanged = false;
    if (patch.libraryAllTags && !draft.inputs.libraryAllTags) {
      draft.inputs.libraryAllTags = true;
      if (this.libraryAllTagsCbEl) {
        this.libraryAllTagsCbEl.checked = true;
      }
      taxonomyChanged = true;
      changed = true;
    }
    if (patch.libraryAllCollections && !draft.inputs.libraryAllCollections) {
      draft.inputs.libraryAllCollections = true;
      if (this.libraryAllCollectionsCbEl) {
        this.libraryAllCollectionsCbEl.checked = true;
      }
      taxonomyChanged = true;
      changed = true;
    }
    if (taxonomyChanged) {
      this.taxonomyChipEl?.setChecked(true, false);
      if (this.taxonomySubRowEl) {
        this.taxonomySubRowEl.hidden = false;
      }
    }

    for (const rawField of patch.itemFields || []) {
      const name = rawField.trim();
      if (!name || draft.inputs.itemFields.includes(name)) continue;
      draft.inputs.itemFields.push(name);
      customFieldsChanged = true;
      changed = true;
    }

    const existingExtraLower = new Set(
      draft.inputs.extraKeys.map((k) => k.trim().toLowerCase()),
    );
    for (const rawKey of patch.extraKeys || []) {
      const key = rawKey.trim();
      const lower = key.toLowerCase();
      if (!key || existingExtraLower.has(lower)) continue;
      existingExtraLower.add(lower);
      draft.inputs.extraKeys.push(key);
      customFieldsChanged = true;
      changed = true;
    }

    if (customFieldsChanged) {
      this.customFieldsExpanded = true;
      this.customFieldsChipEl?.setChecked(true, false);
      if (this.customFieldsSubRowEl) {
        this.customFieldsSubRowEl.hidden = false;
      }
      this.refreshCustomFieldsContent?.();
      this.refreshAllStepVarsRows();
    } else if (changed) {
      this.refreshAllStepWarnings();
    }

    if (changed && !options?.skipSave) {
      this.saveImmediately();
    }
    return changed;
  }

  private refreshAllStepWarnings(): void {
    for (const refresher of this.stepVarsRefreshers.values()) {
      refresher.refreshWarning();
    }
  }

  private refreshDownstreamStepVarsRows(stepIdx: number): void {
    const draft = this.draft;
    if (!draft) return;
    for (let i = stepIdx + 1; i < draft.steps.length; i++) {
      const targetStepId = draft.steps[i].id;
      if (!this.expandedVarsStepIds.has(targetStepId)) continue;
      this.stepVarsRefreshers.get(targetStepId)?.refreshChips();
    }
  }

  private refreshAllStepVarsRows(): void {
    for (const refresher of this.stepVarsRefreshers.values()) {
      refresher.refreshChipsAndWarning();
    }
  }

  private createStandardFieldMultiPicker(
    initialSelected: string[],
    onChange: (next: string[]) => void,
  ): { element: HTMLElement; sync: (next: string[]) => void } {
    let selected = [...initialSelected];
    let query = "";
    const options = listStandardFieldOptions();
    const optionMap = new Map<string, StandardFieldOption>();
    for (const opt of options) {
      optionMap.set(opt.name, opt);
    }

    const picker = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker ai-tpl-field-picker",
    });

    const countPill = this.createPill(
      getString("settings-templates-v2-field-selected-count", {
        args: { count: 0 },
      }),
      "default",
    );

    const clearBtn = createButton({
      label: getString("settings-templates-v2-field-clear"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        selected = [];
        renderChips();
        renderList();
        onChange([]);
      },
    });

    const searchHandle = createSearchInput({
      id: "setting-tpl-item-fields-search",
      placeholder: getString("settings-templates-v2-field-search-placeholder"),
      doc: this.doc,
      onInput: (val) => {
        query = val;
        renderList();
      },
    });

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker__header",
      children: [
        searchHandle.container,
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-col-picker__meta",
          children: [countPill, clearBtn],
        }),
      ],
    });

    const chipsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-chips",
    });
    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-list ai-tpl-field-list",
    });

    const toggleField = (name: string, checked: boolean) => {
      const next = new Set(selected);
      if (checked) next.add(name);
      else next.delete(name);
      selected = Array.from(next);
      renderChips();
      renderList();
      onChange([...selected]);
    };

    const renderChips = () => {
      countPill.textContent = getString(
        "settings-templates-v2-field-selected-count",
        { args: { count: selected.length } },
      );
      countPill.className =
        selected.length > 0 ? "ai-pill ai-pill--info" : "ai-pill";
      clearBtn.disabled = selected.length === 0;
      chipsWrap.textContent = "";
      chipsWrap.hidden = selected.length === 0;

      for (const name of selected) {
        const opt = optionMap.get(name);
        const labelText = opt ? formatStandardFieldLabel(opt) : name;
        const removeBtn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-v2-field-remove-chip", {
            args: { name: labelText },
          }),
          attributes: {
            type: "button",
            "aria-label": getString("settings-templates-v2-field-remove-chip", {
              args: { name: labelText },
            }),
          },
          children: [
            createIcon("x", { size: 11, strokeWidth: 2, doc: this.doc }),
          ],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleField(name, false);
        });
        chipsWrap.appendChild(
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-chip",
            title: labelText,
            attributes: { "data-field-name": name },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-col-chip__label",
                textContent: labelText,
              }),
              removeBtn,
            ],
          }),
        );
      }
    };

    const renderList = () => {
      listWrap.textContent = "";
      const selectedSet = new Set(selected);
      const mergedOptions: StandardFieldOption[] = [...options];
      for (const name of selected) {
        if (!optionMap.has(name)) {
          mergedOptions.push({ name, label: name });
        }
      }

      let rendered = 0;
      for (const opt of mergedOptions) {
        if (!matchesSearchQuery(query, opt.label, opt.name)) continue;
        rendered += 1;
        const displayLabel = formatStandardFieldLabel(opt);
        const row = createHtmlElement(this.doc, "label", {
          className: "ai-tpl-col-item",
          title: displayLabel,
          attributes: { "data-field-name": opt.name },
        });
        const cb = createHtmlElement(this.doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = selectedSet.has(opt.name);
        cb.addEventListener("change", () => toggleField(opt.name, cb.checked));
        row.append(
          cb,
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-item__label",
            textContent: displayLabel,
          }),
        );
        listWrap.appendChild(row);
      }

      if (rendered === 0) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-field-no-match"),
          }),
        );
      }
    };

    picker.append(header, chipsWrap, listWrap);
    renderChips();
    renderList();

    return {
      element: picker,
      sync: (next: string[]) => {
        selected = [...next];
        renderChips();
        renderList();
      },
    };
  }

  private createStandardFieldSinglePicker(
    initialValue: string,
    onChange: (next: string) => void,
    idSuffix: string,
  ): HTMLElement {
    let currentValue = initialValue.trim();
    const options = listStandardFieldOptions();
    const optionMap = new Map<string, StandardFieldOption>();
    for (const opt of options) {
      optionMap.set(opt.name, opt);
    }

    const wrap = createHtmlElement(this.doc, "div", {
      id: `setting-${idSuffix}`,
      className: "ai-select ai-tpl-field-single-picker",
      attributes: { "data-value": currentValue },
    });

    const getDisplayLabel = (val: string): string => {
      if (!val) {
        return getString("settings-templates-v2-field-picker-placeholder");
      }
      const opt = optionMap.get(val);
      return opt ? formatStandardFieldLabel(opt) : val;
    };

    const valueEl = createHtmlElement(this.doc, "span", {
      className: currentValue
        ? "ai-select__value"
        : "ai-select__value is-placeholder",
      textContent: getDisplayLabel(currentValue),
    });

    const trigger = createHtmlElement(this.doc, "button", {
      className: "ai-select__trigger custom-select-display",
      attributes: {
        type: "button",
        role: "combobox",
        "aria-haspopup": "dialog",
        "aria-expanded": "false",
      },
      children: [
        valueEl,
        createHtmlElement(this.doc, "span", {
          className: "ai-select__chevron",
          attributes: { "aria-hidden": "true" },
          children: [createIcon("chevron-down", { size: 14, doc: this.doc })],
        }),
      ],
    });

    const syncTrigger = () => {
      wrap.setAttribute("data-value", currentValue);
      valueEl.textContent = getDisplayLabel(currentValue);
      valueEl.classList.toggle("is-placeholder", !currentValue);
    };

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (trigger.getAttribute("aria-expanded") === "true") {
        this.closeActiveFloatingPanel();
        return;
      }

      let query = "";
      const panelBody = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker",
      });
      const listWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker__list",
      });

      const closePanel = this.openFloatingPanel(trigger, panelBody, {
        minWidth: 230,
        maxWidth: 340,
        matchAnchorWidth: true,
      });

      const renderList = () => {
        listWrap.textContent = "";
        const mergedOptions = [...options];
        if (currentValue && !optionMap.has(currentValue)) {
          mergedOptions.unshift({ name: currentValue, label: currentValue });
        }

        let rendered = 0;
        for (const opt of mergedOptions) {
          if (!matchesSearchQuery(query, opt.label, opt.name)) continue;
          rendered += 1;
          const displayLabel = formatStandardFieldLabel(opt);
          const isSelected = opt.name === currentValue;
          const rowBtn = createHtmlElement(this.doc, "button", {
            className: isSelected
              ? "ai-tpl-float-picker__option is-selected"
              : "ai-tpl-float-picker__option",
            attributes: {
              type: "button",
              "data-value": opt.name,
              "aria-selected": isSelected ? "true" : "false",
            },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-float-picker__label",
                textContent: displayLabel,
              }),
              isSelected
                ? createHtmlElement(this.doc, "span", {
                    className: "ai-tpl-float-picker__check",
                    attributes: { "aria-hidden": "true" },
                    children: [
                      createIcon("check", {
                        size: 13,
                        strokeWidth: 2,
                        doc: this.doc,
                      }),
                    ],
                  })
                : null,
            ],
          });
          rowBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            currentValue = opt.name;
            syncTrigger();
            closePanel();
            onChange(currentValue);
          });
          listWrap.appendChild(rowBtn);
        }

        if (rendered === 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-field-no-match"),
            }),
          );
        }
      };

      const searchHandle = createSearchInput({
        placeholder: getString(
          "settings-templates-v2-field-search-placeholder",
        ),
        doc: this.doc,
        onInput: (val) => {
          query = val;
          renderList();
        },
      });

      panelBody.append(searchHandle.container, listWrap);
      renderList();
      searchHandle.input.focus?.();
    });

    wrap.appendChild(trigger);
    return wrap;
  }

  private createExtraKeyMultiPicker(
    initialSelected: string[],
    onChange: (next: string[]) => void,
  ): { element: HTMLElement; sync: (next: string[]) => void } {
    let selected = [...initialSelected];
    let query = "";

    const picker = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker ai-tpl-extra-picker",
    });

    const customInput = createInput(
      "tpl-extra-keys-input",
      "text",
      "",
      getString("settings-templates-v2-extra-input-placeholder"),
      this.doc,
    );
    customInput.classList.add("ai-tpl-extra-picker__input");

    const addCustomKey = () => {
      const key = customInput.value.trim();
      if (!key) return;
      customInput.value = "";
      const lower = key.toLowerCase();
      if (!selected.some((item) => item.toLowerCase() === lower)) {
        selected = [...selected, key];
        renderChips();
        renderCandidates();
        onChange([...selected]);
      }
    };

    customInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addCustomKey();
      }
    });

    const addBtn = createButton({
      label: getString("settings-templates-v2-extra-add-btn"),
      variant: "secondary",
      size: "sm",
      doc: this.doc,
      onClick: addCustomKey,
    });

    const candidatePanel = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-extra-picker__panel",
    });
    candidatePanel.hidden = !this.extraKeyMultiPanelExpanded;

    const browseBtn = createButton({
      label: getString(
        this.extraKeyMultiPanelExpanded
          ? "settings-templates-v2-extra-browse-close"
          : "settings-templates-v2-extra-browse-open",
      ),
      variant: "subtle",
      size: "sm",
      className: "ai-tpl-extra-picker__browse-btn",
      doc: this.doc,
      onClick: () => {
        this.extraKeyMultiPanelExpanded = !this.extraKeyMultiPanelExpanded;
        candidatePanel.hidden = !this.extraKeyMultiPanelExpanded;
        const labelSpan = browseBtn.querySelector("span") || browseBtn;
        labelSpan.textContent = getString(
          this.extraKeyMultiPanelExpanded
            ? "settings-templates-v2-extra-browse-close"
            : "settings-templates-v2-extra-browse-open",
        );
        if (this.extraKeyMultiPanelExpanded) {
          void this.ensureLibraryExtraKeysLoaded(false);
          renderCandidates();
        }
      },
    });

    const inputRow = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-extra-picker__add-row",
      children: [customInput, addBtn, browseBtn],
    });

    const chipsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-chips",
    });

    const searchHandle = createSearchInput({
      placeholder: getString("settings-templates-v2-extra-search-placeholder"),
      doc: this.doc,
      onInput: (val) => {
        query = val;
        renderCandidates();
      },
    });

    const refreshBtn = createButton({
      label: getString("settings-templates-v2-extra-refresh"),
      icon: "refresh",
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.ensureLibraryExtraKeysLoaded(true);
      },
    });

    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-list ai-tpl-field-list",
    });

    candidatePanel.append(
      createHtmlElement(this.doc, "div", {
        className: "ai-tpl-col-picker__header",
        children: [searchHandle.container, refreshBtn],
      }),
      listWrap,
    );

    const toggleKey = (key: string, checked: boolean) => {
      const lower = key.toLowerCase();
      if (checked) {
        if (!selected.some((item) => item.toLowerCase() === lower)) {
          selected = [...selected, key];
        }
      } else {
        selected = selected.filter((item) => item.toLowerCase() !== lower);
      }
      renderChips();
      renderCandidates();
      onChange([...selected]);
    };

    const renderChips = () => {
      chipsWrap.textContent = "";
      chipsWrap.hidden = selected.length === 0;
      for (const key of selected) {
        const removeBtn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-v2-field-remove-chip", {
            args: { name: key },
          }),
          attributes: {
            type: "button",
            "aria-label": getString("settings-templates-v2-field-remove-chip", {
              args: { name: key },
            }),
          },
          children: [
            createIcon("x", { size: 11, strokeWidth: 2, doc: this.doc }),
          ],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleKey(key, false);
        });
        chipsWrap.appendChild(
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-chip",
            title: key,
            attributes: { "data-extra-key": key },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-col-chip__label",
                textContent: key,
              }),
              removeBtn,
            ],
          }),
        );
      }
    };

    const renderCandidates = () => {
      listWrap.textContent = "";
      if (this.extraKeyLoading) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-loading"),
          }),
        );
        return;
      }

      if (this.extraKeyLoadError) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
            textContent: getString("settings-templates-v2-extra-error"),
          }),
        );
      }

      const { others } = mergeExtraKeyCandidates(
        this.extraKeyOptionsCache || [],
        selected,
      );
      const selectedLower = new Set(selected.map((k) => k.toLowerCase()));

      if (others.length === 0) {
        if (!this.extraKeyLoadError) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-extra-empty"),
            }),
          );
        }
        return;
      }

      let rendered = 0;
      for (const entry of others) {
        if (!matchesSearchQuery(query, entry.key)) continue;
        rendered += 1;
        const row = createHtmlElement(this.doc, "label", {
          className: "ai-tpl-col-item",
          title:
            entry.count > 0
              ? getString("settings-templates-v2-extra-count-title", {
                  args: { count: entry.count },
                })
              : entry.key,
          attributes: { "data-extra-key": entry.key },
        });
        const cb = createHtmlElement(this.doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = selectedLower.has(entry.key.toLowerCase());
        cb.addEventListener("change", () => toggleKey(entry.key, cb.checked));

        row.append(
          cb,
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-item__label",
            textContent: entry.key,
          }),
        );
        if (entry.count > 0) {
          row.appendChild(
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-extra-picker__count",
              textContent: `· ${entry.count}`,
            }),
          );
        }
        listWrap.appendChild(row);
      }

      if (rendered === 0) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-no-match"),
          }),
        );
      }
    };

    const listener = () => {
      if (!candidatePanel.hidden) {
        renderCandidates();
      }
    };
    this.extraKeyListeners.add(listener);

    picker.append(inputRow, chipsWrap, candidatePanel);
    renderChips();
    if (this.extraKeyMultiPanelExpanded) {
      renderCandidates();
    }

    return {
      element: picker,
      sync: (next: string[]) => {
        selected = [...next];
        renderChips();
        if (!candidatePanel.hidden) {
          renderCandidates();
        }
      },
    };
  }

  private createExtraKeySinglePicker(
    initialValue: string,
    onInput: (next: string) => void,
    onCommit: () => void,
    idSuffix: string,
    getPinnedKeys: () => string[],
  ): HTMLElement {
    const wrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-extra-combo",
    });

    const input = createInput(
      idSuffix,
      "text",
      initialValue,
      "Summary / Method",
      this.doc,
    );
    input.classList.add("ai-tpl-extra-combo__input");
    input.addEventListener("input", () => {
      onInput(input.value);
    });

    const toggleBtn = createButton({
      icon: "chevron-down",
      iconOnly: true,
      label: getString("settings-templates-v2-extra-picker-toggle"),
      variant: "secondary",
      size: "sm",
      className: "ai-tpl-extra-combo__trigger",
      doc: this.doc,
    });
    toggleBtn.setAttribute("aria-haspopup", "dialog");
    toggleBtn.setAttribute("aria-expanded", "false");

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (toggleBtn.getAttribute("aria-expanded") === "true") {
        this.closeActiveFloatingPanel();
        return;
      }

      let query = "";
      const panelBody = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker",
      });
      const listWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker__list",
      });

      const refreshBtn = createButton({
        label: getString("settings-templates-v2-extra-refresh"),
        icon: "refresh",
        variant: "subtle",
        size: "sm",
        doc: this.doc,
        onClick: () => {
          void this.ensureLibraryExtraKeysLoaded(true);
        },
      });

      const searchHandle = createSearchInput({
        placeholder: getString(
          "settings-templates-v2-extra-search-placeholder",
        ),
        doc: this.doc,
        onInput: (val) => {
          query = val;
          renderList();
        },
      });

      const header = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-col-picker__header",
        children: [searchHandle.container, refreshBtn],
      });

      const renderOptionBtn = (entry: ExtraKeyOption, isPinned: boolean) => {
        const currentLower = input.value.trim().toLowerCase();
        const isSelected = currentLower === entry.key.toLowerCase();
        const classes = ["ai-tpl-float-picker__option"];
        if (isSelected) classes.push("is-selected");
        if (isPinned) classes.push("is-pinned");
        const btn = createHtmlElement(this.doc, "button", {
          className: classes.join(" "),
          title:
            entry.count > 0
              ? getString("settings-templates-v2-extra-count-title", {
                  args: { count: entry.count },
                })
              : entry.key,
          attributes: {
            type: "button",
            "data-extra-key": entry.key,
          },
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-float-picker__label",
              textContent: entry.key,
            }),
            entry.count > 0
              ? createHtmlElement(this.doc, "span", {
                  className: "ai-tpl-extra-picker__count",
                  textContent: `· ${entry.count}`,
                })
              : null,
          ],
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          input.value = entry.key;
          closePanel();
          onInput(entry.key);
          onCommit();
        });
        return btn;
      };

      const renderList = () => {
        listWrap.textContent = "";
        if (this.extraKeyLoading) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-extra-loading"),
            }),
          );
          return;
        }
        if (this.extraKeyLoadError) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
              textContent: getString("settings-templates-v2-extra-error"),
            }),
          );
        }

        const configured = input.value.trim() ? [input.value.trim()] : [];
        const { pinned, others } = mergeExtraKeyCandidates(
          this.extraKeyOptionsCache || [],
          configured,
          getPinnedKeys(),
        );
        const filteredPinned = pinned.filter((entry) =>
          matchesSearchQuery(query, entry.key),
        );
        const filteredOthers = others.filter((entry) =>
          matchesSearchQuery(query, entry.key),
        );

        if (filteredPinned.length === 0 && filteredOthers.length === 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString(
                pinned.length === 0 && others.length === 0
                  ? "settings-templates-v2-extra-empty"
                  : "settings-templates-v2-extra-no-match",
              ),
            }),
          );
          return;
        }

        if (filteredPinned.length > 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-float-picker__group-label",
              textContent: getString(
                "settings-templates-v2-extra-group-pinned",
              ),
            }),
          );
          filteredPinned.forEach((entry) =>
            listWrap.appendChild(renderOptionBtn(entry, true)),
          );
        }
        if (filteredOthers.length > 0) {
          if (filteredPinned.length > 0) {
            listWrap.appendChild(
              createHtmlElement(this.doc, "div", {
                className: "ai-tpl-float-picker__group-label",
                textContent: getString(
                  "settings-templates-v2-extra-group-library",
                ),
              }),
            );
          }
          filteredOthers.forEach((entry) =>
            listWrap.appendChild(renderOptionBtn(entry, false)),
          );
        }
      };

      const listener = () => renderList();
      this.extraKeyListeners.add(listener);

      const closePanel = this.openFloatingPanel(wrap, panelBody, {
        minWidth: 230,
        maxWidth: 340,
        matchAnchorWidth: true,
        ariaTarget: toggleBtn,
        focusTarget: toggleBtn,
        onClose: () => {
          this.extraKeyListeners.delete(listener);
        },
      });

      panelBody.append(header, listWrap);
      void this.ensureLibraryExtraKeysLoaded(false);
      renderList();
      searchHandle.input.focus?.();
    });

    wrap.append(input, toggleBtn);
    return wrap;
  }

  private openFieldInsertPanel(
    anchor: HTMLElement,
    draft: ProcessingTemplate,
    textarea: HTMLTextAreaElement,
    onInserted: (nextValue: string) => void,
  ): void {
    if (anchor.getAttribute("aria-expanded") === "true") {
      this.closeActiveFloatingPanel();
      return;
    }

    let query = "";
    const standardOptions = listStandardFieldOptions();
    const fieldLabelMap = buildStandardFieldLabelMap(standardOptions);
    const panelBody = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-float-picker ai-tpl-insert-panel",
    });

    const searchHandle = createSearchInput({
      placeholder: getString("settings-templates-v2-field-search-placeholder"),
      doc: this.doc,
      onInput: (val) => {
        query = val;
        renderContent();
      },
    });

    const customExtraInput = createInput(
      "tpl-insert-custom-extra",
      "text",
      "",
      getString("settings-templates-v2-extra-input-placeholder"),
      this.doc,
    );
    customExtraInput.classList.add("ai-tpl-extra-picker__input");

    const insertExtraKey = (rawKey: string) => {
      const key = rawKey.trim();
      if (!key) return;
      closePanel();
      this.ensureInputsInclude(draft, { extraKeys: [key] }, { skipSave: true });
      insertTextAtCursor(textarea, `{{extra.${key}}}`, onInserted);
    };

    customExtraInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        insertExtraKey(customExtraInput.value);
      }
    });

    const customExtraBtn = createButton({
      label: getString("settings-templates-v2-vars-insert-btn"),
      variant: "secondary",
      size: "sm",
      doc: this.doc,
      onClick: () => insertExtraKey(customExtraInput.value),
    });

    const refreshBtn = createButton({
      label: getString("settings-templates-v2-extra-refresh"),
      icon: "refresh",
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.ensureLibraryExtraKeysLoaded(true);
      },
    });

    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-float-picker__list ai-tpl-insert-panel__list",
    });
    const fieldsListWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-insert-panel__fields-list",
    });
    const extraHeader = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-float-picker__group-header",
      children: [
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-float-picker__group-label",
          textContent: getString("settings-templates-v2-vars-group-extra"),
        }),
        refreshBtn,
      ],
    });
    const customExtraRow = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-insert-panel__custom-extra",
      children: [customExtraInput, customExtraBtn],
    });
    const extraListWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-insert-panel__extra-list",
    });
    listWrap.append(fieldsListWrap, extraHeader, customExtraRow, extraListWrap);

    const renderContent = () => {
      fieldsListWrap.textContent = "";
      extraListWrap.textContent = "";

      // Group 1: Standard fields
      const matchedFields = standardOptions.filter((opt) =>
        matchesSearchQuery(query, opt.label, opt.name, opt.shortVariable),
      );
      if (matchedFields.length > 0) {
        fieldsListWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-float-picker__group-label",
            textContent: getString("settings-templates-v2-vars-group-fields"),
          }),
        );
        for (const opt of matchedFields) {
          const shortVar = getShortVariableForField(opt.name);
          const token = shortVar ? `{{${shortVar}}}` : `{{field.${opt.name}}}`;
          const displayLabel = formatStandardFieldLabel(opt);
          const btn = createHtmlElement(this.doc, "button", {
            className: "ai-tpl-float-picker__option",
            title: resolveVariableTooltip(token, {
              steps: draft.steps,
              fieldLabelMap,
            }),
            attributes: {
              type: "button",
              "data-insert-field": opt.name,
              "data-insert-token": token,
            },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-float-picker__label",
                textContent: displayLabel,
              }),
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-float-picker__token",
                textContent: token,
              }),
            ],
          });
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            closePanel();
            const enabledMetadata =
              METADATA_DEPENDENT_FIELDS.has(opt.name) &&
              !draft.inputs.metadataAndAbstract;
            if (!shortVar || enabledMetadata) {
              this.ensureInputsInclude(
                draft,
                {
                  itemFields: shortVar ? undefined : [opt.name],
                  metadataAndAbstract: enabledMetadata,
                },
                { skipSave: true },
              );
            }
            insertTextAtCursor(textarea, token, onInserted);
          });
          fieldsListWrap.appendChild(btn);
        }
      }

      // Group 2: Extra keys
      if (this.extraKeyLoading) {
        extraListWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-loading"),
          }),
        );
        return;
      }

      if (this.extraKeyLoadError) {
        extraListWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
            textContent: getString("settings-templates-v2-extra-error"),
          }),
        );
      }

      const { pinned, others } = mergeExtraKeyCandidates(
        this.extraKeyOptionsCache || [],
        [],
        draft.inputs.extraKeys,
      );
      const extraCandidates = [...pinned, ...others].filter((entry) =>
        matchesSearchQuery(query, entry.key),
      );

      for (const entry of extraCandidates) {
        const token = `{{extra.${entry.key}}}`;
        const btn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-float-picker__option",
          title: resolveVariableTooltip(token, {
            steps: draft.steps,
            fieldLabelMap,
          }),
          attributes: {
            type: "button",
            "data-insert-extra": entry.key,
            "data-insert-token": token,
          },
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-float-picker__label",
              textContent:
                entry.count > 0 ? `${entry.key} · ${entry.count}` : entry.key,
            }),
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-float-picker__token",
              textContent: token,
            }),
          ],
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          insertExtraKey(entry.key);
        });
        extraListWrap.appendChild(btn);
      }

      if (extraCandidates.length === 0 && !this.extraKeyLoadError) {
        extraListWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString(
              pinned.length === 0 && others.length === 0
                ? "settings-templates-v2-extra-empty"
                : "settings-templates-v2-extra-no-match",
            ),
          }),
        );
      }
    };

    const listener = () => renderContent();
    this.extraKeyListeners.add(listener);

    const closePanel = this.openFloatingPanel(anchor, panelBody, {
      minWidth: 320,
      maxWidth: 420,
      onClose: () => {
        this.extraKeyListeners.delete(listener);
      },
    });

    panelBody.append(searchHandle.container, listWrap);
    void this.ensureLibraryExtraKeysLoaded(false);
    renderContent();
    searchHandle.input.focus?.();
  }

  /* =====================================================================
   * Shared helpers: Collection multi-picker & Export JSON modal
   * ===================================================================== */

  private createCollectionMultiPicker(
    selectedIds: number[],
    onChange: (nextIds: number[]) => void,
    options?: {
      allowRootNull?: boolean;
      selectedNullableIds?: Array<number | null>;
      onChangeNullable?: (next: Array<number | null>) => void;
    },
  ): HTMLElement {
    const picker = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker",
    });

    const isNullable = Boolean(
      options?.allowRootNull && options.onChangeNullable,
    );
    const getSelectedSet = (): Set<number | null> =>
      new Set<number | null>(
        isNullable ? options!.selectedNullableIds || [] : selectedIds,
      );

    let searchQuery = "";
    const nodeMap = new Map<number, CollectionNode>();
    for (const node of this.collectionNodes) {
      nodeMap.set(node.id, node);
    }

    const countPill = this.createPill(
      getString("settings-templates-collection-selected-count", {
        args: { count: 0 },
      }),
      "default",
    );

    const clearBtn = createButton({
      label: getString("settings-templates-collection-clear"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        if (isNullable) {
          options!.onChangeNullable!([]);
        } else {
          onChange([]);
        }
        selectedIds = [];
        if (options?.selectedNullableIds) {
          options.selectedNullableIds = [];
        }
        this.saveImmediately();
        renderChips();
        renderList();
      },
    });

    const searchHandle = createSearchInput({
      placeholder: getString(
        "settings-templates-collection-search-placeholder",
      ),
      doc: this.doc,
      onInput: (val) => {
        searchQuery = val.trim().toLowerCase();
        renderList();
      },
    });

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker__header",
      children: [
        searchHandle.container,
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-col-picker__meta",
          children: [countPill, clearBtn],
        }),
      ],
    });

    const chipsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-chips",
    });
    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-list",
    });

    const applyToggle = (id: number | null, checked: boolean) => {
      const next = getSelectedSet();
      if (checked) next.add(id);
      else next.delete(id);

      if (isNullable) {
        const arr = Array.from(next);
        options!.selectedNullableIds = arr;
        options!.onChangeNullable!(arr);
      } else {
        const arr = Array.from(next).filter(
          (item): item is number => typeof item === "number",
        );
        selectedIds = arr;
        onChange(arr);
      }
      this.saveImmediately();
      renderChips();
      renderList();
    };

    const renderChips = () => {
      const current = Array.from(getSelectedSet());
      countPill.textContent = getString(
        "settings-templates-collection-selected-count",
        { args: { count: current.length } },
      );
      countPill.className =
        current.length > 0 ? "ai-pill ai-pill--info" : "ai-pill";
      clearBtn.disabled = current.length === 0;

      chipsWrap.textContent = "";
      chipsWrap.hidden = current.length === 0;

      for (const id of current) {
        const labelText =
          id === null
            ? getString("settings-templates-root-collection")
            : nodeMap.get(id)?.path || `#${id}`;

        const removeBtn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-collection-remove-chip", {
            args: { name: labelText },
          }),
          attributes: {
            type: "button",
            "aria-label": getString(
              "settings-templates-collection-remove-chip",
              { args: { name: labelText } },
            ),
          },
          children: [
            createIcon("x", { size: 11, strokeWidth: 2, doc: this.doc }),
          ],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          applyToggle(id, false);
        });

        chipsWrap.appendChild(
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-chip",
            title: labelText,
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-col-chip__label",
                textContent: labelText,
              }),
              removeBtn,
            ],
          }),
        );
      }
    };

    const createItemRow = (
      labelText: string,
      checked: boolean,
      onToggle: (nextChecked: boolean) => void,
    ): HTMLElement => {
      const row = createHtmlElement(this.doc, "label", {
        className: "ai-tpl-col-item",
        title: labelText,
      });
      const cb = createHtmlElement(this.doc, "input", {
        attributes: { type: "checkbox" },
      });
      cb.checked = checked;
      cb.addEventListener("change", () => onToggle(cb.checked));
      row.append(
        cb,
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-col-item__label",
          textContent: labelText,
        }),
      );
      return row;
    };

    const renderList = () => {
      listWrap.textContent = "";
      const current = getSelectedSet();
      let renderedCount = 0;

      if (isNullable) {
        const rootLabel = getString("settings-templates-root-collection");
        if (!searchQuery || rootLabel.toLowerCase().includes(searchQuery)) {
          renderedCount += 1;
          listWrap.appendChild(
            createItemRow(rootLabel, current.has(null), (checked) =>
              applyToggle(null, checked),
            ),
          );
        }
      }

      if (this.collectionNodes.length === 0) {
        if (renderedCount === 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-no-collections"),
            }),
          );
        }
        return;
      }

      for (const node of this.collectionNodes) {
        if (searchQuery && !node.path.toLowerCase().includes(searchQuery)) {
          continue;
        }
        renderedCount += 1;
        listWrap.appendChild(
          createItemRow(node.path, current.has(node.id), (checked) =>
            applyToggle(node.id, checked),
          ),
        );
      }

      if (renderedCount === 0) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-collection-no-match"),
          }),
        );
      }
    };

    picker.append(header, chipsWrap, listWrap);
    renderChips();
    renderList();
    return picker;
  }

  private async copyJsonText(
    jsonText: string,
    textarea: HTMLTextAreaElement,
  ): Promise<boolean> {
    try {
      if (Zotero.Utilities?.Internal?.copyTextToClipboard) {
        Zotero.Utilities.Internal.copyTextToClipboard(jsonText);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      const nav = this.doc.defaultView?.navigator || navigator;
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(jsonText);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      textarea.focus();
      textarea.select();
      return Boolean(this.doc.execCommand?.("copy"));
    } catch {
      return false;
    }
  }

  private async saveJsonFile(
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
        const parentWin = this.doc.defaultView || Zotero.getMainWindow();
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
        "[TemplatesSettingsPage] 原生文件保存失败，尝试回退下载:",
        error,
      );
    }

    const win = this.doc.defaultView as (Window & typeof globalThis) | null;
    const BlobCtor = win?.Blob || globalThis.Blob;
    const URLApi = win?.URL || globalThis.URL;
    if (!BlobCtor || !URLApi?.createObjectURL) {
      return "failed";
    }
    const blob = new BlobCtor([json], {
      type: "application/json;charset=utf-8",
    });
    const url = URLApi.createObjectURL(blob);
    const link = createHtmlElement(this.doc, "a", {
      attributes: {
        href: url,
        download: filename,
      },
      styles: { display: "none" },
    });
    const host = this.doc.body || this.doc.documentElement;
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

  private openJsonModal(
    title: string,
    jsonText: string,
    filename: string,
  ): void {
    const body = createHtmlElement(this.doc, "div", {
      className: "ai-json-modal-body",
    });

    const textarea = createHtmlElement(this.doc, "textarea", {
      id: "setting-template-json-export",
      className: "ai-textarea ai-json-textarea",
      attributes: { readonly: "true", spellcheck: "false" },
    });
    textarea.value = jsonText;

    const statusEl = createHtmlElement(this.doc, "div", {
      className: "ai-json-status",
      attributes: { role: "status" },
    });

    const downloadBtn = createButton({
      label: getString("settings-templates-export-download"),
      icon: "download",
      variant: "primary",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.saveJsonFile(jsonText, filename, title).then((outcome) => {
          if (outcome === "saved") {
            statusEl.className = "ai-json-status ai-json-status--ok";
            statusEl.textContent = getString(
              "settings-templates-export-downloaded",
            );
          } else if (outcome === "failed") {
            statusEl.className = "ai-json-status ai-json-status--error";
            statusEl.textContent = getString(
              "settings-data-export-save-failed",
            );
          }
        });
      },
    });

    const copyBtn = createButton({
      label: getString("settings-templates-copy-json"),
      icon: "copy",
      variant: "secondary",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.copyJsonText(jsonText, textarea).then((ok) => {
          statusEl.className = ok
            ? "ai-json-status ai-json-status--ok"
            : "ai-json-status ai-json-status--error";
          statusEl.textContent = ok
            ? getString("settings-templates-json-copied")
            : getString("settings-templates-export-copy-failed");
        });
      },
    });

    body.append(
      createHtmlElement(this.doc, "div", {
        className: "ai-json-modal-toolbar",
        children: [downloadBtn, copyBtn],
      }),
      textarea,
      statusEl,
    );

    const closeBtn = createButton({
      label: getString("settings-data-close"),
      variant: "secondary",
      doc: this.doc,
    });

    const handle = openModalSheet({
      title,
      body,
      footer: [closeBtn],
      width: "680px",
      doc: this.doc,
    });

    closeBtn.addEventListener("click", () => handle.close());
  }
}
