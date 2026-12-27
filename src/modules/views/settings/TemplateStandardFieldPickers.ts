import { getString } from "../../../utils/locale";
import {
  listStandardFieldOptions,
  type StandardFieldOption,
} from "../../templates/itemFieldService";
import { createButton, createSearchInput } from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

export function formatStandardFieldLabel(option: StandardFieldOption): string {
  const label = (option.label || "").trim();
  const name = option.name.trim();
  if (!label || label === name) return name;
  return `${label} (${name})`;
}

export function matchesSearchQuery(
  query: string,
  ...values: Array<string | undefined>
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return values.some((value) =>
    String(value || "")
      .toLowerCase()
      .includes(q),
  );
}

interface FloatingPanelOptions {
  minWidth?: number;
  maxWidth?: number;
  matchAnchorWidth?: boolean;
  className?: string;
  ariaTarget?: HTMLElement;
  focusTarget?: HTMLElement;
  onClose?: () => void;
}

/** Standard-field selectors keep their interaction state local to each control. */
export class TemplateStandardFieldPickers {
  constructor(
    private readonly doc: Document,
    private readonly closeActiveFloatingPanel: () => void,
    private readonly openFloatingPanel: (
      anchor: HTMLElement,
      content: HTMLElement,
      options?: FloatingPanelOptions,
    ) => () => void,
  ) {}

  private createPill(text: string): HTMLElement {
    return createHtmlElement(this.doc, "span", {
      className: "ai-pill",
      textContent: text,
    });
  }

