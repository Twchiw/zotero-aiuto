/**
 * 跳过规则评估引擎。
 *
 * 支持 4 类独立可开关条件：
 * 1. fieldNotEmpty（标准字段 + Extra 自定义键值）
 * 2. noteTitleMatch（template 变量展开 / regex 正则匹配，可选兼容旧版 AI 笔记）
 * 3. hasNonEmptyTags（支持 ignorePrefixes 忽略系统标签）
 * 4. inTargetCollections（匹配 collectionIds 或位于 rootCollectionId 子树下）
 *
 * 纯函数 `evaluateSkipRulesPure` 可在 Node 环境下直接单元测试。
 */

import { getString } from "../../utils/locale";
import {
  classifyZoteroAiutoNote,
  getTemplateIdsFromNoteTags,
  isDeepReadNote,
  isRegularSummaryNote,
  type NoteTag,
} from "../aiNoteClassifier";
import {
  BUILTIN_DEEP_READ_TEMPLATE_ID,
  BUILTIN_SUMMARY_TEMPLATE_ID,
} from "./builtinTemplates";
import {
  listLibraryCollections,
  matchesTagPrefix,
  type CollectionNode,
} from "../zoteroItemTaxonomy";
import { readExtraKeyValue, readItemFieldValue } from "./itemFieldService";
import { renderTemplateString } from "./templateRenderer";
import type {
  ProcessingTemplate,
  SkipCondition,
  SkipEvaluationContext,
  SkipEvaluationNote,
  SkipEvaluationResult,
  TemplateContextSnapshot,
  TemplateSkipRules,
} from "./types";

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
}

/**
 * 从 Zotero 笔记 HTML 中提取可读标题（优先首个 h1-h6，其次首行非空文本）。
 */
export function extractNoteTitle(noteHtml: string): string {
  const html = String(noteHtml ?? "");
  if (!html.trim()) return "";

  const headingMatch = html.match(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/i);
  if (headingMatch?.[1]) {
    const title = decodeBasicHtmlEntities(
      headingMatch[1].replace(/<[^>]+>/g, " "),
    )
      .replace(/\s+/g, " ")
      .trim();
    if (title) return title;
  }

  const stripped = decodeBasicHtmlEntities(
    html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\/(?:p|div|li|br|h[1-6])>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, ""),
  );
  const firstLine = stripped
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine || "";
}

function isLegacyAiNote(
  note: SkipEvaluationNote,
  templateId?: string,
): boolean {
  const normalizedTemplateId = String(templateId || "")
    .trim()
    .toLowerCase();
  const noteTemplateIds = getTemplateIdsFromNoteTags(note.tags).map((id) =>
    id.toLowerCase(),
  );
  // 若笔记已明确带有其他模板的 AI-Template:<id> 标签，则不视作本模板的旧版兼容笔记，避免内置总结与内置精读互相跳过
  if (
    noteTemplateIds.length > 0 &&
    normalizedTemplateId &&
    !noteTemplateIds.includes(normalizedTemplateId)
  ) {
    return false;
  }

  if (normalizedTemplateId === BUILTIN_SUMMARY_TEMPLATE_ID) {
    return isRegularSummaryNote(note.tags, note.html);
  }
  if (normalizedTemplateId === BUILTIN_DEEP_READ_TEMPLATE_ID) {
    return isDeepReadNote(note.tags, note.html);
  }

  const classified = classifyZoteroAiutoNote(note.tags, note.html);
  if (classified === "summary" || classified === "deepRead") {
    return true;
  }
  return (
    isRegularSummaryNote(note.tags, note.html) ||
    isDeepReadNote(note.tags, note.html)
  );
}

