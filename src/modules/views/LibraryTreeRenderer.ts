import { getString } from "../../utils/locale";
import { toSafeDOMText } from "./LibraryText";
import type { TreeNode } from "./LibraryTreeSelection";
import { createHtmlElement } from "./ui/theme";
import { createIcon } from "./ui/icons";

interface TreeEvents {
  getDoc(): Document;
  onSelectionChange(node: TreeNode, checked: boolean): void;
  onExpansionChange(): void;
}

export class LibraryTreeRenderer {
  constructor(private readonly events: TreeEvents) {}

  render(roots: TreeNode[], total: number, searchQuery: string) {
    const doc = this.events.getDoc();
    for (const root of roots) this.resetNodeDomRefs(root);
    const query = total ? searchQuery.toLowerCase() : "";
    const visibleIds = query ? new Set<string>() : null;
    const matchItemIds = new Set<number>();
    if (visibleIds) {
      const evaluate = (node: TreeNode, ancestorMatched: boolean): boolean => {
        const selfMatch = node.name.toLowerCase().includes(query);
        const effectiveAncestor = ancestorMatched || selfMatch;
        let childMatch = false;
        for (const child of node.children) {
          if (evaluate(child, effectiveAncestor)) {
            childMatch = true;
          }
        }
        const visible = ancestorMatched || selfMatch || childMatch;
        if (visible) {
          visibleIds.add(node.id);
          if (node.type === "item" && node.item) {
            matchItemIds.add(node.item.id);
          }
        }
        return visible;
      };
      for (const root of roots) {
        evaluate(root, false);
      }
    }
    const empty = !total || visibleIds?.size === 0;
    const element = empty
      ? this.emptyState(doc, Boolean(total))
      : createHtmlElement(doc, "div", {
          className: "ai-scanner-tree",
          attributes: { role: "tree" },
        });
    if (!empty) {
      for (const root of roots) {
        if (visibleIds && !visibleIds.has(root.id)) continue;
        element.appendChild(this.createTreeNode(root, 0, visibleIds));
      }
    }
    return { element, visibleIds, matchItemIds };
  }

  private emptyState(doc: Document, searching: boolean): HTMLElement {
    const icon = createHtmlElement(doc, "div", {
      className: "ai-empty-state__icon",
      attributes: { "aria-hidden": "true" },
    });
    icon.appendChild(
      createIcon(searching ? "search" : "check-circle", {
        size: searching ? 20 : 22,
        doc,
      }),
    );
    return createHtmlElement(doc, "div", {
      className: "ai-empty-state",
      children: [
        icon,
        createHtmlElement(doc, "p", {
          className: searching
            ? "ai-empty-state__title"
            : "ai-empty-state__desc",
          textContent: searching
            ? getString("library-scanner-search-empty")
            : getString("library-scanner-template-empty-message"),
        }),
      ],
    });
  }

  syncStatusPill(node: TreeNode): void {
    const { statusPill, rowElement } = node;
    if (!statusPill) {
      node.statusElement?.remove();
      node.statusElement = undefined;
      return;
    }
    if (!rowElement) return;
    if (!node.statusElement) {
      node.statusElement = createHtmlElement(this.events.getDoc(), "span");
      rowElement.appendChild(node.statusElement);
    }
    node.statusElement.className = `ai-pill ai-pill--${statusPill.tone} ai-tree-row__status`;
    node.statusElement.textContent = statusPill.label;
    node.statusElement.title = statusPill.title;
  }

  private resetNodeDomRefs(node: TreeNode): void {
    node.element = undefined;
    node.rowElement = undefined;
    node.childrenContainer = undefined;
    node.checkboxElement = undefined;
    node.expandButtonElement = undefined;
    node.iconElement = undefined;
    node.statusElement = undefined;
    node.childrenRendered = false;
    for (const child of node.children) {
      this.resetNodeDomRefs(child);
    }
  }

