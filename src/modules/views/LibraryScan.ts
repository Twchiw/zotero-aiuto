import {
  inspectTemplateRun,
  needsNotes,
  type CachedNoteInspection,
  type TemplateNoteRecord,
} from "../templates/templateRunPolicy";
import {
  extractAttachmentFileNameFromPath,
  getTemplateWriteMarkdownActions,
  isMarkdownAttachmentFile,
  type MarkdownAttachmentCandidate,
} from "../templates/templateMarkdownWriter";
import { buildItemContext } from "../templates/templateContext";
import { formatIsoDate } from "../templates/templateRenderer";
import type { ProcessingTemplate } from "../templates/types";
import type { CollectionNode } from "../zoteroItemTaxonomy";
import { toSafeDOMText } from "./LibraryText";
import { getString } from "../../utils/locale";
import type { TreeNode } from "./LibraryTreeSelection";

const ITEM_LOAD_BATCH_SIZE = 500;
const SQL_ID_BATCH_SIZE = 500;
const UI_YIELD_INTERVAL_MS = 16;
// 与 Zotero 11 Zotero.Item.prototype._dataTypes 顺序保持一致：creators/tags 须在 itemData 前加载，
// 确保 _loadItemData() 更新缓存的 displayTitle 时数据完整；childItems 供下游入队与执行读取附件/笔记。
const SCAN_ITEM_DATA_TYPES = [
  "creators",
  "tags",
  "itemData",
  "childItems",
  "collections",
];

interface ScanHost {
  hasScanResult(): boolean;
  isCurrentScan(id: number): boolean;
  log(message: string, error?: unknown): void;
  setInfo(message: string): void;
  yieldToUI(): Promise<void>;
}

export class LibraryScan {
  private readonly results = new Map<
    number,
    {
      completedTemplateIds: Set<string>;
      skippedTemplateIds: Set<string>;
      pendingTemplateIds: Set<string>;
    }
  >();
  private readonly titleCache = new Map<number, string>();

  constructor(
    private readonly host: ScanHost,
    private readonly templates: ProcessingTemplate[],
  ) {}

