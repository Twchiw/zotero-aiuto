/**
 * Zotero 条目标准字段与 Extra 自定义键值读写服务。
 *
 * - 纯函数部分（parse/read/update Extra 与值合并）不依赖 Zotero 全局对象，可直接进行 Node 单元测试。
 * - 宿主适配函数校验字段合法性并统一走 item.saveTx() 落盘。
 */

import { getString } from "../../utils/locale";
import { LLMRequestAbortError } from "../llmproviders/shared/requestAbort";
import { extractJsonFromLlmOutput } from "./taxonomyActionExecutor";
import type {
  FieldTargetType,
  FieldWriteMode,
  WriteFieldMapping,
} from "./types";

/** 匹配 Extra 中标准 `Key: Value` 头部（键名不包含换行与冒号） */
const EXTRA_KEY_LINE_RE = /^([^:\r\n]+?):[ \t]*(.*)$/;
/** 排除裸 URI/URL 行（如 https://example.com），避免将协议前缀误识别为键名 */
const URI_SCHEME_LINE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** 不适合在文本模板字段选择器中直接读写的内部/系统或独立字段 */
const EXCLUDED_STANDARD_FIELD_NAMES = new Set([
  "extra",
  "dateAdded",
  "dateModified",
  "itemType",
  "charset",
  "mimeType",
  "contentType",
  "note",
]);

/** 标准字段名到模板短变量名的精确 1:1 映射 */
export const STANDARD_FIELD_SHORT_VARIABLE_MAP: Readonly<
  Record<string, string>
> = {
  title: "title",
  shortTitle: "shortTitle",
  publicationTitle: "publicationTitle",
  abstractNote: "abstract",
  DOI: "doi",
};

const FALLBACK_STANDARD_FIELD_NAMES: readonly string[] = [
  "title",
  "shortTitle",
  "abstractNote",
  "date",
  "publicationTitle",
  "bookTitle",
  "proceedingsTitle",
  "volume",
  "issue",
  "pages",
  "section",
  "publisher",
  "place",
  "language",
  "DOI",
  "ISBN",
  "ISSN",
  "URL",
  "accessDate",
  "archive",
  "archiveLocation",
  "libraryCatalog",
  "callNumber",
  "rights",
  "series",
  "seriesTitle",
  "seriesNumber",
  "edition",
  "numPages",
  "journalAbbreviation",
  "conferenceName",
  "university",
  "institution",
  "thesisType",
  "reportNumber",
  "reportType",
  "patentNumber",
  "websiteTitle",
  "blogTitle",
  "forumTitle",
  "encyclopediaTitle",
  "dictionaryTitle",
];

export interface StandardFieldOption {
  name: string;
  label: string;
  isBaseField?: boolean;
  shortVariable?: string;
}

export interface ExtraKeyOption {
  key: string;
  count: number;
}

export type WriteFieldMappingSkipReason =
  "empty-mapping-config" | "missing-or-empty" | "invalid-field-for-type";

export interface WriteFieldMappingWrittenEntry {
  jsonKey: string;
  targetType: FieldTargetType;
  fieldName: string;
  resolvedFieldName: string;
  previousValue: string;
  nextValue: string;
}

export interface WriteFieldMappingUnchangedEntry {
  jsonKey: string;
  targetType: FieldTargetType;
  fieldName: string;
  resolvedFieldName: string;
  value: string;
}

export interface WriteFieldMappingSkippedEntry {
  jsonKey: string;
  targetType: FieldTargetType;
  fieldName: string;
  reason: WriteFieldMappingSkipReason;
}

export interface WriteFieldMappingsResult {
  written: WriteFieldMappingWrittenEntry[];
  unchanged: WriteFieldMappingUnchangedEntry[];
  skipped: WriteFieldMappingSkippedEntry[];
  changed: boolean;
}

