import { getPref, setPref } from "../../utils/prefs";
import { getItemTags } from "../zoteroItemTaxonomy";
import type { AddTagsAction, AssignCollectionsAction } from "./types";

type TaxonomyAction = AddTagsAction | AssignCollectionsAction;
type Targets = string[] | number[];

const maxRecords = 2048;
const maxBytes = 512 * 1024;
let cached: { raw: string; history: Map<string, Targets> } | undefined;

function historyKey(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
): string | undefined {
  if (item.deleted || !item.libraryID || !item.id || !templateId?.trim()) {
    return;
  }
  const settings = Object.entries(action).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify([
    item.libraryID,
    item.key || item.id,
    templateId,
    settings,
  ]);
}

function readHistory(): Map<string, Targets> {
  const raw = getPref("taxonomyHistory");
  if (typeof raw !== "string" || raw.length > maxBytes) return new Map();
  if (cached?.raw === raw) return cached.history;
  try {
    const history = new Map<string, Targets>(JSON.parse(raw));
    cached = { raw, history };
    return history;
  } catch {
    return new Map();
  }
}

export function hasTaxonomyResult(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
): boolean {
  try {
    const key = historyKey(item, templateId, action);
    if (!key) return false;
    const targets = readHistory().get(key);
    if (!Array.isArray(targets) || !targets.length) return false;
    if (action.type === "addTags") {
      const tags = new Set(getItemTags(item).map((tag) => tag.toLowerCase()));
      return targets.every((tag) => typeof tag === "string" && tags.has(tag));
    }
    const collections = new Set(item.getCollections());
    return targets.every((id) => typeof id === "number" && collections.has(id));
  } catch {
    return false;
  }
}

export function recordTaxonomyResult(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
  targets: Targets,
): void {
  if (!targets.length) return;
  try {
    const key = historyKey(item, templateId, action);
    if (!key) return;
    const history = new Map(readHistory());
    // 更新已有记录时移到末尾，优先淘汰最早的成功记录。
    history.delete(key);
    history.set(key, targets);
    const encoder = new TextEncoder();
    let bytes = 2;
    const entries: [string, Targets][] = [];
    for (const entry of Array.from(history).reverse()) {
      bytes += encoder.encode(JSON.stringify(entry)).length + 1;
      if (bytes > maxBytes || entries.length >= maxRecords) break;
      entries.push(entry);
    }
    if (!entries.length) return;
    const raw = JSON.stringify(entries.reverse());
    setPref("taxonomyHistory", raw);
    cached = { raw, history: new Map(entries) };
  } catch {
    // 分类已成功落盘，历史存储故障不能改变动作结果。
  }
}
