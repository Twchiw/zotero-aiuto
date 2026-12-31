import { getString } from "../../../utils/locale";
import { parseMineruServerUrl } from "../../mineruConfig";
import {
  getPref,
  getUserPref,
  clearPref,
  setPref,
  type PrefKey,
} from "../../../utils/prefs";
import { LLMEndpointManager, type LLMEndpoint } from "../../llmEndpointManager";
import { parseCustomRequestHeaders } from "../../llmproviders/shared/requestHeaders";
import { normalizeReasoningEffortSetting } from "../../llmproviders/shared/reasoning";
import { getBuiltinProcessingTemplates } from "../../templates/builtinTemplates";
import { normalizeProcessingTemplate } from "../../templates/templateStore";
import { referencedOutputSteps } from "../../templates/templateRenderer";
import { listTemplateOutputs } from "../../templates/templateOutputs";
import {
  getTemplateIdentifiers,
  type ProcessingTemplate,
  type TemplateAction,
  type AutoRunTemplateEntry,
  type SkipCondition,
} from "../../templates/types";

export const EXPORT_PREF_KEYS: readonly PrefKey[] = [
  "llmEndpoints",
  "llmRoutingStrategy",
  "maxApiSwitchCount",
  "temperature",
  "enableTemperature",
  "maxTokens",
  "enableMaxTokens",
  "topP",
  "enableTopP",
  "reasoningEffort",
  "stream",
  "enablePromptCacheOptimization",
  "requestTimeout",
  "autoContinuationRounds",
  "mineruRetryCount",
  "mineruFailureFallback",
  "newTemplatePdfProcessMode",
  "mineruServiceMode",
  "mineruCustomApiUrl",
  "mineruCustomApiFormat",
  "mineruCustomApiKey",
  "mineruApiKey",
  "mineruModelVersion",
  "mineruSaveMarkdown",
  "mineruSaveAsAttachment",
  "mineruFileNameMode",
  "mineruMaxImages",
  "globalSystemPrompt",
  "outputLanguage",
  "maxTextChars",
  "processingTemplates",
  "deletedBuiltinTemplateIds",
  "autoRunTemplateOrder",
  "autoScanIncludeCollections",
  "autoScanExcludeCollections",
  "maxRetries",
  "batchSize",
  "batchInterval",
  "autoScan",
  "autoDownloadMissingPdf",
  "enablePdfSizeLimit",
  "maxPdfSizeMB",
  "theme",
  "openTaskPanelOnSummon",
];

const BOOLEAN_PREF_KEYS: ReadonlySet<PrefKey> = new Set<PrefKey>([
  "enableTemperature",
  "enableMaxTokens",
  "enableTopP",
  "stream",
  "enablePromptCacheOptimization",
  "mineruSaveMarkdown",
  "mineruSaveAsAttachment",
  "autoScan",
  "autoDownloadMissingPdf",
  "enablePdfSizeLimit",
  "openTaskPanelOnSummon",
]);

export const PRIVATE_PREF_KEYS = new Set<PrefKey>([
  "mineruServiceMode",
  "mineruApiKey",
  "mineruCustomApiKey",
  "mineruCustomApiUrl",
  "globalSystemPrompt",
  "processingTemplates",
  "deletedBuiltinTemplateIds",
  "autoRunTemplateOrder",
  "autoScanIncludeCollections",
  "autoScanExcludeCollections",
  "autoScan",
]);

export type ExportMode = "shared" | "backup";

export function sharedEndpoints(raw: unknown) {
  const endpoints = JSON.parse(String(raw ?? "[]"));
  if (!Array.isArray(endpoints)) {
    throw new Error(getString("settings-data-import-endpoint-invalid"));
  }
  return endpoints.map((endpoint: LLMEndpoint) => {
    const { id, providerType, name, model, reasoningEffort, enabled } =
      endpoint;
    if (
      typeof id !== "string" ||
      !id.trim() ||
      !LLMEndpointManager.providerTypes().includes(providerType) ||
      typeof name !== "string" ||
      !name.trim() ||
      typeof model !== "string" ||
      !model.trim() ||
      typeof enabled !== "boolean" ||
      (reasoningEffort !== undefined &&
        normalizeReasoningEffortSetting(reasoningEffort) !== reasoningEffort)
    ) {
      throw new Error(getString("settings-data-import-endpoint-invalid"));
    }
    return {
      id: id.trim(),
      providerType,
      name,
      model,
      reasoningEffort,
      enabled,
    };
  });
}

