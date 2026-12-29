import { getString } from "../../../utils/locale";
import { listStandardFieldOptions } from "../../templates/itemFieldService";
import {
  type ProcessingTemplate,
  type TemplateAction,
  type WriteFieldAction,
  type WriteFieldActionMode,
  type WriteFieldMapping,
} from "../../templates/types";
import { type CollectionNode } from "../../zoteroItemTaxonomy";
import {
  createButton,
  createDisclosure,
  createFormGroup,
  createInput,
  createSegmentedControl,
  createSelect,
  createToggleSwitch,
} from "../ui/components";
import { createHtmlElement } from "../ui/theme";
import { TemplateStandardFieldPickers } from "./TemplateStandardFieldPickers";
import { renderTitleTemplateVariableRow } from "./TemplateVariables";
import { type TemplateExtraFieldPickers } from "./TemplateExtraFieldPickers";
import {
  type TemplateEditorContext,
  createCollectionMultiPicker,
  createPill,
  parseCommaList,
} from "./TemplateEditorControls";

const NOTE_TITLE_TEMPLATE_CHIPS: string[] = [
  "{{citationKey}}",
  "{{title}}",
  "{{shortTitle}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{date}}",
  "{{templateName}}",
];

const MARKDOWN_FILE_TEMPLATE_CHIPS: string[] = [
  "{{citationKey}}",
  "{{title}}",
  "{{shortTitle}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{date}}",
  "{{templateName}}",
];

export class TemplateOutputState {
  expandedActionMoreKeys = new Set<string>();
  markdownFolderErrorEls = new Map<number, HTMLElement>();
  markdownFileNameErrorEls = new Map<number, HTMLElement>();
}

