import { evaluateSkipRules } from "../../templates/skipRuleEngine";
import { buildTemplateContextSnapshot } from "../../templates/templateContext";
import { createIcon } from "../ui/icons";
import { listStandardFieldOptions } from "../../templates/itemFieldService";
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
  createSegmentedControl,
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

export function skipTypeLabel(cond: SkipCondition) {
  return {
    noteTitleMatch: getString("settings-templates-skip-type-note"),
    fieldNotEmpty: getString("settings-templates-skip-type-field"),
    hasNonEmptyTags: getString("settings-templates-skip-type-tags"),
    inTargetCollections: getString("settings-templates-skip-type-collections"),
    markdownExists: getString("settings-templates-skip-type-markdown"),
    templateOutputExists: getString("settings-skip-output-label"),
    markdownAttachment: getString("settings-skip-markdown-attachment"),
  }[cond.type];
}
export class TemplateInputState {
  skipEditorExpanded = false;
  existingNotesErrorEl: HTMLElement | null = null;
  skipErrorEls = new Map<number, HTMLElement>();
  skipSummaryBtnEl: HTMLButtonElement | null = null;
  metadataChipEl: ToggleChipElement | null = null;
  itemTagsChipEl: ToggleChipElement | null = null;
  existingNotesChipEl: ToggleChipElement | null = null;
  existingNotesRowEl: HTMLElement | null = null;
  libraryAllTagsCbEl: HTMLInputElement | null = null;
  libraryAllCollectionsCbEl: HTMLInputElement | null = null;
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