export interface WriteFieldMappingsOptions {
  /** 已提交且需要跳过重复写入的字段映射（按 jsonKey 小写索引） */
  committedFields?: ReadonlyMap<
    string,
    import("../taskQueueTypes").CommittedFieldEntry
  >;
  /** 计算字段值 SHA-256 的摘要函数（不传时默认使用 Web Crypto SHA-256） */
  hashValue?: (value: string) => Promise<string>;
  /** 已提交的 jsonKey 当前值发生漂移时的回调 */
  onCommittedFieldDrift?: (
    entry: import("../taskQueueTypes").CommittedFieldEntry,
    currentValue: string,
  ) => Promise<"skip" | "rewrite" | "cancel">;
}

async function defaultHashFieldValue(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(String(value ?? ""));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

const libraryExtraKeysCache = new Map<number, ExtraKeyOption[]>();

/**
 * 列出 Zotero 11 标准字段候选清单（用于 UI 选择器）。
 * - 宿主环境调用 `Zotero.ItemFields.getAll()` 与单参数 `getLocalizedString(name)`；
 * - 无宿主 API 环境（如 Node 单测 / DOM fixture）返回常用标准字段回退清单。
 */
export function listStandardFieldOptions(): StandardFieldOption[] {
  const itemFields = (
    globalThis as {
      Zotero?: {
        ItemFields?: {
          getAll?: () => Array<{ id: number; name: string }>;
          getLocalizedString?: (field: string) => string;
          isBaseField?: (fieldID: number) => boolean;
        };
      };
    }
  ).Zotero?.ItemFields;

  if (itemFields && typeof itemFields.getAll === "function") {
    let rawFields: Array<{ id: number; name: string }> = [];
    try {
      const candidate = itemFields.getAll();
      if (Array.isArray(candidate)) {
        rawFields = candidate;
      }
    } catch {
      rawFields = [];
    }

    if (rawFields.length > 0) {
      const seen = new Set<string>();
      const options: StandardFieldOption[] = [];
      for (const field of rawFields) {
        const name = normalizeKey(field?.name);
        if (
          !name ||
          seen.has(name) ||
          EXCLUDED_STANDARD_FIELD_NAMES.has(name)
        ) {
          continue;
        }
        seen.add(name);

        let label = name;
        if (typeof itemFields.getLocalizedString === "function") {
          try {
            const localized = itemFields.getLocalizedString(name);
            if (typeof localized === "string" && localized.trim()) {
              label = localized.trim();
            }
          } catch {
            label = name;
          }
        }

        const isBaseField =
          typeof itemFields.isBaseField === "function"
            ? Boolean(itemFields.isBaseField(field.id))
            : undefined;
        const shortVariable = Object.prototype.hasOwnProperty.call(
          STANDARD_FIELD_SHORT_VARIABLE_MAP,
          name,
        )
          ? STANDARD_FIELD_SHORT_VARIABLE_MAP[name]
          : undefined;

        options.push({
          name,
          label,
          ...(isBaseField !== undefined ? { isBaseField } : {}),
          ...(shortVariable ? { shortVariable } : {}),
        });
      }
      return options;
    }
  }

  return FALLBACK_STANDARD_FIELD_NAMES.map((name) => {
    const shortVariable = Object.prototype.hasOwnProperty.call(
      STANDARD_FIELD_SHORT_VARIABLE_MAP,
      name,
    )
      ? STANDARD_FIELD_SHORT_VARIABLE_MAP[name]
      : undefined;
    return {
      name,
      label: name,
      ...(shortVariable ? { shortVariable } : {}),
    };
  });
}

/**
 * 纯函数：从一组 Extra 文本中统计全部已解析键名与出现条目频次。
 * - 保留全部已解析键（含 `tex.*`、`Citation Key` 等）；
 * - 大小写不敏感去重，同一条目内同一键计 1 次；
 * - 保留最高频写法（平局按首次出现）；
 * - 按 `count` 降序，同频按 `key.localeCompare` 排序。
 */
export function collectExtraKeysFromTexts(
  extraTexts: string[],
): ExtraKeyOption[] {
  interface KeyBucket {
    count: number;
    variants: Map<string, { count: number; firstIndex: number }>;
  }

  const buckets = new Map<string, KeyBucket>();
  let orderCounter = 0;

  for (const extraText of extraTexts) {
    const seenLowerInItem = new Set<string>();
    for (const entry of parseExtraEntries(extraText)) {
      if (entry.kind !== "kv" || !entry.key) continue;
      const lower = entry.key.toLowerCase();
      if (seenLowerInItem.has(lower)) continue;
      seenLowerInItem.add(lower);

      let bucket = buckets.get(lower);
      if (!bucket) {
        bucket = { count: 0, variants: new Map() };
        buckets.set(lower, bucket);
      }
      bucket.count++;

      const existingVariant = bucket.variants.get(entry.key);
      if (existingVariant) {
        existingVariant.count++;
      } else {
        bucket.variants.set(entry.key, {
          count: 1,
          firstIndex: orderCounter++,
        });
      }
    }
  }

  const results: ExtraKeyOption[] = [];
  for (const bucket of buckets.values()) {
    let chosenKey = "";
    let chosenCount = -1;
    let chosenFirstIndex = Number.POSITIVE_INFINITY;
    for (const [variantKey, meta] of bucket.variants.entries()) {
      if (
        meta.count > chosenCount ||
        (meta.count === chosenCount && meta.firstIndex < chosenFirstIndex)
      ) {
        chosenKey = variantKey;
        chosenCount = meta.count;
        chosenFirstIndex = meta.firstIndex;
      }
    }
    if (chosenKey) {
      results.push({ key: chosenKey, count: bucket.count });
    }
  }

  results.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return results;
}

/**
 * 清除文库 Extra 键扫描缓存（不传 `libraryID` 时清空全部）。
 */
export function clearLibraryExtraKeysCache(libraryID?: number): void {
  if (typeof libraryID === "number") {
    libraryExtraKeysCache.delete(libraryID);
    return;
  }
  libraryExtraKeysCache.clear();
}

/**
 * 扫描指定文库常规条目中的全部 Extra 键名并按 `libraryID` 缓存。
 */
export async function listLibraryExtraKeys(
  libraryID: number,
  options: { forceRefresh?: boolean } = {},
): Promise<ExtraKeyOption[]> {
  if (!options.forceRefresh && libraryExtraKeysCache.has(libraryID)) {
    return libraryExtraKeysCache.get(libraryID)!.map((entry) => ({ ...entry }));
  }

  const itemsApi = (
    globalThis as {
      Zotero?: {
        Items?: {
          getAll?: (
            libraryID?: number,
            onlyTopLevel?: boolean,
            includeDeleted?: boolean,
            asIDs?: boolean,
          ) => Promise<Zotero.Item[]> | Zotero.Item[];
        };
      };
    }
  ).Zotero?.Items;

  if (!itemsApi || typeof itemsApi.getAll !== "function") {
    return [];
  }

  const allItems = await itemsApi.getAll(libraryID, true, false, false);
  const extraTexts: string[] = [];
  for (const item of allItems || []) {
    if (
      !item ||
      item.deleted ||
      typeof item.isRegularItem !== "function" ||
      !item.isRegularItem()
    ) {
      continue;
    }
    const extra = readStandardFieldSafe(item, "extra");
    if (extra) {
      extraTexts.push(extra);
    }
  }

  const scanned = collectExtraKeysFromTexts(extraTexts);
  libraryExtraKeysCache.set(libraryID, scanned);
  return scanned.map((entry) => ({ ...entry }));
}

/**
 * 将 JSON 字段值标准化为待写入字符串；空值或不支持的结构返回 `null`（跳过写入）。
 */
export function normalizeJsonFieldValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value.flat(Infinity)) {
      if (typeof entry === "string") {
        const trimmed = entry.trim();
        if (trimmed) parts.push(trimmed);
      } else if (typeof entry === "number" || typeof entry === "boolean") {
        parts.push(String(entry));
      }
    }
    return parts.length > 0 ? parts.join(", ") : null;
  }
  return null;
}

