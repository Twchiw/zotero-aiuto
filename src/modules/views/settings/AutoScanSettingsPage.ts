/**
 * 自动运行与调度设置页（v2 设计系统）
 *
 * 严格对照 design/v2/screens/automation-v2.elyx 与 design/v2/components/automation-v2.elyx：
 * - 卡片 1：自动扫描（开关 + 监听范围 + 排除合集紧凑弹窗/折叠选择器）
 * - 卡片 2：自动运行流程（20×20 序号徽标步骤行 + 一句话条件 + 上下移动 + 编辑流程面板）
 * - 卡片 3：队列节奏（每批数量 / 批次间隔 / 失败自动重试，紧凑带单位输入框）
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
  createSaveIndicator,
  createSearchInput,
  createSelect,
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

function getAllCollections(): CollectionNode[] {
  try {
    return listLibraryCollections(Zotero.Libraries.userLibraryID);
  } catch {
    return [];
  }
}

function normalizePositiveInt(raw: string, fallback: number, min = 1): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

export class AutoScanSettingsPage {
  private container: HTMLElement;
  private includeIds = new Set<number>();
  private excludeIds = new Set<number>();
  private scopeMode: "all" | "selected" = "all";
  private includeSearch = "";
  private excludeSearch = "";
  private excludePickerOpen = false;
  private pipelineEditing = false;
  private scanCollapsed = false;
  private pipelineCollapsed = false;
  private scheduleCollapsed = false;
  private rows: DraftAutoRunRow[] = [];
  private autoScanEnabled = false;
  private collections: CollectionNode[] = [];
  private saveIndicator: SaveIndicatorHandle | null = null;
  private scheduleInputs: Array<{
    input: HTMLInputElement;
    prefKey: "batchSize" | "batchInterval" | "maxRetries";
    fallback: number;
    min: number;
  }> = [];

  constructor(container: HTMLElement) {
    this.container = container;
  }

  public flushPendingSave(): void {
    let changed = false;
    for (const entry of this.scheduleInputs) {
      const val = normalizePositiveInt(
        entry.input.value,
        entry.fallback,
        entry.min,
      );
      entry.input.value = String(val);
      const nextRaw = String(val);
      const currentRaw = String(getPref(entry.prefKey) ?? entry.fallback);
      if (currentRaw !== nextRaw) {
        setPref(entry.prefKey, nextRaw);
        changed = true;
      }
    }
    if (changed) {
      TaskQueueManager.getInstance().reloadSettings();
      this.saveIndicator?.showSaved();
    }
  }

  private getDoc(): Document {
    return this.container.ownerDocument || Zotero.getMainWindow().document;
  }

  private loadState(): void {
    this.autoScanEnabled = Boolean(getPref("autoScan"));
    this.collections = getAllCollections();
    this.includeIds = new Set(TemplateStore.getAutoScanIncludeCollections());
    this.excludeIds = new Set(TemplateStore.getAutoScanExcludeCollections());
    this.scopeMode = this.includeIds.size > 0 ? "selected" : "all";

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

  private saveOrder(): void {
    const entries: AutoRunTemplateEntry[] = [];
    const earlierIds = new Set<string>();

    for (const row of this.rows) {
      const validDeps = row.dependsOnTemplateIds.filter((id) =>
        earlierIds.has(id),
      );
      row.dependsOnTemplateIds = validDeps;
      entries.push({
        templateId: row.template.id,
        enabled: row.enabled,
        ...(validDeps.length > 0 ? { dependsOnTemplateIds: validDeps } : {}),
      });
      earlierIds.add(row.template.id);
    }

    TemplateStore.saveAutoRunTemplateOrder(entries);
    this.reloadManager();
    this.saveIndicator?.showSaved();
  }

  private saveFilters(): void {
    TemplateStore.saveAutoScanIncludeCollections(
      this.scopeMode === "all" ? [] : Array.from(this.includeIds),
    );
    TemplateStore.saveAutoScanExcludeCollections(Array.from(this.excludeIds));
    this.reloadManager();
    this.saveIndicator?.showSaved();
  }

  private isStrictDependencies(): boolean {
    const enabledRows = this.rows.filter((r) => r.enabled);
    if (enabledRows.length < 2) return false;
    for (let i = 1; i < enabledRows.length; i++) {
      if (
        !enabledRows[i].dependsOnTemplateIds.includes(
          enabledRows[i - 1].template.id,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  private setStrictDependencies(enabled: boolean): void {
    const enabledRows = this.rows.filter((r) => r.enabled);
    for (let i = 0; i < enabledRows.length; i++) {
      if (!enabled || i === 0) {
        enabledRows[i].dependsOnTemplateIds = [];
      } else {
        enabledRows[i].dependsOnTemplateIds = [enabledRows[i - 1].template.id];
      }
    }
    this.saveOrder();
  }

  private getStepSummary(row: DraftAutoRunRow): string {
    const tpl = row.template;
    if (row.dependsOnTemplateIds.length > 0) {
      return getString("settings-auto-v2-meta-depends");
    }
    if (
      tpl.skipRules?.enabled &&
      tpl.skipRules.conditions.some(
        (c) => c.enabled && c.type === "noteTitleMatch",
      )
    ) {
      return getString("settings-auto-v2-meta-skip-note");
    }
    if (tpl.inputs?.attachmentFulltext) {
      return getString("settings-auto-v2-meta-needs-pdf");
    }
    return getString("settings-auto-v2-meta-metadata");
  }

  private formatExcludeSummary(): string {
    if (this.excludeIds.size === 0) {
      return getString("settings-auto-v2-exclude-empty");
    }
    const sep = getString("collection-clean-list-separator");
    const names: string[] = [];
    for (const node of this.collections) {
      if (this.excludeIds.has(node.id)) {
        const leaf = node.name || node.path;
        names.push(leaf);
      }
    }
    if (names.length === 0) {
      return getString("settings-autoscan-selected-count", {
        args: { count: this.excludeIds.size },
      });
    }
    if (names.length <= 2) return names.join(sep);
    return `${names.slice(0, 2).join(sep)} ${getString(
      "settings-auto-v2-exclude-more",
      { args: { count: names.length - 2 } },
    )}`;
  }

  private buildCardHead(
    doc: Document,
    title: string,
    collapsed: boolean,
    onToggle: () => void,
    right?: HTMLElement,
  ): HTMLElement {
    const toggleBtn = createHtmlElement(doc, "button", {
      className: "ai-v2-card__head-toggle",
      attributes: {
        type: "button",
        "aria-expanded": collapsed ? "false" : "true",
      },
      children: [
        createIcon(collapsed ? "chevron-right" : "chevron-down", {
          size: 13,
          doc,
        }),
        createHtmlElement(doc, "span", {
          className: "ai-v2-card__title",
          textContent: title,
        }),
      ],
    });
    toggleBtn.addEventListener("click", onToggle);

    return createHtmlElement(doc, "div", {
      className: "ai-v2-card__head",
      children: [toggleBtn, right || null],
    });
  }

  private renderCollectionPicker(options: {
    doc: Document;
    selected: Set<number>;
    searchValue: string;
    onSearchChange: (val: string) => void;
    onToggle: (id: number, checked: boolean) => void;
    onClear: () => void;
  }): HTMLElement {
    const { doc, selected } = options;
    const wrap = createHtmlElement(doc, "div", {
      className: "ai-v2-col-picker",
    });

    const toolbar = createHtmlElement(doc, "div", {
      className: "ai-v2-col-picker__bar",
    });

    const search = createSearchInput({
      value: options.searchValue,
      placeholder: getString(
        "settings-autoscan-search-collections-placeholder",
      ),
      doc,
      onInput: (val) => {
        options.onSearchChange(val);
        renderItems(val);
      },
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
      onClick: () => options.onClear(),
    });

    toolbar.append(search.container, countBadge, clearBtn);

    const listEl = createHtmlElement(doc, "div", {
      className: "ai-v2-col-picker__list",
    });

    const renderItems = (query: string) => {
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
        ? this.collections.filter((n) => n.path.toLowerCase().includes(q))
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
        const row = createHtmlElement(doc, "label", {
          className: "ai-autoscan-check-item",
        });
        const cb = createHtmlElement(doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = selected.has(node.id);
        cb.addEventListener("change", () =>
          options.onToggle(node.id, cb.checked),
        );
        row.append(
          cb,
          createHtmlElement(doc, "span", {
            className: "ai-autoscan-check-item__label",
            textContent: node.path,
            title: node.path,
          }),
        );
        listEl.appendChild(row);
      }
    };

    renderItems(options.searchValue);
    wrap.append(toolbar, listEl);
    return wrap;
  }

  public render(): void {
    this.loadState();
    this.renderView();
  }

  private renderView(): void {
    const doc = this.getDoc();
    this.container.textContent = "";
    this.scheduleInputs = [];

    const saveIndicator = createSaveIndicator(doc);
    this.saveIndicator = saveIndicator;

    const header = createHtmlElement(doc, "header", {
      className: "ai-page__header ai-v2-page-header",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-auto-v2-title"),
            }),
            createHtmlElement(doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-auto-v2-subtitle"),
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
      className: "ai-page__body ai-v2-page-body",
    });

    body.appendChild(this.buildScanCard(doc));
    body.appendChild(this.buildPipelineCard(doc));
    body.appendChild(this.buildScheduleCard(doc));

    const page = createHtmlElement(doc, "div", {
      className: "ai-page ai-settings-page",
      children: [header, body],
    });
    this.container.appendChild(page);
  }

  private buildScanCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    const statusLabel = createHtmlElement(doc, "span", {
      className: this.autoScanEnabled
        ? "ai-v2-scan-status is-running"
        : "ai-v2-scan-status",
      textContent: this.autoScanEnabled
        ? getString("settings-auto-v2-status-running")
        : getString("settings-auto-v2-status-off"),
    });

    const masterToggle = createToggleSwitch({
      id: "setting-autoScan",
      checked: this.autoScanEnabled,
      doc,
      onChange: (checked) => {
        this.autoScanEnabled = checked;
        setPref("autoScan", checked);
        statusLabel.classList.toggle("is-running", checked);
        statusLabel.textContent = checked
          ? getString("settings-auto-v2-status-running")
          : getString("settings-auto-v2-status-off");
        this.reloadManager();
        this.saveIndicator?.showSaved();
      },
    });

    card.appendChild(
      this.buildCardHead(
        doc,
        getString("settings-auto-v2-card-scan"),
        this.scanCollapsed,
        () => {
          this.scanCollapsed = !this.scanCollapsed;
          this.renderView();
        },
        createHtmlElement(doc, "div", {
          className: "ai-v2-scan-switch",
          children: [masterToggle, statusLabel],
        }),
      ),
    );

    if (this.scanCollapsed) return card;

    // 行 1：监听范围
    const scopeSelect = createSelect(
      "autoScanScope",
      [
        { value: "all", label: getString("settings-auto-v2-scope-all") },
        {
          value: "selected",
          label: getString("settings-auto-v2-scope-selected"),
        },
      ],
      this.scopeMode,
      (val) => {
        this.scopeMode = val === "selected" ? "selected" : "all";
        this.saveFilters();
        this.renderView();
      },
      doc,
    );
    scopeSelect.classList.add("ai-v2-control-w-180");

    const row1 = createSettingRow({
      label: getString("settings-auto-v2-scope-label"),
      description: getString("settings-auto-v2-scope-desc"),
      control: scopeSelect,
      doc,
    });
    row1.classList.add("ai-v2-card__row-divided");
    card.appendChild(row1);

    if (this.scopeMode === "selected") {
      card.appendChild(
        this.renderCollectionPicker({
          doc,
          selected: this.includeIds,
          searchValue: this.includeSearch,
          onSearchChange: (val) => {
            this.includeSearch = val;
          },
          onToggle: (id, checked) => {
            if (checked) this.includeIds.add(id);
            else this.includeIds.delete(id);
            this.saveFilters();
            this.renderView();
          },
          onClear: () => {
            this.includeIds.clear();
            this.saveFilters();
            this.renderView();
          },
        }),
      );
    }

    // 行 2：排除合集（紧凑可点击摘要，点击展开内联选择器）
    const excludeBtn = createHtmlElement(doc, "button", {
      className: `ai-v2-picker-trigger ai-v2-control-w-180${
        this.excludeIds.size === 0 ? " is-empty" : ""
      }`,
      attributes: {
        type: "button",
        "aria-expanded": this.excludePickerOpen ? "true" : "false",
      },
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-v2-picker-trigger__text",
          textContent: this.formatExcludeSummary(),
        }),
        createIcon(this.excludePickerOpen ? "chevron-down" : "chevron-right", {
          size: 13,
          doc,
        }),
      ],
    });
    excludeBtn.addEventListener("click", () => {
      this.excludePickerOpen = !this.excludePickerOpen;
      this.renderView();
    });

    const row2 = createSettingRow({
      label: getString("settings-auto-v2-exclude-label"),
      description: getString("settings-auto-v2-exclude-desc"),
      control: excludeBtn,
      doc,
    });
    row2.classList.add("ai-v2-card__row-divided");
    card.appendChild(row2);

    if (this.excludePickerOpen) {
      card.appendChild(
        this.renderCollectionPicker({
          doc,
          selected: this.excludeIds,
          searchValue: this.excludeSearch,
          onSearchChange: (val) => {
            this.excludeSearch = val;
          },
          onToggle: (id, checked) => {
            if (checked) this.excludeIds.add(id);
            else this.excludeIds.delete(id);
            this.saveFilters();
            this.renderView();
          },
          onClear: () => {
            this.excludeIds.clear();
            this.saveFilters();
            this.renderView();
          },
        }),
      );
    }

    return card;
  }

  private buildPipelineCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    const editBtn = createButton({
      label: this.pipelineEditing
        ? getString("settings-auto-v2-done-pipeline")
        : getString("settings-auto-v2-edit-pipeline"),
      variant: this.pipelineEditing ? "primary" : "secondary",
      size: "sm",
      doc,
      onClick: () => {
        this.pipelineCollapsed = false;
        this.pipelineEditing = !this.pipelineEditing;
        this.renderView();
      },
    });

    card.appendChild(
      this.buildCardHead(
        doc,
        getString("settings-auto-v2-card-pipeline"),
        this.pipelineCollapsed,
        () => {
          this.pipelineCollapsed = !this.pipelineCollapsed;
          this.renderView();
        },
        editBtn,
      ),
    );

    if (this.pipelineCollapsed) return card;

    const body = createHtmlElement(doc, "div", {
      className: "ai-v2-pipeline-body",
    });

    const enabledRows = this.rows.filter((r) => r.enabled);
    if (enabledRows.length === 0) {
      body.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-v2-pipeline-empty",
          textContent: getString("settings-auto-v2-pipeline-empty"),
        }),
      );
    } else {
      enabledRows.forEach((row, idx) => {
        const upDisabled = idx === 0;
        const downDisabled = idx === enabledRows.length - 1;

        const moveInRows = (direction: -1 | 1) => {
          const targetRow = enabledRows[idx + direction];
          if (!targetRow) return;
          const posA = this.rows.indexOf(row);
          const posB = this.rows.indexOf(targetRow);
          if (posA < 0 || posB < 0) return;
          [this.rows[posA], this.rows[posB]] = [
            this.rows[posB],
            this.rows[posA],
          ];
          this.saveOrder();
          this.renderView();
        };

        const upBtn = createButton({
          icon: "arrow-up",
          iconOnly: true,
          variant: "subtle",
          size: "sm",
          label: getString("template-move-up"),
          disabled: upDisabled,
          className: "ai-v2-pipeline-step__btn",
          doc,
          onClick: () => moveInRows(-1),
        });

        const downBtn = createButton({
          icon: "arrow-down",
          iconOnly: true,
          variant: "subtle",
          size: "sm",
          label: getString("template-move-down"),
          disabled: downDisabled,
          className: "ai-v2-pipeline-step__btn",
          doc,
          onClick: () => moveInRows(1),
        });

        const stepEl = createHtmlElement(doc, "div", {
          className: "ai-v2-pipeline-step",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-v2-pipeline-step__idx",
              textContent: String(idx + 1),
            }),
            createHtmlElement(doc, "span", {
              className: "ai-v2-pipeline-step__name",
              textContent: row.template.name,
              title: row.template.name,
            }),
            createHtmlElement(doc, "span", {
              className: "ai-v2-pipeline-step__meta",
              textContent: this.getStepSummary(row),
            }),
            upBtn,
            downBtn,
          ],
        });

        body.appendChild(stepEl);
      });
    }

    if (this.pipelineEditing) {
      const picker = createHtmlElement(doc, "div", {
        className: "ai-v2-pipeline-picker",
      });
      if (this.rows.length === 0) {
        picker.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-endpoint-models__empty",
            textContent: getString("settings-autoscan-empty-templates"),
          }),
        );
      } else {
        for (const row of this.rows) {
          const item = createHtmlElement(doc, "label", {
            className: "ai-autoscan-check-item",
          });
          const cb = createHtmlElement(doc, "input", {
            attributes: { type: "checkbox" },
          });
          cb.checked = row.enabled;
          cb.addEventListener("change", () => {
            row.enabled = cb.checked;
            if (!cb.checked) row.dependsOnTemplateIds = [];
            this.saveOrder();
            this.renderView();
          });
          const suffix = row.template.enabled
            ? ""
            : ` (${getString("template-run-dialog-disabled-tag")})`;
          item.append(
            cb,
            createHtmlElement(doc, "span", {
              className: "ai-autoscan-check-item__label",
              textContent: `${row.template.name}${suffix}`,
            }),
          );
          picker.appendChild(item);
        }
      }
      body.appendChild(picker);
    }

    card.appendChild(body);

    if (enabledRows.length >= 2) {
      const strictRow = createSettingRow({
        label: getString("settings-auto-v2-strict-deps-label"),
        description: getString("settings-auto-v2-strict-deps-desc"),
        control: createToggleSwitch({
          id: "setting-autoRunStrictDeps",
          checked: this.isStrictDependencies(),
          doc,
          onChange: (checked) => {
            this.setStrictDependencies(checked);
            this.renderView();
          },
        }),
        doc,
      });
      strictRow.classList.add("ai-v2-card__row-divided");
      card.appendChild(strictRow);
    }

    return card;
  }

  private buildScheduleCard(doc: Document): HTMLElement {
    const card = createHtmlElement(doc, "section", {
      className: "ai-v2-card",
    });

    card.appendChild(
      this.buildCardHead(
        doc,
        getString("settings-auto-v2-card-schedule"),
        this.scheduleCollapsed,
        () => {
          this.scheduleCollapsed = !this.scheduleCollapsed;
          this.renderView();
        },
      ),
    );

    if (this.scheduleCollapsed) return card;

    const makeCompactNumber = (
      id: string,
      prefKey: "batchSize" | "batchInterval" | "maxRetries",
      fallback: number,
      min: number,
      unit: string,
    ) => {
      const input = createInput(
        id,
        "number",
        String(getPref(prefKey) ?? fallback),
        String(fallback),
        doc,
      );
      input.min = String(min);
      input.step = "1";
      input.classList.add("ai-v2-unit-input__field");
      this.scheduleInputs.push({ input, prefKey, fallback, min });
      input.addEventListener("change", () => {
        const val = normalizePositiveInt(input.value, fallback, min);
        input.value = String(val);
        setPref(prefKey, String(val));
        TaskQueueManager.getInstance().reloadSettings();
        this.saveIndicator?.showSaved();
      });

      return createHtmlElement(doc, "div", {
        className: "ai-v2-unit-input ai-v2-control-w-100",
        children: [
          input,
          createHtmlElement(doc, "span", {
            className: "ai-v2-unit-input__suffix",
            textContent: unit,
          }),
        ],
      });
    };

    const batchRow = createSettingRow({
      label: getString("settings-auto-v2-batch-label"),
      description: getString("settings-auto-v2-batch-desc"),
      control: makeCompactNumber(
        "batchSize",
        "batchSize",
        1,
        1,
        getString("settings-auto-v2-batch-unit"),
      ),
      doc,
    });
    batchRow.classList.add("ai-v2-card__row-divided");

    const intervalRow = createSettingRow({
      label: getString("settings-auto-v2-interval-label"),
      description: getString("settings-auto-v2-interval-desc"),
      control: makeCompactNumber(
        "batchInterval",
        "batchInterval",
        60,
        1,
        getString("settings-auto-v2-interval-unit"),
      ),
      doc,
    });
    intervalRow.classList.add("ai-v2-card__row-divided");

    const retryRow = createSettingRow({
      label: getString("settings-auto-v2-retry-label"),
      description: getString("settings-auto-v2-retry-desc"),
      control: makeCompactNumber(
        "maxRetries",
        "maxRetries",
        3,
        0,
        getString("settings-auto-v2-retry-unit"),
      ),
      doc,
    });
    retryRow.classList.add("ai-v2-card__row-divided");

    card.append(batchRow, intervalRow, retryRow);
    return card;
  }
}
