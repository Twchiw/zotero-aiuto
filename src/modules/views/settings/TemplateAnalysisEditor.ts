import { getString } from "../../../utils/locale";
import { getPref } from "../../../utils/prefs";
import { LLMEndpointManager, type LLMEndpoint } from "../../llmEndpointManager";
import { DEFAULT_DEEP_READ_CHAPTER_PROMPT } from "../../templates/builtinTemplates";
import {
  type ProcessingTemplate,
  type TemplateAction,
  type TemplateChapterConfig,
  type TemplateStep,
} from "../../templates/types";
import {
  createButton,
  createCollapsedAdvancedBar,
  createDisclosure,
  createFormGroup,
  createInput,
  createSelect,
  createTextarea,
  createToggleSwitch,
  type CollapsedAdvancedBarHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";
import {
  getShortVariableForField,
  buildStandardFieldLabelMap,
  resolveVariableTooltip,
  insertTextAtCursor,
  renderTitleTemplateVariableRow,
} from "./TemplateVariables";
import {
  type TemplateExtraFieldPickers,
  type EnsureInputsInclude,
} from "./TemplateExtraFieldPickers";
import {
  type TemplateEditorContext,
  createPill,
} from "./TemplateEditorControls";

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

const BLANK_TEMPLATE_DEFAULT_PROMPT = "{{title}}\n\n{{abstract}}";

const EXTRA_VARIABLE_CHIPS: string[] = [
  "{{citationKey}}",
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

function readNumericPrefString(
  key: "temperature" | "maxTokens" | "topP",
  fallback: string,
): string {
  const raw = getPref(key);
  if (raw === undefined || raw === null) return fallback;
  const str = String(raw).trim();
  return str === "" ? fallback : str;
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

export type GenerationOverrideKey = "temperature" | "maxOutputTokens" | "topP";

export function validateGenerationOverride(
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

export class TemplateAnalysisState {
  advancedExpanded = false;
  expandedVarsStepIds = new Set<string>();
  expandedStepMoreIds = new Set<string>();
  expandedPlanPrefStepIds = new Set<string>();
  touchedPlanPrefStepIds = new Set<string>();
  promptErrorEls = new Map<string, HTMLElement>();
  generationErrorEls = new Map<GenerationOverrideKey, HTMLElement>();
  advancedBarHandle: CollapsedAdvancedBarHandle | null = null;
  stepVarsRefreshers = new Map<
    string,
    {
      refreshChips: () => void;
      refreshChipsAndWarning: () => void;
      refreshWarning: () => void;
    }
  >();
}

interface AnalysisContext extends TemplateEditorContext {
  state: TemplateAnalysisState;

  extraFieldPickers: TemplateExtraFieldPickers;
  ensureInputsInclude: EnsureInputsInclude;
  render(): void;
  buildAdvancedSummary(draft: ProcessingTemplate): string;
  refreshDownstreamStepVarsRows(stepIdx: number): void;
  setInlineError(
    el: HTMLElement | null | undefined,
    message: string | null,
  ): void;
  reportInvalidOverride(el: HTMLElement, message: string): void;
  validateAndDisplayErrors(draft: ProcessingTemplate): boolean;
}
export function renderAnalyzeCard(
  ctx: AnalysisContext,
  draft: ProcessingTemplate,
): HTMLElement {
  const { doc, state } = ctx;
  function renderInheritGrid(draft: ProcessingTemplate): HTMLElement {
    const grid = createHtmlElement(doc, "div", {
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
        ctx.saveImmediately();
        ctx.render();
      },
      doc,
    );

    const modelField = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(doc, "label", {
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
      doc,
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
        ctx.saveImmediately();
      },
      doc,
    );
    customLangInput.addEventListener("input", () => {
      if (langSelect.getValue() === "__custom__") {
        draft.outputLanguage = customLangInput.value.trim() || undefined;
        ctx.scheduleDebouncedSave();
      }
    });

    const langField = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(doc, "label", {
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
    const reasoningField = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-field",
      children: [
        createHtmlElement(doc, "label", {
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
            ctx.saveImmediately();
          },
          doc,
        ),
      ],
    });

    const promptInput = createTextarea(
      "tpl-system-prompt",
      draft.systemPrompt || "",
      4,
      "",
      doc,
    );
    const promptHelp = createHtmlElement(doc, "p", {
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
        ctx.saveImmediately();
      },
      doc,
    );
    promptInput.addEventListener("input", () => {
      draft.systemPrompt = promptInput.value;
      ctx.scheduleDebouncedSave();
    });
    promptInput.addEventListener("blur", () => {
      draft.systemPrompt = promptInput.value;
      ctx.saveImmediately();
    });
    syncPromptVisibility(draft.systemPromptMode || "inherit");
    const promptField = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-field ai-tpl-v2-field--system-prompt",
      children: [
        createHtmlElement(doc, "label", {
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

  function renderVariableChipsRow(
    draft: ProcessingTemplate,
    step: TemplateStep,
    stepIdx: number,
    textarea: HTMLTextAreaElement,
    onInserted: (nextValue: string) => void,
  ): HTMLElement {
    const container = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-vars-container",
    });
    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-vars-row",
    });
    const warningBar = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-vars-warning",
      attributes: { role: "status" },
    });
    warningBar.hidden = true;

    const isExpanded = state.expandedVarsStepIds.has(step.id);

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

      const iconWrap = createHtmlElement(doc, "span", {
        className: "ai-tpl-v2-vars-warning__icon",
        attributes: { "aria-hidden": "true" },
        children: [createIcon("alert-triangle", { size: 13, doc: doc })],
      });

      const textEl = createHtmlElement(doc, "span", {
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
        doc: doc,
        onClick: () => {
          ctx.ensureInputsInclude(draft, {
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
        createHtmlElement(doc, "span", {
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
        const btn = createHtmlElement(doc, "button", {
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
      if (state.expandedVarsStepIds.has(step.id)) {
        extraTokens.forEach((token) => addChip(token));
        prevSteps.forEach((token) => addChip(token, "step"));
      }

      const insertFieldBtn = createHtmlElement(doc, "button", {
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
        ctx.extraFieldPickers.openFieldInsertPanel(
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

      const toggleBtn = createHtmlElement(doc, "button", {
        className: "ai-tpl-v2-vars-more-btn",
        textContent: getString(
          state.expandedVarsStepIds.has(step.id)
            ? "settings-templates-v2-vars-less"
            : "settings-templates-v2-vars-more",
        ),
        attributes: { type: "button" },
      });
      toggleBtn.addEventListener("click", () => {
        if (state.expandedVarsStepIds.has(step.id)) {
          state.expandedVarsStepIds.delete(step.id);
        } else {
          state.expandedVarsStepIds.add(step.id);
        }
        renderChips();
      });
      row.appendChild(toggleBtn);
    };

    if (isExpanded) {
      state.expandedVarsStepIds.add(step.id);
    }
    state.stepVarsRefreshers.set(step.id, {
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

  function renderMinimalPrompt(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
  ): HTMLElement {
    const wrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-prompt-wrap",
    });

    const textarea = createHtmlElement(doc, "textarea", {
      id: `setting-step-prompt-${idx}`,
      className: "ai-textarea ai-tpl-v2-prompt-ta",
      attributes: { rows: "6" },
    });
    textarea.value = step.promptTemplate;
    textarea.addEventListener("input", () => {
      step.promptTemplate = textarea.value;
      state.stepVarsRefreshers.get(step.id)?.refreshWarning();
      ctx.scheduleDebouncedSave();
    });

    const errorEl = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    errorEl.hidden = true;
    state.promptErrorEls.set(step.id, errorEl);

    const varsRow = renderVariableChipsRow(
      draft,
      step,
      idx,
      textarea,
      (nextValue) => {
        step.promptTemplate = nextValue;
        ctx.saveImmediately();
      },
    );

    const promptLabel = createHtmlElement(doc, "label", {
      className: "ai-tpl-v2-prompt-label",
      textContent: getString("settings-templates-v2-step-prompt-label"),
      attributes: { for: `setting-step-prompt-${idx}` },
    });

    wrap.append(promptLabel, textarea, errorEl, varsRow);
    return wrap;
  }

  function renderStepCard(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
  ): HTMLElement {
    const isChapter = step.mode === "chapter_loop";
    const card = createHtmlElement(doc, "article", {
      className: isChapter
        ? "ai-tpl-v2-step-card is-chapter"
        : "ai-tpl-v2-step-card",
    });

    const nameInput = createHtmlElement(doc, "input", {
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
      ctx.refreshDownstreamStepVarsRows(idx);
      ctx.scheduleDebouncedSave();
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
        ctx.saveImmediately();
        ctx.render();
      },
      doc,
    );
    modeSelect.classList.add("ai-tpl-v2-step-mode-select");

    const controls = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-step-card__right",
      children: [
        createButton({
          icon: "arrow-up",
          iconOnly: true,
          label: getString("settings-templates-step-move-up"),
          variant: "subtle",
          size: "sm",
          disabled: idx === 0,
          doc: doc,
          onClick: () => {
            [draft.steps[idx - 1], draft.steps[idx]] = [
              draft.steps[idx],
              draft.steps[idx - 1],
            ];
            ctx.saveImmediately();
            ctx.render();
          },
        }),
        createButton({
          icon: "arrow-down",
          iconOnly: true,
          label: getString("settings-templates-step-move-down"),
          variant: "subtle",
          size: "sm",
          disabled: idx === draft.steps.length - 1,
          doc: doc,
          onClick: () => {
            [draft.steps[idx], draft.steps[idx + 1]] = [
              draft.steps[idx + 1],
              draft.steps[idx],
            ];
            ctx.saveImmediately();
            ctx.render();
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
          doc: doc,
          onClick: () => {
            const removedId = step.id;
            draft.steps.splice(idx, 1);
            state.expandedStepMoreIds.delete(removedId);
            state.expandedPlanPrefStepIds.delete(removedId);
            state.touchedPlanPrefStepIds.delete(removedId);
            const fallbackId = draft.steps[draft.steps.length - 1]?.id || "";
            const cleanupActions = (list?: TemplateAction[]) => {
              if (!list) return;
              for (const act of list) {
                if (
                  (act.type === "writeNote" ||
                    act.type === "writeMarkdown" ||
                    act.type === "writeField") &&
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
            ctx.saveImmediately();
            ctx.render();
          },
        }),
      );
    }

    const head = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-step-card__head",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-step-card__left",
          children: [
            createPill(
              doc,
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
        doc,
      );
      concInput.min = "1";
      concInput.max = "8";
      const concField = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-field",
        children: [
          createHtmlElement(doc, "label", {
            className: "ai-tpl-v2-field__label",
            textContent: getString(
              "settings-templates-v2-chapter-concurrency-label",
            ),
          }),
          concInput,
        ],
      });
      const concHintEl = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-chapter-inline-hint",
        textContent: getString(
          "settings-templates-step-concurrency-disabled-hint",
        ),
      });
      const chapterBar = createHtmlElement(doc, "div", {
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
        ctx.scheduleDebouncedSave();
      });

      const maxChInput = createInput(
        `step-max-ch-${idx}`,
        "number",
        String(cfg?.maxChapters || 12),
        "12",
        doc,
      );
      maxChInput.min = "1";
      maxChInput.max = "24";
      maxChInput.addEventListener("input", () => {
        const n = parseInt(maxChInput.value, 10);
        ensureCfg().maxChapters =
          Number.isFinite(n) && n >= 1 ? Math.min(24, n) : 12;
        ctx.scheduleDebouncedSave();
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
          ctx.saveImmediately();
        },
        doc,
      );

      chapterBar.append(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(doc, "label", {
              className: "ai-tpl-v2-field__label",
              textContent: getString("settings-templates-step-context-policy"),
            }),
            ctxSelect,
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(doc, "label", {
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
        doc: doc,
        onChange: (checked) => {
          ensureCfg().confirmChaptersBeforeRun = checked;
          ctx.saveImmediately();
        },
      });
      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-chapter-confirm-row",
          children: [
            confirmToggle,
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-chapter-confirm-desc",
              textContent: getString(
                "settings-templates-v2-chapter-confirm-desc",
              ),
            }),
          ],
        }),
      );
    }

    const promptTa = createHtmlElement(doc, "textarea", {
      id: `setting-step-prompt-${idx}`,
      className: "ai-textarea ai-tpl-v2-prompt-ta ai-tpl-v2-prompt-ta--compact",
      attributes: { rows: isChapter ? "4" : "3" },
    });
    promptTa.value = step.promptTemplate;
    promptTa.addEventListener("input", () => {
      step.promptTemplate = promptTa.value;
      state.stepVarsRefreshers.get(step.id)?.refreshWarning();
      ctx.scheduleDebouncedSave();
    });

    const promptErr = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    promptErr.hidden = true;
    state.promptErrorEls.set(step.id, promptErr);

    const promptHeaderChildren: HTMLElement[] = [
      createHtmlElement(doc, "label", {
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
        createHtmlElement(doc, "p", {
          className: "ai-tpl-v2-prompt-desc",
          textContent: getString("settings-templates-v2-chapter-prompt-desc"),
        }),
      );
    }

    card.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-prompt-wrap",
        children: [
          ...promptHeaderChildren,
          promptTa,
          promptErr,
          renderVariableChipsRow(draft, step, idx, promptTa, (val) => {
            step.promptTemplate = val;
            ctx.saveImmediately();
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
      const planPrefTa = createHtmlElement(doc, "textarea", {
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
        ctx.scheduleDebouncedSave();
      });

      const planPrefBody = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-plan-pref-body",
        children: [
          createHtmlElement(doc, "p", {
            className: "ai-tpl-v2-prompt-desc",
            textContent: getString(
              "settings-templates-v2-chapter-plan-pref-desc",
            ),
          }),
          planPrefTa,
        ],
      });

      const hasPlanPref = Boolean(cfg?.planningPreference?.trim());
      const planPrefExpanded = state.touchedPlanPrefStepIds.has(step.id)
        ? state.expandedPlanPrefStepIds.has(step.id)
        : hasPlanPref;

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-step-disclosure ai-tpl-v2-plan-pref-disclosure",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-chapter-plan-pref-title"),
              content: planPrefBody,
              expanded: planPrefExpanded,
              doc: doc,
              onToggle: (open) => {
                state.touchedPlanPrefStepIds.add(step.id);
                if (open) state.expandedPlanPrefStepIds.add(step.id);
                else state.expandedPlanPrefStepIds.delete(step.id);
              },
            }).root,
          ],
        }),
      );
    }

    // Compact disclosure for heading templates / merge toggle
    const moreContent = createHtmlElement(doc, "div", {});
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
        doc,
      );
      chapterTitleInput.addEventListener("input", () => {
        ensureCfg().chapterTitleTemplate = chapterTitleInput.value;
        ctx.scheduleDebouncedSave();
      });
      const chapterTitleWrap = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-title-field-wrap",
        children: [
          chapterTitleInput,
          renderTitleTemplateVariableRow(
            doc,
            draft,
            chapterTitleInput,
            CHAPTER_TITLE_TEMPLATE_CHIPS,
            (val) => {
              ensureCfg().chapterTitleTemplate = val;
              ctx.saveImmediately();
            },
          ),
        ],
      });
      moreContent.appendChild(
        createFormGroup(
          getString("settings-templates-v2-chapter-title-template-label"),
          chapterTitleWrap,
          undefined,
          doc,
        ),
      );
    }

    const secInput = createInput(
      `step-section-title-${idx}`,
      "text",
      step.sectionTitleTemplate || "",
      "## {{stepName}}",
      doc,
    );
    secInput.addEventListener("input", () => {
      step.sectionTitleTemplate = secInput.value;
      ctx.scheduleDebouncedSave();
    });
    const secWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-title-field-wrap",
      children: [
        secInput,
        renderTitleTemplateVariableRow(
          doc,
          draft,
          secInput,
          STEP_TITLE_TEMPLATE_CHIPS,
          (val) => {
            step.sectionTitleTemplate = val;
            ctx.saveImmediately();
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
        doc,
      ),
    );
    moreContent.appendChild(
      createToggleSwitch({
        id: `setting-step-include-merged-${idx}`,
        checked: step.includeInMergedOutput,
        label: getString("settings-templates-step-include-merged"),
        doc: doc,
        onChange: (checked) => {
          step.includeInMergedOutput = checked;
          ctx.saveImmediately();
        },
      }),
    );

    const stepMoreWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-step-disclosure",
      children: [
        createDisclosure({
          title: getString("settings-templates-v2-step-more"),
          content: moreContent,
          expanded: state.expandedStepMoreIds.has(step.id),
          doc: doc,
          onToggle: (open) => {
            if (open) state.expandedStepMoreIds.add(step.id);
            else state.expandedStepMoreIds.delete(step.id);
          },
        }).root,
      ],
    });
    card.appendChild(stepMoreWrap);

    return card;
  }

  function renderAdvancedContent(
    draft: ProcessingTemplate,
    isSingleMinimal: boolean,
  ): HTMLElement {
    const wrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-adv-content",
    });

    const grid = createHtmlElement(doc, "div", {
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
        doc,
      );
      numInput.classList.add("ai-tpl-v2-adv-custom-input");
      numInput.min = min;
      if (max) numInput.max = max;
      if (step) numInput.step = step;
      numInput.hidden = !isCustom;

      const errEl = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-inline-error",
        attributes: { role: "alert" },
      });
      errEl.hidden = true;
      state.generationErrorEls.set(key, errEl);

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
            ctx.setInlineError(errEl, null);
          } else {
            numInput.hidden = true;
            ctx.setInlineError(errEl, null);
            if (draft.generationOverrides) {
              delete draft.generationOverrides[key];
              if (Object.keys(draft.generationOverrides).length === 0) {
                draft.generationOverrides = undefined;
              }
            }
          }
          ctx.saveImmediately();
        },
        doc,
      );

      numInput.addEventListener("input", () => {
        if (numInput.hidden) return;
        const rawTrimmed = numInput.value.trim();
        if (rawTrimmed === "") return;
        const parsed = Number(rawTrimmed);
        const validationMsg = validateGenerationOverride(key, parsed);
        if (validationMsg) {
          ctx.reportInvalidOverride(errEl, validationMsg);
          return;
        }
        ctx.setInlineError(errEl, null);
        draft.generationOverrides = {
          ...(draft.generationOverrides || {}),
          [key]: parsed,
        };
        ctx.scheduleDebouncedSave();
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
          ctx.setInlineError(errEl, null);
          ctx.validateAndDisplayErrors(draft);
          return;
        }
        const parsed = Number(rawTrimmed);
        if (validateGenerationOverride(key, parsed) !== null) {
          numInput.value = fallback;
          ctx.setInlineError(errEl, null);
          ctx.validateAndDisplayErrors(draft);
        }
      });

      return createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-field",
        children: [
          createHtmlElement(doc, "label", {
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
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-adv-col-row",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-adv-col-label",
              textContent: getString("settings-templates-v2-step-mode-chapter"),
            }),
            createButton({
              label: getString("settings-templates-v2-step-switch-chapter"),
              variant: "secondary",
              size: "sm",
              doc: doc,
              onClick: () => {
                draft.steps[0].mode = "chapter_loop";
                applyChapterLoopDefaults(draft.steps[0]);
                ctx.saveImmediately();
                ctx.render();
              },
            }),
          ],
        }),
      );
    }

    const colToggle = createToggleSwitch({
      id: "setting-tpl-register-column",
      checked: Boolean(draft.registerStatusColumn),
      doc: doc,
      onChange: (checked) => {
        draft.registerStatusColumn = checked;
        ctx.saveImmediately();
      },
    });

    wrap.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-adv-col-row",
        children: [
          createHtmlElement(doc, "span", {
            className: "ai-tpl-v2-adv-col-label",
            textContent: getString("settings-templates-v2-adv-column-label"),
          }),
          colToggle,
        ],
      }),
    );

    return wrap;
  }

  const card = createHtmlElement(doc, "section", {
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
    doc: doc,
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
      ctx.saveImmediately();
      ctx.render();
    },
  });

  const head = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__head",
    children: [
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-card__head-left",
        children: [
          createPill(doc, "2", "info", "ai-tpl-v2-card__num"),
          createHtmlElement(doc, "h3", {
            className: "ai-tpl-v2-card__title",
            textContent: getString("settings-templates-v2-step2-title"),
          }),
        ],
      }),
      addStepBtn,
    ],
  });

  const body = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__body",
    children: [head, renderInheritGrid(draft)],
  });

  const isSingleMinimal =
    draft.steps.length === 1 && draft.steps[0].mode === "single";

  if (isSingleMinimal) {
    body.appendChild(renderMinimalPrompt(draft, draft.steps[0], 0));
  } else {
    const stepsList = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-steps-list",
    });
    draft.steps.forEach((step, idx) => {
      stepsList.appendChild(renderStepCard(draft, step, idx));
    });
    body.appendChild(stepsList);
  }

  const advContent = renderAdvancedContent(draft, isSingleMinimal);
  state.advancedBarHandle = createCollapsedAdvancedBar({
    title: getString("settings-templates-v2-adv-title"),
    summary: ctx.buildAdvancedSummary(draft),
    expanded: state.advancedExpanded,
    content: advContent,
    doc: doc,
    onToggle: (expanded) => {
      state.advancedExpanded = expanded;
    },
  });
  state.advancedBarHandle.root.classList.add("ai-tpl-v2-adv-bar");

  card.append(body, state.advancedBarHandle.root);
  return card;
}