function mergeSharedEndpoints(raw: unknown) {
  const local = JSON.parse(getPref("llmEndpoints") ?? "[]") as LLMEndpoint[];
  const byId = new Map(local.map((endpoint) => [endpoint.id, endpoint]));
  for (const item of parseArray(String(raw))) {
    check(
      isRecord(item) && Object.keys(item).every((key) => endpointKeys.has(key)),
      "endpoint-invalid",
    );
    for (const key of [
      "apiUrl",
      "apiKey",
      "customHeaders",
      "createdAt",
      "updatedAt",
    ]) {
      check(
        item[key] === undefined || typeof item[key] === "string",
        "endpoint-invalid",
      );
    }
    if (item.apiUrl) checkUrl(String(item.apiUrl));
    parseCustomRequestHeaders(item.customHeaders);
  }
  const imported = sharedEndpoints(raw);
  if (!imported.length)
    return { json: getPref("llmEndpoints") ?? "[]", needsSetup: false };
  const ids = new Set<string>();
  let needsSetup = false;
  const merged = imported.map((endpoint) => {
    const existing = byId.get(endpoint.id);
    if (
      ids.has(endpoint.id) ||
      (existing && existing.providerType !== endpoint.providerType)
    ) {
      throw new Error(getString("settings-data-import-endpoint-conflict"));
    }
    ids.add(endpoint.id);
    const result = {
      ...existing,
      ...endpoint,
      apiUrl: existing?.apiUrl ?? "",
      apiKey: existing?.apiKey ?? "",
      customHeaders: existing?.customHeaders ?? "",
    };
    if (!existing || !LLMEndpointManager.isEndpointUsable(result)) {
      result.enabled = false;
      needsSetup = true;
    }
    return result;
  });
  return {
    json: JSON.stringify([
      ...merged,
      ...local.filter((endpoint) => !ids.has(endpoint.id)),
    ]),
    needsSetup,
  };
}

const choices: Partial<Record<PrefKey, string[]>> = {
  llmRoutingStrategy: ["priority", "roundRobin"],
  mineruFailureFallback: ["text", "stop"],
  newTemplatePdfProcessMode: ["base64", "text", "mineru"],
  mineruServiceMode: ["official", "custom"],
  mineruCustomApiFormat: ["file-parse", "v1", "v4", "v4.1.7"],
  mineruModelVersion: ["vlm", "pipeline"],
  mineruFileNameMode: ["citationKey-title", "citationKey", "title"],
  theme: ["auto", "light", "dark"],
};

const ranges: Partial<Record<PrefKey, [number, number]>> = {
  temperature: [0, 2],
  topP: [0, 1],
  maxTokens: [1, 2147483647],
  maxApiSwitchCount: [1, 2147483647],
  requestTimeout: [6000, 2147483647],
  autoContinuationRounds: [0, 10],
  batchSize: [1, 2147483647],
  batchInterval: [1, 2147483],
  maxRetries: [0, 2147483647],
  mineruRetryCount: [0, 2147483647],
  mineruMaxImages: [0, 2147483647],
  maxTextChars: [0, 2147483647],
  maxPdfSizeMB: [1, 2147483647],
};
const INTEGER_PREF_KEYS = new Set<PrefKey>([
  "mineruRetryCount",
  "mineruMaxImages",
  "maxTextChars",
  "maxPdfSizeMB",
]);
type Value = string | boolean | number;

function check(valid: boolean, reason = "invalid"): asserts valid {
  if (!valid) throw new Error(getString("settings-data-import-" + reason));
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isList<T>(
  value: unknown,
  valid: (item: unknown) => item is T,
): value is T[] {
  return Array.isArray(value) && value.every(valid);
}

function isId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseArray(raw: string): unknown[] {
  const items: unknown = JSON.parse(raw);
  check(Array.isArray(items), "array");
  return items;
}

function checkUrl(value: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(getString("settings-data-import-url"));
  }
  check(
    /^https?:\/\//i.test(value) &&
      !/\s/.test(value) &&
      !url.username &&
      !url.password,
    "url",
  );
}

const endpointKeys = new Set([
  "id",
  "name",
  "providerType",
  "apiUrl",
  "apiKey",
  "model",
  "customHeaders",
  "reasoningEffort",
  "enabled",
  "createdAt",
  "updatedAt",
]);

function prepareBackupEndpoints(raw: string) {
  const endpoints = parseArray(raw);
  let needsSetup = false;
  const ids = new Set<string>();
  for (const item of endpoints) {
    check(
      isRecord(item) && Object.keys(item).every((key) => endpointKeys.has(key)),
      "endpoint-invalid",
    );
    const endpoint = item as unknown as LLMEndpoint;
    check(
      isText(endpoint.id) &&
        endpoint.id === endpoint.id.trim() &&
        isText(endpoint.name) &&
        isText(endpoint.model) &&
        LLMEndpointManager.providerTypes().includes(endpoint.providerType) &&
        typeof endpoint.enabled === "boolean" &&
        typeof endpoint.apiKey === "string" &&
        typeof endpoint.apiUrl === "string" &&
        (endpoint.customHeaders === undefined ||
          typeof endpoint.customHeaders === "string") &&
        (endpoint.reasoningEffort === undefined ||
          normalizeReasoningEffortSetting(endpoint.reasoningEffort) ===
            endpoint.reasoningEffort) &&
        (endpoint.createdAt === undefined || isText(endpoint.createdAt)) &&
        (endpoint.updatedAt === undefined || isText(endpoint.updatedAt)),
      "endpoint-invalid",
    );
    check(!ids.has(endpoint.id), "endpoint-conflict");
    ids.add(endpoint.id);
    if (endpoint.apiUrl) checkUrl(endpoint.apiUrl);
    check(!endpoint.enabled || !!endpoint.apiUrl, "endpoint-invalid");
    if (endpoint.enabled && !LLMEndpointManager.isEndpointUsable(endpoint)) {
      endpoint.enabled = false;
      needsSetup = true;
    }
    parseCustomRequestHeaders(endpoint.customHeaders);
  }
  return { json: needsSetup ? JSON.stringify(endpoints) : raw, needsSetup };
}

