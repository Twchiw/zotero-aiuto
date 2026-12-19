/**
 * 组合 / 强制运行模板弹窗
 *
 * 允许用户临时多选模板、上下调整串联顺序、勾选“忽略跳过规则强制重跑”，
 * 确认后对选定条目调用 TaskQueueManager.addTemplatePipeline 批量入队。
 */

import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import { TaskQueueManager } from "../taskQueue";
import { TemplateStore } from "../templates/templateStore";
import type { ProcessingTemplate } from "../templates/types";
import { MainWindow } from "./MainWindow";
import { createNotice, createStyledButton } from "./ui/components";

const HTML_NS = "http://www.w3.org/1999/xhtml";

export interface TemplateRunDialogOptions {
  items: Zotero.Item[];
  onEnqueued?: (count: number) => void;
}

interface DraftRow {
  template: ProcessingTemplate;
  selected: boolean;
}

export function openTemplateRunDialog(options: TemplateRunDialogOptions): void {
  const { items, onEnqueued } = options;
  if (!items || items.length === 0) {
    new ztoolkit.ProgressWindow("zotero-aiuto", {
      closeOnClick: true,
      closeTime: 3000,
    })
      .createLine({
        text: getString("template-run-dialog-no-items"),
        type: "error",
      })
      .show();
    return;
  }

  const allTemplates = TemplateStore.listTemplates();
  const autoOrderIds = TemplateStore.getAutoRunTemplateOrder().map(
    (entry) => entry.templateId,
  );
  const autoOrderRank = new Map<string, number>();
  autoOrderIds.forEach((id, idx) => autoOrderRank.set(id, idx));

  const sortedTemplates = [...allTemplates].sort((a, b) => {
    const rankA = autoOrderRank.has(a.id) ? autoOrderRank.get(a.id)! : 9999;
    const rankB = autoOrderRank.has(b.id) ? autoOrderRank.get(b.id)! : 9999;
    if (rankA !== rankB) return rankA - rankB;
    return Number(b.enabled) - Number(a.enabled);
  });

  const rows: DraftRow[] = sortedTemplates.map((template) => ({
    template,
    selected: template.enabled,
  }));

  const doc = Zotero.getMainWindow().document;
  const overlay = doc.createElementNS(HTML_NS, "div") as HTMLElement;
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    background: "rgba(0, 0, 0, 0.42)",
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    zIndex: "2147483647",
  });

  const panel = doc.createElementNS(HTML_NS, "div") as HTMLElement;
  Object.assign(panel.style, {
    width: "560px",
    maxWidth: "92vw",
    maxHeight: "84vh",
    display: "flex",
    flexDirection: "column",
    borderRadius: "10px",
    background: "var(--ai-surface, #fff)",
    color: "var(--ai-text, #222)",
    boxShadow: "0 16px 42px rgba(0, 0, 0, 0.28)",
    border: "1px solid var(--ai-border, rgba(128,128,128,0.24))",
    padding: "20px",
    gap: "12px",
    boxSizing: "border-box",
  });
  overlay.appendChild(panel);

  const heading = doc.createElementNS(HTML_NS, "div") as HTMLElement;
  heading.textContent = getString("template-run-dialog-title", {
    args: { count: items.length },
  });
  Object.assign(heading.style, {
    fontSize: "17px",
    fontWeight: "700",
    color: "var(--ai-text, #222)",
    borderBottom: "2px solid #59c0bc",
    paddingBottom: "8px",
  });
  panel.appendChild(heading);

  const notice = createNotice(getString("template-run-dialog-desc"), "info");
  notice.style.marginBottom = "0";
  notice.style.fontSize = "12.5px";
  panel.appendChild(notice);

  const listWrap = doc.createElementNS(HTML_NS, "div") as HTMLElement;
  Object.assign(listWrap.style, {
    flex: "1",
    minHeight: "140px",
    maxHeight: "360px",
    overflowY: "auto",
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    paddingRight: "2px",
  });
  panel.appendChild(listWrap);

  const makeOrderBtn = (
    label: string,
    title: string,
    disabled: boolean,
    onClick: () => void,
  ): HTMLButtonElement => {
    const btn = doc.createElementNS(HTML_NS, "button") as HTMLButtonElement;
    btn.type = "button";
    btn.textContent = label;
    btn.title = title;
    btn.disabled = disabled;
    Object.assign(btn.style, {
      width: "28px",
      height: "28px",
      border: "1px solid #59c0bc",
      borderRadius: "4px",
      background: disabled ? "rgba(128,128,128,0.08)" : "transparent",
      color: disabled ? "var(--ai-text-muted, #888)" : "#59c0bc",
      cursor: disabled ? "default" : "pointer",
      fontSize: "13px",
      lineHeight: "1",
      padding: "0",
    });
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!disabled) onClick();
    });
    return btn;
  };

  let confirmBtn: HTMLButtonElement | null = null;
  const updateConfirmState = () => {
    if (!confirmBtn) return;
    const selectedCount = rows.filter((row) => row.selected).length;
    confirmBtn.disabled = selectedCount === 0;
    confirmBtn.style.opacity = selectedCount === 0 ? "0.5" : "1";
    confirmBtn.style.cursor = selectedCount === 0 ? "not-allowed" : "pointer";
  };

  const renderRows = () => {
    listWrap.innerHTML = "";
    rows.forEach((row, index) => {
      const rowEl = doc.createElementNS(HTML_NS, "div") as HTMLElement;
      Object.assign(rowEl.style, {
        display: "grid",
        gridTemplateColumns: "auto auto 1fr auto",
        gap: "10px",
        alignItems: "center",
        padding: "9px 12px",
        borderRadius: "6px",
        border: row.selected
          ? "1px solid rgba(89, 192, 188, 0.72)"
          : "1px solid var(--ai-border, rgba(128,128,128,0.22))",
        background: row.selected
          ? "rgba(89, 192, 188, 0.08)"
          : "var(--ai-bg, transparent)",
      });

      const orderBadge = doc.createElementNS(HTML_NS, "span") as HTMLElement;
      orderBadge.textContent = `#${index + 1}`;
      Object.assign(orderBadge.style, {
        fontSize: "11px",
        fontWeight: "700",
        color: "#59c0bc",
        minWidth: "24px",
      });

      const checkbox = doc.createElementNS(
        HTML_NS,
        "input",
      ) as HTMLInputElement;
      checkbox.type = "checkbox";
      checkbox.checked = row.selected;
      Object.assign(checkbox.style, {
        width: "16px",
        height: "16px",
        cursor: "pointer",
      });
      checkbox.addEventListener("change", () => {
        row.selected = checkbox.checked;
        renderRows();
        updateConfirmState();
      });

      const meta = doc.createElementNS(HTML_NS, "div") as HTMLElement;
      Object.assign(meta.style, { minWidth: "0" });

      const nameRow = doc.createElementNS(HTML_NS, "div") as HTMLElement;
      nameRow.textContent = row.template.name;
      Object.assign(nameRow.style, {
        fontSize: "13.5px",
        fontWeight: "600",
        color: "var(--ai-text, #222)",
        overflow: "hidden",
        textOverflow: "ellipsis",
        whiteSpace: "nowrap",
      });
      if (!row.template.enabled) {
        const disabledTag = doc.createElementNS(HTML_NS, "span") as HTMLElement;
        disabledTag.textContent = ` (${getString("template-run-dialog-disabled-tag")})`;
        Object.assign(disabledTag.style, {
          fontSize: "11.5px",
          fontWeight: "400",
          color: "var(--ai-text-muted, #888)",
        });
        nameRow.appendChild(disabledTag);
      }
      meta.appendChild(nameRow);

      if (row.template.description) {
        const desc = doc.createElementNS(HTML_NS, "div") as HTMLElement;
        desc.textContent = row.template.description;
        Object.assign(desc.style, {
          fontSize: "11.5px",
          color: "var(--ai-text-muted, #666)",
          marginTop: "2px",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        });
        meta.appendChild(desc);
      }

      const controls = doc.createElementNS(HTML_NS, "div") as HTMLElement;
      Object.assign(controls.style, { display: "flex", gap: "6px" });
      controls.appendChild(
        makeOrderBtn("↑", getString("template-move-up"), index === 0, () => {
          [rows[index - 1], rows[index]] = [rows[index], rows[index - 1]];
          renderRows();
        }),
      );
      controls.appendChild(
        makeOrderBtn(
          "↓",
          getString("template-move-down"),
          index === rows.length - 1,
          () => {
            [rows[index], rows[index + 1]] = [rows[index + 1], rows[index]];
            renderRows();
          },
        ),
      );

      rowEl.appendChild(orderBadge);
      rowEl.appendChild(checkbox);
      rowEl.appendChild(meta);
      rowEl.appendChild(controls);
      listWrap.appendChild(rowEl);
    });
  };

  renderRows();

  const forceLabel = doc.createElementNS(HTML_NS, "label") as HTMLLabelElement;
  Object.assign(forceLabel.style, {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    fontSize: "13px",
    cursor: "pointer",
    padding: "8px 10px",
    borderRadius: "6px",
    background: "rgba(255, 152, 0, 0.08)",
    border: "1px solid rgba(255, 152, 0, 0.3)",
  });
  const forceCheckbox = doc.createElementNS(
    HTML_NS,
    "input",
  ) as HTMLInputElement;
  forceCheckbox.type = "checkbox";
  Object.assign(forceCheckbox.style, {
    width: "16px",
    height: "16px",
    cursor: "pointer",
  });
  const forceText = doc.createElementNS(HTML_NS, "span") as HTMLElement;
  forceText.textContent = getString("template-run-dialog-force-overwrite");
  forceLabel.appendChild(forceCheckbox);
  forceLabel.appendChild(forceText);
  panel.appendChild(forceLabel);

  const actions = doc.createElementNS(HTML_NS, "div") as HTMLElement;
  Object.assign(actions.style, {
    display: "flex",
    justifyContent: "flex-end",
    gap: "10px",
    borderTop: "1px solid var(--ai-border, rgba(128,128,128,0.2))",
    paddingTop: "12px",
  });

  const cancelBtn = createStyledButton(
    getString("dialog-button-cancel"),
    "#8a8f98",
    "small",
  );
  confirmBtn = createStyledButton(
    getString("template-run-dialog-confirm"),
    "#59c0bc",
    "small",
  );
  actions.appendChild(cancelBtn);
  actions.appendChild(confirmBtn);
  panel.appendChild(actions);

  const close = () => overlay.remove();
  cancelBtn.addEventListener("click", close);
  overlay.addEventListener("click", (event) => {
    if (event.target === overlay) close();
  });

  confirmBtn.addEventListener("click", () => {
    const selectedEntries = rows
      .filter((row) => row.selected)
      .map((row) => ({ templateId: row.template.id }));
    if (selectedEntries.length === 0) return;

    const forceOverwrite = forceCheckbox.checked;
    close();
    void (async () => {
      try {
        const manager = TaskQueueManager.getInstance();
        const priority = items.length === 1;
        let totalEnqueued = 0;
        for (const item of items) {
          if (!item.isRegularItem()) continue;
          const ids = await manager.addTemplatePipeline(item, selectedEntries, {
            priority,
            forceOverwrite,
            source: "manual",
          });
          totalEnqueued += ids.length;
        }

        if (getPref("openTaskPanelOnSummon") === true) {
          await MainWindow.getInstance().open("tasks");
        }

        new ztoolkit.ProgressWindow("zotero-aiuto", {
          closeOnClick: true,
          closeTime: 3500,
        })
          .createLine({
            text: getString("template-run-dialog-enqueued", {
              args: { count: totalEnqueued, items: items.length },
            }),
            type: totalEnqueued > 0 ? "success" : "default",
          })
          .show();
        onEnqueued?.(totalEnqueued);
      } catch (error: any) {
        ztoolkit.log("[zotero-aiuto] 组合运行入队失败:", error);
        new ztoolkit.ProgressWindow("zotero-aiuto", {
          closeOnClick: true,
          closeTime: 5000,
        })
          .createLine({
            text: getString("queue-add-failed", {
              args: { error: error?.message || String(error) },
            }),
            type: "error",
          })
          .show();
      }
    })();
  });

  updateConfirmState();
  const host = doc.body || doc.documentElement;
  host?.appendChild(overlay);
}
