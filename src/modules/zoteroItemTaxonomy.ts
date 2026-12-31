/**
 * Zotero 条目标签与合集事务工具模块
 *
 * 独立于研究助手（agent/），提供可复用的标签读取/写入与合集层级树/归类事务操作。
 * 所有写操作均校验文库可编辑性与条目归属，并通过 Zotero saveTx / DB 事务落盘。
 */

import { getString } from "../utils/locale";

export const DEFAULT_COLLECTION_PATH_SEPARATOR = " / ";
export const DEFAULT_MAX_NEW_SUBCOLLECTION_DEPTH = 2;
export const DEFAULT_EXCLUDED_TAG_PREFIXES = ["AI-"];

const DEFAULT_PLUGIN_COLLECTION_SUPPRESS_MS = 5000;
const recentPluginCollectionAssignments = new Map<number, number>();

/**
 * 标记指定条目刚刚由插件本身写入了合集归属，用于通知 AutoScanManager 在短窗口内忽略由此触发的
 * Zotero `collection-item` add 事件，避免自动归类模板导致自触发循环。
 */
export function markPluginCollectionAssignment(
  itemId: number,
  durationMs: number = DEFAULT_PLUGIN_COLLECTION_SUPPRESS_MS,
): void {
  if (!Number.isInteger(itemId) || itemId <= 0) return;
  const expiresAt = Date.now() + Math.max(500, durationMs);
  const existing = recentPluginCollectionAssignments.get(itemId) || 0;
  recentPluginCollectionAssignments.set(itemId, Math.max(existing, expiresAt));
}

export function isRecentPluginCollectionAssignment(itemId: number): boolean {
  const expiresAt = recentPluginCollectionAssignments.get(itemId);
  if (expiresAt === undefined) return false;
  if (Date.now() <= expiresAt) return true;
  recentPluginCollectionAssignments.delete(itemId);
  return false;
}

export function clearPluginCollectionAssignmentSuppression(): void {
  recentPluginCollectionAssignments.clear();
}

/** 解析生效的系统标签排除前缀：undefined 时默认 ["AI-"]；显式传 [] 时清空；非空时至少包含 "AI-" */
export function resolveEffectiveExcludeTagPrefixes(
  excludeTagPrefixes?: string[],
): string[] {
  if (Array.isArray(excludeTagPrefixes)) {
    if (excludeTagPrefixes.length === 0) return [];
    const prefixes = new Set<string>(DEFAULT_EXCLUDED_TAG_PREFIXES);
    for (const prefix of excludeTagPrefixes) {
      const trimmed = normalizeTagName(prefix);
      if (trimmed) prefixes.add(trimmed);
    }
    return Array.from(prefixes);
  }
  return [...DEFAULT_EXCLUDED_TAG_PREFIXES];
}

export interface TaxonomyTagEntry {
  tag: string;
  type?: number;
}

export interface ListLibraryTagsOptions {
  /** 需要排除的标签前缀（如 ["AI-"]），大小写不敏感匹配 */
  excludePrefixes?: string[];
  /** 若提供，仅保留匹配任一前缀的标签，大小写不敏感匹配 */
  includePrefixes?: string[];
  /** 可选：传递给 Zotero.Tags.getAll 的标签类型数组（0=手动，1=自动） */
  types?: number[];
  /** 去重时是否忽略大小写（默认 true） */
  caseInsensitiveDedupe?: boolean;
}

export interface GetItemTagsOptions {
  excludePrefixes?: string[];
  /** 可选：按标签类型过滤（0=手动，1=自动） */
  types?: number[];
}

export type TaxonomyWriteMode = "append" | "overwrite";

export interface WriteItemTagsOptions {
  /** 是否允许创建文库中尚不存在的新标签（默认 false，仅复用已有标签） */
  allowCreateNew?: boolean;
  writeMode?: TaxonomyWriteMode;
  /** 过滤系统前缀（如 ["AI-"]），匹配前缀的新标签会被忽略 */
  excludePrefixes?: string[];
  /** 可选：预加载的文库已有标签列表；未提供且 allowCreateNew=false 时自动查询 */
  knownLibraryTags?: string[];
  /** 若需要从文库查询已有标签时传递给 Zotero.Tags.getAll 的 types */
  types?: number[];
}