/**
 * 解析 LLM 输出为普通 JSON 对象（用于 `writeField` 的 `json` 多字段映射模式）。
 */
export function parseFieldsJsonObject(
  rawOutput: string,
): Record<string, unknown> {
  let parsed: Record<string, unknown> | unknown[];
  try {
    parsed = extractJsonFromLlmOutput(rawOutput);
  } catch (error) {
    const parseError = new Error(
      getString("template-error-invalid-fields-json", {
        args: {
          reason: error instanceof Error ? error.message : String(error),
        },
      }),
      { cause: error },
    );
    parseError.name = "FieldOutputParseError";
    throw parseError;
  }

  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") {
    const parseError = new Error(
      getString("template-error-invalid-fields-json", {
        args: { reason: "JSON root must be an object" },
      }),
    );
    parseError.name = "FieldOutputParseError";
    throw parseError;
  }

  return parsed;
}

function lookupJsonObjectValue(
  parsedObject: Record<string, unknown>,
  jsonKey: string,
): { found: boolean; value: unknown } {
  if (Object.prototype.hasOwnProperty.call(parsedObject, jsonKey)) {
    return { found: true, value: parsedObject[jsonKey] };
  }
  const lower = jsonKey.toLowerCase();
  for (const [candidateKey, candidateValue] of Object.entries(parsedObject)) {
    if (candidateKey.toLowerCase() === lower) {
      return { found: true, value: candidateValue };
    }
  }
  return { found: false, value: undefined };
}

