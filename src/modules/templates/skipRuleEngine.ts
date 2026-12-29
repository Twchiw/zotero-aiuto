/**
 * 跳过规则评估引擎。
 *
 * 支持 4 类独立可开关条件：
 * 1. fieldNotEmpty（标准字段 + Extra 自定义键值）
 * 2. noteTitleMatch（template 变量展开 / regex 正则匹配）
 * 3. hasNonEmptyTags（支持 ignorePrefixes 忽略系统标签）
 * 4. inTargetCollections（匹配 collectionIds 或位于 rootCollectionId 子树下）
 *
 * 纯函数 `evaluateSkipRulesPure` 可在 Node 环境下直接单元测试。
 */

import { getString } from "../../utils/locale";
import { inspectZoteroAiutoNote, type NoteTag } from "../aiNoteClassifier";
import { getTemplateIdentifiers } from "./types";
import {
  listLibraryCollections,
  matchesTagPrefix,
  type CollectionNode,
} from "../zoteroItemTaxonomy";
import { readExtraKeyValue, readItemFieldValue } from "./itemFieldService";
import {
  checkTemplateMarkdownArtifactsExist,
  checkMarkdownAttachmentCondition,
} from "./templateMarkdownWriter";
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

      if (condition.matchMode === "templateId") {
        const id = rawPattern.toLowerCase();
        return {
          matched: context.notes.some((note) =>
            inspectZoteroAiutoNote(note.tags, note.html).templateIds.some(
              (value) => value.toLowerCase() === id,
            ),
          ),
          label,
        };
      }
      if (condition.matchMode === "regex") {
        let regex: RegExp;
        try {
          regex = new RegExp(rawPattern, "i");
        } catch {
          return { matched: false, label };
        }
        const matched = context.notes.some((note) => {
          const title = (note.title ?? extractNoteTitle(note.html)).trim();
          return Boolean(title && regex.test(title));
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
        return Boolean(
          normalizedTarget &&
          title &&
          (condition.matchMode === "contains"
            ? title.includes(normalizedTarget)
            : title === normalizedTarget),
        );
      });
      return { matched, label };
    }

    case "hasNonEmptyTags": {
      const ignorePrefixes = condition.ignorePrefixes || [];
      const target = String(condition.tag || "")
        .trim()
        .toLowerCase();
      const exactMatch =
        !!target &&
        context.itemTags.some((tag) => tag.trim().toLowerCase() === target);
      const hasEffectiveTag =
        condition.mode === "has"
          ? exactMatch
          : condition.mode === "missing"
            ? !!target && !exactMatch
            : context.itemTags.some((tag) => {
                const trimmed = String(tag ?? "").trim();
                if (!trimmed) return false;
                return !matchesTagPrefix(trimmed, ignorePrefixes);
              });
      return {
        matched: hasEffectiveTag,
        label:
          condition.mode === "has"
            ? `${getString("settings-skip-tag-has")}: ${condition.tag || ""}`
            : condition.mode === "missing"
              ? `${getString("settings-skip-tag-missing")}: ${condition.tag || ""}`
              : `${getString("settings-skip-tag-any")}${ignorePrefixes.length ? ` (${ignorePrefixes.join(", ")})` : ""}`,
      };
    }

    case "inTargetCollections": {
      const itemSet = new Set(context.collectionIds);
      let matched = false;
      if (
        condition.mode !== "tree" &&
        Array.isArray(condition.collectionIds) &&
        condition.collectionIds.length > 0
      ) {
        matched = condition.collectionIds.some((id) => itemSet.has(id));
      }
      if (
        !matched &&
        condition.mode !== "selected" &&
        typeof condition.rootCollectionId === "number"
      ) {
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

    case "markdownAttachment": {
      const key = `${condition.matchMode}:${condition.value}`;
      return {
        matched: Boolean(context.markdownAttachmentMatches?.[key]),
        label:
          getString("settings-skip-markdown-attachment") +
          ": " +
          condition.value,
      };
    }
    case "templateOutputExists": {
      const outputs = context.templateOutputsExist || [];
      return {
        matched:
          outputs.length > 0 &&
          (condition.mode === "any"
            ? outputs.some(Boolean)
            : outputs.every(Boolean)),
        label: getString("settings-skip-output-label"),
      };
    }

    case "markdownExists": {
      const matched = Boolean(context.markdownArtifactsExist);
      return {
        matched,
        label: getString("template-skip-condition-markdown"),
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
  const conditionResults: { matched: boolean; label: string }[] = [];

  for (const condition of activeConditions) {
    const result = evaluateCondition(condition, context);
    conditionResults.push(result);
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
    return { shouldSkip: false, matchedConditions, conditionResults };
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
    conditionResults,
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

  const needNotes = activeConditions.some(
    (c) => c.type === "noteTitleMatch" || c.type === "templateOutputExists",
  );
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

  const needMarkdown = activeConditions.some(
    (c) => c.type === "markdownExists",
  );
  let unreadableMarkdown = false;
  const onUnreadable = () => {
    unreadableMarkdown = true;
  };
  const markdownArtifactsExist = needMarkdown
    ? await checkTemplateMarkdownArtifactsExist(
        template,
        item,
        templateContext,
        { onUnreadable },
      )
    : undefined;

  let templateOutputsExist: boolean[] | undefined;
  if (activeConditions.some((c) => c.type === "templateOutputExists")) {
    const identifiers = getTemplateIdentifiers(template).map((id) =>
      id.toLowerCase(),
    );
    templateOutputsExist = [];
    for (const action of template.finalActions || []) {
      if (action.type === "writeNote") {
        templateOutputsExist.push(
          notes.some((note) => {
            const info = inspectZoteroAiutoNote(note.tags, note.html);
            return (
              info.isComplete &&
              (template.finalActions.filter(
                (entry) => entry.type === "writeNote",
              ).length <= 1 ||
                (note.title || extractNoteTitle(note.html))
                  .trim()
                  .toLowerCase() ===
                  renderTemplateString(action.titleTemplate, templateContext)
                    .trim()
                    .toLowerCase()) &&
              info.templateIds.some((id) =>
                identifiers.includes(id.toLowerCase()),
              )
            );
          }),
        );
      } else if (action.type === "writeMarkdown") {
        templateOutputsExist.push(
          await checkTemplateMarkdownArtifactsExist(
            { ...template, finalActions: [action] },
            item,
            templateContext,
            {
              onUnreadable,
              requireTemplateTag: true,
              allowTagFallback:
                template.finalActions.filter(
                  (entry) =>
                    entry.type === "writeMarkdown" &&
                    entry.destination === "attachment",
                ).length <= 1,
            },
          ),
        );
      }
    }
  }

  const markdownAttachmentMatches: Record<string, boolean> = {};
  for (const condition of activeConditions) {
    if (condition.type !== "markdownAttachment") continue;
    const value = renderTemplateString(condition.value, templateContext);
    markdownAttachmentMatches[`${condition.matchMode}:${condition.value}`] =
      await checkMarkdownAttachmentCondition(
        item,
        condition.matchMode,
        value,
        onUnreadable,
      );
  }
  const result = evaluateSkipRulesPure(template.skipRules, {
    fields,
    extra,
    notes,
    itemTags,
    collectionIds,
    collectionNodes,
    templateContext,
    ...(markdownArtifactsExist !== undefined ? { markdownArtifactsExist } : {}),
    ...(templateOutputsExist ? { templateOutputsExist } : {}),
    markdownAttachmentMatches,
  });
  if (unreadableMarkdown) result.unreadableMarkdown = true;
  return result;
}
