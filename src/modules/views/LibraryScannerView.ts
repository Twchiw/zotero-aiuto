/**
 * ================================================================
 * 库扫描视图（macOS Sequoia 风格重构）
 * ================================================================
 *
 * 本模块提供一个嵌入式视图,用于扫描整个 Zotero 库,
 * 显示所有待分析的文献,并允许用户通过树形结构选择要分析的条目
 *
 * 主要职责:
 * 1. 扫描所有收藏夹和条目
 * 2. 支持自动模板链与自定义有序模板组合模式
 * 3. 以轻量可搜索树形结构展示扫描结果（严格分离展开与勾选）
 * 4. 完整支持三态复选框（checked / indeterminate / unchecked）与懒渲染
 * 5. 将用户选择的条目批量加入队列
 *
 * @module LibraryScannerView
 */

import { BaseView } from "./BaseView";
import type { NoteTag } from "../aiNoteClassifier";
import { LLMEndpointManager } from "../llmEndpointManager";
import { TaskQueueManager } from "../taskQueue";
import { TemplateStore } from "../templates/templateStore";
import {
  getCompletedTemplateIdsFromNotes,
  getCompletedTemplateTaskMap,
  getTemplateCompletionStatus,
  type TemplateCompletionNote,
  type TemplateCompletionTask,
} from "../templates/templateCompletion";
import {
  templateHasWriteNoteAction,
  type ProcessingTemplate,
} from "../templates/types";
import { MainWindow } from "./MainWindow";
import {
  createButton,
  createSearchInput,
  createSegmentedControl,
  createToggleSwitch,
  openModalSheet,
  type SearchInputHandle,
  type ToggleSwitchElement,
} from "./ui/components";
import { createIcon } from "./ui/icons";
import { getString } from "../../utils/locale";

/**
 * 树节点接口
 */
interface TreeNode {
  id: string;
  type: "collection" | "item";
  name: string;
  item?: Zotero.Item;
  collection?: Zotero.Collection;
  children: TreeNode[];
  checked: boolean;
  indeterminate?: boolean;
  parentNode?: TreeNode;
  expanded: boolean;
  statusPill?: {
    label: string;
    title: string;
    tone: "info" | "warn" | "success";
  };
  element?: HTMLElement;
  rowElement?: HTMLElement;
  childrenContainer?: HTMLElement;
  checkboxElement?: HTMLInputElement;
  expandButtonElement?: HTMLButtonElement;
  iconElement?: HTMLElement;
  childrenRendered?: boolean;
  completedTemplateIds?: Set<string>;
  completedTaskTemplateIds?: Set<string>;
  statusElement?: HTMLElement;
}

export type ScannerRunMode = "auto" | "custom";

interface ScannerTemplateDraft {
  template: ProcessingTemplate;
  selected: boolean;
}

/**
 * 库扫描视图类
 */
export class LibraryScannerView extends BaseView {
  private treeRoot: TreeNode[] = [];
  private totalUnprocessed: number = 0;
  private selectedCount: number = 0;
  private treeContainer: HTMLElement | null = null;
  private selectedCountElement: HTMLElement | null = null;
  private headingElement: HTMLElement | null = null;
  private rescanButton: HTMLButtonElement | null = null;
  private flowStepsElement: HTMLElement | null = null;
  private adjustTemplatesButton: HTMLButtonElement | null = null;
  private searchInputHandle: SearchInputHandle | null = null;
  private expandAllButton: HTMLButtonElement | null = null;
  private selectAllCheckbox: HTMLInputElement | null = null;
  private selectAllLabelEl: HTMLElement | null = null;
  private forceOverwriteToggle: ToggleSwitchElement | null = null;
  private searchMetaElement: HTMLElement | null = null;
  private searchQuery: string = "";
  private currentVisibleIds: Set<string> | null = null;
  private currentMatchItemIds: Set<number> = new Set();
  private taskQueueManager: TaskQueueManager;
  private activeScanId: number = 0;
  private runMode: ScannerRunMode = "auto";
  private customTemplateDrafts: ScannerTemplateDraft[] = [];
  private completedTaskTemplateIdsByItem = new Map<number, Set<string>>();
  private forceOverwrite = false;
  private preselectedCollectionId: number | null = null;
  private isEnqueuing = false;
  private isScanning = false;
  private hasScanResult = false;
  private scanResultIsFresh = false;
  private readonly scannerInfoId = "scanner-info";
  private readonly scannerConfirmButtonId = "scanner-confirm-btn";

  /**
   * 构造函数
   */
  constructor() {
    super("library-scanner-view");
    this.taskQueueManager = TaskQueueManager.getInstance();
  }

  public setPreselectedCollectionId(collectionId: number | null): void {
    this.preselectedCollectionId =
      collectionId && collectionId > 0 ? collectionId : null;
  }

  private ensureCustomTemplateDrafts(): void {
    const templates = TemplateStore.listTemplates();
    if (this.customTemplateDrafts.length === 0) {
      this.customTemplateDrafts = templates.map((template) => ({
        template,
        selected: template.enabled,
      }));
      return;
    }
    const existingById = new Map(
      this.customTemplateDrafts.map((d) => [d.template.id, d]),
    );
    const next: ScannerTemplateDraft[] = [];
    for (const draft of this.customTemplateDrafts) {
      const fresh = templates.find((t) => t.id === draft.template.id);
      if (fresh) next.push({ template: fresh, selected: draft.selected });
    }
    for (const tpl of templates) {
      if (!existingById.has(tpl.id)) {
        next.push({ template: tpl, selected: false });
      }
    }
    this.customTemplateDrafts = next;
  }

  private getActiveWorkflowTemplates(
    mode: ScannerRunMode = this.runMode,
    drafts?: ScannerTemplateDraft[],
  ): ProcessingTemplate[] {
    if (mode === "custom") {
      if (!drafts) this.ensureCustomTemplateDrafts();
      return (drafts || this.customTemplateDrafts)
        .filter((d) => d.selected)
        .map((d) => d.template);
    }
    const active: ProcessingTemplate[] = [];
    for (const entry of TemplateStore.getAutoRunTemplateOrder()) {
      if (!entry.enabled) continue;
      const tpl = TemplateStore.getTemplate(entry.templateId);
      if (tpl && tpl.enabled) {
        active.push(tpl);
      }
    }
    return active;
  }

  private getScanTargetLabel(): string {
    if (this.runMode === "auto") {
      return getString("batch-run-adjust-mode-auto");
    }
    const selectedCount = (this.customTemplateDrafts || []).filter(
      (d) => d.selected,
    ).length;
    if (selectedCount > 0) {
      return getString("library-scanner-mode-custom-count", {
        args: { count: selectedCount },
      });
    }
    return getString("batch-run-adjust-mode-custom");
  }

  /**
   * 渲染视图内容
   */
  protected renderContent(): HTMLElement {
    const doc = this.getDoc();

    const container = this.createElement("div", {
      id: "zotero-aiuto-scanner-view",
      className: "ai-page ai-scanner-page",
    });

    // v2 顶栏：大标题「批量运行」+ 刷新文库
    const header = this.createElement("div", {
      className: "ai-page__header ai-scanner-header",
    });

    const headerMain = this.createElement("div", {
      className: "ai-page__header-main",
    });

    this.headingElement = this.createElement("h2", {
      className: "ai-page__title ai-scanner-header__title",
      textContent: getString("batch-run-heading"),
    });

    const infoEl = this.createElement("p", {
      id: this.scannerInfoId,
      className: "ai-page__subtitle",
      textContent: getString("library-scanner-scanning"),
    });
    infoEl.hidden = true;

    headerMain.appendChild(this.headingElement);
    headerMain.appendChild(infoEl);

    const headerActions = this.createElement("div", {
      className: "ai-page__actions",
    });

    this.rescanButton = createButton({
      label: getString("library-scanner-rescan"),
      icon: "refresh",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        void this.runScan();
      },
    });
    headerActions.appendChild(this.rescanButton);

    header.appendChild(headerMain);
    header.appendChild(headerActions);

    // v2 紧凑工具条：第 1 行运行流程条 + 第 2 行搜索/展开/全选
    const toolbar = this.createToolbar(doc);

    // 树形结构滚动容器
    this.treeContainer = this.createElement("div", {
      id: "tree-container",
      className: "ai-scanner-tree-scroll",
    });

    // 底部操作栏
    const footer = this.createFooter(doc);

    container.appendChild(header);
    container.appendChild(toolbar);
    container.appendChild(this.treeContainer);
    container.appendChild(footer);