export interface ExtraLineEntry {
  kind: "kv" | "raw";
  /** 原始行文本（不含换行符） */
  raw: string;
  /** 若 kind === "kv"，保存去除首尾空白后的键名 */
  key?: string;
  /** 若 kind === "kv"，保存该键当前的值（单行或简单多行） */
  value?: string;
  /** 在原始行数组中的起始行号（含） */
  startLine: number;
  /** 在原始行数组中的结束行号（不含） */
  endLine: number;
}

function normalizeEol(text: string): string {
  return String(text ?? "").replace(/\r\n?/g, "\n");
}

function detectEol(text: string): "\r\n" | "\n" {
  return text.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeKey(key: string): string {
  return String(key ?? "").trim();
}

/**
 * 将 Extra 文本按行解析为保留顺序的条目列表。
 *
 * 规则：
 * - 以 `Key: Value` 开头的行识别为键值条目；
 * - 紧随其后且以空白缩进开头的连续非空行（如 `"  continuation"`）视为该键的简单续行值；
 * - 空行及不含冒号且无缩进的普通行作为 `raw` 行原样保留，绝不破坏无关内容与格式。
 */
export function parseExtraEntries(extra: string): ExtraLineEntry[] {
  const normalized = normalizeEol(extra);
  if (normalized === "") return [];

  const lines = normalized.split("\n");
  const entries: ExtraLineEntry[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const match = URI_SCHEME_LINE_RE.test(line)
      ? null
      : line.match(EXTRA_KEY_LINE_RE);
    if (match && match[1].trim() && !/^[ \t]/.test(line)) {
      const key = match[1].trim();
      const valueLines = [match[2]];
      let end = i + 1;

      while (end < lines.length) {
        const nextLine = lines[end];
        if (nextLine === "" || nextLine.trim() === "") break;
        if (!/^[ \t]+/.test(nextLine)) break;
        // 缩进续行（去掉前导两个空格或一个制表符以便还原语义）
        valueLines.push(nextLine.replace(/^(?: {1,2}|\t)/, ""));
        end++;
      }

      entries.push({
        kind: "kv",
        raw: lines.slice(i, end).join("\n"),
        key,
        value: valueLines.join("\n").trim(),
        startLine: i,
        endLine: end,
      });
      i = end;
      continue;
    }

    entries.push({
      kind: "raw",
      raw: line,
      startLine: i,
      endLine: i + 1,
    });
    i++;
  }

  return entries;
}

/**
 * 将 Extra 中的所有自定义键值对提取为对象（保留首次出现的原始键名）。
 */
export function parseExtraMap(extra: string): Record<string, string> {
  const map: Record<string, string> = {};
  const seenLower = new Set<string>();
  for (const entry of parseExtraEntries(extra)) {
    if (entry.kind !== "kv" || !entry.key) continue;
    const lower = entry.key.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    map[entry.key] = entry.value ?? "";
  }
  return map;
}

/**
 * 从 Extra 文本中按大小写不敏感键名读取值；未找到返回空字符串。
 */
export function readExtraKeyValue(extra: string, keyName: string): string {
  const target = normalizeKey(keyName).toLowerCase();
  if (!target) return "";
  for (const entry of parseExtraEntries(extra)) {
    if (entry.kind === "kv" && entry.key?.toLowerCase() === target) {
      return entry.value ?? "";
    }
  }
  return "";
}

/**
 * 将键值格式化为 Extra 行文本；若值包含多行，续行统一加两空格缩进以便后续无损回读。
 */
function formatExtraEntryLines(key: string, value: string): string[] {
  const cleanValue = normalizeEol(value).trim();
  if (!cleanValue) {
    return [`${key}:`];
  }
  const valueLines = cleanValue
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.trim() !== "");
  if (valueLines.length === 0) {
    return [`${key}:`];
  }
  if (valueLines.length === 1) {
    return [`${key}: ${valueLines[0]}`];
  }
  return [
    `${key}: ${valueLines[0]}`,
    ...valueLines.slice(1).map((line) => `  ${line}`),
  ];
}

