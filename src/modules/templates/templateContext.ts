import {
  DEFAULT_EXCLUDED_TAG_PREFIXES,
  getItemTags,
  listLibraryCollections,
  listLibraryTags,
} from "../zoteroItemTaxonomy";
import { parseExtraMap, readItemFieldValue } from "./itemFieldService";
import { extractNoteTitle } from "./skipRuleEngine";
import { extractTemplatePlanMetadata } from "./templateNoteWriter";
import {
  buildEmptyContextSnapshot,
  formatIsoDate,
  renderTemplateString,
} from "./templateRenderer";
import type {
  AddTagsAction,
  AssignCollectionsAction,
  ProcessingTemplate,
  TemplateAction,
  TemplateContextSnapshot,
  TemplateInputs,
} from "./types";

function formatCreators(item: Zotero.Item): {
  authors: string;
  firstAuthor: string;
} {
  try {
    const creators = (item.getCreators?.() || []) as Array<{
      creatorType?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
    }>;
    if (!creators.length) return { authors: "", firstAuthor: "" };
    const formatOne = (c: (typeof creators)[number]) =>
      c.name?.trim() ||
      [c.firstName?.trim(), c.lastName?.trim()].filter(Boolean).join(" ");
    const authorsList = creators
      .filter((c) => !c.creatorType || c.creatorType === "author")
      .map(formatOne)
      .filter(Boolean);
    const list = authorsList.length
      ? authorsList
      : creators.map(formatOne).filter(Boolean);
    return {
      authors: list.join(", "),
      firstAuthor: list[0] || "",
    };
  } catch {
    return { authors: "", firstAuthor: "" };
  }
}

function extractYear(rawDate: string): string {
  const match = String(rawDate || "").match(
    /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/,
  );
  return match ? match[1] : "";
}

export function readItemCitationKey(item: Zotero.Item): string {
  const fieldValue = readItemFieldValue(item, "standardField", "citationKey");
  if (fieldValue) return fieldValue;

  const directValue = String(
    (item as { citationKey?: unknown }).citationKey ?? "",
  ).trim();
  if (directValue) return directValue;

  const extra = readItemFieldValue(item, "standardField", "extra");
  if (!extra) return "";
  const match = extra.match(/^Citation Key:\s*(.+)$/im);
  return match ? match[1].trim() : "";
}