interface OutputContext extends TemplateEditorContext {
  state: TemplateOutputState;
  collectionNodes: CollectionNode[];
  standardFieldPickers: TemplateStandardFieldPickers;
  extraFieldPickers: TemplateExtraFieldPickers;
  render(): void;
}
export function renderOutputCard(
  ctx: OutputContext,
  draft: ProcessingTemplate,
): HTMLElement {
  const { doc, state } = ctx;
  function renderActionCard(
    draft: ProcessingTemplate,
    action: TemplateAction,
    idx: number,
  ): HTMLElement {
    const card = createHtmlElement(doc, "div", {
      className: "ai-tpl-v2-action-card",
    });

    const stepOptions = draft.steps.map((s) => ({
      value: s.id,
      label: `${s.name} (${s.id})`,
    }));

    const buildStepSelectOptions = (
      currentStepId: string | undefined,
      allowEmpty: boolean,
    ) => {
      const opts = [...stepOptions];
      const trimmed = (currentStepId || "").trim();
      if (!trimmed && allowEmpty) {
        opts.unshift({
          value: "",
          label: getString("settings-templates-action-step-unselected"),
        });
      } else if (trimmed && !opts.some((o) => o.value === trimmed)) {
        opts.push({
          value: trimmed,
          label: getString("settings-templates-action-step-missing", {
            args: { id: trimmed },
          }),
        });
      }
      return opts;
    };

    const makeDeleteBtn = () =>
      createButton({
        icon: "trash",
        iconOnly: true,
        label: getString("settings-templates-action-delete"),
        variant: "subtle",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.splice(idx, 1);
          ctx.saveImmediately();
          ctx.render();
        },
      });

    const appendTaxonomyMode = (
      target: Extract<
        TemplateAction,
        { type: "addTags" | "assignCollections" }
      >,
    ) => {
      const mode = createSelect(
        `act-${target.type}-mode-final-${idx}`,
        [
          {
            value: "append",
            label: getString("settings-templates-v2-mode-append"),
          },
          {
            value: "overwrite",
            label: getString("settings-templates-v2-mode-overwrite"),
          },
        ],
        target.writeMode,
        (value) => {
          target.writeMode = value === "overwrite" ? "overwrite" : "append";
          ctx.saveImmediately();
          ctx.render();
        },
        doc,
      );
      const hint =
        target.type === "addTags"
          ? getString("settings-templates-tags-overwrite-hint")
          : getString("settings-templates-collections-overwrite-hint");
      card.appendChild(
        createFormGroup(
          getString("settings-templates-v2-writefield-mode-aria"),
          mode,
          target.writeMode === "overwrite" ? hint : undefined,
          doc,
        ),
      );
    };

    const moreKey = `${draft.id}:${idx}:${action.type}`;

    if (action.type === "writeNote") {
      const titleInput = createInput(
        `act-note-title-final-${idx}`,
        "text",
        action.titleTemplate,
        getString("settings-templates-v2-action-note-title-placeholder"),
        doc,
      );
      titleInput.addEventListener("input", () => {
        action.titleTemplate = titleInput.value;
        ctx.scheduleDebouncedSave();
      });

      const modeSelect = createSelect(
        `act-note-mode-final-${idx}`,
        [
          {
            value: "overwrite",
            label: getString("settings-templates-v2-mode-overwrite"),
          },
          {
            value: "append",
            label: getString("settings-templates-v2-mode-append"),
          },
          {
            value: "createNew",
            label: getString("settings-templates-v2-mode-create-new"),
          },
        ],
        action.writeMode,
        (val) => {
          action.writeMode =
            val === "append" || val === "createNew" ? val : "overwrite";
          ctx.saveImmediately();
        },
        doc,
      );

      const tagsInput = createInput(
        `act-note-tags-final-${idx}`,
        "text",
        (action.noteTags || [])
          .filter((tag) => !tag.toLowerCase().startsWith("ai-template:"))
          .join(", "),
        getString("settings-templates-v2-action-note-tags-placeholder"),
        doc,
      );
      tagsInput.addEventListener("input", () => {
        action.noteTags = parseCommaList(tagsInput.value);
        ctx.scheduleDebouncedSave();
      });

      const noteField = (label: string, input: HTMLInputElement) =>
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-field",
          children: [
            createHtmlElement(doc, "label", {
              className: "ai-tpl-v2-field__label",
              textContent: label,
              attributes: { for: input.id },
            }),
            input,
          ],
        });

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-note-grid",
          children: [
            createPill(
              doc,
              getString("settings-templates-v2-action-note-pill"),
              "info",
            ),
            noteField(
              getString("settings-templates-v2-action-note-title-label"),
              titleInput,
            ),
            modeSelect,
            noteField(
              getString("settings-templates-v2-action-note-tags-label"),
              tagsInput,
            ),
            makeDeleteBtn(),
          ],
        }),
      );
      card.appendChild(
        renderTitleTemplateVariableRow(
          doc,
          draft,
          titleInput,
          NOTE_TITLE_TEMPLATE_CHIPS,
          (val) => {
            action.titleTemplate = val;
            ctx.saveImmediately();
          },
        ),
      );

      const hasChapterLoop = draft.steps.some((s) => s.mode === "chapter_loop");
      if (hasChapterLoop || action.enableSlotResume) {
        const slotToggle = createToggleSwitch({
          id: `setting-act-note-slot-final-${idx}`,
          checked: Boolean(action.enableSlotResume),
          doc: doc,
          onChange: (checked) => {
            action.enableSlotResume = checked;
            ctx.saveImmediately();
          },
        });
        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-v2-slot-resume-short",
                ),
              }),
              slotToggle,
            ],
          }),
        );
      }

      if (draft.steps.length > 1 || action.contentSource === "step") {
        const stepSelect = createSelect(
          `act-note-step-final-${idx}`,
          buildStepSelectOptions(action.stepId, false),
          action.stepId || stepOptions[0]?.value || "",
          (val) => {
            action.stepId = val;
            ctx.saveImmediately();
          },
          doc,
        );
        stepSelect.hidden = action.contentSource !== "step";

        const srcSelect = createSelect(
          `act-note-src-final-${idx}`,
          [
            {
              value: "merged",
              label: getString("settings-templates-source-merged"),
            },
            {
              value: "step",
              label: getString("settings-templates-source-step"),
            },
          ],
          action.contentSource,
          (val) => {
            action.contentSource = val === "step" ? "step" : "merged";
            if (
              action.contentSource === "step" &&
              !action.stepId &&
              stepOptions.length > 0
            ) {
              action.stepId = stepOptions[0].value;
              stepSelect.setValue(action.stepId);
            }
            stepSelect.hidden = action.contentSource !== "step";
            ctx.saveImmediately();
          },
          doc,
        );

        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-action-content-source",
                ),
              }),
              createHtmlElement(doc, "div", {
                className: "ai-tpl-v2-action-inline-left",
                children: [srcSelect, stepSelect],
              }),
            ],
          }),
        );
      }
    } else if (action.type === "writeMarkdown") {
      const cardHeader = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-action-subrow",
        children: [
          createPill(
            doc,
            getString("settings-templates-v2-action-md-pill"),
            "info",
          ),
          makeDeleteBtn(),
        ],
      });
      card.appendChild(cardHeader);

      const destSegment = createSegmentedControl({
        options: [
          {
            value: "localFolder",
            label: getString("settings-templates-v2-action-md-dest-local"),
          },
          {
            value: "attachment",
            label: getString("settings-templates-v2-action-md-dest-attachment"),
          },
        ],
        value: action.destination,
        doc: doc,
        onChange: (val) => {
          action.destination =
            val === "attachment" ? "attachment" : "localFolder";
          ctx.saveImmediately();
          ctx.render();
        },
      });
      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-subrow",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-v2-action-md-dest-label",
              ),
            }),
            destSegment.element,
          ],
        }),
      );

      if (action.destination === "localFolder") {
        const folderInput = createInput(
          `act-md-folder-final-${idx}`,
          "text",
          action.folderPath || "",
          getString("settings-templates-v2-action-md-folder-placeholder"),
          doc,
        );
        folderInput.addEventListener("input", () => {
          action.folderPath = folderInput.value.trim();
          ctx.scheduleDebouncedSave();
        });

        const folderErrorEl = createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-inline-error",
          attributes: { role: "alert" },
        });
        folderErrorEl.hidden = true;
        state.markdownFolderErrorEls.set(idx, folderErrorEl);

        const pickFolderBtn = createButton({
          label: getString("settings-templates-v2-action-md-folder-pick"),
          variant: "secondary",
          size: "sm",
          doc: doc,
          onClick: async () => {
            try {
              if (
                typeof ChromeUtils !== "undefined" &&
                typeof ChromeUtils.importESModule === "function"
              ) {
                const { FilePicker } = ChromeUtils.importESModule(
                  "chrome://zotero/content/modules/filePicker.mjs",
                );
                const fp = new FilePicker();
                const parentWin = doc.defaultView || Zotero.getMainWindow();
                fp.init(
                  parentWin,
                  getString(
                    "settings-templates-v2-action-md-folder-picker-title",
                  ),
                  fp.modeGetFolder,
                );
                const result = await fp.show();
                if (result === fp.returnOK) {
                  const picked =
                    typeof fp.file === "string" ? fp.file : fp.file?.path;
                  if (picked) {
                    action.folderPath = picked;
                    folderInput.value = picked;
                    ctx.saveImmediately();
                  }
                }
              }
            } catch {
              // ignore picker failure in headless/test environments
            }
          },
        });

        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(doc, "label", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-v2-action-md-folder-label",
                ),
                attributes: { for: folderInput.id },
              }),
              createHtmlElement(doc, "div", {
                className: "ai-tpl-v2-action-inline-left",
                children: [folderInput, pickFolderBtn],
              }),
            ],
          }),
        );
        card.appendChild(folderErrorEl);
      }

      const fileInput = createInput(
        `act-md-file-final-${idx}`,
        "text",
        action.fileNameTemplate || "",
        getString(
          action.destination === "localFolder"
            ? "settings-templates-v2-action-md-file-placeholder-local"
            : "settings-templates-v2-action-md-file-placeholder-attachment",
        ),
        doc,
      );
      fileInput.addEventListener("input", () => {
        action.fileNameTemplate = fileInput.value;
        ctx.scheduleDebouncedSave();
      });

      const fileErrorEl = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-inline-error",
        attributes: { role: "alert" },
      });
      fileErrorEl.hidden = true;
      state.markdownFileNameErrorEls.set(idx, fileErrorEl);

      const modeSelect = createSelect(
        `act-md-mode-final-${idx}`,
        [
          {
            value: "overwrite",
            label: getString("settings-templates-v2-mode-overwrite"),
          },
          {
            value: "append",
            label: getString("settings-templates-v2-mode-append"),
          },
          {
            value: "createNew",
            label: getString("settings-templates-v2-mode-create-new"),
          },
        ],
        action.writeMode,
        (val) => {
          action.writeMode =
            val === "append" || val === "createNew" ? val : "overwrite";
          ctx.saveImmediately();
        },
        doc,
      );

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-subrow",
          children: [
            createHtmlElement(doc, "label", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-v2-action-md-file-label",
              ),
              attributes: { for: fileInput.id },
            }),
            createHtmlElement(doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [fileInput, modeSelect],
            }),
          ],
        }),
      );
      card.appendChild(fileErrorEl);

      if (action.destination === "localFolder") {
        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-hint",
            textContent: getString(
              "settings-templates-v2-action-md-subdir-hint",
            ),
          }),
        );
      }

      card.appendChild(
        renderTitleTemplateVariableRow(
          doc,
          draft,
          fileInput,
          MARKDOWN_FILE_TEMPLATE_CHIPS,
          (val) => {
            action.fileNameTemplate = val;
            ctx.saveImmediately();
          },
        ),
      );

      if (action.destination === "attachment") {
        const tagsInput = createInput(
          `act-md-tags-final-${idx}`,
          "text",
          (action.attachmentTags || [])
            .filter((tag) => !tag.toLowerCase().startsWith("ai-template:"))
            .join(", "),
          getString("settings-templates-v2-action-md-tags-placeholder"),
          doc,
        );
        tagsInput.addEventListener("input", () => {
          action.attachmentTags = parseCommaList(tagsInput.value);
          ctx.scheduleDebouncedSave();
        });
        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(doc, "label", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-v2-action-md-tags-label",
                ),
                attributes: { for: tagsInput.id },
              }),
              tagsInput,
            ],
          }),
        );
      }

      if (draft.steps.length > 1 || action.contentSource === "step") {
        const stepSelect = createSelect(
          `act-md-step-final-${idx}`,
          buildStepSelectOptions(action.stepId, false),
          action.stepId || stepOptions[0]?.value || "",
          (val) => {
            action.stepId = val;
            ctx.saveImmediately();
          },
          doc,
        );
        stepSelect.hidden = action.contentSource !== "step";

        const srcSelect = createSelect(
          `act-md-src-final-${idx}`,
          [
            {
              value: "merged",
              label: getString("settings-templates-source-merged"),
            },
            {
              value: "step",
              label: getString("settings-templates-source-step"),
            },
          ],
          action.contentSource,
          (val) => {
            action.contentSource = val === "step" ? "step" : "merged";
            if (
              action.contentSource === "step" &&
              !action.stepId &&
              stepOptions.length > 0
            ) {
              action.stepId = stepOptions[0].value;
              stepSelect.setValue(action.stepId);
            }
            stepSelect.hidden = action.contentSource !== "step";
            ctx.saveImmediately();
          },
          doc,
        );

        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-subrow",
            children: [
              createHtmlElement(doc, "span", {
                className: "ai-tpl-v2-action-subrow__label",
                textContent: getString(
                  "settings-templates-action-content-source",
                ),
              }),
              createHtmlElement(doc, "div", {
                className: "ai-tpl-v2-action-inline-left",
                children: [srcSelect, stepSelect],
              }),
            ],
          }),
        );
      }
    } else if (action.type === "addTags") {
      const sourceSelect = createSelect(
        `act-tag-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val;
          ctx.saveImmediately();
        },
        doc,
      );
      const allowCreateToggle = createToggleSwitch({
        id: `setting-act-tag-create-final-${idx}`,
        checked: action.allowCreateNew,
        label: getString("settings-templates-action-allow-create-tag"),
        doc: doc,
        onChange: (checked) => {
          action.allowCreateNew = checked;
          ctx.saveImmediately();
        },
      });

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-inline-row",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [
                createPill(
                  doc,
                  getString("settings-templates-v2-action-tags-pill"),
                  "indigo",
                ),
                sourceSelect,
                allowCreateToggle,
              ],
            }),
            makeDeleteBtn(),
          ],
        }),
      );

      appendTaxonomyMode(action);
      const exInput = createInput(
        `act-tag-ex-final-${idx}`,
        "text",
        (action.excludeTagPrefixes || []).join(", "),
        "AI-",
        doc,
      );
      exInput.addEventListener("input", () => {
        action.excludeTagPrefixes = parseCommaList(exInput.value);
        ctx.scheduleDebouncedSave();
      });

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-more",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-action-more"),
              content: createFormGroup(
                getString("settings-templates-skip-ignore-prefixes"),
                exInput,
                undefined,
                doc,
              ),
              expanded: state.expandedActionMoreKeys.has(moreKey),
              doc: doc,
              onToggle: (open) => {
                if (open) state.expandedActionMoreKeys.add(moreKey);
                else state.expandedActionMoreKeys.delete(moreKey);
              },
            }).root,
          ],
        }),
      );
    } else if (action.type === "assignCollections") {
      const sourceSelect = createSelect(
        `act-col-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val;
          ctx.saveImmediately();
        },
        doc,
      );
      const allowMultipleToggle = createToggleSwitch({
        id: `setting-act-col-multi-final-${idx}`,
        checked: action.allowMultiple,
        label: getString("settings-templates-action-allow-multiple"),
        doc: doc,
        onChange: (checked) => {
          action.allowMultiple = checked;
          ctx.saveImmediately();
        },
      });

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-inline-row",
          children: [
            createHtmlElement(doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [
                createPill(
                  doc,
                  getString("settings-templates-v2-action-collections-pill"),
                  "indigo",
                ),
                sourceSelect,
                allowMultipleToggle,
              ],
            }),
            makeDeleteBtn(),
          ],
        }),
      );

      appendTaxonomyMode(action);
      const moreBody = createHtmlElement(doc, "div", {});
      moreBody.appendChild(
        createFormGroup(
          getString("settings-templates-action-scope-collections"),
          createCollectionMultiPicker(
            ctx,
            action.scopeCollectionIds || [],
            (ids) => {
              action.scopeCollectionIds = ids;
            },
          ),
          undefined,
          doc,
        ),
      );
      moreBody.appendChild(
        createFormGroup(
          getString("settings-templates-action-exclude-collections"),
          createCollectionMultiPicker(
            ctx,
            action.excludedCollectionIds || [],
            (ids) => {
              action.excludedCollectionIds = ids;
            },
          ),
          undefined,
          doc,
        ),
      );

      const createSubWrap = createHtmlElement(doc, "div", {
        className: "ai-tpl-conditional-wrap",
      });
      createSubWrap.hidden = !action.allowCreateSubcollection;
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-create-parents"),
          createCollectionMultiPicker(ctx, [], () => {}, {
            allowRootNull: true,
            selectedNullableIds: action.createUnderParentIds || [],
            onChangeNullable: (ids) => {
              action.createUnderParentIds = ids;
            },
          }),
          undefined,
          doc,
        ),
      );

      const depthInput = createInput(
        `act-col-depth-final-${idx}`,
        "number",
        String(action.maxNewDepth || 1),
        "1",
        doc,
      );
      depthInput.min = "1";
      depthInput.addEventListener("input", () => {
        const n = parseInt(depthInput.value, 10);
        action.maxNewDepth = Number.isFinite(n) && n >= 1 ? n : 1;
        ctx.scheduleDebouncedSave();
      });
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-max-depth"),
          depthInput,
          undefined,
          doc,
        ),
      );

      moreBody.appendChild(
        createToggleSwitch({
          id: `setting-act-col-create-sub-final-${idx}`,
          checked: action.allowCreateSubcollection,
          label: getString("settings-templates-action-allow-create-sub"),
          doc: doc,
          onChange: (checked) => {
            action.allowCreateSubcollection = checked;
            createSubWrap.hidden = !checked;
            ctx.saveImmediately();
          },
        }),
      );
      moreBody.appendChild(createSubWrap);

      if (action.writeMode !== "overwrite") {
        moreBody.appendChild(
          createFormGroup(
            getString("settings-templates-action-remove-sources"),
            createCollectionMultiPicker(
              ctx,
              action.removeFromSourceCollectionIds || [],
              (ids) => {
                action.removeFromSourceCollectionIds = ids;
              },
            ),
            undefined,
            doc,
          ),
        );
      }
      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-more",
          children: [
            createDisclosure({
              title: getString("settings-templates-v2-action-more"),
              content: moreBody,
              expanded: state.expandedActionMoreKeys.has(moreKey),
              doc: doc,
              onToggle: (open) => {
                if (open) state.expandedActionMoreKeys.add(moreKey);
                else state.expandedActionMoreKeys.delete(moreKey);
              },
            }).root,
          ],
        }),
      );
    } else if (action.type === "writeField") {
      renderWriteFieldActionCard(
        card,
        draft,
        action,
        idx,
        stepOptions,
        buildStepSelectOptions,
        makeDeleteBtn,
      );
    }

    return card;
  }

  function renderWriteFieldActionCard(
    card: HTMLElement,
    draft: ProcessingTemplate,
    action: WriteFieldAction,
    idx: number,
    stepOptions: Array<{ value: string; label: string }>,
    buildStepSelectOptions: (
      currentStepId: string | undefined,
      allowEmpty: boolean,
    ) => Array<{ value: string; label: string }>,
    makeDeleteBtn: () => HTMLButtonElement,
  ): void {
    const currentMode: WriteFieldActionMode =
      action.mode === "json" ? "json" : "text";
    const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";

    const modeSwitch = createSegmentedControl<WriteFieldActionMode>({
      ariaLabel: getString("settings-templates-v2-writefield-mode-aria"),
      value: currentMode,
      options: [
        {
          value: "text",
          label: getString("settings-templates-v2-writefield-mode-text"),
        },
        {
          value: "json",
          label: getString("settings-templates-v2-writefield-mode-json"),
        },
      ],
      doc: doc,
      onChange: (nextMode) => {
        action.mode = nextMode;
        if (nextMode === "json") {
          if (!Array.isArray(action.mappings) || action.mappings.length === 0) {
            action.mappings = [
              {
                jsonKey: "",
                targetType: "extraKey",
                fieldName: "",
                writeMode: "overwrite",
              },
            ];
          }
          if (!action.sourceStepId?.trim() && lastStepId) {
            action.sourceStepId = lastStepId;
          }
        }
        ctx.saveImmediately();
        ctx.render();
      },
    });
    modeSwitch.element.classList.add("ai-tpl-v2-wf-mode-switch");

    card.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-action-inline-row ai-tpl-v2-wf-header",
        children: [
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-action-inline-left",
            children: [
              createPill(
                doc,
                getString("settings-templates-v2-action-field-pill"),
                "default",
              ),
              modeSwitch.element,
            ],
          }),
          makeDeleteBtn(),
        ],
      }),
    );

    if (currentMode === "json") {
      if (!Array.isArray(action.mappings)) {
        action.mappings = [];
      }

      const sourceStepSelect = createSelect(
        `act-fld-source-step-final-${idx}`,
        buildStepSelectOptions(action.sourceStepId, true),
        action.sourceStepId || "",
        (val) => {
          action.sourceStepId = val || "";
          delete action.stepId;
          ctx.saveImmediately();
        },
        doc,
      );

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-subrow ai-tpl-v2-wf-source-row",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-v2-writefield-source-step",
              ),
            }),
            sourceStepSelect,
          ],
        }),
      );

      const table = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-mapping-table",
      });

      const tableHeader = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-mapping-head",
        children: [
          createHtmlElement(doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-json-key",
            ),
          }),
          createHtmlElement(doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-target-type",
            ),
          }),
          createHtmlElement(doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-target-field",
            ),
          }),
          createHtmlElement(doc, "span", {
            textContent: getString(
              "settings-templates-v2-mapping-col-write-mode",
            ),
          }),
          createHtmlElement(doc, "span"),
        ],
      });
      table.appendChild(tableHeader);

      const mappings = action.mappings;
      mappings.forEach((mapping: WriteFieldMapping, mIdx: number) => {
        const jsonKeyInput = createInput(
          `act-fld-map-key-${idx}-${mIdx}`,
          "text",
          mapping.jsonKey,
          "Summary",
          doc,
        );
        jsonKeyInput.addEventListener("input", () => {
          mapping.jsonKey = jsonKeyInput.value;
          ctx.scheduleDebouncedSave();
        });

        const targetSelect = createSelect(
          `act-fld-map-target-${idx}-${mIdx}`,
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
          mapping.targetType,
          (val) => {
            const nextType = val === "extraKey" ? "extraKey" : "standardField";
            mapping.targetType = nextType;
            if (
              nextType === "standardField" &&
              !listStandardFieldOptions().some(
                (opt) => opt.name === mapping.fieldName,
              )
            ) {
              mapping.fieldName = "";
            }
            ctx.saveImmediately();
            ctx.render();
          },
          doc,
        );

        const fieldPickerEl =
          mapping.targetType === "standardField"
            ? ctx.standardFieldPickers.createStandardFieldSinglePicker(
                mapping.fieldName,
                (val) => {
                  mapping.fieldName = val;
                  ctx.saveImmediately();
                },
                `act-fld-map-name-${idx}-${mIdx}`,
              )
            : ctx.extraFieldPickers.createExtraKeySinglePicker(
                mapping.fieldName,
                (val) => {
                  mapping.fieldName = val;
                  ctx.scheduleDebouncedSave();
                },
                () => ctx.saveImmediately(),
                `act-fld-map-name-${idx}-${mIdx}`,
                () => draft.inputs.extraKeys,
              );

        const writeModeSelect = createSelect(
          `act-fld-map-mode-${idx}-${mIdx}`,
          [
            {
              value: "overwrite",
              label: getString("settings-templates-v2-mode-overwrite"),
            },
            {
              value: "append",
              label: getString("settings-templates-v2-mode-append"),
            },
          ],
          mapping.writeMode,
          (val) => {
            mapping.writeMode = val === "append" ? "append" : "overwrite";
            ctx.saveImmediately();
          },
          doc,
        );

        const deleteRowBtn = createButton({
          icon: "trash",
          iconOnly: true,
          label: getString("settings-templates-v2-mapping-delete"),
          variant: "subtle",
          size: "sm",
          doc: doc,
          onClick: () => {
            mappings.splice(mIdx, 1);
            ctx.saveImmediately();
            ctx.render();
          },
        });

        table.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-tpl-v2-mapping-row",
            children: [
              jsonKeyInput,
              targetSelect,
              fieldPickerEl,
              writeModeSelect,
              deleteRowBtn,
            ],
          }),
        );
      });

      const addMappingBtn = createButton({
        label: getString("settings-templates-v2-mapping-add"),
        variant: "secondary",
        size: "sm",
        className: "ai-tpl-v2-mapping-add-btn",
        doc: doc,
        onClick: () => {
          mappings.push({
            jsonKey: "",
            targetType: "extraKey",
            fieldName: "",
            writeMode: "overwrite",
          });
          ctx.saveImmediately();
          ctx.render();
        },
      });

      card.append(
        table,
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-mapping-footer",
          children: [addMappingBtn],
        }),
      );
      return;
    }

    // Plain text single-target mode
    const targetSelect = createSelect(
      `act-fld-target-final-${idx}`,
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
      action.targetType,
      (val) => {
        const nextType = val === "extraKey" ? "extraKey" : "standardField";
        action.targetType = nextType;
        if (
          nextType === "standardField" &&
          !listStandardFieldOptions().some(
            (opt) => opt.name === action.fieldName,
          )
        ) {
          action.fieldName = "";
        }
        ctx.saveImmediately();
        ctx.render();
      },
      doc,
    );

    const targetPickerEl =
      action.targetType === "standardField"
        ? ctx.standardFieldPickers.createStandardFieldSinglePicker(
            action.fieldName,
            (val) => {
              action.fieldName = val;
              ctx.saveImmediately();
            },
            `act-fld-name-final-${idx}`,
          )
        : ctx.extraFieldPickers.createExtraKeySinglePicker(
            action.fieldName,
            (val) => {
              action.fieldName = val;
              ctx.scheduleDebouncedSave();
            },
            () => ctx.saveImmediately(),
            `act-fld-name-final-${idx}`,
            () => draft.inputs.extraKeys,
          );

    const modeSelect = createSelect(
      `act-fld-mode-final-${idx}`,
      [
        {
          value: "overwrite",
          label: getString("settings-templates-v2-mode-overwrite"),
        },
        {
          value: "append",
          label: getString("settings-templates-v2-mode-append"),
        },
      ],
      action.writeMode,
      (val) => {
        action.writeMode = val === "append" ? "append" : "overwrite";
        ctx.saveImmediately();
      },
      doc,
    );

    card.appendChild(
      createHtmlElement(doc, "div", {
        className:
          "ai-tpl-v2-action-field-grid ai-tpl-v2-action-field-grid--text",
        children: [targetSelect, targetPickerEl, modeSelect],
      }),
    );

    if (draft.steps.length > 1 || action.contentSource === "step") {
      const stepSelect = createSelect(
        `act-fld-step-final-${idx}`,
        buildStepSelectOptions(action.stepId, false),
        action.stepId || stepOptions[0]?.value || "",
        (val) => {
          action.stepId = val;
          ctx.saveImmediately();
        },
        doc,
      );
      stepSelect.hidden = action.contentSource !== "step";

      const srcSelect = createSelect(
        `act-fld-src-final-${idx}`,
        [
          {
            value: "merged",
            label: getString("settings-templates-source-merged"),
          },
          {
            value: "step",
            label: getString("settings-templates-source-step"),
          },
        ],
        action.contentSource,
        (val) => {
          action.contentSource = val === "step" ? "step" : "merged";
          if (
            action.contentSource === "step" &&
            !action.stepId &&
            stepOptions.length > 0
          ) {
            action.stepId = stepOptions[0].value;
            stepSelect.setValue(action.stepId);
          }
          stepSelect.hidden = action.contentSource !== "step";
          ctx.saveImmediately();
        },
        doc,
      );

      card.appendChild(
        createHtmlElement(doc, "div", {
          className: "ai-tpl-v2-action-subrow",
          children: [
            createHtmlElement(doc, "span", {
              className: "ai-tpl-v2-action-subrow__label",
              textContent: getString(
                "settings-templates-action-content-source",
              ),
            }),
            createHtmlElement(doc, "div", {
              className: "ai-tpl-v2-action-inline-left",
              children: [srcSelect, stepSelect],
            }),
          ],
        }),
      );
    }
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
          createPill(doc, "3", "info", "ai-tpl-v2-card__num"),
          createHtmlElement(doc, "h3", {
            className: "ai-tpl-v2-card__title",
            textContent: getString("settings-templates-v2-step3-title"),
          }),
        ],
      }),
    ],
  });

  const actionsList = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-actions-list",
  });

  if (draft.finalActions.length === 0) {
    actionsList.appendChild(
      createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-action-empty",
        textContent: getString("settings-templates-v2-output-empty"),
      }),
    );
  } else {
    draft.finalActions.forEach((action, idx) => {
      actionsList.appendChild(renderActionCard(draft, action, idx));
    });
  }

  const body = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__body",
    children: [head, actionsList],
  });

  const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";
  const outAdd = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-out-add",
    children: [
      createHtmlElement(doc, "span", {
        className: "ai-tpl-v2-out-add__label",
        textContent: getString("settings-templates-v2-output-add-label"),
      }),
      createButton({
        label: getString("settings-templates-action-add-note"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "writeNote",
            titleTemplate: "[AI] {{title}}",
            noteTags: [],
            writeMode: "overwrite",
            contentSource: "merged",
          });
          ctx.saveImmediately();
          ctx.render();
        },
      }),
      createButton({
        label: getString("settings-templates-action-add-markdown"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "writeMarkdown",
            destination: "localFolder",
            folderPath: "",
            fileNameTemplate: "{{citationKey}} - {{title}}.md",
            attachmentTags: [],
            writeMode: "overwrite",
            contentSource: "merged",
          });
          const hasMarkdownSkip = draft.skipRules.conditions.some(
            (c) => c.type === "markdownExists",
          );
          if (!hasMarkdownSkip) {
            const wasEmpty = draft.skipRules.conditions.length === 0;
            draft.skipRules.conditions.push({
              type: "markdownExists",
              enabled: true,
            });
            if (wasEmpty) {
              draft.skipRules.enabled = true;
            }
          }
          ctx.render();
          ctx.saveImmediately();
        },
      }),
      createButton({
        label: getString("settings-templates-action-add-tags"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "addTags",
            sourceStepId: lastStepId,
            allowCreateNew: false,
            writeMode: "append",
            excludeTagPrefixes: ["AI-"],
          });
          ctx.saveImmediately();
          ctx.render();
        },
      }),
      createButton({
        label: getString("settings-templates-action-add-collections"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "assignCollections",
            writeMode: "append",
            sourceStepId: lastStepId,
            allowMultiple: true,
            allowCreateSubcollection: false,
            maxNewDepth: 1,
          });
          ctx.saveImmediately();
          ctx.render();
        },
      }),
      createButton({
        label: getString("settings-templates-action-add-field"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "writeField",
            mode: "text",
            targetType: "extraKey",
            fieldName: "",
            writeMode: "overwrite",
            contentSource: "merged",
            sourceStepId: lastStepId,
            mappings: [],
          });
          ctx.saveImmediately();
          ctx.render();
        },
      }),
    ],
  });

  card.append(body, outAdd);
  return card;
}