  async run(scanId: number): Promise<{ tree: TreeNode[]; total: number }> {
    const { host } = this;
    const tree: TreeNode[] = [];
    let total = 0;

    const libraries = Zotero.Libraries.getAll().filter(
      (library) => library.libraryType !== "feed",
    );
    host.log(`[LibraryScanner] 待扫描库数量: ${libraries.length}`);

    for (const library of libraries) {
      if (!host.isCurrentScan(scanId)) return { tree, total };

      try {
        const libraryStartedAt = Date.now();
        const libraryID = library.libraryID;
        const libraryLabel = toSafeDOMText(
          library.name,
          `Library ${libraryID}`,
        );
        if (!host.hasScanResult())
          host.setInfo(
            getString("library-scanner-scanning-library", {
              args: { library: libraryLabel },
            }),
          );
        await host.yieldToUI();

        const libraryNode: TreeNode = {
          id: `lib-${libraryID}`,
          type: "collection",
          name: libraryLabel,
          children: [],
          checked: false,
          indeterminate: false,
          expanded: true,
        };

        const collections = Zotero.Collections.getByLibrary(libraryID);
        const itemIDs = await this.getLibraryTopLevelItemIDs(libraryID);
        host.log(
          `[LibraryScanner] 扫描库: id=${libraryID}, name="${libraryLabel}", collections=${collections.length}, topLevelItemIDs=${itemIDs.length}`,
        );

        const unprocessedItems = await this.collectUnprocessedItems(
          itemIDs,
          libraryLabel,
          scanId,
        );
        if (!host.isCurrentScan(scanId)) return { tree, total };

        await this.collectTemplateResults(
          libraryID,
          libraryLabel,
          unprocessedItems,
          scanId,
        );
        if (!host.isCurrentScan(scanId)) return { tree, total };

        total += unprocessedItems.size;

        for (const collection of collections) {
          if (!collection.parentID) {
            const node = this.buildCollectionNode(collection, unprocessedItems);
            if (node) {
              node.parentNode = libraryNode;
              libraryNode.children.push(node);
            }
          }
        }

        const unfiledItems = this.getUnfiledItems(unprocessedItems);
        if (unfiledItems.length > 0) {
          const unfiledNode: TreeNode = {
            id: `unfiled-${libraryID}`,
            type: "collection",
            name: getString("library-scanner-unfiled-items"),
            children: [],
            checked: false,
            indeterminate: false,
            expanded: false,
            parentNode: libraryNode,
          };

          for (const item of unfiledItems) {
            const itemNode = this.buildItemNode(item);
            if (itemNode) {
              itemNode.parentNode = unfiledNode;
              unfiledNode.children.push(itemNode);
            }
          }

          if (unfiledNode.children.length > 0) {
            libraryNode.children.push(unfiledNode);
          }
        }

        if (libraryNode.children.length > 0) {
          tree.push(libraryNode);
        }

        host.log(
          `[LibraryScanner] 库扫描完成: id=${libraryID}, unprocessed=${unprocessedItems.size}, unfiled=${unfiledItems.length}, elapsedMs=${Date.now() - libraryStartedAt}`,
        );
      } catch (error) {
        host.log(
          `[LibraryScanner] 扫描库失败: id=${library.libraryID}, name="${library.name}"`,
          error,
        );
        throw error;
      }
    }
    return { tree, total };
  }
  /**
   * 构建收藏夹节点(递归)
   */
  private buildCollectionNode(
    collection: Zotero.Collection,
    unprocessedItems: Map<number, Zotero.Item>,
    visitedCollections: Set<number> = new Set(),
  ): TreeNode | null {
    if (visitedCollections.has(collection.id)) {
      this.host.log(
        `[LibraryScanner] 检测到重复收藏夹引用，已跳过: collectionID=${collection.id}, name="${collection.name}"`,
      );
      return null;
    }
    visitedCollections.add(collection.id);

    const node: TreeNode = {
      id: `col-${collection.id}`,
      type: "collection",
      name: toSafeDOMText(collection.name, `Collection ${collection.id}`),
      collection,
      children: [],
      checked: false,
      indeterminate: false,
      expanded: false,
    };

    const childCollections = this.getChildCollections(collection);
    for (const child of childCollections) {
      const childNode = this.buildCollectionNode(
        child,
        unprocessedItems,
        visitedCollections,
      );
      if (childNode) {
        childNode.parentNode = node;
        node.children.push(childNode);
      }
    }

    const itemIDs = this.getCollectionChildItemIDs(collection);
    for (const itemID of itemIDs) {
      const unprocessedItem = unprocessedItems.get(itemID);
      if (!unprocessedItem) continue;

      const itemNode = this.buildItemNode(unprocessedItem);
      if (itemNode) {
        itemNode.parentNode = node;
        node.children.push(itemNode);
      }
    }

    if (node.children.length === 0) {
      return null;
    }

    return node;
  }

  private buildItemNode(item: Zotero.Item): TreeNode | null {
    if (!this.shouldScanItem(item)) return null;
    let name = this.titleCache.get(item.id);
    if (name === undefined) {
      name = this.getItemTitle(item);
      this.titleCache.set(item.id, name);
    }
    return {
      id: `item-${item.id}`,
      type: "item",
      name,
      item,
      children: [],
      checked: false,
      indeterminate: false,
      expanded: false,
      ...this.results.get(item.id),
    };
  }

