import { getString } from "../../utils/locale";
import type { TreeNode } from "./LibraryTreeSelection";

interface ScanHost {
  hasScanResult(): boolean;
  isCurrentScan(id: number): boolean;
  log(message: string, error?: unknown): void;
  toSafeDOMText(value: unknown, fallback?: string): string;
  setInfo(message: string): void;
  yieldToUI(): Promise<void>;
  getLibraryTopLevelItemIDs(id: number): Promise<number[]>;
  collectUnprocessedItems(
    ids: number[],
    label: string,
    scanId: number,
  ): Promise<Map<number, Zotero.Item>>;
  buildCollectionNode(
    collection: Zotero.Collection,
    items: Map<number, Zotero.Item>,
  ): TreeNode | null;
  getUnfiledItems(items: Map<number, Zotero.Item>): Zotero.Item[];
  buildItemNode(item: Zotero.Item): TreeNode | null;
}

export async function scanLibraries(
  scanId: number,
  host: ScanHost,
): Promise<{ tree: TreeNode[]; total: number }> {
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
      const libraryLabel = host.toSafeDOMText(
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
      const itemIDs = await host.getLibraryTopLevelItemIDs(libraryID);
      host.log(
        `[LibraryScanner] 扫描库: id=${libraryID}, name="${libraryLabel}", collections=${collections.length}, topLevelItemIDs=${itemIDs.length}`,
      );

      const unprocessedItems = await host.collectUnprocessedItems(
        itemIDs,
        libraryLabel,
        scanId,
      );
      if (!host.isCurrentScan(scanId)) return { tree, total };

      total += unprocessedItems.size;

      for (const collection of collections) {
        if (!collection.parentID) {
          const node = host.buildCollectionNode(collection, unprocessedItems);
          if (node) {
            node.parentNode = libraryNode;
            libraryNode.children.push(node);
          }
        }
      }

      const unfiledItems = host.getUnfiledItems(unprocessedItems);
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
          const itemNode = host.buildItemNode(item);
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