function hasOnlyKeys(value: unknown, keys: readonly string[]): boolean {
  return (
    isRecord(value) && Object.keys(value).every((key) => keys.includes(key))
  );
}

const actionKeys = {
  writeNote: [
    "titleTemplate",
    "noteTags",
    "contentSource",
    "stepId",
    "enableSlotResume",
  ],
  writeMarkdown: [
    "destination",
    "folderPath",
    "fileNameTemplate",
    "attachmentTags",
    "contentSource",
    "stepId",
  ],
  writeField: [
    "mode",
    "targetType",
    "fieldName",
    "contentSource",
    "stepId",
    "sourceStepId",
    "mappings",
  ],
  addTags: ["sourceStepId", "allowCreateNew", "excludeTagPrefixes"],
  assignCollections: [
    "sourceStepId",
    "allowMultiple",
    "scopeCollectionIds",
    "excludedCollectionIds",
    "allowCreateSubcollection",
    "createUnderParentIds",
    "maxNewDepth",
    "removeFromSourceCollectionIds",
  ],
};

function validateOutputReferences(
  source: string | undefined,
  steps: Set<string>,
): void {
  if (source)
    check(
      referencedOutputSteps(source).every((id) => steps.has(id)),
      "dependency",
    );
}

function validateAction(
  action: TemplateAction,
  steps: Set<string>,
  currentStep?: string,
): void {
  check(
    isRecord(action) &&
      Object.hasOwn(actionKeys, action.type) &&
      hasOnlyKeys(action, ["type", "writeMode", ...actionKeys[action.type]]) &&
      ["append", "overwrite", "createNew", "fillEmpty"].includes(
        action.writeMode,
      ),
    "template",
  );
  if ("stepId" in action)
    check(
      action.stepId === undefined ||
        (isText(action.stepId) && steps.has(action.stepId)),
      "dependency",
    );
  if ("sourceStepId" in action)
    check(
      action.sourceStepId === undefined ||
        (isText(action.sourceStepId) && steps.has(action.sourceStepId)),
      "dependency",
    );
  if (action.type === "addTags" || action.type === "assignCollections") {
    check(
      steps.has(action.sourceStepId) &&
        ["append", "overwrite"].includes(action.writeMode),
      "template",
    );
    if (action.type === "addTags")
      check(
        typeof action.allowCreateNew === "boolean" &&
          (action.excludeTagPrefixes === undefined ||
            isList(action.excludeTagPrefixes, isText)),
        "template",
      );
    else
      check(
        typeof action.allowMultiple === "boolean" &&
          typeof action.allowCreateSubcollection === "boolean" &&
          (action.maxNewDepth === undefined || isId(action.maxNewDepth)) &&
          [
            action.scopeCollectionIds,
            action.excludedCollectionIds,
            action.removeFromSourceCollectionIds,
          ].every((ids) => ids === undefined || isList(ids, isId)) &&
          (action.createUnderParentIds === undefined ||
            (Array.isArray(action.createUnderParentIds) &&
              action.createUnderParentIds.every(
                (id) => id === null || isId(id),
              ))),
        "template",
      );
    return;
  }
  check(["merged", "step"].includes(action.contentSource), "template");
  if (action.type === "writeField" && action.mode === "json") {
    check(
      !!(action.sourceStepId || action.stepId || currentStep),
      "dependency",
    );
  } else if (action.contentSource === "step") {
    check(!!(action.stepId || currentStep), "dependency");
  }
  if (action.type === "writeNote")
    validateOutputReferences(action.titleTemplate, steps);
  if (action.type === "writeMarkdown")
    validateOutputReferences(action.fileNameTemplate, steps);
  if (action.type === "writeNote")
    check(
      (action.enableSlotResume === undefined ||
        typeof action.enableSlotResume === "boolean") &&
        (action.noteTags === undefined || isList(action.noteTags, isText)),
      "template",
    );
  if (action.type === "writeField") {
    check(
      typeof action.fieldName === "string" &&
        ["standardField", "extraKey"].includes(action.targetType) &&
        ["append", "overwrite", "fillEmpty"].includes(action.writeMode) &&
        (action.mode === undefined || ["text", "json"].includes(action.mode)),
      "template",
    );
    if (action.mode === "json" || action.mappings !== undefined) {
      check(
        Array.isArray(action.mappings) &&
          (action.mode !== "json" || action.mappings.length > 0) &&
          action.mappings.every(
            (m) =>
              hasOnlyKeys(m, [
                "jsonKey",
                "fieldName",
                "targetType",
                "writeMode",
              ]) &&
              isText(m?.jsonKey) &&
              isText(m.fieldName) &&
              ["standardField", "extraKey"].includes(m.targetType) &&
              ["append", "overwrite", "fillEmpty"].includes(m.writeMode),
          ),
        "template",
      );
    }
    if (action.mode !== "json") check(isText(action.fieldName), "template");
  } else {
    check(
      ["append", "overwrite", "createNew"].includes(action.writeMode) &&
        (action.type === "writeNote"
          ? typeof action.titleTemplate === "string"
          : action.type === "writeMarkdown" &&
            ["attachment", "localFolder"].includes(action.destination) &&
            (action.folderPath === undefined ||
              typeof action.folderPath === "string") &&
            (action.attachmentTags === undefined ||
              isList(action.attachmentTags, isText))),
      "template",
    );
  }
}