export function collectExcludeTagPrefixes(
  template: ProcessingTemplate,
): string[] {
  const allActions: TemplateAction[] = [
    ...template.finalActions,
    ...template.steps.flatMap((step) => step.actions || []),
  ];
  const addTagsActions = allActions.filter(
    (action): action is AddTagsAction => action.type === "addTags",
  );

  if (!addTagsActions.length) {
    return [...DEFAULT_EXCLUDED_TAG_PREFIXES];
  }

  // 若所有 addTags 动作都显式置空 excludeTagPrefixes: []，则不排除任何前缀
  const allExplicitlyEmpty = addTagsActions.every(
    (action) =>
      Array.isArray(action.excludeTagPrefixes) &&
      action.excludeTagPrefixes.length === 0,
  );
  if (allExplicitlyEmpty) {
    return [];
  }

  const prefixes = new Set<string>(DEFAULT_EXCLUDED_TAG_PREFIXES);
  for (const action of addTagsActions) {
    for (const p of action.excludeTagPrefixes || []) {
      const trimmed = p.trim();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  return Array.from(prefixes);
}

export function collectCollectionFilter(template: ProcessingTemplate): {
  scopeCollectionIds?: number[];
  excludedCollectionIds?: number[];
} {
  const allActions: TemplateAction[] = [
    ...template.finalActions,
    ...template.steps.flatMap((step) => step.actions || []),
  ];
  const assignActions = allActions.filter(
    (action): action is AssignCollectionsAction =>
      action.type === "assignCollections",
  );
  if (!assignActions.length) return {};
  if (assignActions.length === 1) {
    return {
      scopeCollectionIds: assignActions[0].scopeCollectionIds,
      excludedCollectionIds: assignActions[0].excludedCollectionIds,
    };
  }

  const allScoped = assignActions.every(
    (action) =>
      Array.isArray(action.scopeCollectionIds) &&
      action.scopeCollectionIds.length > 0,
  );
  const scopeCollectionIds = allScoped
    ? Array.from(
        new Set(assignActions.flatMap((a) => a.scopeCollectionIds || [])),
      )
    : undefined;

  const excludedSets = assignActions.map(
    (action) => new Set(action.excludedCollectionIds || []),
  );
  const firstExcluded = assignActions[0].excludedCollectionIds || [];
  const excludedCollectionIds = firstExcluded.filter((id) =>
    excludedSets.every((set) => set.has(id)),
  );

  return {
    scopeCollectionIds,
    excludedCollectionIds: excludedCollectionIds.length
      ? excludedCollectionIds
      : undefined,
  };
}

async function readMatchingExistingNotes(
  item: Zotero.Item,
  template: ProcessingTemplate,
  context: TemplateContextSnapshot,
  allowedRestrictedEndpointId?: string,
): Promise<{ text: string; consumedRestrictedEndpointId?: string }> {
  const cfg = template.inputs.existingNotes;
  if (!cfg?.enabled) return { text: "" };

  const noteIDs: number[] = item.getNotes?.() || [];
  if (!noteIDs.length) return { text: "" };

  const rawPattern = (cfg.titlePattern || "").trim();
  const matchMode = cfg.matchMode || "template";
  const maxChars = cfg.maxChars && cfg.maxChars > 0 ? cfg.maxChars : 20000;
  let regex: RegExp | null = null;
  let expectedTitle = "";

  if (rawPattern) {
    if (matchMode === "regex") {
      try {
        regex = new RegExp(rawPattern, "i");
      } catch {
        return { text: "" };
      }
    } else {
      expectedTitle = renderTemplateString(rawPattern, context)
        .trim()
        .toLowerCase();
      // 非空标题模板渲染为空（如缺失 {{doi}}）时视为无匹配，避免退化为读取全部笔记
      if (!expectedTitle) {
        return { text: "" };
      }
    }
  }

  const normalizedAllowedEndpoint = (allowedRestrictedEndpointId || "").trim();
  let consumedRestrictedEndpointId: string | undefined;
  const blocks: string[] = [];
  for (const nid of noteIDs) {
    const note = await Zotero.Items.getAsync(nid);
    if (!note || note.deleted) continue;
    const html = String((note as Zotero.Item).getNote?.() || "");
    const noteRestrictedEndpointId =
      extractTemplatePlanMetadata(html)?.restrictedEndpointId?.trim() || "";
    if (
      noteRestrictedEndpointId &&
      noteRestrictedEndpointId !== normalizedAllowedEndpoint
    ) {
      // 带有受限来源端点的骨架笔记只允许发往原锁定端点，阻止改绑或跨端点模板借道 existingNotes 读取
      continue;
    }
    const title = extractNoteTitle(html);
    if (rawPattern) {
      if (regex && !regex.test(title)) continue;
      if (
        !regex &&
        expectedTitle &&
        title.toLowerCase() !== expectedTitle &&
        !title.toLowerCase().includes(expectedTitle)
      ) {
        continue;
      }
    }
    const plainText = html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (plainText) {
      if (noteRestrictedEndpointId) {
        consumedRestrictedEndpointId = noteRestrictedEndpointId;
      }
      blocks.push(title ? `### ${title}\n${plainText}` : plainText);
    }
  }

  const combined = blocks.join("\n\n").trim();
  const text =
    combined.length > maxChars
      ? `${combined.slice(0, maxChars)}\n...`
      : combined;
  return { text, consumedRestrictedEndpointId };
}

export function normalizeTagPrefixesKey(prefixes: readonly string[]): string {
  return JSON.stringify(
    Array.from(new Set(prefixes.map((p) => p.trim()).filter(Boolean))).sort(),
  );
}

export function normalizeCollectionFilterKey(filter: {
  scopeCollectionIds?: number[];
  excludedCollectionIds?: number[];
}): string {
  const normalizeIds = (ids?: number[]) => {
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const sorted = Array.from(
      new Set(ids.filter((id) => Number.isFinite(id))),
    ).sort((a, b) => a - b);
    return sorted.length > 0 ? sorted : null;
  };
  return JSON.stringify({
    scope: normalizeIds(filter.scopeCollectionIds),
    excluded: normalizeIds(filter.excludedCollectionIds),
  });
}

/**
 * 判定同组模板的文库标签与合集筛选规则是否完全一致，决定能否纳入共享 `<LibraryContext>`。
 */
export function resolveSharedLibraryFilterPolicy(
  templates: readonly ProcessingTemplate[],
): {
  shareAllTags: boolean;
  shareAllCollections: boolean;
  sharedExcludeTagPrefixes?: string[];
  sharedCollectionFilter?: {
    scopeCollectionIds?: number[];
    excludedCollectionIds?: number[];
  };
} {
  const tagTemplates = templates.filter((t) => t.inputs.libraryAllTags);
  let shareAllTags = false;
  let sharedExcludeTagPrefixes: string[] | undefined;
  if (tagTemplates.length > 0) {
    const firstPrefixes = collectExcludeTagPrefixes(tagTemplates[0]);
    const firstKey = normalizeTagPrefixesKey(firstPrefixes);
    shareAllTags = tagTemplates.every(
      (t) => normalizeTagPrefixesKey(collectExcludeTagPrefixes(t)) === firstKey,
    );
    if (shareAllTags) {
      sharedExcludeTagPrefixes = firstPrefixes;
    }
  }

  const colTemplates = templates.filter((t) => t.inputs.libraryAllCollections);
  let shareAllCollections = false;
  let sharedCollectionFilter:
    | { scopeCollectionIds?: number[]; excludedCollectionIds?: number[] }
    | undefined;
  if (colTemplates.length > 0) {
    const firstFilter = collectCollectionFilter(colTemplates[0]);
    const firstKey = normalizeCollectionFilterKey(firstFilter);
    shareAllCollections = colTemplates.every(
      (t) =>
        normalizeCollectionFilterKey(collectCollectionFilter(t)) === firstKey,
    );
    if (shareAllCollections) {
      sharedCollectionFilter = firstFilter;
    }
  }

  return {
    shareAllTags,
    shareAllCollections,
    sharedExcludeTagPrefixes,
    sharedCollectionFilter,
  };
}

/**
 * 按模板 `inputs` 声明按需采集上下文快照。
 * 未勾选 `attachmentFulltext` 时绝不触碰附件。
 */
export async function buildTemplateContextSnapshot(
  template: ProcessingTemplate,
  item: Zotero.Item,
  options: {
    date?: string;
    inputsOverride?: TemplateInputs;
    excludeTagPrefixesOverride?: string[];
    collectionFilterOverride?: {
      scopeCollectionIds?: number[];
      excludedCollectionIds?: number[];
    };
    allowedRestrictedEndpointId?: string;
    onRestrictedNoteConsumed?: (endpointId: string) => void;
  } = {},
): Promise<TemplateContextSnapshot> {
  const inputs = options.inputsOverride || template.inputs;
  const snapshot = buildItemContext(template, item, options.date, inputs);

  if (inputs.libraryAllTags) {
    const excludePrefixes =
      options.excludeTagPrefixesOverride ?? collectExcludeTagPrefixes(template);
    const allTags = await listLibraryTags(item.libraryID, {
      excludePrefixes: excludePrefixes.length ? excludePrefixes : undefined,
    });
    snapshot.allTags = allTags.join(", ");
  }

  if (inputs.libraryAllCollections) {
    const filter =
      options.collectionFilterOverride ?? collectCollectionFilter(template);
    const nodes = listLibraryCollections(item.libraryID, filter);
    snapshot.allCollections = nodes.map((node) => node.path).join("\n");
  }

  if (inputs.existingNotes?.enabled) {
    const effectiveTemplate = options.inputsOverride
      ? { ...template, inputs }
      : template;
    const allowedRestrictedEndpointId =
      options.allowedRestrictedEndpointId !== undefined
        ? options.allowedRestrictedEndpointId
        : template.endpointId?.trim() || "";
    const notesResult = await readMatchingExistingNotes(
      item,
      effectiveTemplate,
      snapshot,
      allowedRestrictedEndpointId,
    );
    snapshot.existingNotes = notesResult.text;
    if (notesResult.consumedRestrictedEndpointId) {
      options.onRestrictedNoteConsumed?.(
        notesResult.consumedRestrictedEndpointId,
      );
    }
  }

  snapshot.runtimeInputsResolved = true;
  return snapshot;
}

/** 仅采集条目本身的变量，供状态列和运行前检查共用。 */
export function buildItemContext(
  template: ProcessingTemplate,
  item: Zotero.Item,
  date = formatIsoDate(),
  inputs = template.inputs,
): TemplateContextSnapshot {
  const snapshot = buildEmptyContextSnapshot(template.id, template.name, date);

  // 基础标题与作者字段用于 skip rule 变量展开和笔记/文件名模板，始终安全读取
  snapshot.title = readItemFieldValue(item, "standardField", "title");
  snapshot.shortTitle = readItemFieldValue(item, "standardField", "shortTitle");
  snapshot.citationKey = readItemCitationKey(item);
  const dateField = readItemFieldValue(item, "standardField", "date");
  snapshot.year = extractYear(dateField);
  const { authors, firstAuthor } = formatCreators(item);
  snapshot.authors = authors;
  snapshot.firstAuthor = firstAuthor;

  if (inputs.metadataAndAbstract) {
    snapshot.publicationTitle =
      readItemFieldValue(item, "standardField", "publicationTitle") ||
      readItemFieldValue(item, "standardField", "bookTitle") ||
      readItemFieldValue(item, "standardField", "proceedingsTitle");
    snapshot.abstract = readItemFieldValue(
      item,
      "standardField",
      "abstractNote",
    );
    snapshot.doi = readItemFieldValue(item, "standardField", "DOI");
    try {
      const itemTypeID = (item as { itemTypeID?: number }).itemTypeID;
      if (
        typeof itemTypeID === "number" &&
        typeof Zotero !== "undefined" &&
        typeof Zotero.ItemTypes?.getName === "function"
      ) {
        snapshot.itemType = Zotero.ItemTypes.getName(itemTypeID) || "";
      }
    } catch {
      snapshot.itemType = "";
    }
  }

  for (const fieldName of inputs.itemFields || []) {
    const trimmed = fieldName.trim();
    if (!trimmed) continue;
    snapshot.itemFields[trimmed] = readItemFieldValue(
      item,
      "standardField",
      trimmed,
    );
  }

  const extraKeys = inputs.extraKeys || [];
  if (extraKeys.length > 0) {
    const rawExtra = readItemFieldValue(item, "standardField", "extra");
    const extraMap = parseExtraMap(rawExtra);
    for (const key of extraKeys) {
      const trimmed = key.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      const matchedEntry = Object.entries(extraMap).find(
        ([k]) => k.toLowerCase() === lower,
      );
      snapshot.extraValues[trimmed] = matchedEntry ? matchedEntry[1] : "";
    }
  }

  if (inputs.itemTags) {
    const tags = getItemTags(item);
    snapshot.itemTags = tags.join(", ");
  }

  return snapshot;
}