function collectSubtreeCollectionIds(
  rootId: number,
  nodes: CollectionNode[],
): Set<number> {
  const result = new Set<number>([rootId]);
  const childrenByParent = new Map<number, number[]>();
  for (const node of nodes) {
    if (node.parentId && node.parentId > 0) {
      const list = childrenByParent.get(node.parentId) || [];
      list.push(node.id);
      childrenByParent.set(node.parentId, list);
    }
  }

  const queue = [rootId];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const children = childrenByParent.get(current) || [];
    for (const childId of children) {
      if (!result.has(childId)) {
        result.add(childId);
        queue.push(childId);
      }
    }
  }
  return result;
}

function evaluateCondition(
  condition: SkipCondition,
  context: SkipEvaluationContext,
): { matched: boolean; label: string } {
  switch (condition.type) {
    case "fieldNotEmpty": {
      const fieldName = condition.fieldName.trim();
      if (!fieldName) {
        return { matched: false, label: "" };
      }
      const value =
        condition.targetType === "extraKey"
          ? readExtraKeyValue(context.extra, fieldName)
          : (context.fields[fieldName] ?? "");
      const matched = value.trim().length > 0;
      const target =
        condition.targetType === "extraKey" ? `extra.${fieldName}` : fieldName;
      return {
        matched,
        label: getString("template-skip-condition-field", {
          args: { target },
        }),
      };
    }

    case "noteTitleMatch": {
      const rawPattern = condition.pattern.trim();
      if (!rawPattern) {
        return { matched: false, label: "" };
      }
      const label = getString("template-skip-condition-note", {
        args: { pattern: rawPattern },
      });

      if (condition.matchMode === "regex") {
        let regex: RegExp;
        try {
          regex = new RegExp(rawPattern, "i");
        } catch {
          return { matched: false, label };
        }
        const matched = context.notes.some((note) => {
          const title = (note.title ?? extractNoteTitle(note.html)).trim();
          if (title && regex.test(title)) return true;
          if (
            condition.includeLegacyAiNotes &&
            isLegacyAiNote(note, context.templateContext.templateId)
          ) {
            return true;
          }
          return false;
        });
        return { matched, label };
      }

      const rendered = renderTemplateString(
        rawPattern,
        context.templateContext,
      ).trim();
      const normalizedTarget = rendered.toLowerCase();
      const matched = context.notes.some((note) => {
        const title = (note.title ?? extractNoteTitle(note.html))
          .trim()
          .toLowerCase();
        if (normalizedTarget && title && title === normalizedTarget) {
          return true;
        }
        if (
          condition.includeLegacyAiNotes &&
          isLegacyAiNote(note, context.templateContext.templateId)
        ) {
          return true;
        }
        return false;
      });
      return { matched, label };
    }

    case "hasNonEmptyTags": {
      const ignorePrefixes = condition.ignorePrefixes || [];
      const hasEffectiveTag = context.itemTags.some((tag) => {
        const trimmed = String(tag ?? "").trim();
        if (!trimmed) return false;
        return !matchesTagPrefix(trimmed, ignorePrefixes);
      });
      return {
        matched: hasEffectiveTag,
        label: getString("template-skip-condition-tags"),
      };
    }

    case "inTargetCollections": {
      const itemSet = new Set(context.collectionIds);
      let matched = false;
      if (
        Array.isArray(condition.collectionIds) &&
        condition.collectionIds.length > 0
      ) {
        matched = condition.collectionIds.some((id) => itemSet.has(id));
      }
      if (!matched && typeof condition.rootCollectionId === "number") {
        const subtreeIds = collectSubtreeCollectionIds(
          condition.rootCollectionId,
          context.collectionNodes,
        );
        matched = context.collectionIds.some((id) => subtreeIds.has(id));
      }
      return {
        matched,
        label: getString("template-skip-condition-collections"),
      };
    }
  }
}

/**
 * 纯函数：评估模板跳过规则。
 */
