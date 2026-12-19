import {
  classifyZoteroAiutoNote,
  getTemplateIdsFromNoteTags,
  type ZoteroAiutoNoteType,
  type NoteTag,
} from "./aiNoteClassifier";
import { TaskQueueManager, type TaskType } from "./taskQueue";
import { TemplateStore } from "./templates/templateStore";
import { getString } from "../utils/locale";

export type CollectionAiNoteCleanScope = "summary" | "all";
export type CollectionAiNoteCleanAction = "delete" | "deleteAndRegenerate";

export type RegeneratableAiNoteType = "summary" | "deepRead" | "template";
export type CleanableAiNoteType =
  | RegeneratableAiNoteType
  | "imageSummary"
  | "mindmap"
  | "tableFill"
  | "chat"
  | "review";

export interface CollectionAiNoteRecord {
  noteId: number;
  itemId: number;
  itemTitle: string;
  type: CleanableAiNoteType;
  templateIds?: string[];
}

export interface CollectionAiNoteItemPlan {
  itemId: number;
  itemTitle: string;
  types: CleanableAiNoteType[];
  templateIds?: string[];
}

export interface CollectionAiNoteCleanPlan {
  collectionId: number;
  collectionName: string;
  scope: CollectionAiNoteCleanScope;
  scannedItemCount: number;
  notes: CollectionAiNoteRecord[];
  itemPlans: CollectionAiNoteItemPlan[];
  counts: Record<CleanableAiNoteType, number>;
}

export interface CollectionAiNoteCleanResult {
  deletedNotes: number;
  failedDeletes: number;
  clearedTasks: number;
  queued: Record<RegeneratableAiNoteType, number>;
}

const REGENERATABLE_NOTE_TYPES: RegeneratableAiNoteType[] = [
  "summary",
  "deepRead",
  "template",
];

// Keep recognizing legacy AI note types and template notes so users can clean them safely.
const CLEANABLE_NOTE_TYPES: CleanableAiNoteType[] = [
  "template",
  "summary",
  "deepRead",
  "imageSummary",
  "mindmap",
  "tableFill",
  "chat",
  "review",
];

const EMPTY_COUNTS: Record<CleanableAiNoteType, number> = {
  template: 0,
  summary: 0,
  deepRead: 0,
  imageSummary: 0,
  mindmap: 0,
  tableFill: 0,
  chat: 0,
  review: 0,
};

const EMPTY_REGENERATABLE_COUNTS: Record<RegeneratableAiNoteType, number> = {
  summary: 0,
  deepRead: 0,
  template: 0,
};

const COLLECTION_CLEAN_TYPE_LABEL_KEYS: Record<
  CleanableAiNoteType,
  Parameters<typeof getString>[0]
> = {
  template: "collection-clean-type-template",
  summary: "collection-clean-type-summary",
  deepRead: "collection-clean-type-deepRead",
  imageSummary: "collection-clean-type-imageSummary",
  mindmap: "collection-clean-type-mindmap",
  tableFill: "collection-clean-type-tableFill",
  chat: "collection-clean-type-chat",
  review: "collection-clean-type-review",
};

function isRegeneratableNoteType(
  type: ZoteroAiutoNoteType | null,
): type is RegeneratableAiNoteType {
  return type === "summary" || type === "deepRead" || type === "template";
}

function isCleanableNoteType(
  type: ZoteroAiutoNoteType | null,
): type is CleanableAiNoteType {
  return (
    type === "template" ||
    type === "summary" ||
    type === "deepRead" ||
    type === "imageSummary" ||
    type === "mindmap" ||
    type === "tableFill" ||
    type === "chat" ||
    type === "review"
  );
}

function getScopeTypes(
  scope: CollectionAiNoteCleanScope,
): Set<CleanableAiNoteType> {
  if (scope === "summary") {
    return new Set(["summary"]);
  }

  return new Set(CLEANABLE_NOTE_TYPES);
}

function getItemTitle(item: Zotero.Item): string {
  return String(
    item.getField("title") || getString("collection-clean-untitled-item"),
  );
}

export class CollectionAiNoteCleaner {
  public static getTypeLabel(type: CleanableAiNoteType): string {
    return getString(COLLECTION_CLEAN_TYPE_LABEL_KEYS[type]);
  }

