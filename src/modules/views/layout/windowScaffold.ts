/**
 * 窗口脚手架布局模块
 *
 * - createUnifiedWindowScaffold: 新一代单层 macOS 毛玻璃左侧 Sidebar + 右侧主画布
 * - createMainWindowScaffold / createSettingsScaffold: 主窗口和设置窗口脚手架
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
  updateSections: (
    sections: Array<SidebarSectionDescriptor<T>>,
    activeId?: T,
  ) => void;
};

export type MainTabDescriptor<T extends string> = {
  id: T;
  label: string;
  icon: string;
  className?: string;
};

export type SettingsNavDescriptor<T extends string> = {
  id: T;
  label: string;
};

export type MainWindowScaffoldRefs<T extends string> = {
  topNav: HTMLElement;
  viewPort: HTMLElement;
  setActiveTab: (tabId: T) => void;
  setMainNavVisible: (visible: boolean) => void;
};

export type SettingsScaffoldRefs<T extends string> = {
  settingsSidebar: HTMLElement;
  settingsContent: HTMLElement;
  setActiveCategory: (categoryId: T) => void;
  scrollSettingsTop: () => void;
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

function isCompactHost(host: HTMLElement): boolean {
  return (
    host.classList.contains("zotero-aiuto-compact") ||
    !!host.closest(".zotero-aiuto-compact")
  );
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

/**
 * 顶部标签页脚手架
 */
export function createMainWindowScaffold<T extends string>(
  host: HTMLElement,
  tabs: Array<MainTabDescriptor<T>>,
  onTabClick: (tabId: T) => void,
): MainWindowScaffoldRefs<T> {
  const doc = getDocument(host);
  const compact = isCompactHost(host);
  const navHeight = compact ? "48px" : "52px";
  applyHostFrame(host);
  host.innerHTML = "";

  const root = createHtmlElement(doc, "div", {
    id: "zotero-aiuto-window-scaffold",
    styles: {
      position: "fixed",
      top: "0",
      right: "0",
      bottom: "0",
      left: "0",
      width: "100vw",
      height: "100vh",
      minHeight: "0",
      display: "grid",
      gridTemplateRows: `${navHeight} minmax(0, 1fr)`,
      overflow: "hidden",
      backgroundColor: "var(--ai-bg)",
      boxSizing: "border-box",
      color: "var(--ai-text)",
    },
  });

  const topNav = createHtmlElement(doc, "div", {
    id: "tab-bar",
    className: "zotero-aiuto-main-tabs",
    styles: {
      display: "flex",
      alignItems: "center",
      height: navHeight,
      minHeight: navHeight,
      minWidth: "0",
      padding: compact ? "6px 8px" : "8px 12px",
      gap: "6px",
      boxSizing: "border-box",
      overflow: "hidden",
      zIndex: "20",
    },
  });

  const viewPort = createHtmlElement(doc, "div", {
    id: "view-container",
    styles: {
      position: "relative",
      minHeight: "0",
      minWidth: "0",
      overflow: "hidden",
      backgroundColor: "var(--ai-bg)",
    },
  });

  const tabButtons = new Map<T, HTMLElement>();
  for (const tab of tabs) {
    const button = createHtmlElement(doc, "button", {
      id: `tab-${tab.id}`,
      className: `tab-button ${tab.className || ""}`.trim(),
      title: tab.label,
      attributes: { type: "button" },
      styles: {
        appearance: "none",
        flex: "1 1 0",
        minWidth: "0",
        minHeight: "34px",
        height: "34px",
        padding: "0 8px",
        border: "none",
        borderRadius: "7px",
        backgroundColor: "transparent",
        fontSize: "13px",
        fontWeight: "600",
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: compact ? "4px" : "6px",
        whiteSpace: "nowrap",
        overflow: "hidden",
      },
    });
    const icon = createHtmlElement(doc, "span", {
      className: "main-tab-icon",
      textContent: tab.icon,
      attributes: { "aria-hidden": "true" },
    });
    button.append(
      icon,
      createHtmlElement(doc, "span", {
        className: "main-tab-label",
        textContent: tab.label,
      }),
    );
    button.addEventListener("click", () => onTabClick(tab.id));
    tabButtons.set(tab.id, button);
    topNav.appendChild(button);
  }

  root.append(topNav, viewPort);
  host.appendChild(root);

  return {
    topNav,
    viewPort,
    setActiveTab(tabId) {
      tabButtons.forEach((button, id) => {
        const active = id === tabId;
        button.classList.toggle("active", active);
        button.setAttribute("aria-current", active ? "page" : "false");
      });
    },
    setMainNavVisible(visible) {
      topNav.style.display = visible ? "flex" : "none";
      root.style.gridTemplateRows = visible
        ? `${navHeight} minmax(0, 1fr)`
        : "minmax(0, 1fr)";
    },
  };
}

