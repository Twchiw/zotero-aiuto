import { getString } from "../../utils/locale";
import {
  listLibraryCollections,
  matchesTagPrefix,
  type CollectionNode,
} from "../zoteroItemTaxonomy";
import {
  isValidStandardFieldForItem,
  readExtraKeyValue,
  readItemFieldValue,
} from "./itemFieldService";
import { needsRuntimeContext, renderTemplateString } from "./templateRenderer";
import type {
  SkipCondition,
  SkipEvaluationContext,
  SkipEvaluationResult,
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
): { matched: boolean; label: string; unknown?: boolean } {
  switch (condition.type) {
    case "allOutputs":
    case "anyOutput":
    case "outputExists": {
      const outputs = context.outputs || [];
      const label = getString(
        condition.type === "allOutputs"
          ? "template-skip-all-outputs"
          : "template-skip-any-output",
      );
      if (condition.type === "outputExists") {
        const output = outputs.find((o) => o.key === condition.outputKey);
        return {
          unknown: output?.targetUnknown,
          matched: Boolean(output?.exists),
          label: output?.label || getString("template-skip-output-removed"),
        };
      }
      const all = condition.type === "allOutputs";
      const matched = all
        ? outputs.length > 0 && outputs.every((o) => o.exists)
        : outputs.some((o) => o.exists);
      const unknown =
        !matched &&
        outputs.some((o) => o.targetUnknown) &&
        (!all || outputs.every((o) => o.exists || o.targetUnknown));
      return { matched, unknown, label };
    }
    case "fieldEmpty":
    case "fieldContains":
    case "fieldNotEmpty": {
      const fieldName = condition.fieldName.trim();
      if (!fieldName) {
        return {
          matched: false,
          label: getString("template-skip-empty-field-name"),
        };
      }
      const value =
        condition.targetType === "extraKey"
          ? readExtraKeyValue(context.extra, fieldName)
          : (context.fields[fieldName] ?? "");
      const needle = condition.value?.trim().toLowerCase();
      const matched =
        condition.type === "fieldContains"
          ? Boolean(needle && value.toLowerCase().includes(needle))
          : condition.type === "fieldEmpty"
            ? (condition.targetType === "extraKey" ||
                Object.hasOwn(context.fields, fieldName)) &&
              !value.trim()
            : Boolean(value.trim());
      const target =
        condition.targetType === "extraKey" ? `extra.${fieldName}` : fieldName;
      return {
        matched,
        label: getString(
          condition.type === "fieldEmpty"
            ? "template-skip-field-empty"
            : condition.type === "fieldContains"
              ? "template-skip-field-contains"
              : "template-skip-condition-field",
          {
            args: { target, value: condition.value || "" },
          },
        ),
      };
    }

    case "noteExists":
      return {
        matched: context.notes.length > 0,
        label: getString("template-skip-note-exists"),
      };
    case "noteTitleMatch": {
      const rawPattern = condition.pattern.trim();
      if (!rawPattern) {
        return {
          matched: false,
          label: getString("settings-templates-skip-type-note"),
        };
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
          return Boolean(title && regex.test(title));
        });
        return { matched, label };
      }

      if (needsRuntimeContext(rawPattern, context.templateContext)) {
        return { matched: false, unknown: true, label };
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
        return Boolean(normalizedTarget && title && title === normalizedTarget);
      });
      return { matched, label };
    }

    case "tagContains":
    case "tagPrefix": {
      const needle = condition.value?.trim().toLowerCase();
      const matched = Boolean(
        needle &&
        context.itemTags.some((tag) =>
          condition.type === "tagPrefix"
            ? tag.trim().toLowerCase().startsWith(needle)
            : tag.toLowerCase().includes(needle),
        ),
      );
      return {
        matched,
        label: getString(
          condition.type === "tagPrefix"
            ? "template-skip-tag-prefix"
            : "template-skip-tag-contains",
          { args: { value: condition.value || "" } },
        ),
      };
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

    case "outsideTargetCollections":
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
        matched:
          condition.type === "outsideTargetCollections"
            ? Boolean(
                (condition.collectionIds?.length ||
                  condition.rootCollectionId) &&
                !matched,
              )
            : matched,
        label: getString(
          condition.type === "outsideTargetCollections"
            ? "template-skip-outside-collections"
            : "template-skip-condition-collections",
        ),
      };
    }

    case "markdownExists": {
      const matched = Boolean(context.markdownArtifactsExist);
      const markdown =
        context.outputs?.filter((o) => o.type === "writeMarkdown") || [];
      return {
        matched,
        unknown:
          !matched &&
          markdown.some((o) => o.targetUnknown) &&
          markdown.every((o) => o.exists || o.targetUnknown),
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

  const checks = activeConditions.map((condition) =>
    evaluateCondition(condition, context),
  );
  const matchedConditions: string[] = [];
  let matchedCount = 0;

  for (const result of checks) {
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
    const decisionPending =
      checks.some((c) => c.unknown) &&
      (skipRules.logic === "OR" || checks.every((c) => c.matched || c.unknown));
    return { shouldSkip: false, matchedConditions, checks, decisionPending };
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
    checks,
    reason,
  };
}

export function collectSkipContext(
  skipRules: TemplateSkipRules,
  item: Zotero.Item,
  context: SkipEvaluationContext,
  collectionCache?: Map<number, CollectionNode[]>,
): SkipEvaluationContext {
  const active = skipRules.conditions.filter((c) => c.enabled);
  for (const condition of active) {
    if ("fieldName" in condition && condition.fieldName.trim()) {
      const name = condition.fieldName.trim();
      if (condition.targetType === "extraKey") {
        context.extra = readItemFieldValue(item, "standardField", "extra");
      } else if (isValidStandardFieldForItem(item, name)) {
        context.fields[name] = readItemFieldValue(item, "standardField", name);
      }
    }
  }
  if (
    active.some(
      (c) =>
        c.type === "hasNonEmptyTags" ||
        c.type === "tagContains" ||
        c.type === "tagPrefix",
    )
  ) {
    context.itemTags = (item.getTags?.() || []).map((entry) =>
      String(entry.tag || ""),
    );
  }
  if (
    active.some(
      (c) =>
        c.type === "inTargetCollections" ||
        c.type === "outsideTargetCollections",
    )
  ) {
    context.collectionIds = [...(item.getCollections?.() || [])];
    if (active.some((c) => "rootCollectionId" in c && c.rootCollectionId)) {
      const cached = collectionCache?.get(item.libraryID);
      context.collectionNodes =
        cached ?? listLibraryCollections(item.libraryID);
      if (!cached)
        collectionCache?.set(item.libraryID, context.collectionNodes);
    }
  }
  return context;
}
