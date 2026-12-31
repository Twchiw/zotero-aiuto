import { getString } from "../../utils/locale";
import { getItemTags } from "../zoteroItemTaxonomy";
import type { AddTagsAction, AssignCollectionsAction } from "./types";

type TaxonomyAction = AddTagsAction | AssignCollectionsAction;
type Targets = string[] | number[];
type Identity = [number, string, string, string];

// 状态列同步读取。启动时从独立数据库加载，写入成功后再更新索引。
const history = new Map<string, Targets>();
let database: _ZoteroTypes.DBConnection | undefined;
let pendingWrite = Promise.resolve();

function identity(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
): Identity | undefined {
  if (item.deleted || !item.libraryID || !item.id || !templateId?.trim()) {
    return;
  }
  const settings = Object.entries(action).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return [
    item.libraryID,
    String(item.key || item.id),
    templateId,
    JSON.stringify(settings),
  ];
}

export async function initializeTaxonomyHistory(): Promise<void> {
  // Zotero 11 通过绝对路径识别独立数据库，避免触发主库维护和恢复流程。
  const path = PathUtils.join(
    Zotero.DataDirectory.dir,
    "zotero-aiuto-taxonomy.sqlite",
  );
  const db = new Zotero.DBConnection(path);
  try {
    await db.queryAsync(`CREATE TABLE IF NOT EXISTS taxonomyResults (
      libraryID INTEGER NOT NULL,
      itemKey TEXT NOT NULL,
      templateID TEXT NOT NULL,
      settings TEXT NOT NULL,
      targets TEXT NOT NULL,
      PRIMARY KEY (libraryID, itemKey, templateID, settings)
    ) WITHOUT ROWID`);
    const rows = await db.queryAsync(
      "SELECT libraryID, itemKey, templateID, settings, targets FROM taxonomyResults",
    );
    for (const row of rows ?? []) {
      const key = [row.libraryID, row.itemKey, row.templateID, row.settings];
      history.set(JSON.stringify(key), JSON.parse(row.targets));
    }
    database = db;
  } catch (error) {
    history.clear();
    await db.closeDatabase(true);
    throw error;
  }
}

export async function closeTaxonomyHistory(): Promise<void> {
  const db = database;
  database = undefined;
  await pendingWrite;
  history.clear();
  await db?.closeDatabase(true);
}

export function hasTaxonomyResult(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
): boolean {
  try {
    const key = identity(item, templateId, action);
    if (!key) return false;
    const targets = history.get(JSON.stringify(key));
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

export async function recordTaxonomyResult(
  item: Zotero.Item,
  templateId: string,
  action: TaxonomyAction,
  targets: Targets,
): Promise<string | undefined> {
  if (!targets.length) return;
  const key = identity(item, templateId, action);
  if (!key) return;
  const db = database;
  const write = pendingWrite.then(async () => {
    if (!db) throw new Error(getString("taxonomy-history-unavailable"));
    await db.queryAsync(
      "INSERT OR REPLACE INTO taxonomyResults (libraryID, itemKey, templateID, settings, targets) VALUES (?, ?, ?, ?, ?)",
      [...key, JSON.stringify(targets)],
    );
    history.set(JSON.stringify(key), targets);
  });
  // 单次写入失败后，后续动作仍可继续保存。
  const result = write.then(
    () => undefined,
    () => {
      history.delete(JSON.stringify(key));
      return getString("taxonomy-history-write-failed");
    },
  );
  pendingWrite = result.then(() => {});
  return result;
}