/**
 * 合并已有字段值与新写入值。
 */
export function mergeFieldValue(
  existing: string,
  incoming: string,
  writeMode: FieldWriteMode,
): string {
  if (writeMode === "fillEmpty" && existing.trim()) return existing;
  const next = normalizeEol(incoming).trim();
  if (writeMode === "overwrite") {
    return next;
  }
  const prev = normalizeEol(existing).trim();
  if (!prev) return next;
  if (!next) return prev;
  return `${prev}\n${next}`;
}

/**
 * 更新 Extra 文本中的指定键值（大小写不敏感匹配键名，保留所有其他无关行与空行格式）。
 *
 * - `overwrite`: 原地替换匹配键的值（保留原有键名大小写风格）；不存在则追加到末尾。
 * - `append`: 若已存在且非空则用换行追加（多行自动缩进）；不存在则追加新键行到末尾。
 */
export function updateExtraKeyValue(
  extra: string,
  keyName: string,
  value: string,
  writeMode: FieldWriteMode,
): string {
  const targetKey = normalizeKey(keyName);
  if (!targetKey) {
    throw new Error(getString("template-error-empty-field-name"));
  }

  const eol = detectEol(String(extra ?? ""));
  const normalized = normalizeEol(extra);
  const lines = normalized === "" ? [] : normalized.split("\n");
  const entries = parseExtraEntries(normalized);
  const targetLower = targetKey.toLowerCase();

  const existingEntry = entries.find(
    (entry) => entry.kind === "kv" && entry.key?.toLowerCase() === targetLower,
  );

  if (existingEntry && existingEntry.key) {
    if (writeMode === "fillEmpty" && existingEntry.value?.trim()) return extra;
    const merged = mergeFieldValue(existingEntry.value ?? "", value, writeMode);
    const replacementLines = formatExtraEntryLines(existingEntry.key, merged);
    const nextLines = [
      ...lines.slice(0, existingEntry.startLine),
      ...replacementLines,
      ...lines.slice(existingEntry.endLine),
    ];
    return nextLines.join(eol);
  }

  const newValue = mergeFieldValue("", value, writeMode);
  const newLines = formatExtraEntryLines(targetKey, newValue);
  if (lines.length === 0) {
    return newLines.join(eol);
  }

  // 若原文本末尾为空行，则保留空行间隔并插入到末尾空行之前还是之后？
  // 直接在已有非空行之后追加，同时保留原有尾部空行格式。
  let trailingEmptyCount = 0;
  for (let i = lines.length - 1; i >= 0 && lines[i] === ""; i--) {
    trailingEmptyCount++;
  }
  const head = lines.slice(0, lines.length - trailingEmptyCount);
  const tail = lines.slice(lines.length - trailingEmptyCount);
  return [...head, ...newLines, ...tail].join(eol);
}