function validateCondition(condition: SkipCondition): boolean {
  if (!isRecord(condition) || typeof condition.enabled !== "boolean")
    return false;
  const fields = (keys: string[]) =>
    hasOnlyKeys(condition, ["type", "enabled", ...keys]);
  switch (condition.type) {
    case "allOutputs":
    case "anyOutput":
    case "noteExists":
    case "markdownExists":
      return fields([]);
    case "outputExists":
      return fields(["outputKey"]) && typeof condition.outputKey === "string";
    case "noteTitleMatch":
      return (
        fields(["pattern", "matchMode"]) &&
        typeof condition.pattern === "string" &&
        ["template", "regex"].includes(condition.matchMode)
      );
    case "fieldNotEmpty":
    case "fieldEmpty":
    case "fieldContains":
      return (
        fields(["fieldName", "targetType", "value"]) &&
        typeof condition.fieldName === "string" &&
        ["standardField", "extraKey"].includes(condition.targetType) &&
        (condition.value === undefined || typeof condition.value === "string")
      );
    case "tagContains":
    case "tagPrefix":
    case "hasNonEmptyTags":
      return (
        fields(["value", "ignorePrefixes"]) &&
        (condition.value === undefined ||
          typeof condition.value === "string") &&
        (condition.ignorePrefixes === undefined ||
          isList(condition.ignorePrefixes, isText))
      );
    case "inTargetCollections":
    case "outsideTargetCollections":
      return (
        fields(["collectionIds", "rootCollectionId"]) &&
        (condition.collectionIds === undefined ||
          isList(condition.collectionIds, isId)) &&
        (condition.rootCollectionId === undefined ||
          isId(condition.rootCollectionId))
      );
    default:
      return false;
  }
}

