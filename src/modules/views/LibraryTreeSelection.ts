export interface TreeNode {
  id: string;
  type: "collection" | "item";
  name: string;
  item?: Zotero.Item;
  collection?: Zotero.Collection;
  children: TreeNode[];
  checked: boolean;
  indeterminate?: boolean;
  parentNode?: TreeNode;
  expanded: boolean;
  statusPill?: {
    label: string;
    title: string;
    tone: "info" | "warn" | "success";
  };
  element?: HTMLElement;
  rowElement?: HTMLElement;
  childrenContainer?: HTMLElement;
  checkboxElement?: HTMLInputElement;
  expandButtonElement?: HTMLButtonElement;
  iconElement?: HTMLElement;
  childrenRendered?: boolean;
  completedTemplateIds?: Set<string>;
  skippedTemplateIds?: Set<string>;
  pendingTemplateIds?: Set<string>;
  statusElement?: HTMLElement;
}

export class TreeSelection {
  constructor(
    private treeRoot: TreeNode[],
    private searchQuery: string,
    private currentVisibleIds: Set<string> | null,
    private currentMatchItemIds: Set<number>,
  ) {}

  public toggleAllNodes(checked: boolean): void {
    if (this.searchQuery.length > 0 && this.currentVisibleIds) {
      if (this.currentMatchItemIds.size === 0) return;
      this.applyItemCheckedState(new Set(this.currentMatchItemIds), checked);
      return;
    }
    for (const node of this.treeRoot) {
      this.updateCheckedStateRecursive(node, checked);
    }
  }

  /**
   * 递归更新节点的 checked / indeterminate 数据模型并同步已渲染的 checkbox DOM
   */
  public updateCheckedStateRecursive(node: TreeNode, checked: boolean): void {
    node.checked = checked;
    node.indeterminate = false;
    if (node.checkboxElement) {
      node.checkboxElement.checked = checked;
      node.checkboxElement.indeterminate = false;
    }
    if (node.rowElement && node.type === "item") {
      node.rowElement.classList.toggle("is-selected", checked);
    }
    for (const child of node.children) {
      this.updateCheckedStateRecursive(child, checked);
    }
  }

  public collectSubtreeItemIds(
    node: TreeNode,
    visibleIds: Set<string> | null,
    target: Set<number>,
  ): void {
    if (visibleIds && !visibleIds.has(node.id)) return;
    if (node.type === "item" && node.item) {
      target.add(node.item.id);
      return;
    }
    for (const child of node.children) {
      this.collectSubtreeItemIds(child, visibleIds, target);
    }
  }

  /**
   * 按文献 ID 同步整棵树中同一文献的所有副本节点，并更新所有受影响父合集的三态复选框。
   */
  public applyItemCheckedState(itemIds: Set<number>, checked: boolean): void {
    if (itemIds.size === 0) return;
    const dirtyParents = new Set<TreeNode>();
    const visit = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type === "item" && n.item && itemIds.has(n.item.id)) {
          n.checked = checked;
          n.indeterminate = false;
          if (n.checkboxElement) {
            n.checkboxElement.checked = checked;
            n.checkboxElement.indeterminate = false;
          }
          if (n.rowElement) {
            n.rowElement.classList.toggle("is-selected", checked);
          }
          if (n.parentNode) {
            dirtyParents.add(n.parentNode);
          }
        } else if (n.children.length > 0) {
          visit(n.children);
        }
      }
    };
    visit(this.treeRoot);
    for (const parent of dirtyParents) {
      this.updateParentCheckState(parent);
    }
  }

  /**
   * 切换节点选中状态（同步多合集重复文献节点，搜索模式下仅作用于可见子项，向上精确计算三态）
   */
  public toggleNodeSelection(node: TreeNode, checked: boolean): void {
    const affectedItemIds = new Set<number>();
    const visibleScope =
      this.searchQuery.length > 0 ? this.currentVisibleIds : null;
    this.collectSubtreeItemIds(node, visibleScope, affectedItemIds);
    if (affectedItemIds.size > 0) {
      this.applyItemCheckedState(affectedItemIds, checked);
      return;
    }
    this.updateCheckedStateRecursive(node, checked);
    if (node.parentNode) {
      this.updateParentCheckState(node.parentNode);
    }
  }

  /**
   * 精确向上同步父节点三态：全选 / 半选 / 未选
   */
  public updateParentCheckState(node: TreeNode): void {
    if (node.children.length === 0) return;
    const allChecked = node.children.every(
      (child) => child.checked && !child.indeterminate,
    );
    const anySelected = node.children.some(
      (child) => child.checked || Boolean(child.indeterminate),
    );

    node.checked = allChecked;
    node.indeterminate = anySelected && !allChecked;

    if (node.checkboxElement) {
      node.checkboxElement.checked = node.checked;
      node.checkboxElement.indeterminate = node.indeterminate;
    }

    if (node.parentNode) {
      this.updateParentCheckState(node.parentNode);
    }
  }

  public countSelectedItems(
    nodes: TreeNode[],
    seenItemIDs: Set<number> = new Set(),
  ): number {
    let count = 0;
    for (const node of nodes) {
      if (
        node.type === "item" &&
        node.checked &&
        node.item &&
        !seenItemIDs.has(node.item.id)
      ) {
        seenItemIDs.add(node.item.id);
        count++;
      }
      count += this.countSelectedItems(node.children, seenItemIDs);
    }
    return count;
  }
}
