import { getString } from "../../../utils/locale";
import {
  type ProcessingTemplate,
  type SkipCondition,
} from "../../templates/types";
import { type CollectionNode } from "../../zoteroItemTaxonomy";
import {
  createButton,
  createInput,
  createPopoverMenu,
  createSelect,
  createToggleChip,
  createToggleSwitch,
  type ToggleChipElement,
} from "../ui/components";
import { createHtmlElement } from "../ui/theme";
import { TemplateStandardFieldPickers } from "./TemplateStandardFieldPickers";
import { type TemplateExtraFieldPickers } from "./TemplateExtraFieldPickers";
import {
  type TemplateEditorContext,
  createCollectionMultiPicker,
  editorMenu,
  addSectionFold,
  createPill,
  parseCommaList,
} from "./TemplateEditorControls";

export class TemplateInputState {
  skipEditorExpanded = false;
  customFieldsExpanded = false;
  existingNotesErrorEl: HTMLElement | null = null;
  skipErrorEls = new Map<number, HTMLElement>();
  skipSummaryBtnEl: HTMLButtonElement | null = null;
  metadataChipEl: ToggleChipElement | null = null;
  itemTagsChipEl: ToggleChipElement | null = null;
  existingNotesChipEl: ToggleChipElement | null = null;
  existingNotesRowEl: HTMLElement | null = null;
  taxonomyChipEl: ToggleChipElement | null = null;
  taxonomySubRowEl: HTMLElement | null = null;
  libraryAllTagsCbEl: HTMLInputElement | null = null;
  libraryAllCollectionsCbEl: HTMLInputElement | null = null;
  customFieldsChipEl: ToggleChipElement | null = null;
  customFieldsSubRowEl: HTMLElement | null = null;
  refreshCustomFieldsContent: (() => void) | null = null;
}

interface InputContext extends TemplateEditorContext {
  state: TemplateInputState;
  collectionNodes: CollectionNode[];
  standardFieldPickers: TemplateStandardFieldPickers;
  extraFieldPickers: TemplateExtraFieldPickers;

