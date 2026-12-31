/**
 * 统一模板持久化存储、校验、重置与 JSON 导入导出服务。
 *
 * - 全部偏好设置读写统一通过 src/utils/prefs.ts（零 as any）。
 */

import type { LLMPdfProcessMode } from "../llmEndpointManager";
import { getString } from "../../utils/locale";
import { getPref, setPref } from "../../utils/prefs";
import {
  cloneProcessingTemplate,
  getBuiltinProcessingTemplateById,
  getBuiltinProcessingTemplates,
} from "./builtinTemplates";
import {
  noteTitleTarget,
  PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA,
  PROCESSING_TEMPLATE_EXPORT_SCHEMA,
  PROCESSING_TEMPLATE_EXPORT_VERSION,
  type AutoRunTemplateEntry,
  type ProcessingTemplate,
  type ProcessingTemplateCollectionExport,
  type ProcessingTemplateExport,
  type SkipCondition,
  type TemplateAction,
  type TemplateInputs,
  type TemplateSkipRules,
  type TemplateStep,
  type WriteFieldActionMode,
  type WriteFieldMapping,
} from "./types";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item ?? "").trim()).filter(Boolean);
}

function normalizeNumberArray(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => Number(item))
    .filter((num) => Number.isInteger(num) && num > 0);
}

function normalizeNullableNumberArray(value: unknown): Array<number | null> {
  if (!Array.isArray(value)) return [];
  const result: Array<number | null> = [];
  for (const item of value) {
    if (item === null || item === 0) {
      result.push(null);
      continue;
    }
    const num = Number(item);
    if (Number.isInteger(num) && num > 0) {
      result.push(num);
    }
  }
  return result;
}

function normalizeId(rawId: unknown, fallbackName: string): string {
  const base =
    typeof rawId === "string" && rawId.trim()
      ? rawId.trim()
      : fallbackName
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
          .replace(/-+/g, "-")
          .replace(/^-+|-+$/g, "");
  return base || `tpl-${Date.now().toString(36)}`;
}

function normalizeInputs(raw: unknown): TemplateInputs {
  const obj = isRecord(raw) ? raw : {};
  const existingRaw = isRecord(obj.existingNotes)
    ? obj.existingNotes
    : undefined;
  return {
    metadataAndAbstract:
      typeof obj.metadataAndAbstract === "boolean"
        ? obj.metadataAndAbstract
        : true,
    itemFields: normalizeStringArray(obj.itemFields),
    extraKeys: normalizeStringArray(obj.extraKeys),
    ...(existingRaw
      ? {
          existingNotes: {
            enabled: Boolean(existingRaw.enabled),
            titlePattern:
              typeof existingRaw.titlePattern === "string"
                ? existingRaw.titlePattern
                : "",
            matchMode: existingRaw.matchMode === "regex" ? "regex" : "template",
            maxChars:
              typeof existingRaw.maxChars === "number" &&
              Number.isFinite(existingRaw.maxChars) &&
              existingRaw.maxChars > 0
                ? Math.round(existingRaw.maxChars)
                : undefined,
          },
        }
      : {}),
    itemTags: Boolean(obj.itemTags),
    libraryAllTags: Boolean(obj.libraryAllTags),
    libraryAllCollections: Boolean(obj.libraryAllCollections),
    attachmentFulltext:
      typeof obj.attachmentFulltext === "boolean"
        ? obj.attachmentFulltext
        : true,
  };
}

function normalizeSkipCondition(raw: unknown): SkipCondition | null {
  if (!isRecord(raw)) return null;
  const enabled = typeof raw.enabled === "boolean" ? raw.enabled : true;

  switch (raw.type) {
    case "noteExists":
    case "allOutputs":
    case "anyOutput":
      return { type: raw.type, enabled };
    case "outputExists":
      return {
        type: raw.type,
        enabled,
        outputKey: typeof raw.outputKey === "string" ? raw.outputKey : "",
      };
    case "fieldEmpty":
    case "fieldContains":
    case "fieldNotEmpty": {
      const targetType =
        raw.targetType === "extraKey" ? "extraKey" : "standardField";
      const fieldName =
        typeof raw.fieldName === "string" ? raw.fieldName.trim() : "";
      return {
        type: raw.type,
        targetType,
        fieldName,
        enabled,
        ...(raw.type === "fieldContains"
          ? { value: typeof raw.value === "string" ? raw.value.trim() : "" }
          : {}),
      };
    }
    case "noteTitleMatch": {
      const pattern = typeof raw.pattern === "string" ? raw.pattern : "";
      const matchMode = raw.matchMode === "regex" ? "regex" : "template";
      return {
        type: "noteTitleMatch",
        pattern,
        matchMode,
        enabled,
      };
    }
    case "tagContains":
    case "tagPrefix":
    case "hasNonEmptyTags": {
      return {
        type: raw.type,
        ...(raw.type !== "hasNonEmptyTags"
          ? { value: typeof raw.value === "string" ? raw.value.trim() : "" }
          : {}),
        ignorePrefixes: normalizeStringArray(raw.ignorePrefixes),
        enabled,
      };
    }
    case "outsideTargetCollections":
    case "inTargetCollections": {
      const rootCollectionId =
        typeof raw.rootCollectionId === "number" &&
        Number.isInteger(raw.rootCollectionId) &&
        raw.rootCollectionId > 0
          ? raw.rootCollectionId
          : undefined;
      return {
        type: raw.type,
        collectionIds: normalizeNumberArray(raw.collectionIds),
        ...(rootCollectionId !== undefined ? { rootCollectionId } : {}),
        enabled,
      };
    }
    case "markdownExists": {
      return {
        type: "markdownExists",
        enabled,
      };
    }
    default:
      return null;
  }
}

