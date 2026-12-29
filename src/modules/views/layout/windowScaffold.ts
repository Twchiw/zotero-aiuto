/**
 * 窗口脚手架布局模块
 *
 * - createUnifiedWindowScaffold: 单层 macOS 毛玻璃左侧 Sidebar + 右侧主画布
 */

import { createIcon, type IconName } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

export type SidebarItemDescriptor<T extends string> = {
  id: T;
  label: string;
  icon?: IconName;
  badge?: number;
  statusDot?: "enabled" | "disabled";
  indented?: boolean;
};

export type SidebarSectionAction = {
  id?: string;
  icon: IconName;
  title: string;
  onClick: (event: MouseEvent, button: HTMLButtonElement) => void;
};

export type SidebarSectionDescriptor<T extends string> = {
  id: string;
  label: string;
  items: Array<SidebarItemDescriptor<T>>;
  collapsible?: boolean;
  collapsed?: boolean;
  onToggleCollapse?: (collapsed: boolean) => void;
  toggleLabel?: string;
  headerActions?: SidebarSectionAction[];
  scrollable?: boolean;
  emptyText?: string;
};

export type SidebarFooterDescriptor = {
  label: string;
  icon?: IconName;
  title?: string;
  onClick: () => void;
};

export type UnifiedWindowScaffoldOptions = {
  brandLabel?: string;
  brandIcon?: IconName;
  brandIconSrc?: string;
  footer?: SidebarFooterDescriptor;
};

export type UnifiedWindowScaffoldRefs<T extends string> = {
  root: HTMLElement;
  sidebar: HTMLElement;
  viewPort: HTMLElement;
  setActive: (itemId: T) => void;
  setBadge: (itemId: T, count: number) => void;
  updateItem: (
    itemId: T,
    label: string,
    status: "enabled" | "disabled",
  ) => boolean;
  updateSections: (
    sections: Array<SidebarSectionDescriptor<T>>,
    activeId?: T,
  ) => void;
};

function getDocument(host: HTMLElement): Document {
  const doc = host.ownerDocument;
  if (!doc) {
    throw new Error("Host element has no ownerDocument");
  }
  return doc;
}

function applyHostFrame(host: HTMLElement): void {
  Object.assign(host.style, {
    width: "100%",
    height: "100%",
    minHeight: "0",
    margin: "0",
    padding: "0",
    overflow: "hidden",
    position: "relative",
    boxSizing: "border-box",
    backgroundColor: "var(--ai-bg)",
  } as Partial<CSSStyleDeclaration>);
}

/**
 * 创建统一单层 macOS 毛玻璃左侧 Sidebar + 右侧主视图画布
 */
