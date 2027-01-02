/**
 * ================================================================
 * 任务队列视图（macOS Sequoia 风格重构）
 * ================================================================
 *
 * 本模块提供任务队列管理的可视化界面
 *
 * 主要职责:
 * 1. 显示所有待处理/处理中/已完成/失败/阻断/跳过的文献任务
 * 2. 提供一体化状态胶囊筛选、关键词搜索与模板筛选
 * 3. 通过增量局部更新维持滚动位置、悬停态与错误文本选区
 * 4. 支持定位、重试、批量重试失败、终止、设为优先、深度精读补齐、删除与清空已完成
 *
 * @module TaskQueueView
 */

import { BaseView } from "./BaseView";
import { filterAndSortTasks, countTaskStatuses } from "./TaskQueueFilters";
import { TaskCardRenderer, type TaskCardRefs } from "./TaskCardRenderer";
import { LLMEndpointManager } from "../llmEndpointManager";
import {
  TaskQueueManager,
  TaskItem,
  TaskStatus,
  type RetryTaskOptions,
} from "../taskQueue";
import { buildRestartImpactLines } from "../templates/templateRecovery";
import { TemplateStore } from "../templates/templateStore";
import { MainWindow } from "./MainWindow";
import {
  createButton,
  createPopoverMenu,
  createSearchInput,
  createSelect,
  openConfirmSheet,
  type CustomSelectElement,
  type PopoverMenuItem,
  type SearchInputHandle,
} from "./ui/components";
import { createIcon, type IconName } from "./ui/icons";
import { getString } from "../../utils/locale";

const CORE_STATUS_FILTERS: ReadonlyArray<TaskStatus | "all"> = [
  "all",
  "processing" as TaskStatus,
  "pending" as TaskStatus,
  "completed" as TaskStatus,
  "failed" as TaskStatus,
];

const OPTIONAL_STATUS_FILTERS: ReadonlyArray<TaskStatus> = [
  "priority" as TaskStatus,
  "aborted" as TaskStatus,
  "blocked" as TaskStatus,
  "skipped" as TaskStatus,
];

const ALL_STATUS_FILTERS: ReadonlyArray<TaskStatus | "all"> = [
  "all",
  "priority" as TaskStatus,
  "processing" as TaskStatus,
  "pending" as TaskStatus,
  "failed" as TaskStatus,
  "aborted" as TaskStatus,
  "blocked" as TaskStatus,
  "skipped" as TaskStatus,
  "completed" as TaskStatus,
];

const CLEAR_TASK_KEYS = {
  filtered: {
    label: "task-queue-clear-filtered-label",
    title: "task-queue-clear-filtered-confirm-title",
    message: "task-queue-clear-filtered-confirm-message",
  },
  failed: {
    label: "task-queue-clear-failed-label",
    title: "task-queue-clear-failed-confirm-title",
    message: "task-queue-clear-failed-confirm-message",
  },
  completed: {
    label: "task-queue-clear-completed-label",
    title: "task-queue-clear-completed-confirm-title",
    message: "task-queue-clear-completed-confirm-message",
  },
  all: {
    label: "task-queue-clear-all-label",
    title: "task-queue-clear-all-confirm-title",
    message: "task-queue-clear-all-confirm-message",
  },
} as const;

interface StatusPillRefs {
  button: HTMLButtonElement;
  countEl: HTMLElement;
}

/**
 * 任务队列视图类
 */
export class TaskQueueView extends BaseView {
  /** 任务列表数据 */
  private tasks: TaskItem[] = [];

  /** 任务列表容器 */
  private taskListContainer: HTMLElement | null = null;

  /** 当前筛选状态 */
  private filterStatus: TaskStatus | "all" = "all";

  /** 模板筛选 */
  private filterTemplateId: string = "all";

  /** 文本搜索关键字 */
  private searchQuery: string = "";

  /** 队列管理器实例 */
  private manager: TaskQueueManager | null = null;

  /** 取消注册回调的函数 */
  private unsubscribeProgress?: () => void;
  private unsubscribeComplete?: () => void;

  /** 定时刷新(兜底) */
  private refreshTimerId: number | null = null;

  private syncScheduled = false;

  /** 顶栏状态胶囊引用 */
  private statusPills: Map<TaskStatus | "all", StatusPillRefs> = new Map();

  /** 常规视图头部与列表容器 */
  private headerWrapperEl: HTMLElement | null = null;
  private onboardingEl: HTMLElement | null = null;

  /** 顶栏批量操作按钮 */
  private retryStorageBtn: HTMLButtonElement | null = null;
  private visibleFailedIds: string[] = [];
  private visibleRetryIds: string[] = [];
  private retryFailedBtn: HTMLButtonElement | null = null;
  private moreActionsBtn: HTMLButtonElement | null = null;

  /** 搜索框与模板筛选下拉 */
  private searchInputHandle: SearchInputHandle | null = null;
  private templateSelectWrap: HTMLElement | null = null;
  private templateSelect: CustomSelectElement | null = null;
  private lastTemplateOptionsKey = "";

  /** 增量更新缓存 */
  private taskCardMap: Map<string, TaskCardRefs> = new Map();
  private emptyStateEl: HTMLElement | null = null;
  private lastEmptyMode: "none" | "empty" | "filtered" = "none";

  /** 正在终止 / 检查深度精读的任务集合 */
  private abortingTaskIds: Set<string> = new Set();

  /**
   * 构造函数
   */
  constructor() {
    super("task-queue-view");
  }