export interface WriteTagsResult {
  existing: string[];
  removed: string[];
  /** 实际追加到条目上的全部标签（等于 reused + created） */
  added: string[];
  /** 追加的标签中复用自文库已有标签的部分（已归一为库内标准写法） */
  reused: string[];
  /** 追加的标签中文库原本不存在、本次新建的部分（仅 allowCreateNew=true） */
  created: string[];
  /** 候选标签中条目原本已拥有的标签（已去重，未重复写入也未计入拦截） */
  alreadyPresent: string[];
  /** 被拦截/忽略的候选标签（命中排除前缀，或 allowCreateNew=false 且库内不存在） */
  skipped: string[];
  skippedReasons?: Record<string, "excluded-prefix" | "creation-disabled">;
  finalTags: string[];
  changed: boolean;
}

export interface FlatCollectionRecord {
  id: number;
  key: string;
  name: string;
  parentID: number | null;
  libraryID: number;
  deleted?: boolean;
}

export interface CollectionNode {
  id: number;
  key: string;
  name: string;
  parentId: number | null;
  libraryID: number;
  depth: number;
  segments: string[];
  path: string;
}

export interface ListLibraryCollectionsOptions {
  /** 白名单合集 ID；为空或未传表示不限范围 */
  scopeCollectionIds?: number[];
  /** 黑名单合集 ID；命中的合集会被排除 */
  excludedCollectionIds?: number[];
  /** 白/黑名单是否连带匹配子合集（默认 true） */
  includeDescendants?: boolean;
  /** 路径拼接分隔符（默认 " / "） */
  separator?: string;
}

export type CollectionTarget =
  number | string | { collectionId?: number; path?: string };

export interface AssignCollectionsOptions {
  writeMode?: TaxonomyWriteMode;
  /** 是否允许归入多个合集（默认 true） */
  allowMultiple?: boolean;
  /** 候选合集白名单 ID */
  scopeCollectionIds?: number[];
  /** 排除合集黑名单 ID */
  excludedCollectionIds?: number[];
  /** 路径不存在时是否允许按需新建子合集（默认 false） */
  allowCreateSubcollection?: boolean;
  /**
   * 允许新建子合集的基准父合集 ID 列表。
   * 使用 null 表示允许在文库根目录创建。
   * 当 allowCreateSubcollection=true 且未传或为空时，拒绝创建未知路径。
   */
  createUnderParentIds?: Array<number | null>;
  /** 允许在基准父合集下新建子合集的最大深度（默认 2，最小 1） */
  maxNewDepth?: number;
  /** 归类成功后从这些来源合集移出（未传或为空则不移出任何合集） */
  removeFromSourceCollectionIds?: number[];
  /** 路径输出分隔符（默认 " / "） */
  separator?: string;
}

export interface SkippedCollectionTarget {
  target: CollectionTarget;
  reason: string;
}

export interface AssignCollectionsResult {
  /** 本次成功匹配到的有效目标合集 ID（包含条目原本已位于其中的目标合集） */
  assignedIds: number[];
  /** 本次新加入条目的合集 ID */
  addedIds: number[];
  createdCollections: CollectionNode[];
  removedIds: number[];
  skippedTargets: SkippedCollectionTarget[];
  beforeIds: number[];
  afterIds: number[];
  changed: boolean;
}

function assertLibraryEditable(libraryID: number): void {
  if (!Zotero.Libraries.isEditable(libraryID)) {
    throw new Error(
      getString("taxonomy-error-library-read-only", {
        args: { libraryId: libraryID },
      }),
    );
  }
}

function assertTopLevelItem(item: Zotero.Item): void {
  if (!item || item.deleted) {
    throw new Error(getString("taxonomy-error-item-unavailable"));
  }
  if (item.parentID) {
    throw new Error(
      getString("taxonomy-error-top-level-required", {
        args: { itemId: item.id, parentId: item.parentID },
      }),
    );
  }
}

