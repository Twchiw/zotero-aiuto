/**
 * Zotero 条目标准字段与 Extra 自定义键值读写服务。
 *
 * - 纯函数部分（parse/read/update Extra 与值合并）不依赖 Zotero 全局对象，可直接进行 Node 单元测试。
 * - 宿主适配函数校验字段合法性并统一走 item.saveTx() 落盘。
 */

import { getString } from "../../utils/locale";
import type { FieldTargetType, FieldWriteMode } from "./types";

/** 匹配 Extra 中标准 `Key: Value` 头部（键名不包含换行与冒号） */
const EXTRA_KEY_LINE_RE = /^([^:\r\n]+?):[ \t]*(.*)$/;
/** 排除裸 URI/URL 行（如 https://example.com），避免将协议前缀误识别为键名 */
const URI_SCHEME_LINE_RE = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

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
  const valueLines = cleanValue.split("\n");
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
): Promise<{ previousValue: string; nextValue: string; changed: boolean }> {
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
    return { previousValue, nextValue, changed };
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
  return { previousValue, nextValue, changed };
}
