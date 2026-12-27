import { getString } from "../../../utils/locale";
import {
  listStandardFieldOptions,
  type ExtraKeyOption,
} from "../../templates/itemFieldService";
import { type ProcessingTemplate } from "../../templates/types";
import { createButton, createInput, createSearchInput } from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";
import {
  formatStandardFieldLabel,
  matchesSearchQuery,
} from "./TemplateStandardFieldPickers";
import {
  getShortVariableForField,
  buildStandardFieldLabelMap,
  resolveVariableTooltip,
  insertTextAtCursor,
} from "./TemplateVariables";

const METADATA_DEPENDENT_FIELDS = new Set([
  "abstractNote",
  "publicationTitle",
  "DOI",
]);

function mergeExtraKeyCandidates(
  scanned: ExtraKeyOption[],
  configuredKeys: string[],
  pinnedKeys: string[] = [],
): { pinned: ExtraKeyOption[]; others: ExtraKeyOption[] } {
  const countMap = new Map<string, number>();
  for (const entry of scanned) {
    const lower = entry.key.toLowerCase();
    if (!countMap.has(lower)) {
      countMap.set(lower, entry.count);
    }
  }

  const seenLower = new Set<string>();
  const pinned: ExtraKeyOption[] = [];
  for (const rawKey of pinnedKeys) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || seenLower.has(lower)) continue;
    seenLower.add(lower);
    pinned.push({ key, count: countMap.get(lower) ?? 0 });
  }

  const others: ExtraKeyOption[] = [];
  for (const entry of scanned) {
    const lower = entry.key.toLowerCase();
    if (seenLower.has(lower)) continue;
    seenLower.add(lower);
    others.push(entry);
  }
  for (const rawKey of configuredKeys) {
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || seenLower.has(lower)) continue;
    seenLower.add(lower);
    others.push({ key, count: countMap.get(lower) ?? 0 });
  }

  return { pinned, others };
}

export class TemplateExtraState {
  extraKeyMultiPanelExpanded = false;
  extraKeyOptionsCache: ExtraKeyOption[] | null = null;
  extraKeyLoading = false;
  extraKeyLoadError = false;
  extraKeyListeners = new Set<() => void>();
}