function normalizePrefixes(prefixes?: string[]): string[] {
  if (!Array.isArray(prefixes)) return [];
  return prefixes
    .map((prefix) =>
      String(prefix || "")
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean);
}

/** 标准化单个标签名称：去除首尾空白 */
export function normalizeTagName(tag: string): string {
  return String(tag || "").trim();
}

/** 检查标签是否匹配任一前缀（大小写不敏感） */
export function matchesTagPrefix(tag: string, prefixes?: string[]): boolean {
  const normalizedPrefixes = normalizePrefixes(prefixes);
  if (!normalizedPrefixes.length) return false;
  const lower = normalizeTagName(tag).toLowerCase();
  return normalizedPrefixes.some((prefix) => lower.startsWith(prefix));
}

/** 对标签列表执行标准化、前/后缀过滤、去重与字典序排序 */
export function filterAndNormalizeTags(
  tags: Array<string | TaxonomyTagEntry>,
  options: ListLibraryTagsOptions = {},
): string[] {
  const excludePrefixes = normalizePrefixes(options.excludePrefixes);
  const includePrefixes = normalizePrefixes(options.includePrefixes);
  const caseInsensitive = options.caseInsensitiveDedupe ?? true;
  const allowedTypes = options.types ? new Set(options.types) : null;

  const seen = new Set<string>();
  const result: string[] = [];

  for (const entry of tags) {
    if (typeof entry !== "string" && allowedTypes) {
      const entryType = entry.type ?? 0;
      if (!allowedTypes.has(entryType)) continue;
    }
    const raw = typeof entry === "string" ? entry : entry?.tag;
    const tag = normalizeTagName(raw);
    if (!tag) continue;

    const lower = tag.toLowerCase();
    if (
      excludePrefixes.length &&
      excludePrefixes.some((prefix) => lower.startsWith(prefix))
    ) {
      continue;
    }
    if (
      includePrefixes.length &&
      !includePrefixes.some((prefix) => lower.startsWith(prefix))
    ) {
      continue;
    }

    const dedupeKey = caseInsensitive ? lower : tag;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    result.push(tag);
  }

  return result.sort((a, b) => a.localeCompare(b));
}

/**
 * 纯函数：计算标签写入计划，便于无宿主单元测试。
 * - 默认追加，覆盖时保留排除前缀和匹配到的原标签类型
 * - allowCreateNew=false 时仅保留 knownLibraryTags 中已存在的标签（并归一为库内标准写法）
 */