  /**
   * 渲染视图内容
   *
   * @protected
   */
  protected renderContent(): HTMLElement {
    const doc = this.getDoc();

    const container = this.createElement("div", {
      id: "zotero-aiuto-task-queue-view",
      className: "ai-page ai-task-page",
    });

    this.headerWrapperEl = this.createElement("div", {
      id: "task-header-wrapper",
      className: "ai-task-header",
    });

    this.headerWrapperEl.appendChild(this.createHeaderTop(doc));
    this.headerWrapperEl.appendChild(this.createStatusPillBar(doc));
    this.headerWrapperEl.appendChild(this.createToolbar(doc));

    this.taskListContainer = this.createElement("div", {
      id: "task-list-container",
      className: "ai-task-list",
    });

    this.onboardingEl = this.createOnboardingView(doc);
    this.onboardingEl.hidden = true;

    container.appendChild(this.headerWrapperEl);
    container.appendChild(this.taskListContainer);
    container.appendChild(this.onboardingEl);

    this.updateStats();
    this.syncTemplateFilterSelect();
    this.renderTaskList();
    this.syncOnboardingVisibility();

    return container;
  }

  private hasUsableEndpoint(): boolean {
    try {
      const enabled = LLMEndpointManager.getEnabledEndpoints();
      return enabled.some((ep) => LLMEndpointManager.isEndpointUsable(ep));
    } catch {
      return true;
    }
  }

  private syncOnboardingVisibility(): void {
    const showOnboarding = this.tasks.length === 0 && !this.hasUsableEndpoint();
    if (this.onboardingEl) {
      this.onboardingEl.hidden = !showOnboarding;
    }
    if (this.headerWrapperEl) {
      this.headerWrapperEl.hidden = showOnboarding;
    }
    if (this.taskListContainer) {
      this.taskListContainer.hidden = showOnboarding;
    }
  }

  private createOnboardingView(doc: Document): HTMLElement {
    const wrap = this.createElement("div", {
      id: "task-queue-onboarding",
      className: "ai-onboarding",
    });

    const hero = this.createElement("section", {
      className: "ai-onboarding__hero",
    });

    const iconCircle = this.createElement("div", {
      className: "ai-onboarding__icon-circle",
      attributes: { "aria-hidden": "true" },
    });
    iconCircle.appendChild(
      createIcon("sparkles", { size: 24, strokeWidth: 1.6, doc }),
    );

    const title = this.createElement("h2", {
      className: "ai-onboarding__title",
      textContent: getString("task-queue-onboarding-title"),
    });

    const desc = this.createElement("p", {
      className: "ai-onboarding__desc",
      textContent: getString("task-queue-onboarding-desc"),
    });

    const ctaRow = this.createElement("div", {
      className: "ai-onboarding__ctas",
    });

    const manualBtn = createButton({
      id: "task-onboarding-manual-btn",
      label: getString("task-queue-onboarding-manual-cta"),
      variant: "primary",
      size: "lg",
      className: "ai-onboarding__primary-cta",
      doc,
      onClick: () => {
        void MainWindow.getInstance().navigateToSettings("modelServices");
      },
    });

    ctaRow.appendChild(manualBtn);
    hero.appendChild(iconCircle);
    hero.appendChild(title);
    hero.appendChild(desc);
    hero.appendChild(ctaRow);

    const previewRow = this.createElement("div", {
      className: "ai-onboarding__preview-grid",
    });

    const features: Array<{
      icon: IconName;
      tone: "accent" | "indigo" | "success";
      title: string;
      desc: string;
    }> = [
      {
        icon: "file-text",
        tone: "accent",
        title: getString("task-queue-onboarding-feature-summary-title"),
        desc: getString("task-queue-onboarding-feature-summary-desc"),
      },
      {
        icon: "layers",
        tone: "indigo",
        title: getString("task-queue-onboarding-feature-deepread-title"),
        desc: getString("task-queue-onboarding-feature-deepread-desc"),
      },
      {
        icon: "autoscan",
        tone: "success",
        title: getString("task-queue-onboarding-feature-taxonomy-title"),
        desc: getString("task-queue-onboarding-feature-taxonomy-desc"),
      },
    ];

    for (const feature of features) {
      const card = this.createElement("article", {
        className: "ai-onboarding__feature-card",
      });
      const ic = this.createElement("span", {
        className: `ai-onboarding__feature-icon ai-onboarding__feature-icon--${feature.tone}`,
        attributes: { "aria-hidden": "true" },
      });
      ic.appendChild(createIcon(feature.icon, { size: 16, doc }));
      const cardTitle = this.createElement("h3", {
        className: "ai-onboarding__feature-title",
        textContent: feature.title,
      });
      const cardDesc = this.createElement("p", {
        className: "ai-onboarding__feature-desc",
        textContent: feature.desc,
      });
      card.appendChild(ic);
      card.appendChild(cardTitle);
      card.appendChild(cardDesc);
      previewRow.appendChild(card);
    }

    wrap.appendChild(hero);
    wrap.appendChild(previewRow);
    return wrap;
  }

