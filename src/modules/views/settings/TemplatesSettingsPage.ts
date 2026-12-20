/**
 * 模板管理设置页（macOS Sequoia 风格重构版）
 *
 * - 顶部紧凑模板切换栏 + 快捷操作（消除双栏侧栏嵌套）
 * - 三分段子视图：基础与触发 / 步骤流水线 / 动作与输出
 * - 局部容器精准刷新 + 显式保存毛玻璃浮动栏 + 脏状态检测与离开守卫
 * - 模板变量一键插入芯片条 + 可搜索合集多选器 + 文件导入/导出弹窗
 * 每次保存、删除、重置内置模板或导入后，自动同步状态列与所有主窗口条目右键菜单。
 */

import { getString } from "../../../utils/locale";
import { getPref } from "../../../utils/prefs";
import {
  OUTPUT_LANGUAGE_DOMAINS,
  type OutputLanguageDomain,
} from "../../../utils/outputLanguage";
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
  PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA,
  PROCESSING_TEMPLATE_EXPORT_SCHEMA,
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
  createButton,
  createDisclosure,
  createFormGroup,
  createInput,
  createInsetGroup,
  createSearchInput,
  createSegmentedControl,
  createSelect,
  createSettingRow,
  createTextarea,
  createToggleSwitch,
  openConfirmSheet,
  openModalSheet,
  type CustomSelectElement,
  type SegmentedControlHandle,
} from "../ui/components";
import { createIcon } from "../ui/icons";
import { createHtmlElement } from "../ui/theme";

type TemplateEditorTab = "basics" | "steps" | "actions";

interface VariableChipSpec {
  token: string;
  isStepRef?: boolean;
}

const BASE_TEMPLATE_VARIABLES: string[] = [
  "{{title}}",
  "{{shortTitle}}",
  "{{authors}}",
  "{{firstAuthor}}",
  "{{year}}",
  "{{publicationTitle}}",
  "{{abstract}}",
  "{{doi}}",
  "{{itemType}}",
  "{{templateName}}",
  "{{date}}",
  "{{field.name}}",
  "{{extra.key}}",
  "{{existingNotes}}",
  "{{itemTags}}",
  "{{allTags}}",
  "{{allCollections}}",
  "{{previousOutput}}",
  "{{mergedOutput}}",
];

const OUTPUT_LANGUAGE_ZH_CN = "\u7b80\u4f53\u4e2d\u6587";
const OUTPUT_LANGUAGE_JA = "\u65e5\u672c\u8a9e";

const CHAPTER_TEMPLATE_VARIABLES: string[] = [
  "{{stepName}}",
  "{{chapter_index}}",
  "{{title_zh}}",
  "{{title_en}}",
];

const PLANNING_TEMPLATE_VARIABLES: string[] = [
  "{{title}}",
  "{{shortTitle}}",
  "{{authors}}",
  "{{year}}",
  "{{abstract}}",
  "{{doi}}",
  "{{existingNotes}}",
  "{{itemTags}}",
  "{{allTags}}",
  "{{allCollections}}",
  "{{previousOutput}}",
  "{{field.name}}",
  "{{extra.key}}",
];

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