export function planTagWrite(
  existingEntries: TaxonomyTagEntry[],
  incomingTags: string[],
  options: WriteItemTagsOptions = {},
): {
  plan: WriteTagsResult;
  nextEntries: Array<{ tag: string; type: number }>;
} {
  const allowCreateNew = options.allowCreateNew ?? false;
  const excludePrefixes = normalizePrefixes(options.excludePrefixes);

  const normalizedExisting = existingEntries
    .map((entry) => ({
      tag: normalizeTagName(entry.tag),
      type: entry.type ?? 0,
    }))
    .filter((entry) => Boolean(entry.tag));

  const existingNames = normalizedExisting.map((entry) => entry.tag);
  const nextEntries = [...normalizedExisting];
  const nextKeys = new Set(nextEntries.map((entry) => entry.tag.toLowerCase()));

  const libraryTagMap = new Map<string, string>();
  if (Array.isArray(options.knownLibraryTags)) {
    for (const raw of options.knownLibraryTags) {
      const normalized = normalizeTagName(raw);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (!libraryTagMap.has(key)) {
        libraryTagMap.set(key, normalized);
      }
    }
  }

  const added: string[] = [];
  const reused: string[] = [];
  const created: string[] = [];
  const alreadyPresent: string[] = [];
  const skipped: string[] = [];
  const skippedReasons: NonNullable<WriteTagsResult["skippedReasons"]> =
    Object.create(null);
  const seenIncoming = new Set<string>();

  for (const raw of incomingTags) {
    const candidate = normalizeTagName(raw);
    if (!candidate) continue;

    const key = candidate.toLowerCase();
    if (seenIncoming.has(key)) continue;
    seenIncoming.add(key);

    if (
      excludePrefixes.length &&
      excludePrefixes.some((prefix) => key.startsWith(prefix))
    ) {
      skipped.push(candidate);
      skippedReasons[candidate] = "excluded-prefix";
      continue;
    }

    const canonical = libraryTagMap.get(key);
    const resolvedTag = canonical ?? candidate;
    const resolvedKey = resolvedTag.toLowerCase();

    if (nextKeys.has(resolvedKey)) {
      alreadyPresent.push(resolvedTag);
      continue;
    }

    if (!allowCreateNew && !canonical) {
      skipped.push(candidate);
      skippedReasons[candidate] = "creation-disabled";
      continue;
    }

    nextKeys.add(resolvedKey);
    nextEntries.push({ tag: resolvedTag, type: 0 });
    added.push(resolvedTag);
    if (canonical) {
      reused.push(resolvedTag);
    } else {
      created.push(resolvedTag);
    }
  }

  const removed: string[] = [];
  // 只在存在有效目标时覆盖，沿用原标签的大小写和类型。
  const overwrite =
    options.writeMode === "overwrite" &&
    (added.length > 0 || alreadyPresent.length > 0);
  const finalEntries = overwrite
    ? nextEntries.filter(({ tag }) => {
        const key = tag.toLowerCase();
        if (
          seenIncoming.has(key) ||
          excludePrefixes.some((prefix) => key.startsWith(prefix))
        )
          return true;
        removed.push(tag);
        return false;
      })
    : nextEntries;
  const finalTags = finalEntries.map((entry) => entry.tag);
  const changed = added.length > 0 || removed.length > 0;

  return {
    plan: {
      existing: existingNames,
      removed,
      added,
      reused,
      created,
      alreadyPresent,
      skipped,
      skippedReasons,
      finalTags,
      changed,
    },
    nextEntries: finalEntries,
  };
}

/** 获取指定文库的所有标签（支持前缀过滤与标准化） */
export async function listLibraryTags(
  libraryID: number,
  options: ListLibraryTagsOptions = {},
): Promise<string[]> {
  const rawTags = await Zotero.Tags.getAll(libraryID, options.types);
  return filterAndNormalizeTags(rawTags || [], options);
}

/** 获取条目当前标签列表（支持前缀与类型过滤） */
export function getItemTags(
  item: Zotero.Item,
  options: GetItemTagsOptions = {},
): string[] {
  const entries = (item.getTags() || []) as TaxonomyTagEntry[];
  return filterAndNormalizeTags(entries, {
    excludePrefixes: options.excludePrefixes,
    types: options.types,
    caseInsensitiveDedupe: true,
  });
}

/** 向单个条目写入标签（默认保留原有标签、去重、支持 allowCreateNew 校验，走 saveTx 事务） */
export async function writeItemTags(
  item: Zotero.Item,
  incomingTags: string[],
  options: WriteItemTagsOptions = {},
): Promise<WriteTagsResult> {
  if (!item || item.deleted) {
    throw new Error(getString("taxonomy-error-item-unavailable"));
  }
  assertLibraryEditable(item.libraryID);

  const knownLibraryTags =
    options.knownLibraryTags ??
    (await listLibraryTags(item.libraryID, {
      types: options.types,
      excludePrefixes: options.excludePrefixes,
    }));

  const existingEntries = (item.getTags() || []) as TaxonomyTagEntry[];
  const { plan, nextEntries } = planTagWrite(existingEntries, incomingTags, {
    ...options,
    knownLibraryTags,
  });

  if (!plan.changed) {
    return plan;
  }

  item.setTags(nextEntries);
  await item.saveTx();
  return plan;
}