export function createUnifiedWindowScaffold<T extends string>(
  host: HTMLElement,
  sections: Array<SidebarSectionDescriptor<T>>,
  onSelect: (itemId: T) => void,
  options?: UnifiedWindowScaffoldOptions,
): UnifiedWindowScaffoldRefs<T> {
  const doc = getDocument(host);
  applyHostFrame(host);
  host.innerHTML = "";

  const root = createHtmlElement(doc, "div", {
    id: "zotero-aiuto-window-scaffold",
    className: "ai-app-shell",
  });

  const sidebar = createHtmlElement(doc, "nav", {
    id: "zotero-aiuto-sidebar",
    className: "ai-sidebar",
    attributes: {
      "aria-label": options?.brandLabel || "Navigation",
    },
  });

  const navTop = createHtmlElement(doc, "div", {
    className: "ai-sidebar__top",
  });

  if (options?.brandLabel) {
    const brandMark = createHtmlElement(doc, "div", {
      className: options.brandIconSrc
        ? "ai-sidebar__brand-mark ai-sidebar__brand-mark--image"
        : "ai-sidebar__brand-mark",
      attributes: { "aria-hidden": "true" },
      children: [
        options.brandIconSrc
          ? createHtmlElement(doc, "img", {
              className: "ai-sidebar__brand-image",
              attributes: {
                src: options.brandIconSrc,
                alt: "",
              },
            })
          : createIcon(options.brandIcon || "sparkles", {
              size: 14,
              strokeWidth: 1.8,
              doc,
            }),
      ],
    });
    const brandText = createHtmlElement(doc, "div", {
      className: "ai-sidebar__brand-text",
      textContent: options.brandLabel,
    });
    const brand = createHtmlElement(doc, "div", {
      className: "ai-sidebar__brand",
      children: [brandMark, brandText],
    });
    navTop.appendChild(brand);
  }

  const sectionsHost = createHtmlElement(doc, "div", {
    className: "ai-sidebar__sections",
  });
  navTop.appendChild(sectionsHost);
  sidebar.appendChild(navTop);

  if (options?.footer) {
    const footerConfig = options.footer;
    const footerBtn = createHtmlElement(doc, "button", {
      id: "zotero-aiuto-sidebar-footer",
      className: "ai-sidebar__footer",
      title: footerConfig.title || footerConfig.label,
      attributes: {
        type: "button",
      },
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-sidebar__footer-label",
          textContent: footerConfig.label,
        }),
        createIcon(footerConfig.icon || "about", {
          size: 14,
          strokeWidth: 1.5,
          className: "ai-sidebar__footer-icon",
          doc,
        }),
      ],
    });
    footerBtn.addEventListener("click", () => footerConfig.onClick());
    sidebar.appendChild(footerBtn);
  }

  const itemButtons = new Map<T, HTMLButtonElement>();
  const itemBadges = new Map<T, HTMLElement>();
  const badgeCounts = new Map<T, number>();
  const collapsedState = new Map<string, boolean>();
  let currentActiveId: T | null = null;

  const updateBadgeEl = (el: HTMLElement, count: number) => {
    const safeCount = Number.isFinite(count)
      ? Math.max(0, Math.floor(count))
      : 0;
    if (safeCount > 0) {
      el.textContent = safeCount > 99 ? "99+" : String(safeCount);
      el.hidden = false;
    } else {
      el.textContent = "";
      el.hidden = true;
    }
  };

  const applyActiveState = (itemId: T | null) => {
    currentActiveId = itemId;
    itemButtons.forEach((btn, id) => {
      const active = itemId !== null && id === itemId;
      btn.classList.toggle("is-active", active);
      if (active) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });
  };

  const renderSections = (nextSections: Array<SidebarSectionDescriptor<T>>) => {
    sectionsHost.replaceChildren();
    itemButtons.clear();
    itemBadges.clear();

    for (const section of nextSections) {
      if (!collapsedState.has(section.id) && section.collapsed !== undefined) {
        collapsedState.set(section.id, Boolean(section.collapsed));
      }
      const isCollapsed = Boolean(collapsedState.get(section.id));

      const sectionEl = createHtmlElement(doc, "div", {
        className: section.scrollable
          ? "ai-sidebar__section ai-sidebar__section--scrollable"
          : "ai-sidebar__section",
        attributes: {
          role: "group",
          "aria-label": section.label,
          "data-section-id": section.id,
        },
      });

      const headerEl = createHtmlElement(doc, "div", {
        className: "ai-sidebar__section-header",
      });

      if (section.collapsible) {
        const chevronWrap = createHtmlElement(doc, "span", {
          className: "ai-sidebar__section-chevron",
          attributes: { "aria-hidden": "true" },
          children: [
            createIcon(isCollapsed ? "chevron-right" : "chevron-down", {
              size: 11,
              strokeWidth: 2,
              doc,
            }),
          ],
        });
        const labelSpan = createHtmlElement(doc, "span", {
          className: "ai-sidebar__section-label ai-sidebar__section-label--btn",
          textContent: section.label,
        });
        const toggleBtn = createHtmlElement(doc, "button", {
          className: "ai-sidebar__section-toggle",
          title: section.toggleLabel || section.label,
          attributes: {
            type: "button",
            "aria-expanded": isCollapsed ? "false" : "true",
          },
          children: [chevronWrap, labelSpan],
        });
        toggleBtn.addEventListener("click", () => {
          const next = !collapsedState.get(section.id);
          collapsedState.set(section.id, next);
          itemsWrap.hidden = next;
          toggleBtn.setAttribute("aria-expanded", next ? "false" : "true");
          chevronWrap.replaceChildren(
            createIcon(next ? "chevron-right" : "chevron-down", {
              size: 11,
              strokeWidth: 2,
              doc,
            }),
          );
          section.onToggleCollapse?.(next);
        });
        headerEl.appendChild(toggleBtn);
      } else {
        headerEl.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-sidebar__section-label",
            textContent: section.label,
          }),
        );
      }

      if (section.headerActions && section.headerActions.length > 0) {
        const actionsWrap = createHtmlElement(doc, "div", {
          className: "ai-sidebar__section-actions",
        });
        for (const action of section.headerActions) {
          const actionBtn = createHtmlElement(doc, "button", {
            id: action.id,
            className: "ai-sidebar__section-action",
            title: action.title,
            attributes: {
              type: "button",
              "aria-label": action.title,
            },
            children: [
              createIcon(action.icon, {
                size: 13,
                strokeWidth: 1.8,
                doc,
              }),
            ],
          });
          actionBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            action.onClick(e as MouseEvent, actionBtn);
          });
          actionsWrap.appendChild(actionBtn);
        }
        headerEl.appendChild(actionsWrap);
      }

      const itemsWrap = createHtmlElement(doc, "div", {
        className: section.scrollable
          ? "ai-sidebar__section-items ai-sidebar__section-items--scrollable"
          : "ai-sidebar__section-items",
      });
      itemsWrap.hidden = Boolean(section.collapsible && isCollapsed);

      if (section.items.length === 0 && section.emptyText) {
        itemsWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-sidebar__empty",
            textContent: section.emptyText,
          }),
        );
      }

      for (const item of section.items) {
        const isTemplateItem =
          Boolean(item.indented) || item.statusDot !== undefined;
        const itemClasses = ["ai-sidebar__item"];
        if (isTemplateItem) {
          itemClasses.push("ai-sidebar__item--template");
        }
        if (item.statusDot === "disabled") {
          itemClasses.push("is-disabled");
        }

        const btn = createHtmlElement(doc, "button", {
          id: `sidebar-item-${item.id.replace(/:/g, "-")}`,
          className: itemClasses.join(" "),
          title: item.label,
          attributes: {
            type: "button",
            "data-route": item.id,
          },
        });

        if (item.statusDot !== undefined) {
          const dot = createHtmlElement(doc, "span", {
            className: `ai-sidebar__status-dot ai-sidebar__status-dot--${item.statusDot}`,
            attributes: { "aria-hidden": "true" },
          });
          btn.appendChild(dot);
        } else if (item.icon) {
          btn.appendChild(
            createIcon(item.icon, { size: 16, strokeWidth: 1.5, doc }),
          );
        }

        const label = createHtmlElement(doc, "span", {
          className: "ai-sidebar__item-label",
          textContent: item.label,
        });
        btn.appendChild(label);

        const badge = createHtmlElement(doc, "span", {
          className: "ai-sidebar__badge",
        });
        const initialCount = badgeCounts.has(item.id)
          ? badgeCounts.get(item.id)!
          : item.badge || 0;
        badgeCounts.set(item.id, initialCount);
        updateBadgeEl(badge, initialCount);
        btn.appendChild(badge);

        btn.addEventListener("click", () => onSelect(item.id));

        itemButtons.set(item.id, btn);
        itemBadges.set(item.id, badge);
        itemsWrap.appendChild(btn);
      }

      sectionEl.append(headerEl, itemsWrap);
      sectionsHost.appendChild(sectionEl);
    }

    applyActiveState(currentActiveId);
  };

  renderSections(sections);

  const viewPort = createHtmlElement(doc, "main", {
    id: "view-container",
    className: "ai-main-pane",
  });

  root.append(sidebar, viewPort);
  host.appendChild(root);

  return {
    root,
    sidebar,
    viewPort,
    setActive(itemId: T) {
      applyActiveState(itemId);
    },
    setBadge(itemId: T, count: number) {
      const safeCount = Number.isFinite(count)
        ? Math.max(0, Math.floor(count))
        : 0;
      badgeCounts.set(itemId, safeCount);
      const badge = itemBadges.get(itemId);
      if (badge) {
        updateBadgeEl(badge, safeCount);
      }
    },
    updateItem(itemId: T, label: string, status: "enabled" | "disabled") {
      const button = itemButtons.get(itemId);
      const labelEl = button?.querySelector<HTMLElement>(
        ".ai-sidebar__item-label",
      );
      const dot = button?.querySelector<HTMLElement>(".ai-sidebar__status-dot");
      if (!button || !labelEl || !dot) return false;
      button.title = label;
      labelEl.textContent = label;
      button.classList.toggle("is-disabled", status === "disabled");
      dot.classList.toggle(
        "ai-sidebar__status-dot--enabled",
        status === "enabled",
      );
      dot.classList.toggle(
        "ai-sidebar__status-dot--disabled",
        status === "disabled",
      );
      return true;
    },
    updateSections(
      nextSections: Array<SidebarSectionDescriptor<T>>,
      activeId?: T,
    ) {
      if (activeId !== undefined) {
        currentActiveId = activeId;
      }
      renderSections(nextSections);
    },
  };
}