  private createTreeNode(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
  ): HTMLElement {
    const doc = this.events.getDoc();
    const isCollection = node.type === "collection";
    const visibleChildren = visibleIds
      ? node.children.filter((c) => visibleIds.has(c.id))
      : node.children;
    const hasChildren = visibleChildren.length > 0;
    const expanded = visibleIds ? hasChildren : node.expanded;

    const wrapper = createHtmlElement(doc, "div", {
      className: "ai-tree-node",
      attributes: { role: "treeitem" },
    });
    node.element = wrapper;

    const row = createHtmlElement(doc, "div", {
      className: `ai-tree-row ${isCollection ? "ai-tree-row--collection" : "ai-tree-row--item"}${!isCollection && node.checked ? " is-selected" : ""}`,
    });
    row.style.setProperty("--ai-tree-level", String(level));
    node.rowElement = row;

    // 展开箭头（仅合集且有子节点）
    if (isCollection && hasChildren) {
      const expandBtn = createHtmlElement(doc, "button", {
        className: `ai-tree-row__chevron${expanded ? " is-expanded" : ""}`,
        attributes: {
          type: "button",
          "aria-label": getString("library-scanner-toggle-collection"),
          "aria-expanded": expanded ? "true" : "false",
        },
      });
      expandBtn.appendChild(createIcon("chevron-right", { size: 13, doc }));
      node.expandButtonElement = expandBtn;

      expandBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleCollectionExpand(node, level, visibleIds);
      });
      row.appendChild(expandBtn);
    } else {
      row.appendChild(
        createHtmlElement(doc, "span", {
          className: "ai-tree-row__spacer",
          attributes: { "aria-hidden": "true" },
        }),
      );
    }

    // 三态复选框
    const checkbox = createHtmlElement(doc, "input", {
      className: "ai-tree-row__checkbox",
      attributes: { type: "checkbox" },
    });
    checkbox.checked = node.checked;
    checkbox.indeterminate = Boolean(node.indeterminate);
    node.checkboxElement = checkbox;

    checkbox.addEventListener("click", (e) => {
      e.stopPropagation();
    });
    checkbox.addEventListener("change", (e) => {
      e.stopPropagation();
      // 点击合集复选框仅更新数据模型和已渲染 DOM，绝不强制展开未展开子合集
      this.events.onSelectionChange(node, checkbox.checked);
    });
    row.appendChild(checkbox);

    // 线性 SVG 图标
    const iconWrap = createHtmlElement(doc, "span", {
      className: "ai-tree-row__icon",
      attributes: { "aria-hidden": "true" },
    });
    iconWrap.appendChild(
      createIcon(
        isCollection ? (expanded ? "folder-open" : "folder") : "file-text",
        { size: 15, doc },
      ),
    );
    node.iconElement = iconWrap;
    row.appendChild(iconWrap);

    // 名称
    const label = createHtmlElement(doc, "span", {
      className: "ai-tree-row__label",
      textContent: toSafeDOMText(node.name),
    });
    label.title = toSafeDOMText(node.name);
    row.appendChild(label);

    // 合集子项数量胶囊 / 文献状态胶囊
    if (isCollection && hasChildren) {
      row.appendChild(
        createHtmlElement(doc, "span", {
          className: "ai-tree-row__count",
          textContent: String(visibleChildren.length),
        }),
      );
    } else if (!isCollection) {
      this.syncStatusPill(node);
    }

    // 严格分离点击与勾选：
    // - 点击合集行（非复选框）：仅展开/折叠，绝不改变勾选状态
    // - 点击条目行（非复选框）：切换该条目勾选状态
    row.addEventListener("click", (e) => {
      if (e.target === checkbox) return;
      if (isCollection) {
        if (hasChildren) {
          this.toggleCollectionExpand(node, level, visibleIds);
        }
      } else {
        checkbox.checked = !checkbox.checked;
        this.events.onSelectionChange(node, checkbox.checked);
      }
    });

    wrapper.appendChild(row);

    // 懒渲染子节点容器
    if (hasChildren) {
      const childrenContainer = createHtmlElement(doc, "div", {
        className: `ai-tree-children${expanded ? " is-expanded" : ""}`,
        attributes: { role: "group" },
      });
      node.childrenContainer = childrenContainer;
      wrapper.appendChild(childrenContainer);

      if (expanded) {
        this.renderChildren(node, level + 1, visibleIds);
      }
    }

    return wrapper;
  }

  private toggleCollectionExpand(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
  ): void {
    if (visibleIds && node.childrenContainer) {
      const nowExpanded =
        !node.childrenContainer.classList.contains("is-expanded");
      node.childrenContainer.classList.toggle("is-expanded", nowExpanded);
      node.expandButtonElement?.classList.toggle("is-expanded", nowExpanded);
      node.expandButtonElement?.setAttribute(
        "aria-expanded",
        nowExpanded ? "true" : "false",
      );
      this.syncCollectionIcon(node, nowExpanded);
      if (nowExpanded) {
        this.renderChildren(node, level + 1, visibleIds);
      }
      return;
    }

    node.expanded = !node.expanded;
    this.updateNodeExpandVisual(node, level);
    this.events.onExpansionChange();
  }

  private syncCollectionIcon(node: TreeNode, expanded: boolean): void {
    if (!node.iconElement || node.type !== "collection") return;
    const doc = this.events.getDoc();
    node.iconElement.replaceChildren(
      createIcon(expanded ? "folder-open" : "folder", { size: 15, doc }),
    );
  }

  updateNodeExpandVisual(node: TreeNode, level?: number): void {
    if (node.expandButtonElement) {
      node.expandButtonElement.classList.toggle("is-expanded", node.expanded);
      node.expandButtonElement.setAttribute(
        "aria-expanded",
        node.expanded ? "true" : "false",
      );
    }
    this.syncCollectionIcon(node, node.expanded);
    if (node.childrenContainer) {
      node.childrenContainer.classList.toggle("is-expanded", node.expanded);
      if (node.expanded) {
        this.renderChildren(
          node,
          level !== undefined ? level + 1 : this.getNodeDepth(node),
          null,
        );
      }
    }
  }

  private renderChildren(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
  ): void {
    if (!node.childrenContainer || node.childrenRendered) return;
    const doc = this.events.getDoc();
    const frag = doc.createDocumentFragment();
    const children = visibleIds
      ? node.children.filter((c) => visibleIds.has(c.id))
      : node.children;
    for (const child of children) {
      frag.appendChild(this.createTreeNode(child, level, visibleIds));
    }
    node.childrenContainer.appendChild(frag);
    node.childrenRendered = true;
  }

  private getNodeDepth(node: TreeNode): number {
    let depth = 0;
    let current = node.parentNode;
    while (current) {
      depth++;
      current = current.parentNode;
    }
    return depth + 1;
  }
}
