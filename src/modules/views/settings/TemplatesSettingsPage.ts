/**
 * 模板管理设置页
 *
 * 左侧：模板列表 + 新建 / 导入 / 全量导出
 * 右侧：当前模板编辑器（基础配置、输入源、跳过规则、步骤流水线、最终动作）
 * 每次保存、删除、重置内置模板或导入后，自动同步状态列与所有主窗口条目右键菜单。
 */

import { getString } from "../../../utils/locale";
import { LLMEndpointManager } from "../../llmEndpointManager";
import { syncTemplateStatusColumns } from "../../libraryStatusColumn";
import {
  cloneProcessingTemplate,
  getBuiltinProcessingTemplateById,
} from "../../templates/builtinTemplates";
import {
  exportTemplateJson,
  TemplateStore,
} from "../../templates/templateStore";
import {
  getTemplateNoteTag,
  type ProcessingTemplate,
  type SkipCondition,
  type TemplateAction,
  type TemplateStep,
} from "../../templates/types";
import {
  listLibraryCollections,
  type CollectionNode,
} from "../../zoteroItemTaxonomy";
import {
  createCard,
  createFormGroup,
  createInput,
  createNotice,
  createSectionTitle,
  createSelect,
  createStyledButton,
  createTextarea,
} from "../ui/components";

const HTML_NS = "http://www.w3.org/1999/xhtml";