/** 批量向多个同库条目写入标签（统一走 Zotero.DB.executeTransaction 事务） */
export async function writeItemsTags(
  items: Zotero.Item[],
  incomingTags: string[],
  options: WriteItemTagsOptions = {},
): Promise<Array<{ itemId: number; result: WriteTagsResult }>> {
  if (!items.length) return [];

  const libraryID = items[0].libraryID;
  for (const item of items) {
    if (!item || item.deleted) {
      throw new Error(getString("taxonomy-error-item-unavailable"));
    }
    if (item.libraryID !== libraryID) {
      throw new Error(getString("taxonomy-error-same-library-required"));
    }
  }
  assertLibraryEditable(libraryID);

  const knownLibraryTags =
    options.knownLibraryTags ??
    (await listLibraryTags(libraryID, {
      types: options.types,
      excludePrefixes: options.excludePrefixes,
    }));

  return Zotero.DB.executeTransaction(async () => {
    const results: Array<{ itemId: number; result: WriteTagsResult }> = [];
    for (const item of items) {
      const existingEntries = (item.getTags() || []) as TaxonomyTagEntry[];
      const { plan, nextEntries } = planTagWrite(
        existingEntries,
        incomingTags,
        {
          ...options,
          knownLibraryTags,
        },
      );
      if (plan.changed) {
        item.setTags(nextEntries);
        await item.save();
      }
      results.push({ itemId: item.id, result: plan });
    }
    return results;
  });
}

/** 将原始合集路径字符串拆分为非空名称片段（兼容 "/"、" / "、">"、"\\" 及传入分隔符） */
export function normalizeCollectionPath(
  rawPath: string,
  separator = DEFAULT_COLLECTION_PATH_SEPARATOR,
): string[] {
  const input = String(rawPath || "").trim();
  if (!input) return [];
  const chunks =
    separator && separator !== "/" ? input.split(separator) : [input];
  return chunks
    .flatMap((chunk) => chunk.split(/[/>\\]+/))
    .map((segment) => segment.trim())
    .filter(Boolean);
}

/** 将路径片段拼接为规范路径字符串 */
export function formatCollectionPath(
  segments: string[],
  separator = DEFAULT_COLLECTION_PATH_SEPARATOR,
): string {
  return segments.join(separator);
}

function normalizeCollectionIdList(ids?: number[]): Set<number> {
  const set = new Set<number>();
  if (!Array.isArray(ids)) return set;
  for (const id of ids) {
    const numeric = Number(id);
    if (Number.isInteger(numeric) && numeric > 0) {
      set.add(numeric);
    }
  }
  return set;
}

/**
 * 纯函数：基于扁平合集记录构建完整层级树（含路径表示如 "A / B / C"）。
 * 支持白名单/黑名单过滤，并防止异常环状 parentID 造成死循环。
 */
export function buildCollectionTree(
  records: FlatCollectionRecord[],
  options: ListLibraryCollectionsOptions = {},
): CollectionNode[] {
  const separator = options.separator ?? DEFAULT_COLLECTION_PATH_SEPARATOR;
  const includeDescendants = options.includeDescendants ?? true;
  const scopeSet = normalizeCollectionIdList(options.scopeCollectionIds);
  const excludedSet = normalizeCollectionIdList(options.excludedCollectionIds);

  const byId = new Map<number, FlatCollectionRecord>();
  for (const record of records) {
    if (record.deleted) continue;
    byId.set(record.id, record);
  }

  const segmentsCache = new Map<number, string[]>();
  const ancestorIdsCache = new Map<number, Set<number>>();

  const resolveChain = (
    id: number,
  ): { segments: string[]; ancestors: Set<number> } => {
    const cachedSegments = segmentsCache.get(id);
    const cachedAncestors = ancestorIdsCache.get(id);
    if (cachedSegments && cachedAncestors) {
      return { segments: cachedSegments, ancestors: cachedAncestors };
    }

    const segments: string[] = [];
    const ancestors = new Set<number>();
    const visited = new Set<number>();
    let current = byId.get(id);

    while (current && !visited.has(current.id)) {
      visited.add(current.id);
      ancestors.add(current.id);
      segments.push(current.name.trim() || String(current.id));
      current =
        current.parentID && current.parentID > 0
          ? byId.get(current.parentID)
          : undefined;
    }

    segments.reverse();
    segmentsCache.set(id, segments);
    ancestorIdsCache.set(id, ancestors);
    return { segments, ancestors };
  };

  const nodes: CollectionNode[] = [];
  for (const record of byId.values()) {
    const { segments, ancestors } = resolveChain(record.id);

    if (scopeSet.size > 0) {
      const inScope = includeDescendants
        ? Array.from(ancestors).some((ancestorId) => scopeSet.has(ancestorId))
        : scopeSet.has(record.id);
      if (!inScope) continue;
    }

    if (excludedSet.size > 0) {
      const isExcluded = includeDescendants
        ? Array.from(ancestors).some((ancestorId) =>
            excludedSet.has(ancestorId),
          )
        : excludedSet.has(record.id);
      if (isExcluded) continue;
    }

    nodes.push({
      id: record.id,
      key: record.key,
      name: record.name,
      parentId: record.parentID && record.parentID > 0 ? record.parentID : null,
      libraryID: record.libraryID,
      depth: segments.length - 1,
      segments,
      path: formatCollectionPath(segments, separator),
    });
  }

  return nodes.sort((a, b) => a.path.localeCompare(b.path) || a.id - b.id);
}

