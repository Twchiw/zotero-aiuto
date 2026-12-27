import type { NoteTag } from "../aiNoteClassifier";
import {
  getCompletedTemplateIdsFromNotes,
  type TemplateCompletionNote,
} from "../templates/templateCompletion";
import { readItemFieldValue } from "../templates/itemFieldService";
import { readItemCitationKey } from "../templates/templateContext";
import { checkTemplateMarkdownArtifactsExist } from "../templates/templateMarkdownWriter";
import {
  buildEmptyContextSnapshot,
  formatIsoDate,
} from "../templates/templateRenderer";
import { TemplateStore } from "../templates/templateStore";
import {
  templateHasWriteMarkdownAction,
  type ProcessingTemplate,
  type TemplateContextSnapshot,
} from "../templates/types";
import { toSafeDOMText } from "./LibraryText";
import { getString } from "../../utils/locale";
import type { TreeNode } from "./LibraryTreeSelection";

interface ScanHost {
  hasScanResult(): boolean;
  isCurrentScan(id: number): boolean;
  log(message: string, error?: unknown): void;
  setInfo(message: string): void;
  yieldToUI(): Promise<void>;
}

export class LibraryScan {
  private readonly markdownCompletedTemplateIdsByItem = new Map<
    number,
    Set<string>
  >();