function validateTemplates(raw: string): void {
  const ids = new Set<string>();
  for (const item of parseArray(raw)) {
    check(
      isRecord(item) &&
        hasOnlyKeys(item, [
          "id",
          "identifier",
          "identifierAliases",
          "name",
          "description",
          "enabled",
          "builtin",
          "endpointId",
          "outputLanguage",
          "generationOverrides",
          "pdfModeOverride",
          "systemPromptMode",
          "systemPrompt",
          "sendMineruImages",
          "inputs",
          "runStrategy",
          "skipRules",
          "steps",
          "finalActions",
          "registerStatusColumn",
        ]),
      "template",
    );
    const template = item as unknown as ProcessingTemplate;
    const { inputs, steps, skipRules, finalActions } = template;
    check(
      (template.identifierAliases === undefined ||
        (isList(template.identifierAliases, isText) &&
          template.identifierAliases.every((alias) =>
            /^[A-Za-z0-9_-]+$/.test(alias),
          ))) &&
        isText(template.id) &&
        template.id === template.id.trim() &&
        !ids.has(template.id) &&
        isText(template.name) &&
        typeof template.enabled === "boolean" &&
        (template.endpointId === undefined || isText(template.endpointId)) &&
        (template.pdfModeOverride === undefined ||
          choices.newTemplatePdfProcessMode!.includes(
            template.pdfModeOverride,
          )) &&
        (template.runStrategy === undefined ||
          ["auto", "always", "custom"].includes(template.runStrategy)) &&
        (template.systemPromptMode === undefined ||
          ["inherit", "append", "override"].includes(
            template.systemPromptMode,
          )) &&
        hasOnlyKeys(inputs, [
          "metadataAndAbstract",
          "itemFields",
          "extraKeys",
          "existingNotes",
          "itemTags",
          "libraryAllTags",
          "libraryAllCollections",
          "attachmentFulltext",
        ]) &&
        isList(inputs.itemFields, isText) &&
        isList(inputs.extraKeys, isText) &&
        [
          inputs.metadataAndAbstract,
          inputs.itemTags,
          inputs.libraryAllTags,
          inputs.libraryAllCollections,
          inputs.attachmentFulltext,
        ].every((v) => typeof v === "boolean") &&
        hasOnlyKeys(skipRules, ["enabled", "logic", "conditions"]) &&
        typeof skipRules.enabled === "boolean" &&
        ["AND", "OR"].includes(skipRules.logic) &&
        Array.isArray(skipRules.conditions) &&
        skipRules.conditions.every(validateCondition) &&
        Array.isArray(steps) &&
        steps.length > 0 &&
        Array.isArray(finalActions),
      "template",
    );
    for (const key of ["builtin", "sendMineruImages", "registerStatusColumn"]) {
      check(
        item[key] === undefined || typeof item[key] === "boolean",
        "template",
      );
    }
    for (const key of [
      "description",
      "outputLanguage",
      "systemPrompt",
      "identifier",
    ]) {
      check(
        item[key] === undefined || typeof item[key] === "string",
        "template",
      );
    }
    if (inputs.existingNotes !== undefined) {
      const notes = inputs.existingNotes;
      check(
        hasOnlyKeys(notes, [
          "enabled",
          "titlePattern",
          "matchMode",
          "maxChars",
        ]) &&
          typeof notes.enabled === "boolean" &&
          (notes.matchMode === undefined ||
            ["regex", "template"].includes(notes.matchMode)) &&
          (notes.titlePattern === undefined ||
            typeof notes.titlePattern === "string") &&
          (notes.maxChars === undefined || isId(notes.maxChars)),
        "template",
      );
    }
    if (template.generationOverrides !== undefined) {
      const overrides = template.generationOverrides;
      check(
        hasOnlyKeys(overrides, [
          "temperature",
          "topP",
          "maxOutputTokens",
          "reasoningEffort",
        ]) &&
          (overrides.temperature === undefined ||
            (typeof overrides.temperature === "number" &&
              overrides.temperature >= 0 &&
              overrides.temperature <= 2)) &&
          (overrides.topP === undefined ||
            (typeof overrides.topP === "number" &&
              overrides.topP > 0 &&
              overrides.topP <= 1)) &&
          (overrides.maxOutputTokens === undefined ||
            isId(overrides.maxOutputTokens)) &&
          (overrides.reasoningEffort === undefined ||
            normalizeReasoningEffortSetting(overrides.reasoningEffort) ===
              overrides.reasoningEffort),
        "template",
      );
    }
    ids.add(template.id);
    const stepIds = new Set<string>();
    for (const step of steps) {
      check(
        hasOnlyKeys(step, [
          "id",
          "name",
          "mode",
          "sectionTitleTemplate",
          "includeInMergedOutput",
          "promptTemplate",
          "chapterConfig",
          "actions",
        ]) &&
          (step.sectionTitleTemplate === undefined ||
            typeof step.sectionTitleTemplate === "string") &&
          isText(step.id) &&
          step.id === step.id.trim() &&
          isText(step.name) &&
          isText(step.promptTemplate) &&
          typeof step.includeInMergedOutput === "boolean" &&
          ["single", "chapter_loop"].includes(step.mode) &&
          (step.actions === undefined || Array.isArray(step.actions)),
        "template",
      );
      check(!stepIds.has(step.id), "template");
      stepIds.add(step.id);
      if (step.mode === "chapter_loop" || step.chapterConfig !== undefined) {
        const config = step.chapterConfig;
        check(
          !!config &&
            hasOnlyKeys(config, [
              "planningPreference",
              "chapterTitleTemplate",
              "maxChapters",
              "contextPolicy",
              "concurrency",
              "confirmChaptersBeforeRun",
            ]) &&
            (config.confirmChaptersBeforeRun === undefined ||
              typeof config.confirmChaptersBeforeRun === "boolean") &&
            (config.planningPreference === undefined ||
              typeof config.planningPreference === "string") &&
            (config.chapterTitleTemplate === undefined ||
              typeof config.chapterTitleTemplate === "string") &&
            isId(config.maxChapters) &&
            config.maxChapters <= 24 &&
            ["none", "full_history"].includes(config.contextPolicy) &&
            (config.concurrency === undefined ||
              (isId(config.concurrency) && config.concurrency <= 8)),
          "template",
        );
      }
    }
    const available = new Set<string>();
    if (inputs.existingNotes?.matchMode !== "regex")
      validateOutputReferences(inputs.existingNotes?.titlePattern, available);
    for (const condition of skipRules.conditions) {
      if (
        condition.type === "noteTitleMatch" &&
        condition.matchMode === "template"
      )
        validateOutputReferences(condition.pattern, available);
    }
    for (const step of steps) {
      for (const source of [
        step.promptTemplate,
        step.sectionTitleTemplate,
        step.chapterConfig?.planningPreference,
        step.chapterConfig?.chapterTitleTemplate,
      ]) {
        validateOutputReferences(source, available);
      }
      available.add(step.id);
      for (const action of step.actions ?? [])
        validateAction(action, available, step.id);
    }
    for (const action of finalActions) validateAction(action, stepIds);
    // Exercise the same normalization and validation used when preferences are read.
    let normalized: ProcessingTemplate;
    try {
      normalized = normalizeProcessingTemplate(template);
    } catch {
      throw new Error(getString("settings-data-import-template"));
    }
    if (normalized.runStrategy === "custom" && normalized.skipRules.enabled) {
      const outputKeys = new Set(
        listTemplateOutputs(normalized).map((output) => output.key),
      );
      for (const condition of normalized.skipRules.conditions) {
        if (condition.type === "outputExists" && condition.enabled) {
          check(outputKeys.has(condition.outputKey), "dependency");
        }
      }
    }
  }
}

