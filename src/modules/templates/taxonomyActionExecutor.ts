/**
 * 自动打标签（addTags）与合集归类（assignCollections）动作执行器。
 *
 * 职责：
 * - 纯函数容错解析 LLM 结构化 JSON 输出（兼容 Markdown fenced json 块、混合说明文字、复合 JSON、纯数组）
 * - 统一标准化合集路径分隔符（兼容 "/"、" / "、">"、"\\"）
 * - 畸形或非 JSON 输出显式报错，绝不静默跳过或污染标签库/合集树
 * - 调用 zoteroItemTaxonomy 事务工具落盘并返回包含完整统计的 TemplateActionResult
 */

import { getString } from "../../utils/locale";
import { recordTaxonomyResult } from "./taxonomyHistory";
import {
  writeItemTags,
  assignItemToCollections,
  DEFAULT_COLLECTION_PATH_SEPARATOR,
  formatCollectionPath,
  getItemTags,
  normalizeCollectionPath,
  normalizeTagName,
  resolveEffectiveExcludeTagPrefixes,
  type WriteTagsResult,
  type AssignCollectionsResult,
} from "../zoteroItemTaxonomy";
import type {
  AddTagsAction,
  AssignCollectionsAction,
  TemplateActionResult,
  TemplateContextSnapshot,
} from "./types";

export interface AddTagsActionData extends WriteTagsResult {
  candidates: string[];
}

export interface AssignCollectionsActionData extends AssignCollectionsResult {
  candidates: string[];
}

function createParseError(
  messageKey:
    | "taxonomy-error-invalid-tags-json"
    | "taxonomy-error-invalid-collections-json",
  reason: string,
): Error {
  const error = new Error(
    getString(messageKey, {
      args: { reason },
    }),
  );
  error.name = "TaxonomyOutputParseError";
  return error;
}

function isObjectOrArray(
  value: unknown,
): value is Record<string, unknown> | unknown[] {
  return value !== null && typeof value === "object";
}

function tryParseJsonObjectOrArray(
  candidate: string,
): { ok: true; value: Record<string, unknown> | unknown[] } | { ok: false } {
  const trimmed = candidate.trim();
  if (!trimmed) return { ok: false };
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isObjectOrArray(parsed)) {
      return { ok: true, value: parsed };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/** 从混合说明文本中按括号配对提取所有候选 JSON 对象/数组片段（尊重字符串字面量与转义） */
function extractBalancedJsonCandidates(text: string): string[] {
  const candidates: string[] = [];

  for (let i = 0; i < text.length; i++) {
    const open = text[i];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";

    let depth = 0;
    let inString = false;
    let escaped = false;

    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }

      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(i, j + 1));
          break;
        }
      }
    }
  }

  return candidates;
}

/**
 * 从 LLM 原始输出中提取首个合法 JSON 对象或数组：
 * 1. 纯 JSON 文本
 * 2. Markdown fenced 代码块（优先 ```json，其次无语言标记代码块）
 * 3. 混合说明文字中的配对 `{...}` / `[...]` JSON 片段
 */