  private createHeaderTop(doc: Document): HTMLElement {
    const top = this.createElement("div", {
      className: "ai-task-header__top",
    });

    const title = this.createElement("h2", {
      className: "ai-task-header__title",
      textContent: getString("task-queue-heading"),
    });

    const actions = this.createElement("div", {
      className: "ai-task-header__actions",
    });

    this.retryFailedBtn = createButton({
      label: this.retryLabel(0),
      icon: "rotate-ccw",
      variant: "secondary",
      size: "sm",
      disabled: true,
      doc,
      onClick: () => {
        void this.retryFailedTasks(this.visibleRetryIds);
      },
    });

    this.moreActionsBtn = createButton({
      id: "task-queue-more-btn",
      label: getString("task-queue-more-actions"),
      icon: "more-horizontal",
      iconOnly: true,
      variant: "secondary",
      size: "sm",
      className: "ai-task-header__more-btn",
      doc,
      onClick: () => {
        this.openQueueMoreMenu();
      },
    });
    this.moreActionsBtn.setAttribute("aria-haspopup", "menu");
    this.moreActionsBtn.setAttribute("aria-expanded", "false");

    this.retryStorageBtn = createButton({
      doc,
      label: getString("task-queue-storage-retry"),
      size: "sm",
      onClick: () => void this.manager?.offerStorageRetry(),
    });
    this.retryStorageBtn.hidden = true;
    actions.appendChild(this.retryStorageBtn);
    actions.appendChild(this.retryFailedBtn);
    actions.appendChild(this.moreActionsBtn);
    top.appendChild(title);
    top.appendChild(actions);

    return top;
  }

  private createStatusPillBar(doc: Document): HTMLElement {
    const bar = this.createElement("div", {
      id: "stats-section",
      className: "ai-task-status-bar",
      attributes: {
        role: "tablist",
        "aria-label": getString("task-queue-heading"),
      },
    });

    this.statusPills.clear();

    const labels: Record<TaskStatus | "all", string> = {
      all: getString("task-queue-filter-all"),
      [TaskStatus.PROCESSING]: getString("task-queue-status-processing"),
      [TaskStatus.PENDING]: getString("task-queue-status-pending"),
      [TaskStatus.COMPLETED]: getString("task-queue-status-completed"),
      [TaskStatus.ABORTED]: getString("progress-aborted"),
      [TaskStatus.FAILED]: getString("task-queue-status-failed"),
      [TaskStatus.PRIORITY]: getString("task-queue-status-priority"),
      [TaskStatus.BLOCKED]: getString("task-queue-status-blocked"),
      [TaskStatus.SKIPPED]: getString("task-queue-status-skipped"),
    };

    for (const status of ALL_STATUS_FILTERS) {
      const button = this.createElement("button", {
        className: `ai-status-pill filter-btn${status === this.filterStatus ? " is-active active" : ""}`,
        attributes: {
          type: "button",
          role: "tab",
          "data-status": String(status),
          "aria-selected": status === this.filterStatus ? "true" : "false",
        },
      });

      const dot = this.createElement("span", {
        className: `ai-status-dot ai-status-dot--${status}`,
        attributes: { "aria-hidden": "true" },
      });

      const labelEl = this.createElement("span", {
        textContent: labels[status],
      });

      const countEl = this.createElement("span", {
        className: "ai-status-pill__count stat-value",
        textContent: "0",
      });

      button.appendChild(dot);
      button.appendChild(labelEl);
      button.appendChild(countEl);

      if (OPTIONAL_STATUS_FILTERS.includes(status as TaskStatus)) {
        button.hidden = status !== this.filterStatus;
      }

      button.addEventListener("click", () => {
        this.filterTasks(status);
      });

      this.statusPills.set(status, { button, countEl });
      bar.appendChild(button);
    }

    // Keep core icon reference clean in case doc is used later
    void doc;
    return bar;
  }

  private createToolbar(doc: Document): HTMLElement {
    const toolbar = this.createElement("div", {
      className: "ai-task-toolbar",
    });

    this.searchInputHandle = createSearchInput({
      value: this.searchQuery,
      placeholder: getString("task-queue-search-placeholder"),
      doc,
      onInput: (val) => {
        this.searchQuery = val.trim();
        this.renderTaskList();
      },
    });

    this.templateSelectWrap = this.createElement("div", {
      styles: { minWidth: "0", width: "100%" },
    });

    toolbar.appendChild(this.searchInputHandle.container);
    toolbar.appendChild(this.templateSelectWrap);

    return toolbar;
  }

  private buildTemplateFilterOptions(): Array<{
    value: string;
    label: string;
  }> {
    const templateMap = new Map<string, string>();
    try {
      for (const tpl of TemplateStore.listTemplates()) {
        templateMap.set(tpl.id, tpl.name || tpl.id);
      }
    } catch {
      // Ignore in headless test envs
    }

    for (const task of this.tasks) {
      if (task.templateId) {
        if (!templateMap.has(task.templateId)) {
          templateMap.set(
            task.templateId,
            task.templateName || task.templateId,
          );
        }
      }
    }

    const options: Array<{ value: string; label: string }> = [
      { value: "all", label: getString("task-queue-template-filter-all") },
      ...Array.from(templateMap.entries()).map(([id, name]) => ({
        value: id,
        label: name,
      })),
    ];

    return options;
  }

