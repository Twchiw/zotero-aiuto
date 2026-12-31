import { listTemplateOutputs } from "../../templates/templateOutputs";
import { inspectTemplateRun } from "../../templates/templateRunPolicy";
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
    allOutputs: getString("template-skip-all-outputs"),
    anyOutput: getString("template-skip-any-output"),
    outputExists: getString("template-skip-output"),
    fieldEmpty: getString("template-skip-empty"),
    fieldContains: getString("template-skip-contains"),
    tagContains: getString("template-skip-tag-text"),
    tagPrefix: getString("template-skip-prefix"),
    outsideTargetCollections: getString("template-skip-outside-collections"),
    noteExists: getString("template-skip-note-exists"),
    noteTitleMatch: getString("settings-templates-skip-type-note"),
    fieldNotEmpty: getString("settings-templates-skip-type-field"),
    hasNonEmptyTags: getString("settings-templates-skip-type-tags"),
    inTargetCollections: getString("settings-templates-skip-type-collections"),
    markdownExists: getString("settings-templates-skip-type-markdown"),
  }[cond.type];
}
export class TemplateInputState {
  refreshOutputs?: () => void;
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
    const policy = createSegmentedControl({
      doc,
      value: draft.runStrategy || "auto",
      ariaLabel: getString("template-run-policy"),
      options: [
        { value: "auto", label: getString("template-run-auto") },
        { value: "always", label: getString("template-run-always") },
        { value: "custom", label: getString("template-run-custom") },
      ],
      onChange: (value) => {
        draft.runStrategy =
          value === "always" || value === "custom" ? value : "auto";
        if (value === "custom") {
          rules.enabled = true;
          enabledCb.setChecked(true, false);
        }
        syncHeader();
        ctx.saveImmediately();
      },
    }).element;
    policy.id = "setting-tpl-run-strategy";
    const outputs = createHtmlElement(doc, "div", {
      className: "ai-tpl-run-outputs",
    });
    const preview = createHtmlElement(doc, "div", {
      className: "ai-tpl-run-preview",
      attributes: { role: "status" },
    });
    let revision = 0;
    const check = createButton({
      doc,
      variant: "secondary",
      size: "sm",
      label: getString("template-run-preview"),
      onClick: async () => {
        const current = ++revision;
        preview.textContent = "";
        try {
          const selected =
            Zotero.getActiveZoteroPane()?.getSelectedItems() || [];
          if (selected.length !== 1 || !selected[0].isRegularItem()) {
            preview.textContent = getString("template-run-select-one");
            return;
          }
          const item = selected[0];
          const decision = await inspectTemplateRun(draft, item);
          if (current !== revision) return;
          const status = decision.shouldSkip
            ? "template-run-skip"
            : decision.resume
              ? "template-run-resume"
              : decision.decisionPending
                ? "template-run-pending"
                : "template-run-execute";
          const checks = (decision.checks || []).map((c) =>
            getString(
              c.unknown
                ? "template-output-pending"
                : c.matched
                  ? "template-condition-matched"
                  : "template-condition-unmatched",
              { args: { label: c.label } },
            ),
          );
          preview.textContent = [
            item.getField("title"),
            getString(status),
            decision.resume ? "" : decision.reason,
            ...checks,
            ...decision.outputs.map((o) =>
              getString(
                o.targetUnknown
                  ? "template-output-pending"
                  : o.exists
                    ? "template-output-present"
                    : "template-output-missing",
                { args: { label: o.label } },
              ),
            ),
          ]
            .filter(Boolean)
            .join("\n");
        } catch {
          if (current === revision)
            preview.textContent = getString("template-run-preview-error");
        }
      },
    });
    check.id = "setting-tpl-run-preview";
    const selectTargets = new Map<SkipCondition, HTMLElement>();
    state.refreshOutputs = () => {
      revision++;
      preview.textContent = "";
      const targets = listTemplateOutputs(draft);
      outputs.textContent =
        targets.map((o) => o.label).join("\n") ||
        getString("template-output-none");
      for (const [condition, wrapper] of selectTargets) {
        if (condition.type !== "outputExists") continue;
        const options = [
          { value: "", label: getString("template-skip-output-select") },
          ...targets.map((o) => ({ value: o.key, label: o.label })),
        ];
        if (
          condition.outputKey &&
          !targets.some((o) => o.key === condition.outputKey)
        ) {
          options.push({
            value: condition.outputKey,
            label: getString("template-skip-output-removed"),
          });
        }
        const select = createSelect(
          `skip-output-${draft.skipRules.conditions.indexOf(condition)}`,
          options,
          condition.outputKey,
          (value) => {
            condition.outputKey = value;
            ctx.saveImmediately();
          },
          doc,
        );
        wrapper.replaceChildren(select);
      }
    };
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
      row.hidden = draft.runStrategy !== "custom";
      outputs.hidden = draft.runStrategy === "always";
      const hasRules = rules.conditions.length > 0 && !row.hidden;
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
      selectTargets.clear();
      editor.textContent = "";
      syncHeader();
      if (editor.hidden) return;
      rules.conditions.forEach((cond, idx) =>
        editor.appendChild(
          renderSkipConditionRow(
            draft,
            cond,
            idx,
            refreshSkipEditor,
            syncHeader,
            selectTargets,
          ),
        ),
      );
      state.refreshOutputs?.();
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
          (
            [
              { type: "allOutputs", enabled: true },
              { type: "anyOutput", enabled: true },
              { type: "outputExists", enabled: true, outputKey: "" },
              { type: "noteExists", enabled: true },
              {
                type: "noteTitleMatch",
                pattern: "[AI] {{title}}",
                matchMode: "template",
                enabled: true,
              },
              {
                type: "fieldNotEmpty",
                targetType: "extraKey",
                fieldName: "",
                enabled: true,
              },
              {
                type: "fieldEmpty",
                targetType: "extraKey",
                fieldName: "",
                enabled: true,
              },
              {
                type: "fieldContains",
                targetType: "extraKey",
                fieldName: "",
                value: "",
                enabled: true,
              },
              {
                type: "hasNonEmptyTags",
                ignorePrefixes: ["AI-"],
                enabled: true,
              },
              { type: "tagContains", value: "", enabled: true },
              { type: "tagPrefix", value: "", enabled: true },
              { type: "inTargetCollections", collectionIds: [], enabled: true },
              {
                type: "outsideTargetCollections",
                collectionIds: [],
                enabled: true,
              },
              { type: "markdownExists", enabled: true },
            ] as SkipCondition[]
          ).map((condition) => ({
            label: skipTypeLabel(condition),
            onClick: () => addCondition(condition),
          })),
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

