import { editorFold, editorMenu } from "./TemplateEditorControls";
import { createIcon } from "../ui/icons";
import { getString } from "../../../utils/locale";
import { listStandardFieldOptions } from "../../templates/itemFieldService";
import { needsRuntimeContext } from "../../templates/templateRenderer";
import {
  nextNoteTitleTemplate,
  type ProcessingTemplate,
  type TemplateAction,
  type WriteFieldAction,
  type WriteFieldActionMode,
  type WriteFieldMapping,
} from "../../templates/types";
import { type CollectionNode } from "../../zoteroItemTaxonomy";
import {
  createButton,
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
  addSectionFold,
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
  outputErrorEl?: HTMLElement;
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
  const row = (...children: HTMLElement[]) =>
    createHtmlElement(doc, "div", {
      className: "ai-taxonomy-row",
      children,
    });
  const field = (text: string, input: HTMLElement) => {
    const control = input.querySelector("button") || input;
    control.setAttribute("aria-label", text);
    return createHtmlElement(doc, "div", {
      className: "ai-taxonomy-field",
      children: [
        createHtmlElement(doc, "label", {
          textContent: text,
          attributes: control.id ? { for: control.id } : undefined,
        }),
        input,
      ],
    });
  };

  const writeMode = (
    id: string,
    target: TemplateAction | WriteFieldMapping,
  ) => {
    const options = [
      {
        value: "append",
        label: getString("settings-templates-v2-mode-append"),
      },
      {
        value: "overwrite",
        label: getString("settings-templates-v2-mode-overwrite"),
      },
    ];
    if (
      "type" in target &&
      (target.type === "writeNote" || target.type === "writeMarkdown")
    )
      options.push({
        value: "createNew",
        label: getString("settings-templates-v2-mode-create-new"),
      });
    if (!("type" in target) || target.type === "writeField") {
      options.push({
        value: "fillEmpty",
        label: getString("settings-templates-v2-mode-fill-empty"),
      });
    }
    const el = createSegmentedControl({
      doc,
      options,
      value: target.writeMode,
      ariaLabel: getString("settings-templates-v2-writefield-mode-aria"),
      onChange: (v) => {
        if (
          v === "createNew" &&
          "type" in target &&
          (target.type === "writeNote" || target.type === "writeMarkdown")
        )
          target.writeMode = v;
        else if (
          v === "fillEmpty" &&
          (!("type" in target) || target.type === "writeField")
        )
          target.writeMode = v;
        else target.writeMode = v === "append" ? "append" : "overwrite";
        ctx.saveImmediately();
        if (
          "type" in target &&
          (target.type === "addTags" || target.type === "assignCollections")
        )
          ctx.render();
      },
    }).element;
    el.id = id;
    return el;
  };
  const titles = {
    writeNote: getString("settings-templates-v2-action-note-pill"),
    writeMarkdown: getString("settings-templates-v2-action-md-pill"),
    writeField: getString("settings-templates-v2-action-field-pill"),
    addTags: getString("settings-templates-v2-action-tags-pill"),
    assignCollections: getString(
      "settings-templates-v2-action-collections-pill",
    ),
  };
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
      label:
        s.name && draft.steps.filter((t) => t.name === s.name).length === 1
          ? s.name
          : `${s.name} (${s.id})`,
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

    const icons = {
      writeNote: "file-text",
      writeMarkdown: "download",
      writeField: "layers",
      addTags: "filter",
      assignCollections: "folder",
    } as const;
    card.classList.add("ai-output");
    const strict =
      action.type === "assignCollections" ||
      action.type === "addTags" ||
      (action.type === "writeField" && action.mode === "json");
    const current = strict
      ? action.sourceStepId
      : action.contentSource === "step"
        ? action.stepId
        : undefined;
    const opts = buildStepSelectOptions(current, strict);
    const merged = getString("settings-editor-merged");
    if (!strict) opts.unshift({ value: "", label: merged });
    const source = createSelect(
      action.type === "writeField"
        ? `act-fld-source-step-final-${idx}`
        : `act-${action.type}-step-final-${idx}`,
      opts,
      current || "",
      (v) => {
        if (strict) {
          action.sourceStepId = v;
          if (action.type === "writeField") delete action.stepId;
        } else {
          action.contentSource = v ? "step" : "merged";
          action.stepId = v || undefined;
        }
        source.title = v || merged;
        ctx.saveImmediately();
      },
      doc,
    );
    source.title = current || (!strict ? merged : "");
    const fold = editorFold(doc, card, action, () => {
      const id = strict
        ? action.sourceStepId
        : action.contentSource === "step"
          ? action.stepId
          : "";
      const label =
        draft.steps.find((s) => s.id === id)?.name ||
        id ||
        (strict
          ? getString("settings-templates-action-step-unselected")
          : merged);
      const mode =
        action.type === "writeField" && action.mode === "json"
          ? `JSON · ${action.mappings?.length || 0}`
          : action.writeMode === "fillEmpty"
            ? getString("settings-templates-v2-mode-fill-empty")
            : action.writeMode === "append"
              ? getString("settings-templates-v2-mode-append")
              : action.writeMode === "overwrite"
                ? getString("settings-templates-v2-mode-overwrite")
                : getString("settings-templates-v2-mode-create-new");
      return label + " · " + mode;
    });
    const sub = createHtmlElement(doc, "div", { className: "ai-output-sub" });
    const head = createHtmlElement(doc, "div", {
      className: "ai-editor-head",
      children: [
        fold.button,
        createIcon(icons[action.type], { size: 15, doc }),
        createHtmlElement(doc, "strong", { textContent: titles[action.type] }),
        sub,
        fold.detail,
        makeDeleteBtn(),
      ],
    });
    const sourceRow = row(
      field(getString("settings-templates-action-content-source"), source),
    );
    if (action.type !== "writeField" || action.mode !== "json")
      sourceRow.appendChild(
        writeMode(`setting-act-${action.type}-mode-final-${idx}`, action),
      );
    card.append(head, sourceRow);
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

      card.append(
        row(
          field(
            getString("settings-templates-v2-action-note-title-label"),
            titleInput,
          ),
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
        ),
        field(
          getString("settings-templates-v2-action-note-tags-label"),
          tagsInput,
        ),
      );
      const hasChapterLoop = draft.steps.some((s) => s.mode === "chapter_loop");
      if (hasChapterLoop || action.enableSlotResume) {
        const slotToggle = createToggleSwitch({
          id: `setting-act-note-slot-final-${idx}`,
          label: getString("settings-editor-resume"),
          checked: Boolean(action.enableSlotResume),
          doc: doc,
          onChange: (checked) => {
            action.enableSlotResume = checked;
            ctx.saveImmediately();
          },
        });

        slotToggle.title = getString("settings-templates-v2-slot-resume-short");
        card.appendChild(slotToggle);
      }
    } else if (action.type === "writeMarkdown") {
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
      sub.appendChild(destSegment.element);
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
          row(
            field(
              getString("settings-templates-v2-action-md-folder-label"),
              folderInput,
            ),
            pickFolderBtn,
          ),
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

      card.appendChild(
        row(
          field(
            getString("settings-templates-v2-action-md-file-label"),
            fileInput,
          ),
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
        ),
      );
      card.appendChild(fileErrorEl);
      const variableHint = createHtmlElement(doc, "div", {
        className: "ai-tpl-v2-hint",
        textContent: getString("settings-templates-v2-action-md-variable-hint"),
      });
      const updateHint = () => {
        variableHint.hidden = !needsRuntimeContext(fileInput.value);
      };
      updateHint();
      fileInput.addEventListener("input", updateHint);
      card.appendChild(variableHint);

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
          field(
            getString("settings-templates-v2-action-md-tags-label"),
            tagsInput,
          ),
        );
      }
    } else if (
      action.type === "addTags" ||
      action.type === "assignCollections"
    ) {
      card.classList.add("ai-taxonomy");
      const tags = action.type === "addTags";
      if (action.writeMode === "overwrite")
        card.appendChild(
          createHtmlElement(doc, "div", {
            className: "ai-taxonomy-hint",
            textContent: tags
              ? getString("settings-templates-tags-overwrite-hint")
              : getString("settings-templates-collections-overwrite-hint"),
          }),
        );
      if (action.type === "addTags") {
        const prefixes = createInput(
          `act-tag-ex-final-${idx}`,
          "text",
          (action.excludeTagPrefixes || []).join(", "),
          getString("settings-templates-prefix-placeholder"),
          doc,
        );
        prefixes.addEventListener("input", () => {
          action.excludeTagPrefixes = parseCommaList(prefixes.value);
          ctx.scheduleDebouncedSave();
        });
        card.appendChild(
          row(
            field(getString("settings-templates-prefix-label"), prefixes),
            createToggleSwitch({
              id: `setting-act-tag-create-final-${idx}`,
              checked: action.allowCreateNew,
              label: getString("settings-templates-action-allow-create-tag"),
              doc,
              onChange: (checked) => {
                action.allowCreateNew = checked;
                ctx.saveImmediately();
              },
            }),
          ),
        );
      } else {
        const empty = getString("settings-templates-picker-empty");
        const collectionField = (
          label: string,
          key:
            | "scopeCollectionIds"
            | "excludedCollectionIds"
            | "removeFromSourceCollectionIds",
        ) =>
          field(
            label,
            createCollectionMultiPicker(
              ctx,
              action[key] || [],
              (ids) => {
                action[key] = ids;
              },
              {
                placeholder:
                  key === "scopeCollectionIds"
                    ? getString("settings-templates-picker-all")
                    : empty,
              },
            ),
          );
        const depth = createInput(
          `act-col-depth-final-${idx}`,
          "number",
          String(action.maxNewDepth || 1),
          "1",
          doc,
        );
        depth.min = "1";
        depth.addEventListener("input", () => {
          action.maxNewDepth = Math.max(1, parseInt(depth.value, 10) || 1);
          ctx.scheduleDebouncedSave();
        });
        const depthField = field(
          getString("settings-templates-action-max-depth"),
          depth,
        );
        depthField.classList.add("ai-taxonomy-depth");
        const creation = row(
          field(
            getString("settings-templates-action-create-parents"),
            createCollectionMultiPicker(ctx, [], () => {}, {
              placeholder: empty,
              allowRootNull: true,
              selectedNullableIds: action.createUnderParentIds || [],
              onChangeNullable: (ids) => {
                action.createUnderParentIds = ids;
              },
            }),
          ),
          depthField,
        );
        creation.hidden = !action.allowCreateSubcollection;
        const flags = row(
          createToggleSwitch({
            id: `setting-act-col-multi-final-${idx}`,
            checked: action.allowMultiple,
            label: getString("settings-templates-action-allow-multiple"),
            doc,
            onChange: (checked) => {
              action.allowMultiple = checked;
              ctx.saveImmediately();
            },
          }),
          createToggleSwitch({
            id: `setting-act-col-create-sub-final-${idx}`,
            checked: action.allowCreateSubcollection,
            label: getString("settings-templates-action-allow-create-sub"),
            doc,
            onChange: (checked) => {
              action.allowCreateSubcollection = checked;
              creation.hidden = !checked;
              ctx.saveImmediately();
            },
          }),
        );
        flags.classList.add("ai-taxonomy-flags");
        card.append(
          flags,
          collectionField(
            getString("settings-templates-action-scope-collections"),
            "scopeCollectionIds",
          ),
          collectionField(
            getString("settings-templates-action-exclude-collections"),
            "excludedCollectionIds",
          ),
          creation,
        );
        if (action.writeMode !== "overwrite")
          card.appendChild(
            collectionField(
              getString("settings-templates-action-remove-sources"),
              "removeFromSourceCollectionIds",
            ),
          );
      }
    } else if (action.type === "writeField") {
      renderWriteFieldActionCard(card, draft, action, idx, sub);
    }

    return card;
  }

  function renderWriteFieldActionCard(
    card: HTMLElement,
    draft: ProcessingTemplate,
    action: WriteFieldAction,
    idx: number,
    sub: HTMLElement,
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

    sub.appendChild(modeSwitch.element);
    if (currentMode === "json") {
      if (!Array.isArray(action.mappings)) {
        action.mappings = [];
      }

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

        const writeModeSelect = writeMode(
          `setting-act-fld-map-mode-${idx}-${mIdx}`,
          mapping,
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

    card.appendChild(
      field(
        getString("settings-editor-target"),
        createHtmlElement(doc, "div", {
          className: "ai-output-target",
          children: [targetSelect, targetPickerEl],
        }),
      ),
    );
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

  state.outputErrorEl = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-inline-error",
    attributes: { role: "alert" },
  });
  state.outputErrorEl.hidden = true;
  const body = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-card__body",
    children: [head, state.outputErrorEl, actionsList],
  });

  const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";
  const outAdd = createHtmlElement(doc, "div", {
    className: "ai-tpl-v2-out-add",
    children: [
      createButton({
        label: getString("settings-templates-action-add-note"),
        variant: "secondary",
        size: "sm",
        doc: doc,
        onClick: () => {
          draft.finalActions.push({
            type: "writeNote",
            titleTemplate: nextNoteTitleTemplate(draft),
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

  card.append(
    body,
    editorMenu(
      doc,
      getString("settings-templates-v2-output-add-label"),
      outAdd,
    ),
  );
  addSectionFold(doc, card, head, draft.finalActions, () =>
    draft.finalActions.map((a) => titles[a.type]).join(" · "),
  );
  return card;
}
