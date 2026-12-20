/**
 * 自动扫描与编排设置页（macOS Sequoia 设计系统）
 *
 * - 自动扫描总开关（变更后立即保存并重载 AutoScanManager）
 * - 监听合集白名单 / 排除合集黑名单（实时搜索、已选计数、清空、互斥冲突提示）
 * - 全局有序自动模板清单（开关、上下排序、前置依赖芯片选择、失效依赖显式提示）
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { AutoScanManager } from "../../autoScanManager";
import { TaskQueueManager } from "../../taskQueue";
import { TemplateStore } from "../../templates/templateStore";
import type {
  AutoRunTemplateEntry,
  ProcessingTemplate,
} from "../../templates/types";
import {
  listLibraryCollections,
  type CollectionNode,
} from "../../zoteroItemTaxonomy";
import {
  createButton,
  createInput,
  createInsetGroup,
  createSaveIndicator,
  createSearchInput,
  createSettingRow,
  createToggleSwitch,
  type SaveIndicatorHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

interface DraftAutoRunRow {
  template: ProcessingTemplate;
  enabled: boolean;
  dependsOnTemplateIds: string[];
}

interface DroppedDepsNotice {
  templateName: string;
  depNames: string[];
}

function getAllCollections(): CollectionNode[] {
  try {
    return listLibraryCollections(Zotero.Libraries.userLibraryID);
  } catch {
    return [];
  }
}

export class AutoScanSettingsPage {
  private container: HTMLElement;
  private includeIds = new Set<number>();
  private excludeIds = new Set<number>();
  private includeSearch = "";
  private excludeSearch = "";
  private rows: DraftAutoRunRow[] = [];
  private autoScanEnabled = false;
  private collections: CollectionNode[] = [];
  private droppedNotice: DroppedDepsNotice | null = null;
  private droppedNoticeEl: HTMLElement | null = null;
  private saveIndicator: SaveIndicatorHandle | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
  }

  private getDoc(): Document {
    return this.container.ownerDocument || Zotero.getMainWindow().document;
  }

  private loadState(): void {
    this.autoScanEnabled = Boolean(getPref("autoScan"));
    this.collections = getAllCollections();
    this.includeIds = new Set(TemplateStore.getAutoScanIncludeCollections());
    this.excludeIds = new Set(TemplateStore.getAutoScanExcludeCollections());
    this.droppedNotice = null;

    const templates = TemplateStore.listTemplates();
    const byId = new Map(templates.map((t) => [t.id, t]));
    const saved = TemplateStore.getAutoRunTemplateOrder();

    const ordered: DraftAutoRunRow[] = [];
    const seen = new Set<string>();
    for (const entry of saved) {
      const tpl = byId.get(entry.templateId);
      if (!tpl || seen.has(tpl.id)) continue;
      seen.add(tpl.id);
      ordered.push({
        template: tpl,
        enabled: entry.enabled,
        dependsOnTemplateIds: [...(entry.dependsOnTemplateIds || [])],
      });
    }
    for (const tpl of templates) {
      if (seen.has(tpl.id)) continue;
      ordered.push({
        template: tpl,
        enabled: false,
        dependsOnTemplateIds: [],
      });
    }
    this.rows = ordered;
  }

  private reloadManager(): void {
    try {
      AutoScanManager.getInstance().reload();
    } catch {
      // Best effort in tests
    }
  }

  private saveOrder(movedTemplateName?: string): void {
    const entries: AutoRunTemplateEntry[] = [];
    const earlierIds = new Set<string>();
    const nameById = new Map(
      this.rows.map((row) => [row.template.id, row.template.name]),
    );
    const droppedNotices: DroppedDepsNotice[] = [];

    for (const row of this.rows) {
      const validDeps: string[] = [];
      const droppedNames: string[] = [];
      for (const id of row.dependsOnTemplateIds) {
        if (earlierIds.has(id)) {
          validDeps.push(id);
        } else {
          droppedNames.push(nameById.get(id) || id);
        }
      }
      if (droppedNames.length > 0) {
        droppedNotices.push({
          templateName: row.template.name,
          depNames: droppedNames,
        });
      }
      row.dependsOnTemplateIds = validDeps;
      entries.push({
        templateId: row.template.id,
        enabled: row.enabled,
        ...(validDeps.length > 0 ? { dependsOnTemplateIds: validDeps } : {}),
      });
      earlierIds.add(row.template.id);
    }

    if (droppedNotices.length > 0) {
      const primary =
        droppedNotices.find((n) => n.templateName === movedTemplateName) ||
        droppedNotices[0];
      this.droppedNotice = primary;
    }

    TemplateStore.saveAutoRunTemplateOrder(entries);
    this.reloadManager();
    this.saveIndicator?.showSaved();
  }

  private saveFilters(): void {
    TemplateStore.saveAutoScanIncludeCollections(Array.from(this.includeIds));
    TemplateStore.saveAutoScanExcludeCollections(Array.from(this.excludeIds));
    this.reloadManager();
    this.saveIndicator?.showSaved();
  }

  private getConflictNames(): string[] {
    const names: string[] = [];
    for (const node of this.collections) {
      if (this.includeIds.has(node.id) && this.excludeIds.has(node.id)) {
        names.push(node.path);
      }
    }
    return names;
  }

  private buildNotice(
    doc: Document,
    text: string,
    type: "warn" | "info" = "warn",
  ): HTMLElement {
    return createHtmlElement(doc, "div", {
      className: `ai-notice ai-notice--${type}`,
      attributes: { role: "status" },
      styles: { marginBottom: "0" },
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-notice__icon",
          attributes: { "aria-hidden": "true" },
          children: [
            createIcon(type === "warn" ? "alert-triangle" : "about", {
              size: 15,
              doc,
            }),
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-notice__body",
          textContent: text,
        }),
      ],
    });
  }

  private renderCollectionColumn(options: {
    doc: Document;
    role: "include" | "exclude";
    title: string;
    hint: string;
    selected: Set<number>;
    otherSet: Set<number>;
    searchValue: string;
    onSearchChange: (val: string) => void;
    onToggle: (id: number, checked: boolean) => void;
    onClear: () => void;
  }): HTMLElement {
    const { doc, selected, otherSet } = options;
    const col = createHtmlElement(doc, "div", {
      className: "ai-autoscan-col",
    });

    const countBadge = createHtmlElement(doc, "span", {
      className: "ai-pill ai-pill--info",
      textContent: getString("settings-autoscan-selected-count", {
        args: { count: selected.size },
      }),
    });

    const clearBtn = createButton({
      label: getString("settings-autoscan-clear-selection"),
      variant: "subtle",
      size: "sm",
      disabled: selected.size === 0,
      doc,
      onClick: () => {
        if (selected.size === 0) return;
        options.onClear();
      },
    });

    const header = createHtmlElement(doc, "div", {
      className: "ai-autoscan-col__header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-autoscan-col__title-wrap",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-autoscan-col__title",
              textContent: options.title,
            }),
            countBadge,
          ],
        }),
        clearBtn,
      ],
    });

    const hintEl = createHtmlElement(doc, "div", {
      className: "ai-autoscan-col__hint",
      textContent: options.hint,
    });

    const listEl = createHtmlElement(doc, "div", {
      className: "ai-autoscan-col__list",
      attributes: { "data-list-role": options.role },
    });

    const renderListItems = (query: string) => {
      listEl.textContent = "";
      if (this.collections.length === 0) {
        listEl.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-endpoint-models__empty",
            textContent: getString("settings-templates-no-collections"),
          }),
        );
        return;
      }

      const q = query.trim().toLowerCase();
      const filtered = q
        ? this.collections.filter((node) => node.path.toLowerCase().includes(q))
        : this.collections;

      if (filtered.length === 0) {
        listEl.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-endpoint-models__empty",
            textContent: getString(
              "settings-autoscan-collections-empty-search",
            ),
          }),
        );
        return;
      }

      for (const node of filtered) {
        const isChecked = selected.has(node.id);
        const isConflict = isChecked && otherSet.has(node.id);
        const row = createHtmlElement(doc, "label", {
          className: `ai-autoscan-check-item${isConflict ? " is-conflict" : ""}`,
        });

        const cb = createHtmlElement(doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = isChecked;
        cb.addEventListener("change", () => {
          options.onToggle(node.id, cb.checked);
        });

        const textEl = createHtmlElement(doc, "span", {
          className: "ai-autoscan-check-item__label",
          textContent: node.path,
          title: node.path,
        });

        row.append(cb, textEl);

        if (isConflict) {
          row.appendChild(
            createHtmlElement(doc, "span", {
              className: "ai-pill ai-pill--warn",
              textContent: getString("settings-autoscan-conflict-badge"),
            }),
          );
        }

        listEl.appendChild(row);
      }
    };

    const search = createSearchInput({
      value: options.searchValue,
      placeholder: getString(
        "settings-autoscan-search-collections-placeholder",
      ),
      doc,
      onInput: (val) => {
        options.onSearchChange(val);
        renderListItems(val);
      },
    });

    renderListItems(options.searchValue);
    col.append(header, hintEl, search.container, listEl);
    return col;
  }

  public render(): void {
    this.loadState();
    this.renderView();
  }

  private renderView(): void {
    const doc = this.getDoc();
    const prevIncludeList = this.container.querySelector(
      '[data-list-role="include"]',
    ) as HTMLElement | null;
    const prevExcludeList = this.container.querySelector(
      '[data-list-role="exclude"]',
    ) as HTMLElement | null;
    const savedIncludeScroll = prevIncludeList ? prevIncludeList.scrollTop : 0;
    const savedExcludeScroll = prevExcludeList ? prevExcludeList.scrollTop : 0;
    this.droppedNoticeEl = null;
    this.container.textContent = "";

    const saveIndicator = createSaveIndicator(doc);
    this.saveIndicator = saveIndicator;

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-autoscan-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-autoscan-description"),
            }),
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-page__actions",
          children: [saveIndicator.element],
        }),
      ],
    });

    const body = createHtmlElement(doc, "div", {
      className: "ai-page__body",
    });

    // 1. 自动扫描总开关
    const masterGroup = createInsetGroup({
      title: getString("settings-autoscan-section-master"),
      doc,
    });
    const masterToggle = createToggleSwitch({
      id: "setting-autoScan",
      checked: this.autoScanEnabled,
      doc,
      onChange: (checked) => {
        this.autoScanEnabled = checked;
        setPref("autoScan", checked);
        this.reloadManager();
        this.saveIndicator?.showSaved();
      },
    });
    masterGroup.appendRow(
      createSettingRow({
        label: getString("settings-ui-auto-scan"),
        description: getString("settings-ui-auto-scan-help"),
        control: masterToggle,
        doc,
      }),
    );
    body.appendChild(masterGroup.root);

    // 2. 队列调度。调度参数与自动运行放在同一页，便于理解任务如何进入并发队列。
    const scheduleGroup = createInsetGroup({
      title: getString("settings-api-group-schedule"),
      description: getString("settings-api-group-schedule-desc"),
      doc,
    });
    const batchSizeInput = createInput(
      "batchSize",
      "number",
      String(getPref("batchSize") || "1"),
      "1",
      doc,
    );
    batchSizeInput.min = "1";
    batchSizeInput.step = "1";
    batchSizeInput.classList.add("ai-settings-control-w-sm");
    const batchIntervalInput = createInput(
      "batchInterval",
      "number",
      String(getPref("batchInterval") || "60"),
      "60",
      doc,
    );
    batchIntervalInput.min = "1";
    batchIntervalInput.step = "1";
    batchIntervalInput.classList.add("ai-settings-control-w-sm");
    const saveSchedule = () => {
      const batchSize = Number.parseInt(batchSizeInput.value, 10);
      const batchInterval = Number.parseInt(batchIntervalInput.value, 10);
      setPref(
        "batchSize",
        String(Number.isFinite(batchSize) && batchSize > 0 ? batchSize : 1),
      );
      setPref(
        "batchInterval",
        String(
          Number.isFinite(batchInterval) && batchInterval > 0
            ? batchInterval
            : 60,
        ),
      );
      TaskQueueManager.getInstance().reloadSettings();
      this.saveIndicator?.showSaved();
    };
    batchSizeInput.addEventListener("change", saveSchedule);
    batchIntervalInput.addEventListener("change", saveSchedule);
    scheduleGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-batch-size-label"),
        description: getString("settings-api-batch-size-help"),
        control: batchSizeInput,
        doc,
      }),
    );
    scheduleGroup.appendRow(
      createSettingRow({
        label: getString("settings-api-batch-interval-label"),
        description: getString("settings-api-batch-interval-help"),
        control: batchIntervalInput,
        doc,
      }),
    );
    body.appendChild(scheduleGroup.root);

    // 3. 合集过滤规则（白名单 / 黑名单）
    const filterGroup = createInsetGroup({
      title: getString("settings-autoscan-section-collections"),
      doc,
    });

    const conflictNames = this.getConflictNames();
    if (conflictNames.length > 0) {
      const noticeWrap = createHtmlElement(doc, "div", {
        styles: { padding: "12px 16px 0" },
        children: [
          this.buildNotice(
            doc,
            getString("settings-autoscan-conflict-warning", {
              args: {
                names: conflictNames.join(
                  getString("collection-clean-list-separator"),
                ),
              },
            }),
            "warn",
          ),
        ],
      });
      filterGroup.card.appendChild(noticeWrap);
    }

    const grid = createHtmlElement(doc, "div", {
      className: "ai-autoscan-grid",
    });
    grid.appendChild(
      this.renderCollectionColumn({
        doc,
        role: "include",
        title: getString("settings-autoscan-include-collections"),
        hint: getString("settings-autoscan-include-hint"),
        selected: this.includeIds,
        otherSet: this.excludeIds,
        searchValue: this.includeSearch,
        onSearchChange: (val) => {
          this.includeSearch = val;
        },
        onToggle: (id, checked) => {
          if (checked) this.includeIds.add(id);
          else this.includeIds.delete(id);
          this.saveFilters();
          this.renderView();
          this.saveIndicator?.showSaved();
        },
        onClear: () => {
          this.includeIds.clear();
          this.saveFilters();
          this.renderView();
          this.saveIndicator?.showSaved();
        },
      }),
    );
    grid.appendChild(
      this.renderCollectionColumn({
        doc,
        role: "exclude",
        title: getString("settings-autoscan-exclude-collections"),
        hint: getString("settings-autoscan-exclude-hint"),
        selected: this.excludeIds,
        otherSet: this.includeIds,
        searchValue: this.excludeSearch,
        onSearchChange: (val) => {
          this.excludeSearch = val;
        },
        onToggle: (id, checked) => {
          if (checked) this.excludeIds.add(id);
          else this.excludeIds.delete(id);
          this.saveFilters();
          this.renderView();
          this.saveIndicator?.showSaved();
        },
        onClear: () => {
          this.excludeIds.clear();
          this.saveFilters();
          this.renderView();
          this.saveIndicator?.showSaved();
        },
      }),
    );
    filterGroup.card.appendChild(grid);
    body.appendChild(filterGroup.root);

    // 3. 全局有序自动模板清单与前置依赖
    const orderGroup = createInsetGroup({
      title: getString("settings-autoscan-section-order"),
      description: getString("settings-autoscan-order-desc"),
      doc,
    });

    if (this.droppedNotice) {
      const noticeWrap = createHtmlElement(doc, "div", {
        styles: { padding: "12px 16px 0" },
        children: [
          this.buildNotice(
            doc,
            getString("settings-autoscan-deps-dropped-notice", {
              args: {
                template: this.droppedNotice.templateName,
                deps: this.droppedNotice.depNames.join(
                  getString("collection-clean-list-separator"),
                ),
              },
            }),
            "warn",
          ),
        ],
      });
      this.droppedNoticeEl = noticeWrap;
      orderGroup.card.appendChild(noticeWrap);
    }

    if (this.rows.length === 0) {
      orderGroup.card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-endpoint-models__empty",
          textContent: getString("settings-autoscan-empty-templates"),
        }),
      );
    } else {
      const orderList = createHtmlElement(doc, "div", {
        className: "ai-autoscan-order-list",
      });

      this.rows.forEach((row, index) => {
        const rowEl = createHtmlElement(doc, "div", {
          className: `ai-autoscan-order-row${row.enabled ? " is-enabled" : ""}`,
        });

        const badge = createHtmlElement(doc, "span", {
          className: "ai-autoscan-order-badge",
          textContent: `#${index + 1}`,
        });

        const toggle = createToggleSwitch({
          checked: row.enabled,
          doc,
          onChange: (checked) => {
            row.enabled = checked;
            this.droppedNotice = null;
            this.saveOrder();
            this.renderView();
            this.saveIndicator?.showSaved();
          },
        });
        toggle.input.setAttribute("aria-label", row.template.name);

        const titleSuffix = row.template.enabled
          ? ""
          : ` (${getString("template-run-dialog-disabled-tag")})`;
        const info = createHtmlElement(doc, "div", {
          className: "ai-autoscan-order-row__info",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-autoscan-order-row__name",
              textContent: `${row.template.name}${titleSuffix}`,
              title: row.template.name,
            }),
            createHtmlElement(doc, "div", {
              className: "ai-autoscan-order-row__desc",
              textContent: row.template.inputs.attachmentFulltext
                ? getString("settings-autoscan-requires-attachment")
                : getString("settings-autoscan-metadata-only"),
            }),
          ],
        });

        const left = createHtmlElement(doc, "div", {
          className: "ai-autoscan-order-row__left",
          children: [badge, toggle, info],
        });

        const moveActions = createHtmlElement(doc, "div", {
          className: "ai-autoscan-order-row__actions",
          children: [
            createButton({
              icon: "arrow-up",
              iconOnly: true,
              variant: "subtle",
              size: "sm",
              label: getString("template-move-up"),
              disabled: index === 0,
              doc,
              onClick: () => {
                if (index <= 0) return;
                this.droppedNotice = null;
                [this.rows[index - 1], this.rows[index]] = [
                  this.rows[index],
                  this.rows[index - 1],
                ];
                this.saveOrder(row.template.name);
                this.renderView();
                this.saveIndicator?.showSaved();
              },
            }),
            createButton({
              icon: "arrow-down",
              iconOnly: true,
              variant: "subtle",
              size: "sm",
              label: getString("template-move-down"),
              disabled: index === this.rows.length - 1,
              doc,
              onClick: () => {
                if (index >= this.rows.length - 1) return;
                this.droppedNotice = null;
                [this.rows[index], this.rows[index + 1]] = [
                  this.rows[index + 1],
                  this.rows[index],
                ];
                this.saveOrder(row.template.name);
                this.renderView();
                this.saveIndicator?.showSaved();
              },
            }),
          ],
        });

        const mainRow = createHtmlElement(doc, "div", {
          className: "ai-autoscan-order-row__main",
          children: [left, moveActions],
        });
        rowEl.appendChild(mainRow);

        if (index > 0) {
          const depWrap = createHtmlElement(doc, "div", {
            className: "ai-autoscan-deps",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-autoscan-deps__label",
                textContent: `${getString("settings-autoscan-depends-short")}:`,
                title: getString("settings-autoscan-depends-label"),
              }),
            ],
          });

          for (const earlier of this.rows.slice(0, index)) {
            const depId = earlier.template.id;
            const active = row.dependsOnTemplateIds.includes(depId);
            const chip = createHtmlElement(doc, "button", {
              className: `ai-dep-chip${active ? " is-active" : ""}`,
              attributes: {
                type: "button",
                "aria-pressed": active ? "true" : "false",
              },
              children: [
                active
                  ? createIcon("check", { size: 11, strokeWidth: 2, doc })
                  : null,
                createHtmlElement(doc, "span", {
                  textContent: earlier.template.name,
                }),
              ],
            });
            chip.addEventListener("click", () => {
              const next = new Set(row.dependsOnTemplateIds);
              if (next.has(depId)) next.delete(depId);
              else next.add(depId);
              row.dependsOnTemplateIds = Array.from(next);
              const isNowActive = next.has(depId);
              chip.classList.toggle("is-active", isNowActive);
              chip.setAttribute("aria-pressed", isNowActive ? "true" : "false");
              chip.textContent = "";
              if (isNowActive) {
                chip.appendChild(
                  createIcon("check", { size: 11, strokeWidth: 2, doc }),
                );
              }
              chip.appendChild(
                createHtmlElement(doc, "span", {
                  textContent: earlier.template.name,
                }),
              );
              this.droppedNotice = null;
              this.droppedNoticeEl?.remove();
              this.droppedNoticeEl = null;
              this.saveOrder();
            });
            depWrap.appendChild(chip);
          }

          rowEl.appendChild(depWrap);
        }

        orderList.appendChild(rowEl);
      });

      orderGroup.card.appendChild(orderList);
    }

    body.appendChild(orderGroup.root);

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, body],
    });
    this.container.appendChild(page);

    const nextIncludeList = this.container.querySelector(
      '[data-list-role="include"]',
    ) as HTMLElement | null;
    const nextExcludeList = this.container.querySelector(
      '[data-list-role="exclude"]',
    ) as HTMLElement | null;
    if (nextIncludeList) nextIncludeList.scrollTop = savedIncludeScroll;
    if (nextExcludeList) nextExcludeList.scrollTop = savedExcludeScroll;
  }
}