    bar.append(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-skip-bar__row",
        children: [
          createHtmlElement(doc, "span", {
            textContent: getString("template-run-policy"),
          }),
          policy,
          check,
        ],
      }),
      outputs,
      row,
      editor,
      preview,
    );
    refreshSkipEditor();
    return bar;
  }

  function renderSkipConditionRow(
    draft: ProcessingTemplate,
    cond: SkipCondition,
    idx: number,
    onListChanged: () => void,
    syncHeader: () => void,
    selectTargets: Map<SkipCondition, HTMLElement>,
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

    if (cond.type === "outputExists") {
      selectTargets.set(cond, fieldsWrap);
    }
    if (
      cond.type === "fieldContains" ||
      cond.type === "tagContains" ||
      cond.type === "tagPrefix"
    ) {
      const value = createInput(
        `skip-value-${idx}`,
        "text",
        cond.value || "",
        getString("template-skip-value"),
        doc,
      );
      value.addEventListener("input", () => {
        cond.value = value.value;
        ctx.scheduleDebouncedSave();
      });
      fieldsWrap.appendChild(value);
    }
    if (cond.type === "noteTitleMatch") {
      fieldsWrap.appendChild(
        createSelect(
          `skip-note-mode-${idx}`,
          [
            {
              value: "template",
              label: getString("template-skip-title-exact"),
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
    } else if ("fieldName" in cond) {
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
    } else if (
      cond.type === "inTargetCollections" ||
      cond.type === "outsideTargetCollections"
    ) {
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
        children: [condCb, type, fieldsWrap, deleteBtn],
      }),
    );

    if (
      cond.type === "inTargetCollections" ||
      cond.type === "outsideTargetCollections"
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
