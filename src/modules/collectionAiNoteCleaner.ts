import { getTemplateIdentifiers } from "./templates/types";
import { getTemplateIdsFromNoteTags, type NoteTag } from "./aiNoteClassifier";
import {
  canRebuild,
  currentDraft,
  noteRevision,
  type NoteRevision,
} from "./collectionNoteRebuild";
import { TaskQueueManager, TaskStatus } from "./taskQueue";
import { TemplateStore } from "./templates/templateStore";
import { getString } from "../utils/locale";

export type CollectionAiNoteCleanScope =
  { mode: "all" } | { mode: "templates"; templateIds: string[] };
export type CollectionAiNoteCleanAction = "delete" | "deleteAndRegenerate";

export interface CollectionAiNoteRecord {
  noteId: number;
  revision: NoteRevision;
  rebuildable: boolean;
  itemId: number;
  itemTitle: string;
  templateIds: string[];
}

export interface CollectionAiNoteItemPlan {
  itemId: number;
  itemTitle: string;
  templateIds: string[];
}

export interface CollectionAiNoteCleanPlan {
  collectionId: number;
  collectionName: string;
  scope: CollectionAiNoteCleanScope;
  runningTasks: number;
  scannedItemCount: number;
  notes: CollectionAiNoteRecord[];
  itemPlans: CollectionAiNoteItemPlan[];
  templateCounts: Record<string, number>;
}

export interface CollectionAiNoteCleanResult {
  deletedNotes: number;
  failedDeletes: number;
  clearedTasks: number;
  queuedCount: number;
  queuedTemplateCounts: Record<string, number>;
}

function getItemTitle(item: Zotero.Item): string {
  return String(
    item.getField("title") || getString("collection-clean-untitled-item"),
  );
}

function normalizeTemplateIdSet(templateIds: string[]): Set<string> {
  const result = new Set<string>();
  for (const id of templateIds) {
    const trimmed = String(id || "").trim();
    if (trimmed) {
      result.add(trimmed);
    }
  }
  return result;
}

export class CollectionAiNoteCleaner {
  public static async inspectCollection(
    collection: Zotero.Collection,
    scope: CollectionAiNoteCleanScope,
    action: CollectionAiNoteCleanAction = "delete",
  ): Promise<CollectionAiNoteCleanPlan> {
    const items = await this.collectRegularItemsFromCollectionTree(collection);
    const targetTemplateIds =
      scope.mode === "templates"
        ? normalizeTemplateIdSet(scope.templateIds)
        : null;
    const identifiers = new Map<string, string>();
    for (const template of TemplateStore.listTemplates()) {
      for (const identifier of getTemplateIdentifiers(template))
        identifiers.set(identifier, template.id);
    }
    const notes: CollectionAiNoteRecord[] = [];
    const itemPlanMap = new Map<number, CollectionAiNoteItemPlan>();
    const templateCounts: Record<string, number> = {};

    for (const item of items) {
      const noteIds =
        (item as { getNotes?: () => number[] }).getNotes?.() || [];
      const itemTitle = getItemTitle(item);

      for (const noteId of noteIds) {
        const note = await Zotero.Items.getAsync(noteId);
        if (!note) continue;

        const tags: NoteTag[] =
          (note as { getTags?: () => NoteTag[] }).getTags?.() || [];
        // 直接按 AI-Template:<id> 标签识别，确保含 AI-Incomplete 的模板草稿也会被清理
        const noteTemplateIds = [
          ...new Set(
            getTemplateIdsFromNoteTags(tags).map(
              (id) => identifiers.get(id) || id,
            ),
          ),
        ];
        if (noteTemplateIds.length === 0) {
          continue;
        }

        if (
          targetTemplateIds &&
          noteTemplateIds.some((id) => !targetTemplateIds.has(id))
        )
          continue;
        const matchedTemplateIds = targetTemplateIds
          ? noteTemplateIds.filter((id) => targetTemplateIds.has(id))
          : noteTemplateIds;
        if (matchedTemplateIds.length === 0) {
          continue;
        }

        notes.push({
          noteId,
          revision: await noteRevision(note),
          rebuildable: false,
          itemId: item.id,
          itemTitle,
          templateIds: matchedTemplateIds,
        });

        for (const templateId of matchedTemplateIds) {
          templateCounts[templateId] = (templateCounts[templateId] || 0) + 1;
        }

        const existingPlan = itemPlanMap.get(item.id);
        if (existingPlan) {
          const merged = new Set([
            ...existingPlan.templateIds,
            ...matchedTemplateIds,
          ]);
          existingPlan.templateIds = Array.from(merged);
        } else {
          itemPlanMap.set(item.id, {
            itemId: item.id,
            itemTitle,
            templateIds: Array.from(new Set(matchedTemplateIds)),
          });
        }
      }
    }

    const tasks = TaskQueueManager.getInstance()
      .getAllTasks()
      .filter(
        (task) =>
          itemPlanMap.has(task.itemId) &&
          (!targetTemplateIds || targetTemplateIds.has(task.templateId || "")),
      );
    if (action === "deleteAndRegenerate") {
      const owners = new Map<string, number>();
      for (const record of notes) {
        for (const id of record.templateIds) {
          const key = record.itemId + ":" + id;
          owners.set(key, (owners.get(key) || 0) + 1);
        }
      }
      for (const record of notes) {
        const [id] = record.templateIds;
        if (
          record.templateIds.length !== 1 ||
          owners.get(record.itemId + ":" + id) !== 1
        )
          continue;
        if (
          tasks.some(
            (task) =>
              task.itemId === record.itemId &&
              task.templateId === id &&
              (task.options?.rebuild?.noteId === record.noteId ||
                [
                  TaskStatus.PROCESSING,
                  TaskStatus.PENDING,
                  TaskStatus.PRIORITY,
                ].includes(task.status)),
          )
        )
          continue;
        const item = await Zotero.Items.getAsync(record.itemId);
        try {
          record.rebuildable = Boolean(
            item && (await canRebuild(item, TemplateStore.getTemplate(id))),
          );
        } catch (error) {
          ztoolkit.log("[zotero-aiuto] 重建预检失败", record.noteId, error);
        }
      }
    }
    return {
      runningTasks: tasks.filter(
        (task) => task.status === TaskStatus.PROCESSING,
      ).length,
      collectionId: collection.id,
      collectionName: collection.name,
      scope,
      scannedItemCount: items.length,
      notes,
      itemPlans: Array.from(itemPlanMap.values()),
      templateCounts,
    };
  }