function validateValue(key: PrefKey, value: unknown): Value {
  if (BOOLEAN_PREF_KEYS.has(key)) {
    check(typeof value === "boolean", "boolean");
    return value;
  }
  const range = ranges[key];
  if (range) {
    const numeric = INTEGER_PREF_KEYS.has(key);
    const decimal = key === "temperature" || key === "topP";
    check(
      numeric
        ? typeof value === "number"
        : typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value),
      "number",
    );
    const n = Number(value);
    check(
      (decimal || Number.isInteger(n)) && n >= range[0] && n <= range[1],
      "range",
    );
    return numeric ? n : String(value);
  }
  check(typeof value === "string", "string");
  const options = choices[key];
  if (options) check(options.includes(value), "choice");
  if (key === "reasoningEffort")
    check(normalizeReasoningEffortSetting(value) === value, "choice");
  if (key === "mineruCustomApiUrl" && value) {
    checkUrl(value);
    parseMineruServerUrl(value);
  }

  if (key === "processingTemplates") validateTemplates(value);
  if (key === "deletedBuiltinTemplateIds") {
    const builtins = new Set(getBuiltinProcessingTemplates().map((t) => t.id));
    check(
      parseArray(value).every((id) => isText(id) && builtins.has(id)),
      "template",
    );
  }
  if (
    key === "autoScanIncludeCollections" ||
    key === "autoScanExcludeCollections"
  ) {
    check(parseArray(value).every(isId), "collection");
  }
  if (key === "autoRunTemplateOrder") {
    const earlier = new Set<string>();
    for (const entry of parseArray(value)) {
      check(
        isRecord(entry) &&
          hasOnlyKeys(entry, [
            "templateId",
            "enabled",
            "dependsOnTemplateIds",
          ]) &&
          isText(entry.templateId) &&
          !earlier.has(entry.templateId) &&
          typeof entry.enabled === "boolean" &&
          (entry.dependsOnTemplateIds === undefined ||
            (isList(entry.dependsOnTemplateIds, isText) &&
              entry.dependsOnTemplateIds.every((id) => earlier.has(id)))),
        "dependency",
      );
      earlier.add(entry.templateId);
    }
  }
  return value;
}

function validateReferences(values: Map<PrefKey, Value>): void {
  if (
    ![
      "processingTemplates",
      "deletedBuiltinTemplateIds",
      "autoRunTemplateOrder",
      "llmEndpoints",
    ].some((k) => values.has(k as PrefKey))
  )
    return;
  const read = (key: PrefKey) =>
    String(values.get(key) ?? getPref(key) ?? "[]");
  const templates = new Map(
    getBuiltinProcessingTemplates().map((t) => [t.id, t]),
  );
  for (const t of JSON.parse(
    read("processingTemplates"),
  ) as ProcessingTemplate[])
    templates.set(t.id, t);
  if (values.has("processingTemplates")) {
    const owners = new Map<string, string>();
    for (const template of templates.values()) {
      for (const identifier of getTemplateIdentifiers(template)) {
        const key = identifier.trim().toLowerCase();
        const owner = owners.get(key);
        if (owner && owner !== template.id) {
          throw new Error(
            "processingTemplates · " +
              getString("settings-templates-identifier-duplicate"),
          );
        }
        owners.set(key, template.id);
      }
    }
  }
  for (const id of JSON.parse(read("deletedBuiltinTemplateIds")))
    templates.delete(id);
  const endpoints = new Set(
    (JSON.parse(read("llmEndpoints")) as LLMEndpoint[]).map((e) => e.id),
  );
  for (const t of templates.values()) {
    if (t.endpointId && !endpoints.has(t.endpointId))
      throw new Error(
        "processingTemplates · " + getString("settings-data-import-dependency"),
      );
  }
  const active = new Set<string>();
  for (const entry of JSON.parse(
    read("autoRunTemplateOrder"),
  ) as AutoRunTemplateEntry[]) {
    const template = templates.get(entry.templateId);
    if (
      !template ||
      (entry.enabled &&
        template.enabled &&
        entry.dependsOnTemplateIds?.some((id) => !active.has(id)))
    )
      throw new Error(
        "autoRunTemplateOrder · " +
          getString("settings-data-import-dependency"),
      );
    if (entry.enabled && template.enabled) active.add(entry.templateId);
  }
}