    return container;
  }

  private createToolbar(doc: Document): HTMLElement {
    const toolbar = this.createElement("div", {
      id: "scanner-config-panel",
      className: "ai-scanner-toolbar ai-batch-toolbar",
    });

    // 第 1 行：运行流程摘要胶囊条 + 调整模板组合按钮
    const flowStrip = this.createElement("div", {
      className: "ai-batch-flow-strip",
    });

    const flowLeft = this.createElement("div", {
      className: "ai-batch-flow-strip__left",
    });

    flowLeft.appendChild(
      this.createElement("span", {
        className: "ai-batch-flow-strip__label",
        textContent: getString("batch-run-flow-label"),
      }),
    );

    this.flowStepsElement = this.createElement("div", {
      className: "ai-batch-flow-strip__steps",
    });
    flowLeft.appendChild(this.flowStepsElement);

    this.adjustTemplatesButton = createButton({
      id: "batch-run-adjust-templates-btn",
      label: getString("batch-run-adjust-templates"),
      icon: "sliders",
      variant: "secondary",
      size: "sm",
      className: "ai-batch-flow-strip__adjust",
      doc,
      onClick: () => {
        this.openAdjustTemplatesModal();
      },
    });

    flowStrip.appendChild(flowLeft);
    flowStrip.appendChild(this.adjustTemplatesButton);

    // 第 2 行：搜索论文或合集 + 展开全部 + 全选
    const row = this.createElement("div", {
      className: "ai-batch-search-row",
    });

    this.searchInputHandle = createSearchInput({
      value: this.searchQuery,
      placeholder: getString("batch-run-search-placeholder"),
      doc,
      onInput: (value) => {
        this.searchQuery = value.trim();
        if (!this.hasScanResult) return;
        this.renderTreeView();
      },
    });
    this.searchInputHandle.container.classList.add(
      "ai-scanner-toolbar__search",
    );

    this.expandAllButton = createButton({
      label: getString("library-scanner-expand-all"),
      variant: "secondary",
      size: "sm",
      doc,
      onClick: () => {
        this.toggleExpandAll();
      },
    });

    const selectAllWrap = this.createElement("label", {
      className: "ai-scanner-select-all",
    });
    this.selectAllCheckbox = this.createCheckboxElement();
    this.selectAllCheckbox.addEventListener("change", () => {
      if (!this.selectAllCheckbox) return;
      this.toggleAllNodes(this.selectAllCheckbox.checked);
      this.updateSelectedCount();
    });
    this.selectAllLabelEl = this.createElement("span", {
      textContent: getString("batch-run-select-all"),
    });
    selectAllWrap.appendChild(this.selectAllCheckbox);
    selectAllWrap.appendChild(this.selectAllLabelEl);

    row.appendChild(this.searchInputHandle.container);
    row.appendChild(this.expandAllButton);
    row.appendChild(selectAllWrap);

    this.searchMetaElement = this.createElement("div", {
      className: "ai-scanner-search-meta",
    });
    this.searchMetaElement.hidden = true;

    toolbar.appendChild(flowStrip);
    toolbar.appendChild(row);
    toolbar.appendChild(this.searchMetaElement);

    this.syncConfigPanel();
    return toolbar;
  }

  private createFooter(doc: Document): HTMLElement {
    const footer = this.createElement("div", {
      className: "ai-scanner-footer ai-batch-footer",
    });

    this.selectedCountElement = this.createElement("div", {
      className: "ai-scanner-footer__count ai-batch-footer__summary",
    });
    this.renderSelectedCountText(0);

    const buttonContainer = this.createElement("div", {
      className: "ai-scanner-footer__actions ai-batch-footer__actions",
    });

    this.forceOverwriteToggle = createToggleSwitch({
      id: "scanner-force-overwrite",
      checked: this.forceOverwrite,
      label: getString("batch-run-force-rerun"),
      doc,
      onChange: (checked) => {
        this.forceOverwrite = checked;
      },
    });

    const confirmButton = createButton({
      id: this.scannerConfirmButtonId,
      label: getString("library-scanner-add-to-queue"),
      variant: "primary",
      size: "md",
      disabled: true,
      doc,
      onClick: () => {
        void this.handleConfirm();
      },
    });

    buttonContainer.appendChild(this.forceOverwriteToggle);
    buttonContainer.appendChild(confirmButton);

    footer.appendChild(this.selectedCountElement);
    footer.appendChild(buttonContainer);

    return footer;
  }

  /**
   * 仅局部同步流程摘要胶囊，不常驻占用主视区
   */
  private syncConfigPanel(): void {
    this.ensureCustomTemplateDrafts();
    this.renderFlowStrip();
    this.forceOverwriteToggle?.setChecked(this.forceOverwrite, false);
    this.renderSelectedCountText(this.selectedCount);
  }

  private renderFlowStrip(): void {
    if (!this.flowStepsElement) return;
    this.flowStepsElement.replaceChildren();
    const activeTemplates = this.getActiveWorkflowTemplates();

    if (activeTemplates.length === 0) {
      this.flowStepsElement.appendChild(
        this.createElement("span", {
          className: "ai-batch-flow-strip__empty",
          textContent: getString("batch-run-flow-empty"),
        }),
      );
      return;
    }

    activeTemplates.forEach((tpl, idx) => {
      if (idx > 0) {
        this.flowStepsElement!.appendChild(
          this.createElement("span", {
            className: "ai-batch-flow-strip__arrow",
            textContent: "→",
            attributes: { "aria-hidden": "true" },
          }),
        );
      }
      const pillClass =
        idx % 2 === 0
          ? "ai-pill ai-pill--info ai-batch-flow-pill"
          : "ai-pill ai-pill--indigo ai-batch-flow-pill";
      this.flowStepsElement!.appendChild(
        this.createElement("span", {
          className: pillClass,
          textContent: `${idx + 1}. ${tpl.name}`,
        }),
      );
    });
  }

  private openAdjustTemplatesModal(): void {
    const doc = this.getDoc();
    this.ensureCustomTemplateDrafts();

    let draftMode: ScannerRunMode = this.runMode;
    const workingDrafts: ScannerTemplateDraft[] = this.customTemplateDrafts.map(
      (d) => ({
        template: d.template,
        selected: d.selected,
      }),
    );
    let applied = false;

    const body = this.createElement("div", {
      className: "ai-batch-modal-body",
    });

    const desc = this.createElement("p", {
      className: "ai-batch-modal-desc",
      textContent: getString("batch-run-adjust-modal-desc"),
    });

    const modeControl = createSegmentedControl<ScannerRunMode>({
      options: [
        { value: "auto", label: getString("batch-run-adjust-mode-auto") },
        { value: "custom", label: getString("batch-run-adjust-mode-custom") },
      ],
      value: draftMode,
      ariaLabel: getString("batch-run-adjust-modal-title"),
      doc,
      onChange: (nextMode) => {
        draftMode = nextMode;
        syncModalList();
        this.refreshItemStatusPills(draftMode, workingDrafts);
      },
    });

    const autoHint = this.createElement("div", {
      className: "ai-batch-modal-hint",
      textContent: getString("batch-run-adjust-auto-hint"),
    });

    const listEl = this.createElement("div", {
      className: "ai-scanner-templates ai-batch-modal-list",
    });

    const renderList = () => {
      listEl.replaceChildren();
      workingDrafts.forEach((draft, idx) => {
        const row = this.createElement("div", {
          className: "ai-scanner-template-row",
        });

        const order = this.createElement("span", {
          className: "ai-scanner-template-row__order",
          textContent: `${idx + 1}.`,
        });

        const cb = this.createCheckboxElement(
          "ai-scanner-template-row__checkbox",
        );
        cb.checked = draft.selected;
        cb.addEventListener("change", () => {
          draft.selected = cb.checked;
          this.refreshItemStatusPills(draftMode, workingDrafts);
        });

        const name = this.createElement("span", {
          className: "ai-scanner-template-row__name",
          textContent: draft.template.name,
        });
        name.title = draft.template.name;
        name.addEventListener("click", () => {
          cb.checked = !cb.checked;
          draft.selected = cb.checked;
          this.refreshItemStatusPills(draftMode, workingDrafts);
        });

        const controls = this.createElement("div", {
          className: "ai-scanner-template-row__actions",
        });

        const upBtn = createButton({
          label: getString("library-scanner-move-up"),
          icon: "arrow-up",
          iconOnly: true,
          variant: "subtle",
          size: "sm",
          disabled: idx === 0,
          doc,
          onClick: () => {
            if (idx === 0) return;
            [workingDrafts[idx - 1], workingDrafts[idx]] = [
              workingDrafts[idx],
              workingDrafts[idx - 1],
            ];
            renderList();
            this.refreshItemStatusPills(draftMode, workingDrafts);
          },
        });

        const downBtn = createButton({
          label: getString("library-scanner-move-down"),
          icon: "arrow-down",
          iconOnly: true,
          variant: "subtle",
          size: "sm",
          disabled: idx === workingDrafts.length - 1,
          doc,
          onClick: () => {
            if (idx >= workingDrafts.length - 1) return;
            [workingDrafts[idx], workingDrafts[idx + 1]] = [
              workingDrafts[idx + 1],
              workingDrafts[idx],
            ];
            renderList();
            this.refreshItemStatusPills(draftMode, workingDrafts);
          },
        });

        controls.appendChild(upBtn);
        controls.appendChild(downBtn);
        row.appendChild(order);
        row.appendChild(cb);
        row.appendChild(name);
        row.appendChild(controls);
        listEl.appendChild(row);
      });
    };

    const syncModalList = () => {
      const isAuto = draftMode === "auto";
      autoHint.hidden = !isAuto;
      listEl.hidden = isAuto;
      if (!isAuto) {
        renderList();
      }
    };

    body.appendChild(desc);
    body.appendChild(modeControl.element);
    body.appendChild(autoHint);
    body.appendChild(listEl);
    syncModalList();

    const cancelBtn = createButton({
      label: getString("ui-confirm-cancel"),
      variant: "secondary",
      doc,
      onClick: () => handle.close(),
    });

    const applyBtn = createButton({
      label: getString("batch-run-adjust-apply"),
      variant: "primary",
      doc,
      onClick: () => {
        applied = true;
        this.runMode = draftMode;
        this.customTemplateDrafts = workingDrafts;
        this.syncConfigPanel();
        this.updateHeadingAndSummary();
        handle.close();
      },
    });

    const handle = openModalSheet({
      title: getString("batch-run-adjust-modal-title"),
      body,
      footer: [cancelBtn, applyBtn],
      width: "480px",
      doc,
      onClose: () => {
        if (!applied) this.refreshItemStatusPills();
      },
    });
  }

  /**
   * 视图显示时触发
   */
  public async show(): Promise<void> {
    super.show();
    if (this.preselectedCollectionId) {
      this.searchQuery = "";
      this.searchInputHandle?.setValue("");
      if (this.hasScanResult) {
        for (const node of this.treeRoot)
          this.updateCheckedStateRecursive(node, false);
        const { ids, target } = this.getPreselection(this.treeRoot);
        this.expandCollectionPath(target);
        this.applyItemCheckedState(ids, true);
        this.updateUI();
      }
    }
    await this.runScan();
  }

  protected onHide(): void {
    if (this.isScanning) {
      this.activeScanId++;
      this.isScanning = false;
      if (this.rescanButton) {
        this.rescanButton.disabled = false;
      }
    }
  }

  protected onDestroy(): void {
    this.activeScanId++;
    this.isScanning = false;
    this.isEnqueuing = false;
    this.treeRoot = [];
    this.hasScanResult = false;
    this.scanResultIsFresh = false;
    this.preselectedCollectionId = null;
    this.completedTaskTemplateIdsByItem.clear();
    this.totalUnprocessed = 0;
    this.selectedCount = 0;
    this.currentVisibleIds = null;
    this.currentMatchItemIds.clear();
    this.treeContainer = null;
    this.selectedCountElement = null;
    this.headingElement = null;
    this.rescanButton = null;
    this.flowStepsElement = null;
    this.adjustTemplatesButton = null;
    this.searchInputHandle = null;
    this.searchMetaElement = null;
    this.expandAllButton = null;
    this.selectAllCheckbox = null;
    this.selectAllLabelEl = null;
    this.forceOverwriteToggle = null;
    super.onDestroy();
  }

  private async runScan(): Promise<void> {
    const scanId = ++this.activeScanId;
    if (this.runMode === "custom") this.ensureCustomTemplateDrafts();
    this.completedTaskTemplateIdsByItem = getCompletedTemplateTaskMap(
      this.taskQueueManager.getAllTasks() as TemplateCompletionTask[],
    );
    this.isScanning = true;
    this.scanResultIsFresh = false;
    this.prepareScanUI();

    try {
      const startedAt = Date.now();
      this.log(
        `[LibraryScanner] Start scanning papers missing ${this.getScanTargetLabel()} scanId=${scanId}`,
      );

      const result = await this.scanLibrary(scanId);
      if (!this.isCurrentScan(scanId)) return;

      this.restoreTreeState(result.tree);
      this.treeRoot = result.tree;
      this.totalUnprocessed = result.total;
      this.hasScanResult = true;
      this.scanResultIsFresh = true;
      this.refreshItemStatusPills();
      this.preselectedCollectionId = null;

      this.log(
        `[LibraryScanner] 扫描完成 scanId=${scanId}, unprocessed=${this.totalUnprocessed}, elapsedMs=${Date.now() - startedAt}`,
      );
      this.isScanning = false;
      this.syncConfigPanel();
      const scrollTop = this.treeContainer?.scrollTop || 0;
      this.updateUI();
      if (this.treeContainer) this.treeContainer.scrollTop = scrollTop;
    } catch (error) {
      if (!this.isCurrentScan(scanId)) return;
      this.isScanning = false;
      this.scanResultIsFresh = false;
      this.log(`[LibraryScanner] 扫描失败 scanId=${scanId}`, error);
      this.showScanError(error);
    } finally {
      if (this.isCurrentScan(scanId) && this.rescanButton) {
        this.rescanButton.disabled = false;
      }
    }
  }

  private restoreTreeState(tree: TreeNode[]): void {
    if (!this.hasScanResult && !this.preselectedCollectionId) return;
    // 合集入口以最新成员为准，保留刷新期间用户对预选结果的增减。
    const { ids: previous } = this.getPreselection(this.treeRoot);
    const { ids: checkedItems, target } = this.getPreselection(tree);
    const expanded = new Map<string, boolean>();
    const collect = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "item" && node.item) {
          if (node.checked && !previous.has(node.item.id))
            checkedItems.add(node.item.id);
          if (!node.checked && previous.has(node.item.id))
            checkedItems.delete(node.item.id);
        }
        if (node.type === "collection") expanded.set(node.id, node.expanded);
        collect(node.children);
      }
    };
    collect(this.treeRoot);
    const restore = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "item" && node.item)
          node.checked = checkedItems.has(node.item.id);
        if (node.type === "collection" && expanded.has(node.id))
          node.expanded = expanded.get(node.id)!;
        restore(node.children);
        if (node.children.length) {
          node.checked = node.children.every(
            (child) => child.checked && !child.indeterminate,
          );
          node.indeterminate =
            !node.checked &&
            node.children.some((child) => child.checked || child.indeterminate);
        }
      }
    };
    restore(tree);
    this.expandCollectionPath(target);
  }

  private getPreselection(tree: TreeNode[]): {
    ids: Set<number>;
    target?: TreeNode;
  } {
    const ids = new Set<number>();
    const collectionId = this.preselectedCollectionId;
    if (!collectionId) return { ids };
    const find = (nodes: TreeNode[]): TreeNode | undefined => {
      for (const node of nodes) {
        if (node.collection?.id === collectionId) return node;
        const match = find(node.children);
        if (match) return match;
      }
      return undefined;
    };
    const target = find(tree);
    if (target) this.collectSubtreeItemIds(target, null, ids);
    return { ids, target };
  }

  private expandCollectionPath(node?: TreeNode): void {
    while (node) {
      node.expanded = true;
      node = node.parentNode;
    }
  }

  /**
   * 扫描整个库
   */
  private async scanLibrary(
    scanId: number,
  ): Promise<{ tree: TreeNode[]; total: number }> {
    const tree: TreeNode[] = [];
    let total = 0;

    const libraries = Zotero.Libraries.getAll().filter(
      (library) => library.libraryType !== "feed",
    );
    this.log(`[LibraryScanner] 待扫描库数量: ${libraries.length}`);

    for (const library of libraries) {
      if (!this.isCurrentScan(scanId)) return { tree, total };

      try {
        const libraryStartedAt = Date.now();
        const libraryID = library.libraryID;
        const libraryLabel = this.toSafeDOMText(
          library.name,
          `Library ${libraryID}`,
        );
        if (!this.hasScanResult)
          this.setInfo(
            getString("library-scanner-scanning-library", {
              args: { library: libraryLabel },
            }),
          );
        await this.yieldToUI();

        const libraryNode: TreeNode = {
          id: `lib-${libraryID}`,
          type: "collection",
          name: libraryLabel,
          children: [],
          checked: false,
          indeterminate: false,
          expanded: true,
        };

        const collections = Zotero.Collections.getByLibrary(libraryID);
        const itemIDs = await this.getLibraryTopLevelItemIDs(libraryID);
        this.log(
          `[LibraryScanner] 扫描库: id=${libraryID}, name="${libraryLabel}", collections=${collections.length}, topLevelItemIDs=${itemIDs.length}`,
        );

        const unprocessedItems = await this.collectUnprocessedItems(
          itemIDs,
          libraryLabel,
          scanId,
        );
        if (!this.isCurrentScan(scanId)) return { tree, total };

        total += unprocessedItems.size;

        for (const collection of collections) {
          if (!collection.parentID) {
            const node = this.buildCollectionNode(collection, unprocessedItems);
            if (node) {
              node.parentNode = libraryNode;
              libraryNode.children.push(node);
            }
          }
        }

        const unfiledItems = this.getUnfiledItems(unprocessedItems);
        if (unfiledItems.length > 0) {
          const unfiledNode: TreeNode = {
            id: `unfiled-${libraryID}`,
            type: "collection",
            name: getString("library-scanner-unfiled-items"),
            children: [],
            checked: false,
            indeterminate: false,
            expanded: false,
            parentNode: libraryNode,
          };

          for (const item of unfiledItems) {
            const itemNode = this.buildItemNode(item);
            if (itemNode) {
              itemNode.parentNode = unfiledNode;
              unfiledNode.children.push(itemNode);
            }
          }

          if (unfiledNode.children.length > 0) {
            libraryNode.children.push(unfiledNode);
          }
        }

        if (libraryNode.children.length > 0) {
          tree.push(libraryNode);
        }

        this.log(
          `[LibraryScanner] 库扫描完成: id=${libraryID}, unprocessed=${unprocessedItems.size}, unfiled=${unfiledItems.length}, elapsedMs=${Date.now() - libraryStartedAt}`,
        );
      } catch (error) {
        this.log(
          `[LibraryScanner] 扫描库失败: id=${library.libraryID}, name="${library.name}"`,
          error,
        );
        throw error;
      }
    }
    return { tree, total };
  }

  /**
   * 构建收藏夹节点(递归)
   */
  private buildCollectionNode(
    collection: Zotero.Collection,
    unprocessedItems: Map<number, Zotero.Item>,
    visitedCollections: Set<number> = new Set(),
  ): TreeNode | null {
    if (visitedCollections.has(collection.id)) {
      this.log(
        `[LibraryScanner] 检测到重复收藏夹引用，已跳过: collectionID=${collection.id}, name="${collection.name}"`,
      );
      return null;
    }
    visitedCollections.add(collection.id);

    const node: TreeNode = {
      id: `col-${collection.id}`,
      type: "collection",
      name: this.toSafeDOMText(collection.name, `Collection ${collection.id}`),
      collection,
      children: [],
      checked: false,
      indeterminate: false,
      expanded: false,
    };

    const childCollections = this.getChildCollections(collection);
    for (const child of childCollections) {
      const childNode = this.buildCollectionNode(
        child,
        unprocessedItems,
        visitedCollections,
      );
      if (childNode) {
        childNode.parentNode = node;
        node.children.push(childNode);
      }
    }

    const itemIDs = this.getCollectionChildItemIDs(collection);
    for (const itemID of itemIDs) {
      const unprocessedItem = unprocessedItems.get(itemID);
      if (!unprocessedItem) continue;

      const itemNode = this.buildItemNode(unprocessedItem);
      if (itemNode) {
        itemNode.parentNode = node;
        node.children.push(itemNode);
      }
    }

    if (node.children.length === 0) {
      return null;
    }

    return node;
  }

  private readCompletedTemplateIds(item: Zotero.Item): Set<string> {
    try {
      const noteIDs: number[] = (item as any).getNotes?.() || [];
      const notes: TemplateCompletionNote[] = [];
      const seenNoteIds = new Set<number>();
      for (const noteID of noteIDs) {
        if (seenNoteIds.has(noteID)) continue;
        seenNoteIds.add(noteID);
        try {
          const note = Zotero.Items.get?.(noteID);
          if (!note || note.deleted || !(note as any).isNote?.()) continue;
          notes.push({
            id: noteID,
            deleted: Boolean(note.deleted),
            tags: ((note as any).getTags?.() || []) as NoteTag[],
            html: String((note as any).getNote?.() || ""),
          });
        } catch {
          continue;
        }
      }
      return getCompletedTemplateIdsFromNotes(notes);
    } catch {
      return new Set();
    }
  }

  private computeItemStatusPill(
    completedTemplateIds: ReadonlySet<string>,
    completedTaskTemplateIds: ReadonlySet<string>,
    activeTemplates: ProcessingTemplate[],
  ): TreeNode["statusPill"] {
    const completedIds = new Set(completedTemplateIds);
    for (const template of activeTemplates) {
      if (
        completedTaskTemplateIds.has(template.id) &&
        !templateHasWriteNoteAction(template)
      ) {
        completedIds.add(template.id);
      }
    }
    const status = getTemplateCompletionStatus(activeTemplates, completedIds);
    if (!status) return undefined;

    const separator = getString("batch-run-status-name-separator");
    const completedNames = status.completed
      .map((tpl) => tpl.name)
      .join(separator);
    const pendingNames = status.pending.map((tpl) => tpl.name).join(separator);
    const title = getString("batch-run-status-details", {
      args: {
        completedNames: completedNames || getString("batch-run-status-none"),
        pendingNames: pendingNames || getString("batch-run-status-none"),
      },
    });

    if (status.state === "notRun") {
      return {
        label: getString("batch-run-status-not-run"),
        title,
        tone: "warn",
      };
    }
    if (status.state === "complete") {
      return {
        label: getString("batch-run-status-complete"),
        title,
        tone: "success",
      };
    }
    return {
      label: getString("batch-run-status-progress", {
        args: {
          completed: status.completed.length,
          total: status.completed.length + status.pending.length,
        },
      }),
      title,
      tone: "info",
    };
  }

  /**
   * 构建条目节点
   */
  private buildItemNode(item: Zotero.Item): TreeNode | null {
    if (!this.shouldScanItem(item)) {
      return null;
    }

    const completedTemplateIds = this.readCompletedTemplateIds(item);
    const completedTaskTemplateIds =
      this.completedTaskTemplateIdsByItem.get(item.id) || new Set();
    return {
      id: `item-${item.id}`,
      type: "item",
      name: this.getItemTitle(item),
      item,
      children: [],
      checked: false,
      indeterminate: false,
      expanded: false,
      completedTemplateIds,
      completedTaskTemplateIds,
    };
  }

  /**
   * 获取未归类的条目
   */
  private getUnfiledItems(
    unprocessedItems: Map<number, Zotero.Item>,
  ): Zotero.Item[] {
    const items: Zotero.Item[] = [];
    for (const item of unprocessedItems.values()) {
      try {
        const collectionIDs: number[] = (item as any).getCollections?.() || [];
        if (collectionIDs.length === 0) {
          items.push(item);
        }
      } catch (error) {
        this.log(
          `[LibraryScanner] 读取条目分类失败: item=${this.getItemDebugID(item)}`,
          error,
        );
        throw error;
      }
    }

    return items;
  }

  private async collectUnprocessedItems(
    itemIDs: number[],
    libraryLabel: string,
    scanId: number,
  ): Promise<Map<number, Zotero.Item>> {
    const result = new Map<number, Zotero.Item>();
    let checkedCount = 0;
    let skippedCount = 0;

    for (const itemID of itemIDs) {
      if (!this.isCurrentScan(scanId)) return result;

      checkedCount++;
      if (checkedCount === 1 || checkedCount % 100 === 0) {
        if (!this.hasScanResult)
          this.setInfo(
            getString("library-scanner-scanning-library-progress", {
              args: {
                library: libraryLabel,
                current: checkedCount,
                total: itemIDs.length,
              },
            }),
          );
        await this.yieldToUI();
      }

      const item = await this.getLoadedItem(itemID);
      if (!item || !this.shouldScanItem(item)) {
        skippedCount++;
        continue;
      }

      result.set(itemID, item);
    }

    this.log(
      `[LibraryScanner] 条目检查完成: library="${libraryLabel}", checked=${checkedCount}, skipped=${skippedCount}, candidates=${result.size}`,
    );
    return result;
  }

  private shouldScanItem(item: Zotero.Item): boolean {
    try {
      const isRegularItem = (item as any).isRegularItem;
      if (typeof isRegularItem === "function") {
        return Boolean(isRegularItem.call(item)) && this.isTopLevelItem(item);
      }

      return (
        !item.isNote() && !item.isAttachment() && this.isTopLevelItem(item)
      );
    } catch (error) {
      this.log(
        `[LibraryScanner] 条目基础信息不可用: item=${this.getItemDebugID(item)}`,
        error,
      );
      throw error;
    }
  }

  private async getLibraryTopLevelItemIDs(
    libraryID: number,
  ): Promise<number[]> {
    try {
      return await Zotero.Items.getAll(libraryID, true, false, true);
    } catch (error) {
      this.log(
        `[LibraryScanner] 获取库条目 ID 失败: libraryID=${libraryID}`,
        error,
      );
      throw error;
    }
  }

  private async getLoadedItem(itemID: number): Promise<Zotero.Item | null> {
    let item: Zotero.Item | null;

    try {
      item = (await Zotero.Items.getAsync(itemID)) || null;
    } catch (error) {
      this.log(`[LibraryScanner] 获取条目失败: itemID=${itemID}`, error);
      throw error;
    }

    if (!item) {
      this.log(`[LibraryScanner] 条目不存在，跳过: itemID=${itemID}`);
      return null;
    }

    if (!this.shouldScanItem(item)) {
      return null;
    }

    try {
      await item.loadAllData();
    } catch (error) {
      this.log(
        `[LibraryScanner] 条目完整数据加载失败: itemID=${itemID}, item=${this.getItemDebugID(item)}`,
        error,
      );
      throw error;
    }

    if (!this.shouldScanItem(item)) {
      return null;
    }

    return item;
  }

  private getChildCollections(
    collection: Zotero.Collection,
  ): Zotero.Collection[] {
    try {
      return Zotero.Collections.getByParent(collection.id) || [];
    } catch (error) {
      this.log(
        `[LibraryScanner] 读取子分类失败: collectionID=${collection.id}, name="${collection.name}"`,
        error,
      );
      throw error;
    }
  }

  private getCollectionChildItemIDs(collection: Zotero.Collection): number[] {
    try {
      return collection.getChildItems(true);
    } catch (error) {
      this.log(
        `[LibraryScanner] 读取分类条目 ID 失败: collectionID=${collection.id}, name="${collection.name}"`,
        error,
      );
      throw error;
    }
  }

  private getItemTitle(item: Zotero.Item): string {
    const fallback = getString("library-scanner-unnamed-item", {
      args: { id: this.getItemDebugID(item) },
    });

    try {
      const displayTitle = item.getDisplayTitle?.();
      if (displayTitle?.trim()) {
        return this.toSafeDOMText(displayTitle, fallback);
      }
    } catch {
      // Fall back to raw title field or item id below.
    }

    try {
      const title = item.getField("title") as string;
      if (title?.trim()) {
        return this.toSafeDOMText(title, fallback);
      }
    } catch (error) {
      this.log(
        `[LibraryScanner] 读取条目标题失败，使用占位标题: item=${this.getItemDebugID(item)}`,
        error,
      );
    }

    return fallback;
  }

  private getItemDebugID(item: Zotero.Item): string {
    const libraryID = this.getSafeItemValue(item, "libraryID") || "?";
    const key = this.getSafeItemValue(item, "key");
    const id = this.getSafeItemValue(item, "id") || "?";
    return key ? `${libraryID}/${key}` : `${libraryID}/#${id}`;
  }

  private getSafeItemValue(
    item: Zotero.Item,
    key: "id" | "key" | "libraryID",
  ): string {
    try {
      const value = item[key];
      return value === undefined || value === null ? "" : String(value);
    } catch {
      return "";
    }
  }

  private isTopLevelItem(item: Zotero.Item): boolean {
    const isTopLevelItem = (item as any).isTopLevelItem;
    if (typeof isTopLevelItem === "function") {
      return Boolean(isTopLevelItem.call(item));
    }

    const parentItemID = (item as any).parentItemID;
    const parentID = (item as any).parentID;
    return !parentItemID && !parentID;
  }

  private toSafeDOMText(value: unknown, fallback = ""): string {
    const raw =
      value === undefined || value === null ? fallback : String(value);
    let safe = "";

    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);

      if (code >= 0xd800 && code <= 0xdbff) {
        const next = raw.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          safe += raw[i] + raw[i + 1];
          i++;
        } else {
          safe += " ";
        }
        continue;
      }

      if (code >= 0xdc00 && code <= 0xdfff) {
        safe += " ";
        continue;
      }

      if (
        code === 0x9 ||
        code === 0xa ||
        code === 0xd ||
        (code >= 0x20 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd)
      ) {
        safe += raw[i];
      } else {
        safe += " ";
      }
    }

    return safe.trim() ? safe : fallback;
  }

  private updateHeadingAndSummary(): void {
    if (this.headingElement) {
      this.headingElement.textContent = getString("batch-run-heading");
    }
    this.renderSelectedCountText(this.selectedCount);
    if (this.scanResultIsFresh) {
      this.updateHeaderInfo();
    }
  }

  private updateHeaderInfo(): void {
    const infoElement = this.getScannerInfoElement();
    if (!infoElement) return;

    if (this.totalUnprocessed === 0) {
      infoElement.textContent = getString(
        "library-scanner-template-empty-message",
      );
      infoElement.hidden = false;
    } else {
      infoElement.textContent = "";
      infoElement.hidden = true;
    }
  }

  private prepareScanUI(): void {
    if (this.rescanButton) {
      this.rescanButton.disabled = true;
    }
    this.updateHeadingAndSummary();
    this.setInfo(
      this.hasScanResult
        ? getString("library-scanner-refreshing")
        : getString("library-scanner-scanning-target", {
            args: { target: this.getScanTargetLabel() },
          }),
    );

    if (!this.hasScanResult && this.treeContainer) {
      const loading = this.createElement("div", {
        className: "ai-scanner-loading",
      });
      const spinner = this.createElement("span", {
        className: "ai-spinner",
        attributes: { "aria-hidden": "true" },
      });
      const text = this.createElement("span", {
        textContent: getString("library-scanner-scanning"),
      });
      loading.appendChild(spinner);
      loading.appendChild(text);
      this.treeContainer.replaceChildren(loading);
    }

    if (!this.hasScanResult && this.searchMetaElement) {
      this.searchMetaElement.hidden = true;
    }
    this.updateSelectedCount();
  }

  private showScanError(error: unknown): void {
    const doc = this.getDoc();
    const message = error instanceof Error ? error.message : String(error);
    const errorDetails = this.formatErrorDetails(error);
    this.setInfo(
      getString(
        this.hasScanResult
          ? "library-scanner-refresh-failed"
          : "library-scanner-scan-failed",
        { args: { error: message } },
      ),
    );

    if (!this.hasScanResult && this.treeContainer) {
      const card = this.createElement("div", {
        className: "ai-scanner-error",
        attributes: { role: "alert" },
      });

      const header = this.createElement("div", {
        className: "ai-scanner-error__header",
      });
      header.appendChild(createIcon("alert-circle", { size: 17, doc }));
      header.appendChild(
        this.createElement("span", {
          textContent: getString("library-scanner-error-title"),
        }),
      );

      const msgEl = this.createElement("div", {
        className: "ai-scanner-error__message",
        textContent: this.toSafeDOMText(message, "Unknown error"),
      });

      const actions = this.createElement("div", {
        className: "ai-scanner-error__actions",
      });

      const copyButton = createButton({
        label: getString("library-scanner-copy-error-details"),
        icon: "copy",
        variant: "secondary",
        size: "sm",
        doc,
        onClick: () => {
          void this.copyErrorDetails(errorDetails, copyButton);
        },
      });

      const retryButton = createButton({
        label: getString("library-scanner-retry-scan"),
        icon: "refresh",
        variant: "primary",
        size: "sm",
        doc,
        onClick: () => {
          void this.runScan();
        },
      });

      actions.appendChild(copyButton);
      actions.appendChild(retryButton);

      const pre = this.createElement("pre", {
        className: "ai-scanner-error__details",
        textContent: this.toSafeDOMText(errorDetails),
      });

      card.appendChild(header);
      card.appendChild(msgEl);
      card.appendChild(actions);
      card.appendChild(pre);

      this.treeContainer.replaceChildren(card);
    }

    this.updateSelectedCount();
  }

  private formatErrorDetails(error: unknown): string {
    const lines = [
      "zotero-aiuto library scanner error",
      `generatedAt: ${new Date().toISOString()}`,
      `view: LibraryScannerView`,
    ];

    if (error instanceof Error) {
      lines.push(`name: ${error.name || "Error"}`);
      lines.push(`message: ${error.message || ""}`);
      if (error.stack) {
        lines.push("stack:");
        lines.push(error.stack);
      }

      const cause = (error as Error & { cause?: unknown }).cause;
      if (cause !== undefined) {
        lines.push("cause:");
        lines.push(this.formatUnknownError(cause));
      }
    } else if (this.isDomExceptionLike(error)) {
      lines.push(`name: ${error.name || "DOMException"}`);
      lines.push(`message: ${error.message || ""}`);
      if (error.stack) {
        lines.push("stack:");
        lines.push(error.stack);
      }
    } else {
      lines.push(this.formatUnknownError(error));
    }

    return this.toSafeDOMText(lines.join("\n"));
  }

  private formatUnknownError(error: unknown): string {
    if (error instanceof Error) {
      return [error.name, error.message, error.stack]
        .filter(Boolean)
        .join("\n");
    }

    if (this.isDomExceptionLike(error)) {
      return [error.name, error.message, error.stack]
        .filter(Boolean)
        .join("\n");
    }

    if (typeof error === "string") {
      return error;
    }

    try {
      return JSON.stringify(error, null, 2) || String(error);
    } catch {
      return String(error);
    }
  }

  private async copyErrorDetails(
    text: string,
    button?: HTMLButtonElement,
  ): Promise<void> {
    const doc = this.getDoc();
    const win = doc.defaultView || Zotero.getMainWindow();
    const clipboard = win.navigator?.clipboard;

    try {
      Zotero.Utilities.Internal.copyTextToClipboard(text);
    } catch {
      try {
        if (clipboard?.writeText) {
          await clipboard.writeText(text);
        } else {
          throw new Error("clipboard api unavailable");
        }
      } catch {
        try {
          const host = doc.body || doc.documentElement;
          if (!host) {
            throw new Error("document host unavailable");
          }

          const textarea = doc.createElementNS(
            "http://www.w3.org/1999/xhtml",
            "textarea",
          ) as HTMLTextAreaElement;
          textarea.value = text;
          Object.assign(textarea.style, {
            position: "fixed",
            left: "-9999px",
            top: "0",
          });
          host.appendChild(textarea);
          textarea.focus();
          textarea.select();
          const ok = doc.execCommand("copy");
          textarea.remove();
          if (!ok) {
            throw new Error(getString("library-scanner-copy-failed"));
          }
        } catch {
          new ztoolkit.ProgressWindow("zotero-aiuto", { closeTime: 2200 })
            .createLine({
              text: getString("library-scanner-copy-failed"),
              type: "fail",
            })
            .show();
          return;
        }
      }
    }

    if (button) {
      const labelEl = button.querySelector("span") || button;
      const previousText =
        labelEl.textContent || getString("library-scanner-copy-error-details");
      labelEl.textContent = getString("library-scanner-copied");
      button.disabled = true;
      void Zotero.Promise.delay(1500).then(() => {
        labelEl.textContent = previousText;
        button.disabled = false;
      });
    }

    new ztoolkit.ProgressWindow("zotero-aiuto", { closeTime: 1500 })
      .createLine({
        text: getString("library-scanner-error-details-copied"),
        type: "success",
      })
      .show();
  }

  private setInfo(message: string): void {
    const infoElement = this.getScannerInfoElement();
    if (infoElement) {
      const trimmed = String(message || "").trim();
      if (!trimmed) {
        infoElement.textContent = "";
        infoElement.hidden = true;
        return;
      }
      infoElement.textContent = this.toSafeDOMText(trimmed);
      infoElement.hidden = false;
    }
  }

  private renderSelectedCountText(count: number): void {
    if (!this.selectedCountElement) return;
    const activeCount = this.getActiveWorkflowTemplates().length;
    const taskCount = count * activeCount;
    this.selectedCountElement.textContent = getString(
      "batch-run-footer-summary",
      {
        args: { items: count, tasks: taskCount },
      },
    );
  }

  private createCheckboxElement(className?: string): HTMLInputElement {
    const doc = this.getDoc();
    const checkbox = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "input",
    ) as HTMLInputElement;
    checkbox.type = "checkbox";
    if (className) {
      checkbox.className = className;
    }
    return checkbox;
  }

  private getScannerInfoElement(): HTMLElement | null {
    const doc = this.getDoc();
    return doc.getElementById(this.scannerInfoId) as HTMLElement | null;
  }

  private getConfirmButton(): HTMLButtonElement | null {
    const doc = this.getDoc();
    return doc.getElementById(
      this.scannerConfirmButtonId,
    ) as HTMLButtonElement | null;
  }

  private isDomExceptionLike(
    error: unknown,
  ): error is { name?: string; message?: string; stack?: string } {
    return (
      typeof error === "object" &&
      error !== null &&
      "name" in error &&
      "message" in error
    );
  }

  private isCurrentScan(scanId: number): boolean {
    return scanId === this.activeScanId;
  }

  private async yieldToUI(): Promise<void> {
    await Zotero.Promise.delay(0);
  }

  private log(message: string, error?: unknown): void {
    try {
      if (error === undefined) {
        ztoolkit.log(message);
      } else {
        ztoolkit.log(message, error);
      }
    } catch {
      // Ignore logging failures.
    }

    if (error !== undefined) {
      try {
        Zotero.log(message, "error");
        Zotero.logError(
          error instanceof Error ? error : new Error(String(error)),
        );
      } catch {
        // Ignore Zotero error-console logging failures.
      }
    }

    try {
      if (error === undefined) {
        console.log(message);
      } else {
        console.error(message, error);
      }
    } catch {
      // Ignore logging failures.
    }
  }

  /**
   * 更新 UI
   */
  private updateUI(): void {
    this.updateHeadingAndSummary();
    this.renderTreeView();
    this.updateSelectedCount();
  }

  private resetNodeDomRefs(node: TreeNode): void {
    node.element = undefined;
    node.rowElement = undefined;
    node.childrenContainer = undefined;
    node.checkboxElement = undefined;
    node.expandButtonElement = undefined;
    node.iconElement = undefined;
    node.statusElement = undefined;
    node.childrenRendered = false;
    for (const child of node.children) {
      this.resetNodeDomRefs(child);
    }
  }

  private renderTreeView(): void {
    if (!this.treeContainer) return;
    const doc = this.getDoc();

    for (const node of this.treeRoot) {
      this.resetNodeDomRefs(node);
    }

    if (this.totalUnprocessed === 0) {
      this.currentVisibleIds = null;
      this.currentMatchItemIds.clear();
      if (this.searchMetaElement) {
        this.searchMetaElement.hidden = true;
      }
      const emptyIcon = this.createElement("div", {
        className: "ai-empty-state__icon",
        attributes: { "aria-hidden": "true" },
      });
      emptyIcon.appendChild(createIcon("check-circle", { size: 22, doc }));
      const empty = this.createElement("div", {
        className: "ai-empty-state",
        children: [
          emptyIcon,
          this.createElement("p", {
            className: "ai-empty-state__desc",
            textContent: getString("library-scanner-template-empty-message"),
          }),
        ],
      });
      this.treeContainer.replaceChildren(empty);
      this.syncExpandAllButton();
      this.updateSelectedCount();
      return;
    }

    const query = this.searchQuery.toLowerCase();
    const isSearching = query.length > 0;
    const visibleIds = new Set<string>();
    const matchItemIds = new Set<number>();

    if (isSearching) {
      const evaluate = (node: TreeNode, ancestorMatched: boolean): boolean => {
        const selfMatch = node.name.toLowerCase().includes(query);
        const effectiveAncestor = ancestorMatched || selfMatch;
        let childMatch = false;
        for (const child of node.children) {
          if (evaluate(child, effectiveAncestor)) {
            childMatch = true;
          }
        }
        const visible = ancestorMatched || selfMatch || childMatch;
        if (visible) {
          visibleIds.add(node.id);
          if (node.type === "item" && node.item) {
            matchItemIds.add(node.item.id);
          }
        }
        return visible;
      };
      for (const root of this.treeRoot) {
        evaluate(root, false);
      }

      this.currentVisibleIds = visibleIds;
      this.currentMatchItemIds = matchItemIds;

      if (this.searchMetaElement) {
        this.searchMetaElement.hidden = false;
        this.searchMetaElement.textContent = getString(
          "library-scanner-search-matches",
          { args: { count: matchItemIds.size } },
        );
      }

      if (visibleIds.size === 0) {
        const searchIcon = this.createElement("div", {
          className: "ai-empty-state__icon",
          attributes: { "aria-hidden": "true" },
        });
        searchIcon.appendChild(createIcon("search", { size: 20, doc }));
        const empty = this.createElement("div", {
          className: "ai-empty-state",
          children: [
            searchIcon,
            this.createElement("p", {
              className: "ai-empty-state__title",
              textContent: getString("library-scanner-search-empty"),
            }),
          ],
        });
        this.treeContainer.replaceChildren(empty);
        this.syncExpandAllButton();
        this.updateSelectedCount();
        return;
      }
    } else {
      this.currentVisibleIds = null;
      this.currentMatchItemIds.clear();
      if (this.searchMetaElement) {
        this.searchMetaElement.hidden = true;
      }
    }

    const treeWrap = this.createElement("div", {
      className: "ai-scanner-tree",
      attributes: { role: "tree" },
    });

    for (const root of this.treeRoot) {
      if (isSearching && !visibleIds.has(root.id)) continue;
      treeWrap.appendChild(
        this.createTreeNode(
          root,
          0,
          isSearching ? visibleIds : null,
          isSearching,
        ),
      );
    }

    this.treeContainer.replaceChildren(treeWrap);
    this.syncExpandAllButton();
    this.updateSelectedCount();
  }

  private createTreeNode(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
    isSearching: boolean,
  ): HTMLElement {
    const doc = this.getDoc();
    const isCollection = node.type === "collection";
    const visibleChildren = visibleIds
      ? node.children.filter((c) => visibleIds.has(c.id))
      : node.children;
    const hasChildren = visibleChildren.length > 0;
    const expanded = isSearching ? hasChildren : node.expanded;

    const wrapper = this.createElement("div", {
      className: "ai-tree-node",
      attributes: { role: "treeitem" },
    });
    node.element = wrapper;

    const row = this.createElement("div", {
      className: `ai-tree-row ${isCollection ? "ai-tree-row--collection" : "ai-tree-row--item"}${!isCollection && node.checked ? " is-selected" : ""}`,
    });
    row.style.setProperty("--ai-tree-level", String(level));
    node.rowElement = row;

    // 展开箭头（仅合集且有子节点）
    if (isCollection && hasChildren) {
      const expandBtn = this.createElement("button", {
        className: `ai-tree-row__chevron${expanded ? " is-expanded" : ""}`,
        attributes: {
          type: "button",
          "aria-label": getString("library-scanner-toggle-collection"),
          "aria-expanded": expanded ? "true" : "false",
        },
      });
      expandBtn.appendChild(createIcon("chevron-right", { size: 13, doc }));
      node.expandButtonElement = expandBtn;

      expandBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleCollectionExpand(node, level, visibleIds, isSearching);
      });
      row.appendChild(expandBtn);
    } else {
      row.appendChild(
        this.createElement("span", {
          className: "ai-tree-row__spacer",
          attributes: { "aria-hidden": "true" },
        }),
      );
    }

    // 三态复选框
    const checkbox = this.createCheckboxElement("ai-tree-row__checkbox");
    checkbox.checked = node.checked;
    checkbox.indeterminate = Boolean(node.indeterminate);
    node.checkboxElement = checkbox;

    checkbox.addEventListener("click", (e) => {
      e.stopPropagation();
    });
    checkbox.addEventListener("change", (e) => {
      e.stopPropagation();
      // 点击合集复选框仅更新数据模型和已渲染 DOM，绝不强制展开未展开子合集
      this.toggleNodeSelection(node, checkbox.checked);
      this.updateSelectedCount();
    });
    row.appendChild(checkbox);

    // 线性 SVG 图标
    const iconWrap = this.createElement("span", {
      className: "ai-tree-row__icon",
      attributes: { "aria-hidden": "true" },
    });
    iconWrap.appendChild(
      createIcon(
        isCollection ? (expanded ? "folder-open" : "folder") : "file-text",
        { size: 15, doc },
      ),
    );
    node.iconElement = iconWrap;
    row.appendChild(iconWrap);

    // 名称
    const label = this.createElement("span", {
      className: "ai-tree-row__label",
      textContent: this.toSafeDOMText(node.name),
    });
    label.title = this.toSafeDOMText(node.name);
    row.appendChild(label);

    // 合集子项数量胶囊 / 文献状态胶囊
    if (isCollection && hasChildren) {
      row.appendChild(
        this.createElement("span", {
          className: "ai-tree-row__count",
          textContent: String(visibleChildren.length),
        }),
      );
    } else if (!isCollection && node.statusPill) {
      const toneClass =
        node.statusPill.tone === "warn"
          ? "ai-pill--warn"
          : node.statusPill.tone === "success"
            ? "ai-pill--success"
            : "ai-pill--info";
      node.statusElement = this.createElement("span", {
        className: `ai-pill ${toneClass} ai-tree-row__status`,
        textContent: node.statusPill.label,
      });
      node.statusElement.title = node.statusPill.title;
      row.appendChild(node.statusElement);
    }

    // 严格分离点击与勾选：
    // - 点击合集行（非复选框）：仅展开/折叠，绝不改变勾选状态
    // - 点击条目行（非复选框）：切换该条目勾选状态
    row.addEventListener("click", (e) => {
      if (e.target === checkbox) return;
      if (isCollection) {
        if (hasChildren) {
          this.toggleCollectionExpand(node, level, visibleIds, isSearching);
        }
      } else {
        checkbox.checked = !checkbox.checked;
        this.toggleNodeSelection(node, checkbox.checked);
        this.updateSelectedCount();
      }
    });

    wrapper.appendChild(row);

    // 懒渲染子节点容器
    if (hasChildren) {
      const childrenContainer = this.createElement("div", {
        className: `ai-tree-children${expanded ? " is-expanded" : ""}`,
        attributes: { role: "group" },
      });
      node.childrenContainer = childrenContainer;
      wrapper.appendChild(childrenContainer);

      if (expanded) {
        this.renderChildren(node, level + 1, visibleIds, isSearching);
      }
    }

    return wrapper;
  }

  private refreshItemStatusPills(
    mode: ScannerRunMode = this.runMode,
    drafts?: ScannerTemplateDraft[],
  ): void {
    const activeTemplates = this.getActiveWorkflowTemplates(mode, drafts);
    const updateNode = (node: TreeNode) => {
      if (node.type === "item") {
        node.statusPill = this.computeItemStatusPill(
          node.completedTemplateIds || new Set(),
          node.completedTaskTemplateIds || new Set(),
          activeTemplates,
        );

        if (!node.statusPill) {
          node.statusElement?.remove();
          node.statusElement = undefined;
        } else {
          const toneClass =
            node.statusPill.tone === "warn"
              ? "ai-pill--warn"
              : node.statusPill.tone === "success"
                ? "ai-pill--success"
                : "ai-pill--info";
          if (!node.statusElement && node.rowElement) {
            node.statusElement = this.createElement("span", {
              className: `ai-pill ${toneClass} ai-tree-row__status`,
            });
            node.rowElement.appendChild(node.statusElement);
          }
          if (node.statusElement) {
            node.statusElement.className = `ai-pill ${toneClass} ai-tree-row__status`;
            node.statusElement.textContent = node.statusPill.label;
            node.statusElement.title = node.statusPill.title;
          }
        }
      }
      for (const child of node.children) updateNode(child);
    };

    for (const node of this.treeRoot) updateNode(node);
  }

  private toggleCollectionExpand(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
    isSearching: boolean,
  ): void {
    if (isSearching && node.childrenContainer) {
      const nowExpanded =
        !node.childrenContainer.classList.contains("is-expanded");
      node.childrenContainer.classList.toggle("is-expanded", nowExpanded);
      node.expandButtonElement?.classList.toggle("is-expanded", nowExpanded);
      node.expandButtonElement?.setAttribute(
        "aria-expanded",
        nowExpanded ? "true" : "false",
      );
      this.syncCollectionIcon(node, nowExpanded);
      if (nowExpanded) {
        this.renderChildren(node, level + 1, visibleIds, isSearching);
      }
      return;
    }

    node.expanded = !node.expanded;
    this.updateNodeExpandVisual(node, level);
    this.syncExpandAllButton();
  }

  private syncCollectionIcon(node: TreeNode, expanded: boolean): void {
    if (!node.iconElement || node.type !== "collection") return;
    const doc = this.getDoc();
    node.iconElement.replaceChildren(
      createIcon(expanded ? "folder-open" : "folder", { size: 15, doc }),
    );
  }

  private updateNodeExpandVisual(node: TreeNode, level?: number): void {
    if (node.expandButtonElement) {
      node.expandButtonElement.classList.toggle("is-expanded", node.expanded);
      node.expandButtonElement.setAttribute(
        "aria-expanded",
        node.expanded ? "true" : "false",
      );
    }
    this.syncCollectionIcon(node, node.expanded);
    if (node.childrenContainer) {
      node.childrenContainer.classList.toggle("is-expanded", node.expanded);
      if (node.expanded) {
        this.renderChildren(
          node,
          level !== undefined ? level + 1 : this.getNodeDepth(node),
          null,
          false,
        );
      }
    }
  }

  private renderChildren(
    node: TreeNode,
    level: number,
    visibleIds: Set<string> | null,
    isSearching: boolean,
  ): void {
    if (!node.childrenContainer || node.childrenRendered) return;
    const doc = this.getDoc();
    const frag = doc.createDocumentFragment();
    const children = visibleIds
      ? node.children.filter((c) => visibleIds.has(c.id))
      : node.children;
    for (const child of children) {
      frag.appendChild(
        this.createTreeNode(child, level, visibleIds, isSearching),
      );
    }
    node.childrenContainer.appendChild(frag);
    node.childrenRendered = true;
  }

  private getNodeDepth(node: TreeNode): number {
    let depth = 0;
    let current = node.parentNode;
    while (current) {
      depth++;
      current = current.parentNode;
    }
    return depth + 1;
  }

  private areAllCollectionsExpanded(): boolean {
    let hasCollection = false;
    let allExpanded = true;
    const visit = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "collection" && node.children.length > 0) {
          hasCollection = true;
          if (!node.expanded) {
            allExpanded = false;
            return;
          }
          visit(node.children);
        }
      }
    };
    visit(this.treeRoot);
    return hasCollection && allExpanded;
  }

  private syncExpandAllButton(): void {
    if (!this.expandAllButton) return;
    const allExpanded = this.areAllCollectionsExpanded();
    const labelSpan = this.expandAllButton.querySelector("span");
    const nextLabel = getString(
      allExpanded
        ? "library-scanner-collapse-all"
        : "library-scanner-expand-all",
    );
    if (labelSpan) {
      labelSpan.textContent = nextLabel;
    }
    this.expandAllButton.disabled =
      this.totalUnprocessed === 0 || this.searchQuery.length > 0;
  }

  private toggleExpandAll(): void {
    if (this.totalUnprocessed === 0 || this.searchQuery.length > 0) return;
    const targetExpanded = !this.areAllCollectionsExpanded();
    const visit = (nodes: TreeNode[]) => {
      for (const node of nodes) {
        if (node.type === "collection" && node.children.length > 0) {
          node.expanded = targetExpanded;
          this.updateNodeExpandVisual(node);
          visit(node.children);
        }
      }
    };
    visit(this.treeRoot);
    this.syncExpandAllButton();
  }

  /**
   * 批量切换当前作用域内节点的选中状态：
   * - 搜索过滤激活时，仅切换当前匹配的文献条目（绝不误选被搜索隐藏的条目）
   * - 非搜索状态下，切换全库所有节点（不强制展开大树）
   */
  private toggleAllNodes(checked: boolean): void {
    if (this.searchQuery.length > 0 && this.currentVisibleIds) {
      if (this.currentMatchItemIds.size === 0) return;
      this.applyItemCheckedState(new Set(this.currentMatchItemIds), checked);
      return;
    }
    for (const node of this.treeRoot) {
      this.updateCheckedStateRecursive(node, checked);
    }
  }

  /**
   * 递归更新节点的 checked / indeterminate 数据模型并同步已渲染的 checkbox DOM
   */
  private updateCheckedStateRecursive(node: TreeNode, checked: boolean): void {
    node.checked = checked;
    node.indeterminate = false;
    if (node.checkboxElement) {
      node.checkboxElement.checked = checked;
      node.checkboxElement.indeterminate = false;
    }
    if (node.rowElement && node.type === "item") {
      node.rowElement.classList.toggle("is-selected", checked);
    }
    for (const child of node.children) {
      this.updateCheckedStateRecursive(child, checked);
    }
  }

  private collectSubtreeItemIds(
    node: TreeNode,
    visibleIds: Set<string> | null,
    target: Set<number>,
  ): void {
    if (visibleIds && !visibleIds.has(node.id)) return;
    if (node.type === "item" && node.item) {
      target.add(node.item.id);
      return;
    }
    for (const child of node.children) {
      this.collectSubtreeItemIds(child, visibleIds, target);
    }
  }

  /**
   * 按文献 ID 同步整棵树中同一文献的所有副本节点，并更新所有受影响父合集的三态复选框。
   */
  private applyItemCheckedState(itemIds: Set<number>, checked: boolean): void {
    if (itemIds.size === 0) return;
    const dirtyParents = new Set<TreeNode>();
    const visit = (nodes: TreeNode[]) => {
      for (const n of nodes) {
        if (n.type === "item" && n.item && itemIds.has(n.item.id)) {
          n.checked = checked;
          n.indeterminate = false;
          if (n.checkboxElement) {
            n.checkboxElement.checked = checked;
            n.checkboxElement.indeterminate = false;
          }
          if (n.rowElement) {
            n.rowElement.classList.toggle("is-selected", checked);
          }
          if (n.parentNode) {
            dirtyParents.add(n.parentNode);
          }
        } else if (n.children.length > 0) {
          visit(n.children);
        }
      }
    };
    visit(this.treeRoot);
    for (const parent of dirtyParents) {
      this.updateParentCheckState(parent);
    }
  }

  /**
   * 切换节点选中状态（同步多合集重复文献节点，搜索模式下仅作用于可见子项，向上精确计算三态）
   */
  private toggleNodeSelection(node: TreeNode, checked: boolean): void {
    const affectedItemIds = new Set<number>();
    const visibleScope =
      this.searchQuery.length > 0 ? this.currentVisibleIds : null;
    this.collectSubtreeItemIds(node, visibleScope, affectedItemIds);
    if (affectedItemIds.size > 0) {
      this.applyItemCheckedState(affectedItemIds, checked);
      return;
    }
    this.updateCheckedStateRecursive(node, checked);
    if (node.parentNode) {
      this.updateParentCheckState(node.parentNode);
    }
  }

  /**
   * 精确向上同步父节点三态：全选 / 半选 / 未选
   */
  private updateParentCheckState(node: TreeNode): void {
    if (node.children.length === 0) return;
    const allChecked = node.children.every(
      (child) => child.checked && !child.indeterminate,
    );
    const anySelected = node.children.some(
      (child) => child.checked || Boolean(child.indeterminate),
    );

    node.checked = allChecked;
    node.indeterminate = anySelected && !allChecked;

    if (node.checkboxElement) {
      node.checkboxElement.checked = node.checked;
      node.checkboxElement.indeterminate = node.indeterminate;
    }

    if (node.parentNode) {
      this.updateParentCheckState(node.parentNode);
    }
  }

  /**
   * 更新选择计数、顶栏全选三态与加入队列按钮状态
   */
  private updateSelectedCount(): void {
    const selectedItemIds = new Set<number>();
    this.selectedCount = this.countSelectedItems(
      this.treeRoot,
      selectedItemIds,
    );
    this.renderSelectedCountText(this.selectedCount);

    // 同步顶栏全选复选框三态（搜索状态下作用于匹配集，常态下作用于全库）
    if (this.selectAllCheckbox) {
      const isSearching =
        this.searchQuery.length > 0 && this.currentVisibleIds !== null;
      if (isSearching) {
        const matchTotal = this.currentMatchItemIds.size;
        let matchedSelected = 0;
        for (const id of this.currentMatchItemIds) {
          if (selectedItemIds.has(id)) matchedSelected++;
        }
        const hasItems = matchTotal > 0;
        const allSelected = hasItems && matchedSelected >= matchTotal;
        const someSelected = matchedSelected > 0 && !allSelected;
        this.selectAllCheckbox.disabled = !hasItems;
        this.selectAllCheckbox.checked = allSelected;
        this.selectAllCheckbox.indeterminate = someSelected;
        if (this.selectAllLabelEl) {
          this.selectAllLabelEl.textContent = getString(
            allSelected
              ? "library-scanner-deselect-matching-btn"
              : "library-scanner-select-matching-btn",
          );
        }
      } else {
        const hasItems = this.totalUnprocessed > 0;
        const allSelected =
          hasItems && this.selectedCount >= this.totalUnprocessed;
        const someSelected = this.selectedCount > 0 && !allSelected;
        this.selectAllCheckbox.disabled = !hasItems;
        this.selectAllCheckbox.checked = allSelected;
        this.selectAllCheckbox.indeterminate = someSelected;
        if (this.selectAllLabelEl) {
          this.selectAllLabelEl.textContent = getString(
            allSelected
              ? "library-scanner-deselect-all-btn"
              : "batch-run-select-all",
          );
        }
      }
    }

    // 更新确认按钮状态
    const confirmButton = this.getConfirmButton();
    if (confirmButton) {
      confirmButton.disabled =
        this.isEnqueuing || !this.scanResultIsFresh || this.selectedCount === 0;
    }
  }

  /**
   * 统计选中的条目数量
   */
  private countSelectedItems(
    nodes: TreeNode[],
    seenItemIDs: Set<number> = new Set(),
  ): number {
    let count = 0;
    for (const node of nodes) {
      if (
        node.type === "item" &&
        node.checked &&
        node.item &&
        !seenItemIDs.has(node.item.id)
      ) {
        seenItemIDs.add(node.item.id);
        count++;
      }
      count += this.countSelectedItems(node.children, seenItemIDs);
    }
    return count;
  }

  private hasUsableEndpointsForTemplates(
    templates: ProcessingTemplate[],
  ): boolean {
    let globalReady: boolean | null = null;
    const isGlobalReady = (): boolean => {
      if (globalReady !== null) return globalReady;
      const enabled = LLMEndpointManager.getEnabledEndpoints();
      const usable = enabled.some((ep) =>
        LLMEndpointManager.isEndpointUsable(ep),
      );
      globalReady = usable;
      return usable;
    };

    for (const tpl of templates) {
      if (tpl.endpointId?.trim()) {
        const bound = LLMEndpointManager.getEndpoint(tpl.endpointId.trim());
        if (!bound || !LLMEndpointManager.isEndpointUsable(bound)) {
          return false;
        }
      } else if (!isGlobalReady()) {
        return false;
      }
    }
    return true;
  }

  /**
   * 处理确认操作
   */
  private async handleConfirm(): Promise<void> {
    if (this.isEnqueuing || !this.scanResultIsFresh) return;
    const selectedItems = this.collectSelectedItems(this.treeRoot);

    if (selectedItems.length === 0) {
      new ztoolkit.ProgressWindow(getString("app-name"))
        .createLine({
          text: getString("library-scanner-select-items-first"),
          type: "default",
        })
        .show();
      return;
    }

    this.isEnqueuing = true;
    this.updateSelectedCount();
    try {
      // 新模板扫描模式：自动模板链 / 自定义有序模板组合
      if (this.runMode === "auto") {
        const activeAutoTemplates: ProcessingTemplate[] = [];
        for (const entry of TemplateStore.getAutoRunTemplateOrder()) {
          if (!entry.enabled) continue;
          const tpl = TemplateStore.getTemplate(entry.templateId);
          if (tpl && tpl.enabled) activeAutoTemplates.push(tpl);
        }
        if (activeAutoTemplates.length === 0) {
          new ztoolkit.ProgressWindow(getString("app-name"))
            .createLine({
              text: getString("menuitem-auto-pipeline-empty"),
              type: "default",
            })
            .show();
          return;
        }
        if (!this.hasUsableEndpointsForTemplates(activeAutoTemplates)) {
          new ztoolkit.ProgressWindow(getString("app-name"), {
            closeOnClick: true,
            closeTime: 5000,
          })
            .createLine({
              text: getString("template-run-dialog-no-usable-endpoint"),
              type: "error",
            })
            .show();
          return;
        }
        let totalEnqueued = 0;
        for (const item of selectedItems) {
          const ids = await this.taskQueueManager.addAutoTemplatePipeline(
            item,
            {
              forceOverwrite: this.forceOverwrite,
              source: "manual",
            },
          );
          totalEnqueued += ids.length;
        }
        if (totalEnqueued === 0) {
          new ztoolkit.ProgressWindow(getString("app-name"))
            .createLine({
              text: getString("menuitem-auto-pipeline-empty"),
              type: "default",
            })
            .show();
          return;
        }
        new ztoolkit.ProgressWindow(getString("app-name"))
          .createLine({
            text: getString("template-run-dialog-enqueued", {
              args: { count: totalEnqueued, items: selectedItems.length },
            }),
            type: "success",
          })
          .show();
        if (this.isVisible) {
          MainWindow.getInstance().switchTab("tasks");
        }
        return;
      }

      if (this.runMode === "custom") {
        const selectedTemplates = this.customTemplateDrafts
          .filter((d) => d.selected)
          .map((d) => d.template);
        const selectedEntries = selectedTemplates.map((tpl) => ({
          templateId: tpl.id,
        }));
        if (selectedEntries.length === 0) {
          new ztoolkit.ProgressWindow(getString("app-name"))
            .createLine({
              text: getString("library-scanner-select-templates-first"),
              type: "default",
            })
            .show();
          return;
        }
        if (!this.hasUsableEndpointsForTemplates(selectedTemplates)) {
          new ztoolkit.ProgressWindow(getString("app-name"), {
            closeOnClick: true,
            closeTime: 5000,
          })
            .createLine({
              text: getString("template-run-dialog-no-usable-endpoint"),
              type: "error",
            })
            .show();
          return;
        }
        let totalEnqueued = 0;
        for (const item of selectedItems) {
          const ids = await this.taskQueueManager.addTemplatePipeline(
            item,
            selectedEntries,
            {
              forceOverwrite: this.forceOverwrite,
              source: "manual",
            },
          );
          totalEnqueued += ids.length;
        }
        new ztoolkit.ProgressWindow(getString("app-name"))
          .createLine({
            text: getString("template-run-dialog-enqueued", {
              args: { count: totalEnqueued, items: selectedItems.length },
            }),
            type: "success",
          })
          .show();
        if (this.isVisible) {
          MainWindow.getInstance().switchTab("tasks");
        }
        return;
      }

      // Every scan now resolves to a template pipeline above.
    } catch (error) {
      this.log("[LibraryScanner] 批量添加任务失败", error);
      new ztoolkit.ProgressWindow(getString("app-name"))
        .createLine({
          text: getString("library-scanner-queue-failed-clean", {
            args: {
              error: error instanceof Error ? error.message : String(error),
            },
          }),
          type: "fail",
        })
        .show();
    } finally {
      this.isEnqueuing = false;
      this.updateSelectedCount();
    }
  }

  /**
   * 收集所有选中的条目
   */
  private collectSelectedItems(
    nodes: TreeNode[],
    seenItemIDs: Set<number> = new Set(),
  ): Zotero.Item[] {
    const items: Zotero.Item[] = [];
    for (const node of nodes) {
      if (
        node.type === "item" &&
        node.checked &&
        node.item &&
        !seenItemIDs.has(node.item.id)
      ) {
        seenItemIDs.add(node.item.id);
        items.push(node.item);
      }
      items.push(...this.collectSelectedItems(node.children, seenItemIDs));
    }
    return items;
  }
}