function sanitizeFilenameSegment(raw: string): string {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[\\/:*?"<>|\s]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return cleaned.slice(0, 60) || "template";
}

async function notifyTemplateMenusChanged(): Promise<void> {
  try {
    const { refreshTemplateContextMenus } = await import("../../../hooks");
    refreshTemplateContextMenus();
  } catch (error) {
    ztoolkit.log("[TemplatesSettingsPage] 刷新右键菜单失败:", error);
  }
}

function buildStepVariableChips(
  draft: ProcessingTemplate,
  currentStepIdx: number,
  target: "prompt" | "planning",
  mode: TemplateStep["mode"],
): VariableChipSpec[] {
  const base: VariableChipSpec[] = (
    target === "planning"
      ? PLANNING_TEMPLATE_VARIABLES
      : BASE_TEMPLATE_VARIABLES
  ).map((token) => ({ token }));

  const stepRefChips: VariableChipSpec[] = [];
  draft.steps.forEach((candidate, idx) => {
    if (idx < currentStepIdx && candidate.id.trim()) {
      stepRefChips.push({
        token: `{{steps.${candidate.id}.output}}`,
        isStepRef: true,
      });
    }
  });
  if (stepRefChips.length === 0) {
    stepRefChips.push({
      token: "{{steps.stepId.output}}",
      isStepRef: true,
    });
  }

  const chapterChips: VariableChipSpec[] =
    target === "prompt" && mode === "chapter_loop"
      ? CHAPTER_TEMPLATE_VARIABLES.map((token) => ({ token }))
      : target === "prompt"
        ? [{ token: "{{stepName}}" }]
        : [];

  return [...base, ...stepRefChips, ...chapterChips];
}

function insertTextAtCursor(
  textarea: HTMLTextAreaElement,
  snippet: string,
  onAfterInsert: (nextValue: string) => void,
): void {
  const prevScrollTop = textarea.scrollTop;
  const start =
    typeof textarea.selectionStart === "number"
      ? textarea.selectionStart
      : textarea.value.length;
  const end =
    typeof textarea.selectionEnd === "number"
      ? textarea.selectionEnd
      : textarea.value.length;
  const before = textarea.value.slice(0, start);
  const after = textarea.value.slice(end);
  textarea.value = `${before}${snippet}${after}`;
  const nextCursor = start + snippet.length;
  try {
    textarea.focus();
    textarea.setSelectionRange(nextCursor, nextCursor);
  } catch {
    // Ignore selection errors in non-focused/headless elements
  }
  textarea.scrollTop = prevScrollTop;
  onAfterInsert(textarea.value);
}

export class TemplatesSettingsPage {
  private container: HTMLElement;
  private readonly doc: Document;
  private selectedTemplateId: string | null = null;
  private draft: ProcessingTemplate | null = null;
  private savedSnapshot = "";
  private isNewDraft = false;
  private activeTab: TemplateEditorTab = "basics";
  private expandedStepActionIds = new Set<string>();
  private collectionNodes: CollectionNode[] = [];

  // Live UI references for surgical updates without full re-render
  private switcherSelectEl: CustomSelectElement | null = null;
  private switcherMetaEl: HTMLElement | null = null;
  private tabContentEl: HTMLElement | null = null;
  private segmentedHandle: SegmentedControlHandle<TemplateEditorTab> | null =
    null;
  private saveBarEl: HTMLElement | null = null;
  private saveStatusIconWrapEl: HTMLElement | null = null;
  private saveStatusTextEl: HTMLElement | null = null;
  private discardBtnEl: HTMLButtonElement | null = null;
  private saveBtnEl: HTMLButtonElement | null = null;
  private isSwitchingTemplate = false;
  private autoSaveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(container: HTMLElement) {
    this.container = container;
    this.doc = container.ownerDocument || Zotero.getMainWindow().document;
  }

  public selectTemplate(templateId: string): void {
    if (!templateId || templateId === this.selectedTemplateId) return;
    this.commitLoadedState(TemplateStore.getTemplate(templateId), false);
    this.render();
  }

  public flushPendingSave(): void {
    if (this.autoSaveTimer) {
      clearTimeout(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
    if (this.isDirty()) this.handleSave();
  }

  public isDirty(): boolean {
    if (!this.draft) return false;
    if (this.isNewDraft) return true;
    return JSON.stringify(this.draft) !== this.savedSnapshot;
  }

  public async canLeave(): Promise<boolean> {
    this.flushPendingSave();
    if (!this.isDirty()) return true;
    const name =
      this.draft?.name?.trim() ||
      getString("settings-templates-default-new-name");
    const confirmed = await openConfirmSheet({
      title: getString("settings-templates-unsaved-leave-title"),
      message: getString("settings-templates-unsaved-leave-message", {
        args: { name },
      }),
      confirmLabel: getString("settings-templates-unsaved-confirm-discard"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
    if (!confirmed) return false;
    this.discardDraftChanges();
    return true;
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

  private commitLoadedState(
    template: ProcessingTemplate | null,
    isNew: boolean = false,
  ): void {
    this.draft = template ? cloneProcessingTemplate(template) : null;
    this.selectedTemplateId = template ? template.id : null;
    this.isNewDraft = isNew;
    this.savedSnapshot =
      template && !isNew && this.draft ? JSON.stringify(this.draft) : "";
  }

  private discardDraftChanges(): void {
    if (!this.draft) return;
    if (this.isNewDraft) {
      const templates = TemplateStore.listTemplates();
      this.commitLoadedState(templates.length > 0 ? templates[0] : null, false);
      return;
    }
    if (this.savedSnapshot) {
      try {
        const restored = JSON.parse(this.savedSnapshot) as ProcessingTemplate;
        this.commitLoadedState(restored, false);
        return;
      } catch {
        // Fallback to store lookup below
      }
    }
    const found = this.selectedTemplateId
      ? TemplateStore.listTemplates().find(
          (t) => t.id === this.selectedTemplateId,
        )
      : null;
    this.commitLoadedState(found || null, false);
  }

  private markDirty(): void {
    this.syncSaveBar();
    this.refreshSwitcherMeta();
    this.scheduleAutoSave();
  }

  private scheduleAutoSave(): void {
    if (!this.draft) return;
    if (this.autoSaveTimer) clearTimeout(this.autoSaveTimer);
    this.autoSaveTimer = setTimeout(() => {
      this.autoSaveTimer = null;
      if (this.isDirty()) this.handleSave();
    }, 600);
  }

  private syncSaveBar(): void {
    if (
      !this.saveBarEl ||
      !this.saveStatusTextEl ||
      !this.saveStatusIconWrapEl
    ) {
      return;
    }
    const dirty = this.isDirty();
    this.saveBarEl.classList.toggle("is-dirty", dirty);

    this.saveStatusIconWrapEl.textContent = "";
    this.saveStatusIconWrapEl.appendChild(
      createIcon(dirty ? "alert-circle" : "check-circle", {
        size: 14,
        doc: this.doc,
      }),
    );

    if (this.isNewDraft) {
      this.saveStatusTextEl.textContent = getString(
        "settings-templates-savebar-new",
      );
    } else if (dirty) {
      this.saveStatusTextEl.textContent = getString(
        "settings-templates-savebar-dirty",
      );
    } else {
      this.saveStatusTextEl.textContent = getString(
        "settings-templates-savebar-clean",
      );
    }

    if (this.discardBtnEl) {
      this.discardBtnEl.disabled = !dirty;
    }
    if (this.saveBtnEl) {
      this.saveBtnEl.disabled = !dirty;
    }
  }

  private createPill(
    text: string,
    tone: "default" | "success" | "warn" | "info" | "error" = "default",
    withDot?: "enabled" | "disabled",
  ): HTMLElement {
    const className =
      tone === "default" ? "ai-pill" : `ai-pill ai-pill--${tone}`;
    const pill = createHtmlElement(this.doc, "span", { className });
    if (withDot) {
      pill.appendChild(
        createHtmlElement(this.doc, "span", {
          className:
            withDot === "enabled"
              ? "ai-tpl-dot is-enabled"
              : "ai-tpl-dot is-disabled",
        }),
      );
    }
    pill.appendChild(
      createHtmlElement(this.doc, "span", { textContent: text }),
    );
    return pill;
  }

  private formatTemplateOptionLabel(tpl: ProcessingTemplate): string {
    if (tpl.builtin && !tpl.enabled) {
      return getString("settings-templates-option-builtin-disabled", {
        args: { name: tpl.name },
      });
    }
    if (tpl.builtin) {
      return getString("settings-templates-option-builtin", {
        args: { name: tpl.name },
      });
    }
    if (!tpl.enabled) {
      return getString("settings-templates-option-disabled", {
        args: { name: tpl.name },
      });
    }
    return tpl.name;
  }

  private refreshSwitcherMeta(): void {
    if (!this.switcherMetaEl) return;
    this.switcherMetaEl.textContent = "";
    const draft = this.draft;
    if (!draft) return;

    this.switcherMetaEl.appendChild(
      this.createPill(
        getString(
          draft.enabled
            ? "settings-templates-badge-enabled"
            : "settings-templates-badge-disabled",
        ),
        draft.enabled ? "success" : "default",
        draft.enabled ? "enabled" : "disabled",
      ),
    );

    this.switcherMetaEl.appendChild(
      this.createPill(
        getString(
          draft.builtin
            ? "settings-templates-badge-builtin"
            : "settings-templates-badge-custom",
        ),
        draft.builtin ? "info" : "default",
      ),
    );

    this.switcherMetaEl.appendChild(
      this.createPill(
        getString("settings-templates-step-count", {
          args: { count: draft.steps.length },
        }),
        "default",
      ),
    );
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
    const picker = createHtmlElement(this.doc, "div", {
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
    for (const node of this.collectionNodes) {
      nodeMap.set(node.id, node);
    }

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker__header",
    });

    const searchHandle = createSearchInput({
      placeholder: getString(
        "settings-templates-collection-search-placeholder",
      ),
      doc: this.doc,
      onInput: (val) => {
        searchQuery = val.trim().toLowerCase();
        renderList();
      },
    });

    const countPill = this.createPill(
      getString("settings-templates-collection-selected-count", {
        args: { count: 0 },
      }),
      "default",
    );

    const clearBtn = createButton({
      label: getString("settings-templates-collection-clear"),
      variant: "subtle",
      size: "sm",
      doc: this.doc,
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
        this.markDirty();
        renderChips();
        renderList();
      },
    });

    const meta = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-picker__meta",
      children: [countPill, clearBtn],
    });
    header.append(searchHandle.container, meta);

    const chipsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-chips",
    });
    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-col-list",
    });

    const applyToggle = (id: number | null, checked: boolean) => {
      const next = getSelectedSet();
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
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
      this.markDirty();
      renderChips();
      renderList();
    };

    const renderChips = () => {
      const current = Array.from(getSelectedSet());
      const countText = getString(
        "settings-templates-collection-selected-count",
        { args: { count: current.length } },
      );
      const countSpan = countPill.querySelector("span") || countPill;
      countSpan.textContent = countText;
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

        const removeBtn = createHtmlElement(this.doc, "button", {
          className: "ai-tpl-col-chip__remove",
          title: getString("settings-templates-collection-remove-chip", {
            args: { name: labelText },
          }),
          attributes: {
            type: "button",
            "aria-label": getString(
              "settings-templates-collection-remove-chip",
              { args: { name: labelText } },
            ),
          },
          children: [
            createIcon("x", { size: 11, strokeWidth: 2, doc: this.doc }),
          ],
        });
        removeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          applyToggle(id, false);
        });

        const chip = createHtmlElement(this.doc, "span", {
          className: "ai-tpl-col-chip",
          title: labelText,
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-col-chip__label",
              textContent: labelText,
            }),
            removeBtn,
          ],
        });
        chipsWrap.appendChild(chip);
      }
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

      if (this.collectionNodes.length === 0) {
        if (renderedCount === 0) {
          listWrap.appendChild(
            createHtmlElement(this.doc, "div", {
              className: "ai-tpl-col-empty",
              textContent: getString("settings-templates-no-collections"),
            }),
          );
        }
        return;
      }

      for (const node of this.collectionNodes) {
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
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-col-empty",
            textContent: getString("settings-templates-collection-no-match"),
          }),
        );
      }
    };

    const createItemRow = (
      labelText: string,
      checked: boolean,
      onToggle: (nextChecked: boolean) => void,
    ): HTMLElement => {
      const row = createHtmlElement(this.doc, "label", {
        className: "ai-tpl-col-item",
        title: labelText,
      });
      const cb = createHtmlElement(this.doc, "input", {
        attributes: { type: "checkbox" },
      });
      cb.checked = checked;
      cb.addEventListener("change", () => onToggle(cb.checked));
      const text = createHtmlElement(this.doc, "span", {
        className: "ai-tpl-col-item__label",
        textContent: labelText,
      });
      row.append(cb, text);
      return row;
    };

    picker.append(header, chipsWrap, listWrap);
    renderChips();
    renderList();
    return picker;
  }

  private async copyJsonText(
    jsonText: string,
    textarea: HTMLTextAreaElement,
  ): Promise<boolean> {
    try {
      if (Zotero.Utilities?.Internal?.copyTextToClipboard) {
        Zotero.Utilities.Internal.copyTextToClipboard(jsonText);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      const nav = this.doc.defaultView?.navigator || navigator;
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(jsonText);
        return true;
      }
    } catch {
      // Fallback below
    }
    try {
      textarea.focus();
      textarea.select();
      return Boolean(this.doc.execCommand?.("copy"));
    } catch {
      return false;
    }
  }

  private async saveJsonFile(
    json: string,
    filename: string,
    dialogTitle: string,
  ): Promise<"saved" | "cancelled" | "failed"> {
    try {
      if (
        typeof ChromeUtils !== "undefined" &&
        typeof ChromeUtils.importESModule === "function"
      ) {
        const { FilePicker } = ChromeUtils.importESModule(
          "chrome://zotero/content/modules/filePicker.mjs",
        );
        const fp = new FilePicker();
        const parentWin = this.doc.defaultView || Zotero.getMainWindow();
        fp.init(parentWin, dialogTitle, fp.modeSave);
        fp.defaultString = filename;
        fp.defaultExtension = "json";
        fp.appendFilter("JSON (*.json)", "*.json");
        const result = await fp.show();
        if (result !== fp.returnOK && result !== fp.returnReplace) {
          return "cancelled";
        }
        const targetPath =
          typeof fp.file === "string" ? fp.file : fp.file?.path;
        if (targetPath) {
          if (typeof Zotero?.File?.putContentsAsync === "function") {
            await Zotero.File.putContentsAsync(targetPath, json);
            return "saved";
          }
          if (typeof IOUtils?.writeUTF8 === "function") {
            await IOUtils.writeUTF8(targetPath, json);
            return "saved";
          }
        }
      }
    } catch (error) {
      ztoolkit?.log?.(
        "[TemplatesSettingsPage] 原生文件保存失败，尝试回退下载:",
        error,
      );
    }

    const win = this.doc.defaultView as (Window & typeof globalThis) | null;
    const BlobCtor = win?.Blob || globalThis.Blob;
    const URLApi = win?.URL || globalThis.URL;
    if (!BlobCtor || !URLApi?.createObjectURL) {
      return "failed";
    }
    const blob = new BlobCtor([json], {
      type: "application/json;charset=utf-8",
    });
    const url = URLApi.createObjectURL(blob);
    const link = createHtmlElement(this.doc, "a", {
      attributes: {
        href: url,
        download: filename,
      },
      styles: { display: "none" },
    });
    const host = this.doc.body || this.doc.documentElement;
    host?.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => {
      try {
        URLApi.revokeObjectURL(url);
      } catch {
        // Ignore cleanup failure
      }
    }, 1000);
    return "saved";
  }

  private openJsonModal(
    title: string,
    jsonText: string,
    filename: string,
  ): void {
    const body = createHtmlElement(this.doc, "div", {
      className: "ai-json-modal-body",
    });

    const textarea = createHtmlElement(this.doc, "textarea", {
      id: "setting-template-json-export",
      className: "ai-textarea ai-json-textarea",
      attributes: { readonly: "true", spellcheck: "false" },
    });
    textarea.value = jsonText;

    const statusEl = createHtmlElement(this.doc, "div", {
      className: "ai-json-status",
      attributes: { role: "status" },
    });

    const downloadBtn = createButton({
      label: getString("settings-templates-export-download"),
      icon: "download",
      variant: "primary",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.saveJsonFile(jsonText, filename, title).then((outcome) => {
          if (outcome === "saved") {
            statusEl.className = "ai-json-status ai-json-status--ok";
            statusEl.textContent = getString(
              "settings-templates-export-downloaded",
            );
          } else if (outcome === "failed") {
            statusEl.className = "ai-json-status ai-json-status--error";
            statusEl.textContent = getString(
              "settings-data-export-save-failed",
            );
          }
        });
      },
    });

    const copyBtn = createButton({
      label: getString("settings-templates-copy-json"),
      icon: "copy",
      variant: "secondary",
      size: "sm",
      doc: this.doc,
      onClick: () => {
        void this.copyJsonText(jsonText, textarea).then((ok) => {
          statusEl.className = ok
            ? "ai-json-status ai-json-status--ok"
            : "ai-json-status ai-json-status--error";
          statusEl.textContent = ok
            ? getString("settings-templates-json-copied")
            : getString("settings-templates-export-copy-failed");
        });
      },
    });

    const toolbar = createHtmlElement(this.doc, "div", {
      className: "ai-json-modal-toolbar",
      children: [downloadBtn, copyBtn],
    });

    body.append(toolbar, textarea, statusEl);

    const closeBtn = createButton({
      label: getString("settings-data-close"),
      variant: "secondary",
      doc: this.doc,
    });

    const handle = openModalSheet({
      title,
      body,
      footer: [closeBtn],
      width: "680px",
      doc: this.doc,
    });

    closeBtn.addEventListener("click", () => handle.close());
  }

  private openImportJsonModal(): void {
    const body = createHtmlElement(this.doc, "div", {
      className: "ai-json-modal-body",
    });

    const descEl = createHtmlElement(this.doc, "div", {
      className: "ai-setting-row__desc",
      textContent: getString("settings-templates-import-desc"),
    });

    const fileInput = createHtmlElement(this.doc, "input", {
      attributes: {
        type: "file",
        accept: ".json,application/json",
      },
      styles: { display: "none" },
    });

    const fileNameLabel = createHtmlElement(this.doc, "span", {
      className: "ai-setting-row__desc",
    });

    const textarea = createHtmlElement(this.doc, "textarea", {
      id: "setting-template-json-import",
      className: "ai-textarea ai-json-textarea",
      attributes: { spellcheck: "false" },
    });
    textarea.placeholder = getString("settings-templates-import-placeholder");

    const statusEl = createHtmlElement(this.doc, "div", {
      className: "ai-json-status",
      attributes: { role: "status" },
    });

    const cancelBtn = createButton({
      label: getString("dialog-button-cancel"),
      variant: "secondary",
      doc: this.doc,
    });
    const importBtn = createButton({
      label: getString("settings-templates-import-confirm"),
      icon: "upload",
      variant: "primary",
      disabled: true,
      doc: this.doc,
    });

    const validateJson = (): boolean => {
      const raw = textarea.value.trim();
      if (!raw) {
        statusEl.className = "ai-json-status";
        statusEl.textContent = getString(
          "settings-templates-import-status-empty",
        );
        importBtn.disabled = true;
        return false;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== "object") {
          throw new Error(
            getString("settings-templates-import-object-or-array-required"),
          );
        }
        statusEl.className = "ai-json-status ai-json-status--ok";
        if (Array.isArray(parsed)) {
          statusEl.textContent = getString(
            "settings-templates-import-status-valid-collection",
            { args: { count: parsed.length } },
          );
        } else {
          const obj = parsed as Record<string, unknown>;
          if (
            obj.schema === PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA &&
            Array.isArray(obj.templates)
          ) {
            statusEl.textContent = getString(
              "settings-templates-import-status-valid-collection",
              { args: { count: obj.templates.length } },
            );
          } else if (
            obj.schema === PROCESSING_TEMPLATE_EXPORT_SCHEMA &&
            obj.template &&
            typeof obj.template === "object"
          ) {
            const tplName = String(
              (obj.template as Record<string, unknown>).name || "template",
            );
            statusEl.textContent = getString(
              "settings-templates-import-status-valid-single",
              { args: { name: tplName } },
            );
          } else if (typeof obj.name === "string" && Array.isArray(obj.steps)) {
            statusEl.textContent = getString(
              "settings-templates-import-status-valid-single",
              { args: { name: obj.name } },
            );
          } else {
            statusEl.textContent = getString(
              "settings-templates-import-status-valid-generic",
            );
          }
        }
        importBtn.disabled = false;
        return true;
      } catch (error: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString(
          "settings-templates-import-status-invalid",
          { args: { message: error?.message || String(error) } },
        );
        importBtn.disabled = true;
        return false;
      }
    };

    const chooseFileBtn = createButton({
      label: getString("settings-templates-import-choose-file"),
      icon: "folder-open",
      variant: "secondary",
      size: "sm",
      doc: this.doc,
      onClick: () => fileInput.click(),
    });

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      void file
        .text()
        .then((content) => {
          textarea.value = content;
          fileNameLabel.textContent = getString(
            "settings-templates-import-file-loaded",
            { args: { name: file.name } },
          );
          validateJson();
        })
        .catch((error: any) => {
          statusEl.className = "ai-json-status ai-json-status--error";
          statusEl.textContent = getString(
            "settings-templates-import-file-read-failed",
            { args: { message: error?.message || String(error) } },
          );
        });
    });

    textarea.addEventListener("input", validateJson);

    const toolbar = createHtmlElement(this.doc, "div", {
      className: "ai-json-modal-toolbar",
      children: [chooseFileBtn, fileInput, fileNameLabel],
    });

    body.append(descEl, toolbar, textarea, statusEl);
    validateJson();

    const handle = openModalSheet({
      title: getString("settings-templates-import-title"),
      body,
      footer: [cancelBtn, importBtn],
      width: "680px",
      doc: this.doc,
    });

    cancelBtn.addEventListener("click", () => handle.close());
    importBtn.addEventListener("click", () => {
      if (!validateJson()) return;
      const raw = textarea.value.trim();
      try {
        const imported = TemplateStore.importTemplates(raw);
        if (imported.length > 0) {
          this.commitLoadedState(imported[0], false);
        }
        syncTemplateStatusColumns();
        void notifyTemplateMenusChanged();
        handle.close();
        this.showToast(
          getString("settings-templates-import-success", {
            args: { count: imported.length },
          }),
          "success",
        );
        this.render();
      } catch (error: any) {
        statusEl.className = "ai-json-status ai-json-status--error";
        statusEl.textContent = getString("settings-templates-import-failed", {
          args: { message: error?.message || String(error) },
        });
        this.showToast(
          getString("settings-templates-import-failed", {
            args: { message: error?.message || String(error) },
          }),
          "error",
        );
      }
    });
  }

  private async confirmDiscardForSwitch(): Promise<boolean> {
    if (!this.isDirty()) return true;
    const name =
      this.draft?.name?.trim() ||
      getString("settings-templates-default-new-name");
    return await openConfirmSheet({
      title: getString("settings-templates-unsaved-switch-title"),
      message: getString("settings-templates-unsaved-switch-message", {
        args: { name },
      }),
      confirmLabel: getString("settings-templates-unsaved-confirm-discard"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
  }

  public render(): void {
    this.container.innerHTML = "";
    this.collectionNodes = getAllLibraryCollections();
    this.switcherSelectEl = null;
    this.switcherMetaEl = null;
    this.tabContentEl = null;
    this.segmentedHandle = null;
    this.saveBarEl = null;
    this.saveStatusIconWrapEl = null;
    this.saveStatusTextEl = null;
    this.discardBtnEl = null;
    this.saveBtnEl = null;

    const templates = TemplateStore.listTemplates();
    if (!this.isNewDraft) {
      if (!this.selectedTemplateId && templates.length > 0) {
        this.commitLoadedState(templates[0], false);
      } else if (this.selectedTemplateId) {
        const found = templates.find((t) => t.id === this.selectedTemplateId);
        if (found) {
          if (!this.draft || this.draft.id !== this.selectedTemplateId) {
            this.commitLoadedState(found, false);
          } else if (!this.isDirty()) {
            this.commitLoadedState(found, false);
          }
        } else if (templates.length > 0) {
          this.commitLoadedState(templates[0], false);
        } else {
          this.commitLoadedState(null, false);
        }
      }
    }

    const page = createHtmlElement(this.doc, "div", {
      className: "ai-page ai-settings-page ai-tpl-page",
    });

    // 页头 + 全局操作按钮
    const header = createHtmlElement(this.doc, "header", {
      className: "ai-page__header",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-page__header-main",
          children: [
            createHtmlElement(this.doc, "h2", {
              className: "ai-page__title",
              textContent: getString("settings-templates-title"),
            }),
            createHtmlElement(this.doc, "p", {
              className: "ai-page__subtitle",
              textContent: getString("settings-templates-description"),
            }),
          ],
        }),
        createHtmlElement(this.doc, "div", {
          className: "ai-page__actions",
          children: [
            createButton({
              label: getString("settings-templates-new"),
              icon: "plus",
              variant: "primary",
              size: "sm",
              doc: this.doc,
              onClick: () => void this.handleCreateNew(),
            }),
            createButton({
              label: getString("settings-templates-import"),
              icon: "upload",
              variant: "secondary",
              size: "sm",
              doc: this.doc,
              onClick: () => {
                void (async () => {
                  if (!(await this.confirmDiscardForSwitch())) return;
                  this.openImportJsonModal();
                })();
              },
            }),
            createButton({
              label: getString("settings-templates-export-all"),
              icon: "download",
              variant: "secondary",
              size: "sm",
              doc: this.doc,
              onClick: () =>
                this.openJsonModal(
                  getString("settings-templates-export-all-title"),
                  TemplateStore.exportAllTemplates(),
                  "zotero-aiuto-templates-all.json",
                ),
            }),
          ],
        }),
      ],
    });
    page.appendChild(header);

    // 顶部紧凑模板切换工具栏（完全移除左侧二级侧栏）
    page.appendChild(this.renderSwitcherBar(templates));

    const draft = this.draft;
    if (!draft) {
      page.appendChild(
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-empty-state",
          textContent: getString("settings-templates-switcher-empty"),
        }),
      );
      this.container.appendChild(page);
      return;
    }

    // 3 分段子视图切换器
    const segmentedWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-segmented-wrap",
    });
    this.segmentedHandle = createSegmentedControl<TemplateEditorTab>({
      options: [
        {
          value: "basics",
          label: getString("settings-templates-tab-basics"),
          icon: "sliders",
        },
        {
          value: "steps",
          label: getString("settings-templates-tab-steps"),
          icon: "layers",
        },
        {
          value: "actions",
          label: getString("settings-templates-tab-actions"),
          icon: "wand",
        },
      ],
      value: this.activeTab,
      ariaLabel: getString("settings-templates-tab-aria"),
      doc: this.doc,
      onChange: (nextTab) => {
        this.activeTab = nextTab;
        this.renderActiveTab();
      },
    });
    segmentedWrap.appendChild(this.segmentedHandle.element);
    page.appendChild(segmentedWrap);

    // 当前分段内容容器
    this.tabContentEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-tab-panel",
    });
    page.appendChild(this.tabContentEl);

    // 底部毛玻璃显式保存浮动栏
    page.appendChild(this.renderSaveBar());

    this.container.appendChild(page);
    this.renderActiveTab();
    this.syncSaveBar();
  }

  private renderSwitcherBar(templates: ProcessingTemplate[]): HTMLElement {
    const bar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-switcher",
    });

    const left = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-switcher__left",
    });

    const selectOptions = templates.map((tpl) => ({
      value: tpl.id,
      label: this.formatTemplateOptionLabel(tpl),
    }));

    if (this.isNewDraft && this.draft) {
      selectOptions.unshift({
        value: this.draft.id,
        label: getString("settings-templates-option-unsaved", {
          args: {
            name:
              this.draft.name.trim() ||
              getString("settings-templates-default-new-name"),
          },
        }),
      });
    }

    if (selectOptions.length > 0) {
      const selectWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-switcher__select-wrap",
      });
      const currentVal = this.selectedTemplateId || selectOptions[0].value;
      const selectEl = createSelect(
        "tpl-switcher",
        selectOptions,
        currentVal,
        (nextId) => {
          void this.handleSelectTemplate(nextId);
        },
        this.doc,
      );
      selectEl.setAttribute(
        "aria-label",
        getString("settings-templates-switcher-label"),
      );
      this.switcherSelectEl = selectEl;
      selectWrap.appendChild(selectEl);
      left.appendChild(selectWrap);
    }

    this.switcherMetaEl = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-switcher__meta",
    });
    left.appendChild(this.switcherMetaEl);
    this.refreshSwitcherMeta();

    const actions = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-switcher__actions",
    });
    const draft = this.draft;
    if (draft) {
      actions.appendChild(
        createButton({
          label: getString("settings-templates-duplicate"),
          icon: "copy",
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => void this.handleDuplicate(),
        }),
      );
      actions.appendChild(
        createButton({
          label: getString("settings-templates-export-single"),
          icon: "download",
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            let json =
              this.isNewDraft || this.isDirty()
                ? null
                : TemplateStore.exportTemplate(draft.id);
            if (!json) {
              try {
                json = exportTemplateJson(draft);
              } catch {
                json = JSON.stringify(draft, null, 2);
              }
            }
            const slug = sanitizeFilenameSegment(draft.name || draft.id);
            this.openJsonModal(
              getString("settings-templates-export-single-title", {
                args: { name: draft.name },
              }),
              json,
              `zotero-aiuto-template-${slug}.json`,
            );
          },
        }),
      );
      if (draft.builtin) {
        actions.appendChild(
          createButton({
            label: getString("settings-templates-reset-builtin"),
            icon: "rotate-ccw",
            variant: "secondary",
            size: "sm",
            doc: this.doc,
            onClick: () => void this.handleResetBuiltin(),
          }),
        );
      } else {
        actions.appendChild(
          createButton({
            label: getString("settings-templates-delete"),
            icon: "trash",
            variant: "danger-outline",
            size: "sm",
            doc: this.doc,
            onClick: () => void this.handleDelete(),
          }),
        );
      }
    }

    bar.append(left, actions);
    return bar;
  }

  private renderSaveBar(): HTMLElement {
    const bar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-savebar",
      attributes: { role: "region", "aria-live": "polite" },
    });

    this.saveStatusIconWrapEl = createHtmlElement(this.doc, "span", {
      styles: { display: "inline-flex", alignItems: "center" },
    });
    this.saveStatusTextEl = createHtmlElement(this.doc, "span", {
      textContent: getString("settings-templates-savebar-clean"),
    });

    const status = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-savebar__status",
      children: [this.saveStatusIconWrapEl, this.saveStatusTextEl],
    });

    this.discardBtnEl = createButton({
      label: getString("settings-templates-discard"),
      icon: "rotate-ccw",
      variant: "secondary",
      size: "sm",
      disabled: true,
      doc: this.doc,
      onClick: () => this.handleDiscard(),
    });

    this.saveBtnEl = createButton({
      label: getString("settings-templates-save"),
      icon: "check",
      variant: "primary",
      size: "sm",
      disabled: true,
      doc: this.doc,
      onClick: () => this.handleSave(),
    });

    const actions = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-savebar__actions",
      children: [this.discardBtnEl, this.saveBtnEl],
    });

    bar.append(status, actions);
    this.saveBarEl = bar;
    return bar;
  }

  private async handleSelectTemplate(nextId: string): Promise<void> {
    if (!nextId || nextId === this.selectedTemplateId) return;
    if (this.isSwitchingTemplate) return;
    this.isSwitchingTemplate = true;
    try {
      const allowed = await this.confirmDiscardForSwitch();
      if (!allowed) {
        if (this.selectedTemplateId && this.switcherSelectEl) {
          this.switcherSelectEl.setValue(this.selectedTemplateId);
        }
        return;
      }
      const found = TemplateStore.listTemplates().find((t) => t.id === nextId);
      if (!found) return;
      this.commitLoadedState(found, false);
      this.render();
    } catch (error) {
      ztoolkit.log("[TemplatesSettingsPage] 切换模板失败:", error);
    } finally {
      this.isSwitchingTemplate = false;
    }
  }

  private async handleCreateNew(): Promise<void> {
    const allowed = await this.confirmDiscardForSwitch();
    if (!allowed) return;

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
    this.commitLoadedState(newTemplate, true);
    this.render();
  }

  private handleDiscard(): void {
    if (!this.isDirty()) return;
    this.discardDraftChanges();
    this.showToast(getString("settings-templates-discard-success"), "info");
    this.render();
  }

  private handleSave(): void {
    if (!this.draft) return;
    try {
      const saved = TemplateStore.saveTemplate(this.draft);
      this.commitLoadedState(saved, false);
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

  private async handleDuplicate(): Promise<void> {
    if (!this.draft) return;
    if (this.isDirty()) {
      const allowed = await this.confirmDiscardForSwitch();
      if (!allowed) return;
      this.discardDraftChanges();
      if (!this.draft) return;
    }
    const oldId = this.draft.id;
    const oldNoteTag = getTemplateNoteTag(oldId);
    const id = `tpl-${Date.now().toString(36)}`;
    const newNoteTag = getTemplateNoteTag(id);
    const copy = cloneProcessingTemplate(this.draft);
    copy.id = id;
    copy.name = `${copy.name} ${getString("settings-templates-copy-suffix")}`;
    copy.builtin = false;
    const rewriteNoteTags = (actions?: TemplateAction[]) => {
      if (!actions) return;
      for (const action of actions) {
        if (action.type === "writeNote" && Array.isArray(action.noteTags)) {
          action.noteTags = action.noteTags.map((tag) =>
            tag === oldNoteTag ? newNoteTag : tag,
          );
        }
      }
    };
    rewriteNoteTags(copy.finalActions);
    for (const step of copy.steps) {
      rewriteNoteTags(step.actions);
    }
    try {
      const saved = TemplateStore.saveTemplate(copy);
      this.commitLoadedState(saved, false);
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

  private async handleDelete(): Promise<void> {
    if (!this.draft || this.draft.builtin) return;
    const ok = await openConfirmSheet({
      title: getString("settings-templates-delete-title"),
      message: getString("settings-templates-delete-confirm", {
        args: { name: this.draft.name },
      }),
      confirmLabel: getString("settings-templates-delete"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
    if (!ok) return;

    if (!this.isNewDraft) {
      TemplateStore.deleteTemplate(this.draft.id);
      syncTemplateStatusColumns();
      void notifyTemplateMenusChanged();
    }
    this.commitLoadedState(null, false);
    this.showToast(getString("settings-templates-delete-success"), "success");
    this.render();
  }

  private async handleResetBuiltin(): Promise<void> {
    if (!this.draft?.builtin) return;
    const builtin = getBuiltinProcessingTemplateById(this.draft.id);
    if (!builtin) return;
    const ok = await openConfirmSheet({
      title: getString("settings-templates-reset-builtin-title"),
      message: getString("settings-templates-reset-builtin-confirm", {
        args: { name: this.draft.name },
      }),
      confirmLabel: getString("settings-templates-reset-builtin"),
      cancelLabel: getString("ui-confirm-cancel"),
      danger: true,
      doc: this.doc,
    });
    if (!ok) return;

    const restored = TemplateStore.resetBuiltinTemplate(this.draft.id);
    this.commitLoadedState(restored, false);
    syncTemplateStatusColumns();
    void notifyTemplateMenusChanged();
    this.showToast(
      getString("settings-templates-reset-builtin-success"),
      "success",
    );
    this.render();
  }

  private renderActiveTab(): void {
    if (!this.tabContentEl || !this.draft) return;
    this.tabContentEl.textContent = "";

    try {
      if (this.activeTab === "basics") {
        this.tabContentEl.appendChild(this.renderBasicGroup(this.draft));
        this.tabContentEl.appendChild(
          this.renderTemplateOverridesGroup(this.draft),
        );
        this.tabContentEl.appendChild(this.renderInputsGroup(this.draft));
        this.tabContentEl.appendChild(this.renderSkipRulesGroup(this.draft));
      } else if (this.activeTab === "steps") {
        this.tabContentEl.appendChild(this.renderStepsTab(this.draft));
      } else {
        this.tabContentEl.appendChild(this.renderFinalActionsTab(this.draft));
      }
    } catch (error) {
      ztoolkit.log(
        `[TemplatesSettingsPage] 渲染模板标签页失败 (${this.activeTab}):`,
        error,
      );
    }
  }

  /* =====================================================================
   * Tab 1: 基础与触发（基础配置 + 输入源 + 跳过规则）
   * ===================================================================== */

  private renderBasicGroup(draft: ProcessingTemplate): HTMLElement {
    const group = createInsetGroup({
      title: getString("settings-templates-section-basic"),
      doc: this.doc,
    });

    const nameInput = createInput(
      "tpl-name",
      "text",
      draft.name,
      getString("settings-templates-name-placeholder"),
      this.doc,
    );
    nameInput.classList.add("ai-settings-control-w-lg");
    nameInput.addEventListener("input", () => {
      draft.name = nameInput.value;
      this.markDirty();
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-name-label"),
        control: nameInput,
        doc: this.doc,
      }),
    );

    const descInput = createInput(
      "tpl-desc",
      "text",
      draft.description || "",
      getString("settings-templates-desc-placeholder"),
      this.doc,
    );
    descInput.classList.add("ai-settings-control-w-lg");
    descInput.addEventListener("input", () => {
      draft.description = descInput.value;
      this.markDirty();
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-desc-label"),
        control: descInput,
        doc: this.doc,
      }),
    );

    const enabledToggle = createToggleSwitch({
      id: "setting-tpl-enabled",
      checked: draft.enabled,
      doc: this.doc,
      onChange: (checked) => {
        draft.enabled = checked;
        this.markDirty();
      },
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-enabled-label"),
        description: getString("settings-templates-enabled-help"),
        control: enabledToggle,
        doc: this.doc,
      }),
    );

    const endpoints = LLMEndpointManager.getEndpoints();
    const endpointOptions = [
      { value: "", label: getString("settings-templates-endpoint-global") },
      ...endpoints.map((ep) => ({
        value: ep.id,
        label: ep.enabled
          ? `${ep.name} (${ep.model || ep.providerType})`
          : `${ep.name} (${ep.model || ep.providerType}) [${getString("endpoint-disabled")}]`,
      })),
    ];
    const boundEndpointId = draft.endpointId?.trim() || "";
    if (boundEndpointId && !endpoints.some((ep) => ep.id === boundEndpointId)) {
      endpointOptions.push({
        value: boundEndpointId,
        label: getString("settings-templates-endpoint-missing", {
          args: { id: boundEndpointId },
        }),
      });
    }
    const endpointSelect = createSelect(
      "tpl-endpoint",
      endpointOptions,
      boundEndpointId,
      (val) => {
        draft.endpointId = val || undefined;
        this.markDirty();
      },
      this.doc,
    );
    endpointSelect.classList.add("ai-settings-control-w-lg");
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-endpoint-label"),
        description: getString("settings-templates-endpoint-help"),
        control: endpointSelect,
        doc: this.doc,
      }),
    );

    const colToggle = createToggleSwitch({
      id: "setting-tpl-register-column",
      checked: Boolean(draft.registerStatusColumn),
      doc: this.doc,
      onChange: (checked) => {
        draft.registerStatusColumn = checked;
        this.markDirty();
      },
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-register-column-label"),
        description: getString("settings-templates-register-column-help"),
        control: colToggle,
        doc: this.doc,
      }),
    );

    return group.root;
  }

  private renderTemplateOverridesGroup(draft: ProcessingTemplate): HTMLElement {
    const group = createInsetGroup({
      title: getString("settings-templates-section-overrides"),
      description: getString("settings-templates-section-overrides-desc"),
      doc: this.doc,
    });

    const language = draft.outputLanguage?.trim() || "";
    const languagePresetValues = new Set([
      "",
      OUTPUT_LANGUAGE_ZH_CN,
      "English",
      OUTPUT_LANGUAGE_JA,
    ]);
    const languagePreset = languagePresetValues.has(language)
      ? language
      : "__custom__";
    const customLanguageInput = createInput(
      "tpl-output-language-custom",
      "text",
      languagePreset === "__custom__" ? language : "",
      getString("settings-output-language-placeholder"),
      this.doc,
    );
    customLanguageInput.classList.add("ai-settings-control-w-lg");
    const customLanguageRow = createSettingRow({
      label: getString("settings-output-language-custom-label"),
      control: customLanguageInput,
      doc: this.doc,
    });
    customLanguageRow.hidden = languagePreset !== "__custom__";

    const languageSelect = createSelect(
      "tpl-output-language",
      [
        {
          value: "",
          label: getString("settings-templates-output-language-follow"),
        },
        {
          value: OUTPUT_LANGUAGE_ZH_CN,
          label: getString("settings-output-language-preset-zh-cn"),
        },
        {
          value: "English",
          label: getString("settings-output-language-preset-en"),
        },
        {
          value: OUTPUT_LANGUAGE_JA,
          label: getString("settings-output-language-preset-ja"),
        },
        {
          value: "__custom__",
          label: getString("settings-output-language-preset-custom"),
        },
      ],
      languagePreset,
      (value) => {
        if (value === "__custom__") {
          customLanguageRow.hidden = false;
          customLanguageInput.focus();
          draft.outputLanguage = customLanguageInput.value.trim() || undefined;
        } else {
          customLanguageRow.hidden = true;
          draft.outputLanguage = value || undefined;
          customLanguageInput.value = "";
        }
        this.markDirty();
      },
      this.doc,
    );
    languageSelect.classList.add("ai-settings-control-w-lg");
    customLanguageInput.addEventListener("input", () => {
      if (languageSelect.getValue() === "__custom__") {
        draft.outputLanguage = customLanguageInput.value.trim() || undefined;
        this.markDirty();
      }
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-output-language-label"),
        description: getString("settings-output-language-help"),
        control: languageSelect,
        doc: this.doc,
      }),
    );
    group.appendRow(customLanguageRow);

    const domainLabels: Record<OutputLanguageDomain, string> = {
      general: "settings-output-language-domain-general",
      science: "settings-output-language-domain-science",
      engineering: "settings-output-language-domain-engineering",
      arts: "settings-output-language-domain-arts",
      business: "settings-output-language-domain-business",
      humanities: "settings-output-language-domain-humanities",
      medicine: "settings-output-language-domain-medicine",
      law: "settings-output-language-domain-law",
    };
    const domainSelect = createSelect(
      "tpl-output-language-domain",
      [
        {
          value: "",
          label: getString("settings-templates-output-language-domain-follow"),
        },
        ...OUTPUT_LANGUAGE_DOMAINS.map((domain) => ({
          value: domain,
          label: getString(domainLabels[domain]),
        })),
      ],
      draft.outputLanguageDomain || "",
      (value) => {
        draft.outputLanguageDomain = (value || undefined) as
          OutputLanguageDomain | undefined;
        this.markDirty();
      },
      this.doc,
    );
    domainSelect.classList.add("ai-settings-control-w-lg");
    group.appendRow(
      createSettingRow({
        label: getString("settings-output-language-domain-label"),
        description: getString("settings-output-language-domain-help"),
        control: domainSelect,
        doc: this.doc,
      }),
    );

    const pdfModeSelect = createSelect(
      "tpl-pdf-mode",
      [
        { value: "", label: getString("settings-templates-pdf-mode-follow") },
        { value: "base64", label: getString("settings-api-pdf-mode-base64") },
        { value: "text", label: getString("settings-api-pdf-mode-text") },
        { value: "mineru", label: getString("settings-api-pdf-mode-mineru") },
      ],
      draft.pdfModeOverride || "",
      (value) => {
        draft.pdfModeOverride =
          value === "base64" || value === "text" || value === "mineru"
            ? value
            : undefined;
        this.markDirty();
      },
      this.doc,
    );
    pdfModeSelect.classList.add("ai-settings-control-w-lg");
    group.appendRow(
      createSettingRow({
        label: getString("settings-api-pdf-mode-label"),
        description: getString("settings-api-pdf-mode-help"),
        control: pdfModeSelect,
        doc: this.doc,
      }),
    );

    const overrides = draft.generationOverrides || {};
    const overrideField = (
      key: "temperature" | "topP" | "maxOutputTokens",
      labelId: string,
      helpId: string,
      fallback: string,
      inputType: "number",
      min: string,
      max?: string,
      step?: string,
    ) => {
      const input = createInput(
        `tpl-generation-${key}`,
        inputType,
        overrides[key] === undefined ? "" : String(overrides[key]),
        fallback,
        this.doc,
      );
      input.classList.add("ai-settings-control-w-sm");
      input.min = min;
      if (max) input.max = max;
      if (step) input.step = step;
      const toggle = createToggleSwitch({
        id: `tpl-generation-${key}-enabled`,
        checked: overrides[key] !== undefined,
        doc: this.doc,
        onChange: (checked) => {
          if (!checked) {
            if (draft.generationOverrides) {
              delete draft.generationOverrides[key];
              if (Object.keys(draft.generationOverrides).length === 0) {
                draft.generationOverrides = undefined;
              }
            }
          } else {
            const parsed = Number(input.value || fallback);
            draft.generationOverrides = {
              ...(draft.generationOverrides || {}),
              [key]: Number.isFinite(parsed) ? parsed : Number(fallback),
            };
            input.value = String(draft.generationOverrides[key]);
          }
          input.disabled = !checked;
          this.markDirty();
        },
      });
      input.disabled = overrides[key] === undefined;
      input.addEventListener("input", () => {
        if (input.disabled) return;
        const parsed = Number(input.value);
        if (!Number.isFinite(parsed)) return;
        draft.generationOverrides = {
          ...(draft.generationOverrides || {}),
          [key]: parsed,
        };
        this.markDirty();
      });
      return createSettingRow({
        label: getString(labelId),
        description: `${getString(helpId)} ${getString("settings-templates-generation-override-enable")}`,
        control: createHtmlElement(this.doc, "div", {
          className: "ai-settings-inline",
          children: [toggle, input],
        }),
        doc: this.doc,
      });
    };

    const generationGroup = createInsetGroup({
      title: getString("settings-api-group-generation"),
      description: getString("settings-templates-section-overrides-desc"),
      doc: this.doc,
    });
    generationGroup.appendRow(
      overrideField(
        "temperature",
        "settings-api-temperature-label",
        "settings-api-temperature-help",
        String(getPref("temperature") || "0.7"),
        "number",
        "0",
        "2",
        "0.1",
      ),
    );
    generationGroup.appendRow(
      overrideField(
        "topP",
        "settings-api-top-p-label",
        "settings-api-top-p-help",
        String(getPref("topP") || "1.0"),
        "number",
        "0",
        "1",
        "0.05",
      ),
    );
    generationGroup.appendRow(
      overrideField(
        "maxOutputTokens",
        "settings-api-max-tokens-label",
        "settings-api-max-tokens-help",
        String(getPref("maxTokens") || "81920"),
        "number",
        "1",
        undefined,
        "1",
      ),
    );
    group.card.appendChild(generationGroup.root);
    return group.root;
  }

  private renderInputsGroup(draft: ProcessingTemplate): HTMLElement {
    const group = createInsetGroup({
      title: getString("settings-templates-section-inputs"),
      doc: this.doc,
    });

    const toggleItems: Array<{
      id: string;
      label: string;
      checked: boolean;
      onChange: (v: boolean) => void;
    }> = [
      {
        id: "tpl-input-metadata",
        label: getString("settings-templates-input-metadata"),
        checked: draft.inputs.metadataAndAbstract,
        onChange: (v) => {
          draft.inputs.metadataAndAbstract = v;
          this.markDirty();
        },
      },
      {
        id: "tpl-input-attachment",
        label: getString("settings-templates-input-attachment"),
        checked: draft.inputs.attachmentFulltext,
        onChange: (v) => {
          draft.inputs.attachmentFulltext = v;
          this.markDirty();
        },
      },
      {
        id: "tpl-input-item-tags",
        label: getString("settings-templates-input-item-tags"),
        checked: draft.inputs.itemTags,
        onChange: (v) => {
          draft.inputs.itemTags = v;
          this.markDirty();
        },
      },
      {
        id: "tpl-input-all-tags",
        label: getString("settings-templates-input-all-tags"),
        checked: draft.inputs.libraryAllTags,
        onChange: (v) => {
          draft.inputs.libraryAllTags = v;
          this.markDirty();
        },
      },
      {
        id: "tpl-input-all-collections",
        label: getString("settings-templates-input-all-collections"),
        checked: draft.inputs.libraryAllCollections,
        onChange: (v) => {
          draft.inputs.libraryAllCollections = v;
          this.markDirty();
        },
      },
    ];

    for (const item of toggleItems) {
      group.appendRow(
        createSettingRow({
          label: item.label,
          control: createToggleSwitch({
            id: `setting-${item.id}`,
            checked: item.checked,
            doc: this.doc,
            onChange: item.onChange,
          }),
          doc: this.doc,
        }),
      );
    }

    const fieldsInput = createInput(
      "tpl-item-fields",
      "text",
      draft.inputs.itemFields.join(", "),
      "shortTitle, publicationTitle, archive",
      this.doc,
    );
    fieldsInput.addEventListener("input", () => {
      draft.inputs.itemFields = parseCommaList(fieldsInput.value);
      this.markDirty();
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-input-fields-label"),
        control: fieldsInput,
        stacked: true,
        doc: this.doc,
      }),
    );

    const extraInput = createInput(
      "tpl-extra-keys",
      "text",
      draft.inputs.extraKeys.join(", "),
      "Citation Key, arXiv, Rating",
      this.doc,
    );
    extraInput.addEventListener("input", () => {
      draft.inputs.extraKeys = parseCommaList(extraInput.value);
      this.markDirty();
    });
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-input-extra-label"),
        control: extraInput,
        stacked: true,
        doc: this.doc,
      }),
    );

    const initialExisting = draft.inputs.existingNotes;
    const ensureExistingNotes = () => {
      if (!draft.inputs.existingNotes) {
        draft.inputs.existingNotes = {
          enabled: false,
          titlePattern: "",
          matchMode: "template",
          maxChars: 8000,
        };
      }
      return draft.inputs.existingNotes;
    };

    const existingFieldsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-nested-fields",
    });
    existingFieldsWrap.hidden = !initialExisting?.enabled;

    const notesGrid = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-inline-grid-3",
    });
    const matchModeSelect = createSelect(
      "tpl-existing-note-mode",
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
      initialExisting?.matchMode === "regex" ? "regex" : "template",
      (val) => {
        ensureExistingNotes().matchMode =
          val === "regex" ? "regex" : "template";
        this.markDirty();
      },
      this.doc,
    );
    const patInput = createInput(
      "tpl-existing-note-pattern",
      "text",
      initialExisting?.titlePattern || "",
      getString("settings-templates-input-existing-pattern-placeholder"),
      this.doc,
    );
    patInput.addEventListener("input", () => {
      ensureExistingNotes().titlePattern = patInput.value;
      this.markDirty();
    });
    const maxCharsInput = createInput(
      "tpl-existing-note-max-chars",
      "number",
      String(initialExisting?.maxChars || 8000),
      "8000",
      this.doc,
    );
    maxCharsInput.addEventListener("input", () => {
      const n = parseInt(maxCharsInput.value, 10);
      ensureExistingNotes().maxChars =
        Number.isFinite(n) && n > 0 ? n : undefined;
      this.markDirty();
    });
    notesGrid.append(
      createFormGroup(
        getString("settings-templates-input-existing-mode-label"),
        matchModeSelect,
        undefined,
        this.doc,
      ),
      createFormGroup(
        getString("settings-templates-input-existing-pattern-label"),
        patInput,
        undefined,
        this.doc,
      ),
      createFormGroup(
        getString("settings-templates-input-existing-maxchars-label"),
        maxCharsInput,
        undefined,
        this.doc,
      ),
    );
    existingFieldsWrap.appendChild(notesGrid);

    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-input-existing-notes"),
        control: createToggleSwitch({
          id: "setting-tpl-existing-notes-enabled",
          checked: Boolean(initialExisting?.enabled),
          doc: this.doc,
          onChange: (checked) => {
            ensureExistingNotes().enabled = checked;
            existingFieldsWrap.hidden = !checked;
            this.markDirty();
          },
        }),
        doc: this.doc,
      }),
    );
    group.appendRow(existingFieldsWrap);

    return group.root;
  }

  private renderSkipRulesGroup(draft: ProcessingTemplate): HTMLElement {
    const countPill = this.createPill(
      getString("settings-templates-skip-count", {
        args: { count: draft.skipRules.conditions.length },
      }),
      draft.skipRules.conditions.length > 0 ? "info" : "default",
    );

    const group = createInsetGroup({
      title: getString("settings-templates-section-skip-rules"),
      headerAction: countPill,
      doc: this.doc,
    });

    const bodyWrap = createHtmlElement(this.doc, "div", {
      className: draft.skipRules.enabled
        ? "ai-tpl-group-body"
        : "ai-tpl-group-body is-muted",
    });

    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-skip-enabled"),
        control: createToggleSwitch({
          id: "setting-tpl-skip-enabled",
          checked: draft.skipRules.enabled,
          doc: this.doc,
          onChange: (checked) => {
            draft.skipRules.enabled = checked;
            bodyWrap.classList.toggle("is-muted", !checked);
            this.markDirty();
          },
        }),
        doc: this.doc,
      }),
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
        this.markDirty();
      },
      this.doc,
    );
    logicSelect.classList.add("ai-settings-control-w-md");
    group.appendRow(
      createSettingRow({
        label: getString("settings-templates-skip-logic-label"),
        control: logicSelect,
        doc: this.doc,
      }),
    );

    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-subcard-list",
    });

    const updateCount = () => {
      const n = draft.skipRules.conditions.length;
      const span = countPill.querySelector("span") || countPill;
      span.textContent = getString("settings-templates-skip-count", {
        args: { count: n },
      });
      countPill.className = n > 0 ? "ai-pill ai-pill--info" : "ai-pill";
    };

    const renderConditionList = () => {
      listWrap.textContent = "";
      updateCount();
      if (draft.skipRules.conditions.length === 0) {
        listWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-empty-state",
            textContent: getString("settings-templates-skip-empty"),
          }),
        );
        return;
      }
      draft.skipRules.conditions.forEach((cond, idx) => {
        listWrap.appendChild(
          this.renderSkipConditionCard(draft, cond, idx, renderConditionList),
        );
      });
    };

    renderConditionList();
    bodyWrap.appendChild(listWrap);

    const addCondition = (cond: SkipCondition) => {
      draft.skipRules.conditions.push(cond);
      this.markDirty();
      renderConditionList();
    };

    const addBar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-add-bar",
      children: [
        createHtmlElement(this.doc, "span", {
          className: "ai-tpl-add-bar__label",
          textContent: getString("settings-templates-skip-add-label"),
        }),
        createButton({
          label: getString("settings-templates-skip-add-field"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () =>
            addCondition({
              type: "fieldNotEmpty",
              targetType: "extraKey",
              fieldName: "",
              enabled: true,
            }),
        }),
        createButton({
          label: getString("settings-templates-skip-add-note"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () =>
            addCondition({
              type: "noteTitleMatch",
              pattern: "[AI] {{title}}",
              matchMode: "template",
              enabled: true,
            }),
        }),
        createButton({
          label: getString("settings-templates-skip-add-tags"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () =>
            addCondition({
              type: "hasNonEmptyTags",
              ignorePrefixes: ["AI-"],
              enabled: true,
            }),
        }),
        createButton({
          label: getString("settings-templates-skip-add-collections"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () =>
            addCondition({
              type: "inTargetCollections",
              collectionIds: [],
              enabled: true,
            }),
        }),
      ],
    });
    bodyWrap.appendChild(addBar);
    group.appendRow(bodyWrap);

    return group.root;
  }

  private renderSkipConditionCard(
    draft: ProcessingTemplate,
    cond: SkipCondition,
    idx: number,
    onListChanged: () => void,
  ): HTMLElement {
    const card = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-subcard",
    });

    const labelKey =
      cond.type === "fieldNotEmpty"
        ? "settings-templates-skip-type-field"
        : cond.type === "noteTitleMatch"
          ? "settings-templates-skip-type-note"
          : cond.type === "hasNonEmptyTags"
            ? "settings-templates-skip-type-tags"
            : "settings-templates-skip-type-collections";

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-subcard__header",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-subcard__title-wrap",
          children: [
            createToggleSwitch({
              id: `setting-skip-enabled-${idx}`,
              checked: cond.enabled,
              doc: this.doc,
              onChange: (checked) => {
                cond.enabled = checked;
                this.markDirty();
              },
            }),
            createHtmlElement(this.doc, "strong", {
              styles: { fontSize: "13px" },
              textContent: getString(labelKey),
            }),
          ],
        }),
        createButton({
          icon: "trash",
          iconOnly: true,
          label: getString("settings-templates-skip-delete-label"),
          variant: "danger-outline",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            draft.skipRules.conditions.splice(idx, 1);
            this.markDirty();
            onListChanged();
          },
        }),
      ],
    });
    card.appendChild(header);

    if (cond.type === "fieldNotEmpty") {
      const row = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-2--asymmetric",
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
            this.markDirty();
          },
          this.doc,
        ),
      );
      const nameInput = createInput(
        `skip-field-name-${idx}`,
        "text",
        cond.fieldName,
        "abstractNote / Rating",
        this.doc,
      );
      nameInput.addEventListener("input", () => {
        cond.fieldName = nameInput.value;
        this.markDirty();
      });
      row.appendChild(nameInput);
      card.appendChild(row);
    } else if (cond.type === "noteTitleMatch") {
      const row = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-2--asymmetric",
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
            this.markDirty();
          },
          this.doc,
        ),
      );
      const patInput = createInput(
        `skip-note-pat-${idx}`,
        "text",
        cond.pattern,
        getString("settings-templates-input-existing-pattern-placeholder"),
        this.doc,
      );
      patInput.addEventListener("input", () => {
        cond.pattern = patInput.value;
        this.markDirty();
      });
      row.appendChild(patInput);
      card.appendChild(row);
    } else if (cond.type === "hasNonEmptyTags") {
      const prefixInput = createInput(
        `skip-tag-prefixes-${idx}`,
        "text",
        (cond.ignorePrefixes || []).join(", "),
        "AI-",
        this.doc,
      );
      prefixInput.addEventListener("input", () => {
        cond.ignorePrefixes = parseCommaList(prefixInput.value);
        this.markDirty();
      });
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-ignore-prefixes"),
          prefixInput,
          undefined,
          this.doc,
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
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
        ),
      );
      card.appendChild(
        createFormGroup(
          getString("settings-templates-skip-target-collections"),
          this.createCollectionMultiPicker(cond.collectionIds || [], (ids) => {
            cond.collectionIds = ids;
          }),
          undefined,
          this.doc,
        ),
      );
    }

    return card;
  }

  /* =====================================================================
   * Tab 2: 步骤流水线
   * ===================================================================== */

  private renderVariableChipBar(
    draft: ProcessingTemplate,
    stepIdx: number,
    target: "prompt" | "planning",
    mode: TemplateStep["mode"],
    textarea: HTMLTextAreaElement,
    onInserted: (nextValue: string) => void,
  ): HTMLElement {
    const bar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-vars-bar",
    });
    bar.appendChild(
      createHtmlElement(this.doc, "span", {
        className: "ai-tpl-vars-bar__label",
        textContent: getString("settings-templates-step-vars-label"),
      }),
    );

    const chips = buildStepVariableChips(draft, stepIdx, target, mode);
    for (const chip of chips) {
      const btn = createHtmlElement(this.doc, "button", {
        className: chip.isStepRef
          ? "ai-tpl-var-chip ai-tpl-var-chip--step"
          : "ai-tpl-var-chip",
        textContent: chip.token,
        title: chip.token,
        attributes: { type: "button" },
      });
      btn.addEventListener("click", () => {
        insertTextAtCursor(textarea, chip.token, onInserted);
      });
      bar.appendChild(btn);
    }
    return bar;
  }

  private renderStepsTab(draft: ProcessingTemplate): HTMLElement {
    const wrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-tab-panel",
    });

    const summaryPill = this.createPill(
      getString("settings-templates-steps-summary", {
        args: { count: draft.steps.length },
      }),
      "info",
    );

    const listWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-steps-list",
    });

    const refreshStepsList = () => {
      listWrap.textContent = "";
      const span = summaryPill.querySelector("span") || summaryPill;
      span.textContent = getString("settings-templates-steps-summary", {
        args: { count: draft.steps.length },
      });
      this.refreshSwitcherMeta();
      draft.steps.forEach((step, idx) => {
        listWrap.appendChild(
          this.renderStepCard(draft, step, idx, refreshStepsList),
        );
      });
    };

    const toolbar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-step-toolbar",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-step-toolbar__meta",
          children: [summaryPill],
        }),
        createButton({
          label: getString("settings-templates-step-add"),
          icon: "plus",
          variant: "primary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            const stepId = `step_${draft.steps.length + 1}_${Date.now().toString(36).slice(-3)}`;
            draft.steps.push({
              id: stepId,
              name: getString("settings-templates-default-step-name"),
              mode: "single",
              sectionTitleTemplate: "## {{stepName}}",
              includeInMergedOutput: true,
              promptTemplate: "{{previousOutput}}",
            });
            this.markDirty();
            refreshStepsList();
          },
        }),
      ],
    });

    wrap.append(toolbar, listWrap);
    refreshStepsList();
    return wrap;
  }

  private renderStepCard(
    draft: ProcessingTemplate,
    step: TemplateStep,
    idx: number,
    onListChanged: () => void,
  ): HTMLElement {
    const card = createHtmlElement(this.doc, "article", {
      className: "ai-tpl-step-card",
    });

    const titleSpan = createHtmlElement(this.doc, "span", {
      className: "ai-tpl-step-card__title",
      textContent: step.name || step.id,
    });

    const modeBadge = this.createPill(
      getString(
        step.mode === "chapter_loop"
          ? "settings-templates-step-mode-chapter-badge"
          : "settings-templates-step-mode-single-badge",
      ),
      step.mode === "chapter_loop" ? "info" : "default",
    );

    const updateModeBadge = () => {
      const span = modeBadge.querySelector("span") || modeBadge;
      span.textContent = getString(
        step.mode === "chapter_loop"
          ? "settings-templates-step-mode-chapter-badge"
          : "settings-templates-step-mode-single-badge",
      );
      modeBadge.className =
        step.mode === "chapter_loop" ? "ai-pill ai-pill--info" : "ai-pill";
    };

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-step-card__header",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-step-card__identity",
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-autoscan-order-badge",
              textContent: `#${idx + 1}`,
            }),
            titleSpan,
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-step-card__id",
              textContent: step.id,
            }),
            modeBadge,
          ],
        }),
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-step-card__controls",
          children: [
            createButton({
              icon: "arrow-up",
              iconOnly: true,
              label: getString("settings-templates-step-move-up"),
              variant: "subtle",
              size: "sm",
              disabled: idx === 0,
              doc: this.doc,
              onClick: () => {
                [draft.steps[idx - 1], draft.steps[idx]] = [
                  draft.steps[idx],
                  draft.steps[idx - 1],
                ];
                this.markDirty();
                onListChanged();
              },
            }),
            createButton({
              icon: "arrow-down",
              iconOnly: true,
              label: getString("settings-templates-step-move-down"),
              variant: "subtle",
              size: "sm",
              disabled: idx === draft.steps.length - 1,
              doc: this.doc,
              onClick: () => {
                [draft.steps[idx], draft.steps[idx + 1]] = [
                  draft.steps[idx + 1],
                  draft.steps[idx],
                ];
                this.markDirty();
                onListChanged();
              },
            }),
            createButton({
              icon: "trash",
              iconOnly: true,
              label: getString("settings-templates-step-delete"),
              variant: "danger-outline",
              size: "sm",
              disabled: draft.steps.length <= 1,
              doc: this.doc,
              onClick: () => {
                const removedStepId = step.id;
                draft.steps.splice(idx, 1);
                this.expandedStepActionIds.delete(removedStepId);
                const fallbackStepId =
                  draft.steps[draft.steps.length - 1]?.id || "";
                const cleanupActions = (list?: TemplateAction[]) => {
                  if (!list) return;
                  for (const act of list) {
                    if (
                      (act.type === "writeNote" || act.type === "writeField") &&
                      act.contentSource === "step" &&
                      act.stepId === removedStepId
                    ) {
                      act.stepId = fallbackStepId || undefined;
                    } else if (
                      (act.type === "addTags" ||
                        act.type === "assignCollections") &&
                      act.sourceStepId === removedStepId
                    ) {
                      act.sourceStepId = fallbackStepId;
                    }
                  }
                };
                cleanupActions(draft.finalActions);
                for (const remainingStep of draft.steps) {
                  cleanupActions(remainingStep.actions);
                }
                this.markDirty();
                onListChanged();
              },
            }),
          ],
        }),
      ],
    });

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-step-card__body",
    });

    const topGrid = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-inline-grid-2",
    });
    const nameInput = createInput(
      `step-name-${idx}`,
      "text",
      step.name,
      undefined,
      this.doc,
    );
    nameInput.addEventListener("input", () => {
      step.name = nameInput.value;
      titleSpan.textContent = step.name || step.id;
      this.markDirty();
    });
    topGrid.appendChild(
      createFormGroup(
        getString("settings-templates-step-name-label"),
        nameInput,
        undefined,
        this.doc,
      ),
    );

    const chapterBox = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-step-chapter-box",
    });

    const promptField = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-prompt-field",
    });
    const promptTa = createTextarea(
      `step-prompt-${idx}`,
      step.promptTemplate,
      8,
      undefined,
      this.doc,
    );
    promptTa.addEventListener("input", () => {
      step.promptTemplate = promptTa.value;
      this.markDirty();
    });

    const renderPromptChips = () => {
      const existingBar = promptField.querySelector(".ai-tpl-vars-bar");
      const newBar = this.renderVariableChipBar(
        draft,
        idx,
        "prompt",
        step.mode,
        promptTa,
        (nextValue) => {
          step.promptTemplate = nextValue;
          this.markDirty();
        },
      );
      if (existingBar) {
        promptField.replaceChild(newBar, existingBar);
      } else {
        promptField.insertBefore(newBar, promptTa);
      }
    };

    const renderChapterConfig = () => {
      chapterBox.textContent = "";
      chapterBox.hidden = step.mode !== "chapter_loop";
      if (step.mode !== "chapter_loop") return;

      const initialCfg = step.chapterConfig;
      const ensureChapterConfig = () => {
        if (!step.chapterConfig) {
          step.chapterConfig = {
            planningPrompt: "",
            maxChapters: 12,
            contextPolicy: "last_round",
            concurrency: 1,
          };
        }
        return step.chapterConfig;
      };

      chapterBox.appendChild(
        createHtmlElement(this.doc, "h4", {
          className: "ai-tpl-step-chapter-box__title",
          textContent: getString("settings-templates-step-chapter-settings"),
        }),
      );

      const planField = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-prompt-field",
      });
      planField.appendChild(
        createHtmlElement(this.doc, "label", {
          className: "ai-tpl-prompt-field__label",
          textContent: getString("settings-templates-step-planning-prompt"),
        }),
      );
      const planTa = createTextarea(
        `step-plan-prompt-${idx}`,
        initialCfg?.planningPrompt || "",
        6,
        undefined,
        this.doc,
      );
      planTa.addEventListener("input", () => {
        ensureChapterConfig().planningPrompt = planTa.value;
        this.markDirty();
      });
      planField.appendChild(
        this.renderVariableChipBar(
          draft,
          idx,
          "planning",
          step.mode,
          planTa,
          (nextValue) => {
            ensureChapterConfig().planningPrompt = nextValue;
            this.markDirty();
          },
        ),
      );
      planField.appendChild(planTa);
      chapterBox.appendChild(planField);

      const chGrid = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-3",
      });
      const maxChInput = createInput(
        `step-max-ch-${idx}`,
        "number",
        String(initialCfg?.maxChapters || 12),
        undefined,
        this.doc,
      );
      maxChInput.addEventListener("input", () => {
        const n = parseInt(maxChInput.value, 10);
        ensureChapterConfig().maxChapters =
          Number.isFinite(n) && n >= 1 ? Math.min(24, n) : 12;
        this.markDirty();
      });
      chGrid.appendChild(
        createFormGroup(
          getString("settings-templates-step-max-chapters"),
          maxChInput,
          undefined,
          this.doc,
        ),
      );
      const concInput = createInput(
        `step-conc-${idx}`,
        "number",
        String(initialCfg?.concurrency || 1),
        undefined,
        this.doc,
      );
      concInput.min = "1";
      concInput.max = "8";
      const syncConcurrencyState = (policy: string) => {
        const allowParallel = policy === "none";
        concInput.disabled = !allowParallel;
        concInput.title = allowParallel
          ? ""
          : getString("settings-templates-step-concurrency-disabled-hint");
      };
      syncConcurrencyState(initialCfg?.contextPolicy || "last_round");
      concInput.addEventListener("input", () => {
        const n = parseInt(concInput.value, 10);
        ensureChapterConfig().concurrency =
          Number.isFinite(n) && n >= 1 ? Math.min(8, n) : 1;
        this.markDirty();
      });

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
            initialCfg?.contextPolicy || "last_round",
            (val) => {
              const nextPolicy =
                val === "none" || val === "full_history" ? val : "last_round";
              ensureChapterConfig().contextPolicy = nextPolicy;
              syncConcurrencyState(nextPolicy);
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
        ),
      );
      chGrid.appendChild(
        createFormGroup(
          getString("settings-templates-step-concurrency"),
          concInput,
          undefined,
          this.doc,
        ),
      );
      chapterBox.appendChild(chGrid);
    };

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
            updateModeBadge();
            renderChapterConfig();
            renderPromptChips();
            this.markDirty();
          },
          this.doc,
        ),
        undefined,
        this.doc,
      ),
    );
    body.appendChild(topGrid);

    const secInput = createInput(
      `step-section-title-${idx}`,
      "text",
      step.sectionTitleTemplate || "",
      "## {{stepName}} / ### {{chapter_index}}. {{title_zh}}",
      this.doc,
    );
    secInput.addEventListener("input", () => {
      step.sectionTitleTemplate = secInput.value;
      this.markDirty();
    });
    body.appendChild(
      createFormGroup(
        getString("settings-templates-step-section-title-label"),
        secInput,
        undefined,
        this.doc,
      ),
    );

    body.appendChild(
      createToggleSwitch({
        id: `setting-step-include-merged-${idx}`,
        checked: step.includeInMergedOutput,
        label: getString("settings-templates-step-include-merged"),
        doc: this.doc,
        onChange: (checked) => {
          step.includeInMergedOutput = checked;
          this.markDirty();
        },
      }),
    );

    renderChapterConfig();
    body.appendChild(chapterBox);

    promptField.appendChild(
      createHtmlElement(this.doc, "label", {
        className: "ai-tpl-prompt-field__label",
        textContent: getString("settings-templates-step-prompt-label"),
      }),
    );
    promptField.appendChild(promptTa);
    renderPromptChips();
    body.appendChild(promptField);

    // 步骤级即时 actions 使用 createDisclosure 折叠，默认收起（渲染期不修改 draft）
    const getStepActions = (): TemplateAction[] => step.actions || [];
    const ensureStepActions = (): TemplateAction[] => {
      if (!step.actions) {
        step.actions = [];
      }
      return step.actions;
    };
    const isExpanded = this.expandedStepActionIds.has(step.id);

    const disclosureWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-disclosure-wrap",
    });

    const getStepActionsTitle = () =>
      getString("settings-templates-step-actions-title", {
        args: { count: getStepActions().length },
      });

    let disclosure: ReturnType<typeof createDisclosure> | null = null;
    const actionsEditorEl = this.renderActionsEditor(
      draft,
      getStepActions,
      ensureStepActions,
      step.id,
      () => {
        const titleEl = disclosure?.root.querySelector(".ai-disclosure__title");
        if (titleEl) {
          titleEl.textContent = getStepActionsTitle();
        }
      },
    );

    disclosure = createDisclosure({
      title: getStepActionsTitle(),
      content: actionsEditorEl,
      expanded: isExpanded,
      doc: this.doc,
      onToggle: (open) => {
        if (open) {
          this.expandedStepActionIds.add(step.id);
        } else {
          this.expandedStepActionIds.delete(step.id);
        }
      },
    });
    disclosureWrap.appendChild(disclosure.root);
    body.appendChild(disclosureWrap);

    card.append(header, body);
    return card;
  }

  /* =====================================================================
   * Tab 3: 动作与输出
   * ===================================================================== */

  private renderFinalActionsTab(draft: ProcessingTemplate): HTMLElement {
    const countPill = this.createPill(
      getString("settings-templates-actions-count", {
        args: { count: draft.finalActions.length },
      }),
      draft.finalActions.length > 0 ? "info" : "default",
    );

    const group = createInsetGroup({
      title: getString("settings-templates-section-final-actions"),
      headerAction: countPill,
      doc: this.doc,
    });

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-group-body",
    });

    body.appendChild(
      this.renderActionsEditor(
        draft,
        () => draft.finalActions,
        () => draft.finalActions,
        "final",
        () => {
          const n = draft.finalActions.length;
          const span = countPill.querySelector("span") || countPill;
          span.textContent = getString("settings-templates-actions-count", {
            args: { count: n },
          });
          countPill.className = n > 0 ? "ai-pill ai-pill--info" : "ai-pill";
        },
      ),
    );

    group.appendRow(body);
    return group.root;
  }

  private renderActionsEditor(
    draft: ProcessingTemplate,
    getActions: () => TemplateAction[],
    ensureActions: () => TemplateAction[],
    scopeKey: string,
    onCountChanged?: () => void,
  ): HTMLElement {
    const wrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-actions-list",
    });

    const cardsWrap = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-actions-list",
    });

    const renderList = () => {
      cardsWrap.textContent = "";
      onCountChanged?.();
      const actions = getActions();
      if (actions.length === 0) {
        cardsWrap.appendChild(
          createHtmlElement(this.doc, "div", {
            className: "ai-tpl-empty-state",
            textContent: getString("settings-templates-actions-empty"),
          }),
        );
        return;
      }
      actions.forEach((action, idx) => {
        cardsWrap.appendChild(
          this.renderActionCard(
            draft,
            actions,
            action,
            idx,
            scopeKey,
            renderList,
          ),
        );
      });
    };

    const lastStepId = draft.steps[draft.steps.length - 1]?.id || "";
    const addBar = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-add-bar",
      children: [
        createButton({
          label: getString("settings-templates-action-add-note"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            ensureActions().push({
              type: "writeNote",
              titleTemplate: "[AI] {{title}}",
              noteTags: [getTemplateNoteTag(draft.id)],
              writeMode: "overwrite",
              contentSource: "merged",
            });
            this.markDirty();
            renderList();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-field"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            ensureActions().push({
              type: "writeField",
              targetType: "extraKey",
              fieldName: "",
              writeMode: "overwrite",
              contentSource: "merged",
            });
            this.markDirty();
            renderList();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-tags"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            ensureActions().push({
              type: "addTags",
              sourceStepId: lastStepId,
              allowCreateNew: false,
              preserveExisting: true,
              excludeTagPrefixes: ["AI-"],
            });
            this.markDirty();
            renderList();
          },
        }),
        createButton({
          label: getString("settings-templates-action-add-collections"),
          variant: "secondary",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            ensureActions().push({
              type: "assignCollections",
              sourceStepId: lastStepId,
              allowMultiple: true,
              allowCreateSubcollection: false,
              maxNewDepth: 1,
            });
            this.markDirty();
            renderList();
          },
        }),
      ],
    });

    wrap.append(cardsWrap, addBar);
    renderList();
    return wrap;
  }

  private renderActionCard(
    draft: ProcessingTemplate,
    actions: TemplateAction[],
    action: TemplateAction,
    idx: number,
    scopeKey: string,
    onListChanged: () => void,
  ): HTMLElement {
    const card = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-action-card",
    });

    const typeLabel =
      action.type === "writeNote"
        ? "settings-templates-action-type-note"
        : action.type === "writeField"
          ? "settings-templates-action-type-field"
          : action.type === "addTags"
            ? "settings-templates-action-type-tags"
            : "settings-templates-action-type-collections";

    const header = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-action-card__header",
      children: [
        createHtmlElement(this.doc, "div", {
          className: "ai-tpl-action-card__title-wrap",
          children: [
            createHtmlElement(this.doc, "span", {
              className: "ai-tpl-action-card__title",
              textContent: getString(typeLabel),
            }),
          ],
        }),
        createButton({
          icon: "trash",
          iconOnly: true,
          label: getString("settings-templates-action-delete"),
          variant: "danger-outline",
          size: "sm",
          doc: this.doc,
          onClick: () => {
            actions.splice(idx, 1);
            this.markDirty();
            onListChanged();
          },
        }),
      ],
    });
    card.appendChild(header);

    const body = createHtmlElement(this.doc, "div", {
      className: "ai-tpl-action-card__body",
    });

    const stepOptions = draft.steps.map((s) => ({
      value: s.id,
      label: `${s.name} (${s.id})`,
    }));

    const buildStepSelectOptions = (
      currentStepId: string | undefined,
      allowEmptyUnselected: boolean,
    ) => {
      const opts = [...stepOptions];
      const trimmed = (currentStepId || "").trim();
      if (!trimmed && allowEmptyUnselected) {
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

    if (action.type === "writeNote") {
      const titleInput = createInput(
        `act-note-title-${scopeKey}-${idx}`,
        "text",
        action.titleTemplate,
        getString("settings-templates-input-existing-pattern-placeholder"),
        this.doc,
      );
      titleInput.addEventListener("input", () => {
        action.titleTemplate = titleInput.value;
        this.markDirty();
      });
      body.appendChild(
        createFormGroup(
          getString("settings-templates-action-note-title"),
          titleInput,
          undefined,
          this.doc,
        ),
      );

      const tagsInput = createInput(
        `act-note-tags-${scopeKey}-${idx}`,
        "text",
        (action.noteTags || []).join(", "),
        getTemplateNoteTag(draft.id),
        this.doc,
      );
      tagsInput.addEventListener("input", () => {
        action.noteTags = parseCommaList(tagsInput.value);
        this.markDirty();
      });
      body.appendChild(
        createFormGroup(
          getString("settings-templates-action-note-tags"),
          tagsInput,
          undefined,
          this.doc,
        ),
      );

      const stepWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-conditional-wrap",
      });
      stepWrap.hidden = !(
        action.contentSource === "step" && stepOptions.length > 0
      );
      let noteStepSelect: CustomSelectElement | null = null;
      if (stepOptions.length > 0) {
        noteStepSelect = createSelect(
          `act-note-step-${scopeKey}-${idx}`,
          buildStepSelectOptions(action.stepId, false),
          action.stepId || stepOptions[0].value,
          (val) => {
            action.stepId = val;
            this.markDirty();
          },
          this.doc,
        );
        stepWrap.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            noteStepSelect,
            undefined,
            this.doc,
          ),
        );
      }

      const row = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-2",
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
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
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
              if (
                action.contentSource === "step" &&
                !action.stepId &&
                stepOptions.length > 0
              ) {
                action.stepId = stepOptions[0].value;
                noteStepSelect?.setValue(action.stepId);
              }
              stepWrap.hidden = !(
                action.contentSource === "step" && stepOptions.length > 0
              );
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
        ),
      );
      body.append(row, stepWrap);

      body.appendChild(
        createToggleSwitch({
          id: `setting-act-note-slot-${scopeKey}-${idx}`,
          checked: Boolean(action.enableSlotResume),
          label: getString("settings-templates-action-slot-resume"),
          doc: this.doc,
          onChange: (checked) => {
            action.enableSlotResume = checked;
            this.markDirty();
          },
        }),
      );
    } else if (action.type === "writeField") {
      const row1 = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-2--asymmetric",
      });
      row1.appendChild(
        createFormGroup(
          getString("settings-templates-action-target-label"),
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
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
        ),
      );
      const fldInput = createInput(
        `act-fld-name-${scopeKey}-${idx}`,
        "text",
        action.fieldName,
        "shortTitle / Summary",
        this.doc,
      );
      fldInput.addEventListener("input", () => {
        action.fieldName = fldInput.value;
        this.markDirty();
      });
      row1.appendChild(
        createFormGroup(
          getString("settings-templates-action-field-name-label"),
          fldInput,
          undefined,
          this.doc,
        ),
      );
      body.appendChild(row1);

      const stepWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-conditional-wrap",
      });
      stepWrap.hidden = !(
        action.contentSource === "step" && stepOptions.length > 0
      );
      let fldStepSelect: CustomSelectElement | null = null;
      if (stepOptions.length > 0) {
        fldStepSelect = createSelect(
          `act-fld-step-${scopeKey}-${idx}`,
          buildStepSelectOptions(action.stepId, false),
          action.stepId || stepOptions[0].value,
          (val) => {
            action.stepId = val;
            this.markDirty();
          },
          this.doc,
        );
        stepWrap.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            fldStepSelect,
            undefined,
            this.doc,
          ),
        );
      }

      const row2 = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-inline-grid-2",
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
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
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
              if (
                action.contentSource === "step" &&
                !action.stepId &&
                stepOptions.length > 0
              ) {
                action.stepId = stepOptions[0].value;
                fldStepSelect?.setValue(action.stepId);
              }
              stepWrap.hidden = !(
                action.contentSource === "step" && stepOptions.length > 0
              );
              this.markDirty();
            },
            this.doc,
          ),
          undefined,
          this.doc,
        ),
      );
      body.append(row2, stepWrap);
    } else if (action.type === "addTags") {
      if (stepOptions.length > 0) {
        body.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-tag-step-${scopeKey}-${idx}`,
              buildStepSelectOptions(action.sourceStepId, true),
              action.sourceStepId || "",
              (val) => {
                action.sourceStepId = val;
                this.markDirty();
              },
              this.doc,
            ),
            undefined,
            this.doc,
          ),
        );
      }
      body.appendChild(
        createToggleSwitch({
          id: `setting-act-tag-create-${scopeKey}-${idx}`,
          checked: action.allowCreateNew,
          label: getString("settings-templates-action-allow-create-tag"),
          doc: this.doc,
          onChange: (checked) => {
            action.allowCreateNew = checked;
            this.markDirty();
          },
        }),
      );
      const exInput = createInput(
        `act-tag-ex-${scopeKey}-${idx}`,
        "text",
        (action.excludeTagPrefixes || []).join(", "),
        "AI-",
        this.doc,
      );
      exInput.addEventListener("input", () => {
        action.excludeTagPrefixes = parseCommaList(exInput.value);
        this.markDirty();
      });
      body.appendChild(
        createFormGroup(
          getString("settings-templates-skip-ignore-prefixes"),
          exInput,
          undefined,
          this.doc,
        ),
      );
    } else if (action.type === "assignCollections") {
      if (stepOptions.length > 0) {
        body.appendChild(
          createFormGroup(
            getString("settings-templates-action-source-step"),
            createSelect(
              `act-col-step-${scopeKey}-${idx}`,
              buildStepSelectOptions(action.sourceStepId, true),
              action.sourceStepId || "",
              (val) => {
                action.sourceStepId = val;
                this.markDirty();
              },
              this.doc,
            ),
            undefined,
            this.doc,
          ),
        );
      }
      body.appendChild(
        createToggleSwitch({
          id: `setting-act-col-multi-${scopeKey}-${idx}`,
          checked: action.allowMultiple,
          label: getString("settings-templates-action-allow-multiple"),
          doc: this.doc,
          onChange: (checked) => {
            action.allowMultiple = checked;
            this.markDirty();
          },
        }),
      );
      body.appendChild(
        createFormGroup(
          getString("settings-templates-action-scope-collections"),
          this.createCollectionMultiPicker(
            action.scopeCollectionIds || [],
            (ids) => {
              action.scopeCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );
      body.appendChild(
        createFormGroup(
          getString("settings-templates-action-exclude-collections"),
          this.createCollectionMultiPicker(
            action.excludedCollectionIds || [],
            (ids) => {
              action.excludedCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );

      const createSubWrap = createHtmlElement(this.doc, "div", {
        className: "ai-tpl-conditional-wrap",
      });
      createSubWrap.hidden = !action.allowCreateSubcollection;
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-create-parents"),
          this.createCollectionMultiPicker([], () => {}, {
            allowRootNull: true,
            selectedNullableIds: action.createUnderParentIds || [],
            onChangeNullable: (ids) => {
              action.createUnderParentIds = ids;
            },
          }),
          undefined,
          this.doc,
        ),
      );
      const depthInput = createInput(
        `act-col-depth-${scopeKey}-${idx}`,
        "number",
        String(action.maxNewDepth || 1),
        undefined,
        this.doc,
      );
      depthInput.addEventListener("input", () => {
        const n = parseInt(depthInput.value, 10);
        action.maxNewDepth = Number.isFinite(n) && n >= 1 ? n : 1;
        this.markDirty();
      });
      createSubWrap.appendChild(
        createFormGroup(
          getString("settings-templates-action-max-depth"),
          depthInput,
          undefined,
          this.doc,
        ),
      );

      body.appendChild(
        createToggleSwitch({
          id: `setting-act-col-create-sub-${scopeKey}-${idx}`,
          checked: action.allowCreateSubcollection,
          label: getString("settings-templates-action-allow-create-sub"),
          doc: this.doc,
          onChange: (checked) => {
            action.allowCreateSubcollection = checked;
            createSubWrap.hidden = !checked;
            this.markDirty();
          },
        }),
      );
      body.appendChild(createSubWrap);

      body.appendChild(
        createFormGroup(
          getString("settings-templates-action-remove-sources"),
          this.createCollectionMultiPicker(
            action.removeFromSourceCollectionIds || [],
            (ids) => {
              action.removeFromSourceCollectionIds = ids;
            },
          ),
          undefined,
          this.doc,
        ),
      );
    }

    card.appendChild(body);
    return card;
  }
}