export interface ImportPreview {
  raw: string;
  changes: { key: PrefKey; previous: Value | undefined; value: Value }[];
  needsSetup: boolean;
  snapshot: string;
}

export function previewSettings(raw: string): ImportPreview {
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new Error(getString("settings-data-import-json"));
  }
  check(isRecord(obj), "object-required");
  if (
    obj.exportMode !== undefined &&
    obj.exportMode !== "shared" &&
    obj.exportMode !== "backup"
  ) {
    throw new Error("exportMode · " + getString("settings-data-import-choice"));
  }
  const shared = obj.exportMode === "shared";
  const values = new Map<PrefKey, Value>();
  const errors: string[] = [];
  let needsSetup = false;
  for (const [name, value] of Object.entries(obj)) {
    if (name === "exportMode") continue;
    const key = name as PrefKey;
    if (!EXPORT_PREF_KEYS.includes(key)) {
      errors.push(name + " · " + getString("settings-data-import-unknown"));
      continue;
    }
    try {
      if (key === "llmEndpoints") {
        check(typeof value === "string", "endpoint-invalid");
        const merged = shared
          ? mergeSharedEndpoints(value)
          : prepareBackupEndpoints(value);
        // Shared imports never replace local URLs, headers or credentials.
        for (const endpoint of JSON.parse(merged.json) as LLMEndpoint[]) {
          if (endpoint.enabled) checkUrl(endpoint.apiUrl);
        }
        values.set(key, merged.json);
        needsSetup = merged.needsSetup;
      } else {
        const validated = validateValue(key, value);
        if (!shared || !PRIVATE_PREF_KEYS.has(key)) values.set(key, validated);
      }
    } catch (error) {
      const reason =
        isRecord(error) &&
        typeof error.message === "string" &&
        error.name === "Error"
          ? error.message
          : getString("settings-data-import-invalid-value");
      errors.push(name + " · " + reason);
    }
  }
  if (errors.length) throw new Error(errors.join("\n"));
  if (
    values.get("mineruServiceMode") === "custom" ||
    values.has("mineruCustomApiUrl")
  ) {
    const mode =
      values.get("mineruServiceMode") ?? getPref("mineruServiceMode");
    if (
      mode === "custom" &&
      !(values.get("mineruCustomApiUrl") ?? getPref("mineruCustomApiUrl"))
    ) {
      throw new Error(
        "mineruServiceMode / mineruCustomApiUrl · " +
          getString("mineru-error-server-url-missing"),
      );
    }
  }
  validateReferences(values);
  const changes = Array.from(values, ([key, value]) => ({
    key,
    value,
    previous: getPref(key),
  })).filter((change) => change.previous !== change.value);
  const snapshot = JSON.stringify(EXPORT_PREF_KEYS.map((key) => getPref(key)));
  return { raw, changes, needsSetup, snapshot };
}

export function applySettings(preview: ImportPreview) {
  const current = previewSettings(preview.raw);
  check(
    current.snapshot === preview.snapshot &&
      JSON.stringify(current.changes) === JSON.stringify(preview.changes),
    "stale",
  );
  const originals = current.changes.map(({ key }) => ({
    key,
    value: getUserPref(key),
  }));
  let attempted = 0;
  try {
    for (const { key, value } of current.changes) {
      attempted++;
      setPref(key, value);
      check(getPref(key) === value, "write");
    }
  } catch {
    const failed: PrefKey[] = [];
    for (const { key, value } of originals.slice(0, attempted).reverse()) {
      try {
        if (getUserPref(key) === value) continue;
        if (value === undefined) clearPref(key);
        else setPref(key, value);
        if (getUserPref(key) !== value) failed.push(key);
      } catch {
        failed.push(key);
      }
    }
    if (failed.length)
      throw new Error(
        getString("settings-data-import-rollback") + " " + failed.join(", "),
      );
    throw new Error(
      current.changes[attempted - 1].key +
        " · " +
        getString("settings-data-import-write"),
    );
  }
  return { count: current.changes.length, needsSetup: current.needsSetup };
}

function describeUrl(value: string): string {
  const url = new URL(value);
  return url.origin + url.pathname;
}