  public static async applyPlan(
    plan: CollectionAiNoteCleanPlan,
    action: CollectionAiNoteCleanAction,
  ): Promise<CollectionAiNoteCleanResult> {
    const manager = TaskQueueManager.getInstance();
    const queuedTemplateCounts: Record<string, number> = {};
    let queuedCount = 0;
    if (action === "deleteAndRegenerate") {
      for (const record of plan.notes) {
        if (!record.rebuildable) continue;
        const [templateId] = record.templateIds;
        try {
          const item = await Zotero.Items.getAsync(record.itemId);
          if (
            !item ||
            !(await currentDraft(item, record.revision)) ||
            !(await canRebuild(item, TemplateStore.getTemplate(templateId)))
          )
            continue;
          await manager.addTemplateTask(item, templateId, {
            forceOverwrite: true,
            source: "manual",
            rebuild: record.revision,
          });
          queuedCount++;
          queuedTemplateCounts[templateId] =
            (queuedTemplateCounts[templateId] || 0) + 1;
        } catch (error) {
          ztoolkit.log("[zotero-aiuto] 重建入队失败", record.noteId, error);
        }
      }
      return {
        deletedNotes: 0,
        failedDeletes: 0,
        clearedTasks: 0,
        queuedCount,
        queuedTemplateCounts,
      };
    }
    const targetItemIds = plan.itemPlans
      .filter((itemPlan) => itemPlan.templateIds.length > 0)
      .map((itemPlan) => itemPlan.itemId);
    const clearedTasks =
      targetItemIds.length > 0
        ? await manager.clearTasksForItems(
            targetItemIds,
            plan.scope.mode === "templates"
              ? plan.scope.templateIds
              : undefined,
          )
        : 0;

    let deletedNotes = 0;
    let failedDeletes = 0;

    for (const noteRecord of plan.notes) {
      try {
        const item = await Zotero.Items.getAsync(noteRecord.itemId);
        const note = item && (await currentDraft(item, noteRecord.revision));
        if (!note) {
          failedDeletes++;
          continue;
        }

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

    return {
      deletedNotes,
      failedDeletes,
      clearedTasks,
      queuedCount,
      queuedTemplateCounts,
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
}

export default CollectionAiNoteCleaner;