export function evaluateSkipRulesPure(
  skipRules: TemplateSkipRules,
  context: SkipEvaluationContext,
): SkipEvaluationResult {
  if (!skipRules?.enabled) {
    return { shouldSkip: false, matchedConditions: [] };
  }

  const activeConditions = (skipRules.conditions || []).filter(
    (condition) => condition.enabled,
  );
  if (activeConditions.length === 0) {
    return { shouldSkip: false, matchedConditions: [] };
  }

  const matchedConditions: string[] = [];
  let matchedCount = 0;

  for (const condition of activeConditions) {
    const result = evaluateCondition(condition, context);
    if (result.matched) {
      matchedCount++;
      if (result.label) {
        matchedConditions.push(result.label);
      }
    }
  }

  const shouldSkip =
    skipRules.logic === "AND"
      ? matchedCount === activeConditions.length
      : matchedCount > 0;

  if (!shouldSkip) {
    return { shouldSkip: false, matchedConditions };
  }

  const joined = matchedConditions.join("; ");
  const reason = getString(
    skipRules.logic === "AND"
      ? "template-skip-reason-and"
      : "template-skip-reason-or",
    { args: { conditions: joined } },
  );

  return {
    shouldSkip: true,
    matchedConditions,
    reason,
  };
}

/**
 * 宿主适配函数：采集目标 Zotero 条目的现场数据并评估跳过规则。
 */
export async function evaluateSkipRules(
  template: ProcessingTemplate,
  item: Zotero.Item,
  templateContext: TemplateContextSnapshot,
): Promise<SkipEvaluationResult> {
  if (!template.skipRules?.enabled) {
    return { shouldSkip: false, matchedConditions: [] };
  }

  const activeConditions = (template.skipRules.conditions || []).filter(
    (c) => c.enabled,
  );
  if (activeConditions.length === 0) {
    return { shouldSkip: false, matchedConditions: [] };
  }

  const needFields = activeConditions.filter(
    (c): c is Extract<SkipCondition, { type: "fieldNotEmpty" }> =>
      c.type === "fieldNotEmpty",
  );
  const fields: Record<string, string> = {};
  for (const cond of needFields) {
    if (cond.targetType === "standardField" && cond.fieldName.trim()) {
      const name = cond.fieldName.trim();
      fields[name] = readItemFieldValue(item, "standardField", name);
    }
  }
  const needExtra = needFields.some((c) => c.targetType === "extraKey");
  const extra = needExtra
    ? readItemFieldValue(item, "standardField", "extra")
    : "";

  const needNotes = activeConditions.some((c) => c.type === "noteTitleMatch");
  const notes: SkipEvaluationNote[] = [];
  if (needNotes) {
    const noteIDs: number[] = item.getNotes?.() || [];
    for (const nid of noteIDs) {
      const note = await Zotero.Items.getAsync(nid);
      if (!note || note.deleted) continue;
      const html = String((note as Zotero.Item).getNote?.() || "");
      const tags: NoteTag[] = ((note as Zotero.Item).getTags?.() ||
        []) as NoteTag[];
      notes.push({
        title: extractNoteTitle(html),
        html,
        tags,
      });
    }
  }

  const needTags = activeConditions.some((c) => c.type === "hasNonEmptyTags");
  const itemTags: string[] = needTags
    ? ((item.getTags?.() || []) as NoteTag[]).map((entry) =>
        String(entry.tag || ""),
      )
    : [];

  const collectionConds = activeConditions.filter(
    (c): c is Extract<SkipCondition, { type: "inTargetCollections" }> =>
      c.type === "inTargetCollections",
  );
  const collectionIds: number[] = collectionConds.length
    ? [...(item.getCollections?.() || [])]
    : [];
  const needCollectionTree = collectionConds.some(
    (c) => typeof c.rootCollectionId === "number",
  );
  const collectionNodes = needCollectionTree
    ? listLibraryCollections(item.libraryID)
    : [];

  return evaluateSkipRulesPure(template.skipRules, {
    fields,
    extra,
    notes,
    itemTags,
    collectionIds,
    collectionNodes,
    templateContext,
  });
}