/** 获取指定文库的完整合集层级树（含路径表示与白/黑名单过滤） */
export function listLibraryCollections(
  libraryID: number,
  options: ListLibraryCollectionsOptions = {},
): CollectionNode[] {
  const collections = Zotero.Collections.getByLibrary(libraryID, true) || [];
  const records: FlatCollectionRecord[] = collections.map((collection) => ({
    id: collection.id,
    key: collection.key,
    name: collection.name,
    parentID: collection.parentID || null,
    libraryID: collection.libraryID,
    deleted: Boolean(collection.deleted),
  }));
  return buildCollectionTree(records, options);
}

function makePathKey(segments: string[]): string {
  return segments.map((s) => s.trim().toLowerCase()).join("\0");
}

function makeChildKey(parentId: number | null, name: string): string {
  return `${parentId ?? "root"}::${name.trim().toLowerCase()}`;
}

function isAllowedByFilter(
  nodeId: number,
  ancestors: Set<number>,
  scopeSet: Set<number>,
  excludedSet: Set<number>,
): boolean {
  if (scopeSet.size > 0) {
    const inScope = Array.from(ancestors).some((id) => scopeSet.has(id));
    if (!inScope) return false;
  }
  if (excludedSet.size > 0) {
    const isExcluded = Array.from(ancestors).some((id) => excludedSet.has(id));
    if (isExcluded) return false;
  }
  return nodeId > 0;
}

/**
 * 将顶层条目按路径或 ID 归入一个或多个合集，可选在指定基准父合集下按深度上限安全创建子合集（防同父重名），
 * 并可在归类成功后从指定来源合集移出。全部读写统一在 Zotero DB 事务中完成。
 */
