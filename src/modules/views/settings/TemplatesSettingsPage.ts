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
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import {
  cloneProcessingTemplate,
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
  type ExtraKeyOption,
} from "../../templates/itemFieldService";
import {
  getTemplateNoteTag,
  type ProcessingTemplate,
  type TemplateAction,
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
  createDisclosure,
  createFormGroup,
  createInput,
  createPopoverMenu,
  createSaveIndicator,
  createSegmentedControl,
  createSelect,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type PopoverMenuItem,
  type SaveIndicatorHandle,
} from "../ui/components";
import {
  applyThemeToElement,
  createHtmlElement,
  THEME_DARK_CLASS,
  THEME_ROOT_CLASS,
} from "../ui/theme";
import { TemplateStandardFieldPickers } from "./TemplateStandardFieldPickers";
import { renderTitleTemplateVariableRow } from "./TemplateVariables";
import {
  TemplateExtraState,
  createExtraFieldPickers,
  type TemplateExtraFieldPickers,
  type EnsureInputsInclude,
} from "./TemplateExtraFieldPickers";
import {
  type TemplateEditorContext,
  createCollectionMultiPicker,
  createPill,
  parseCommaList,
} from "./TemplateEditorControls";
import { renderInputCard, TemplateInputState } from "./TemplateInputEditor";
import {
  renderAnalyzeCard,
  TemplateAnalysisState,
  type GenerationOverrideKey,
  validateGenerationOverride,
} from "./TemplateAnalysisEditor";

const TEMPLATES_CHANGED_EVENT = "zotero-aiuto:templates-changed";
const AUTOSAVE_DEBOUNCE_MS = 450;

const NOTE_TITLE_TEMPLATE_CHIPS: string[] = [
  "{{title}}",
  "{{shortTitle}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{date}}",
  "{{templateName}}",
];

const FLOAT_PORTAL_ID = "zotero-aiuto-select-portal";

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

async function notifyTemplateMenusChanged(): Promise<void> {
  try {
    const { refreshTemplateContextMenus } = await import("../../../hooks");
    refreshTemplateContextMenus();
  } catch (error) {
    ztoolkit.log("[TemplatesSettingsPage] 刷新右键菜单失败:", error);
  }
}

export class TemplatesSettingsPage {
  private readonly extraFieldPickers: TemplateExtraFieldPickers;
  private readonly standardFieldPickers: TemplateStandardFieldPickers;
  private readonly extra = new TemplateExtraState();
  private readonly input = new TemplateInputState();
  private readonly analysis = new TemplateAnalysisState();
  private container: HTMLElement;
  private readonly doc: Document;
  private selectedTemplateId: string | null = null;
  private draft: ProcessingTemplate | null = null;
  private lastSavedName = "";
  private collectionNodes: CollectionNode[] = [];

  // UI-only transient disclosure states
  private expandedActionMoreKeys = new Set<string>();

  // Lazy-loaded library Extra keys cache (never scanned on initial render)
  private extraKeyLoadPromise: Promise<ExtraKeyOption[]> | null = null;
  private extraKeyLoadRequestId = 0;
  private activeFloatingClose: (() => void) | null = null;

  // Live DOM handles for targeted in-place updates (preserve focus during typing)
  private saveIndicator: SaveIndicatorHandle | null = null;
  private stepsBadgeEl: HTMLElement | null = null;
  private nameErrorEl: HTMLElement | null = null;
  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPersist = false;
  private hasValidationError = false;

  constructor(container: HTMLElement) {
    this.container = container;
    this.doc = container.ownerDocument || Zotero.getMainWindow().document;
    this.extraFieldPickers = createExtraFieldPickers({
      doc: this.doc,
      state: this.extra,
      ensureInputsInclude: this.ensureInputsInclude,
      ensureLibraryExtraKeysLoaded:
        this.ensureLibraryExtraKeysLoaded.bind(this),
      closeActiveFloatingPanel: this.closeActiveFloatingPanel.bind(this),
      openFloatingPanel: this.openFloatingPanel.bind(this),
    });
    this.standardFieldPickers = new TemplateStandardFieldPickers(
      this.doc,
      () => this.closeActiveFloatingPanel(),
      (anchor, content, options) =>
        this.openFloatingPanel(anchor, content, options),
    );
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
    this.input.skipEditorExpanded = false;
    this.analysis.advancedExpanded = false;
    this.input.customFieldsExpanded = false;
    this.extra.extraKeyMultiPanelExpanded = false;
    this.analysis.expandedVarsStepIds.clear();
    this.analysis.expandedStepMoreIds.clear();
    this.analysis.expandedPlanPrefStepIds.clear();
    this.analysis.touchedPlanPrefStepIds.clear();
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
    this.extra.extraKeyListeners.clear();
    this.saveIndicator = null;
    this.stepsBadgeEl = null;
    this.nameErrorEl = null;
    this.input.existingNotesErrorEl = null;
    this.input.skipErrorEls.clear();
    this.analysis.promptErrorEls.clear();
    this.analysis.generationErrorEls.clear();
    this.analysis.advancedBarHandle = null;
    this.input.skipSummaryBtnEl = null;
    this.input.metadataChipEl = null;
    this.input.itemTagsChipEl = null;
    this.input.existingNotesChipEl = null;
    this.input.existingNotesRowEl = null;
    this.input.taxonomyChipEl = null;
    this.input.taxonomySubRowEl = null;
    this.input.libraryAllTagsCbEl = null;
    this.input.libraryAllCollectionsCbEl = null;
    this.input.customFieldsChipEl = null;
    this.input.customFieldsSubRowEl = null;
    this.input.refreshCustomFieldsContent = null;
    this.analysis.stepVarsRefreshers.clear();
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

  private reportInvalidOverride(
    errEl: HTMLElement,
    validationMsg: string,
  ): void {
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
        this.input.existingNotesErrorEl,
        regexErr
          ? getString("settings-templates-v2-error-invalid-regex", {
              args: { message: regexErr },
            })
          : null,
      );
      if (regexErr) valid = false;
    } else {
      this.setInlineError(this.input.existingNotesErrorEl, null);
    }