  private async collectTemplateResults(
    libraryID: number,
    libraryLabel: string,
    items: Map<number, Zotero.Item>,
    scanId: number,
  ): Promise<void> {
    if (items.size === 0 || this.templates.length === 0) return;

    const today = formatIsoDate();
    const collectionCache = new Map<number, CollectionNode[]>();
    const attachmentExistsCache = new Map<number, boolean>();
    const localFileExistsCache = new Map<string, boolean>();
    const noteInspectionCache = new Map<number, CachedNoteInspection>();
    const readNotes = this.templates.some(needsNotes);
    const readAttachmentMarkdown = this.templates.some((template) =>
      getTemplateWriteMarkdownActions(template).some(
        (action) => action.destination === "attachment",
      ),
    );

    const preloadNotesStartedAt = Date.now();
    const notesByParent = readNotes
      ? await this.loadChildNoteRecordsByParent(libraryID, items)
      : new Map<number, TemplateNoteRecord[]>();
    if (!this.host.isCurrentScan(scanId)) return;
    if (readNotes) {
      this.host.log(
        `[LibraryScanner] 批量加载子笔记完成: library="${libraryLabel}", parentsWithNotes=${notesByParent.size}, elapsedMs=${Date.now() - preloadNotesStartedAt}`,
      );
    }

    const preloadAttachmentsStartedAt = Date.now();
    const markdownAttachmentsByParent = readAttachmentMarkdown
      ? await this.loadMarkdownAttachmentsByParent(libraryID, items)
      : new Map<number, MarkdownAttachmentCandidate[]>();
    if (!this.host.isCurrentScan(scanId)) return;
    if (readAttachmentMarkdown) {
      this.host.log(
        `[LibraryScanner] 批量加载 Markdown 附件完成: library="${libraryLabel}", parentsWithAttachments=${markdownAttachmentsByParent.size}, elapsedMs=${Date.now() - preloadAttachmentsStartedAt}`,
      );
    }

    const evaluateStartedAt = Date.now();
    let count = 0;
    let lastYieldAt = Date.now();
    const total = items.size;
    for (const item of items.values()) {
      if (!this.host.isCurrentScan(scanId)) return;
      const completedTemplateIds = new Set<string>();
      const skippedTemplateIds = new Set<string>();
      const pendingTemplateIds = new Set<string>();
      const notes = readNotes ? notesByParent.get(item.id) || [] : [];
      const markdownOptions = {
        attachments: readAttachmentMarkdown
          ? markdownAttachmentsByParent.get(item.id) || []
          : undefined,
        attachmentExistsCache,
        localFileExistsCache,
      };
      for (const template of this.templates) {
        if (!this.host.isCurrentScan(scanId)) return;
        const context = buildItemContext(template, item, today);
        const decision = await inspectTemplateRun(
          template,
          item,
          context,
          false,
          notes,
          collectionCache,
          {
            markdown: markdownOptions,
            noteInspectionCache,
          },
        );
        if (decision.complete) completedTemplateIds.add(template.id);
        if (decision.shouldSkip) skippedTemplateIds.add(template.id);
        if (decision.decisionPending) pendingTemplateIds.add(template.id);
      }
      this.results.set(item.id, {
        completedTemplateIds,
        skippedTemplateIds,
        pendingTemplateIds,
      });
      count++;
      if (Date.now() - lastYieldAt >= UI_YIELD_INTERVAL_MS) {
        if (!this.host.hasScanResult()) {
          this.host.setInfo(
            getString("library-scanner-scanning-library-progress", {
              args: {
                library: libraryLabel,
                current: count,
                total,
              },
            }),
          );
        }
        await this.host.yieldToUI();
        lastYieldAt = Date.now();
      }
    }
    this.host.log(
      `[LibraryScanner] 模板状态评估完成: library="${libraryLabel}", items=${count}, templates=${this.templates.length}, elapsedMs=${Date.now() - evaluateStartedAt}`,
    );
  }