  private syncTemplateFilterSelect(): void {
    if (!this.templateSelectWrap) return;

    const options = this.buildTemplateFilterOptions();
    if (
      this.filterTemplateId !== "all" &&
      !options.some((opt) => opt.value === this.filterTemplateId)
    ) {
      this.filterTemplateId = "all";
    }

    const optionsKey = options
      .map((opt) => `${opt.value}\u0000${opt.label}`)
      .join("\u0001");

    if (
      optionsKey === this.lastTemplateOptionsKey &&
      this.templateSelect &&
      this.templateSelect.parentNode === this.templateSelectWrap &&
      this.templateSelect.isConnected
    ) {
      if (this.templateSelect.getValue() !== this.filterTemplateId) {
        this.templateSelect.setValue(this.filterTemplateId);
      }
      return;
    }

    this.lastTemplateOptionsKey = optionsKey;
    this.templateSelectWrap.replaceChildren();
    this.templateSelect = createSelect(
      "task-queue-template-filter",
      options,
      this.filterTemplateId,
      (val) => {
        this.filterTemplateId = val || "all";
        this.renderTaskList();
      },
      this.getDoc(),
    );
    this.templateSelectWrap.appendChild(this.templateSelect);
  }

  private hasActiveFilters(): boolean {
    return (
      this.filterStatus !== "all" ||
      this.filterTemplateId !== "all" ||
      this.searchQuery.length > 0
    );
  }

  public resetFilters(): void {
    this.filterStatus = "all";
    this.filterTemplateId = "all";
    this.searchQuery = "";
    this.searchInputHandle?.setValue("");
    this.templateSelect?.setValue("all");
    this.updateStats();
    this.renderTaskList();
  }

  private getFilteredSortedTasks(): TaskItem[] {
    return filterAndSortTasks(
      this.tasks,
      this.filterStatus,
      this.filterTemplateId,
      this.searchQuery,
    );
  }

  /**
   * 增量局部更新任务列表（不清空 innerHTML，保护滚动位置、悬停态与错误文本选区）
   */
  private renderTaskList(): void {
    const container = this.taskListContainer;
    if (!container) return;

    const filteredTasks = this.getFilteredSortedTasks();
    this.visibleFailedIds = filteredTasks
      .filter((task) => task.status === TaskStatus.FAILED)
      .map((task) => task.id);
    this.visibleRetryIds = this.retryableIds(this.visibleFailedIds);
    if (this.retryFailedBtn) {
      const count = this.visibleRetryIds.length;
      this.retryFailedBtn.disabled = count === 0;
      const label = this.retryFailedBtn.lastElementChild;
      const text = this.retryLabel(count);
      if (label && label.textContent !== text) label.textContent = text;
    }

    if (filteredTasks.length === 0) {
      // 移除所有现有卡片
      for (const refs of this.taskCardMap.values()) {
        if (refs.root.parentNode === container) {
          container.removeChild(refs.root);
        }
      }
      this.taskCardMap.clear();
      this.renderEmptyState(container);
      return;
    }

    // 有数据时移除空态
    if (this.emptyStateEl && this.emptyStateEl.parentNode === container) {
      container.removeChild(this.emptyStateEl);
    }
    this.lastEmptyMode = "none";

    const nextIds = new Set(filteredTasks.map((t) => t.id));

    // 移除已不在筛选结果中的卡片
    for (const [id, refs] of this.taskCardMap.entries()) {
      if (!nextIds.has(id)) {
        if (refs.root.parentNode === container) {
          container.removeChild(refs.root);
        }
        this.taskCardMap.delete(id);
      }
    }

    // 增量更新 / 新建并按最小移动调整顺序
    for (let i = 0; i < filteredTasks.length; i++) {
      const task = filteredTasks[i];
      let refs = this.taskCardMap.get(task.id);
      if (refs) {
        this.updateTaskCard(refs, task);
      } else {
        refs = this.createTaskCard(task);
        this.taskCardMap.set(task.id, refs);
      }

      const currentChild = container.children[i];
      if (currentChild !== refs.root) {
        container.insertBefore(refs.root, currentChild || null);
      }
    }
  }

  private renderEmptyState(container: HTMLElement): void {
    const mode: "empty" | "filtered" = this.hasActiveFilters()
      ? "filtered"
      : "empty";
    if (
      this.emptyStateEl &&
      this.lastEmptyMode === mode &&
      this.emptyStateEl.parentNode === container
    ) {
      return;
    }

    const doc = this.getDoc();
    const wrap = this.createElement("div", {
      className: "ai-empty-state",
    });

    const iconWrap = this.createElement("div", {
      className: "ai-empty-state__icon",
      attributes: { "aria-hidden": "true" },
    });
    iconWrap.appendChild(
      createIcon(mode === "filtered" ? "filter" : "tasks", {
        size: 20,
        doc,
      }),
    );

    const title = this.createElement("p", {
      className: "ai-empty-state__title",
      textContent: getString(
        mode === "filtered" ? "task-queue-empty-filtered" : "task-queue-empty",
      ),
    });

    wrap.appendChild(iconWrap);
    wrap.appendChild(title);

    if (mode === "filtered") {
      const resetBtn = createButton({
        label: getString("task-queue-reset-filters"),
        icon: "rotate-ccw",
        variant: "secondary",
        size: "sm",
        doc,
        onClick: () => this.resetFilters(),
      });
      wrap.appendChild(resetBtn);
    }

    if (this.emptyStateEl && this.emptyStateEl.parentNode === container) {
      container.removeChild(this.emptyStateEl);
    }
    this.emptyStateEl = wrap;
    this.lastEmptyMode = mode;
    container.appendChild(wrap);
  }