export function extractJsonFromLlmOutput(
  rawOutput: string,
): Record<string, unknown> | unknown[] {
  const trimmed = String(rawOutput ?? "").trim();
  if (!trimmed) {
    throw new Error(getString("taxonomy-error-empty-output"));
  }

  const direct = tryParseJsonObjectOrArray(trimmed);
  if (direct.ok) return direct.value;

  const jsonFences: string[] = [];
  const otherFences: string[] = [];
  const fenceRegex = /```([A-Za-z0-9_-]*)[ \t]*\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    const lang = (match[1] || "").trim().toLowerCase();
    const body = (match[2] || "").trim();
    if (!body) continue;
    if (lang === "json") {
      jsonFences.push(body);
    } else if (!lang) {
      otherFences.push(body);
    }
  }

  for (const body of [...jsonFences, ...otherFences]) {
    const parsed = tryParseJsonObjectOrArray(body);
    if (parsed.ok) return parsed.value;
    for (const candidate of extractBalancedJsonCandidates(body)) {
      const inner = tryParseJsonObjectOrArray(candidate);
      if (inner.ok) return inner.value;
    }
  }

  for (const candidate of extractBalancedJsonCandidates(trimmed)) {
    const parsed = tryParseJsonObjectOrArray(candidate);
    if (parsed.ok) return parsed.value;
  }

  throw new Error(getString("taxonomy-error-no-json-found"));
}

function cleanAndDedupeStrings(
  items: unknown[],
  transform: (raw: string) => string,
  errorKey:
    | "taxonomy-error-invalid-tags-json"
    | "taxonomy-error-invalid-collections-json",
): string[] {
  if (items.length === 0) return [];

  const hasString = items.some((entry) => typeof entry === "string");
  if (!hasString) {
    throw createParseError(errorKey, "array must contain strings");
  }

  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of items) {
    if (typeof entry !== "string") continue;
    const cleaned = transform(entry);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(cleaned);
  }
  return result;
}

/**
 * 解析 LLM 输出中的候选标签列表。
 * 支持：
 * - Markdown fenced ```json 块
 * - 纯 JSON 对象 `{ "tags": [...] }`
 * - 复合 JSON 对象 `{ "tags": [...], "collections": [...] }`
 * - 纯字符串数组 `[...]`
 */
export function parseTagsFromLlmOutput(rawOutput: string): string[] {
  let parsed: Record<string, unknown> | unknown[];
  try {
    parsed = extractJsonFromLlmOutput(rawOutput);
  } catch (error) {
    throw createParseError(
      "taxonomy-error-invalid-tags-json",
      error instanceof Error ? error.message : String(error),
    );
  }

  let rawTags: unknown;
  if (Array.isArray(parsed)) {
    rawTags = parsed;
  } else if (Object.prototype.hasOwnProperty.call(parsed, "tags")) {
    rawTags = parsed.tags;
  } else {
    throw createParseError(
      "taxonomy-error-invalid-tags-json",
      'missing "tags" array',
    );
  }

  if (!Array.isArray(rawTags)) {
    throw createParseError(
      "taxonomy-error-invalid-tags-json",
      '"tags" field must be an array',
    );
  }

  return cleanAndDedupeStrings(
    rawTags,
    (value) => normalizeTagName(value),
    "taxonomy-error-invalid-tags-json",
  );
}

/**
 * 解析 LLM 输出中的候选合集路径列表。
 * 支持：
 * - Markdown fenced ```json 块
 * - 纯 JSON 对象 `{ "collections": [...] }`
 * - 复合 JSON 对象 `{ "tags": [...], "collections": [...] }`
 * - 纯字符串数组 `[...]`（允许合法空数组 `[]`）
 * 路径分隔符统一标准化为 `" / "`（兼容 `/`、` / `、`>`、`\`）。
 */
export function parseCollectionsFromLlmOutput(rawOutput: string): string[] {
  let parsed: Record<string, unknown> | unknown[];
  try {
    parsed = extractJsonFromLlmOutput(rawOutput);
  } catch (error) {
    throw createParseError(
      "taxonomy-error-invalid-collections-json",
      error instanceof Error ? error.message : String(error),
    );
  }

  let rawCollections: unknown;
  if (Array.isArray(parsed)) {
    rawCollections = parsed;
  } else if (Object.prototype.hasOwnProperty.call(parsed, "collections")) {
    rawCollections = parsed.collections;
  } else {
    throw createParseError(
      "taxonomy-error-invalid-collections-json",
      'missing "collections" array',
    );
  }

  if (!Array.isArray(rawCollections)) {
    throw createParseError(
      "taxonomy-error-invalid-collections-json",
      '"collections" field must be an array',
    );
  }

  return cleanAndDedupeStrings(
    rawCollections,
    (value) => {
      const segments = normalizeCollectionPath(
        value,
        DEFAULT_COLLECTION_PATH_SEPARATOR,
      );
      return segments.length
        ? formatCollectionPath(segments, DEFAULT_COLLECTION_PATH_SEPARATOR)
        : "";
    },
    "taxonomy-error-invalid-collections-json",
  );
}

function readSourceStepOutput(
  sourceStepId: string,
  stepOutputs: Record<string, string>,
  fallbackLabel: string,
  context?: TemplateContextSnapshot,
): string {
  const targetStepId = sourceStepId?.trim();
  if (!targetStepId || !(targetStepId in stepOutputs)) {
    throw new Error(
      getString("template-error-missing-content-source", {
        args: {
          step: context?.templateName || fallbackLabel,
          stepId: targetStepId || "(empty)",
        },
      }),
    );
  }
  return stepOutputs[targetStepId];
}

/** 默认内置 `addTags` 动作执行器 */
export async function executeAddTagsAction(
  action: AddTagsAction,
  item: Zotero.Item,
  stepOutputs: Record<string, string>,
  context?: TemplateContextSnapshot,
): Promise<TemplateActionResult> {
  const rawOutput = readSourceStepOutput(
    action.sourceStepId,
    stepOutputs,
    "addTags",
    context,
  );
  const candidates = parseTagsFromLlmOutput(rawOutput);
  const excludePrefixes = resolveEffectiveExcludeTagPrefixes(
    action.excludeTagPrefixes,
  );

  if (candidates.length === 0) {
    const existing = getItemTags(item);
    const data: AddTagsActionData = {
      candidates: [],
      existing,
      removed: [],
      added: [],
      reused: [],
      created: [],
      alreadyPresent: [],
      skipped: [],
      finalTags: [...existing],
      changed: false,
    };
    return {
      type: "addTags",
      status: "skipped",
      valueChanged: false,
      detail: getString("taxonomy-tags-result-empty"),
      data,
    };
  }

  const tagResult = await writeItemTags(item, candidates, {
    allowCreateNew: action.allowCreateNew,
    writeMode: action.writeMode,
    excludePrefixes,
  });

  const data: AddTagsActionData = {
    candidates,
    ...tagResult,
  };
  let warning: string | undefined;
  if (context?.templateId) {
    const tags = [...tagResult.added, ...tagResult.alreadyPresent];
    warning = await recordTaxonomyResult(
      item,
      context.templateId,
      action,
      tags.map((tag) => tag.toLowerCase()),
    );
  }

  return {
    type: "addTags",
    status:
      tagResult.added.length || tagResult.alreadyPresent.length
        ? "completed"
        : "skipped",
    valueChanged: tagResult.changed,
    ...(warning ? { warning } : {}),
    detail: getString("taxonomy-tags-result-summary", {
      args: {
        added: tagResult.added.length,
        removed: tagResult.removed.length,
        reused: tagResult.reused.length,
        created: tagResult.created.length,
        skipped: tagResult.skipped.length,
      },
    }),
    data,
  };
}

/** 默认内置 `assignCollections` 动作执行器 */
export async function executeAssignCollectionsAction(
  action: AssignCollectionsAction,
  item: Zotero.Item,
  stepOutputs: Record<string, string>,
  context?: TemplateContextSnapshot,
): Promise<TemplateActionResult> {
  const rawOutput = readSourceStepOutput(
    action.sourceStepId,
    stepOutputs,
    "assignCollections",
    context,
  );
  const candidates = parseCollectionsFromLlmOutput(rawOutput);

  if (candidates.length === 0) {
    const currentIds = [...(item.getCollections() || [])];
    const data: AssignCollectionsActionData = {
      candidates: [],
      assignedIds: [],
      addedIds: [],
      createdCollections: [],
      removedIds: [],
      skippedTargets: [],
      beforeIds: currentIds,
      afterIds: [...currentIds],
      changed: false,
    };
    return {
      type: "assignCollections",
      status: "skipped",
      valueChanged: false,
      detail: getString("taxonomy-collections-result-empty"),
      data,
    };
  }

  const assignResult = await assignItemToCollections(item, candidates, {
    writeMode: action.writeMode,
    allowMultiple: action.allowMultiple,
    scopeCollectionIds: action.scopeCollectionIds,
    excludedCollectionIds: action.excludedCollectionIds,
    allowCreateSubcollection: action.allowCreateSubcollection,
    createUnderParentIds: action.createUnderParentIds,
    maxNewDepth: action.maxNewDepth,
    removeFromSourceCollectionIds: action.removeFromSourceCollectionIds,
  });

  const data: AssignCollectionsActionData = {
    candidates,
    ...assignResult,
  };
  let warning: string | undefined;
  if (context?.templateId) {
    warning = await recordTaxonomyResult(
      item,
      context.templateId,
      action,
      assignResult.assignedIds,
    );
  }

  return {
    type: "assignCollections",
    status: assignResult.assignedIds.length > 0 ? "completed" : "skipped",
    valueChanged: assignResult.changed,
    ...(warning ? { warning } : {}),
    detail: getString("taxonomy-collections-result-summary", {
      args: {
        assigned: assignResult.assignedIds.length,
        added: assignResult.addedIds.length,
        created: assignResult.createdCollections.length,
        removed: assignResult.removedIds.length,
        skipped: assignResult.skippedTargets.length,
      },
    }),
    data,
  };
}