  public createStandardFieldMultiPicker(
    initialSelected: string[],
    onChange: (next: string[]) => void,
  ): { element: HTMLElement; sync: (next: string[]) => void } {
    let selected = [...initialSelected];
    let query = "";
    const options = listStandardFieldOptions();
    const optionMap = new Map<string, StandardFieldOption>();
    for (const opt of options) {
      optionMap.set(opt.name, opt);
    }

    const picker = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker ai-tpl-field-picker",
    });

    const countPill = this.createPill(
      getString("settings-templates-v2-field-selected-count", {
        args: { count: 0 },
      }),
    );

    const clearBtn = createButton({
      label: getString("settings-templates-v2-field-clear"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        selected = [];
        renderChips();
        renderList();
        onChange([]);
      },
    });

    const searchHandle = createSearchInput({
      id: "setting-tpl-item-fields-search",
      placeholder: getString("settings-templates-v2-field-search-placeholder"),
      doc: this.doc,
      onInput: (val) => {
        query = val;
        renderList();
      },
    });

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker__header",
      children: [
        searchHandle.container,
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-col-picker__meta",
          children: [countPill, clearBtn],
        }),
      ],
    });

    const chipsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-chips",
    });
    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-list ai-tpl-field-list",
    });

    const toggleField = (name: string, checked: boolean) => {
      const next = new Set(selected);
      if (checked) next.add(name);
      else next.delete(name);
      selected = Array.from(next);
      renderChips();
      renderList();
      onChange([...selected]);
    };

    const renderChips = () => {
      countPill.textContent = getString(
        "settings-templates-v2-field-selected-count",
        { args: { count: selected.length } },
      );
      countPill.className =
        selected.length > 0 ? "ai-pill ai-pill--info" : "ai-pill";
      clearBtn.disabled = selected.length === 0;
      chipsWrap.textContent = "";
      chipsWrap.hidden = selected.length === 0;

      for (const name of selected) {
        const opt = optionMap.get(name);
        const labelText = opt ? formatStandardFieldLabel(opt) : name;
        const removeBtn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-v2-field-remove-chip", {
            args: { name: labelText },
          }),
          attributes: {
            type: "button",
            "aria-label": getString("settings-templates-v2-field-remove-chip", {
              args: { name: labelText },
            }),
          },
          children: [
            createIcon("x", { size: 11, strokeWidth: 2, doc: this.doc }),
          ],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleField(name, false);
        });
        chipsWrap.appendChild(
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-chip",
            title: labelText,
            attributes: { "data-field-name": name },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-col-chip__label",
                textContent: labelText,
              }),
              removeBtn,
            ],
          }),
        );
      }
    };

    const renderList = () => {
      listWrap.textContent = "";
      const selectedSet = new Set(selected);
      const mergedOptions: StandardFieldOption[] = [...options];
      for (const name of selected) {
        if (!optionMap.has(name)) {
          mergedOptions.push({ name, label: name });
        }
      }

      let rendered = 0;
      for (const opt of mergedOptions) {
        if (!matchesSearchQuery(query, opt.label, opt.name)) continue;
        rendered += 1;
        const displayLabel = formatStandardFieldLabel(opt);
        const row = createHtmlElement(this.doc, "label", {
          className: "ai-tpl-col-item",
          title: displayLabel,
          attributes: { "data-field-name": opt.name },
        });
        const cb = createHtmlElement(this.doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = selectedSet.has(opt.name);
        cb.addEventListener("change", () => toggleField(opt.name, cb.checked));
        row.append(
          cb,
          createHtmlElement(this.doc, "span", {
            className: "ai-tpl-col-item__label",
            textContent: displayLabel,
          }),
        );
        listWrap.appendChild(row);
      }

      if (rendered === 0) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-field-no-match"),
          }),
        );
      }
    };

    picker.append(header, chipsWrap, listWrap);
    renderChips();
    renderList();

    return {
      element: picker,
      sync: (next: string[]) => {
        selected = [...next];
        renderChips();
        renderList();
      },
    };
  }

  public createStandardFieldSinglePicker(
    initialValue: string,
    onChange: (next: string) => void,
    idSuffix: string,
  ): HTMLElement {
    let currentValue = initialValue.trim();
    const options = listStandardFieldOptions();
    const optionMap = new Map<string, StandardFieldOption>();
    for (const opt of options) {
      optionMap.set(opt.name, opt);
    }

    const wrap = createHtmlElement(this.doc, "div", {
      id: `setting-${idSuffix}`,
      className: "ai-select ai-tpl-field-single-picker",
      attributes: { "data-value": currentValue },
    });

    const getDisplayLabel = (val: string): string => {
      if (!val) {
        return getString("settings-templates-v2-field-picker-placeholder");
      }
      const opt = optionMap.get(val);
      return opt ? formatStandardFieldLabel(opt) : val;
    };

    const valueEl = createHtmlElement(this.doc, "span", {
      className: currentValue
        ? "ai-select__value"
        : "ai-select__value is-placeholder",
      textContent: getDisplayLabel(currentValue),
    });

    const trigger = createHtmlElement(this.doc, "button", {
      className: "ai-select__trigger custom-select-display",
      attributes: {
        type: "button",
        role: "combobox",
        "aria-haspopup": "dialog",
        "aria-expanded": "false",
      },
      children: [
        valueEl,
        createHtmlElement(this.doc, "span", {
          className: "ai-select__chevron",
          attributes: { "aria-hidden": "true" },
          children: [createIcon("chevron-down", { size: 14, doc: this.doc })],
        }),
      ],
    });

    const syncTrigger = () => {
      wrap.setAttribute("data-value", currentValue);
      valueEl.textContent = getDisplayLabel(currentValue);
      valueEl.classList.toggle("is-placeholder", !currentValue);
    };

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      if (trigger.getAttribute("aria-expanded") === "true") {
        this.closeActiveFloatingPanel();
        return;
      }

      let query = "";
      const panelBody = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker",
      });
      const listWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-float-picker__list",
      });

      const closePanel = this.openFloatingPanel(trigger, panelBody, {
        minWidth: 230,
        maxWidth: 340,
        matchAnchorWidth: true,
      });

      const renderList = () => {
        listWrap.textContent = "";
        const mergedOptions = [...options];
        if (currentValue && !optionMap.has(currentValue)) {
          mergedOptions.unshift({ name: currentValue, label: currentValue });
        }

        let rendered = 0;
        for (const opt of mergedOptions) {
          if (!matchesSearchQuery(query, opt.label, opt.name)) continue;
          rendered += 1;
          const displayLabel = formatStandardFieldLabel(opt);
          const isSelected = opt.name === currentValue;
          const rowBtn = createHtmlElement(this.doc, "button", {
            className: isSelected
              ? "ai-tpl-float-picker__option is-selected"
              : "ai-tpl-float-picker__option",
            attributes: {
              type: "button",
              "data-value": opt.name,
              "aria-selected": isSelected ? "true" : "false",
            },
            children: [
              createHtmlElement(this.doc, "span", {
                className: "ai-tpl-float-picker__label",
                textContent: displayLabel,
              }),
              isSelected
                ? createHtmlElement(this.doc, "span", {
                    className: "ai-tpl-float-picker__check",
                    attributes: { "aria-hidden": "true" },
                    children: [
                      createIcon("check", {
                        size: 13,
                        strokeWidth: 2,
                        doc: this.doc,
                      }),
                    ],
                  })
                : null,
            ],
          });
          rowBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            currentValue = opt.name;
            syncTrigger();
            closePanel();
            onChange(currentValue);
          });
          listWrap.appendChild(rowBtn);
        }

        if (rendered === 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-field-no-match"),
            }),
          );
        }
      };

      const searchHandle = createSearchInput({
        placeholder: getString(
          "settings-templates-v2-field-search-placeholder",
        ),
        doc: this.doc,
        onInput: (val) => {
          query = val;
          renderList();
        },
      });

      panelBody.append(searchHandle.container, listWrap);
      renderList();
      searchHandle.input.focus?.();
    });

    wrap.appendChild(trigger);
    return wrap;
  }
}