  private getTaskStageLabel(task: TaskItem): string {
    if (task.status === TaskStatus.COMPLETED)
      return getString("task-queue-status-completed");
    if (task.status === TaskStatus.ABORTED)
      return getString("progress-aborted");
    if (task.status === TaskStatus.SKIPPED)
      return getString("task-queue-status-skipped");
    if (task.status === TaskStatus.BLOCKED)
      return getString("task-queue-status-blocked");
    if (task.status === TaskStatus.FAILED)
      return task.stageLabel || getString("task-queue-status-failed");
    return (
      task.stageLabel || task.workflowStage || this.getFallbackStageLabel(task)
    );
  }

  private getFallbackStageLabel(task: TaskItem): string {
    if (task.status === TaskStatus.PENDING)
      return getString("task-queue-stage-waiting");
    if (task.status === TaskStatus.PRIORITY)
      return getString("task-queue-stage-priority-waiting");
    if (task.status === TaskStatus.PROCESSING)
      return getString("task-queue-status-processing");
    if (task.status === TaskStatus.COMPLETED)
      return getString("task-queue-status-completed");
    if (task.status === TaskStatus.ABORTED)
      return getString("progress-aborted");
    if (task.status === TaskStatus.SKIPPED)
      return getString("task-queue-status-skipped");
    if (task.status === TaskStatus.BLOCKED)
      return getString("task-queue-status-blocked");
    return getString("task-queue-status-failed");
  }

  private getStatusPillClass(status: TaskStatus): string {
    switch (status) {
      case TaskStatus.COMPLETED:
        return "ai-pill ai-pill--success";
      case TaskStatus.FAILED:
        return "ai-pill ai-pill--error";
      case TaskStatus.PROCESSING:
        return "ai-pill ai-pill--info";
      case TaskStatus.PRIORITY:
      case TaskStatus.BLOCKED:
        return "ai-pill ai-pill--warn";
      default:
        return "ai-pill";
    }
  }

  private getTaskTypeBadgeText(task: TaskItem): string {
    return (
      task.templateName ||
      task.templateId ||
      getString("task-queue-type-template")
    );
  }

  private buildTaskStageTooltip(task: TaskItem): string {
    const lines = [
      getString("task-queue-tooltip-current-stage", {
        args: { stage: this.getTaskStageLabel(task) },
      }),
      task.stageDetail
        ? getString("task-queue-tooltip-detail", {
            args: { detail: task.stageDetail },
          })
        : undefined,
      typeof task.progress === "number"
        ? getString("task-queue-tooltip-progress", {
            args: { progress: Math.round(task.progress) },
          })
        : undefined,
      task.stageUpdatedAt
        ? getString("task-queue-tooltip-updated-at", {
            args: { time: task.stageUpdatedAt.toLocaleString() },
          })
        : undefined,
      task.error
        ? getString("task-queue-tooltip-error", { args: { error: task.error } })
        : undefined,
    ];
    return lines.filter(Boolean).join("\n");
  }

  private sanitizeTaskElementId(taskId: string): string {
    return taskId.replace(/[^a-zA-Z0-9_-]/g, "-");
  }

  private async locateTaskItem(itemId: number, title: string): Promise<void> {
    try {
      const zoteroPane = Zotero.getActiveZoteroPane();
      await zoteroPane?.selectItem(itemId);
      Zotero.getMainWindow()?.focus?.();
      ztoolkit.log(`[zotero-aiuto] 定位到文献: ${title} (ID: ${itemId})`);
    } catch (error) {
      ztoolkit.log(`[zotero-aiuto] 定位文献失败:`, error);
    }
  }

  private renderer?: TaskCardRenderer;

  private get cardRenderer(): TaskCardRenderer {
    return (this.renderer ??= new TaskCardRenderer({
      getDoc: () => this.getDoc(),
      createElement: this.createElement.bind(this),
      sanitizeTaskElementId: (id) => this.sanitizeTaskElementId(id),
      locateTaskItem: (id, title) => this.locateTaskItem(id, title),
      getStatusPillClass: (status) => this.getStatusPillClass(status),
      copyTextToClipboard: (text) => this.copyTextToClipboard(text),
      buildTaskErrorCopyText: (task) => this.buildTaskErrorCopyText(task),
      prioritizeTask: (id) => this.prioritizeTask(id),
      retryTask: (id, options) => this.retryTask(id, options),
      confirmRestartTask: (task) => this.confirmRestartTask(task),
      handleAbortClick: (refs) => this.handleAbortClick(refs),
      confirmDeleteTask: (task) => this.confirmDeleteTask(task),
      getTaskStageLabel: (task) => this.getTaskStageLabel(task),
      buildTaskStageTooltip: (task) => this.buildTaskStageTooltip(task),
      getTaskTypeBadgeText: (task) => this.getTaskTypeBadgeText(task),
      abortingTaskIds: this.abortingTaskIds,
    }));
  }

  private createTaskCard(task: TaskItem): TaskCardRefs {
    return this.cardRenderer.createTaskCard(task);
  }
  private updateTaskCard(refs: TaskCardRefs, task: TaskItem): void {
    this.cardRenderer.updateTaskCard(refs, task);
  }

  private async handleAbortClick(refs: TaskCardRefs): Promise<void> {
    const taskId = refs.task.id;
    this.abortingTaskIds.add(taskId);
    this.updateTaskCard(refs, refs.task);
    try {
      await this.abortTask(taskId);
    } finally {
      this.abortingTaskIds.delete(taskId);
      const latest = this.taskCardMap.get(taskId);
      if (latest) {
        this.updateTaskCard(latest, latest.task);
      }
    }
  }

