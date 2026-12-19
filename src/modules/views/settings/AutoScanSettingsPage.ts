/**
 * 自动扫描与编排设置页
 *
 * - 自动扫描总开关（变更后立即调用 AutoScanManager.getInstance().reload()）
 * - 监听合集白名单 / 排除合集黑名单（基于 listLibraryCollections 层级路径）
 * - 全局有序自动模板清单（勾选启用、上下排序、配置严格前置依赖 dependsOnTemplateIds）
 */

import { getString } from "../../../utils/locale";
import { getPref, setPref } from "../../../utils/prefs";
import { AutoScanManager } from "../../autoScanManager";
import { TemplateStore } from "../../templates/templateStore";
import type {
  AutoRunTemplateEntry,
  ProcessingTemplate,
} from "../../templates/types";
import {
  listLibraryCollections,
  type CollectionNode,
} from "../../zoteroItemTaxonomy";
import { createCard, createNotice, createStyledButton } from "../ui/components";

const HTML_NS = "http://www.w3.org/1999/xhtml";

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

export class AutoScanSettingsPage {
  private container: HTMLElement;
  private readonly doc: Document;
  private includeIds = new Set<number>();
  private excludeIds = new Set<number>();
  private rows: DraftAutoRunRow[] = [];
  private autoScanEnabled = false;
  private collections: CollectionNode[] = [];

  constructor(container: HTMLElement) {
    this.container = container;
    this.doc = container.ownerDocument || Zotero.getMainWindow().document;
  }

  private el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    styles?: Partial<CSSStyleDeclaration>,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = this.doc.createElementNS(
      HTML_NS,
      tag,
    ) as HTMLElementTagNameMap[K];
    if (styles) Object.assign(node.style, styles);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  private loadState(): void {
    this.autoScanEnabled = Boolean(getPref("autoScan"));
    this.collections = getAllCollections();
    this.includeIds = new Set(TemplateStore.getAutoScanIncludeCollections());
    this.excludeIds = new Set(TemplateStore.getAutoScanExcludeCollections());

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
  }

  private saveFilters(): void {
    TemplateStore.saveAutoScanIncludeCollections(Array.from(this.includeIds));
    TemplateStore.saveAutoScanExcludeCollections(Array.from(this.excludeIds));
  }

  private showToast(text: string): void {
    new ztoolkit.ProgressWindow(getString("settings-autoscan-title"), {
      closeOnClick: true,
      closeTime: 2200,
    })
      .createLine({ text, type: "success" })
      .show();
  }

  private createCheckboxRow(
    label: string,
    checked: boolean,
    onChange: (checked: boolean) => void,
    desc?: string,
  ): HTMLElement {
    const wrap = this.el("label", {
      display: "flex",
      alignItems: "flex-start",
      gap: "8px",
      cursor: "pointer",
      fontSize: "13px",
      color: "var(--ai-text)",
    });
    const cb = this.el("input") as HTMLInputElement;
    cb.type = "checkbox";
    cb.checked = checked;
    Object.assign(cb.style, {
      marginTop: "2px",
      width: "16px",
      height: "16px",
      cursor: "pointer",
      flexShrink: "0",
    });
    cb.addEventListener("change", () => onChange(cb.checked));
    const textWrap = this.el("div");
    textWrap.appendChild(this.el("div", { fontWeight: "500" }, label));
    if (desc) {
      textWrap.appendChild(
        this.el(
          "div",
          {
            fontSize: "12px",
            color: "var(--ai-text-muted)",
            marginTop: "2px",
          },
          desc,
        ),
      );
    }
    wrap.appendChild(cb);
    wrap.appendChild(textWrap);
    return wrap;
  }

  private createOrderBtn(
    text: string,
    title: string,
    disabled: boolean,
    onClick: () => void,
  ): HTMLButtonElement {
    const btn = this.el("button", {
      width: "28px",
      height: "28px",
      border: "1px solid #59c0bc",
      borderRadius: "4px",
      background: disabled ? "rgba(128,128,128,0.08)" : "transparent",
      color: disabled ? "var(--ai-text-muted)" : "#59c0bc",
      cursor: disabled ? "default" : "pointer",
      fontSize: "13px",
      lineHeight: "1",
      padding: "0",
    }) as HTMLButtonElement;
    btn.type = "button";
    btn.textContent = text;
    btn.title = title;
    btn.disabled = disabled;
    btn.addEventListener("click", () => {
      if (!disabled) onClick();
    });
    return btn;
  }