function parseCommaList(raw: string): string[] {
  return String(raw || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getAllLibraryCollections(): CollectionNode[] {
  try {
    const libraryID = Zotero.Libraries.userLibraryID;
    return listLibraryCollections(libraryID);
  } catch {
    return [];
  }
}

async function notifyTemplateMenusChanged(): Promise<void> {
  try {
    const { refreshTemplateContextMenus } = await import("../../../hooks");
    refreshTemplateContextMenus();
  } catch (error) {
    ztoolkit.log("[TemplatesSettingsPage] 刷新右键菜单失败:", error);
  }
}

export class TemplatesSettingsPage {
  private container: HTMLElement;
  private readonly doc: Document;
  private selectedTemplateId: string | null = null;
  private draft: ProcessingTemplate | null = null;
  private expandedStepActionIds = new Set<string>();
  private collectionNodes: CollectionNode[] = [];

  constructor(container: HTMLElement) {
    this.container = container;
    this.doc = container.ownerDocument || Zotero.getMainWindow().document;
  }

  private el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    styles?: Partial<CSSStyleDeclaration>,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = this.doc.createElementNS(
      HTML_NS,
      tag,
    ) as HTMLElementTagNameMap[K];
    if (styles) Object.assign(node.style, styles);
    if (text !== undefined) node.textContent = text;
    return node;
  }

  private showToast(
    text: string,
    type: "success" | "error" | "info" | "warning" = "success",
  ): void {
    new ztoolkit.ProgressWindow(getString("settings-templates-title"), {
      closeOnClick: true,
      closeTime: 2600,
    })
      .createLine({ text, type })
      .show();
  }

  private createCheckboxRow(
    label: string,
    checked: boolean,
    onChange: (next: boolean) => void,
    description?: string,
  ): HTMLElement {
    const wrap = this.el("label", {
      display: "flex",
      alignItems: "flex-start",
      gap: "8px",
      cursor: "pointer",
      fontSize: "13px",
      color: "var(--ai-text)",
    });
    const cb = this.el("input") as HTMLInputElement;
    cb.type = "checkbox";
    cb.checked = checked;
    Object.assign(cb.style, {
      marginTop: "2px",
      width: "16px",
      height: "16px",
      cursor: "pointer",
      flexShrink: "0",
    });
    cb.addEventListener("change", () => onChange(cb.checked));
    const textWrap = this.el("div");
    textWrap.appendChild(this.el("div", { fontWeight: "500" }, label));
    if (description) {
      textWrap.appendChild(
        this.el(
          "div",
          {
            fontSize: "11.5px",
            color: "var(--ai-text-muted)",
            marginTop: "2px",
          },
          description,
        ),
      );
    }
    wrap.appendChild(cb);
    wrap.appendChild(textWrap);
    return wrap;
  }

  private createSmallBtn(
    text: string,
    color: string,
    onClick: () => void,
    disabled = false,
  ): HTMLButtonElement {
    const btn = this.el("button", {
      padding: "5px 10px",
      fontSize: "12px",
      fontWeight: "600",
      borderRadius: "4px",
      border: `1px solid ${disabled ? "var(--ai-border)" : color}`,
      background: "transparent",
      color: disabled ? "var(--ai-text-muted)" : color,
      cursor: disabled ? "default" : "pointer",
      whiteSpace: "nowrap",
    }) as HTMLButtonElement;
    btn.type = "button";
    btn.textContent = text;
    btn.disabled = disabled;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (!disabled) onClick();
    });
    return btn;
  }

  private createCollectionMultiPicker(
    selectedIds: number[],
    onChange: (nextIds: number[]) => void,
    options?: {
      allowRootNull?: boolean;
      selectedNullableIds?: Array<number | null>;
      onChangeNullable?: (next: Array<number | null>) => void;
    },
  ): HTMLElement {
    const box = this.el("div", {
      maxHeight: "150px",
      overflowY: "auto",
      border: "1px solid var(--ai-border)",
      borderRadius: "4px",
      padding: "8px",
      display: "flex",
      flexDirection: "column",
      gap: "6px",
      background: "var(--ai-bg)",
    });

    if (options?.allowRootNull && options.onChangeNullable) {
      const current = options.selectedNullableIds || [];
      box.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-root-collection"),
          current.includes(null),
          (checked) => {
            const next = new Set(current);
            if (checked) next.add(null);
            else next.delete(null);
            options.onChangeNullable!(Array.from(next));
          },
        ),
      );
    }

    if (this.collectionNodes.length === 0) {
      box.appendChild(
        this.el(
          "div",
          { fontSize: "12px", color: "var(--ai-text-muted)" },
          getString("settings-templates-no-collections"),
        ),
      );
      return box;
    }

    for (const node of this.collectionNodes) {
      const isChecked = options?.allowRootNull
        ? (options.selectedNullableIds || []).includes(node.id)
        : selectedIds.includes(node.id);
      box.appendChild(
        this.createCheckboxRow(node.path, isChecked, (checked) => {
          if (options?.allowRootNull && options.onChangeNullable) {
            const next = new Set(options.selectedNullableIds || []);
            if (checked) next.add(node.id);
            else next.delete(node.id);
            options.onChangeNullable(Array.from(next));
          } else {
            const next = new Set(selectedIds);
            if (checked) next.add(node.id);
            else next.delete(node.id);
            onChange(Array.from(next));
          }
        }),
      );
    }

    return box;
  }

  private openJsonModal(title: string, jsonText: string): void {
    const overlay = this.el("div", {
      position: "fixed",
      inset: "0",
      background: "rgba(0,0,0,0.4)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      zIndex: "2147483647",
    });
    const modal = this.el("div", {
      width: "680px",
      maxWidth: "92vw",
      background: "var(--ai-surface, #fff)",
      color: "var(--ai-text, #222)",
      borderRadius: "8px",
      padding: "16px",
      display: "flex",
      flexDirection: "column",
      gap: "12px",
      boxShadow: "0 12px 36px rgba(0,0,0,0.28)",
      border: "1px solid var(--ai-border)",
    });
    modal.appendChild(
      this.el("div", { fontSize: "16px", fontWeight: "700" }, title),
    );
    const ta = createTextarea("template-json-export", jsonText, 16);
    ta.readOnly = true;
    modal.appendChild(ta);

    const footer = this.el("div", {
      display: "flex",
      justifyContent: "flex-end",
      gap: "10px",
    });
    const copyBtn = createStyledButton(
      getString("settings-templates-copy-json"),
      "#59c0bc",
      "small",
    );
    copyBtn.addEventListener("click", () => {
      try {
        Zotero.Utilities.Internal.copyTextToClipboard(jsonText);
        this.showToast(getString("settings-templates-json-copied"), "success");
      } catch {
        ta.select();
        this.doc.execCommand?.("copy");
        this.showToast(getString("settings-templates-json-copied"), "success");
      }
    });
    const closeBtn = createStyledButton(
      getString("settings-data-close"),
      "#8a8f98",
      "small",
    );
    closeBtn.addEventListener("click", () => overlay.remove());
    footer.appendChild(copyBtn);
    footer.appendChild(closeBtn);
    modal.appendChild(footer);
    overlay.appendChild(modal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    (this.doc.body || this.doc.documentElement)?.appendChild(overlay);
  }

  private openImportJsonModal(): void {
    const overlay = this.el("div", {
      position: "fixed",
      inset: "0",
      background: "rgba(0,0,0,0.4)",
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      zIndex: "2147483647",
    });
    const modal = this.el("div", {
      width: "680px",
      maxWidth: "92vw",
      background: "var(--ai-surface, #fff)",
      color: "var(--ai-text, #222)",
      borderRadius: "8px",
      padding: "16px",
      display: "flex",
      flexDirection: "column",
      gap: "12px",
      boxShadow: "0 12px 36px rgba(0,0,0,0.28)",
      border: "1px solid var(--ai-border)",
    });
    modal.appendChild(
      this.el(
        "div",
        { fontSize: "16px", fontWeight: "700" },
        getString("settings-templates-import-title"),
      ),
    );
    modal.appendChild(
      this.el(
        "div",
        { fontSize: "12.5px", color: "var(--ai-text-muted)" },
        getString("settings-templates-import-desc"),
      ),
    );
    const ta = createTextarea(
      "template-json-import",
      "",
      14,
      getString("settings-templates-import-placeholder"),
    );
    modal.appendChild(ta);

    const footer = this.el("div", {
      display: "flex",
      justifyContent: "flex-end",
      gap: "10px",
    });
    const cancelBtn = createStyledButton(
      getString("dialog-button-cancel"),
      "#8a8f98",
      "small",
    );
    cancelBtn.addEventListener("click", () => overlay.remove());
    const importBtn = createStyledButton(
      getString("settings-templates-import-confirm"),
      "#59c0bc",
      "small",
    );
    importBtn.addEventListener("click", () => {
      const raw = ta.value.trim();
      if (!raw) return;
      try {
        const imported = TemplateStore.importTemplates(raw);
        if (imported.length > 0) {
          this.selectedTemplateId = imported[0].id;
          this.draft = cloneProcessingTemplate(imported[0]);
        }
        syncTemplateStatusColumns();
        void notifyTemplateMenusChanged();
        overlay.remove();
        this.showToast(
          getString("settings-templates-import-success", {
            args: { count: imported.length },
          }),
          "success",
        );
        this.render();
      } catch (error: any) {
        this.showToast(
          getString("settings-templates-import-failed", {
            args: { message: error?.message || String(error) },
          }),
          "error",
        );
      }
    });
    footer.appendChild(cancelBtn);
    footer.appendChild(importBtn);
    modal.appendChild(footer);
    overlay.appendChild(modal);
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.remove();
    });
    (this.doc.body || this.doc.documentElement)?.appendChild(overlay);
  }

  public render(): void {
    this.container.innerHTML = "";
    this.collectionNodes = getAllLibraryCollections();

    const templates = TemplateStore.listTemplates();
    if (!this.selectedTemplateId && templates.length > 0) {
      this.selectedTemplateId = templates[0].id;
      this.draft = cloneProcessingTemplate(templates[0]);
    } else if (this.selectedTemplateId) {
      const found = templates.find((t) => t.id === this.selectedTemplateId);
      if (!this.draft || this.draft.id !== this.selectedTemplateId) {
        this.draft = found ? cloneProcessingTemplate(found) : null;
      }
      if (!found && !this.draft && templates.length > 0) {
        this.selectedTemplateId = templates[0].id;
        this.draft = cloneProcessingTemplate(templates[0]);
      }
    }

    const title = this.el(
      "h2",
      {
        color: "#59c0bc",
        marginBottom: "16px",
        fontSize: "20px",
        borderBottom: "2px solid #59c0bc",
        paddingBottom: "10px",
      },
      getString("settings-templates-title"),
    );
    this.container.appendChild(title);
    this.container.appendChild(
      createNotice(getString("settings-templates-description"), "info"),
    );

    const layout = this.el("div", {
      display: "grid",
      gridTemplateColumns: "minmax(230px, 260px) minmax(0, 1fr)",
      gap: "16px",
      alignItems: "start",
      maxWidth: "1100px",
    });

    layout.appendChild(this.renderSidebar(templates));
    layout.appendChild(this.renderEditor());
    this.container.appendChild(layout);
  }

  private renderSidebar(templates: ProcessingTemplate[]): HTMLElement {
    const sidebar = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "10px",
      border: "1px solid var(--ai-border)",
      borderRadius: "8px",
      padding: "12px",
      background: "var(--ai-surface)",
    });

    const btnRow = this.el("div", {
      display: "flex",
      flexWrap: "wrap",
      gap: "6px",
    });
    btnRow.appendChild(
      this.createSmallBtn(getString("settings-templates-new"), "#59c0bc", () =>
        this.handleCreateNew(),
      ),
    );
    btnRow.appendChild(
      this.createSmallBtn(
        getString("settings-templates-import"),
        "#673ab7",
        () => this.openImportJsonModal(),
      ),
    );
    btnRow.appendChild(
      this.createSmallBtn(
        getString("settings-templates-export-all"),
        "#2196f3",
        () =>
          this.openJsonModal(
            getString("settings-templates-export-all-title"),
            TemplateStore.exportAllTemplates(),
          ),
      ),
    );
    sidebar.appendChild(btnRow);

    const list = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "6px",
    });

    for (const tpl of templates) {
      const active = tpl.id === this.selectedTemplateId;
      const item = this.el("div", {
        padding: "9px 10px",
        borderRadius: "6px",
        border: active ? "1.5px solid #59c0bc" : "1px solid var(--ai-border)",
        background: active
          ? "var(--ai-accent-tint, rgba(89,192,188,0.12))"
          : "var(--ai-bg)",
        cursor: "pointer",
        display: "flex",
        flexDirection: "column",
        gap: "4px",
      });

      const topRow = this.el("div", {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "6px",
      });
      topRow.appendChild(
        this.el(
          "div",
          {
            fontSize: "13px",
            fontWeight: "600",
            color: "var(--ai-text)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          },
          tpl.name,
        ),
      );
      const dot = this.el("span", {
        width: "8px",
        height: "8px",
        borderRadius: "50%",
        flexShrink: "0",
        background: tpl.enabled ? "#4caf50" : "#9e9e9e",
      });
      dot.title = tpl.enabled
        ? getString("endpoint-enabled")
        : getString("endpoint-disabled");
      topRow.appendChild(dot);

      const metaRow = this.el("div", {
        display: "flex",
        alignItems: "center",
        gap: "6px",
        fontSize: "11px",
        color: "var(--ai-text-muted)",
      });
      if (tpl.builtin) {
        metaRow.appendChild(
          this.el(
            "span",
            {
              padding: "1px 5px",
              borderRadius: "3px",
              background: "rgba(89,192,188,0.16)",
              color: "#59c0bc",
            },
            getString("settings-templates-badge-builtin"),
          ),
        );
      }
      metaRow.appendChild(
        this.el(
          "span",
          undefined,
          getString("settings-templates-step-count", {
            args: { count: tpl.steps.length },
          }),
        ),
      );

      item.appendChild(topRow);
      item.appendChild(metaRow);
      item.addEventListener("click", () => {
        this.selectedTemplateId = tpl.id;
        this.draft = cloneProcessingTemplate(tpl);
        this.render();
      });
      list.appendChild(item);
    }

    sidebar.appendChild(list);
    return sidebar;
  }

  private handleCreateNew(): void {
    const id = `tpl-${Date.now().toString(36)}`;
    const newTemplate: ProcessingTemplate = {
      id,
      name: getString("settings-templates-default-new-name"),
      description: "",
      enabled: true,
      builtin: false,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: false,
          titlePattern: "",
          matchMode: "template",
          maxChars: 8000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: {
        enabled: false,
        logic: "OR",
        conditions: [],
      },
      steps: [
        {
          id: "step_1",
          name: getString("settings-templates-default-step-name"),
          mode: "single",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}\n\n{{abstract}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[AI] {{title}}",
          noteTags: [getTemplateNoteTag(id)],
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      registerStatusColumn: false,
    };
    this.selectedTemplateId = id;
    this.draft = newTemplate;
    this.render();
  }

  private handleSave(): void {
    if (!this.draft) return;
    try {
      const saved = TemplateStore.saveTemplate(this.draft);
      this.selectedTemplateId = saved.id;
      this.draft = cloneProcessingTemplate(saved);
      syncTemplateStatusColumns();
      void notifyTemplateMenusChanged();
      this.showToast(getString("settings-templates-save-success"), "success");
      this.render();
    } catch (error: any) {
      this.showToast(
        getString("settings-templates-save-failed", {
          args: { message: error?.message || String(error) },
        }),
        "error",
      );
    }
  }

  private handleDuplicate(): void {
    if (!this.draft) return;
    const id = `tpl-${Date.now().toString(36)}`;
    const copy = cloneProcessingTemplate(this.draft);
    copy.id = id;
    copy.name = `${copy.name} ${getString("settings-templates-copy-suffix")}`;
    copy.builtin = false;
    try {
      const saved = TemplateStore.saveTemplate(copy);
      this.selectedTemplateId = saved.id;
      this.draft = cloneProcessingTemplate(saved);
      syncTemplateStatusColumns();
      void notifyTemplateMenusChanged();
      this.showToast(
        getString("settings-templates-duplicate-success"),
        "success",
      );
      this.render();
    } catch (error: any) {
      this.showToast(
        getString("settings-templates-save-failed", {
          args: { message: error?.message || String(error) },
        }),
        "error",
      );
    }
  }

  private handleDelete(): void {
    if (!this.draft || this.draft.builtin) return;
    const ok = Services.prompt.confirm(
      Zotero.getMainWindow() as any,
      getString("settings-templates-delete-title"),
      getString("settings-templates-delete-confirm", {
        args: { name: this.draft.name },
      }),
    );
    if (!ok) return;
    TemplateStore.deleteTemplate(this.draft.id);
    this.selectedTemplateId = null;
    this.draft = null;
    syncTemplateStatusColumns();
    void notifyTemplateMenusChanged();
    this.showToast(getString("settings-templates-delete-success"), "success");
    this.render();
  }

  private handleResetBuiltin(): void {
    if (!this.draft?.builtin) return;
    const builtin = getBuiltinProcessingTemplateById(this.draft.id);
    if (!builtin) return;
    const ok = Services.prompt.confirm(
      Zotero.getMainWindow() as any,
      getString("settings-templates-reset-builtin-title"),
      getString("settings-templates-reset-builtin-confirm", {
        args: { name: this.draft.name },
      }),
    );
    if (!ok) return;
    const restored = TemplateStore.resetBuiltinTemplate(this.draft.id);
    this.draft = cloneProcessingTemplate(restored);
    syncTemplateStatusColumns();
    void notifyTemplateMenusChanged();
    this.showToast(
      getString("settings-templates-reset-builtin-success"),
      "success",
    );
    this.render();
  }

  private renderEditor(): HTMLElement {
    const editor = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "16px",
      minWidth: "0",
    });

    const draft = this.draft;
    if (!draft) {
      editor.appendChild(
        this.el(
          "div",
          {
            padding: "40px",
            textAlign: "center",
            color: "var(--ai-text-muted)",
            border: "1px dashed var(--ai-border)",
            borderRadius: "8px",
          },
          getString("settings-templates-empty-selection"),
        ),
      );
      return editor;
    }

    // 顶部操作栏
    const toolbar = this.el("div", {
      display: "flex",
      flexWrap: "wrap",
      alignItems: "center",
      gap: "8px",
      padding: "12px",
      borderRadius: "8px",
      border: "1px solid var(--ai-border)",
      background: "var(--ai-surface)",
    });
    toolbar.appendChild(
      this.createSmallBtn(getString("settings-templates-save"), "#4caf50", () =>
        this.handleSave(),
      ),
    );
    toolbar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-duplicate"),
        "#59c0bc",
        () => this.handleDuplicate(),
      ),
    );
    toolbar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-export-single"),
        "#2196f3",
        () => {
          let json = TemplateStore.exportTemplate(draft.id);
          if (!json) {
            try {
              json = exportTemplateJson(draft);
            } catch {
              json = JSON.stringify(draft, null, 2);
            }
          }
          this.openJsonModal(
            getString("settings-templates-export-single-title", {
              args: { name: draft.name },
            }),
            json,
          );
        },
      ),
    );
    if (draft.builtin) {
      toolbar.appendChild(
        this.createSmallBtn(
          getString("settings-templates-reset-builtin"),
          "#ff9800",
          () => this.handleResetBuiltin(),
        ),
      );
    } else {
      toolbar.appendChild(
        this.createSmallBtn(
          getString("settings-templates-delete"),
          "#f44336",
          () => this.handleDelete(),
        ),
      );
    }
    editor.appendChild(toolbar);

    editor.appendChild(this.renderBasicSection(draft));
    editor.appendChild(this.renderInputsSection(draft));
    editor.appendChild(this.renderSkipRulesSection(draft));
    editor.appendChild(this.renderStepsSection(draft));
    editor.appendChild(this.renderFinalActionsSection(draft));

    return editor;
  }

  private renderBasicSection(draft: ProcessingTemplate): HTMLElement {
    const body = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    });

    const nameInput = createInput(
      "tpl-name",
      "text",
      draft.name,
      getString("settings-templates-name-placeholder"),
    );
    nameInput.addEventListener("input", () => {
      draft.name = nameInput.value;
    });
    body.appendChild(
      createFormGroup(getString("settings-templates-name-label"), nameInput),
    );

    const descInput = createInput(
      "tpl-desc",
      "text",
      draft.description || "",
      getString("settings-templates-desc-placeholder"),
    );
    descInput.addEventListener("input", () => {
      draft.description = descInput.value;
    });
    body.appendChild(
      createFormGroup(getString("settings-templates-desc-label"), descInput),
    );

    const endpointOptions: Array<{ value: string; label: string }> = [
      { value: "", label: getString("settings-templates-endpoint-global") },
      ...LLMEndpointManager.getEndpoints().map((ep) => ({
        value: ep.id,
        label: `${ep.name} (${ep.model || ep.providerType})`,
      })),
    ];
    const endpointSelect = createSelect(
      "tpl-endpoint",
      endpointOptions,
      draft.endpointId || "",
      (val) => {
        draft.endpointId = val || undefined;
      },
    );
    body.appendChild(
      createFormGroup(
        getString("settings-templates-endpoint-label"),
        endpointSelect,
        getString("settings-templates-endpoint-help"),
      ),
    );

    body.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-enabled-label"),
        draft.enabled,
        (checked) => {
          draft.enabled = checked;
        },
        getString("settings-templates-enabled-help"),
      ),
    );

    body.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-register-column-label"),
        Boolean(draft.registerStatusColumn),
        (checked) => {
          draft.registerStatusColumn = checked;
        },
        getString("settings-templates-register-column-help"),
      ),
    );

    return createCard(
      "generic",
      getString("settings-templates-section-basic"),
      body,
    );
  }

  private renderInputsSection(draft: ProcessingTemplate): HTMLElement {
    const body = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    });

    const grid = this.el("div", {
      display: "grid",
      gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
      gap: "10px",
    });
    grid.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-metadata"),
        draft.inputs.metadataAndAbstract,
        (v) => {
          draft.inputs.metadataAndAbstract = v;
        },
      ),
    );
    grid.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-attachment"),
        draft.inputs.attachmentFulltext,
        (v) => {
          draft.inputs.attachmentFulltext = v;
        },
      ),
    );
    grid.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-item-tags"),
        draft.inputs.itemTags,
        (v) => {
          draft.inputs.itemTags = v;
        },
      ),
    );
    grid.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-all-tags"),
        draft.inputs.libraryAllTags,
        (v) => {
          draft.inputs.libraryAllTags = v;
        },
      ),
    );
    grid.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-all-collections"),
        draft.inputs.libraryAllCollections,
        (v) => {
          draft.inputs.libraryAllCollections = v;
        },
      ),
    );
    body.appendChild(grid);

    const fieldsInput = createInput(
      "tpl-item-fields",
      "text",
      draft.inputs.itemFields.join(", "),
      "shortTitle, publicationTitle, archive",
    );
    fieldsInput.addEventListener("input", () => {
      draft.inputs.itemFields = parseCommaList(fieldsInput.value);
    });
    body.appendChild(
      createFormGroup(
        getString("settings-templates-input-fields-label"),
        fieldsInput,
      ),
    );

    const extraInput = createInput(
      "tpl-extra-keys",
      "text",
      draft.inputs.extraKeys.join(", "),
      "Citation Key, arXiv, Rating",
    );
    extraInput.addEventListener("input", () => {
      draft.inputs.extraKeys = parseCommaList(extraInput.value);
    });
    body.appendChild(
      createFormGroup(
        getString("settings-templates-input-extra-label"),
        extraInput,
      ),
    );

    if (!draft.inputs.existingNotes) {
      draft.inputs.existingNotes = {
        enabled: false,
        titlePattern: "",
        matchMode: "template",
        maxChars: 8000,
      };
    }
    const existingCfg = draft.inputs.existingNotes;
    body.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-input-existing-notes"),
        existingCfg.enabled,
        (v) => {
          existingCfg.enabled = v;
          this.render();
        },
      ),
    );
    if (existingCfg.enabled) {
      const notesGrid = this.el("div", {
        display: "grid",
        gridTemplateColumns: "1fr 140px",
        gap: "10px",
      });
      const patInput = createInput(
        "tpl-existing-note-pattern",
        "text",
        existingCfg.titlePattern || "",
        getString("settings-templates-input-existing-pattern-placeholder"),
      );
      patInput.addEventListener("input", () => {
        existingCfg.titlePattern = patInput.value;
      });
      const maxCharsInput = createInput(
        "tpl-existing-note-max-chars",
        "number",
        String(existingCfg.maxChars || 8000),
        "8000",
      );
      maxCharsInput.addEventListener("input", () => {
        const n = parseInt(maxCharsInput.value, 10);
        existingCfg.maxChars = Number.isFinite(n) && n > 0 ? n : undefined;
      });
      notesGrid.appendChild(
        createFormGroup(
          getString("settings-templates-input-existing-pattern-label"),
          patInput,
        ),
      );
      notesGrid.appendChild(
        createFormGroup(
          getString("settings-templates-input-existing-maxchars-label"),
          maxCharsInput,
        ),
      );
      body.appendChild(notesGrid);
    }

    return createCard(
      "generic",
      getString("settings-templates-section-inputs"),
      body,
    );
  }

  private renderSkipRulesSection(draft: ProcessingTemplate): HTMLElement {
    const body = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    });

    const topBar = this.el("div", {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
      gap: "10px",
    });
    topBar.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-skip-enabled"),
        draft.skipRules.enabled,
        (checked) => {
          draft.skipRules.enabled = checked;
        },
      ),
    );
    const logicSelect = createSelect(
      "tpl-skip-logic",
      [
        { value: "OR", label: getString("settings-templates-skip-logic-or") },
        { value: "AND", label: getString("settings-templates-skip-logic-and") },
      ],
      draft.skipRules.logic,
      (val) => {
        draft.skipRules.logic = val === "AND" ? "AND" : "OR";
      },
    );
    logicSelect.style.width = "160px";
    topBar.appendChild(logicSelect);
    body.appendChild(topBar);

    draft.skipRules.conditions.forEach((cond, idx) => {
      body.appendChild(this.renderSkipConditionCard(draft, cond, idx));
    });

    const addBar = this.el("div", {
      display: "flex",
      flexWrap: "wrap",
      gap: "8px",
    });
    const addCondition = (cond: SkipCondition) => {
      draft.skipRules.conditions.push(cond);
      this.render();
    };
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-skip-add-field"),
        "#59c0bc",
        () =>
          addCondition({
            type: "fieldNotEmpty",
            targetType: "extraKey",
            fieldName: "",
            enabled: true,
          }),
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-skip-add-note"),
        "#59c0bc",
        () =>
          addCondition({
            type: "noteTitleMatch",
            pattern: "[AI] {{title}}",
            matchMode: "template",
            includeLegacyAiNotes: false,
            enabled: true,
          }),
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-skip-add-tags"),
        "#59c0bc",
        () =>
          addCondition({
            type: "hasNonEmptyTags",
            ignorePrefixes: ["AI-"],
            enabled: true,
          }),
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-skip-add-collections"),
        "#59c0bc",
        () =>
          addCondition({
            type: "inTargetCollections",
            collectionIds: [],
            enabled: true,
          }),
      ),
    );
    body.appendChild(addBar);

    return createCard(
      "generic",
      getString("settings-templates-section-skip-rules"),
      body,
    );
  }

  private renderSkipConditionCard(
    draft: ProcessingTemplate,
    cond: SkipCondition,
    idx: number,
  ): HTMLElement {
    const card = this.el("div", {
      border: "1px solid var(--ai-border)",
      borderRadius: "6px",
      padding: "10px 12px",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      background: "var(--ai-bg)",
    });

    const header = this.el("div", {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
    });
    const labelKey =
      cond.type === "fieldNotEmpty"
        ? "settings-templates-skip-type-field"
        : cond.type === "noteTitleMatch"
          ? "settings-templates-skip-type-note"
          : cond.type === "hasNonEmptyTags"
            ? "settings-templates-skip-type-tags"
            : "settings-templates-skip-type-collections";
    header.appendChild(
      this.createCheckboxRow(getString(labelKey), cond.enabled, (v) => {
        cond.enabled = v;
      }),
    );
    header.appendChild(
      this.createSmallBtn(
        getString("task-queue-action-delete"),
        "#f44336",
        () => {
          draft.skipRules.conditions.splice(idx, 1);
          this.render();
        },
      ),
    );
    card.appendChild(header);

    if (cond.type === "fieldNotEmpty") {
      const row = this.el("div", {
        display: "grid",
        gridTemplateColumns: "160px 1fr",
        gap: "8px",
      });
      row.appendChild(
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
          },
        ),
      );
      const nameInput = createInput(
        `skip-field-name-${idx}`,
        "text",
        cond.fieldName,
        "abstractNote / Rating",
      );
      nameInput.addEventListener("input", () => {
        cond.fieldName = nameInput.value;
      });
      row.appendChild(nameInput);
      card.appendChild(row);
    } else if (cond.type === "noteTitleMatch") {
      const row = this.el("div", {
        display: "grid",
        gridTemplateColumns: "140px 1fr",
        gap: "8px",
      });
      row.appendChild(
        createSelect(
          `skip-note-mode-${idx}`,
          [
            {
              value: "template",
              label: getString("settings-templates-mode-template"),
            },
            {
              value: "regex",
              label: getString("settings-templates-mode-regex"),
            },
          ],
          cond.matchMode,
          (val) => {
            cond.matchMode = val === "regex" ? "regex" : "template";
          },
        ),
      );
      const patInput = createInput(
        `skip-note-pat-${idx}`,
        "text",
        cond.pattern,
        getString("settings-templates-input-existing-pattern-placeholder"),
      );
      patInput.addEventListener("input", () => {
        cond.pattern = patInput.value;
      });
      row.appendChild(patInput);
      card.appendChild(row);
      card.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-skip-legacy-notes"),
          Boolean(cond.includeLegacyAiNotes),
          (v) => {
            cond.includeLegacyAiNotes = v;
          },
        ),
      );
    } else if (cond.type === "hasNonEmptyTags") {
      const prefixInput = createInput(
        `skip-tag-prefixes-${idx}`,
        "text",
        (cond.ignorePrefixes || []).join(", "),
        "AI-",
      );
      prefixInput.addEventListener("input", () => {
        cond.ignorePrefixes = parseCommaList(prefixInput.value);
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-ignore-prefixes"),
          prefixInput,
        ),
      );
    } else if (cond.type === "inTargetCollections") {
      const rootOptions = [
        { value: "", label: getString("settings-templates-no-root-limit") },
        ...this.collectionNodes.map((n) => ({
          value: String(n.id),
          label: n.path,
        })),
      ];
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-root-collection"),
          createSelect(
            `skip-col-root-${idx}`,
            rootOptions,
            cond.rootCollectionId ? String(cond.rootCollectionId) : "",
            (val) => {
              const num = parseInt(val, 10);
              cond.rootCollectionId =
                Number.isInteger(num) && num > 0 ? num : undefined;
            },
          ),
        ),
      );
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-target-collections"),
          this.createCollectionMultiPicker(cond.collectionIds || [], (ids) => {
            cond.collectionIds = ids;
          }),
        ),
      );
    }

    return card;
  }

  private renderStepsSection(draft: ProcessingTemplate): HTMLElement {
    const body = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "12px",
    });

    body.appendChild(
      this.el(
        "div",
        {
          fontSize: "12px",
          color: "var(--ai-text-muted)",
          padding: "8px 10px",
          borderRadius: "4px",
          background: "var(--ai-bg)",
          border: "1px dashed var(--ai-border)",
          lineHeight: "1.5",
        },
        getString("settings-templates-variables-hint"),
      ),
    );

    draft.steps.forEach((step, idx) => {
      body.appendChild(this.renderStepCard(draft, step, idx));
    });

    const addRow = this.el("div", { display: "flex", gap: "8px" });
    addRow.appendChild(
      this.createSmallBtn(
        getString("settings-templates-step-add"),
        "#59c0bc",
        () => {
          const stepId = `step_${draft.steps.length + 1}_${Date.now().toString(36).slice(-3)}`;
          draft.steps.push({
            id: stepId,
            name: getString("settings-templates-default-step-name"),
            mode: "single",
            sectionTitleTemplate: "## {{stepName}}",
            includeInMergedOutput: true,
            promptTemplate: "{{previousOutput}}",
          });
          this.render();
        },
      ),
    );
    body.appendChild(addRow);

    return createCard(
      "generic",
      getString("settings-templates-section-steps"),
      body,
    );
  }

  private renderStepCard(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
  ): HTMLElement {
    const card = this.el("div", {
      border: "1px solid var(--ai-border)",
      borderRadius: "8px",
      padding: "12px",
      display: "flex",
      flexDirection: "column",
      gap: "10px",
      background: "var(--ai-bg)",
    });

    const header = this.el("div", {
      display: "flex",
      alignItems: "center",
      justifyContent: "space-between",
      gap: "8px",
      flexWrap: "wrap",
    });
    header.appendChild(
      createSectionTitle(`#${idx + 1} ${step.name} (${step.id})`),
    );

    const controls = this.el("div", { display: "flex", gap: "6px" });
    controls.appendChild(
      this.createSmallBtn(
        "↑",
        "#59c0bc",
        () => {
          [draft.steps[idx - 1], draft.steps[idx]] = [
            draft.steps[idx],
            draft.steps[idx - 1],
          ];
          this.render();
        },
        idx === 0,
      ),
    );
    controls.appendChild(
      this.createSmallBtn(
        "↓",
        "#59c0bc",
        () => {
          [draft.steps[idx], draft.steps[idx + 1]] = [
            draft.steps[idx + 1],
            draft.steps[idx],
          ];
          this.render();
        },
        idx === draft.steps.length - 1,
      ),
    );
    controls.appendChild(
      this.createSmallBtn(
        getString("task-queue-action-delete"),
        "#f44336",
        () => {
          draft.steps.splice(idx, 1);
          this.render();
        },
        draft.steps.length <= 1,
      ),
    );
    header.appendChild(controls);
    card.appendChild(header);

    const topGrid = this.el("div", {
      display: "grid",
      gridTemplateColumns: "1fr 180px",
      gap: "10px",
    });
    const nameInput = createInput(`step-name-${idx}`, "text", step.name);
    nameInput.addEventListener("input", () => {
      step.name = nameInput.value;
    });
    topGrid.appendChild(
      createFormGroup(
        getString("settings-templates-step-name-label"),
        nameInput,
      ),
    );
    topGrid.appendChild(
      createFormGroup(
        getString("settings-templates-step-mode-label"),
        createSelect(
          `step-mode-${idx}`,
          [
            {
              value: "single",
              label: getString("settings-templates-step-mode-single"),
            },
            {
              value: "chapter_loop",
              label: getString("settings-templates-step-mode-chapter"),
            },
          ],
          step.mode,
          (val) => {
            step.mode = val === "chapter_loop" ? "chapter_loop" : "single";
            if (step.mode === "chapter_loop" && !step.chapterConfig) {
              step.chapterConfig = {
                planningPrompt: "",
                maxChapters: 12,
                contextPolicy: "last_round",
                concurrency: 1,
              };
            }
            this.render();
          },
        ),
      ),
    );
    card.appendChild(topGrid);

    const secInput = createInput(
      `step-section-title-${idx}`,
      "text",
      step.sectionTitleTemplate || "",
      "## {{stepName}} / ### {{chapter_index}}. {{title_zh}}",
    );
    secInput.addEventListener("input", () => {
      step.sectionTitleTemplate = secInput.value;
    });
    card.appendChild(
      createFormGroup(
        getString("settings-templates-step-section-title-label"),
        secInput,
      ),
    );

    card.appendChild(
      this.createCheckboxRow(
        getString("settings-templates-step-include-merged"),
        step.includeInMergedOutput,
        (checked) => {
          step.includeInMergedOutput = checked;
        },
      ),
    );

    if (step.mode === "chapter_loop") {
      if (!step.chapterConfig) {
        step.chapterConfig = {
          planningPrompt: "",
          maxChapters: 12,
          contextPolicy: "last_round",
          concurrency: 1,
        };
      }
      const cfg = step.chapterConfig;
      const planTa = createTextarea(
        `step-plan-prompt-${idx}`,
        cfg.planningPrompt,
        6,
      );
      planTa.addEventListener("input", () => {
        cfg.planningPrompt = planTa.value;
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-step-planning-prompt"),
          planTa,
        ),
      );

      const chGrid = this.el("div", {
        display: "grid",
        gridTemplateColumns: "1fr 1fr 1fr",
        gap: "10px",
      });
      const maxChInput = createInput(
        `step-max-ch-${idx}`,
        "number",
        String(cfg.maxChapters || 12),
      );
      maxChInput.addEventListener("input", () => {
        const n = parseInt(maxChInput.value, 10);
        cfg.maxChapters = Number.isFinite(n) && n >= 1 ? Math.min(24, n) : 12;
      });
      chGrid.appendChild(
        createFormGroup(
          getString("settings-templates-step-max-chapters"),
          maxChInput,
        ),
      );
      chGrid.appendChild(
        createFormGroup(
          getString("settings-templates-step-context-policy"),
          createSelect(
            `step-ctx-${idx}`,
            [
              {
                value: "none",
                label: getString("settings-templates-ctx-none"),
              },
              {
                value: "last_round",
                label: getString("settings-templates-ctx-last-round"),
              },
              {
                value: "full_history",
                label: getString("settings-templates-ctx-full-history"),
              },
            ],
            cfg.contextPolicy,
            (val) => {
              cfg.contextPolicy =
                val === "none" || val === "full_history" ? val : "last_round";
            },
          ),
        ),
      );
      const concInput = createInput(
        `step-conc-${idx}`,
        "number",
        String(cfg.concurrency || 1),
      );
      concInput.addEventListener("input", () => {
        const n = parseInt(concInput.value, 10);
        cfg.concurrency = Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 1;
      });
      chGrid.appendChild(
        createFormGroup(
          getString("settings-templates-step-concurrency"),
          concInput,
        ),
      );
      card.appendChild(chGrid);
    }

    const promptTa = createTextarea(
      `step-prompt-${idx}`,
      step.promptTemplate,
      8,
    );
    promptTa.addEventListener("input", () => {
      step.promptTemplate = promptTa.value;
    });
    card.appendChild(
      createFormGroup(
        getString("settings-templates-step-prompt-label"),
        promptTa,
      ),
    );

    // 步骤级即时 actions 折叠/展开
    const isExpanded = this.expandedStepActionIds.has(step.id);
    const toggleBtn = this.createSmallBtn(
      getString(
        isExpanded
          ? "settings-templates-step-actions-hide"
          : "settings-templates-step-actions-show",
        { args: { count: (step.actions || []).length } },
      ),
      "#673ab7",
      () => {
        if (isExpanded) this.expandedStepActionIds.delete(step.id);
        else this.expandedStepActionIds.add(step.id);
        this.render();
      },
    );
    card.appendChild(toggleBtn);
    if (isExpanded) {
      if (!step.actions) step.actions = [];
      card.appendChild(this.renderActionsEditor(draft, step.actions, step.id));
    }

    return card;
  }

  private renderFinalActionsSection(draft: ProcessingTemplate): HTMLElement {
    return createCard(
      "generic",
      getString("settings-templates-section-final-actions"),
      this.renderActionsEditor(draft, draft.finalActions, "final"),
    );
  }

  private renderActionsEditor(
    draft: ProcessingTemplate,
    actions: TemplateAction[],
    scopeKey: string,
  ): HTMLElement {
    const wrap = this.el("div", {
      display: "flex",
      flexDirection: "column",
      gap: "10px",
    });

    actions.forEach((action, idx) => {
      wrap.appendChild(
        this.renderActionCard(draft, actions, action, idx, scopeKey),
      );
    });

    const addBar = this.el("div", {
      display: "flex",
      flexWrap: "wrap",
      gap: "8px",
    });
    const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-action-add-note"),
        "#59c0bc",
        () => {
          actions.push({
            type: "writeNote",
            titleTemplate: "[AI] {{title}}",
            noteTags: [getTemplateNoteTag(draft.id)],
            writeMode: "overwrite",
            contentSource: "merged",
          });
          this.render();
        },
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-action-add-field"),
        "#59c0bc",
        () => {
          actions.push({
            type: "writeField",
            targetType: "extraKey",
            fieldName: "",
            writeMode: "overwrite",
            contentSource: "merged",
          });
          this.render();
        },
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-action-add-tags"),
        "#59c0bc",
        () => {
          actions.push({
            type: "addTags",
            sourceStepId: lastStepId,
            allowCreateNew: false,
            preserveExisting: true,
            excludeTagPrefixes: ["AI-"],
          });
          this.render();
        },
      ),
    );
    addBar.appendChild(
      this.createSmallBtn(
        getString("settings-templates-action-add-collections"),
        "#59c0bc",
        () => {
          actions.push({
            type: "assignCollections",
            sourceStepId: lastStepId,
            allowMultiple: true,
            allowCreateSubcollection: false,
            maxNewDepth: 1,
          });
          this.render();
        },
      ),
    );
    wrap.appendChild(addBar);
    return wrap;
  }

  private renderActionCard(
    draft: ProcessingTemplate,
    actions: TemplateAction[],
    action: TemplateAction,
    idx: number,
    scopeKey: string,
  ): HTMLElement {
    const card = this.el("div", {
      border: "1px solid var(--ai-border)",
      borderRadius: "6px",
      padding: "10px 12px",
      display: "flex",
      flexDirection: "column",
      gap: "8px",
      background: "var(--ai-surface)",
    });

    const header = this.el("div", {
      display: "flex",
      justifyContent: "space-between",
      alignItems: "center",
    });
    const typeLabel =
      action.type === "writeNote"
        ? "settings-templates-action-type-note"
        : action.type === "writeField"
          ? "settings-templates-action-type-field"
          : action.type === "addTags"
            ? "settings-templates-action-type-tags"
            : "settings-templates-action-type-collections";
    header.appendChild(
      this.el("strong", { fontSize: "13px" }, getString(typeLabel)),
    );
    header.appendChild(
      this.createSmallBtn(
        getString("task-queue-action-delete"),
        "#f44336",
        () => {
          actions.splice(idx, 1);
          this.render();
        },
      ),
    );
    card.appendChild(header);

    const stepOptions = draft.steps.map((s) => ({
      value: s.id,
      label: `${s.name} (${s.id})`,
    }));

    if (action.type === "writeNote") {
      const titleInput = createInput(
        `act-note-title-${scopeKey}-${idx}`,
        "text",
        action.titleTemplate,
        getString("settings-templates-input-existing-pattern-placeholder"),
      );
      titleInput.addEventListener("input", () => {
        action.titleTemplate = titleInput.value;
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-action-note-title"),
          titleInput,
        ),
      );
      const tagsInput = createInput(
        `act-note-tags-${scopeKey}-${idx}`,
        "text",
        (action.noteTags || []).join(", "),
        getTemplateNoteTag(draft.id),
      );
      tagsInput.addEventListener("input", () => {
        action.noteTags = parseCommaList(tagsInput.value);
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-action-note-tags"),
          tagsInput,
        ),
      );
      const row = this.el("div", {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: "8px",
      });
      row.appendChild(
        createFormGroup(
          getString("settings-templates-action-write-mode"),
          createSelect(
            `act-note-mode-${scopeKey}-${idx}`,
            [
              {
                value: "overwrite",
                label: getString("settings-ui-policy-overwrite"),
              },
              {
                value: "append",
                label: getString("settings-ui-policy-append"),
              },
              {
                value: "createNew",
                label: getString("settings-templates-write-mode-create-new"),
              },
            ],
            action.writeMode,
            (val) => {
              action.writeMode =
                val === "append" || val === "createNew" ? val : "overwrite";
            },
          ),
        ),
      );
      row.appendChild(
        createFormGroup(
          getString("settings-templates-action-content-source"),
          createSelect(
            `act-note-src-${scopeKey}-${idx}`,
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
              this.render();
            },
          ),
        ),
      );
      card.appendChild(row);
      if (action.contentSource === "step" && stepOptions.length > 0) {
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-note-step-${scopeKey}-${idx}`,
              stepOptions,
              action.stepId || stepOptions[0].value,
              (val) => {
                action.stepId = val;
              },
            ),
          ),
        );
      }
      card.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-action-slot-resume"),
          Boolean(action.enableSlotResume),
          (v) => {
            action.enableSlotResume = v;
          },
        ),
      );
    } else if (action.type === "writeField") {
      const row1 = this.el("div", {
        display: "grid",
        gridTemplateColumns: "160px 1fr",
        gap: "8px",
      });
      row1.appendChild(
        createSelect(
          `act-fld-target-${scopeKey}-${idx}`,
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
            action.targetType =
              val === "extraKey" ? "extraKey" : "standardField";
          },
        ),
      );
      const fldInput = createInput(
        `act-fld-name-${scopeKey}-${idx}`,
        "text",
        action.fieldName,
        "shortTitle / Summary",
      );
      fldInput.addEventListener("input", () => {
        action.fieldName = fldInput.value;
      });
      row1.appendChild(fldInput);
      card.appendChild(row1);

      const row2 = this.el("div", {
        display: "grid",
        gridTemplateColumns: "1fr 1fr",
        gap: "8px",
      });
      row2.appendChild(
        createFormGroup(
          getString("settings-templates-action-write-mode"),
          createSelect(
            `act-fld-mode-${scopeKey}-${idx}`,
            [
              {
                value: "overwrite",
                label: getString("settings-ui-policy-overwrite"),
              },
              {
                value: "append",
                label: getString("settings-ui-policy-append"),
              },
            ],
            action.writeMode,
            (val) => {
              action.writeMode = val === "append" ? "append" : "overwrite";
            },
          ),
        ),
      );
      row2.appendChild(
        createFormGroup(
          getString("settings-templates-action-content-source"),
          createSelect(
            `act-fld-src-${scopeKey}-${idx}`,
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
              this.render();
            },
          ),
        ),
      );
      card.appendChild(row2);
      if (action.contentSource === "step" && stepOptions.length > 0) {
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-fld-step-${scopeKey}-${idx}`,
              stepOptions,
              action.stepId || stepOptions[0].value,
              (val) => {
                action.stepId = val;
              },
            ),
          ),
        );
      }
    } else if (action.type === "addTags") {
      if (stepOptions.length > 0) {
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-tag-step-${scopeKey}-${idx}`,
              stepOptions,
              action.sourceStepId || stepOptions[0].value,
              (val) => {
                action.sourceStepId = val;
              },
            ),
          ),
        );
      }
      card.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-action-allow-create-tag"),
          action.allowCreateNew,
          (v) => {
            action.allowCreateNew = v;
          },
        ),
      );
      const exInput = createInput(
        `act-tag-ex-${scopeKey}-${idx}`,
        "text",
        (action.excludeTagPrefixes || []).join(", "),
        "AI-",
      );
      exInput.addEventListener("input", () => {
        action.excludeTagPrefixes = parseCommaList(exInput.value);
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-ignore-prefixes"),
          exInput,
        ),
      );
    } else if (action.type === "assignCollections") {
      if (stepOptions.length > 0) {
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-col-step-${scopeKey}-${idx}`,
              stepOptions,
              action.sourceStepId || stepOptions[0].value,
              (val) => {
                action.sourceStepId = val;
              },
            ),
          ),
        );
      }
      card.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-action-allow-multiple"),
          action.allowMultiple,
          (v) => {
            action.allowMultiple = v;
          },
        ),
      );
      card.appendChild(
        createFormGroup(
          getString("settings-templates-action-scope-collections"),
          this.createCollectionMultiPicker(
            action.scopeCollectionIds || [],
            (ids) => {
              action.scopeCollectionIds = ids;
            },
          ),
        ),
      );
      card.appendChild(
        createFormGroup(
          getString("settings-templates-action-exclude-collections"),
          this.createCollectionMultiPicker(
            action.excludedCollectionIds || [],
            (ids) => {
              action.excludedCollectionIds = ids;
            },
          ),
        ),
      );
      card.appendChild(
        this.createCheckboxRow(
          getString("settings-templates-action-allow-create-sub"),
          action.allowCreateSubcollection,
          (v) => {
            action.allowCreateSubcollection = v;
            this.render();
          },
        ),
      );
      if (action.allowCreateSubcollection) {
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-create-parents"),
            this.createCollectionMultiPicker([], () => {}, {
              allowRootNull: true,
              selectedNullableIds: action.createUnderParentIds || [],
              onChangeNullable: (ids) => {
                action.createUnderParentIds = ids;
              },
            }),
          ),
        );
        const depthInput = createInput(
          `act-col-depth-${scopeKey}-${idx}`,
          "number",
          String(action.maxNewDepth || 1),
        );
        depthInput.addEventListener("input", () => {
          const n = parseInt(depthInput.value, 10);
          action.maxNewDepth = Number.isFinite(n) && n >= 1 ? n : 1;
        });
        card.appendChild(
          createFormGroup(
            getString("settings-templates-action-max-depth"),
            depthInput,
          ),
        );
      }
      card.appendChild(
        createFormGroup(
          getString("settings-templates-action-remove-sources"),
          this.createCollectionMultiPicker(
            action.removeFromSourceCollectionIds || [],
            (ids) => {
              action.removeFromSourceCollectionIds = ids;
            },
          ),
        ),
      );
    }

    return card;
  }
}
