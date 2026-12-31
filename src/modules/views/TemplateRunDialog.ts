/**
 * 组合 / 强制运行模板弹窗
 *
 * 允许用户临时多选模板、上下调整串联顺序、勾选“忽略跳过规则强制重跑”，
 * 确认后对选定条目调用 TaskQueueManager.addTemplatePipeline 批量入队。
 */

import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import { LLMEndpointManager } from "../llmEndpointManager";
import { TaskQueueManager } from "../taskQueue";
import { TemplateStore } from "../templates/templateStore";
import type { ProcessingTemplate } from "../templates/types";
import { MainWindow } from "./MainWindow";
import { confirmMarkdownBatch } from "./MarkdownBatchPreflight";
import {
  createButton,
  createNotice,
  createToggleSwitch,
  openModalSheet,
} from "./ui/components";
import { createIcon } from "./ui/icons";
import { createHtmlElement } from "./ui/theme";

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

  const doc =
    Zotero.getActiveZoteroPane()?.ownerDocument ||
    Zotero.getMainWindow().document;
  const body = createHtmlElement(doc, "div", { className: "ai-run-dialog" });

  const notice = createNotice(
    getString("template-run-dialog-desc"),
    "info",
    doc,
  );
  body.appendChild(notice);

  // Toolbar: selected count badge + Select All / Deselect All
  const selectedBadge = createHtmlElement(doc, "span", {
    className: "ai-run-dialog__badge",
  });
  const selectAllBtn = createButton({
    label: getString("template-run-dialog-select-all"),
    variant: "subtle",
    size: "sm",
    doc,
    onClick: () => {
      rows.forEach((row) => {
        row.selected = true;
      });
      syncAllRowStates();
    },
  });
  const deselectAllBtn = createButton({
    label: getString("template-run-dialog-deselect-all"),
    variant: "subtle",
    size: "sm",
    doc,
    onClick: () => {
      rows.forEach((row) => {
        row.selected = false;
      });
      syncAllRowStates();
    },
  });
  const toolbar = createHtmlElement(doc, "div", {
    className: "ai-run-dialog__toolbar",
    children: [
      selectedBadge,
      createHtmlElement(doc, "div", {
        className: "ai-run-dialog__toolbar-actions",
        children: [selectAllBtn, deselectAllBtn],
      }),
    ],
  });
  body.appendChild(toolbar);

  const listWrap = createHtmlElement(doc, "div", {
    className: "ai-run-dialog__list",
  });
  body.appendChild(listWrap);

  const forceToggle = createToggleSwitch({
    checked: false,
    doc,
  });
  const forceRow = createHtmlElement(doc, "div", {
    className: "ai-run-dialog__force",
    children: [
      createHtmlElement(doc, "span", {
        className: "ai-run-dialog__force-label",
        children: [
          createIcon("alert-triangle", { size: 15, doc }),
          createHtmlElement(doc, "span", {
            textContent: getString("template-run-dialog-force-overwrite"),
          }),
        ],
      }),
      forceToggle,
    ],
  });
  body.appendChild(forceRow);

  const cancelBtn = createButton({
    label: getString("dialog-button-cancel"),
    variant: "secondary",
    size: "md",
    doc,
  });
  const confirmBtn = createButton({
    label: getString("template-run-dialog-confirm"),
    variant: "primary",
    size: "md",
    icon: "play",
    doc,
  });

  // In-place DOM refs keyed by template ID to avoid losing scroll position or focus
  const rowRefs = new Map<
    string,
    {
      el: HTMLElement;
      orderBadge: HTMLElement;
      checkbox: HTMLInputElement;
      upBtn: HTMLButtonElement;
      downBtn: HTMLButtonElement;
    }
  >();

  const updateToolbarAndConfirm = () => {
    const selectedCount = rows.filter((row) => row.selected).length;
    const total = rows.length;
    selectedBadge.textContent = getString(
      "template-run-dialog-selected-count",
      {
        args: { count: selectedCount, total },
      },
    );
    selectAllBtn.disabled = total === 0 || selectedCount === total;
    deselectAllBtn.disabled = total === 0 || selectedCount === 0;
    confirmBtn.disabled = selectedCount === 0;
  };

  const syncAllRowStates = () => {
    const scrollTop = listWrap.scrollTop;
    rows.forEach((row, index) => {
      const ref = rowRefs.get(row.template.id);
      if (!ref) return;
      ref.el.classList.toggle("is-selected", row.selected);
      ref.orderBadge.textContent = `#${index + 1}`;
      ref.checkbox.checked = row.selected;
      ref.upBtn.disabled = index === 0;
      ref.downBtn.disabled = index === rows.length - 1;
      listWrap.appendChild(ref.el);
    });
    listWrap.scrollTop = scrollTop;
    updateToolbarAndConfirm();
  };

  const buildRows = () => {
    listWrap.textContent = "";
    rowRefs.clear();

    if (rows.length === 0) {
      listWrap.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-run-dialog__empty",
          textContent: getString("template-run-dialog-empty"),
        }),
      );
      updateToolbarAndConfirm();
      return;
    }

    rows.forEach((row) => {
      const orderBadge = createHtmlElement(doc, "span", {
        className: "ai-run-dialog__order",
      });

      const checkbox = createHtmlElement(doc, "input", {
        className: "ai-run-dialog__checkbox",
        attributes: { type: "checkbox" },
      });
      checkbox.checked = row.selected;
      checkbox.addEventListener("change", () => {
        row.selected = checkbox.checked;
        const ref = rowRefs.get(row.template.id);
        ref?.el.classList.toggle("is-selected", row.selected);
        updateToolbarAndConfirm();
      });

      const titleChildren: Array<Node> = [
        createHtmlElement(doc, "span", {
          className: "ai-run-dialog__name",
          textContent: row.template.name,
        }),
      ];

      if (!row.template.enabled) {
        titleChildren.push(
          createHtmlElement(doc, "span", {
            className: "ai-run-dialog__badge ai-run-dialog__badge--muted",
            textContent: getString("template-run-dialog-disabled-tag"),
          }),
        );
      }

      titleChildren.push(
        createHtmlElement(doc, "span", {
          className: "ai-run-dialog__badge ai-run-dialog__badge--steps",
          textContent: getString("template-run-dialog-step-count", {
            args: { count: row.template.steps.length },
          }),
        }),
      );

      const meta = createHtmlElement(doc, "div", {
        className: "ai-run-dialog__meta",
        children: [
          createHtmlElement(doc, "div", {
            className: "ai-run-dialog__title-row",
            children: titleChildren,
          }),
          row.template.description
            ? createHtmlElement(doc, "div", {
                className: "ai-run-dialog__desc",
                textContent: row.template.description,
              })
            : null,
        ],
      });

      const upBtn = createButton({
        icon: "arrow-up",
        iconOnly: true,
        variant: "secondary",
        size: "sm",
        label: getString("template-move-up"),
        doc,
        onClick: (ev) => {
          ev.stopPropagation();
          const idx = rows.indexOf(row);
          if (idx <= 0) return;
          [rows[idx - 1], rows[idx]] = [rows[idx], rows[idx - 1]];
          syncAllRowStates();
        },
      });
      const downBtn = createButton({
        icon: "arrow-down",
        iconOnly: true,
        variant: "secondary",
        size: "sm",
        label: getString("template-move-down"),
        doc,
        onClick: (ev) => {
          ev.stopPropagation();
          const idx = rows.indexOf(row);
          if (idx < 0 || idx >= rows.length - 1) return;
          [rows[idx], rows[idx + 1]] = [rows[idx + 1], rows[idx]];
          syncAllRowStates();
        },
      });

      const controls = createHtmlElement(doc, "div", {
        className: "ai-run-dialog__controls",
        children: [upBtn, downBtn],
      });

      const rowEl = createHtmlElement(doc, "div", {
        className: "ai-run-dialog__row",
        children: [orderBadge, checkbox, meta, controls],
      });
      rowEl.addEventListener("click", (ev) => {
        const clicked = ev.target as HTMLElement | null;
        if (clicked?.closest?.("button, input")) return;
        row.selected = !row.selected;
        checkbox.checked = row.selected;
        rowEl.classList.toggle("is-selected", row.selected);
        updateToolbarAndConfirm();
      });

      rowRefs.set(row.template.id, {
        el: rowEl,
        orderBadge,
        checkbox,
        upBtn,
        downBtn,
      });
    });

    syncAllRowStates();
  };

  buildRows();

  const hasUsableEndpointsForTemplates = (
    templates: ProcessingTemplate[],
  ): boolean => {
    let globalReady: boolean | null = null;
    const isGlobalReady = (): boolean => {
      if (globalReady !== null) return globalReady;
      const enabled = LLMEndpointManager.getEnabledEndpoints();
      const usable = enabled.some((ep) =>
        LLMEndpointManager.isEndpointUsable(ep),
      );
      globalReady = usable;
      return usable;
    };

    for (const tpl of templates) {
      if (tpl.endpointId?.trim()) {
        const bound = LLMEndpointManager.getEndpoint(tpl.endpointId.trim());
        if (!bound || !LLMEndpointManager.isEndpointUsable(bound)) {
          return false;
        }
      } else if (!isGlobalReady()) {
        return false;
      }
    }
    return true;
  };

  let submitted = false;
  let isClosed = false;
  const submit = () => {
    if (submitted || isClosed) return;
    const selectedTemplates = rows
      .filter((row) => row.selected)
      .map((row) => row.template);
    const selectedEntries = selectedTemplates.map((tpl) => ({
      templateId: tpl.id,
    }));
    if (selectedEntries.length === 0) return;

    if (!hasUsableEndpointsForTemplates(selectedTemplates)) {
      new ztoolkit.ProgressWindow("zotero-aiuto", {
        closeOnClick: true,
        closeTime: 5000,
      })
        .createLine({
          text: getString("template-run-dialog-no-usable-endpoint"),
          type: "error",
        })
        .show();
      return;
    }

    submitted = true;
    const forceOverwrite = forceToggle.getChecked();
    void (async () => {
      try {
        const regularItems = items.filter((item) => item.isRegularItem());
        if (
          !(await confirmMarkdownBatch(doc, regularItems, selectedTemplates)) ||
          isClosed
        ) {
          submitted = false;
          return;
        }
        sheet.close();
        const manager = TaskQueueManager.getInstance();
        const priority = items.length === 1;
        let totalEnqueued = 0;
        for (const item of regularItems) {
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
        submitted = false;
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
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (isClosed || submitted) return;
    if (event.key !== "Enter" || event.isComposing) return;
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
      return;
    }
    const target = event.target as HTMLElement | null;
    const tagName = (target?.localName || target?.tagName || "").toLowerCase();
    if (tagName === "button" || tagName === "input" || tagName === "textarea") {
      return;
    }
    if (!confirmBtn.disabled) {
      event.preventDefault();
      submit();
    }
  };

  const sheet = openModalSheet({
    title: getString("template-run-dialog-title", {
      args: { count: items.length },
    }),
    body,
    footer: [cancelBtn, confirmBtn],
    width: "580px",
    doc,
    onClose: () => {
      isClosed = true;
      doc.removeEventListener("keydown", onKeyDown, true);
    },
  });

  doc.addEventListener("keydown", onKeyDown, true);
  cancelBtn.addEventListener("click", () => sheet.close());
  confirmBtn.addEventListener("click", submit);
}
