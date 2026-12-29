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
    placeholder?: string;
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
  const summary = options?.placeholder
    ? createHtmlElement(ctx.doc, "div", { className: "ai-taxonomy-summary" })
    : null;
  const listWrap = createHtmlElement(ctx.doc, "div", {
    className: "ai-tpl-col-list",
  });

  const applyToggle = (
    id: number | null,
    checked: boolean,
    fromList = false,
  ) => {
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
    if (!fromList && (!summary || listWrap.firstChild)) renderList();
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

    if (summary) {
      summary.textContent = current.length ? "" : (options?.placeholder ?? "");
    }
    const makeChip = (id: number | null) => {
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

      return createHtmlElement(ctx.doc, "span", {
        className: "ai-tpl-col-chip",
        title: labelText,
        children: [
          createHtmlElement(ctx.doc, "span", {
            className: "ai-tpl-col-chip__label",
            textContent: labelText,
          }),
          removeBtn,
        ],
      });
    };
    for (const id of current) chipsWrap.appendChild(makeChip(id));
    if (summary) {
      for (const id of current.slice(0, 2)) summary.appendChild(makeChip(id));
      if (current.length > 2)
        summary.appendChild(
          createHtmlElement(ctx.doc, "span", {
            textContent: "+" + (current.length - 2),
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
            applyToggle(null, checked, true),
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
          applyToggle(node.id, checked, true),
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
  if (!summary) {
    renderList();
    return picker;
  }

  // 原生 popover 负责互斥、点击外部关闭、Esc 和焦点恢复。
  const doc = ctx.doc;
  const trigger = createHtmlElement(doc, "button", {
    className: "ai-taxonomy-trigger",
    attributes: { type: "button" },
    children: [createIcon("chevron-down", { size: 14, doc })],
  });
  const wrapper = createHtmlElement(doc, "div", {
    className: "ai-taxonomy-picker",
    children: [trigger, summary, picker],
  });
  picker.setAttribute("popover", "auto");
  trigger.popoverTargetElement = picker;
  const win = doc.defaultView!;
  const position = () => {
    if (!picker.isConnected) return detach();
    const rect = trigger.getBoundingClientRect();
    if (rect.bottom < 0 || rect.top > win.innerHeight) {
      picker.hidePopover();
      return;
    }
    const width = Math.min(win.innerWidth - 16, Math.max(310, rect.width));
    const below = win.innerHeight - rect.bottom;
    const above = below < 330 && rect.top > below;
    Object.assign(picker.style, {
      width: width + "px",
      left: Math.max(8, Math.min(rect.left, win.innerWidth - width - 8)) + "px",
      top: above ? "auto" : rect.bottom + 4 + "px",
      bottom: above ? win.innerHeight - rect.top + 4 + "px" : "auto",
      maxHeight: Math.max(0, (above ? rect.top : below) - 12) + "px",
    });
  };
  const onScroll = (event: Event) => {
    if (!picker.isConnected) return detach();
    if (picker.contains(event.target as Node)) return;
    position();
  };
  picker.addEventListener("beforetoggle", (event) => {
    if ((event as ToggleEvent).newState !== "open") return;
    searchQuery = "";
    searchHandle.setValue("");
    renderList();
    position();
  });
  const detach = () => {
    win.removeEventListener("resize", position);
    doc.removeEventListener("scroll", onScroll, true);
  };
  picker.addEventListener("toggle", (event) => {
    const open = (event as ToggleEvent).newState === "open";
    trigger.setAttribute("aria-expanded", String(open));
    if (open) {
      searchHandle.input.focus({ preventScroll: true });
      win.addEventListener("resize", position);
      doc.addEventListener("scroll", onScroll, true);
    } else {
      detach();
      listWrap.textContent = "";
    }
  });
  return wrapper;
}

// Keep disclosure state tied to the draft object across redraws and reordering.
const folded = new WeakSet<object>();
export function editorFold(
  doc: Document,
  card: HTMLElement,
  key: object,
  summary: () => string,
) {
  const button = createHtmlElement(doc, "button", {
    className: "ai-editor-fold",
    attributes: {
      type: "button",
      "aria-label": getString("settings-editor-toggle"),
    },
    children: [createIcon("chevron-down", { doc, size: 15 })],
  });
  const detail = createHtmlElement(doc, "span", {
    className: "ai-editor-summary",
  });
  const sync = () => {
    const closed = folded.has(key);
    card.classList.toggle("is-folded", closed);
    button.setAttribute("aria-expanded", String(!closed));
    detail.textContent = closed ? summary() : "";
    detail.title = detail.textContent;
    detail.hidden = !closed;
  };
  button.addEventListener("click", () => {
    if (folded.has(key)) folded.delete(key);
    else folded.add(key);
    sync();
  });
  sync();
  return { button, detail };
}

export function editorMenu(
  doc: Document,
  label: string,
  content: HTMLElement,
  searchable = false,
  selection?: () => string[],
  displayName: (value: string) => string = (value) => value,
  onRemove?: (name: string) => void,
) {
  const tools = content.classList.contains("ai-tpl-v2-step-card__right");
  const trigger = createButton({
    doc,
    label,
    iconOnly: tools,
    icon: tools ? "more-horizontal" : selection ? "chevron-down" : "plus",
    variant: "subtle",
    size: "sm",
  });
  const panel = createHtmlElement(doc, "div", {
    className: "ai-editor-menu",
    attributes: { popover: "auto" },
  });
  trigger.popoverTargetElement = panel;
  const search = searchable
    ? createSearchInput({
        doc,
        placeholder: getString("settings-editor-search"),
        onInput: filter,
      })
    : undefined;
  function filter(value: string) {
    const q = value.trim().toLowerCase();
    for (const chip of content.querySelectorAll<HTMLElement>(
      ".ai-tpl-var-chip",
    )) {
      chip.hidden = !(chip.textContent + " " + chip.title)
        .toLowerCase()
        .includes(q);
    }
  }
  if (search) panel.appendChild(search.container);
  panel.appendChild(content);
  panel.addEventListener("beforetoggle", (e) => {
    if ((e as ToggleEvent).newState !== "open") return;
    const r = trigger.getBoundingClientRect(),
      win = doc.defaultView!;
    const w = Math.min(
      selection ? Math.max(r.width, 360) : searchable ? 390 : 240,
      win.innerWidth - 20,
    );
    const above = r.top > win.innerHeight - r.bottom;
    Object.assign(panel.style, {
      width: w + "px",
      left: Math.max(10, Math.min(r.right - w, win.innerWidth - w - 10)) + "px",
      top: above ? "auto" : r.bottom + 4 + "px",
      bottom: above ? win.innerHeight - r.top + 4 + "px" : "auto",
      maxHeight:
        Math.min(360, (above ? r.top : win.innerHeight - r.bottom) - 12) + "px",
    });
    if (search) {
      search.setValue("");
      filter("");
    }
  });
  panel.addEventListener("toggle", (e) => {
    if ((e as ToggleEvent).newState === "open") search?.input.focus();
  });
  const wrapper = createHtmlElement(doc, "div", {
    className: "ai-editor-menu-wrap",
    children: [trigger, panel],
  });
  if (selection) {
    trigger.classList.add("ai-editor-picker");
    trigger.setAttribute("aria-label", label);
    const summary = createHtmlElement(doc, "div", {
      className: "ai-taxonomy-summary",
    });
    wrapper.classList.add("ai-field-menu");
    wrapper.appendChild(summary);
    trigger.querySelector("span")!.textContent = "";
    const update = () => {
      const values = selection();
      summary.textContent = values.length
        ? ""
        : getString("settings-templates-picker-empty");
      for (const name of values.slice(0, 2)) {
        const chip = createHtmlElement(doc, "span", {
          className: "ai-tpl-col-chip",
          title: name,
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-col-chip__label",
              textContent: displayName(name),
            }),
          ],
        });
        if (onRemove) {
          const remove = createHtmlElement(doc, "button", {
            className: "ai-tpl-col-chip__remove",
            attributes: {
              type: "button",
              "aria-label": getString(
                "settings-templates-v2-field-remove-chip",
                { args: { name: displayName(name) } },
              ),
            },
            children: [createIcon("x", { doc, size: 11 })],
          });
          remove.addEventListener("click", () => {
            onRemove(name);
            trigger.focus();
          });
          chip.appendChild(remove);
        }
        summary.appendChild(chip);
      }
      if (values.length > 2)
        summary.appendChild(
          createHtmlElement(doc, "span", {
            textContent: "+" + (values.length - 2),
          }),
        );
      trigger.title = values.join(", ");
      trigger.setAttribute(
        "aria-label",
        [label, ...values.map(displayName)].join(", "),
      );
    };
    update();
    content.addEventListener("selectionupdated", update);
  } else
    content.addEventListener("click", (e) => {
      if ((e.target as Element).closest("button")) panel.hidePopover();
    });
  return wrapper;
}

export function addSectionFold(
  doc: Document,
  card: HTMLElement,
  head: HTMLElement,
  key: object,
  summary: () => string,
) {
  const fold = editorFold(doc, card, key, summary);
  head.append(fold.detail, fold.button);
}
