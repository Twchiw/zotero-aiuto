import { getString } from "../../../utils/locale";
import { type CollectionNode } from "../../zoteroItemTaxonomy";
import { createButton, createSearchInput } from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

export function createPill(
  doc: Document,
  text: string,
  tone: "default" | "info" | "indigo" | "success" = "default",
  extraClass?: string,
): HTMLElement {
  const classes = ["ai-pill"];
  if (tone !== "default") {
    classes.push(`ai-pill--${tone}`);
  }
  if (extraClass) {
    classes.push(extraClass);
  }
  return createHtmlElement(doc, "span", {
    className: classes.join(" "),
    textContent: text,
  });
}

export function parseCommaList(raw: string): string[] {
  return String(raw || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface TemplateEditorContext {
  doc: Document;
  saveImmediately(): void;
  scheduleDebouncedSave(): void;
}
export function createCollectionMultiPicker(
  ctx: Pick<TemplateEditorContext, "doc" | "saveImmediately"> & {
    collectionNodes: CollectionNode[];
  },
  selectedIds: number[],
  onChange: (nextIds: number[]) => void,
  options?: {
    allowRootNull?: boolean;
    selectedNullableIds?: Array<number | null>;
    onChangeNullable?: (next: Array<number | null>) => void;
  },
): HTMLElement {
  const picker = createHtmlElement(ctx.doc, "div", {
    className: "ai-tpl-col-picker",
  });

  const isNullable = Boolean(
    options?.allowRootNull && options.onChangeNullable,
  );
  const getSelectedSet = (): Set<number | null> =>
    new Set<number | null>(
      isNullable ? options!.selectedNullableIds || [] : selectedIds,
    );

  let searchQuery = "";
  const nodeMap = new Map<number, CollectionNode>();
  for (const node of ctx.collectionNodes) {
    nodeMap.set(node.id, node);
  }

  const countPill = createPill(
    ctx.doc,
    getString("settings-templates-collection-selected-count", {
      args: { count: 0 },
    }),
    "default",
  );

  const clearBtn = createButton({
    label: getString("settings-templates-collection-clear"),
    variant: "subtle",
    size: "sm",
    doc: ctx.doc,
    onClick: () => {
      if (isNullable) {
        options!.onChangeNullable!([]);
      } else {
        onChange([]);
      }
      selectedIds = [];
      if (options?.selectedNullableIds) {
        options.selectedNullableIds = [];
      }
      ctx.saveImmediately();
      renderChips();
      renderList();
    },
  });

  const searchHandle = createSearchInput({
    placeholder: getString("settings-templates-collection-search-placeholder"),
    doc: ctx.doc,
    onInput: (val) => {
      searchQuery = val.trim().toLowerCase();
      renderList();
    },
  });

  const header = createHtmlElement(ctx.doc, "div", {
    className: "ai-tpl-col-picker__header",
    children: [
      searchHandle.container,
      createHtmlElement(ctx.doc, "div", {
        className: "ai-tpl-col-picker__meta",
        children: [countPill, clearBtn],
      }),
    ],
  });

  const chipsWrap = createHtmlElement(ctx.doc, "div", {
    className: "ai-tpl-col-chips",
  });
  const listWrap = createHtmlElement(ctx.doc, "div", {
    className: "ai-tpl-col-list",
  });

  const applyToggle = (id: number | null, checked: boolean) => {
    const next = getSelectedSet();
    if (checked) next.add(id);
    else next.delete(id);

    if (isNullable) {
      const arr = Array.from(next);
      options!.selectedNullableIds = arr;
      options!.onChangeNullable!(arr);
    } else {
      const arr = Array.from(next).filter(
        (item): item is number => typeof item === "number",
      );
      selectedIds = arr;
      onChange(arr);
    }
    ctx.saveImmediately();
    renderChips();
    renderList();
  };

  const renderChips = () => {
    const current = Array.from(getSelectedSet());
    countPill.textContent = getString(
      "settings-templates-collection-selected-count",
      { args: { count: current.length } },
    );
    countPill.className =
      current.length > 0 ? "ai-pill ai-pill--info" : "ai-pill";
    clearBtn.disabled = current.length === 0;

    chipsWrap.textContent = "";
    chipsWrap.hidden = current.length === 0;

    for (const id of current) {
      const labelText =
        id === null
          ? getString("settings-templates-root-collection")
          : nodeMap.get(id)?.path || `#${id}`;

      const removeBtn = createHtmlElement(ctx.doc, "button", {
        className: "ai-tpl-col-chip__remove",
        title: getString("settings-templates-collection-remove-chip", {
          args: { name: labelText },
        }),
        attributes: {
          type: "button",
          "aria-label": getString("settings-templates-collection-remove-chip", {
            args: { name: labelText },
          }),
        },
        children: [createIcon("x", { size: 11, strokeWidth: 2, doc: ctx.doc })],
      });
      removeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        applyToggle(id, false);
      });

      chipsWrap.appendChild(
        createHtmlElement(ctx.doc, "span", {
          className: "ai-tpl-col-chip",
          title: labelText,
          children: [
            createHtmlElement(ctx.doc, "span", {
              className: "ai-tpl-col-chip__label",
              textContent: labelText,
            }),
            removeBtn,
          ],
        }),
      );
    }
  };

  const createItemRow = (
    labelText: string,
    checked: boolean,
    onToggle: (nextChecked: boolean) => void,
  ): HTMLElement => {
    const row = createHtmlElement(ctx.doc, "label", {
      className: "ai-tpl-col-item",
      title: labelText,
    });
    const cb = createHtmlElement(ctx.doc, "input", {
      attributes: { type: "checkbox" },
    });
    cb.checked = checked;
    cb.addEventListener("change", () => onToggle(cb.checked));
    row.append(
      cb,
      createHtmlElement(ctx.doc, "span", {
        className: "ai-tpl-col-item__label",
        textContent: labelText,
      }),
    );
    return row;
  };

  const renderList = () => {
    listWrap.textContent = "";
    const current = getSelectedSet();
    let renderedCount = 0;

    if (isNullable) {
      const rootLabel = getString("settings-templates-root-collection");
      if (!searchQuery || rootLabel.toLowerCase().includes(searchQuery)) {
        renderedCount += 1;
        listWrap.appendChild(
          createItemRow(rootLabel, current.has(null), (checked) =>
            applyToggle(null, checked),
          ),
        );
      }
    }

    if (ctx.collectionNodes.length === 0) {
      if (renderedCount === 0) {
        listWrap.appendChild(
          createHtmlElement(ctx.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-no-collections"),
          }),
        );
      }
      return;
    }

    for (const node of ctx.collectionNodes) {
      if (searchQuery && !node.path.toLowerCase().includes(searchQuery)) {
        continue;
      }
      renderedCount += 1;
      listWrap.appendChild(
        createItemRow(node.path, current.has(node.id), (checked) =>
          applyToggle(node.id, checked),
        ),
      );
    }

    if (renderedCount === 0) {
      listWrap.appendChild(
        createHtmlElement(ctx.doc, "div", {
          className: "ai-tpl-col-empty",
          textContent: getString("settings-templates-collection-no-match"),
        }),
      );
    }
  };

  picker.append(header, chipsWrap, listWrap);
  renderChips();
  renderList();
  return picker;
}