function describeValue(
  key: PrefKey,
  value: Value | undefined,
  pdfMode: string,
): string {
  if (value === undefined || value === "") return "—";
  if (key === "llmEndpoints") {
    try {
      const endpoints = JSON.parse(String(value)) as LLMEndpoint[];
      return (
        endpoints
          .map((e) => {
            const target = e.apiUrl ? describeUrl(e.apiUrl) : "—";
            return [
              e.id,
              e.providerType,
              e.model,
              target,
              e.enabled ? "✓" : "×",
            ].join(" ");
          })
          .join(" / ") || "—"
      );
    } catch {
      return getString("settings-data-import-hidden");
    }
  }
  if (key === "mineruCustomApiUrl") {
    try {
      return describeUrl(String(value));
    } catch {
      return getString("settings-data-import-hidden");
    }
  }
  if (
    key === "mineruApiKey" ||
    key === "mineruCustomApiKey" ||
    key === "globalSystemPrompt"
  ) {
    return getString("settings-data-import-hidden");
  }
  if (key === "processingTemplates" || key === "autoRunTemplateOrder") {
    try {
      return (
        JSON.parse(String(value))
          .map((entry: ProcessingTemplate & AutoRunTemplateEntry) =>
            entry.id
              ? entry.id +
                " → " +
                (entry.endpointId ?? getString("settings-data-import-route")) +
                " · PDF " +
                (entry.pdfModeOverride ?? pdfMode) +
                " " +
                (entry.enabled ? "✓" : "×")
              : entry.templateId +
                " " +
                (entry.enabled ? "✓" : "×") +
                (entry.dependsOnTemplateIds?.length
                  ? " ← " + entry.dependsOnTemplateIds.join(", ")
                  : ""),
          )
          .join(", ") || "—"
      );
    } catch {
      return getString("settings-data-import-hidden");
    }
  }
  return String(value);
}

function changedFields(
  before: unknown,
  after: unknown,
  path: string,
): string[] {
  if (before === after) return [];
  if (Array.isArray(before) && Array.isArray(after)) {
    if (before.length !== after.length) return [path];
    return before.flatMap((item, index) =>
      changedFields(item, after[index], path + "[" + index + "]"),
    );
  }
  if (isRecord(before) && isRecord(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return Array.from(keys).flatMap((key) =>
      changedFields(before[key], after[key], path ? path + "." + key : key),
    );
  }
  return [path];
}

export function describeChanges(preview: ImportPreview): string {
  const lines: string[] = [];
  if (preview.changes.some((c) => c.key === "autoScan" && c.value === true)) {
    lines.push(getString("settings-data-import-scan-warning"));
  }
  if (
    preview.changes.some((c) =>
      [
        "llmEndpoints",
        "llmRoutingStrategy",
        "mineruServiceMode",
        "mineruCustomApiUrl",
        "processingTemplates",
        "autoRunTemplateOrder",
        "newTemplatePdfProcessMode",
        "mineruCustomApiFormat",
      ].includes(c.key),
    )
  ) {
    lines.push(getString("settings-data-import-target-warning"));
  }
  const pdfChange = preview.changes.find(
    (c) => c.key === "newTemplatePdfProcessMode",
  );
  const previousMode = String(
    pdfChange?.previous ?? getPref("newTemplatePdfProcessMode") ?? "mineru",
  );
  const nextMode = String(pdfChange?.value ?? previousMode);
  for (const { key, previous, value } of preview.changes) {
    if (key === "processingTemplates") {
      const before = JSON.parse(
        String(previous ?? "[]"),
      ) as ProcessingTemplate[];
      const old = new Map(before.map((t) => [t.id, t]));
      for (const template of JSON.parse(
        String(value),
      ) as ProcessingTemplate[]) {
        const original = old.get(template.id);
        if (!original) continue;
        const fields = changedFields(original, template, "");
        if (fields.length)
          lines.push(
            template.id +
              " · " +
              getString("settings-data-import-fields") +
              " " +
              fields.join(", "),
          );
      }
    }
    if (key === "llmEndpoints") {
      const before = JSON.parse(String(previous ?? "[]")) as LLMEndpoint[];
      const old = new Map(before.map((e) => [e.id, e]));
      for (const endpoint of JSON.parse(String(value)) as LLMEndpoint[]) {
        const original = old.get(endpoint.id);
        if (!original) continue;
        if (
          original.apiUrl !== endpoint.apiUrl &&
          original.apiUrl &&
          endpoint.apiUrl &&
          describeUrl(original.apiUrl) === describeUrl(endpoint.apiUrl)
        ) {
          lines.push(
            endpoint.id + " · " + getString("settings-data-import-parameters"),
          );
        }
        if (
          endpoint.apiKey !== original.apiKey ||
          endpoint.customHeaders !== original.customHeaders
        ) {
          lines.push(
            endpoint.id + " · " + getString("settings-data-import-credentials"),
          );
        }
      }
    }
    lines.push(
      key +
        "  " +
        describeValue(key, previous, previousMode) +
        " → " +
        describeValue(key, value, nextMode),
    );
  }
  return lines.join("\n");
}