  /**
   * 通过两条扁平 SQL 一次性读取库内所有有效子笔记及其标签，避免逐篇串行 getAsync 引发 N+1。
   */
  private async loadChildNoteRecordsByParent(
    libraryID: number,
    items: Map<number, Zotero.Item>,
  ): Promise<Map<number, TemplateNoteRecord[]>> {
    const byParent = new Map<number, TemplateNoteRecord[]>();
    const tagsByNoteId = new Map<number, Array<{ tag: string }>>();
    const seenNoteIds = new Set<number>();

    try {
      const tagRows =
        (await Zotero.DB.queryAsync(
          `SELECT IT.itemID AS itemID, T.name AS tag
           FROM itemTags IT
           JOIN tags T ON T.tagID = IT.tagID
           JOIN itemNotes N ON N.itemID = IT.itemID
           JOIN items I ON I.itemID = N.itemID
           LEFT JOIN deletedItems DI ON DI.itemID = N.itemID
           WHERE I.libraryID = ?
             AND N.parentItemID IS NOT NULL
             AND DI.itemID IS NULL`,
          [libraryID],
        )) || [];

      for (const row of tagRows) {
        const itemID = Number(row.itemID);
        if (!Number.isInteger(itemID) || itemID <= 0) continue;
        if (row.tag === undefined || row.tag === null) continue;
        let tags = tagsByNoteId.get(itemID);
        if (!tags) {
          tags = [];
          tagsByNoteId.set(itemID, tags);
        }
        tags.push({ tag: String(row.tag) });
      }

      const noteRows =
        (await Zotero.DB.queryAsync(
          `SELECT N.parentItemID AS parentItemID, N.itemID AS itemID, N.note AS note, I.dateModified AS dateModified
           FROM itemNotes N
           JOIN items I ON I.itemID = N.itemID
           LEFT JOIN deletedItems DI ON DI.itemID = N.itemID
           WHERE I.libraryID = ?
             AND N.parentItemID IS NOT NULL
             AND DI.itemID IS NULL`,
          [libraryID],
        )) || [];

      for (const row of noteRows) {
        const parentID = Number(row.parentItemID);
        const noteID = Number(row.itemID);
        if (!items.has(parentID) || !Number.isInteger(noteID) || noteID <= 0) {
          continue;
        }
        if (seenNoteIds.has(noteID)) continue;
        seenNoteIds.add(noteID);

        let list = byParent.get(parentID);
        if (!list) {
          list = [];
          byParent.set(parentID, list);
        }
        list.push({
          id: noteID,
          html: String(row.note || ""),
          tags: tagsByNoteId.get(noteID) || [],
          dateModifiedMs: Date.parse(String(row.dateModified || "")) || 0,
        });
      }
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 批量读取子笔记失败: libraryID=${libraryID}`,
        error,
      );
      throw error;
    }

    return byParent;
  }

  /**
   * 通过批量 SQL 读取库内所有可能是 Markdown 的已导入子附件及其标签，
   * 仅对实际命中模板规则的附件按需解析磁盘路径与存在性。
   */
  private async loadMarkdownAttachmentsByParent(
    libraryID: number,
    items: Map<number, Zotero.Item>,
  ): Promise<Map<number, MarkdownAttachmentCandidate[]>> {
    const byParent = new Map<number, MarkdownAttachmentCandidate[]>();

    try {
      const titleFieldID = Zotero.ItemFields.getID("title");
      const linkMode = Zotero.Attachments.LINK_MODE_IMPORTED_FILE;
      const rows =
        (await Zotero.DB.queryAsync(
          `SELECT A.parentItemID AS parentItemID, A.itemID AS itemID, A.contentType AS contentType, A.path AS path, IDV.value AS title
           FROM itemAttachments A
           JOIN items I ON I.itemID = A.itemID
           LEFT JOIN deletedItems DI ON DI.itemID = A.itemID
           LEFT JOIN itemData ID ON ID.itemID = A.itemID AND ID.fieldID = ?
           LEFT JOIN itemDataValues IDV ON IDV.valueID = ID.valueID
           WHERE I.libraryID = ?
             AND A.parentItemID IS NOT NULL
             AND DI.itemID IS NULL
             AND A.linkMode = ?
             AND (
               LOWER(COALESCE(A.contentType, '')) = 'text/markdown'
               OR LOWER(COALESCE(A.path, '')) LIKE '%.md'
               OR LOWER(COALESCE(IDV.value, '')) LIKE '%.md'
             )`,
          [titleFieldID, libraryID, linkMode],
        )) || [];

      const candidates: Array<{
        parentID: number;
        id: number;
        fileName: string;
        contentType: string;
      }> = [];
      const seenIds = new Set<number>();

      for (const row of rows) {
        const parentID = Number(row.parentItemID);
        const attID = Number(row.itemID);
        if (!items.has(parentID) || !Number.isInteger(attID) || attID <= 0) {
          continue;
        }
        if (seenIds.has(attID)) continue;
        const contentType = String(row.contentType || "");
        const fileName = extractAttachmentFileNameFromPath(
          String(row.path || ""),
          String(row.title || ""),
        );
        if (!isMarkdownAttachmentFile(fileName, contentType)) continue;
        seenIds.add(attID);
        candidates.push({ parentID, id: attID, fileName, contentType });
      }

      if (candidates.length === 0) return byParent;

      const tagsByAttId = new Map<number, Array<{ tag: string }>>();
      for (let i = 0; i < candidates.length; i += SQL_ID_BATCH_SIZE) {
        const batchIds = candidates
          .slice(i, i + SQL_ID_BATCH_SIZE)
          .map((c) => c.id);
        const placeholders = batchIds.map(() => "?").join(", ");
        const tagRows =
          (await Zotero.DB.queryAsync(
            `SELECT IT.itemID AS itemID, T.name AS tag
             FROM itemTags IT
             JOIN tags T ON T.tagID = IT.tagID
             WHERE IT.itemID IN (${placeholders})`,
            batchIds,
          )) || [];
        for (const row of tagRows) {
          const attID = Number(row.itemID);
          if (!Number.isInteger(attID) || attID <= 0) continue;
          if (row.tag === undefined || row.tag === null) continue;
          let tags = tagsByAttId.get(attID);
          if (!tags) {
            tags = [];
            tagsByAttId.set(attID, tags);
          }
          tags.push({ tag: String(row.tag) });
        }
      }

      for (const candidate of candidates) {
        let list = byParent.get(candidate.parentID);
        if (!list) {
          list = [];
          byParent.set(candidate.parentID, list);
        }
        list.push({
          id: candidate.id,
          fileName: candidate.fileName,
          contentType: candidate.contentType,
          tags: tagsByAttId.get(candidate.id) || [],
        });
      }
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 批量读取 Markdown 附件失败: libraryID=${libraryID}`,
        error,
      );
      throw error;
    }