function normalizeSkipRules(raw: unknown): TemplateSkipRules {
  const obj = isRecord(raw) ? raw : {};
  const conditions = Array.isArray(obj.conditions)
    ? obj.conditions
        .map(normalizeSkipCondition)
        .filter((item): item is SkipCondition => item !== null)
    : [];
  return {
    enabled: Boolean(obj.enabled),
    logic: obj.logic === "AND" ? "AND" : "OR",
    conditions,
  };
}

function normalizeAction(raw: unknown): TemplateAction | null {
  if (!isRecord(raw)) return null;

  switch (raw.type) {
    case "writeNote": {
      const writeMode =
        raw.writeMode === "append" || raw.writeMode === "createNew"
          ? raw.writeMode
          : "overwrite";
      const contentSource = raw.contentSource === "step" ? "step" : "merged";
      const noteTags = normalizeStringArray(raw.noteTags);
      return {
        type: "writeNote",
        titleTemplate:
          typeof raw.titleTemplate === "string" ? raw.titleTemplate : "",
        ...(noteTags.length ? { noteTags } : {}),
        writeMode,
        contentSource,
        ...(typeof raw.stepId === "string" && raw.stepId.trim()
          ? { stepId: raw.stepId.trim() }
          : {}),
        ...(typeof raw.enableSlotResume === "boolean"
          ? { enableSlotResume: raw.enableSlotResume }
          : {}),
      };
    }
    case "writeMarkdown": {
      const destination =
        raw.destination === "attachment" ? "attachment" : "localFolder";
      const writeMode =
        raw.writeMode === "append" || raw.writeMode === "createNew"
          ? raw.writeMode
          : "overwrite";
      const contentSource = raw.contentSource === "step" ? "step" : "merged";
      const attachmentTags = normalizeStringArray(raw.attachmentTags);
      const folderPath =
        typeof raw.folderPath === "string" ? raw.folderPath.trim() : "";
      return {
        type: "writeMarkdown",
        destination,
        ...(folderPath ? { folderPath } : {}),
        fileNameTemplate:
          typeof raw.fileNameTemplate === "string" ? raw.fileNameTemplate : "",
        ...(attachmentTags.length ? { attachmentTags } : {}),
        writeMode,
        contentSource,
        ...(typeof raw.stepId === "string" && raw.stepId.trim()
          ? { stepId: raw.stepId.trim() }
          : {}),
      };
    }
    case "writeField": {
      const mode: WriteFieldActionMode = raw.mode === "json" ? "json" : "text";
      const targetType =
        raw.targetType === "extraKey" ? "extraKey" : "standardField";
      const writeMode =
        raw.writeMode === "fillEmpty"
          ? "fillEmpty"
          : raw.writeMode === "append"
            ? "append"
            : "overwrite";
      const contentSource = raw.contentSource === "step" ? "step" : "merged";
      const stepId =
        typeof raw.stepId === "string" && raw.stepId.trim()
          ? raw.stepId.trim()
          : "";
      const hasExplicitSourceStepId = raw.sourceStepId !== undefined;
      const rawSourceStepId =
        typeof raw.sourceStepId === "string" ? raw.sourceStepId.trim() : "";
      const sourceStepId = hasExplicitSourceStepId ? rawSourceStepId : stepId;
      const mappings: WriteFieldMapping[] | undefined = Array.isArray(
        raw.mappings,
      )
        ? raw.mappings.filter(isRecord).map((entry) => ({
            jsonKey:
              typeof entry.jsonKey === "string" ? entry.jsonKey.trim() : "",
            targetType:
              entry.targetType === "extraKey" ? "extraKey" : "standardField",
            fieldName:
              typeof entry.fieldName === "string" ? entry.fieldName.trim() : "",
            writeMode:
              entry.writeMode === "fillEmpty"
                ? "fillEmpty"
                : entry.writeMode === "append"
                  ? "append"
                  : "overwrite",
          }))
        : mode === "json"
          ? []
          : undefined;
      return {
        type: "writeField",
        mode,
        targetType,
        fieldName:
          typeof raw.fieldName === "string" ? raw.fieldName.trim() : "",
        writeMode,
        contentSource,
        ...(stepId ? { stepId } : {}),
        ...(sourceStepId || mode === "json" ? { sourceStepId } : {}),
        ...(mappings !== undefined ? { mappings } : {}),
      };
    }
    case "addTags": {
      return {
        type: "addTags",
        sourceStepId:
          typeof raw.sourceStepId === "string" ? raw.sourceStepId.trim() : "",
        allowCreateNew: Boolean(raw.allowCreateNew),
        writeMode: raw.writeMode === "overwrite" ? "overwrite" : "append",
        excludeTagPrefixes: Array.isArray(raw.excludeTagPrefixes)
          ? normalizeStringArray(raw.excludeTagPrefixes)
          : ["AI-"],
      };
    }
    case "assignCollections": {
      return {
        type: "assignCollections",
        writeMode: raw.writeMode === "overwrite" ? "overwrite" : "append",
        sourceStepId:
          typeof raw.sourceStepId === "string" ? raw.sourceStepId.trim() : "",
        allowMultiple:
          typeof raw.allowMultiple === "boolean" ? raw.allowMultiple : true,
        scopeCollectionIds: normalizeNumberArray(raw.scopeCollectionIds),
        excludedCollectionIds: normalizeNumberArray(raw.excludedCollectionIds),
        allowCreateSubcollection: Boolean(raw.allowCreateSubcollection),
        createUnderParentIds: normalizeNullableNumberArray(
          raw.createUnderParentIds,
        ),
        ...(typeof raw.maxNewDepth === "number" &&
        Number.isFinite(raw.maxNewDepth)
          ? { maxNewDepth: Math.max(1, Math.round(raw.maxNewDepth)) }
          : {}),
        removeFromSourceCollectionIds: normalizeNumberArray(
          raw.removeFromSourceCollectionIds,
        ),
      };
    }
    default:
      return null;
  }
}