  private renderCollectionPicker(
    selected: Set<number>,
    onToggle: (id: number, checked: boolean) => void,
    emptyHint: string,
  ): HTMLElement {
    const wrap = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      maxHeight: "190px",
      overflowY: "auto",
      border: "1px solid var(--ai-border)",
      borderRadius: "6px",
      padding: "10px",
      background: "var(--ai-bg)",
    });

    if (this.collections.length === 0) {
      wrap.appendChild(
        this.el(
          "div",
          { fontSize: "12px", color: "var(--ai-text-muted)" },
          getString("settings-templates-no-collections"),
        ),
      );
      return wrap;
    }

    wrap.appendChild(
      this.el(
        "div",
        {
          fontSize: "11.5px",
          color: "var(--ai-text-muted)",
          marginBottom: "4px",
        },
        emptyHint,
      ),
    );

    for (const node of this.collections) {
      wrap.appendChild(
        this.createCheckboxRow(node.path, selected.has(node.id), (checked) => {
          onToggle(node.id, checked);
        }),
      );
    }

    return wrap;
  }

  public render(): void {
    this.loadState();
    this.renderView();
  }

  private renderView(): void {
    this.container.innerHTML = "";

    const wrapper = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "16px",
      maxWidth: "860px",
    });

    wrapper.appendChild(
      this.el(
        "h2",
        {
          color: "#59c0bc",
          margin: "0 0 4px 0",
          fontSize: "20px",
          borderBottom: "2px solid #59c0bc",
          paddingBottom: "10px",
        },
        getString("settings-autoscan-title"),
      ),
    );

    wrapper.appendChild(
      createNotice(getString("settings-autoscan-description"), "info"),
    );

    // 1. 总开关
    const masterBody = this.createCheckboxRow(
      getString("settings-ui-auto-scan"),
      this.autoScanEnabled,
      (checked) => {
        this.autoScanEnabled = checked;
        setPref("autoScan", checked);
        AutoScanManager.getInstance().reload();
        this.showToast(getString("settings-autoscan-saved"));
      },
      getString("settings-ui-auto-scan-help"),
    );
    wrapper.appendChild(
      createCard(
        "generic",
        getString("settings-autoscan-section-master"),
        masterBody,
      ),
    );

    // 2. 合集白名单 / 黑名单
    const filtersBody = this.el("div", {
      display: "grid",
      gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))",
      gap: "14px",
    });

    const includeCol = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    });
    includeCol.appendChild(
      this.el(
        "div",
        { fontSize: "13px", fontWeight: "600", color: "var(--ai-text)" },
        getString("settings-autoscan-include-collections"),
      ),
    );
    includeCol.appendChild(
      this.renderCollectionPicker(
        this.includeIds,
        (id, checked) => {
          if (checked) this.includeIds.add(id);
          else this.includeIds.delete(id);
          this.saveFilters();
        },
        getString("settings-autoscan-include-hint"),
      ),
    );

    const excludeCol = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    });
    excludeCol.appendChild(
      this.el(
        "div",
        { fontSize: "13px", fontWeight: "600", color: "var(--ai-text)" },
        getString("settings-autoscan-exclude-collections"),
      ),
    );
    excludeCol.appendChild(
      this.renderCollectionPicker(
        this.excludeIds,
        (id, checked) => {
          if (checked) this.excludeIds.add(id);
          else this.excludeIds.delete(id);
          this.saveFilters();
        },
        getString("settings-autoscan-exclude-hint"),
      ),
    );

    filtersBody.appendChild(includeCol);
    filtersBody.appendChild(excludeCol);
    wrapper.appendChild(
      createCard(
        "generic",
        getString("settings-autoscan-section-collections"),
        filtersBody,
      ),
    );

    // 3. 全局有序自动模板清单
    const orderBody = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "10px",
    });
    orderBody.appendChild(
      this.el(
        "div",
        { fontSize: "12.5px", color: "var(--ai-text-muted)" },
        getString("settings-autoscan-order-desc"),
      ),
    );

    this.rows.forEach((row, index) => {
      const card = this.el("div", {
        border: row.enabled
          ? "1px solid rgba(89,192,188,0.65)"
          : "1px solid var(--ai-border)",
        borderRadius: "6px",
        padding: "10px 12px",
        background: row.enabled ? "rgba(89,192,188,0.06)" : "var(--ai-bg)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      });

      const topRow = this.el("div", {
        display: "grid",
        gridTemplateColumns: "auto 1fr auto",
        gap: "10px",
        alignItems: "center",
      });

      const badge = this.el(
        "span",
        {
          fontSize: "11px",
          fontWeight: "700",
          color: "#59c0bc",
          minWidth: "24px",
        },
        `#${index + 1}`,
      );

      const labelWrap = this.el("div");
      const titleSuffix = row.template.enabled
        ? ""
        : ` (${getString("template-run-dialog-disabled-tag")})`;
      labelWrap.appendChild(
        this.createCheckboxRow(
          `${row.template.name}${titleSuffix}`,
          row.enabled,
          (checked) => {
            row.enabled = checked;
            this.saveOrder();
            this.renderView();
          },
          row.template.inputs.attachmentFulltext
            ? getString("settings-autoscan-requires-attachment")
            : getString("settings-autoscan-metadata-only"),
        ),
      );

      const controls = this.el("div", { display: "flex", gap: "6px" });
      controls.appendChild(
        this.createOrderBtn(
          "↑",
          getString("template-move-up"),
          index === 0,
          () => {
            [this.rows[index - 1], this.rows[index]] = [
              this.rows[index],
              this.rows[index - 1],
            ];
            this.saveOrder();
            this.renderView();
          },
        ),
      );
      controls.appendChild(
        this.createOrderBtn(
          "↓",
          getString("template-move-down"),
          index === this.rows.length - 1,
          () => {
            [this.rows[index], this.rows[index + 1]] = [
              this.rows[index + 1],
              this.rows[index],
            ];
            this.saveOrder();
            this.renderView();
          },
        ),
      );

      topRow.appendChild(badge);
      topRow.appendChild(labelWrap);
      topRow.appendChild(controls);
      card.appendChild(topRow);

      // 仅展示排在其前面的模板作为可选严格前置依赖
      if (index > 0) {
        const depWrap = this.el("div", {
          paddingLeft: "34px",
          display: "flex",
          flexDirection: "column",
          gap: "4px",
        });
        depWrap.appendChild(
          this.el(
            "div",
            { fontSize: "11.5px", color: "var(--ai-text-muted)" },
            getString("settings-autoscan-depends-label"),
          ),
        );
        const depRow = this.el("div", {
          display: "flex",
          flexWrap: "wrap",
          gap: "12px",
        });
        for (const earlier of this.rows.slice(0, index)) {
          const depId = earlier.template.id;
          depRow.appendChild(
            this.createCheckboxRow(
              earlier.template.name,
              row.dependsOnTemplateIds.includes(depId),
              (checked) => {
                const next = new Set(row.dependsOnTemplateIds);
                if (checked) next.add(depId);
                else next.delete(depId);
                row.dependsOnTemplateIds = Array.from(next);
                this.saveOrder();
              },
            ),
          );
        }
        depWrap.appendChild(depRow);
        card.appendChild(depWrap);
      }

      orderBody.appendChild(card);
    });

    const saveBtn = createStyledButton(
      getString("settings-autoscan-save-btn"),
      "#4caf50",
      "small",
    );
    saveBtn.style.alignSelf = "flex-start";
    saveBtn.addEventListener("click", () => {
      this.saveFilters();
      this.saveOrder();
      AutoScanManager.getInstance().reload();
      this.showToast(getString("settings-autoscan-saved"));
    });
    orderBody.appendChild(saveBtn);

    wrapper.appendChild(
      createCard(
        "generic",
        getString("settings-autoscan-section-order"),
        orderBody,
      ),
    );

    this.container.appendChild(wrapper);
  }
}