export type EnsureInputsInclude = (
  draft: ProcessingTemplate,
  patch: {
    metadataAndAbstract?: boolean;
    itemTags?: boolean;
    existingNotes?: boolean;
    libraryAllTags?: boolean;
    libraryAllCollections?: boolean;
    itemFields?: string[];
    extraKeys?: string[];
  },
  options?: { skipSave?: boolean },
) => boolean;
interface ExtraPickerContext {
  doc: Document;
  state: TemplateExtraState;
  ensureInputsInclude: EnsureInputsInclude;
  ensureLibraryExtraKeysLoaded(
    forceRefresh?: boolean,
  ): Promise<ExtraKeyOption[]>;
  closeActiveFloatingPanel(): void;
  openFloatingPanel(
    anchor: HTMLElement,
    content: HTMLElement,
    options?: {
      minWidth?: number;
      maxWidth?: number;
      matchAnchorWidth?: boolean;
      className?: string;
      ariaTarget?: HTMLElement;
      focusTarget?: HTMLElement;
      onClose?: () => void;
    },
  ): () => void;
}
export function createExtraFieldPickers(ctx: ExtraPickerContext) {
  const { doc, state } = ctx;
  function createExtraKeyMultiPicker(
    initialSelected: string[],
    onChange: (next: string[]) => void,
  ): { element: HTMLElement; sync: (next: string[]) => void } {
    let selected = [...initialSelected];
    let query = "";

    const picker = createHtmlElement(doc, "div", {
      className: "ai-tpl-col-picker ai-tpl-extra-picker",
    });

    const customInput = createInput(
      "tpl-extra-keys-input",
      "text",
      "",
      getString("settings-templates-v2-extra-input-placeholder"),
      doc,
    );
    customInput.classList.add("ai-tpl-extra-picker__input");

    const addCustomKey = () => {
      const key = customInput.value.trim();
      if (!key) return;
      customInput.value = "";
      const lower = key.toLowerCase();
      if (!selected.some((item) => item.toLowerCase() === lower)) {
        selected = [...selected, key];
        renderChips();
        renderCandidates();
        onChange([...selected]);
      }
    };

    customInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        addCustomKey();
      }
    });

    const addBtn = createButton({
      label: getString("settings-templates-v2-extra-add-btn"),
      variant: "secondary",
      size: "sm",
      doc: doc,
      onClick: addCustomKey,
    });

    const candidatePanel = createHtmlElement(doc, "div", {
      className: "ai-tpl-extra-picker__panel",
    });
    candidatePanel.hidden = !state.extraKeyMultiPanelExpanded;

    const browseBtn = createButton({
      label: getString(
        state.extraKeyMultiPanelExpanded
          ? "settings-templates-v2-extra-browse-close"
          : "settings-templates-v2-extra-browse-open",
      ),
      variant: "subtle",
      size: "sm",
      className: "ai-tpl-extra-picker__browse-btn",
      doc: doc,
      onClick: () => {
        state.extraKeyMultiPanelExpanded = !state.extraKeyMultiPanelExpanded;
        candidatePanel.hidden = !state.extraKeyMultiPanelExpanded;
        const labelSpan = browseBtn.querySelector("span") || browseBtn;
        labelSpan.textContent = getString(
          state.extraKeyMultiPanelExpanded
            ? "settings-templates-v2-extra-browse-close"
            : "settings-templates-v2-extra-browse-open",
        );
        if (state.extraKeyMultiPanelExpanded) {
          void ctx.ensureLibraryExtraKeysLoaded(false);
          renderCandidates();
        }
      },
    });

    const inputRow = createHtmlElement(doc, "div", {
      className: "ai-tpl-extra-picker__add-row",
      children: [customInput, addBtn, browseBtn],
    });

    const chipsWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-col-chips",
    });

    const searchHandle = createSearchInput({
      placeholder: getString("settings-templates-v2-extra-search-placeholder"),
      doc: doc,
      onInput: (val) => {
        query = val;
        renderCandidates();
      },
    });

    const refreshBtn = createButton({
      label: getString("settings-templates-v2-extra-refresh"),
      icon: "refresh",
      variant: "subtle",
      size: "sm",
      doc: doc,
      onClick: () => {
        void ctx.ensureLibraryExtraKeysLoaded(true);
      },
    });

    const listWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-col-list ai-tpl-field-list",
    });

    candidatePanel.append(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-col-picker__header",
        children: [searchHandle.container, refreshBtn],
      }),
      listWrap,
    );

    const toggleKey = (key: string, checked: boolean) => {
      const lower = key.toLowerCase();
      if (checked) {
        if (!selected.some((item) => item.toLowerCase() === lower)) {
          selected = [...selected, key];
        }
      } else {
        selected = selected.filter((item) => item.toLowerCase() !== lower);
      }
      renderChips();
      renderCandidates();
      onChange([...selected]);
    };

    const renderChips = () => {
      chipsWrap.textContent = "";
      chipsWrap.hidden = selected.length === 0;
      for (const key of selected) {
        const removeBtn = createHtmlElement(doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-v2-field-remove-chip", {
            args: { name: key },
          }),
          attributes: {
            type: "button",
            "aria-label": getString("settings-templates-v2-field-remove-chip", {
              args: { name: key },
            }),
          },
          children: [createIcon("x", { size: 11, strokeWidth: 2, doc: doc })],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleKey(key, false);
        });
        chipsWrap.appendChild(
          createHtmlElement(doc, "span", {
            className: "ai-tpl-col-chip",
            title: key,
            attributes: { "data-extra-key": key },
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-col-chip__label",
                textContent: key,
              }),
              removeBtn,
            ],
          }),
        );
      }
    };

    const renderCandidates = () => {
      listWrap.textContent = "";
      if (state.extraKeyLoading) {
        listWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-loading"),
          }),
        );
        return;
      }

      if (state.extraKeyLoadError) {
        listWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
            textContent: getString("settings-templates-v2-extra-error"),
          }),
        );
      }

      const { others } = mergeExtraKeyCandidates(
        state.extraKeyOptionsCache || [],
        selected,
      );
      const selectedLower = new Set(selected.map((k) => k.toLowerCase()));

      if (others.length === 0) {
        if (!state.extraKeyLoadError) {
          listWrap.appendChild(
            createHtmlElement(doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-extra-empty"),
            }),
          );
        }
        return;
      }

      let rendered = 0;
      for (const entry of others) {
        if (!matchesSearchQuery(query, entry.key)) continue;
        rendered += 1;
        const row = createHtmlElement(doc, "label", {
          className: "ai-tpl-col-item",
          title:
            entry.count > 0
              ? getString("settings-templates-v2-extra-count-title", {
                  args: { count: entry.count },
                })
              : entry.key,
          attributes: { "data-extra-key": entry.key },
        });
        const cb = createHtmlElement(doc, "input", {
          attributes: { type: "checkbox" },
        });
        cb.checked = selectedLower.has(entry.key.toLowerCase());
        cb.addEventListener("change", () => toggleKey(entry.key, cb.checked));

        row.append(
          cb,
          createHtmlElement(doc, "span", {
            className: "ai-tpl-col-item__label",
            textContent: entry.key,
          }),
        );
        if (entry.count > 0) {
          row.appendChild(
            createHtmlElement(doc, "span", {
              className: "ai-tpl-extra-picker__count",
              textContent: `· ${entry.count}`,
            }),
          );
        }
        listWrap.appendChild(row);
      }

      if (rendered === 0) {
        listWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-no-match"),
          }),
        );
      }
    };

    const listener = () => {
      if (!candidatePanel.hidden) {
        renderCandidates();
      }
    };
    state.extraKeyListeners.add(listener);

    picker.append(inputRow, chipsWrap, candidatePanel);
    renderChips();
    if (state.extraKeyMultiPanelExpanded) {
      renderCandidates();
    }

    return {
      element: picker,
      sync: (next: string[]) => {
        selected = [...next];
        renderChips();
        if (!candidatePanel.hidden) {
          renderCandidates();
        }
      },
    };
  }

  function createExtraKeySinglePicker(
    initialValue: string,
    onInput: (next: string) => void,
    onCommit: () => void,
    idSuffix: string,
    getPinnedKeys: () => string[],
  ): HTMLElement {
    const wrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-extra-combo",
    });

    const input = createInput(
      idSuffix,
      "text",
      initialValue,
      "Summary / Method",
      doc,
    );
    input.classList.add("ai-tpl-extra-combo__input");
    input.addEventListener("input", () => {
      onInput(input.value);
    });

    const toggleBtn = createButton({
      icon: "chevron-down",
      iconOnly: true,
      label: getString("settings-templates-v2-extra-picker-toggle"),
      variant: "secondary",
      size: "sm",
      className: "ai-tpl-extra-combo__trigger",
      doc: doc,
    });
    toggleBtn.setAttribute("aria-haspopup", "dialog");
    toggleBtn.setAttribute("aria-expanded", "false");

    toggleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (toggleBtn.getAttribute("aria-expanded") === "true") {
        ctx.closeActiveFloatingPanel();
        return;
      }

      let query = "";
      const panelBody = createHtmlElement(doc, "div", {
        className: "ai-tpl-float-picker",
      });
      const listWrap = createHtmlElement(doc, "div", {
        className: "ai-tpl-float-picker__list",
      });

      const refreshBtn = createButton({
        label: getString("settings-templates-v2-extra-refresh"),
        icon: "refresh",
        variant: "subtle",
        size: "sm",
        doc: doc,
        onClick: () => {
          void ctx.ensureLibraryExtraKeysLoaded(true);
        },
      });

      const searchHandle = createSearchInput({
        placeholder: getString(
          "settings-templates-v2-extra-search-placeholder",
        ),
        doc: doc,
        onInput: (val) => {
          query = val;
          renderList();
        },
      });

      const header = createHtmlElement(doc, "div", {
        className: "ai-tpl-col-picker__header",
        children: [searchHandle.container, refreshBtn],
      });

      const renderOptionBtn = (entry: ExtraKeyOption, isPinned: boolean) => {
        const currentLower = input.value.trim().toLowerCase();
        const isSelected = currentLower === entry.key.toLowerCase();
        const classes = ["ai-tpl-float-picker__option"];
        if (isSelected) classes.push("is-selected");
        if (isPinned) classes.push("is-pinned");
        const btn = createHtmlElement(doc, "button", {
          className: classes.join(" "),
          title:
            entry.count > 0
              ? getString("settings-templates-v2-extra-count-title", {
                  args: { count: entry.count },
                })
              : entry.key,
          attributes: {
            type: "button",
            "data-extra-key": entry.key,
          },
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-float-picker__label",
              textContent: entry.key,
            }),
            entry.count > 0
              ? createHtmlElement(doc, "span", {
                  className: "ai-tpl-extra-picker__count",
                  textContent: `· ${entry.count}`,
                })
              : null,
          ],
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          input.value = entry.key;
          closePanel();
          onInput(entry.key);
          onCommit();
        });
        return btn;
      };

      const renderList = () => {
        listWrap.textContent = "";
        if (state.extraKeyLoading) {
          listWrap.appendChild(
            createHtmlElement(doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-v2-extra-loading"),
            }),
          );
          return;
        }
        if (state.extraKeyLoadError) {
          listWrap.appendChild(
            createHtmlElement(doc, "div", {
              className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
              textContent: getString("settings-templates-v2-extra-error"),
            }),
          );
        }

        const configured = input.value.trim() ? [input.value.trim()] : [];
        const { pinned, others } = mergeExtraKeyCandidates(
          state.extraKeyOptionsCache || [],
          configured,
          getPinnedKeys(),
        );
        const filteredPinned = pinned.filter((entry) =>
          matchesSearchQuery(query, entry.key),
        );
        const filteredOthers = others.filter((entry) =>
          matchesSearchQuery(query, entry.key),
        );

        if (filteredPinned.length === 0 && filteredOthers.length === 0) {
          listWrap.appendChild(
            createHtmlElement(doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString(
                pinned.length === 0 && others.length === 0
                  ? "settings-templates-v2-extra-empty"
                  : "settings-templates-v2-extra-no-match",
              ),
            }),
          );
          return;
        }

        if (filteredPinned.length > 0) {
          listWrap.appendChild(
            createHtmlElement(doc, "div", {
              className: "ai-tpl-float-picker__group-label",
              textContent: getString(
                "settings-templates-v2-extra-group-pinned",
              ),
            }),
          );
          filteredPinned.forEach((entry) =>
            listWrap.appendChild(renderOptionBtn(entry, true)),
          );
        }
        if (filteredOthers.length > 0) {
          if (filteredPinned.length > 0) {
            listWrap.appendChild(
              createHtmlElement(doc, "div", {
                className: "ai-tpl-float-picker__group-label",
                textContent: getString(
                  "settings-templates-v2-extra-group-library",
                ),
              }),
            );
          }
          filteredOthers.forEach((entry) =>
            listWrap.appendChild(renderOptionBtn(entry, false)),
          );
        }
      };

      const listener = () => renderList();
      state.extraKeyListeners.add(listener);

      const closePanel = ctx.openFloatingPanel(wrap, panelBody, {
        minWidth: 230,
        maxWidth: 340,
        matchAnchorWidth: true,
        ariaTarget: toggleBtn,
        focusTarget: toggleBtn,
        onClose: () => {
          state.extraKeyListeners.delete(listener);
        },
      });

      panelBody.append(header, listWrap);
      void ctx.ensureLibraryExtraKeysLoaded(false);
      renderList();
      searchHandle.input.focus?.();
    });

    wrap.append(input, toggleBtn);
    return wrap;
  }

  function openFieldInsertPanel(
    anchor: HTMLElement,
    draft: ProcessingTemplate,
    textarea: HTMLTextAreaElement,
    onInserted: (nextValue: string) => void,
  ): void {
    if (anchor.getAttribute("aria-expanded") === "true") {
      ctx.closeActiveFloatingPanel();
      return;
    }

    let query = "";
    const standardOptions = listStandardFieldOptions();
    const fieldLabelMap = buildStandardFieldLabelMap(standardOptions);
    const panelBody = createHtmlElement(doc, "div", {
      className: "ai-tpl-float-picker ai-tpl-insert-panel",
    });

    const searchHandle = createSearchInput({
      placeholder: getString("settings-templates-v2-field-search-placeholder"),
      doc: doc,
      onInput: (val) => {
        query = val;
        renderContent();
      },
    });

    const customExtraInput = createInput(
      "tpl-insert-custom-extra",
      "text",
      "",
      getString("settings-templates-v2-extra-input-placeholder"),
      doc,
    );
    customExtraInput.classList.add("ai-tpl-extra-picker__input");

    const insertExtraKey = (rawKey: string) => {
      const key = rawKey.trim();
      if (!key) return;
      closePanel();
      ctx.ensureInputsInclude(draft, { extraKeys: [key] }, { skipSave: true });
      insertTextAtCursor(textarea, `{{extra.${key}}}`, onInserted);
    };

    customExtraInput.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        insertExtraKey(customExtraInput.value);
      }
    });

    const customExtraBtn = createButton({
      label: getString("settings-templates-v2-vars-insert-btn"),
      variant: "secondary",
      size: "sm",
      doc: doc,
      onClick: () => insertExtraKey(customExtraInput.value),
    });

    const refreshBtn = createButton({
      label: getString("settings-templates-v2-extra-refresh"),
      icon: "refresh",
      variant: "subtle",
      size: "sm",
      doc: doc,
      onClick: () => {
        void ctx.ensureLibraryExtraKeysLoaded(true);
      },
    });

    const listWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-float-picker__list ai-tpl-insert-panel__list",
    });
    const fieldsListWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-insert-panel__fields-list",
    });
    const extraHeader = createHtmlElement(doc, "div", {
      className: "ai-tpl-float-picker__group-header",
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-tpl-float-picker__group-label",
          textContent: getString("settings-templates-v2-vars-group-extra"),
        }),
        refreshBtn,
      ],
    });
    const customExtraRow = createHtmlElement(doc, "div", {
      className: "ai-tpl-insert-panel__custom-extra",
      children: [customExtraInput, customExtraBtn],
    });
    const extraListWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-insert-panel__extra-list",
    });
    listWrap.append(fieldsListWrap, extraHeader, customExtraRow, extraListWrap);

    const renderContent = () => {
      fieldsListWrap.textContent = "";
      extraListWrap.textContent = "";

      // Group 1: Standard fields
      const matchedFields = standardOptions.filter((opt) =>
        matchesSearchQuery(query, opt.label, opt.name, opt.shortVariable),
      );
      if (matchedFields.length > 0) {
        fieldsListWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-float-picker__group-label",
            textContent: getString("settings-templates-v2-vars-group-fields"),
          }),
        );
        for (const opt of matchedFields) {
          const shortVar = getShortVariableForField(opt.name);
          const token = shortVar ? `{{${shortVar}}}` : `{{field.${opt.name}}}`;
          const displayLabel = formatStandardFieldLabel(opt);
          const btn = createHtmlElement(doc, "button", {
            className: "ai-tpl-float-picker__option",
            title: resolveVariableTooltip(token, {
              steps: draft.steps,
              fieldLabelMap,
            }),
            attributes: {
              type: "button",
              "data-insert-field": opt.name,
              "data-insert-token": token,
            },
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-float-picker__label",
                textContent: displayLabel,
              }),
              createHtmlElement(doc, "span", {
                className: "ai-tpl-float-picker__token",
                textContent: token,
              }),
            ],
          });
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            closePanel();
            const enabledMetadata =
              METADATA_DEPENDENT_FIELDS.has(opt.name) &&
              !draft.inputs.metadataAndAbstract;
            if (!shortVar || enabledMetadata) {
              ctx.ensureInputsInclude(
                draft,
                {
                  itemFields: shortVar ? undefined : [opt.name],
                  metadataAndAbstract: enabledMetadata,
                },
                { skipSave: true },
              );
            }
            insertTextAtCursor(textarea, token, onInserted);
          });
          fieldsListWrap.appendChild(btn);
        }
      }

      // Group 2: Extra keys
      if (state.extraKeyLoading) {
        extraListWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-v2-extra-loading"),
          }),
        );
        return;
      }

      if (state.extraKeyLoadError) {
        extraListWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty ai-tpl-extra-picker__error",
            textContent: getString("settings-templates-v2-extra-error"),
          }),
        );
      }

      const { pinned, others } = mergeExtraKeyCandidates(
        state.extraKeyOptionsCache || [],
        [],
        draft.inputs.extraKeys,
      );
      const extraCandidates = [...pinned, ...others].filter((entry) =>
        matchesSearchQuery(query, entry.key),
      );

      for (const entry of extraCandidates) {
        const token = `{{extra.${entry.key}}}`;
        const btn = createHtmlElement(doc, "button", {
          className: "ai-tpl-float-picker__option",
          title: resolveVariableTooltip(token, {
            steps: draft.steps,
            fieldLabelMap,
          }),
          attributes: {
            type: "button",
            "data-insert-extra": entry.key,
            "data-insert-token": token,
          },
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-float-picker__label",
              textContent:
                entry.count > 0 ? `${entry.key} · ${entry.count}` : entry.key,
            }),
            createHtmlElement(doc, "span", {
              className: "ai-tpl-float-picker__token",
              textContent: token,
            }),
          ],
        });
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          insertExtraKey(entry.key);
        });
        extraListWrap.appendChild(btn);
      }

      if (extraCandidates.length === 0 && !state.extraKeyLoadError) {
        extraListWrap.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString(
              pinned.length === 0 && others.length === 0
                ? "settings-templates-v2-extra-empty"
                : "settings-templates-v2-extra-no-match",
            ),
          }),
        );
      }
    };

    const listener = () => renderContent();
    state.extraKeyListeners.add(listener);

    const closePanel = ctx.openFloatingPanel(anchor, panelBody, {
      minWidth: 320,
      maxWidth: 420,
      onClose: () => {
        state.extraKeyListeners.delete(listener);
      },
    });

    panelBody.append(searchHandle.container, listWrap);
    void ctx.ensureLibraryExtraKeysLoaded(false);
    renderContent();
    searchHandle.input.focus?.();
  }

  return {
    createExtraKeyMultiPicker,
    createExtraKeySinglePicker,
    openFieldInsertPanel,
  };
}
export type TemplateExtraFieldPickers = ReturnType<
  typeof createExtraFieldPickers
>;