function normalizeActions(actions: unknown[]): TemplateAction[] {
  return actions.map((raw) => {
    const action = normalizeAction(raw);
    if (!action) {
      throw new Error(
        getString("template-error-invalid-template", {
          args: { reason: getString("template-output-unknown") },
        }),
      );
    }
    return action;
  });
}

function normalizeStep(raw: unknown, index: number): TemplateStep {
  if (!isRecord(raw)) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: `step[${index}] must be an object` },
      }),
    );
  }
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : `Step ${index + 1}`;
  const mode = raw.mode === "chapter_loop" ? "chapter_loop" : "single";
  const actions = Array.isArray(raw.actions)
    ? normalizeActions(raw.actions)
    : undefined;

  let chapterConfig: TemplateStep["chapterConfig"];
  if (mode === "chapter_loop" || isRecord(raw.chapterConfig)) {
    const cfg = isRecord(raw.chapterConfig) ? raw.chapterConfig : {};
    const contextPolicy =
      cfg.contextPolicy === "none" ? "none" : "full_history";
    const maxChapters =
      typeof cfg.maxChapters === "number" && Number.isFinite(cfg.maxChapters)
        ? Math.max(1, Math.min(24, Math.round(cfg.maxChapters)))
        : 12;
    const rawConcurrency =
      typeof cfg.concurrency === "number" && Number.isFinite(cfg.concurrency)
        ? Math.max(1, Math.min(8, Math.round(cfg.concurrency)))
        : undefined;
    const concurrency =
      contextPolicy === "full_history"
        ? rawConcurrency !== undefined
          ? 1
          : undefined
        : rawConcurrency;
    chapterConfig = {
      ...(typeof cfg.planningPreference === "string"
        ? { planningPreference: cfg.planningPreference }
        : {}),
      ...(typeof cfg.chapterTitleTemplate === "string"
        ? { chapterTitleTemplate: cfg.chapterTitleTemplate }
        : {}),
      maxChapters,
      contextPolicy,
      ...(concurrency !== undefined ? { concurrency } : {}),
      ...(typeof cfg.confirmChaptersBeforeRun === "boolean"
        ? { confirmChaptersBeforeRun: cfg.confirmChaptersBeforeRun }
        : {}),
    };
  }

  return {
    id: normalizeId(raw.id, `step-${index + 1}`),
    name,
    mode,
    sectionTitleTemplate:
      typeof raw.sectionTitleTemplate === "string"
        ? raw.sectionTitleTemplate
        : undefined,
    includeInMergedOutput:
      typeof raw.includeInMergedOutput === "boolean"
        ? raw.includeInMergedOutput
        : true,
    promptTemplate:
      typeof raw.promptTemplate === "string" ? raw.promptTemplate : "",
    ...(chapterConfig ? { chapterConfig } : {}),
    ...(actions && actions.length > 0 ? { actions } : {}),
  };
}