/**
 * 解析目标 Zotero 条目上合法的标准字段名（支持基字段到具体条目类型字段的映射，如 publicationTitle -> proceedingsTitle）。
 */
function resolveValidStandardFieldName(
  item: Zotero.Item,
  fieldName: string,
): string | null {
  const trimmed = normalizeKey(fieldName);
  if (!trimmed) return null;

  const itemFields = (
    globalThis as {
      Zotero?: {
        ItemFields?: {
          getID?: (name: string) => number | false;
          getName?: (fieldID: number) => string | false;
          isValidForType?: (fieldID: number, itemTypeID: number) => boolean;
          getFieldIDFromTypeAndBase?: (
            itemTypeID: number,
            baseFieldID: number,
          ) => number | false;
        };
      };
    }
  ).Zotero?.ItemFields;

  if (
    itemFields &&
    typeof itemFields.getID === "function" &&
    typeof itemFields.isValidForType === "function"
  ) {
    const fieldID = itemFields.getID(trimmed);
    if (!fieldID) return null;
    const itemTypeID = (item as { itemTypeID?: number }).itemTypeID;
    if (typeof itemTypeID === "number" && itemTypeID > 0) {
      if (itemFields.isValidForType(fieldID, itemTypeID)) {
        return trimmed;
      }
      if (typeof itemFields.getFieldIDFromTypeAndBase === "function") {
        const mappedID = itemFields.getFieldIDFromTypeAndBase(
          itemTypeID,
          fieldID,
        );
        if (mappedID) {
          const mappedName =
            typeof itemFields.getName === "function"
              ? itemFields.getName(mappedID)
              : false;
          return mappedName || trimmed;
        }
      }
      return null;
    }
    return trimmed;
  }

  // 降级：当 Zotero.ItemFields 不存在时（如精简 mock 环境）检查条目是否存在 getField
  return typeof (item as { getField?: unknown }).getField === "function"
    ? trimmed
    : null;
}

/**
 * 校验指定标准字段是否适用于目标 Zotero 条目类型。
 */
export function isValidStandardFieldForItem(
  item: Zotero.Item,
  fieldName: string,
): boolean {
  return resolveValidStandardFieldName(item, fieldName) !== null;
}

/**
 * 读取 Zotero 条目的标准字段或 Extra 自定义键值。
 */
export function readItemFieldValue(
  item: Zotero.Item,
  targetType: FieldTargetType,
  fieldName: string,
): string {
  const trimmed = normalizeKey(fieldName);
  if (!trimmed) return "";

  if (targetType === "extraKey") {
    const extra = readStandardFieldSafe(item, "extra");
    return readExtraKeyValue(extra, trimmed);
  }

  return readStandardFieldSafe(item, trimmed);
}

function readStandardFieldSafe(item: Zotero.Item, fieldName: string): string {
  try {
    const value = item.getField(fieldName, false, true);
    return value === undefined || value === null ? "" : String(value);
  } catch {
    return "";
  }
}

/**
 * 写入 Zotero 条目的标准字段或 Extra 自定义键值，统一调用 item.saveTx() 落盘。
 */