  private async confirmDeleteTask(task: TaskItem): Promise<void> {
    const confirmed = await openConfirmSheet({
      title: getString("task-queue-delete-confirm-title"),
      message: getString("task-queue-delete-confirm-message", {
        args: { title: task.title },
      }),
      confirmLabel: getString(
        task.status === TaskStatus.BLOCKED
          ? "task-queue-action-cancel-blocked"
          : "task-queue-action-delete-label",
      ),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;
    this.deleteTask(task.id);
  }

  public async confirmRestartTask(task: TaskItem): Promise<void> {
    const impactLines = buildRestartImpactLines(task.recovery);
    const intro = getString("task-queue-restart-confirm-message", {
      args: { title: task.title },
    });
    const message = impactLines.length
      ? [intro, "", ...impactLines].join("\n")
      : intro;
    const confirmed = await openConfirmSheet({
      title: getString("task-queue-restart-confirm-title"),
      message,
      confirmLabel: getString("task-queue-restart-confirm-label"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;
    await this.retryTask(task.id, { mode: "restart" });
  }

  private retryableIds(ids: string[]): string[] {
    return ids.filter((id) => this.manager?.canRetryTask(id));
  }

  private retryLabel(count: number): string {
    return getString(
      this.hasActiveFilters()
        ? "task-queue-retry-filtered"
        : "task-queue-retry-failed-short",
      { args: { count } },
    );
  }

  private openQueueMoreMenu(): void {
    if (!this.moreActionsBtn) return;
    // 菜单显示的数量和后续确认共用同一份 ID 快照。
    const filtered = this.hasActiveFilters();
    const visible = this.getFilteredSortedTasks()
      .filter(
        (task) =>
          task.status === TaskStatus.FAILED ||
          task.status === TaskStatus.ABORTED,
      )
      .map((task) => task.id);
    const failed = this.tasks
      .filter((task) => task.status === TaskStatus.FAILED)
      .map((task) => task.id);
    const completed = this.tasks
      .filter((task) => task.status === TaskStatus.COMPLETED)
      .map((task) => task.id);
    const all = this.tasks.map((task) => task.id);
    const items: PopoverMenuItem[] = [];
    if (filtered) {
      const retryable = this.retryableIds(failed);
      items.push(
        {
          label: getString(CLEAR_TASK_KEYS.filtered.label, {
            args: { count: visible.length },
          }),
          icon: "alert-circle",
          disabled: visible.length === 0,
          onClick: () => void this.confirmClearTasks(visible, "filtered"),
        },
        { separator: true },
        {
          label: getString("task-queue-retry-failed-short", {
            args: { count: retryable.length },
          }),
          icon: "rotate-ccw",
          disabled: retryable.length === 0,
          onClick: () => void this.retryFailedTasks(retryable),
        },
      );
    }
    items.push(
      {
        label: getString(CLEAR_TASK_KEYS.failed.label, {
          args: { count: failed.length },
        }),
        icon: "alert-circle",
        disabled: failed.length === 0,
        onClick: () => void this.confirmClearTasks(failed, "failed"),
      },
      {
        label: getString(CLEAR_TASK_KEYS.completed.label, {
          args: { count: completed.length },
        }),
        icon: "check-circle",
        disabled: completed.length === 0,
        onClick: () => void this.confirmClearTasks(completed, "completed"),
      },
      { separator: true },
      {
        label: getString(CLEAR_TASK_KEYS.all.label, {
          args: { count: all.length },
        }),
        icon: "trash",
        danger: true,
        disabled: all.length === 0,
        onClick: () => void this.confirmClearTasks(all, "all"),
      },
    );
    createPopoverMenu(this.moreActionsBtn, items, this.getDoc());
  }

  private async confirmClearTasks(
    ids: string[],
    scope: keyof typeof CLEAR_TASK_KEYS,
  ): Promise<void> {
    const manager = this.manager;
    if (!manager || !ids.length) return;
    const keys = CLEAR_TASK_KEYS[scope];
    const args = { count: ids.length };
    const confirmed = await openConfirmSheet({
      title: getString(keys.title),
      message: getString(keys.message, { args }),
      confirmLabel: getString(keys.label, { args }),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;

    try {
      manager.refreshFromStorage();
      if (scope === "all") {
        await manager.clearAll(ids);
      } else if (scope === "completed") {
        await manager.clearCompleted(ids);
      } else {
        for (const id of ids) {
          const status = manager.getTask(id)?.status;
          if (
            status === TaskStatus.FAILED ||
            (scope === "filtered" && status === TaskStatus.ABORTED)
          ) {
            await manager.removeTask(id);
          }
        }
      }
    } finally {
      this.syncFromManager();
    }
  }

  private async retryFailedTasks(ids: string[]): Promise<void> {
    const manager = this.manager;
    if (!manager || !ids.length) return;
    if (this.retryFailedBtn) this.retryFailedBtn.disabled = true;

    try {
      manager.refreshFromStorage();
      for (const id of ids) {
        await manager.retryTask(id);
      }
    } finally {
      this.syncFromManager();
    }
  }

  private buildTaskErrorCopyText(task: TaskItem): string {
    const unknownValue = getString("common-unknown-value");
    const noneValue = getString("common-none-value");
    return [
      "zotero-aiuto task error details",
      `generatedAt: ${new Date().toISOString()}`,
      `taskId: ${task.id}`,
      `taskType: ${task.taskType || "template"}`,
      `itemId: ${task.itemId}`,
      `title: ${task.title}`,
      `status: ${task.status}`,
      `createdAt: ${task.createdAt?.toISOString?.() || unknownValue}`,
      `startedAt: ${task.startedAt?.toISOString?.() || unknownValue}`,
      `completedAt: ${task.completedAt?.toISOString?.() || unknownValue}`,
      `retryCount: ${task.retryCount}`,
      `maxRetries: ${task.maxRetries}`,
      `workflowStage: ${task.workflowStage || noneValue}`,
      `errorMessage: ${task.error || unknownValue}`,
      ...(task.errorDetails ? [`errorDetails: ${task.errorDetails}`] : []),
      ...(task.usageSummary
        ? [
            `usageSummary: ${JSON.stringify({ ...task.usageSummary, cacheCreationInputTokens: task.usageSummary.cacheCreationInputTokens ?? "—" })}`,
          ]
        : []),
    ].join("\n");
  }

  private async copyTextToClipboard(text: string): Promise<void> {
    const document = this.getDoc();
    const win = document.defaultView || Zotero.getMainWindow();
    const clipboard = win.navigator?.clipboard;

    try {
      // Privileged Zotero windows need neither Clipboard API permissions nor
      // HTML editing commands; use the host's stable native text-copy contract.
      Zotero.Utilities.Internal.copyTextToClipboard(text);
    } catch {
      try {
        if (!clipboard?.writeText) throw new Error("clipboard api unavailable");
        await clipboard.writeText(text);
      } catch {
        let textarea: HTMLTextAreaElement | undefined;
        try {
          const host = document.body || document.documentElement;
          if (!host) throw new Error("document host unavailable");
          textarea = document.createElementNS(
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
          textarea.select();
          if (!document.execCommand("copy"))
            throw new Error(getString("task-queue-copy-failed"));
        } catch {
          new ztoolkit.ProgressWindow("zotero-aiuto", { closeTime: 2200 })
            .createLine({
              text: getString("task-queue-copy-failed"),
              type: "fail",
            })
            .show();
          return;
        } finally {
          textarea?.remove();
        }
      }
    }

    new ztoolkit.ProgressWindow("zotero-aiuto", { closeTime: 1500 })
      .createLine({
        text: getString("task-queue-error-details-copied"),
        type: "success",
      })
      .show();
  }

  /**
   * 更新统计信息与顶栏状态胶囊显隐
   */
  private updateStats(): void {
    const counts = countTaskStatuses(this.tasks);

    for (const status of ALL_STATUS_FILTERS) {
      const ref = this.statusPills.get(status);
      if (!ref) continue;
      const count = counts[status] || 0;
      const countStr = String(count);
      if (ref.countEl.textContent !== countStr) {
        ref.countEl.textContent = countStr;
      }

      const active = this.filterStatus === status;
      ref.button.classList.toggle("is-active", active);
      ref.button.classList.toggle("active", active);
      ref.button.setAttribute("aria-selected", active ? "true" : "false");

      if (!CORE_STATUS_FILTERS.includes(status)) {
        ref.button.hidden = count === 0 && !active;
      } else {
        ref.button.hidden = false;
      }
    }

    this.syncOnboardingVisibility();
  }

  /**
   * 筛选任务
   *
   * @param status 任务状态
   */
  public filterTasks(status: TaskStatus | "all"): void {
    this.filterStatus = status;
    this.updateStats();
    this.renderTaskList();
  }

  /**
   * 删除任务
   *
   * @param taskId 任务 ID
   */
  public deleteTask(taskId: string): void {
    void this.removeTaskInternal(taskId);
  }

  private async removeTaskInternal(taskId: string): Promise<void> {
    try {
      if (this.manager) {
        await this.manager.removeTask(taskId);
      }
    } finally {
      const index = this.tasks.findIndex((t) => t.id === taskId);
      if (index !== -1) {
        this.tasks.splice(index, 1);
      }
      this.updateStats();
      this.syncTemplateFilterSelect();
      this.renderTaskList();
    }
  }

  /**
   * 重试任务
   *
   * @param taskId 任务 ID
   */
  public async retryTask(
    taskId: string,
    options?: RetryTaskOptions,
  ): Promise<void> {
    try {
      if (this.manager) {
        await this.manager.retryTask(taskId, options);
      }
    } finally {
      this.syncFromManager();
    }
  }

  /**
   * 终止处理中任务
   *
   * @param taskId 任务 ID
   */
  public async abortTask(taskId: string): Promise<void> {
    try {
      if (this.manager) {
        await this.manager.abortTask(taskId);
      }
    } finally {
      this.syncFromManager();
    }
  }

  /**
   * 优先处理任务
   *
   * @param taskId 任务 ID
   */
  public async prioritizeTask(taskId: string): Promise<void> {
    try {
      if (this.manager) {
        await this.manager.setTaskPriority(taskId, true);
      }
    } finally {
      this.syncFromManager();
    }
  }

  /**
   * 清除已完成任务
   */
  public async clearCompletedTasks(): Promise<void> {
    if (this.manager) {
      await this.manager.clearCompleted();
    }
    this.syncFromManager();
  }

  /**
   * 清空所有任务
   */
  public clearAll(): void {
    if (this.manager) {
      this.manager.clearAll();
    }
    this.tasks = [];
    this.updateStats();
    this.syncTemplateFilterSelect();
    this.renderTaskList();
  }

  /**
   * 视图挂载时的回调
   *
   * @protected
   */
  protected onMount(): void {
    this.applyTheme();
  }

  /**
   * 视图显示时的回调
   *
   * @protected
   */
  protected onShow(): void {
    this.attachToManager();
    this.applyTheme();
  }

  /**
   * 视图隐藏时清理兜底轮询定时器，避免后台无谓刷新
   *
   * @protected
   */
  protected onHide(): void {
    this.syncScheduled = false;
    if (this.refreshTimerId) {
      clearInterval(this.refreshTimerId);
      this.refreshTimerId = null;
    }
  }

  /** 手动刷新任务列表（供外部在入队后立即触发） */
  public refresh(): void {
    if (!this.manager) {
      this.manager = TaskQueueManager.getInstance();
    }
    this.syncFromManager();
  }

  /**
   * 附着到队列管理器,注册回调,并进行初始同步
   */
  private attachToManager(): void {
    if (!this.manager) {
      this.manager = TaskQueueManager.getInstance();
    }

    this.syncFromManager();

    this.unsubscribeProgress?.();
    this.unsubscribeComplete?.();

    this.unsubscribeProgress = this.manager.onProgress(
      (taskId, progress, message, meta) => {
        const currentTask = this.manager?.getTask(taskId);
        if (currentTask && currentTask.status !== TaskStatus.PROCESSING) {
          this.scheduleSyncFromManager();
          return;
        }

        const t = this.tasks.find((item) => item.id === taskId);
        if (!t) {
          this.scheduleSyncFromManager();
          return;
        }
        const prevStatus = t.status;
        t.status = TaskStatus.PROCESSING;
        t.progress = progress;
        if (message) {
          t.workflowStage = meta?.label || message;
        }
        if (meta) {
          t.stage = meta.stage;
          t.stageLabel = meta.label || message;
          t.stageDetail = meta.detail;
          t.stageUpdatedAt = meta.updatedAt
            ? new Date(meta.updatedAt)
            : new Date();
        }
        const refs = this.taskCardMap.get(taskId);
        if (
          this.filterStatus !== "all" &&
          this.filterStatus !== TaskStatus.PROCESSING
        ) {
          this.scheduleSyncFromManager();
        } else if (prevStatus !== TaskStatus.PROCESSING) {
          this.updateStats();
          this.renderTaskList();
        } else if (refs) {
          // 仅局部更新该卡片，不重排整个列表
          this.updateTaskCard(refs, t);
          this.updateStats();
        } else {
          this.renderTaskList();
        }
      },
    );

    this.unsubscribeComplete = this.manager.onComplete(() => {
      this.scheduleSyncFromManager();
    });

    if (this.refreshTimerId) {
      clearInterval(this.refreshTimerId);
    }
    this.refreshTimerId = setInterval(
      () => this.syncFromManager(),
      5000,
    ) as unknown as number;
  }

  private normalizeTerminalTaskForDisplay(task: TaskItem): TaskItem {
    if (task.status === TaskStatus.COMPLETED) {
      return {
        ...task,
        stage: "completed",
        stageLabel: getString("task-queue-status-completed"),
        workflowStage: getString("task-queue-status-completed"),
        stageDetail: getString("task-queue-detail-task-completed"),
      };
    }
    if (task.status === TaskStatus.FAILED) {
      return {
        ...task,
        stage: "failed",
        stageLabel: getString("task-queue-status-failed"),
        workflowStage: getString("task-queue-status-failed"),
        stageDetail: task.errorDetails || task.error || task.stageDetail,
      };
    }
    return task;
  }

  /** 合并同一批入队/完成通知，避免反复重建整个任务列表。 */
  private scheduleSyncFromManager(): void {
    if (this.syncScheduled) return;
    this.syncScheduled = true;
    void Promise.resolve().then(() => {
      if (!this.syncScheduled) return;
      this.syncScheduled = false;
      this.syncFromManager();
    });
  }

  /** 从管理器同步任务到视图 */
  private syncFromManager(): void {
    if (!this.manager) return;
    this.manager.refreshFromStorage();
    if (this.retryStorageBtn) {
      this.retryStorageBtn.hidden = !this.manager.storageError;
      this.retryStorageBtn.title = this.manager.storageError?.message || "";
    }
    this.tasks = this.manager
      .getAllTasks()
      .map((task) => this.normalizeTerminalTaskForDisplay(task));
    this.updateStats();
    this.syncTemplateFilterSelect();
    this.renderTaskList();
  }

  /** 视图销毁时清理回调和计时器 */
  protected onDestroy(): void {
    this.syncScheduled = false;
    if (this.refreshTimerId) {
      clearInterval(this.refreshTimerId);
      this.refreshTimerId = null;
    }
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = undefined;
    this.unsubscribeComplete?.();
    this.unsubscribeComplete = undefined;
    this.taskCardMap?.clear();
    this.statusPills?.clear();
    this.abortingTaskIds?.clear();
    this.lastTemplateOptionsKey = "";
    this.templateSelect = null;
    this.templateSelectWrap = null;
    this.taskListContainer = null;
    this.emptyStateEl = null;
    this.lastEmptyMode = "none";
    this.headerWrapperEl = null;
    this.onboardingEl = null;
    this.retryStorageBtn = null;
    this.visibleFailedIds = [];
    this.visibleRetryIds = [];
    this.retryFailedBtn = null;
    this.moreActionsBtn = null;
    this.searchInputHandle = null;
    super.onDestroy();
  }
}