/**
 * 校验模板定义是否合法，返回错误列表（为空表示合法）。
 */
export function validateProcessingTemplate(
  template: ProcessingTemplate,
): string[] {
  const errors: string[] = [];
  if (!template.id?.trim()) errors.push("id is required");
  if (!template.name?.trim()) errors.push("name is required");
  if (!/^[A-Za-z0-9_-]+$/.test(template.identifier ?? template.id))
    errors.push(
      "identifier must contain only letters, digits, underscores or hyphens",
    );
  if (!Array.isArray(template.steps) || template.steps.length === 0) {
    errors.push("at least one step is required");
  } else {
    const seenStepIds = new Set<string>();
    for (const step of template.steps) {
      if (!step.id?.trim()) errors.push("step.id is required");
      if (seenStepIds.has(step.id)) {
        errors.push(`duplicate step.id: ${step.id}`);
      }
      seenStepIds.add(step.id);
      if (!step.promptTemplate?.trim()) {
        errors.push(`step "${step.id}" promptTemplate is required`);
      }
    }
  }
  if (
    template.inputs?.existingNotes?.matchMode === "regex" &&
    template.inputs.existingNotes.titlePattern?.trim()
  ) {
    try {
      new RegExp(template.inputs.existingNotes.titlePattern.trim(), "i");
    } catch (error) {
      errors.push(
        `invalid existingNotes regex "${template.inputs.existingNotes.titlePattern}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (
    template.runStrategy === "custom" &&
    Array.isArray(template.skipRules?.conditions)
  ) {
    for (const condition of template.skipRules.conditions) {
      if (
        condition.type === "noteTitleMatch" &&
        condition.matchMode === "regex" &&
        condition.pattern?.trim()
      ) {
        try {
          new RegExp(condition.pattern.trim(), "i");
        } catch (error) {
          errors.push(
            `invalid skip rule regex "${condition.pattern}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }
  const allActions: TemplateAction[] = [
    ...(Array.isArray(template.finalActions) ? template.finalActions : []),
    ...(Array.isArray(template.steps)
      ? template.steps.flatMap((step) => step.actions || [])
      : []),
  ];
  const noteTargets = new Map<string, boolean>();
  for (const action of allActions) {
    if (action.type === "writeNote" && action.writeMode !== "createNew") {
      const title = noteTitleTarget(action.titleTemplate);
      const overwrite = action.writeMode === "overwrite";
      if (noteTargets.has(title) && (overwrite || noteTargets.get(title))) {
        errors.push(
          getString("template-error-note-target-conflict", {
            args: { title: action.titleTemplate.trim() || "{{title}}" },
          }),
        );
      }
      noteTargets.set(title, overwrite || !!noteTargets.get(title));
    }
    if (action.type === "writeMarkdown") {
      if (!action.fileNameTemplate?.trim()) {
        errors.push("writeMarkdown fileNameTemplate is required");
      }
      if (action.destination === "localFolder" && !action.folderPath?.trim()) {
        errors.push(
          "writeMarkdown folderPath is required for localFolder destination",
        );
      }
    }
  }
  return errors;
}

/**
 * 将未知 JSON 对象标准化并校验为 ProcessingTemplate。
 */
export function normalizeProcessingTemplate(raw: unknown): ProcessingTemplate {
  if (!isRecord(raw)) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: "template must be an object" },
      }),
    );
  }
  if (
    Object.prototype.hasOwnProperty.call(raw, "pdfModeOverride") &&
    raw.pdfModeOverride !== "text" &&
    raw.pdfModeOverride !== "base64" &&
    raw.pdfModeOverride !== "mineru"
  ) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: "invalid pdfModeOverride" },
      }),
    );
  }
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: "template name cannot be empty" },
      }),
    );
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: "template must contain at least one step" },
      }),
    );
  }

  const template: ProcessingTemplate = {
    id: normalizeId(raw.id, name),
    ...(typeof raw.identifier === "string"
      ? { identifier: raw.identifier.trim() }
      : {}),
    ...(Array.isArray(raw.identifierAliases)
      ? {
          identifierAliases: raw.identifierAliases.filter(
            (v): v is string =>
              typeof v === "string" && /^[A-Za-z0-9_-]+$/.test(v),
          ),
        }
      : {}),
    name,
    description:
      typeof raw.description === "string" ? raw.description.trim() : undefined,
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : true,
    ...(typeof raw.builtin === "boolean" ? { builtin: raw.builtin } : {}),
    ...(typeof raw.endpointId === "string" && raw.endpointId.trim()
      ? { endpointId: raw.endpointId.trim() }
      : {}),
    ...(typeof raw.outputLanguage === "string"
      ? { outputLanguage: raw.outputLanguage.trim() }
      : {}),
    ...(isRecord(raw.generationOverrides)
      ? {
          generationOverrides: Object.fromEntries(
            ["temperature", "topP", "maxOutputTokens", "reasoningEffort"]
              .filter((key) => {
                const overrides = raw.generationOverrides as Record<
                  string,
                  unknown
                >;
                return (
                  typeof overrides[key] === "number" ||
                  typeof overrides[key] === "string"
                );
              })
              .map((key) => [
                key,
                (raw.generationOverrides as Record<string, unknown>)[key],
              ]),
          ) as ProcessingTemplate["generationOverrides"],
        }
      : {}),
    ...(raw.pdfModeOverride === "base64" ||
    raw.pdfModeOverride === "text" ||
    raw.pdfModeOverride === "mineru"
      ? { pdfModeOverride: raw.pdfModeOverride }
      : {}),
    ...(raw.systemPromptMode === "inherit" ||
    raw.systemPromptMode === "append" ||
    raw.systemPromptMode === "override"
      ? { systemPromptMode: raw.systemPromptMode }
      : {}),
    ...(typeof raw.systemPrompt === "string" && raw.systemPrompt.trim()
      ? { systemPrompt: raw.systemPrompt.trim() }
      : {}),
    ...(typeof raw.sendMineruImages === "boolean"
      ? { sendMineruImages: raw.sendMineruImages }
      : {}),
    inputs: normalizeInputs(raw.inputs),
    runStrategy:
      raw.runStrategy === "always" || raw.runStrategy === "custom"
        ? raw.runStrategy
        : "auto",
    skipRules: normalizeSkipRules(raw.skipRules),
    steps: raw.steps.map((step, index) => normalizeStep(step, index)),
    finalActions: Array.isArray(raw.finalActions)
      ? normalizeActions(raw.finalActions)
      : [],
    ...(typeof raw.registerStatusColumn === "boolean"
      ? { registerStatusColumn: raw.registerStatusColumn }
      : {}),
  };

  const errors = validateProcessingTemplate(template);
  if (errors.length > 0) {
    throw new Error(
      getString("template-error-invalid-template", {
        args: { reason: errors.join("; ") },
      }),
    );
  }

  return template;
}