export async function writeItemFieldValue(
  item: Zotero.Item,
  targetType: FieldTargetType,
  fieldName: string,
  value: string,
  writeMode: FieldWriteMode,
): Promise<{
  previousValue: string;
  nextValue: string;
  changed: boolean;
  resolvedFieldName: string;
}> {
  const trimmed = normalizeKey(fieldName);
  if (!trimmed) {
    throw new Error(getString("template-error-empty-field-name"));
  }
  if (!item || item.deleted) {
    throw new Error(getString("template-error-item-unavailable"));
  }

  if (targetType === "extraKey") {
    const previousExtra = readStandardFieldSafe(item, "extra");
    const previousValue = readExtraKeyValue(previousExtra, trimmed);
    const nextExtra = updateExtraKeyValue(
      previousExtra,
      trimmed,
      value,
      writeMode,
    );
    const nextValue = readExtraKeyValue(nextExtra, trimmed);
    const changed = nextExtra !== previousExtra;
    if (changed) {
      item.setField("extra", nextExtra);
      await item.saveTx();
    }
    return {
      previousValue,
      nextValue,
      changed,
      resolvedFieldName: trimmed,
    };
  }

  const resolvedFieldName = resolveValidStandardFieldName(item, trimmed);
  if (!resolvedFieldName) {
    throw new Error(
      getString("template-error-invalid-field", { args: { field: trimmed } }),
    );
  }

  const previousValue = readStandardFieldSafe(item, resolvedFieldName);
  const nextValue = mergeFieldValue(previousValue, value, writeMode);
  const changed = nextValue !== previousValue;
  if (changed) {
    item.setField(resolvedFieldName, nextValue);
    await item.saveTx();
  }
  return { previousValue, nextValue, changed, resolvedFieldName };
}

/**
 * 批量将 JSON 对象按映射写入条目标准字段与 Extra 键，仅调用一次 `item.saveTx()` 落盘。
 * 续跑时可通过 `options.committedFields` 跳过已提交且未漂移的 `jsonKey`，避免 `append` 重复追加。
 */