/**
 * 设置页双栏脚手架
 */
export function createSettingsScaffold<T extends string>(
  host: HTMLElement,
  categories: Array<SettingsNavDescriptor<T>>,
  onCategoryClick: (categoryId: T) => void,
): SettingsScaffoldRefs<T> {
  const doc = getDocument(host);
  const compact = isCompactHost(host);
  applyHostFrame(host);
  host.innerHTML = "";

  const root = createHtmlElement(doc, "div", {
    id: "zotero-aiuto-settings-scaffold",
    styles: {
      position: "absolute",
      inset: "0",
      display: "grid",
      gridTemplateColumns: "220px minmax(0, 1fr)",
      minHeight: "0",
      minWidth: "0",
      overflow: "hidden",
      backgroundColor: "var(--ai-bg)",
    },
  });

  const settingsSidebar = createHtmlElement(doc, "div", {
    id: "settings-sidebar",
    styles: {
      minHeight: "0",
      minWidth: "0",
      overflow: "auto",
      padding: compact ? "12px 0" : "18px 0",
      borderRight: "1px solid var(--ai-separator)",
      backgroundColor: "var(--ai-surface-2)",
    },
  });

  const settingsContent = createHtmlElement(doc, "div", {
    id: "settings-content",
    styles: {
      minHeight: "0",
      minWidth: "0",
      overflowY: "auto",
      overflowX: "auto",
      padding: compact ? "18px 22px 28px" : "24px 28px 36px",
      backgroundColor: "var(--ai-bg)",
      overscrollBehavior: "contain",
    },
  });

  const navButtons = new Map<T, HTMLElement>();
  for (const category of categories) {
    const button = createHtmlElement(doc, "button", {
      id: `settings-nav-${category.id}`,
      className: "settings-nav-button",
      textContent: category.label,
      attributes: { type: "button" },
      styles: {
        display: "flex",
        alignItems: "center",
        justifyContent: "flex-start",
        width: "100%",
        minHeight: compact ? "34px" : "38px",
        padding: compact ? "7px 14px 7px 18px" : "9px 18px 9px 20px",
        border: "none",
        borderLeft: "3px solid transparent",
        backgroundColor: "transparent",
        color: "var(--ai-text-muted)",
        cursor: "pointer",
        fontSize: "13px",
        textAlign: "left",
        whiteSpace: "nowrap",
      },
    });
    button.addEventListener("click", () => onCategoryClick(category.id));
    navButtons.set(category.id, button);
    settingsSidebar.appendChild(button);
  }

  settingsSidebar.addEventListener(
    "wheel",
    (event: WheelEvent) => {
      if (
        !event.deltaY ||
        canScrollInDirection(settingsSidebar, event.deltaY) ||
        !canScrollInDirection(settingsContent, event.deltaY)
      ) {
        return;
      }
      settingsContent.scrollTop += event.deltaY;
      event.preventDefault();
    },
    { passive: false },
  );

  root.append(settingsSidebar, settingsContent);
  host.appendChild(root);

  return {
    settingsSidebar,
    settingsContent,
    setActiveCategory(categoryId) {
      navButtons.forEach((button, id) => {
        const active = id === categoryId;
        button.classList.toggle("active", active);
        button.style.backgroundColor = active
          ? "var(--ai-accent-tint)"
          : "transparent";
        button.style.color = active
          ? "var(--ai-accent)"
          : "var(--ai-text-muted)";
        button.style.borderLeftColor = active
          ? "var(--ai-accent)"
          : "transparent";
        button.style.fontWeight = active ? "600" : "normal";
      });
    },
    scrollSettingsTop() {
      settingsContent.scrollTop = 0;
    },
  };
}

function canScrollInDirection(element: HTMLElement, deltaY: number): boolean {
  if (deltaY > 0) {
    return element.scrollTop + element.clientHeight < element.scrollHeight - 1;
  }
  return element.scrollTop > 0;
}