/**
 * 序列化单个模板为标准导出 JSON。
 */
export function exportTemplateJson(
  template: ProcessingTemplate,
  exportedAt: string = new Date().toISOString(),
): string {
  const payload: ProcessingTemplateExport = {
    schema: PROCESSING_TEMPLATE_EXPORT_SCHEMA,
    version: PROCESSING_TEMPLATE_EXPORT_VERSION,
    exportedAt,
    template: normalizeProcessingTemplate(template),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * 序列化模板集合为全量导出 JSON。
 */
export function exportAllTemplatesJson(
  templates: ProcessingTemplate[],
  exportedAt: string = new Date().toISOString(),
): string {
  const payload: ProcessingTemplateCollectionExport = {
    schema: PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA,
    version: PROCESSING_TEMPLATE_EXPORT_VERSION,
    exportedAt,
    templates: templates.map((tpl) => normalizeProcessingTemplate(tpl)),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * 解析并导入模板 JSON。
 * 支持：
 * - 单模板导出（zotero-aiuto.processing-template）
 * - 全量导出（zotero-aiuto.processing-templates）
 * - 裸 ProcessingTemplate 对象 / 数组
 */
export function importTemplatesFromJson(jsonStr: string): ProcessingTemplate[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch (error) {
    throw new Error(
      getString("template-error-invalid-json", {
        args: {
          reason: error instanceof Error ? error.message : String(error),
        },
      }),
      { cause: error },
    );
  }

  if (Array.isArray(parsed)) {
    return parsed.map((entry) => normalizeProcessingTemplate(entry));
  }

  if (!isRecord(parsed)) {
    throw new Error(
      getString("template-error-invalid-json", {
        args: { reason: "root must be a JSON object or array" },
      }),
    );
  }

  if (parsed.schema === PROCESSING_TEMPLATE_EXPORT_SCHEMA) {
    return [normalizeProcessingTemplate(parsed.template)];
  }

  if (parsed.schema === PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA) {
    if (!Array.isArray(parsed.templates)) {
      throw new Error(
        getString("template-error-invalid-json", {
          args: { reason: "templates must be an array" },
        }),
      );
    }
    return parsed.templates.map((entry) => normalizeProcessingTemplate(entry));
  }

  return [normalizeProcessingTemplate(parsed)];
}

export function normalizeAutoRunTemplateEntries(
  raw: unknown,
): AutoRunTemplateEntry[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const entries: AutoRunTemplateEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const templateId =
      typeof item.templateId === "string" ? item.templateId.trim() : "";
    if (!templateId || seen.has(templateId)) continue;
    seen.add(templateId);
    const deps = normalizeStringArray(item.dependsOnTemplateIds);
    entries.push({
      templateId,
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
      ...(deps.length > 0 ? { dependsOnTemplateIds: deps } : {}),
    });
  }
  return entries;
}

/**
 * 将内置默认模板与用户存储模板合并（用户覆盖的同 ID 模板保留编辑结果）。
 */
export function mergeStoredWithBuiltinTemplates(
  stored: ProcessingTemplate[],
): ProcessingTemplate[] {
  const builtins = getBuiltinProcessingTemplates();
  const byId = new Map<string, ProcessingTemplate>();
  for (const tpl of builtins) {
    byId.set(tpl.id, cloneProcessingTemplate(tpl));
  }
  for (const tpl of stored) {
    const isBuiltin = byId.has(tpl.id);
    const cloned = cloneProcessingTemplate(tpl);
    if (isBuiltin) {
      cloned.builtin = true;
    } else {
      delete cloned.builtin;
    }
    byId.set(tpl.id, cloned);
  }
  return Array.from(byId.values());
}

let cachedStoredRaw: string | null = null;
let cachedStoredTemplates: ProcessingTemplate[] = [];
let cachedMergedRaw: string | null = null;
let cachedMergedTemplates: ProcessingTemplate[] = [];

function invalidateTemplateCaches(): void {
  cachedStoredRaw = null;
  cachedStoredTemplates = [];
  cachedMergedRaw = null;
  cachedMergedTemplates = [];
}

/**
 * 从 prefs 读取持久化存储的自定义/已编辑模板列表。
 */
export function readStoredTemplates(): ProcessingTemplate[] {
  const raw = getPref("processingTemplates") || "";
  if (cachedStoredRaw === raw) {
    return cachedStoredTemplates.map((tpl) => cloneProcessingTemplate(tpl));
  }
  if (!raw.trim()) {
    cachedStoredRaw = raw;
    cachedStoredTemplates = [];
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed))
      throw new Error(getString("template-error-stored-data"));
    const result = parsed.map((item) => normalizeProcessingTemplate(item));
    cachedStoredRaw = raw;
    cachedStoredTemplates = result;
    return result.map((tpl) => cloneProcessingTemplate(tpl));
  } catch (error) {
    // Never cache a failed read: repairing the preference must allow retry.
    throw new Error(getString("template-error-stored-data"), { cause: error });
  }
}

function writeStoredTemplates(templates: ProcessingTemplate[]): void {
  invalidateTemplateCaches();
  setPref("processingTemplates", JSON.stringify(templates));
}

function newTemplatePdfMode(): LLMPdfProcessMode {
  const mode = getPref("newTemplatePdfProcessMode");
  return mode === "text" || mode === "base64" ? mode : "mineru";
}

export class TemplateStore {
  /**
   * 高频只读快照（用于 Zotero 列表状态列滚动渲染），按偏好字符串缓存，避免重复 JSON.parse 与深拷贝。
   * 调用方不得修改返回对象。
   */
  public static listTemplatesSnapshot(): readonly ProcessingTemplate[] {
    const raw = getPref("processingTemplates") || "";
    const deletedRaw = getPref("deletedBuiltinTemplateIds") || "[]";
    const defaultPdfMode = newTemplatePdfMode();
    const cacheKey = JSON.stringify([raw, deletedRaw, defaultPdfMode]);
    if (cachedMergedRaw === cacheKey) {
      return cachedMergedTemplates;
    }
    const stored = readStoredTemplates();
    const deleted: string[] = JSON.parse(deletedRaw);
    const merged = mergeStoredWithBuiltinTemplates(stored).filter(
      (template) => !deleted.includes(template.id),
    );
    for (const template of merged) {
      if (!template.pdfModeOverride) {
        template.pdfModeOverride = defaultPdfMode;
      }
    }
    cachedMergedRaw = cacheKey;
    cachedMergedTemplates = merged;
    return merged;
  }

  public static listTemplates(): ProcessingTemplate[] {
    return this.listTemplatesSnapshot().map((tpl) =>
      cloneProcessingTemplate(tpl),
    );
  }

  public static getTemplate(id: string): ProcessingTemplate | null {
    const targetId = id.trim();
    if (!targetId) return null;
    const matched = this.listTemplatesSnapshot().find(
      (tpl) => tpl.id === targetId,
    );
    return matched ? cloneProcessingTemplate(matched) : null;
  }

  public static saveTemplate(template: ProcessingTemplate): ProcessingTemplate {
    const existing =
      this.getTemplate(template.id) ||
      readStoredTemplates().find((item) => item.id === template.id) ||
      null;
    const normalized = normalizeProcessingTemplate(template);
    const identifier = normalized.identifier ?? normalized.id;
    const oldIdentifier = existing?.identifier ?? existing?.id;
    normalized.identifier = identifier;
    normalized.identifierAliases = [
      ...new Set([
        ...(existing?.identifierAliases || []),
        ...(normalized.identifierAliases || []),
        ...(oldIdentifier && oldIdentifier !== identifier
          ? [oldIdentifier]
          : []),
      ]),
    ].filter((v) => v !== identifier);
    const claimed = new Set(
      [identifier, normalized.id, ...normalized.identifierAliases].map((v) =>
        v.toLowerCase(),
      ),
    );
    for (const other of mergeStoredWithBuiltinTemplates(
      readStoredTemplates(),
    )) {
      if (other.id === normalized.id) continue;
      if (
        [
          other.id,
          other.identifier || other.id,
          ...(other.identifierAliases || []),
        ].some((v) => claimed.has(v.toLowerCase()))
      )
        throw new Error(getString("settings-templates-identifier-duplicate"));
    }
    normalized.pdfModeOverride ||=
      existing?.pdfModeOverride || newTemplatePdfMode();
    if (getBuiltinProcessingTemplateById(normalized.id)) {
      normalized.builtin = true;
    } else {
      delete normalized.builtin;
    }
    const deleted: string[] = JSON.parse(
      getPref("deletedBuiltinTemplateIds") || "[]",
    );
    if (deleted.includes(normalized.id)) {
      setPref(
        "deletedBuiltinTemplateIds",
        JSON.stringify(deleted.filter((id) => id !== normalized.id)),
      );
    }
    const stored = readStoredTemplates();
    const index = stored.findIndex((item) => item.id === normalized.id);
    if (index >= 0) {
      stored[index] = normalized;
    } else {
      stored.push(normalized);
    }
    writeStoredTemplates(stored);
    return cloneProcessingTemplate(normalized);
  }

  public static deleteTemplate(id: string): boolean {
    const targetId = id.trim();
    if (!targetId || !this.getTemplate(targetId)) return false;
    const stored = readStoredTemplates();
    const filtered = stored.filter((item) => item.id !== targetId);
    if (getBuiltinProcessingTemplateById(targetId)) {
      const deleted: string[] = JSON.parse(
        getPref("deletedBuiltinTemplateIds") || "[]",
      );
      if (!deleted.includes(targetId)) deleted.push(targetId);
      setPref("deletedBuiltinTemplateIds", JSON.stringify(deleted));
    }
    writeStoredTemplates(
      getBuiltinProcessingTemplateById(targetId) ? stored : filtered,
    );
    // 清理 autoRunTemplateOrder 中的孤儿引用与依赖引用
    const order = this.getAutoRunTemplateOrder();
    if (order.length > 0) {
      let changed = false;
      const cleaned: AutoRunTemplateEntry[] = [];
      for (const entry of order) {
        if (entry.templateId === targetId) {
          changed = true;
          continue;
        }
        if (
          entry.dependsOnTemplateIds &&
          entry.dependsOnTemplateIds.includes(targetId)
        ) {
          changed = true;
          const nextDeps = entry.dependsOnTemplateIds.filter(
            (depId) => depId !== targetId,
          );
          cleaned.push({
            templateId: entry.templateId,
            enabled: entry.enabled,
            ...(nextDeps.length > 0 ? { dependsOnTemplateIds: nextDeps } : {}),
          });
        } else {
          cleaned.push(entry);
        }
      }
      if (changed) {
        this.saveAutoRunTemplateOrder(cleaned);
      }
    }
    return true;
  }

  public static resetBuiltinTemplate(id: string): ProcessingTemplate {
    const builtin = getBuiltinProcessingTemplateById(id.trim());
    if (!builtin) {
      throw new Error(
        getString("template-error-builtin-not-found", { args: { id } }),
      );
    }
    const previous =
      this.getTemplate(builtin.id) ||
      readStoredTemplates().find((item) => item.id === builtin.id);
    const restored = cloneProcessingTemplate(builtin);
    restored.pdfModeOverride = newTemplatePdfMode();
    const aliases = [
      ...new Set([
        ...(previous?.identifierAliases || []),
        ...(previous?.identifier && previous.identifier !== builtin.id
          ? [previous.identifier]
          : []),
      ]),
    ];
    restored.identifier = builtin.id;
    restored.identifierAliases = aliases;
    const raw = getPref("processingTemplates") || "";
    const entries = raw.trim() ? (JSON.parse(raw) as unknown[]) : [];
    const stored = readStoredTemplates();
    const remaining = entries.filter(
      (_entry, index) => stored[index].id !== builtin.id,
    );
    const saved = this.saveTemplate(restored);
    setPref(
      "processingTemplates",
      JSON.stringify(aliases.length ? [...remaining, saved] : remaining),
    );
    invalidateTemplateCaches();
    return saved;
  }

  public static restoreBuiltinTemplates(): void {
    // Validate all reserved identities before changing any preferences.
    const all = mergeStoredWithBuiltinTemplates(readStoredTemplates());
    const owners = new Map<string, string>();
    for (const item of all) {
      for (const value of [
        item.id,
        item.identifier || item.id,
        ...(item.identifierAliases || []),
      ]) {
        const key = value.toLowerCase();
        if (owners.has(key) && owners.get(key) !== item.id)
          throw new Error(getString("settings-templates-identifier-duplicate"));
        owners.set(key, item.id);
      }
    }
    for (const builtin of getBuiltinProcessingTemplates())
      this.resetBuiltinTemplate(builtin.id);
  }

  public static importTemplates(jsonStr: string): ProcessingTemplate[] {
    const imported = importTemplatesFromJson(jsonStr);
    const saved: ProcessingTemplate[] = [];
    for (const template of imported) {
      template.pdfModeOverride ||= newTemplatePdfMode();
      saved.push(this.saveTemplate(template));
    }
    return saved;
  }

  public static exportTemplate(id: string): string | null {
    const template = this.getTemplate(id);
    if (!template) return null;
    return exportTemplateJson(template);
  }

  public static exportAllTemplates(): string {
    return exportAllTemplatesJson(this.listTemplates());
  }

  public static getAutoRunTemplateOrder(): AutoRunTemplateEntry[] {
    const raw = getPref("autoRunTemplateOrder");
    if (!raw || !raw.trim()) return [];
    try {
      const parsed: unknown = JSON.parse(raw);
      return normalizeAutoRunTemplateEntries(parsed);
    } catch {
      return [];
    }
  }

  public static listEnabledAutoRunTemplates(): ProcessingTemplate[] {
    const active: ProcessingTemplate[] = [];
    for (const entry of this.getAutoRunTemplateOrder()) {
      if (!entry.enabled) continue;
      const template = this.getTemplate(entry.templateId);
      if (template?.enabled) active.push(template);
    }
    return active;
  }

  public static saveAutoRunTemplateOrder(
    entries: AutoRunTemplateEntry[],
  ): AutoRunTemplateEntry[] {
    const normalized = normalizeAutoRunTemplateEntries(entries);
    setPref("autoRunTemplateOrder", JSON.stringify(normalized));
    return normalized;
  }

  public static getAutoScanIncludeCollections(): number[] {
    const raw = getPref("autoScanIncludeCollections");
    if (!raw || !raw.trim()) return [];
    try {
      return normalizeNumberArray(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  public static saveAutoScanIncludeCollections(ids: number[]): number[] {
    const normalized = normalizeNumberArray(ids);
    setPref("autoScanIncludeCollections", JSON.stringify(normalized));
    return normalized;
  }

  public static getAutoScanExcludeCollections(): number[] {
    const raw = getPref("autoScanExcludeCollections");
    if (!raw || !raw.trim()) return [];
    try {
      return normalizeNumberArray(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  public static saveAutoScanExcludeCollections(ids: number[]): number[] {
    const normalized = normalizeNumberArray(ids);
    setPref("autoScanExcludeCollections", JSON.stringify(normalized));
    return normalized;
  }
}