  formatSkipSummaryText(draft: ProcessingTemplate): string;
  refreshAllStepVarsRows(): void;
  refreshAllStepWarnings(): void;
  updateDynamicSummaries(): void;
  validateAndDisplayErrors(draft: ProcessingTemplate): boolean;
}
export function renderInputCard(
  ctx: InputContext,
  draft: ProcessingTemplate,
): HTMLElement {
  const { doc, state } = ctx;
  function renderTaxonomySubRow(
    draft: ProcessingTemplate,
    onSyncParentChip?: () => void,
  ): HTMLElement {
    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow",
    });
    row.hidden = !(
      draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections
    );

    const tagsCb = createHtmlElement(doc, "input", {
      id: "setting-tpl-input-all-tags",
      attributes: { type: "checkbox" },
    });
    state.libraryAllTagsCbEl = tagsCb;
    tagsCb.checked = draft.inputs.libraryAllTags;
    tagsCb.addEventListener("change", () => {
      draft.inputs.libraryAllTags = tagsCb.checked;
      onSyncParentChip?.();
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    });

    const colsCb = createHtmlElement(doc, "input", {
      id: "setting-tpl-input-all-collections",
      attributes: { type: "checkbox" },
    });
    state.libraryAllCollectionsCbEl = colsCb;
    colsCb.checked = draft.inputs.libraryAllCollections;
    colsCb.addEventListener("change", () => {
      draft.inputs.libraryAllCollections = colsCb.checked;
      onSyncParentChip?.();
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    });

    const line = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow__line",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-taxonomy-sub",
          children: [
            createHtmlElement(doc, "label", {
              className: "ai-tpl-v2-mini-check",
              children: [
                tagsCb,
                createHtmlElement(doc, "span", {
                  textContent: getString(
                    "settings-templates-v2-chip-library-tags",
                  ),
                }),
              ],
            }),
            createHtmlElement(doc, "label", {
              className: "ai-tpl-v2-mini-check",
              children: [
                colsCb,
                createHtmlElement(doc, "span", {
                  textContent: getString(
                    "settings-templates-v2-chip-library-collections",
                  ),
                }),
              ],
            }),
          ],
        }),
      ],
    });
    row.appendChild(line);
    return row;
  }

  function renderCustomFieldsSubRow(draft: ProcessingTemplate): HTMLElement {
    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow ai-tpl-v2-custom-fields-subrow",
    });

    const fieldsPicker =
      ctx.standardFieldPickers.createStandardFieldMultiPicker(
        draft.inputs.itemFields,
        (nextFields) => {
          draft.inputs.itemFields = nextFields;
          fieldsPicker.element.dispatchEvent(
            new doc.defaultView!.Event("selectionupdated"),
          );
          state.customFieldsExpanded = true;
          state.customFieldsChipEl?.setChecked(true, false);
          ctx.refreshAllStepVarsRows();
          ctx.saveImmediately();
        },
      );

    const extraPicker = ctx.extraFieldPickers.createExtraKeyMultiPicker(
      draft.inputs.extraKeys,
      (nextKeys) => {
        draft.inputs.extraKeys = nextKeys;
        extraPicker.element.dispatchEvent(
          new doc.defaultView!.Event("selectionupdated"),
        );
        state.customFieldsExpanded = true;
        state.customFieldsChipEl?.setChecked(true, false);
        ctx.refreshAllStepVarsRows();
        ctx.saveImmediately();
      },
    );

    state.refreshCustomFieldsContent = () => {
      fieldsPicker.sync(draft.inputs.itemFields);
      extraPicker.sync(draft.inputs.extraKeys);
      for (const picker of [fieldsPicker, extraPicker])
        picker.element.dispatchEvent(
          new doc.defaultView!.Event("selectionupdated"),
        );
    };

    row.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-fields-inline",
        children: [
          createHtmlElement(doc, "div", {
            className:
              "ai-tpl-v2-fields-inline__item ai-tpl-v2-fields-inline__item--stacked",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-v2-subrow__label",
                textContent: getString(
                  "settings-templates-v2-input-fields-short",
                ),
              }),
              editorMenu(
                doc,
                getString("settings-templates-v2-input-fields-short"),
                fieldsPicker.element,
                false,
                () => draft.inputs.itemFields,
              ),
            ],
          }),
          createHtmlElement(doc, "div", {
            className:
              "ai-tpl-v2-fields-inline__item ai-tpl-v2-fields-inline__item--stacked",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-v2-subrow__label",
                textContent: getString(
                  "settings-templates-v2-input-extra-short",
                ),
              }),
              editorMenu(
                doc,
                getString("settings-templates-v2-input-extra-short"),
                extraPicker.element,
                false,
                () => draft.inputs.extraKeys,
              ),
            ],
          }),
        ],
      }),
    );

    return row;
  }

  function renderExistingNotesRow(draft: ProcessingTemplate): HTMLElement {
    const existing = draft.inputs.existingNotes;
    const ensureExistingNotes = () => {
      if (!draft.inputs.existingNotes) {
        draft.inputs.existingNotes = {
          enabled: false,
          titlePattern: "",
          matchMode: "template",
          maxChars: 12000,
        };
      }
      return draft.inputs.existingNotes;
    };

    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow ai-tpl-v2-in-notes",
    });
    row.hidden = !existing?.enabled;

    const patternInput = createInput(
      "tpl-existing-note-pattern",
      "text",
      existing?.titlePattern || "",
      getString("settings-templates-input-existing-pattern-placeholder"),
      doc,
    );
    patternInput.classList.add("ai-tpl-v2-subrow__pattern");
    patternInput.addEventListener("input", () => {
      ensureExistingNotes().titlePattern = patternInput.value;
      ctx.scheduleDebouncedSave();
    });

    const modeSelect = createSelect(
      "tpl-existing-note-mode",
      [
        {
          value: "template",
          label: getString("settings-templates-v2-notes-match-contains"),
        },
        {
          value: "regex",
          label: getString("settings-templates-v2-notes-match-regex"),
        },
      ],
      existing?.matchMode === "regex" ? "regex" : "template",
      (val) => {
        ensureExistingNotes().matchMode =
          val === "regex" ? "regex" : "template";
        ctx.saveImmediately();
      },
      doc,
    );
    modeSelect.classList.add("ai-tpl-v2-subrow__select");

    const maxCharsInput = createInput(
      "tpl-existing-note-max-chars",
      "number",
      String(existing?.maxChars || 12000),
      "12000",
      doc,
    );
    maxCharsInput.classList.add("ai-tpl-v2-subrow__max-input");
    maxCharsInput.min = "100";
    maxCharsInput.addEventListener("input", () => {
      const n = parseInt(maxCharsInput.value, 10);
      ensureExistingNotes().maxChars =
        Number.isFinite(n) && n > 0 ? n : undefined;
      ctx.scheduleDebouncedSave();
    });

    const maxWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow__max-wrap",
      children: [
        createHtmlElement(doc, "span", {
          textContent: getString("settings-templates-v2-notes-max-prefix"),
        }),
        maxCharsInput,
        createHtmlElement(doc, "span", {
          textContent: getString("settings-templates-v2-notes-max-unit"),
        }),
      ],
    });

    const line = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow__line",
      children: [
        createHtmlElement(doc, "span", {
          className: "ai-tpl-v2-subrow__label",
          textContent: getString("settings-templates-v2-notes-inject-label"),
        }),
        patternInput,
        modeSelect,
        maxWrap,
      ],
    });

    state.existingNotesErrorEl = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    state.existingNotesErrorEl.hidden = true;

    row.append(line, state.existingNotesErrorEl);
    return row;
  }

  function renderSkipBar(draft: ProcessingTemplate): HTMLElement {
    const bar = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-bar",
    });

    const editor = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-editor",
    });
    editor.hidden =
      !state.skipEditorExpanded || draft.skipRules.conditions.length === 0;

    const refreshSkipEditor = () => {
      state.skipErrorEls.clear();
      editor.textContent = "";
      const conditions = draft.skipRules.conditions;
      if (conditions.length === 0 || !state.skipEditorExpanded) {
        editor.hidden = true;
        ctx.updateDynamicSummaries();
        return;
      }
      editor.hidden = false;

      if (conditions.length >= 2) {
        const logicRow = createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-logic-row",
          children: [
            createHtmlElement(doc, "span", {
              textContent: getString("settings-templates-skip-logic-label"),
            }),
            createSelect(
              "tpl-skip-logic",
              [
                {
                  value: "OR",
                  label: getString("settings-templates-v2-skip-logic-or-short"),
                },
                {
                  value: "AND",
                  label: getString(
                    "settings-templates-v2-skip-logic-and-short",
                  ),
                },
              ],
              draft.skipRules.logic,
              (val) => {
                draft.skipRules.logic = val === "AND" ? "AND" : "OR";
                ctx.saveImmediately();
              },
              doc,
            ),
          ],
        });
        editor.appendChild(logicRow);
      }

      conditions.forEach((cond, idx) => {
        editor.appendChild(
          renderSkipConditionRow(draft, cond, idx, refreshSkipEditor),
        );
      });

      ctx.updateDynamicSummaries();
      ctx.validateAndDisplayErrors(draft);
    };

    const enabledCb = createHtmlElement(doc, "input", {
      id: "setting-tpl-skip-enabled",
      className: "ai-tpl-v2-skip-checkbox",
      attributes: {
        type: "checkbox",
        "aria-label": getString("settings-templates-skip-enabled"),
      },
    });
    enabledCb.checked = draft.skipRules.enabled;
    enabledCb.addEventListener("change", () => {
      draft.skipRules.enabled = enabledCb.checked;
      ctx.saveImmediately();
    });

    const summaryBtn = createHtmlElement(doc, "button", {
      className:
        draft.skipRules.conditions.length === 0
          ? "ai-tpl-v2-skip-summary is-muted"
          : "ai-tpl-v2-skip-summary",
      textContent: ctx.formatSkipSummaryText(draft),
      title:
        draft.skipRules.conditions.length > 0
          ? getString("settings-templates-v2-skip-edit-hint")
          : undefined,
      attributes: { type: "button" },
    });
    summaryBtn.addEventListener("click", () => {
      if (draft.skipRules.conditions.length === 0) return;
      state.skipEditorExpanded = !state.skipEditorExpanded;
      refreshSkipEditor();
    });
    state.skipSummaryBtnEl = summaryBtn;

    const addCondition = (cond: SkipCondition) => {
      draft.skipRules.conditions.push(cond);
      draft.skipRules.enabled = true;
      enabledCb.checked = true;
      state.skipEditorExpanded = true;
      refreshSkipEditor();
      ctx.saveImmediately();
    };

    const addBtn = createButton({
      label: getString("settings-templates-v2-skip-add"),
      variant: "subtle",
      size: "sm",
      doc: doc,
      onClick: () => {
        createPopoverMenu(
          addBtn,
          [
            {
              label: getString("settings-templates-skip-type-note"),
              onClick: () =>
                addCondition({
                  type: "noteTitleMatch",
                  pattern: "[AI] {{title}}",
                  matchMode: "template",
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-field"),
              onClick: () =>
                addCondition({
                  type: "fieldNotEmpty",
                  targetType: "extraKey",
                  fieldName: "",
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-tags"),
              onClick: () =>
                addCondition({
                  type: "hasNonEmptyTags",
                  ignorePrefixes: ["AI-"],
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-collections"),
              onClick: () =>
                addCondition({
                  type: "inTargetCollections",
                  collectionIds: [],
                  enabled: true,
                }),
            },
            {
              label: getString("settings-templates-skip-type-markdown"),
              onClick: () =>
                addCondition({
                  type: "markdownExists",
                  enabled: true,
                }),
            },
          ],
          doc,
        );
      },
    });

    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-bar__row",
      children: [
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-bar__left",
          children: [
            enabledCb,
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-skip-prefix",
              textContent: getString("settings-templates-v2-skip-prefix"),
            }),
            summaryBtn,
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-bar__right",
          children: [addBtn],
        }),
      ],
    });

    bar.append(row, editor);
    refreshSkipEditor();
    return bar;
  }

  function renderSkipConditionRow(
    draft: ProcessingTemplate,
    cond: SkipCondition,
    idx: number,
    onListChanged: () => void,
  ): HTMLElement {
    const item = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-item",
    });

    const condCb = createHtmlElement(doc, "input", {
      id: `setting-skip-enabled-${idx}`,
      className: "ai-tpl-v2-skip-checkbox",
      attributes: { type: "checkbox" },
    });
    condCb.checked = cond.enabled;
    condCb.addEventListener("change", () => {
      cond.enabled = condCb.checked;
      ctx.saveImmediately();
    });

    const fieldsWrap = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-item__fields",
    });

    const errorEl = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-inline-error",
      attributes: { role: "alert" },
    });
    errorEl.hidden = true;
    state.skipErrorEls.set(idx, errorEl);

    if (cond.type === "noteTitleMatch") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-note-mode-${idx}`,
          [
            {
              value: "template",
              label: getString("settings-templates-v2-notes-match-contains"),
            },
            {
              value: "regex",
              label: getString("settings-templates-v2-notes-match-regex"),
            },
          ],
          cond.matchMode,
          (val) => {
            cond.matchMode = val === "regex" ? "regex" : "template";
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const patInput = createInput(
        `skip-note-pat-${idx}`,
        "text",
        cond.pattern,
        getString("settings-templates-input-existing-pattern-placeholder"),
        doc,
      );
      patInput.addEventListener("input", () => {
        cond.pattern = patInput.value;
        ctx.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(patInput);
    } else if (cond.type === "fieldNotEmpty") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-field-target-${idx}`,
          [
            {
              value: "standardField",
              label: getString("settings-templates-target-standard-field"),
            },
            {
              value: "extraKey",
              label: getString("settings-templates-target-extra-key"),
            },
          ],
          cond.targetType,
          (val) => {
            cond.targetType = val === "extraKey" ? "extraKey" : "standardField";
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const nameInput = createInput(
        `skip-field-name-${idx}`,
        "text",
        cond.fieldName,
        "abstractNote / Rating",
        doc,
      );
      nameInput.addEventListener("input", () => {
        cond.fieldName = nameInput.value;
        ctx.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(nameInput);
    } else if (cond.type === "hasNonEmptyTags") {
      const prefixInput = createInput(
        `skip-tag-prefixes-${idx}`,
        "text",
        (cond.ignorePrefixes || []).join(", "),
        "AI-",
        doc,
      );
      prefixInput.addEventListener("input", () => {
        cond.ignorePrefixes = parseCommaList(prefixInput.value);
        ctx.scheduleDebouncedSave();
      });
      fieldsWrap.append(
        createHtmlElement(doc, "span", {
          className: "ai-tpl-v2-subrow__label",
          textContent: getString("settings-templates-skip-ignore-prefixes"),
        }),
        prefixInput,
      );
    } else if (cond.type === "inTargetCollections") {
      const rootOptions = [
        { value: "", label: getString("settings-templates-no-root-limit") },
        ...ctx.collectionNodes.map((n) => ({
          value: String(n.id),
          label: n.path,
        })),
      ];
      fieldsWrap.appendChild(
        createSelect(
          `skip-col-root-${idx}`,
          rootOptions,
          cond.rootCollectionId ? String(cond.rootCollectionId) : "",
          (val) => {
            const num = parseInt(val, 10);
            cond.rootCollectionId =
              Number.isInteger(num) && num > 0 ? num : undefined;
            ctx.saveImmediately();
          },
          doc,
        ),
      );
    } else if (cond.type === "markdownExists") {
      fieldsWrap.appendChild(
        createHtmlElement(doc, "span", {
          className: "ai-tpl-v2-subrow__label",
          textContent: getString("settings-templates-skip-markdown-desc"),
        }),
      );
    }

    const deleteBtn = createButton({
      icon: "trash",
      iconOnly: true,
      label: getString("settings-templates-skip-delete-label"),
      variant: "subtle",
      size: "sm",
      doc: doc,
      onClick: () => {
        draft.skipRules.conditions.splice(idx, 1);
        onListChanged();
        ctx.saveImmediately();
      },
    });

    item.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-skip-item__top",
        children: [condCb, fieldsWrap, deleteBtn],
      }),
    );

    if (cond.type === "inTargetCollections") {
      item.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-collections-hint",
          textContent: getString("settings-templates-skip-collections-hint"),
        }),
      );
      item.appendChild(
        createCollectionMultiPicker(ctx, cond.collectionIds || [], (ids) => {
          cond.collectionIds = ids;
        }),
      );
    }

    item.appendChild(errorEl);
    return item;
  }

  const card = createHtmlElement(doc, "section", {
    className: "ai-tpl-v2-card",
  });

  const head = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__head",
    children: [
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-card__head-left",
        children: [
          createPill(doc, "1", "info", "ai-tpl-v2-card__num"),
          createHtmlElement(doc, "h3", {
            className: "ai-tpl-v2-card__title",
            textContent: getString("settings-templates-v2-step1-title"),
          }),
        ],
      }),
    ],
  });

  const ensureExistingNotes = () => {
    if (!draft.inputs.existingNotes) {
      draft.inputs.existingNotes = {
        enabled: false,
        titlePattern: "",
        matchMode: "template",
        maxChars: 12000,
      };
    }
    return draft.inputs.existingNotes;
  };

  const existingNotesRow = renderExistingNotesRow(draft);
  state.existingNotesRowEl = existingNotesRow;
  const hasCustomFields =
    draft.inputs.itemFields.length > 0 || draft.inputs.extraKeys.length > 0;
  const customFieldsSubRow = renderCustomFieldsSubRow(draft);
  customFieldsSubRow.hidden = !(hasCustomFields || state.customFieldsExpanded);

  const taxonomyChip = createToggleChip({
    label: getString("settings-templates-v2-chip-library-taxonomy"),
    checked: Boolean(
      draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections,
    ),
    doc: doc,
    onChange: (checked) => {
      draft.inputs.libraryAllTags = checked;
      draft.inputs.libraryAllCollections = checked;
      taxonomySubRow.hidden = !checked;
      if (state.libraryAllTagsCbEl) {
        state.libraryAllTagsCbEl.checked = checked;
      }
      if (state.libraryAllCollectionsCbEl) {
        state.libraryAllCollectionsCbEl.checked = checked;
      }
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    },
  });
  state.taxonomyChipEl = taxonomyChip;
  const taxonomySubRow = renderTaxonomySubRow(draft, () => {
    taxonomyChip.setChecked(
      Boolean(
        draft.inputs.libraryAllTags || draft.inputs.libraryAllCollections,
      ),
      false,
    );
  });
  state.taxonomySubRowEl = taxonomySubRow;

  const customFieldsChip = createToggleChip({
    label: getString("settings-templates-v2-chip-custom-fields"),
    checked: hasCustomFields || state.customFieldsExpanded,
    doc: doc,
    onChange: (checked) => {
      state.customFieldsExpanded = checked;
      customFieldsSubRow.hidden = !checked;
    },
  });
  state.customFieldsChipEl = customFieldsChip;
  state.customFieldsSubRowEl = customFieldsSubRow;

  const imagesRow = createHtmlElement(doc, "div", {
    children: [
      createToggleSwitch({
        id: "setting-tpl-send-mineru-images",
        label: getString("settings-template-send-mineru-images"),
        checked: draft.sendMineruImages !== false,
        doc: doc,
        onChange: (checked) => {
          draft.sendMineruImages = checked;
          ctx.saveImmediately();
        },
      }),
    ],
  });
  imagesRow.hidden = (draft.pdfModeOverride || "mineru") !== "mineru";
  const pdfSelect = createSelect(
    "tpl-pdf-mode",
    [
      { value: "mineru", label: "MinerU" },
      { value: "base64", label: getString("endpoint-pdf-base64") },
      { value: "text", label: getString("endpoint-pdf-text") },
    ],
    draft.pdfModeOverride || "mineru",
    (val) => {
      if (val === "base64" || val === "text" || val === "mineru") {
        draft.pdfModeOverride = val;
        imagesRow.hidden = val !== "mineru";
        ctx.saveImmediately();
      }
    },
    doc,
  );
  const pdfRow = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-subrow ai-editor-pdf",
    children: [
      createHtmlElement(doc, "label", {
        textContent: getString("settings-templates-v2-adv-pdf-label"),
      }),
      pdfSelect,
      createHtmlElement(doc, "p", {
        textContent: getString("settings-templates-attachment-help"),
      }),
    ],
  });
  pdfRow.appendChild(imagesRow);
  pdfRow.hidden = !draft.inputs.attachmentFulltext;

  const metadataChip = createToggleChip({
    label: getString("settings-templates-input-metadata"),
    checked: draft.inputs.metadataAndAbstract,
    doc: doc,
    onChange: (checked) => {
      draft.inputs.metadataAndAbstract = checked;
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    },
  });
  state.metadataChipEl = metadataChip;

  const itemTagsChip = createToggleChip({
    label: getString("settings-templates-v2-chip-item-tags"),
    checked: draft.inputs.itemTags,
    doc: doc,
    onChange: (checked) => {
      draft.inputs.itemTags = checked;
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    },
  });
  state.itemTagsChipEl = itemTagsChip;

  const existingNotesChip = createToggleChip({
    label: getString("settings-templates-v2-chip-existing-notes"),
    checked: Boolean(draft.inputs.existingNotes?.enabled),
    doc: doc,
    onChange: (checked) => {
      ensureExistingNotes().enabled = checked;
      existingNotesRow.hidden = !checked;
      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    },
  });
  state.existingNotesChipEl = existingNotesChip;

  const chipRow = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-chip-row",
    children: [
      metadataChip,
      createToggleChip({
        label: getString("settings-templates-v2-chip-pdf"),
        checked: draft.inputs.attachmentFulltext,
        doc: doc,
        onChange: (checked) => {
          draft.inputs.attachmentFulltext = checked;
          pdfRow.hidden = !checked;
          ctx.saveImmediately();
        },
      }),
      itemTagsChip,
      existingNotesChip,
      taxonomyChip,
      customFieldsChip,
    ],
  });

  const body = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__body",
    children: [
      head,
      createHtmlElement(doc, "div", {
        className: "ai-editor-inputs",
        children: [
          createHtmlElement(doc, "span", {
            textContent: getString("settings-editor-inputs"),
          }),
          chipRow,
        ],
      }),
    ],
  });

  card.appendChild(body);
  card.appendChild(pdfRow);
  card.appendChild(taxonomySubRow);
  card.appendChild(customFieldsSubRow);

  card.appendChild(existingNotesRow);
  card.appendChild(renderSkipBar(draft));

  addSectionFold(doc, card, head, draft.inputs, () =>
    [
      draft.inputs.metadataAndAbstract &&
        getString("settings-templates-input-metadata"),
      draft.inputs.attachmentFulltext &&
        getString("settings-templates-v2-chip-pdf"),
      draft.inputs.itemTags &&
        getString("settings-templates-v2-chip-item-tags"),
      draft.inputs.existingNotes?.enabled &&
        getString("settings-templates-v2-chip-existing-notes"),
      draft.inputs.libraryAllTags &&
        getString("settings-templates-v2-chip-library-tags"),
      draft.inputs.libraryAllCollections &&
        getString("settings-templates-v2-chip-library-collections"),
      draft.inputs.itemFields.length > 0 &&
        getString("settings-templates-v2-input-fields-short"),
      draft.inputs.extraKeys.length > 0 &&
        getString("settings-templates-v2-input-extra-short"),
    ]
      .filter(Boolean)
      .join(" · "),
  );
  return card;
}