  public static async inspectCollection(
    collection: Zotero.Collection,
    scope: CollectionAiNoteCleanScope,
  ): Promise<CollectionAiNoteCleanPlan> {
    const items = await this.collectRegularItemsFromCollectionTree(collection);
    const cleanableTypes = getScopeTypes(scope);
    const notes: CollectionAiNoteRecord[] = [];
    const itemTypeMap = new Map<number, CollectionAiNoteItemPlan>();
    const counts = { ...EMPTY_COUNTS };

    for (const item of items) {
      const noteIds =
        (item as { getNotes?: () => number[] }).getNotes?.() || [];
      const itemTitle = getItemTitle(item);

      for (const noteId of noteIds) {
        const note = await Zotero.Items.getAsync(noteId);
        if (!note) continue;

        const tags: NoteTag[] =
          (note as { getTags?: () => NoteTag[] }).getTags?.() || [];
        const noteHtml = (note as { getNote?: () => string }).getNote?.() || "";
        const noteType = classifyZoteroAiutoNote(tags, noteHtml);

        if (!isCleanableNoteType(noteType) || !cleanableTypes.has(noteType)) {
          continue;
        }

        const templateIds =
          noteType === "template" ? getTemplateIdsFromNoteTags(tags) : [];
        notes.push({
          noteId,
          itemId: item.id,
          itemTitle,
          type: noteType,
          ...(templateIds.length ? { templateIds } : {}),
        });
        counts[noteType] += 1;

        const itemPlan =
          itemTypeMap.get(item.id) ||
          ({
            itemId: item.id,
            itemTitle,
            types: [],
            templateIds: [],
          } satisfies CollectionAiNoteItemPlan);
        if (!itemPlan.types.includes(noteType)) {
          itemPlan.types.push(noteType);
        }
        if (templateIds.length) {
          const merged = new Set([
            ...(itemPlan.templateIds || []),
            ...templateIds,
          ]);
          itemPlan.templateIds = Array.from(merged);
        }
        itemTypeMap.set(item.id, itemPlan);
      }
    }

    return {
      collectionId: collection.id,
      collectionName: collection.name,
      scope,
      scannedItemCount: items.length,
      notes,
      itemPlans: Array.from(itemTypeMap.values()).map((plan) => ({
        ...plan,
        types: this.sortTypes(plan.types),
      })),
      counts,
    };
  }

  public static async applyPlan(
    plan: CollectionAiNoteCleanPlan,
    action: CollectionAiNoteCleanAction,
  ): Promise<CollectionAiNoteCleanResult> {
    const manager = TaskQueueManager.getInstance();
    let clearedTasks = 0;
    for (const itemPlan of plan.itemPlans) {
      const affectedTaskTypes = this.sortTypes(
        itemPlan.types.filter(isRegeneratableNoteType),
      ) as TaskType[];
      if (affectedTaskTypes.length === 0) continue;
      clearedTasks += await manager.clearTasksForItems(
        [itemPlan.itemId],
        affectedTaskTypes,
      );
    }

    let deletedNotes = 0;
    let failedDeletes = 0;

    for (const noteRecord of plan.notes) {
      try {
        const note = await Zotero.Items.getAsync(noteRecord.noteId);
        if (!note) continue;

        const eraseTx = (
          note as unknown as { eraseTx?: () => Promise<boolean | void> }
        ).eraseTx;
        if (!eraseTx) {
          throw new Error(
            getString("collection-clean-error-note-delete-unsupported", {
              args: { id: noteRecord.noteId },
            }),
          );
        }
        await eraseTx.call(note);
        deletedNotes += 1;
      } catch (error) {
        failedDeletes += 1;
        ztoolkit.log(
          `[zotero-aiuto] 删除 zotero-aiuto 笔记失败: ${noteRecord.noteId}`,
          error,
        );
      }
    }

    const queued = { ...EMPTY_REGENERATABLE_COUNTS };
    if (action === "deleteAndRegenerate") {
      for (const itemPlan of plan.itemPlans) {
        const item = await Zotero.Items.getAsync(itemPlan.itemId);
        if (!item || !item.isRegularItem()) continue;

        for (const type of itemPlan.types) {
          if (!isRegeneratableNoteType(type)) continue;
          if (type === "template") {
            const tplIds = itemPlan.templateIds || [];
            for (const templateId of tplIds) {
              if (!TemplateStore.getTemplate(templateId)) continue;
              await manager.addTemplateTask(item, templateId, {
                forceOverwrite: true,
                source: "manual",
              });
              queued.template += 1;
            }
          } else {
            await this.enqueueRegeneration(manager, item, type);
            queued[type] += 1;
          }
        }
      }
    }

    return {
      deletedNotes,
      failedDeletes,
      clearedTasks,
      queued,
    };
  }

  private static async collectRegularItemsFromCollectionTree(
    root: Zotero.Collection,
  ): Promise<Zotero.Item[]> {
    const items: Zotero.Item[] = [];
    const seenItems = new Set<number>();
    const seenCollections = new Set<number>();
    const queue: Zotero.Collection[] = [root];

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (seenCollections.has(current.id)) continue;
      seenCollections.add(current.id);

      for (const item of current.getChildItems()) {
        if (!item.isRegularItem() || seenItems.has(item.id)) continue;
        seenItems.add(item.id);
        items.push(item);
      }

      const children = Zotero.Collections.getByParent(current.id) || [];
      for (const child of children) {
        queue.push(child as Zotero.Collection);
      }
    }

    return items;
  }

  private static async enqueueRegeneration(
    manager: TaskQueueManager,
    item: Zotero.Item,
    type: RegeneratableAiNoteType,
  ): Promise<void> {
    switch (type) {
      case "summary":
        await manager.addTask(item, false, {
          summaryMode: "single",
          forceOverwrite: true,
        });
        break;
      case "deepRead":
        await manager.addDeepReadTask(item, false, {
          summaryMode: "deepRead",
          forceOverwrite: true,
        });
        break;
    }
  }

  private static sortTypes(
    types: Iterable<CleanableAiNoteType>,
  ): CleanableAiNoteType[] {
    const typeSet = new Set(types);
    return CLEANABLE_NOTE_TYPES.filter((type) => typeSet.has(type));
  }
}

export default CollectionAiNoteCleaner;