    draft.skipRules.conditions.forEach((cond, idx) => {
      const errEl = this.input.skipErrorEls.get(idx);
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
      const promptErrEl = this.analysis.promptErrorEls.get(step.id);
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
        const errEl = this.analysis.generationErrorEls.get(key);
        if (val !== undefined) {
          const msg = validateGenerationOverride(key, val);
          this.setInlineError(errEl, msg);
          if (msg) valid = false;
        } else {
          this.setInlineError(errEl, null);
        }
      }
    } else {
      for (const errEl of this.analysis.generationErrorEls.values()) {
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
    if (this.analysis.advancedBarHandle) {
      this.analysis.advancedBarHandle.setSummary(
        this.buildAdvancedSummary(this.draft),
      );
    }
    if (this.input.skipSummaryBtnEl) {
      this.input.skipSummaryBtnEl.textContent = this.formatSkipSummaryText(
        this.draft,
      );
      this.input.skipSummaryBtnEl.classList.toggle(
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

  private editorContext(): TemplateEditorContext {
    return {
      doc: this.doc,
      saveImmediately: this.saveImmediately.bind(this),
      scheduleDebouncedSave: this.scheduleDebouncedSave.bind(this),
    };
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
    page.appendChild(
      renderInputCard(
        {
          ...this.editorContext(),
          state: this.input,
          collectionNodes: this.collectionNodes,
          standardFieldPickers: this.standardFieldPickers,
          extraFieldPickers: this.extraFieldPickers,
          formatSkipSummaryText: this.formatSkipSummaryText.bind(this),
          refreshAllStepVarsRows: this.refreshAllStepVarsRows.bind(this),
          refreshAllStepWarnings: this.refreshAllStepWarnings.bind(this),
          updateDynamicSummaries: this.updateDynamicSummaries.bind(this),
          validateAndDisplayErrors: this.validateAndDisplayErrors.bind(this),
        },
        draft,
      ),
    );
    page.appendChild(
      renderAnalyzeCard(
        {
          ...this.editorContext(),
          state: this.analysis,
          extraFieldPickers: this.extraFieldPickers,
          ensureInputsInclude: this.ensureInputsInclude,
          render: this.render.bind(this),
          buildAdvancedSummary: this.buildAdvancedSummary.bind(this),
          refreshDownstreamStepVarsRows:
            this.refreshDownstreamStepVarsRows.bind(this),
          setInlineError: this.setInlineError.bind(this),
          reportInvalidOverride: this.reportInvalidOverride.bind(this),
          validateAndDisplayErrors: this.validateAndDisplayErrors.bind(this),
        },
        draft,
      ),
    );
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
        createPill(
          this.doc,
          getString("settings-templates-badge-builtin"),
          "info",
        ),
      );
    }

    if (draft.steps.length > 1) {
      this.stepsBadgeEl = createPill(
        this.doc,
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
            createPill(this.doc, "3", "info", "ai-tpl-v2-card__num"),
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
            createPill(
              this.doc,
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
        renderTitleTemplateVariableRow(
          this.doc,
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
                createPill(
                  this.doc,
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
                createPill(
                  this.doc,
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
          createCollectionMultiPicker(
            { ...this.editorContext(), collectionNodes: this.collectionNodes },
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
          createCollectionMultiPicker(
            { ...this.editorContext(), collectionNodes: this.collectionNodes },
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
          createCollectionMultiPicker(
            { ...this.editorContext(), collectionNodes: this.collectionNodes },
            [],
            () => {},
            {
              allowRootNull: true,
              selectedNullableIds: action.createUnderParentIds || [],
              onChangeNullable: (ids) => {
                action.createUnderParentIds = ids;
              },
            },
          ),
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
          createCollectionMultiPicker(
            { ...this.editorContext(), collectionNodes: this.collectionNodes },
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
              createPill(
                this.doc,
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
            ? this.standardFieldPickers.createStandardFieldSinglePicker(
                mapping.fieldName,
                (val) => {
                  mapping.fieldName = val;
                  this.saveImmediately();
                },
                `act-fld-map-name-${idx}-${mIdx}`,
              )
            : this.extraFieldPickers.createExtraKeySinglePicker(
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
        ? this.standardFieldPickers.createStandardFieldSinglePicker(
            action.fieldName,
            (val) => {
              action.fieldName = val;
              this.saveImmediately();
            },
            `act-fld-name-final-${idx}`,
          )
        : this.extraFieldPickers.createExtraKeySinglePicker(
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
    for (const listener of Array.from(this.extra.extraKeyListeners)) {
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
      this.extra.extraKeyOptionsCache = [];
      this.extra.extraKeyLoading = false;
      this.extra.extraKeyLoadError = false;
      this.notifyExtraKeyListeners();
      return [];
    }

    if (!forceRefresh && this.extra.extraKeyOptionsCache !== null) {
      return this.extra.extraKeyOptionsCache;
    }
    if (!forceRefresh && this.extraKeyLoadPromise) {
      return this.extraKeyLoadPromise;
    }

    if (forceRefresh) {
      clearLibraryExtraKeysCache(libraryID);
    }

    const requestId = ++this.extraKeyLoadRequestId;
    this.extra.extraKeyLoading = true;
    this.extra.extraKeyLoadError = false;
    this.notifyExtraKeyListeners();

    const task = listLibraryExtraKeys(libraryID, { forceRefresh })
      .then((options) => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return this.extra.extraKeyOptionsCache || [];
        }
        this.extra.extraKeyOptionsCache = Array.isArray(options) ? options : [];
        this.extra.extraKeyLoadError = false;
        return this.extra.extraKeyOptionsCache;
      })
      .catch(() => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return this.extra.extraKeyOptionsCache || [];
        }
        this.extra.extraKeyLoadError = true;
        return this.extra.extraKeyOptionsCache || [];
      })
      .finally(() => {
        if (this.extraKeyLoadRequestId !== requestId) {
          return;
        }
        if (this.extraKeyLoadPromise === task) {
          this.extraKeyLoadPromise = null;
        }
        this.extra.extraKeyLoading = false;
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

  private readonly ensureInputsInclude: EnsureInputsInclude = (
    draft,
    patch,
    options,
  ) => {
    let changed = false;
    let customFieldsChanged = false;

    if (patch.metadataAndAbstract && !draft.inputs.metadataAndAbstract) {
      draft.inputs.metadataAndAbstract = true;
      this.input.metadataChipEl?.setChecked(true, false);
      changed = true;
    }

    if (patch.itemTags && !draft.inputs.itemTags) {
      draft.inputs.itemTags = true;
      this.input.itemTagsChipEl?.setChecked(true, false);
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
      this.input.existingNotesChipEl?.setChecked(true, false);
      if (this.input.existingNotesRowEl) {
        this.input.existingNotesRowEl.hidden = false;
      }
      changed = true;
    }

    let taxonomyChanged = false;
    if (patch.libraryAllTags && !draft.inputs.libraryAllTags) {
      draft.inputs.libraryAllTags = true;
      if (this.input.libraryAllTagsCbEl) {
        this.input.libraryAllTagsCbEl.checked = true;
      }
      taxonomyChanged = true;
      changed = true;
    }
    if (patch.libraryAllCollections && !draft.inputs.libraryAllCollections) {
      draft.inputs.libraryAllCollections = true;
      if (this.input.libraryAllCollectionsCbEl) {
        this.input.libraryAllCollectionsCbEl.checked = true;
      }
      taxonomyChanged = true;
      changed = true;
    }
    if (taxonomyChanged) {
      this.input.taxonomyChipEl?.setChecked(true, false);
      if (this.input.taxonomySubRowEl) {
        this.input.taxonomySubRowEl.hidden = false;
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
      this.input.customFieldsExpanded = true;
      this.input.customFieldsChipEl?.setChecked(true, false);
      if (this.input.customFieldsSubRowEl) {
        this.input.customFieldsSubRowEl.hidden = false;
      }
      this.input.refreshCustomFieldsContent?.();
      this.refreshAllStepVarsRows();
    } else if (changed) {
      this.refreshAllStepWarnings();
    }

    if (changed && !options?.skipSave) {
      this.saveImmediately();
    }
    return changed;
  };

  private refreshAllStepWarnings(): void {
    for (const refresher of this.analysis.stepVarsRefreshers.values()) {
      refresher.refreshWarning();
    }
  }

  private refreshDownstreamStepVarsRows(stepIdx: number): void {
    const draft = this.draft;
    if (!draft) return;
    for (let i = stepIdx + 1; i < draft.steps.length; i++) {
      const targetStepId = draft.steps[i].id;
      if (!this.analysis.expandedVarsStepIds.has(targetStepId)) continue;
      this.analysis.stepVarsRefreshers.get(targetStepId)?.refreshChips();
    }
  }

  private refreshAllStepVarsRows(): void {
    for (const refresher of this.analysis.stepVarsRefreshers.values()) {
      refresher.refreshChipsAndWarning();
    }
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