    return byParent;
  }

  /**
   * 获取未归类的条目
   */
  private getUnfiledItems(
    unprocessedItems: Map<number, Zotero.Item>,
  ): Zotero.Item[] {
    const items: Zotero.Item[] = [];
    for (const item of unprocessedItems.values()) {
      try {
        const collectionIDs: number[] = (item as any).getCollections?.() || [];
        if (collectionIDs.length === 0) {
          items.push(item);
        }
      } catch (error) {
        this.host.log(
          `[LibraryScanner] 读取条目分类失败: item=${this.getItemDebugID(item)}`,
          error,
        );
        throw error;
      }
    }

    return items;
  }

  private async collectUnprocessedItems(
    itemIDs: number[],
    libraryLabel: string,
    scanId: number,
  ): Promise<Map<number, Zotero.Item>> {
    const startedAt = Date.now();
    const result = new Map<number, Zotero.Item>();
    let checkedCount = 0;
    let skippedCount = 0;
    let missingCount = 0;

    for (let i = 0; i < itemIDs.length; i += ITEM_LOAD_BATCH_SIZE) {
      if (!this.host.isCurrentScan(scanId)) return result;

      const batchIDs = itemIDs.slice(i, i + ITEM_LOAD_BATCH_SIZE);
      if (!this.host.hasScanResult()) {
        this.host.setInfo(
          getString("library-scanner-scanning-library-progress", {
            args: {
              library: libraryLabel,
              current: Math.min(i + 1, itemIDs.length),
              total: itemIDs.length,
            },
          }),
        );
      }
      await this.host.yieldToUI();

      let loadedItems: Zotero.Item[];
      try {
        loadedItems = (await Zotero.Items.getAsync(batchIDs)) || [];
      } catch (error) {
        this.host.log(
          `[LibraryScanner] 批量获取条目失败: offset=${i}, count=${batchIDs.length}`,
          error,
        );
        throw error;
      }

      const byId = new Map<number, Zotero.Item>();
      for (const item of loadedItems) {
        if (item) byId.set(item.id, item);
      }

      const candidates: Zotero.Item[] = [];
      for (const itemID of batchIDs) {
        checkedCount++;
        const item = byId.get(itemID);
        if (!item) {
          missingCount++;
          skippedCount++;
          continue;
        }
        if (!this.shouldScanItem(item)) {
          skippedCount++;
          continue;
        }
        candidates.push(item);
      }

      if (candidates.length > 0) {
        try {
          await Zotero.Items.loadDataTypes(candidates, SCAN_ITEM_DATA_TYPES);
        } catch (error) {
          this.host.log(
            `[LibraryScanner] 批量加载条目数据失败: offset=${i}, count=${candidates.length}`,
            error,
          );
          throw error;
        }

        for (const item of candidates) {
          if (!this.shouldScanItem(item)) {
            skippedCount++;
            continue;
          }
          result.set(item.id, item);
        }
      }
    }

    if (missingCount > 0) {
      this.host.log(
        `[LibraryScanner] 跳过不存在的条目: library="${libraryLabel}", missing=${missingCount}`,
      );
    }
    this.host.log(
      `[LibraryScanner] 条目检查完成: library="${libraryLabel}", checked=${checkedCount}, skipped=${skippedCount}, candidates=${result.size}, elapsedMs=${Date.now() - startedAt}`,
    );
    return result;
  }

  private shouldScanItem(item: Zotero.Item): boolean {
    try {
      const isRegularItem = (item as any).isRegularItem;
      if (typeof isRegularItem === "function") {
        return Boolean(isRegularItem.call(item)) && this.isTopLevelItem(item);
      }

      return (
        !item.isNote() && !item.isAttachment() && this.isTopLevelItem(item)
      );
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 条目基础信息不可用: item=${this.getItemDebugID(item)}`,
        error,
      );
      throw error;
    }
  }

  private async getLibraryTopLevelItemIDs(
    libraryID: number,
  ): Promise<number[]> {
    try {
      return await Zotero.Items.getAll(libraryID, true, false, true);
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 获取库条目 ID 失败: libraryID=${libraryID}`,
        error,
      );
      throw error;
    }
  }

  private getChildCollections(
    collection: Zotero.Collection,
  ): Zotero.Collection[] {
    try {
      return Zotero.Collections.getByParent(collection.id) || [];
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 读取子分类失败: collectionID=${collection.id}, name="${collection.name}"`,
        error,
      );
      throw error;
    }
  }

  private getCollectionChildItemIDs(collection: Zotero.Collection): number[] {
    try {
      return collection.getChildItems(true);
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 读取分类条目 ID 失败: collectionID=${collection.id}, name="${collection.name}"`,
        error,
      );
      throw error;
    }
  }

  private getItemTitle(item: Zotero.Item): string {
    const fallback = getString("library-scanner-unnamed-item", {
      args: { id: this.getItemDebugID(item) },
    });

    try {
      const displayTitle = item.getDisplayTitle?.();
      if (displayTitle?.trim()) {
        return toSafeDOMText(displayTitle, fallback);
      }
    } catch {
      // Fall back to raw title field or item id below.
    }

    try {
      const title = item.getField("title") as string;
      if (title?.trim()) {
        return toSafeDOMText(title, fallback);
      }
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 读取条目标题失败，使用占位标题: item=${this.getItemDebugID(item)}`,
        error,
      );
    }

    return fallback;
  }

  private getItemDebugID(item: Zotero.Item): string {
    const libraryID = this.getSafeItemValue(item, "libraryID") || "?";
    const key = this.getSafeItemValue(item, "key");
    const id = this.getSafeItemValue(item, "id") || "?";
    return key ? `${libraryID}/${key}` : `${libraryID}/#${id}`;
  }

  private getSafeItemValue(
    item: Zotero.Item,
    key: "id" | "key" | "libraryID",
  ): string {
    try {
      const value = item[key];
      return value === undefined || value === null ? "" : String(value);
    } catch {
      return "";
    }
  }

  private isTopLevelItem(item: Zotero.Item): boolean {
    const isTopLevelItem = (item as any).isTopLevelItem;
    if (typeof isTopLevelItem === "function") {
      return Boolean(isTopLevelItem.call(item));
    }

    const parentItemID = (item as any).parentItemID;
    const parentID = (item as any).parentID;
    return !parentItemID && !parentID;
  }
}