  function libraryInputRow() {
    const tagsCb = createHtmlElement(doc, "input", {
      id: "setting-tpl-input-all-tags",
      attributes: { type: "checkbox" },
    });
    state.libraryAllTagsCbEl = tagsCb;
    tagsCb.checked = draft.inputs.libraryAllTags;
    tagsCb.addEventListener("change", () => {
      draft.inputs.libraryAllTags = tagsCb.checked;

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

      ctx.refreshAllStepWarnings();
      ctx.saveImmediately();
    });

    return createHtmlElement(doc, "div", {
      className: "ai-editor-inputs",
      children: [
        createHtmlElement(doc, "span", {
          textContent: getString("settings-editor-library"),
        }),
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-chip-row",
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
  }

  function renderCustomFieldsSubRow(draft: ProcessingTemplate): HTMLElement {
    const row = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-subrow ai-tpl-v2-custom-fields-subrow",
    });

    const removeSelected = (key: "itemFields" | "extraKeys", name: string) => {
      draft.inputs[key] = draft.inputs[key].filter((value) => value !== name);
      state.refreshCustomFieldsContent?.();
      ctx.refreshAllStepVarsRows();
      ctx.saveImmediately();
    };
    const labels = new Map(
      listStandardFieldOptions().map((opt) => [opt.name, opt.label]),
    );
    const fieldsPicker =
      ctx.standardFieldPickers.createStandardFieldMultiPicker(
        draft.inputs.itemFields,
        (nextFields) => {
          draft.inputs.itemFields = nextFields;
          fieldsPicker.element.dispatchEvent(
            new doc.defaultView!.Event("selectionupdated"),
          );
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
                (name) => labels.get(name) || name,
                (name) => removeSelected("itemFields", name),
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
                undefined,
                (name) => removeSelected("extraKeys", name),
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
        modeSelect,
        patternInput,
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

    const rules = draft.skipRules;
    const logic = createSegmentedControl({
      doc,
      value: rules.logic,
      ariaLabel: getString("settings-templates-skip-logic-label"),
      options: [
        {
          value: "OR",
          label: getString("settings-templates-v2-skip-logic-or-short"),
        },
        {
          value: "AND",
          label: getString("settings-templates-v2-skip-logic-and-short"),
        },
      ],
      onChange: (v) => {
        rules.logic = v === "AND" ? "AND" : "OR";
        ctx.saveImmediately();
      },
    }).element;
    const enabledCb = createToggleSwitch({
      doc,
      id: "setting-tpl-skip-enabled",
      checked: rules.enabled,
      onChange: (checked) => {
        rules.enabled = checked;
        syncHeader();
        ctx.saveImmediately();
      },
    });
    enabledCb
      .querySelector("input")
      ?.setAttribute(
        "aria-label",
        getString("settings-templates-skip-enabled"),
      );
    const expand = createButton({
      doc,
      label: getString("settings-editor-toggle"),
      icon: "chevron-right",
      iconOnly: true,
      variant: "subtle",
      size: "sm",
      onClick: toggleEditor,
    });
    function syncHeader() {
      const hasRules = rules.conditions.length > 0;
      const open = hasRules && state.skipEditorExpanded;
      editor.hidden = !open;
      summaryBtn.hidden = open;
      summaryBtn.disabled = !hasRules;
      expand.hidden = !hasRules;
      expand.setAttribute("aria-expanded", String(open));
      logic.hidden =
        !open ||
        !rules.enabled ||
        rules.conditions.filter((c) => c.enabled).length < 2;
      bar.classList.toggle("is-disabled", !rules.enabled);
      ctx.updateDynamicSummaries();
    }
    const refreshSkipEditor = () => {
      state.skipErrorEls.clear();
      editor.textContent = "";
      syncHeader();
      if (editor.hidden) return;
      editor.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-explanation",
          textContent: getString("settings-skip-explanation"),
        }),
      );
      rules.conditions.forEach((cond, idx) =>
        editor.appendChild(
          renderSkipConditionRow(
            draft,
            cond,
            idx,
            refreshSkipEditor,
            syncHeader,
          ),
        ),
      );
      const previewResult = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-skip-preview-result",
        attributes: { role: "status" },
      });
      editor.appendChild(
        createButton({
          doc,
          id: "setting-skip-preview",
          label: getString("settings-skip-preview"),
          variant: "secondary",
          size: "sm",
          onClick: () => {
            void (async () => {
              try {
                const selected =
                  Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
                const item = selected.length === 1 ? selected[0] : undefined;
                if (!item || !item.isRegularItem()) {
                  previewResult.textContent = getString(
                    "settings-skip-preview-select",
                  );
                  return;
                }
                const inputsOverride = {
                  ...draft.inputs,
                  metadataAndAbstract: false,
                  itemFields: [],
                  extraKeys: [],
                  existingNotes: undefined,
                  itemTags: false,
                  libraryAllTags: false,
                  libraryAllCollections: false,
                  attachmentFulltext: false,
                };
                const context = await buildTemplateContextSnapshot(
                  draft,
                  item,
                  { inputsOverride },
                );
                const result = await evaluateSkipRules(draft, item, context);
                const active = draft.skipRules.conditions.filter(
                  (condition) => condition.enabled,
                );
                previewResult.textContent =
                  (result.shouldSkip
                    ? getString("settings-skip-preview-skipped")
                    : result.unreadableMarkdown
                      ? getString("settings-skip-preview-unknown")
                      : getString("settings-skip-preview-run")) +
                  "\n" +
                  (result.conditionResults || [])
                    .map(
                      (entry, index) =>
                        `${entry.matched ? "✓" : "✗"} ${skipTypeLabel(active[index])}: ${entry.label}`,
                    )
                    .join("\n") +
                  (result.unreadableMarkdown
                    ? "\n" + getString("settings-skip-unreadable")
                    : "") +
                  "\n" +
                  getString("settings-skip-preview-scope");
                previewResult.style.whiteSpace = "pre-line";
              } catch (error) {
                previewResult.textContent = `${getString("settings-skip-preview-error")}: ${String(error)}`;
              }
            })();
          },
        }),
      );
      editor.appendChild(previewResult);
      ctx.validateAndDisplayErrors(draft);
    };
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
    function toggleEditor() {
      if (draft.skipRules.conditions.length === 0) return;
      state.skipEditorExpanded = !state.skipEditorExpanded;
      refreshSkipEditor();
    }
    summaryBtn.addEventListener("click", toggleEditor);
    state.skipSummaryBtnEl = summaryBtn;

    const addCondition = (cond: SkipCondition) => {
      draft.skipRules.conditions.push(cond);
      draft.skipRules.enabled = true;
      enabledCb.setChecked(true, false);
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
              label: getString("settings-skip-output-label"),
              onClick: () =>
                addCondition({
                  type: "templateOutputExists",
                  mode: "all",
                  enabled: true,
                }),
            },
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
              label: getString("settings-skip-markdown-attachment"),
              onClick: () =>
                addCondition({
                  type: "markdownAttachment",
                  matchMode: "filename",
                  value: "",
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
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-skip-prefix",
              textContent: getString("settings-templates-v2-skip-prefix"),
            }),
            enabledCb,
            summaryBtn,
            logic,
          ],
        }),
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-bar__right",
          children: [addBtn, expand],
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
    syncHeader: () => void,
  ): HTMLElement {
    const item = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-skip-item",
    });

    const typeLabel = skipTypeLabel(cond);
    const type = createHtmlElement(doc, "label", {
      className: "ai-rule-name",
      textContent: typeLabel,
      attributes: { for: `setting-skip-enabled-${idx}` },
    });
    const condCb = createHtmlElement(doc, "input", {
      id: `setting-skip-enabled-${idx}`,
      className: "ai-tpl-v2-skip-checkbox",
      attributes: { type: "checkbox" },
    });
    condCb.checked = cond.enabled;
    condCb.addEventListener("change", () => {
      cond.enabled = condCb.checked;
      syncHeader();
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
            { value: "template", label: getString("settings-skip-note-exact") },
            {
              value: "contains",
              label: getString("settings-templates-v2-notes-match-contains"),
            },
            {
              value: "regex",
              label: getString("settings-templates-v2-notes-match-regex"),
            },
            {
              value: "templateId",
              label: getString("settings-skip-note-template"),
            },
          ],
          cond.matchMode,
          (val) => {
            cond.matchMode =
              val === "regex" || val === "contains" || val === "templateId"
                ? val
                : "template";
            onListChanged();
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const patInput = createInput(
        `skip-note-pat-${idx}`,
        "text",
        cond.pattern,
        cond.matchMode === "templateId"
          ? getString("settings-skip-template-id")
          : getString("settings-templates-input-existing-pattern-placeholder"),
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
            onListChanged();
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const nameInput =
        cond.targetType === "standardField"
          ? createSelect(
              `skip-field-name-${idx}`,
              [
                { value: "", label: getString("settings-skip-select-field") },
                ...listStandardFieldOptions().map((field) => ({
                  value: field.name,
                  label: field.label,
                })),
              ],
              cond.fieldName,
              (value) => {
                cond.fieldName = value;
                ctx.saveImmediately();
              },
              doc,
            )
          : createInput(
              `skip-field-name-${idx}`,
              "text",
              cond.fieldName,
              "Rating",
              doc,
            );
      if (cond.targetType === "extraKey") {
        nameInput.addEventListener("input", () => {
          cond.fieldName = (nameInput as HTMLInputElement).value;
          ctx.scheduleDebouncedSave();
        });
      }
      fieldsWrap.appendChild(nameInput);
    } else if (cond.type === "hasNonEmptyTags") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-tag-mode-${idx}`,
          [
            { value: "any", label: getString("settings-skip-tag-any") },
            { value: "has", label: getString("settings-skip-tag-has") },
            { value: "missing", label: getString("settings-skip-tag-missing") },
          ],
          cond.mode || "any",
          (value) => {
            cond.mode = value === "has" || value === "missing" ? value : "any";
            onListChanged();
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      if (cond.mode === "has" || cond.mode === "missing") {
        const tagInput = createInput(
          `skip-tag-name-${idx}`,
          "text",
          cond.tag || "",
          getString("settings-skip-tag-placeholder"),
          doc,
        );
        tagInput.addEventListener("input", () => {
          cond.tag = tagInput.value;
          ctx.scheduleDebouncedSave();
        });
        fieldsWrap.appendChild(tagInput);
      } else {
        const prefixInput = createInput(
          `skip-tag-prefixes-${idx}`,
          "text",
          (cond.ignorePrefixes || []).join(", "),
          getString("settings-templates-prefix-placeholder"),
          doc,
        );
        prefixInput.addEventListener("input", () => {
          cond.ignorePrefixes = parseCommaList(prefixInput.value);
          ctx.scheduleDebouncedSave();
        });
        fieldsWrap.append(
          createHtmlElement(doc, "span", {
            className: "ai-tpl-v2-subrow__label",
            textContent: getString("settings-templates-prefix-label"),
          }),
          prefixInput,
        );
      }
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
          `skip-col-mode-${idx}`,
          [
            {
              value: "selected",
              label: getString("settings-skip-collection-selected"),
            },
            {
              value: "tree",
              label: getString("settings-skip-collection-tree"),
            },
          ],
          cond.mode || (cond.rootCollectionId ? "tree" : "selected"),
          (value) => {
            cond.mode = value === "tree" ? "tree" : "selected";
            if (value === "tree") {
              cond.rootCollectionId = ctx.collectionNodes[0]?.id;
              cond.collectionIds = [];
            } else {
              cond.rootCollectionId = undefined;
              cond.collectionIds = [];
            }
            onListChanged();
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      if (cond.mode === "tree" || (!cond.mode && cond.rootCollectionId))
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
    } else if (cond.type === "markdownAttachment") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-markdown-mode-${idx}`,
          [
            {
              value: "filename",
              label: getString("settings-skip-markdown-filename"),
            },
            {
              value: "template",
              label: getString("settings-skip-markdown-template"),
            },
          ],
          cond.matchMode,
          (value) => {
            cond.matchMode = value === "template" ? "template" : "filename";
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const input = createInput(
        `skip-markdown-value-${idx}`,
        "text",
        cond.value,
        getString("settings-skip-markdown-value"),
        doc,
      );
      input.addEventListener("input", () => {
        cond.value = input.value;
        ctx.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(input);
    } else if (cond.type === "templateOutputExists") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-output-mode-${idx}`,
          [
            { value: "all", label: getString("settings-skip-output-all") },
            { value: "any", label: getString("settings-skip-output-any") },
          ],
          cond.mode,
          (value) => {
            cond.mode = value === "any" ? "any" : "all";
            ctx.saveImmediately();
          },
          doc,
        ),
      );
      const outputs = draft.finalActions
        .filter(
          (action) =>
            action.type === "writeNote" || action.type === "writeMarkdown",
        )
        .map((action) =>
          action.type === "writeNote"
            ? `${getString("settings-skip-output-note")}: ${action.titleTemplate}`
            : `${getString("settings-skip-output-markdown")}: ${action.destination === "localFolder" ? action.folderPath + "/" : getString("settings-skip-output-attachment")} ${action.fileNameTemplate}`,
        );
      fieldsWrap.appendChild(
        createHtmlElement(doc, "span", {
          textContent: outputs.length
            ? outputs.join(" · ")
            : getString("settings-skip-output-help"),
        }),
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
        children: [condCb, type, fieldsWrap, deleteBtn],
      }),
    );

    if (
      cond.type === "inTargetCollections" &&
      cond.mode !== "tree" &&
      !cond.rootCollectionId
    ) {
      item.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-skip-collections-hint",
          textContent: getString("settings-templates-skip-collections-hint"),
        }),
      );
      fieldsWrap.appendChild(
        createCollectionMultiPicker(
          ctx,
          cond.collectionIds || [],
          (ids) => {
            cond.collectionIds = ids;
          },
          { placeholder: getString("settings-templates-picker-empty") },
        ),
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

  const customFieldsSubRow = renderCustomFieldsSubRow(draft);
  const taxonomySubRow = libraryInputRow();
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

  body.append(pdfRow, existingNotesRow, taxonomySubRow, customFieldsSubRow);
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