export async function assignItemToCollections(
  item: Zotero.Item,
  targets: CollectionTarget[],
  options: AssignCollectionsOptions = {},
): Promise<AssignCollectionsResult> {
  assertTopLevelItem(item);
  assertLibraryEditable(item.libraryID);

  const libraryID = item.libraryID;
  const allowMultiple = options.allowMultiple ?? true;
  const allowCreate = options.allowCreateSubcollection ?? false;
  const separator = options.separator ?? DEFAULT_COLLECTION_PATH_SEPARATOR;
  const maxNewDepth = Math.max(
    1,
    Math.floor(options.maxNewDepth ?? DEFAULT_MAX_NEW_SUBCOLLECTION_DEPTH),
  );
  const scopeSet = normalizeCollectionIdList(options.scopeCollectionIds);
  const excludedSet = normalizeCollectionIdList(options.excludedCollectionIds);
  const removeFromSourceSet = normalizeCollectionIdList(
    options.removeFromSourceCollectionIds,
  );

  const allowedParentSet = new Set<number | null>();
  if (Array.isArray(options.createUnderParentIds)) {
    for (const parentId of options.createUnderParentIds) {
      if (parentId === null || parentId === 0) {
        allowedParentSet.add(null);
      } else {
        const numeric = Number(parentId);
        if (Number.isInteger(numeric) && numeric > 0) {
          allowedParentSet.add(numeric);
        }
      }
    }
  }

  return Zotero.DB.executeTransaction(async () => {
    const beforeIds = [...(item.getCollections() || [])];
    const allNodes = listLibraryCollections(libraryID, { separator });

    const nodeById = new Map<number, CollectionNode>();
    const nodeByPathKey = new Map<string, CollectionNode>();
    const childByKey = new Map<string, CollectionNode>();
    const ancestorsById = new Map<number, Set<number>>();

    const registerNode = (node: CollectionNode) => {
      nodeById.set(node.id, node);
      nodeByPathKey.set(makePathKey(node.segments), node);
      childByKey.set(makeChildKey(node.parentId, node.name), node);
      const ancestors = new Set<number>([node.id]);
      let parentId = node.parentId;
      const visited = new Set<number>([node.id]);
      while (parentId && !visited.has(parentId)) {
        visited.add(parentId);
        ancestors.add(parentId);
        parentId = nodeById.get(parentId)?.parentId ?? null;
      }
      ancestorsById.set(node.id, ancestors);
    };

    // 先按深度排序注册，确保 ancestorsById 完整
    const sortedByDepth = [...allNodes].sort((a, b) => a.depth - b.depth);
    for (const node of sortedByDepth) {
      registerNode(node);
    }

    const assignedIds: number[] = [];
    const addedIds: number[] = [];
    const createdCollections: CollectionNode[] = [];
    const skippedTargets: SkippedCollectionTarget[] = [];

    for (const target of targets) {
      if (!allowMultiple && assignedIds.length >= 1) {
        skippedTargets.push({ target, reason: "multiple-not-allowed" });
        continue;
      }

      // 解析目标：支持按 ID 或路径
      const targetId =
        typeof target === "number"
          ? target
          : typeof target === "object" && target !== null
            ? target.collectionId
            : undefined;
      const targetPath =
        typeof target === "string"
          ? target
          : typeof target === "object" && target !== null
            ? target.path
            : undefined;

      let resolvedNode: CollectionNode | undefined;

      if (targetId !== undefined) {
        const candidate = nodeById.get(Number(targetId));
        if (!candidate) {
          skippedTargets.push({ target, reason: "collection-not-found" });
          continue;
        }
        const ancestors =
          ancestorsById.get(candidate.id) ?? new Set([candidate.id]);
        if (
          !isAllowedByFilter(candidate.id, ancestors, scopeSet, excludedSet)
        ) {
          skippedTargets.push({ target, reason: "collection-out-of-scope" });
          continue;
        }
        resolvedNode = candidate;
      } else if (targetPath !== undefined) {
        const segments = normalizeCollectionPath(targetPath, separator);
        if (!segments.length) {
          skippedTargets.push({ target, reason: "empty-path" });
          continue;
        }

        const existing = nodeByPathKey.get(makePathKey(segments));
        if (existing) {
          const ancestors =
            ancestorsById.get(existing.id) ?? new Set([existing.id]);
          if (
            !isAllowedByFilter(existing.id, ancestors, scopeSet, excludedSet)
          ) {
            skippedTargets.push({ target, reason: "collection-out-of-scope" });
            continue;
          }
          resolvedNode = existing;
        } else if (!allowCreate) {
          skippedTargets.push({ target, reason: "collection-not-found" });
          continue;
        } else if (!allowedParentSet.size) {
          skippedTargets.push({ target, reason: "create-parent-not-allowed" });
          continue;
        } else {
          // 寻找路径中最长的已存在前缀作为基准起点
          let matchedLength = 0;
          let baseNode: CollectionNode | undefined;
          for (let len = segments.length - 1; len >= 1; len--) {
            const prefixNode = nodeByPathKey.get(
              makePathKey(segments.slice(0, len)),
            );
            if (prefixNode) {
              matchedLength = len;
              baseNode = prefixNode;
              break;
            }
          }

          const remainingSegments = segments.slice(matchedLength);
          if (remainingSegments.length > maxNewDepth) {
            skippedTargets.push({ target, reason: "exceeds-max-new-depth" });
            continue;
          }

          // 校验起点是否落在 allowedParentSet 中：
          // - 若已存在前缀节点，则其 ID 或其任一祖先 ID 在 allowedParentSet 中即可
          // - 若从根目录开始新建，则需要 allowedParentSet 包含 null
          const baseParentAllowed = baseNode
            ? Array.from(
                ancestorsById.get(baseNode.id) ?? new Set([baseNode.id]),
              ).some((id) => allowedParentSet.has(id))
            : allowedParentSet.has(null);

          if (!baseParentAllowed) {
            skippedTargets.push({
              target,
              reason: "create-parent-not-allowed",
            });
            continue;
          }

          // 若基点落在白名单外或黑名单内，拒绝创建
          if (!baseNode && scopeSet.size) {
            skippedTargets.push({ target, reason: "collection-out-of-scope" });
            continue;
          }
          if (baseNode) {
            const baseAncestors =
              ancestorsById.get(baseNode.id) ?? new Set([baseNode.id]);
            if (
              !isAllowedByFilter(
                baseNode.id,
                baseAncestors,
                scopeSet,
                excludedSet,
              )
            ) {
              skippedTargets.push({
                target,
                reason: "collection-out-of-scope",
              });
              continue;
            }
          }

          // 逐级创建缺失的子合集（防同父重名）
          let currentParent: CollectionNode | undefined = baseNode;
          const currentSegments = baseNode ? [...baseNode.segments] : [];
          for (const segment of remainingSegments) {
            const parentId = currentParent?.id ?? null;
            const childKey = makeChildKey(parentId, segment);
            let nextNode = childByKey.get(childKey);
            if (!nextNode) {
              const newCollection = new Zotero.Collection({
                name: segment,
                libraryID,
                ...(parentId ? { parentID: parentId } : {}),
              });
              await newCollection.save();
              const nextSegments = [...currentSegments, segment];
              nextNode = {
                id: newCollection.id,
                key: newCollection.key,
                name: newCollection.name || segment,
                parentId,
                libraryID,
                depth: nextSegments.length - 1,
                segments: nextSegments,
                path: formatCollectionPath(nextSegments, separator),
              };
              registerNode(nextNode);
              createdCollections.push(nextNode);
            }
            currentSegments.push(nextNode.name);
            currentParent = nextNode;
          }

          resolvedNode = currentParent;
        }
      } else {
        skippedTargets.push({ target, reason: "invalid-target" });
        continue;
      }

      if (!resolvedNode) continue;

      if (!assignedIds.includes(resolvedNode.id)) {
        assignedIds.push(resolvedNode.id);
      }
      if (
        !beforeIds.includes(resolvedNode.id) &&
        !addedIds.includes(resolvedNode.id)
      ) {
        item.addToCollection(resolvedNode.id);
        addedIds.push(resolvedNode.id);
      }
    }

    const removedIds: number[] = [];
    if (assignedIds.length > 0) {
      const sources =
        options.writeMode === "overwrite"
          ? beforeIds.filter((id) => {
              const ancestors = ancestorsById.get(id);
              return (
                ancestors &&
                isAllowedByFilter(id, ancestors, scopeSet, excludedSet)
              );
            })
          : removeFromSourceSet;
      for (const sourceId of sources) {
        // 如果目标集合本身包含该来源合集，不自相矛盾地移出
        if (assignedIds.includes(sourceId)) continue;
        if (beforeIds.includes(sourceId)) {
          item.removeFromCollection(sourceId);
          removedIds.push(sourceId);
        }
      }
    }

    const changed = addedIds.length > 0 || removedIds.length > 0;
    if (changed) {
      if (addedIds.length > 0) {
        markPluginCollectionAssignment(item.id);
      }
      await item.save();
    }

    const afterIds = changed ? [...(item.getCollections() || [])] : beforeIds;
    return {
      assignedIds,
      addedIds,
      createdCollections,
      removedIds,
      skippedTargets,
      beforeIds,
      afterIds,
      changed,
    };
  });
}