export async function writeItemFieldMappings(
  item: Zotero.Item,
  mappings: WriteFieldMapping[],
  parsedObject: Record<string, unknown>,
  options?: WriteFieldMappingsOptions,
): Promise<WriteFieldMappingsResult> {
  if (!item || item.deleted) {
    throw new Error(getString("template-error-item-unavailable"));
  }
  const libraries = (
    globalThis as {
      Zotero?: {
        Libraries?: { isEditable?: (libraryID: number) => boolean };
      };
    }
  ).Zotero?.Libraries;
  if (
    libraries &&
    typeof libraries.isEditable === "function" &&
    !libraries.isEditable(item.libraryID)
  ) {
    throw new Error(
      getString("taxonomy-error-library-read-only", {
        args: { libraryId: item.libraryID },
      }),
    );
  }

  const written: WriteFieldMappingWrittenEntry[] = [];
  const unchanged: WriteFieldMappingUnchangedEntry[] = [];
  const skipped: WriteFieldMappingSkippedEntry[] = [];

  const initialExtra = readStandardFieldSafe(item, "extra");
  let workingExtra = initialExtra;
  let extraChanged = false;
  let standardFieldChanged = false;
  const workingStandardFields = new Map<string, string>();
  const pendingStandardFields = new Map<string, string>();
  const hashValue = options?.hashValue || defaultHashFieldValue;

  for (const mapping of mappings) {
    const jsonKey = normalizeKey(mapping.jsonKey);
    const fieldName = normalizeKey(mapping.fieldName);
    if (!jsonKey || !fieldName) {
      skipped.push({
        jsonKey,
        targetType: mapping.targetType,
        fieldName,
        reason: "empty-mapping-config",
      });
      continue;
    }

    const lookup = lookupJsonObjectValue(parsedObject, jsonKey);
    const normalizedValue = lookup.found
      ? normalizeJsonFieldValue(lookup.value)
      : null;
    if (!lookup.found || normalizedValue === null) {
      skipped.push({
        jsonKey,
        targetType: mapping.targetType,
        fieldName,
        reason: "missing-or-empty",
      });
      continue;
    }

    const committedEntry = options?.committedFields?.get(jsonKey.toLowerCase());

    if (mapping.targetType === "extraKey") {
      const previousValue = readExtraKeyValue(workingExtra, fieldName);
      let effectiveWriteMode: FieldWriteMode = mapping.writeMode;
      if (committedEntry) {
        const currentFp = await hashValue(previousValue);
        if (currentFp === committedEntry.valueFingerprint) {
          unchanged.push({
            jsonKey,
            targetType: "extraKey",
            fieldName,
            resolvedFieldName: fieldName,
            value: previousValue,
          });
          continue;
        }
        if (options?.onCommittedFieldDrift) {
          const driftChoice = await options.onCommittedFieldDrift(
            committedEntry,
            previousValue,
          );
          if (driftChoice === "skip") {
            unchanged.push({
              jsonKey,
              targetType: "extraKey",
              fieldName,
              resolvedFieldName: fieldName,
              value: previousValue,
            });
            continue;
          }
          if (driftChoice === "cancel") {
            throw new LLMRequestAbortError(
              getString("recovery-drift-cancelled"),
            );
          }
          if (driftChoice === "rewrite" && effectiveWriteMode === "fillEmpty") {
            effectiveWriteMode = "overwrite";
          }
        }
      }
      const nextExtra = updateExtraKeyValue(
        workingExtra,
        fieldName,
        normalizedValue,
        effectiveWriteMode,
      );
      const nextValue = readExtraKeyValue(nextExtra, fieldName);
      if (nextExtra !== workingExtra) {
        workingExtra = nextExtra;
        extraChanged = true;
        written.push({
          jsonKey,
          targetType: "extraKey",
          fieldName,
          resolvedFieldName: fieldName,
          previousValue,
          nextValue,
        });
      } else {
        unchanged.push({
          jsonKey,
          targetType: "extraKey",
          fieldName,
          resolvedFieldName: fieldName,
          value: nextValue,
        });
      }
      continue;
    }

    const resolvedFieldName = resolveValidStandardFieldName(item, fieldName);
    if (!resolvedFieldName) {
      skipped.push({
        jsonKey,
        targetType: "standardField",
        fieldName,
        reason: "invalid-field-for-type",
      });
      continue;
    }

    const previousValue = workingStandardFields.has(resolvedFieldName)
      ? workingStandardFields.get(resolvedFieldName)!
      : readStandardFieldSafe(item, resolvedFieldName);
    let effectiveWriteMode: FieldWriteMode = mapping.writeMode;
    if (committedEntry) {
      const currentFp = await hashValue(previousValue);
      if (currentFp === committedEntry.valueFingerprint) {
        unchanged.push({
          jsonKey,
          targetType: "standardField",
          fieldName,
          resolvedFieldName,
          value: previousValue,
        });
        continue;
      }
      if (options?.onCommittedFieldDrift) {
        const driftChoice = await options.onCommittedFieldDrift(
          committedEntry,
          previousValue,
        );
        if (driftChoice === "skip") {
          unchanged.push({
            jsonKey,
            targetType: "standardField",
            fieldName,
            resolvedFieldName,
            value: previousValue,
          });
          continue;
        }
        if (driftChoice === "cancel") {
          throw new LLMRequestAbortError(getString("recovery-drift-cancelled"));
        }
        if (driftChoice === "rewrite" && effectiveWriteMode === "fillEmpty") {
          effectiveWriteMode = "overwrite";
        }
      }
    }
    const nextValue = mergeFieldValue(
      previousValue,
      normalizedValue,
      effectiveWriteMode,
    );
    if (nextValue !== previousValue) {
      workingStandardFields.set(resolvedFieldName, nextValue);
      pendingStandardFields.set(resolvedFieldName, nextValue);
      standardFieldChanged = true;
      written.push({
        jsonKey,
        targetType: "standardField",
        fieldName,
        resolvedFieldName,
        previousValue,
        nextValue,
      });
    } else {
      unchanged.push({
        jsonKey,
        targetType: "standardField",
        fieldName,
        resolvedFieldName,
        value: nextValue,
      });
    }
  }

  for (const [resolvedFieldName, nextValue] of pendingStandardFields) {
    item.setField(resolvedFieldName, nextValue);
  }
  if (extraChanged) {
    item.setField("extra", workingExtra);
  }

  const changed = standardFieldChanged || extraChanged;
  if (changed) {
    await item.saveTx();
  }

  return { written, unchanged, skipped, changed };
}