  constructor(
    private readonly host: ScanHost,
    private readonly completedTaskTemplateIdsByItem: ReadonlyMap<
      number,
      Set<string>
    >,
    private readonly markdownTemplates?: ProcessingTemplate[],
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

        await this.collectMarkdownCompletedTemplates(unprocessedItems, scanId);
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

  private readCompletedTemplateIds(item: Zotero.Item): Set<string> {
    try {
      const noteIDs: number[] = (item as any).getNotes?.() || [];
      const notes: TemplateCompletionNote[] = [];
      const seenNoteIds = new Set<number>();
      for (const noteID of noteIDs) {
        if (seenNoteIds.has(noteID)) continue;
        seenNoteIds.add(noteID);
        try {
          const note = Zotero.Items.get?.(noteID);
          if (!note || note.deleted || !(note as any).isNote?.()) continue;
          notes.push({
            id: noteID,
            deleted: Boolean(note.deleted),
            tags: ((note as any).getTags?.() || []) as NoteTag[],
            html: String((note as any).getNote?.() || ""),
          });
        } catch {
          continue;
        }
      }
      return getCompletedTemplateIdsFromNotes(notes);
    } catch {
      return new Set();
    }
  }

  /**
   * 构建条目节点
   */
  private buildItemNode(item: Zotero.Item): TreeNode | null {
    if (!this.shouldScanItem(item)) {
      return null;
    }

    const completedTemplateIds = this.readCompletedTemplateIds(item);
    const markdownCompletedIds = this.markdownCompletedTemplateIdsByItem.get(
      item.id,
    );
    if (markdownCompletedIds) {
      for (const id of markdownCompletedIds) {
        completedTemplateIds.add(id);
      }
    }
    const completedTaskTemplateIds =
      this.completedTaskTemplateIdsByItem.get(item.id) || new Set();
    return {
      id: `item-${item.id}`,
      type: "item",
      name: this.getItemTitle(item),
      item,
      children: [],
      checked: false,
      indeterminate: false,
      expanded: false,
      completedTemplateIds,
      completedTaskTemplateIds,
    };
  }

  /**
   * 预检含 writeMarkdown 动作的模板产物是否存在且非空
   */
  private resolveActiveMarkdownTemplates(): ProcessingTemplate[] {
    if (this.markdownTemplates) {
      return this.markdownTemplates.filter(
        (tpl) => tpl.enabled && templateHasWriteMarkdownAction(tpl),
      );
    }
    try {
      return TemplateStore.listTemplates().filter(
        (tpl) => tpl.enabled && templateHasWriteMarkdownAction(tpl),
      );
    } catch {
      return [];
    }
  }

  private buildLightweightTemplateContext(
    item: Zotero.Item,
    template: ProcessingTemplate,
    date: string,
  ): TemplateContextSnapshot {
    const snapshot = buildEmptyContextSnapshot(
      template.id,
      template.name,
      date,
    );
    snapshot.title = readItemFieldValue(item, "standardField", "title");
    snapshot.shortTitle = readItemFieldValue(
      item,
      "standardField",
      "shortTitle",
    );
    snapshot.citationKey = readItemCitationKey(item);
    const dateField = readItemFieldValue(item, "standardField", "date");
    const yearMatch = dateField.match(/\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/);
    snapshot.year = yearMatch ? yearMatch[1] : "";
    try {
      const creators = (item.getCreators?.() || []) as Array<{
        creatorType?: string;
        firstName?: string;
        lastName?: string;
        name?: string;
      }>;
      const authorNames = creators
        .filter((c) => !c.creatorType || c.creatorType === "author")
        .map(
          (c) =>
            c.name?.trim() ||
            [c.firstName?.trim(), c.lastName?.trim()].filter(Boolean).join(" "),
        )
        .filter(Boolean);
      const list = authorNames.length
        ? authorNames
        : creators
            .map(
              (c) =>
                c.name?.trim() ||
                [c.firstName?.trim(), c.lastName?.trim()]
                  .filter(Boolean)
                  .join(" "),
            )
            .filter(Boolean);
      snapshot.authors = list.join(", ");
      snapshot.firstAuthor = list[0] || "";
    } catch {
      // ignore
    }
    return snapshot;
  }

  private async collectMarkdownCompletedTemplates(
    unprocessedItems: Map<number, Zotero.Item>,
    scanId: number,
  ): Promise<void> {
    const templates = this.resolveActiveMarkdownTemplates();
    if (templates.length === 0 || unprocessedItems.size === 0) return;

    const today = formatIsoDate();
    let count = 0;
    for (const item of unprocessedItems.values()) {
      if (!this.host.isCurrentScan(scanId)) return;
      for (const template of templates) {
        const context = this.buildLightweightTemplateContext(
          item,
          template,
          today,
        );
        const exists = await checkTemplateMarkdownArtifactsExist(
          template,
          item,
          context,
        );
        if (exists) {
          let set = this.markdownCompletedTemplateIdsByItem.get(item.id);
          if (!set) {
            set = new Set<string>();
            this.markdownCompletedTemplateIdsByItem.set(item.id, set);
          }
          set.add(template.id);
        }
      }
      count++;
      if (count % 20 === 0) {
        await this.host.yieldToUI();
      }
    }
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
    const result = new Map<number, Zotero.Item>();
    let checkedCount = 0;
    let skippedCount = 0;

    for (const itemID of itemIDs) {
      if (!this.host.isCurrentScan(scanId)) return result;

      checkedCount++;
      if (checkedCount === 1 || checkedCount % 100 === 0) {
        if (!this.host.hasScanResult())
          this.host.setInfo(
            getString("library-scanner-scanning-library-progress", {
              args: {
                library: libraryLabel,
                current: checkedCount,
                total: itemIDs.length,
              },
            }),
          );
        await this.host.yieldToUI();
      }

      const item = await this.getLoadedItem(itemID);
      if (!item || !this.shouldScanItem(item)) {
        skippedCount++;
        continue;
      }

      result.set(itemID, item);
    }

    this.host.log(
      `[LibraryScanner] 条目检查完成: library="${libraryLabel}", checked=${checkedCount}, skipped=${skippedCount}, candidates=${result.size}`,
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

  private async getLoadedItem(itemID: number): Promise<Zotero.Item | null> {
    let item: Zotero.Item | null;

    try {
      item = (await Zotero.Items.getAsync(itemID)) || null;
    } catch (error) {
      this.host.log(`[LibraryScanner] 获取条目失败: itemID=${itemID}`, error);
      throw error;
    }

    if (!item) {
      this.host.log(`[LibraryScanner] 条目不存在，跳过: itemID=${itemID}`);
      return null;
    }

    if (!this.shouldScanItem(item)) {
      return null;
    }

    try {
      await item.loadAllData();
    } catch (error) {
      this.host.log(
        `[LibraryScanner] 条目完整数据加载失败: itemID=${itemID}, item=${this.getItemDebugID(item)}`,
        error,
      );
      throw error;
    }

    if (!this.shouldScanItem(item)) {
      return null;
    }

    return item;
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
