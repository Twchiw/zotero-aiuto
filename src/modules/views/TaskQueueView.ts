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
import { LLMEndpointManager } from "../llmEndpointManager";
import { TaskQueueManager, TaskItem, TaskStatus, TaskType } from "../taskQueue";
import { TaskArtifacts } from "../taskArtifacts";
import { TemplateStore } from "../templates/templateStore";
import { MainWindow } from "./MainWindow";
import { showSetupWizard } from "./SetupWizard";
import {
  createButton,
  createPopoverMenu,
  createSearchInput,
  createSelect,
  openConfirmSheet,
  type CustomSelectElement,
  type SearchInputHandle,
} from "./ui/components";
import { createIcon, type IconName } from "./ui/icons";
import { getString } from "../../utils/locale";

const LEGACY_SUMMARY_FILTER = "__legacy_summary__";
const LEGACY_DEEP_READ_FILTER = "__legacy_deepRead__";

const CORE_STATUS_FILTERS: ReadonlyArray<TaskStatus | "all"> = [
  "all",
  "processing" as TaskStatus,
  "pending" as TaskStatus,
  "completed" as TaskStatus,
  "failed" as TaskStatus,
];

const OPTIONAL_STATUS_FILTERS: ReadonlyArray<TaskStatus> = [
  "priority" as TaskStatus,
  "blocked" as TaskStatus,
  "skipped" as TaskStatus,
];

const ALL_STATUS_FILTERS: ReadonlyArray<TaskStatus | "all"> = [
  "all",
  "priority" as TaskStatus,
  "processing" as TaskStatus,
  "pending" as TaskStatus,
  "failed" as TaskStatus,
  "blocked" as TaskStatus,
  "skipped" as TaskStatus,
  "completed" as TaskStatus,
];

const STATUS_SORT_ORDER: Record<string, number> = {
  priority: 0,
  processing: 1,
  pending: 2,
  failed: 3,
  blocked: 4,
  skipped: 5,
  completed: 6,
};

interface StatusPillRefs {
  button: HTMLButtonElement;
  countEl: HTMLElement;
}

interface TaskCardRefs {
  root: HTMLElement;
  task: TaskItem;
  statusDot: HTMLElement;
  titleEl: HTMLElement;
  pipelineBadge: HTMLElement;
  typeBadge: HTMLElement;
  statusBadge: HTMLElement;
  progressWrap: HTMLElement;
  progressStageEl: HTMLElement;
  progressPctEl: HTMLElement;
  progressBar: HTMLElement;
  detailsWrap: HTMLElement;
  outputLine: HTMLElement;
  skipLine: HTMLElement;
  blockedLine: HTMLElement;
  stageLine: HTMLElement;
  detailLine: HTMLElement;
  errorWrap: HTMLElement;
  errorTextEl: HTMLElement;
  metaEl: HTMLElement;
  prioritizeBtn: HTMLButtonElement;
  completeDeepReadBtn: HTMLButtonElement;
  retryBtn: HTMLButtonElement;
  abortBtn: HTMLButtonElement;
  deleteBtn: HTMLButtonElement;
  lastErrorText: string;
  lastMetaKey: string;
  lastStatus: TaskStatus;
  lastStageText: string;
  lastStageTooltip: string;
  lastProgressPct: number;
  lastPipelineKey: string;
  lastTypeBadgeText: string;
  lastDetailsKey: string;
  lastAborting: boolean;
  lastCheckingDeepRead: boolean;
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

  /** 任务类型筛选: all(全部), summary(AI 总结), deepRead(AI 精读) */
  private filterTaskType: TaskType | "all" = "all";

  /** 模板筛选: all、具体 templateId 或历史兼容项 */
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
  private retryAllFailedBtn: HTMLButtonElement | null = null;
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
  private checkingDeepReadIds: Set<string> = new Set();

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

    const wizardBtn = createButton({
      id: "task-onboarding-wizard-btn",
      label: getString("task-queue-onboarding-wizard-cta"),
      icon: "wand",
      variant: "primary",
      size: "lg",
      className: "ai-onboarding__primary-cta",
      doc,
      onClick: () => {
        showSetupWizard(doc, {
          onApplied: () => {
            this.syncOnboardingVisibility();
            this.syncFromManager();
          },
        });
      },
    });

    const manualBtn = createButton({
      id: "task-onboarding-manual-btn",
      label: getString("task-queue-onboarding-manual-cta"),
      variant: "secondary",
      size: "lg",
      className: "ai-onboarding__secondary-cta",
      doc,
      onClick: () => {
        void MainWindow.getInstance().navigateToSettings("modelServices");
      },
    });

    ctaRow.appendChild(wizardBtn);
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

    this.retryAllFailedBtn = createButton({
      label: getString("task-queue-retry-failed-short"),
      icon: "rotate-ccw",
      variant: "secondary",
      size: "sm",
      disabled: true,
      doc,
      onClick: () => {
        void this.retryAllFailedTasks();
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

    actions.appendChild(this.retryAllFailedBtn);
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

    let hasLegacySummary = false;
    let hasLegacyDeepRead = false;

    for (const task of this.tasks) {
      if (task.templateId) {
        if (!templateMap.has(task.templateId)) {
          templateMap.set(
            task.templateId,
            task.templateName || task.templateId,
          );
        }
      } else if (task.taskType === "deepRead") {
        hasLegacyDeepRead = true;
      } else if (!task.taskType || task.taskType === "summary") {
        hasLegacySummary = true;
      }
    }

    const options: Array<{ value: string; label: string }> = [
      { value: "all", label: getString("task-queue-template-filter-all") },
      ...Array.from(templateMap.entries()).map(([id, name]) => ({
        value: id,
        label: name,
      })),
    ];

    if (hasLegacySummary) {
      options.push({
        value: LEGACY_SUMMARY_FILTER,
        label: getString("task-queue-type-summary-label"),
      });
    }
    if (hasLegacyDeepRead) {
      options.push({
        value: LEGACY_DEEP_READ_FILTER,
        label: getString("task-queue-type-deep-read-label"),
      });
    }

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
      this.filterTaskType !== "all" ||
      this.filterTemplateId !== "all" ||
      this.searchQuery.length > 0
    );
  }

  public resetFilters(): void {
    this.filterStatus = "all";
    this.filterTaskType = "all";
    this.filterTemplateId = "all";
    this.searchQuery = "";
    this.searchInputHandle?.setValue("");
    this.templateSelect?.setValue("all");
    this.updateStats();
    this.renderTaskList();
  }

  private getFilteredSortedTasks(): TaskItem[] {
    let filtered = this.tasks;

    if (this.filterStatus !== "all") {
      filtered = filtered.filter((task) => task.status === this.filterStatus);
    }

    if (this.filterTaskType !== "all") {
      filtered = filtered.filter((task) => {
        const taskType = task.taskType || "summary";
        return taskType === this.filterTaskType;
      });
    }

    if (this.filterTemplateId === LEGACY_SUMMARY_FILTER) {
      filtered = filtered.filter(
        (task) =>
          !task.templateId && (!task.taskType || task.taskType === "summary"),
      );
    } else if (this.filterTemplateId === LEGACY_DEEP_READ_FILTER) {
      filtered = filtered.filter(
        (task) => !task.templateId && task.taskType === "deepRead",
      );
    } else if (this.filterTemplateId !== "all") {
      filtered = filtered.filter(
        (task) => task.templateId === this.filterTemplateId,
      );
    }

    if (this.searchQuery) {
      const q = this.searchQuery.toLowerCase();
      filtered = filtered.filter(
        (t) =>
          (t.title || "").toLowerCase().includes(q) ||
          (t.templateName || "").toLowerCase().includes(q) ||
          (t.outputSummary || "").toLowerCase().includes(q) ||
          (t.skipReason || "").toLowerCase().includes(q),
      );
    }

    return [...filtered].sort((a, b) => {
      const orderA = STATUS_SORT_ORDER[a.status];
      const orderB = STATUS_SORT_ORDER[b.status];
      if (orderA !== orderB) {
        return orderA - orderB;
      }
      return b.createdAt.getTime() - a.createdAt.getTime();
    });
  }

  /**
   * 增量局部更新任务列表（不清空 innerHTML，保护滚动位置、悬停态与错误文本选区）
   */
  private renderTaskList(): void {
    const container = this.taskListContainer;
    if (!container) return;

    const filteredTasks = this.getFilteredSortedTasks();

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
    if (task.taskType === "template") {
      return (
        task.templateName ||
        task.templateId ||
        getString("task-queue-type-template")
      );
    }
    if (task.taskType === "deepRead") {
      return getString("task-queue-type-deep-read-label");
    }
    return getString("task-queue-type-summary-label");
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

  private createTaskCard(task: TaskItem): TaskCardRefs {
    const doc = this.getDoc();

    const root = this.createElement("article", {
      id: `zotero-aiuto-task-${this.sanitizeTaskElementId(task.id)}`,
      className: "ai-task-card task-item",
      attributes: {
        "data-task-id": task.id,
        "data-item-id": String(task.itemId),
        "data-status": task.status,
      },
    });

    root.addEventListener("dblclick", () => {
      const current = refs.task;
      void this.locateTaskItem(current.itemId, current.title);
    });

    // 第一行：语义圆点 + 标题 + 右侧徽标组
    const header = this.createElement("div", {
      className: "ai-task-card__header",
    });

    const titleWrap = this.createElement("div", {
      className: "ai-task-card__title-wrap",
    });

    const statusDot = this.createElement("span", {
      className: `ai-status-dot ai-status-dot--${task.status}`,
      attributes: { "aria-hidden": "true" },
    });

    const titleEl = this.createElement("h3", {
      className: "ai-task-card__title",
      textContent: task.title,
    });
    titleEl.title = `${task.title}\n${getString("task-queue-locate-tooltip")}`;

    titleWrap.appendChild(statusDot);
    titleWrap.appendChild(titleEl);

    const badges = this.createElement("div", {
      className: "ai-task-card__badges",
    });

    const pipelineBadge = this.createElement("span", {
      className: "ai-task-badge ai-task-badge--pipeline",
    });
    const typeBadge = this.createElement("span", {
      className: "ai-task-badge ai-task-badge--template",
    });
    const statusBadge = this.createElement("span", {
      className: this.getStatusPillClass(task.status),
    });

    badges.appendChild(pipelineBadge);
    badges.appendChild(typeBadge);
    badges.appendChild(statusBadge);
    header.appendChild(titleWrap);
    header.appendChild(badges);

    // 进度条区域
    const progressWrap = this.createElement("div", {
      className: "ai-task-card__progress",
    });
    const progressRow = this.createElement("div", {
      className: "ai-task-card__progress-row",
    });
    const progressStageEl = this.createElement("span");
    const progressPctEl = this.createElement("span", {
      className: "ai-task-card__progress-pct",
    });
    progressRow.appendChild(progressStageEl);
    progressRow.appendChild(progressPctEl);

    const progressTrack = this.createElement("div", {
      className: "ai-task-card__progress-track",
    });
    const progressBar = this.createElement("div", {
      className: "ai-task-card__progress-bar",
    });
    progressTrack.appendChild(progressBar);
    progressWrap.appendChild(progressRow);
    progressWrap.appendChild(progressTrack);

    // 补充细节区域（摘要 / 跳过原因 / 阻断依赖 / 运行中阶段）
    const detailsWrap = this.createElement("div", {
      className: "ai-task-card__details",
    });
    const outputLine = this.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--success",
    });
    const skipLine = this.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--muted",
    });
    const blockedLine = this.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--warn",
    });
    const stageLine = this.createElement("div", {
      className: "ai-task-card__detail-line",
    });
    const detailLine = this.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--muted",
    });
    detailsWrap.appendChild(outputLine);
    detailsWrap.appendChild(skipLine);
    detailsWrap.appendChild(blockedLine);
    detailsWrap.appendChild(stageLine);
    detailsWrap.appendChild(detailLine);

    // 错误摘要区（可自由选中复制 + 一键复制按钮）
    const errorWrap = this.createElement("div", {
      className: "ai-task-card__error",
    });
    const errorTextEl = this.createElement("div", {
      className: "ai-task-card__error-text",
    });
    const copyErrorBtn = createButton({
      label: getString("task-queue-action-copy-error"),
      icon: "copy",
      variant: "subtle",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        const cur = refs.task;
        void this.copyTextToClipboard(
          cur.errorDetails || this.buildTaskErrorCopyText(cur),
        );
      },
    });
    errorWrap.appendChild(errorTextEl);
    errorWrap.appendChild(copyErrorBtn);

    // 底部：左侧元信息 + 右侧操作按钮
    const footer = this.createElement("div", {
      className: "ai-task-card__footer",
    });

    const metaEl = this.createElement("div", {
      className: "ai-task-card__meta",
    });

    const actions = this.createElement("div", {
      className: "ai-task-card__actions",
    });

    const locateBtn = createButton({
      label: getString("task-queue-action-locate"),
      icon: "locate",
      variant: "subtle",
      size: "sm",
      title: getString("task-queue-action-locate-tooltip"),
      doc,
      onClick: (event) => {
        event.stopPropagation();
        const cur = refs.task;
        void this.locateTaskItem(cur.itemId, cur.title);
      },
    });

    const prioritizeBtn = createButton({
      label: getString("task-queue-action-prioritize-label"),
      icon: "arrow-up",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.prioritizeTask(refs.task.id);
      },
    });

    const completeDeepReadBtn = createButton({
      label: getString("task-queue-action-complete-deep-read-label"),
      icon: "refresh",
      variant: "secondary",
      size: "sm",
      title: getString("task-queue-complete-deep-read-tooltip"),
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.handleCompleteDeepReadClick(refs);
      },
    });

    const retryBtn = createButton({
      label: getString("task-queue-action-retry-label"),
      icon: "rotate-ccw",
      variant: "secondary",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.retryTask(refs.task.id);
      },
    });

    const abortBtn = createButton({
      label: getString("task-queue-action-abort-label"),
      icon: "stop",
      variant: "danger-outline",
      size: "sm",
      title: getString("task-queue-abort-tooltip"),
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.handleAbortClick(refs);
      },
    });

    const deleteBtn = createButton({
      label: getString("task-queue-action-delete-label"),
      icon: "trash",
      variant: "danger-outline",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.confirmDeleteTask(refs.task);
      },
    });

    actions.appendChild(locateBtn);
    actions.appendChild(prioritizeBtn);
    actions.appendChild(completeDeepReadBtn);
    actions.appendChild(retryBtn);
    actions.appendChild(abortBtn);
    actions.appendChild(deleteBtn);

    footer.appendChild(metaEl);
    footer.appendChild(actions);

    root.appendChild(header);
    root.appendChild(progressWrap);
    root.appendChild(detailsWrap);
    root.appendChild(errorWrap);
    root.appendChild(footer);

    const refs: TaskCardRefs = {
      root,
      task,
      statusDot,
      titleEl,
      pipelineBadge,
      typeBadge,
      statusBadge,
      progressWrap,
      progressStageEl,
      progressPctEl,
      progressBar,
      detailsWrap,
      outputLine,
      skipLine,
      blockedLine,
      stageLine,
      detailLine,
      errorWrap,
      errorTextEl,
      metaEl,
      prioritizeBtn,
      completeDeepReadBtn,
      retryBtn,
      abortBtn,
      deleteBtn,
      lastErrorText: "\u0000",
      lastMetaKey: "",
      lastStatus: task.status,
      lastStageText: "",
      lastStageTooltip: "",
      lastProgressPct: -1,
      lastPipelineKey: "\u0000",
      lastTypeBadgeText: "",
      lastDetailsKey: "\u0000",
      lastAborting: false,
      lastCheckingDeepRead: false,
    };

    this.updateTaskCard(refs, task);
    return refs;
  }

  private setButtonLabel(button: HTMLButtonElement, text: string): void {
    const labelSpan = button.querySelector("span");
    if (labelSpan) {
      if (labelSpan.textContent !== text) {
        labelSpan.textContent = text;
      }
    } else if (button.textContent !== text) {
      button.textContent = text;
    }
  }

  private updateTaskCard(refs: TaskCardRefs, task: TaskItem): void {
    refs.task = task;

    if (refs.root.dataset.itemId !== String(task.itemId)) {
      refs.root.dataset.itemId = String(task.itemId);
    }

    if (refs.titleEl.textContent !== task.title) {
      refs.titleEl.textContent = task.title;
      refs.titleEl.title = `${task.title}\n${getString("task-queue-locate-tooltip")}`;
    }

    // 状态圆点 & 状态徽标
    const statusLabels: Record<TaskStatus, string> = {
      [TaskStatus.PENDING]: getString("task-queue-status-pending"),
      [TaskStatus.PROCESSING]: getString("task-queue-status-processing"),
      [TaskStatus.COMPLETED]: getString("task-queue-status-completed"),
      [TaskStatus.SKIPPED]: getString("task-queue-status-skipped"),
      [TaskStatus.BLOCKED]: getString("task-queue-status-blocked"),
      [TaskStatus.FAILED]: getString("task-queue-status-failed"),
      [TaskStatus.PRIORITY]: getString("task-queue-status-priority"),
    };

    const nextStageText =
      task.status === TaskStatus.PROCESSING
        ? this.getTaskStageLabel(task)
        : statusLabels[task.status];
    const nextTooltip = this.buildTaskStageTooltip(task);

    if (refs.lastStatus !== task.status) {
      refs.root.dataset.status = task.status;
      refs.statusDot.className = `ai-status-dot ai-status-dot--${task.status}`;
      refs.statusBadge.className = this.getStatusPillClass(task.status);
      refs.lastStatus = task.status;
    }

    if (refs.lastStageText !== nextStageText) {
      refs.statusBadge.textContent = nextStageText;
      refs.lastStageText = nextStageText;
    }
    if (refs.lastStageTooltip !== nextTooltip) {
      refs.statusBadge.title = nextTooltip;
      refs.progressWrap.title = nextTooltip;
      refs.lastStageTooltip = nextTooltip;
    }

    // 管线序号徽标
    const pipelineKey = task.pipelineRunId
      ? `${task.pipelineRunId}:${task.pipelineOrder ?? 0}`
      : "";
    if (refs.lastPipelineKey !== pipelineKey) {
      refs.lastPipelineKey = pipelineKey;
      if (task.pipelineRunId) {
        const orderNum = (task.pipelineOrder ?? 0) + 1;
        refs.pipelineBadge.textContent = getString(
          "task-queue-pipeline-order",
          {
            args: { order: orderNum },
          },
        );
        refs.pipelineBadge.title = task.pipelineRunId;
        refs.pipelineBadge.hidden = false;
      } else {
        refs.pipelineBadge.hidden = true;
      }
    }

    // 类型/模板徽标
    const nextTypeBadgeText = this.getTaskTypeBadgeText(task);
    if (refs.lastTypeBadgeText !== nextTypeBadgeText) {
      refs.typeBadge.textContent = nextTypeBadgeText;
      refs.typeBadge.title = nextTypeBadgeText;
      refs.lastTypeBadgeText = nextTypeBadgeText;
    }

    // 进度条（处理中/失败时显示）
    const showProgress =
      task.status === TaskStatus.PROCESSING ||
      task.status === TaskStatus.FAILED;
    refs.progressWrap.hidden = !showProgress;
    if (showProgress) {
      const progress = Math.max(
        0,
        Math.min(100, Math.round(task.progress || 0)),
      );
      const pctText =
        task.status === TaskStatus.FAILED
          ? getString("task-queue-progress-failed-at", { args: { progress } })
          : `${progress}%`;
      const stageLabel = this.getTaskStageLabel(task);
      if (refs.progressStageEl.textContent !== stageLabel) {
        refs.progressStageEl.textContent = stageLabel;
      }
      if (refs.progressPctEl.textContent !== pctText) {
        refs.progressPctEl.textContent = pctText;
      }
      if (refs.lastProgressPct !== progress) {
        refs.progressBar.style.width = `${progress}%`;
        refs.lastProgressPct = progress;
      }
      const isStagePurple =
        task.status === TaskStatus.PROCESSING &&
        Boolean(task.stage && task.stage.startsWith("mineru"));
      refs.progressBar.className = `ai-task-card__progress-bar${
        task.status === TaskStatus.FAILED
          ? " ai-task-card__progress-bar--failed"
          : isStagePurple
            ? " ai-task-card__progress-bar--stage"
            : ""
      }`;
    }

    // 中间详情（仅变更时更新，避免扰动 DOM）
    const shouldShowInlineStage =
      task.status !== TaskStatus.COMPLETED && task.status !== TaskStatus.FAILED;
    const outputSummary =
      task.status !== TaskStatus.SKIPPED ? task.outputSummary || "" : "";
    const skipReason =
      task.status === TaskStatus.SKIPPED ? task.skipReason || "" : "";
    const blockedDeps =
      task.status === TaskStatus.BLOCKED &&
      Array.isArray(task.blockedByTemplateIds) &&
      task.blockedByTemplateIds.length > 0
        ? task.blockedByTemplateIds.join(", ")
        : "";
    const inlineStage = shouldShowInlineStage ? task.workflowStage || "" : "";
    const inlineDetail = shouldShowInlineStage ? task.stageDetail || "" : "";

    const detailsKey = [
      outputSummary,
      skipReason,
      blockedDeps,
      inlineStage,
      inlineDetail,
    ].join("\u0000");

    if (refs.lastDetailsKey !== detailsKey) {
      refs.lastDetailsKey = detailsKey;
      const hasAnyDetail = Boolean(
        outputSummary ||
        skipReason ||
        blockedDeps ||
        inlineStage ||
        inlineDetail,
      );
      refs.detailsWrap.hidden = !hasAnyDetail;

      refs.outputLine.hidden = !outputSummary;
      if (outputSummary) {
        refs.outputLine.textContent = `${getString("task-queue-output-summary-label")}: ${outputSummary}`;
      }

      refs.skipLine.hidden = !skipReason;
      if (skipReason) {
        refs.skipLine.textContent = `${getString("task-queue-skip-reason-label")}: ${skipReason}`;
      }

      refs.blockedLine.hidden = !blockedDeps;
      if (blockedDeps) {
        refs.blockedLine.textContent = `${getString("task-queue-blocked-by-label")}: ${blockedDeps}`;
      }

      refs.stageLine.hidden = !inlineStage;
      if (inlineStage) {
        refs.stageLine.textContent = `${getString("task-queue-stage-label")}: ${inlineStage}`;
      }

      refs.detailLine.hidden = !inlineDetail;
      if (inlineDetail) {
        refs.detailLine.textContent = `${getString("task-queue-detail-label")}: ${inlineDetail}`;
        refs.detailLine.title = inlineDetail;
      }
    }

    // 错误摘要区：仅在错误文本实际变化时写入，保护用户选中复制
    const nextError = task.error || "";
    refs.errorWrap.hidden = !nextError;
    if (refs.lastErrorText !== nextError) {
      refs.lastErrorText = nextError;
      refs.errorTextEl.textContent = nextError;
    }

    // 底部元信息（创建 / 完成 / 重试）
    const createdStr = task.createdAt?.toLocaleString?.() || "";
    const completedStr = task.completedAt?.toLocaleString?.() || "";
    const metaParts: string[] = [];
    if (createdStr) {
      metaParts.push(`${getString("task-queue-created-at")}: ${createdStr}`);
    }
    if (completedStr) {
      metaParts.push(
        `${getString("task-queue-completed-at")}: ${completedStr}`,
      );
    }
    if (task.retryCount > 0) {
      metaParts.push(
        `${getString("task-queue-retry-count")}: ${task.retryCount}`,
      );
    }
    const metaKey = metaParts.join("  ·  ");
    if (refs.lastMetaKey !== metaKey) {
      refs.lastMetaKey = metaKey;
      refs.metaEl.textContent = metaKey;
    }

    // 操作按钮显隐与状态
    const canAbort =
      ((task.taskType || "summary") === "summary" ||
        task.taskType === "deepRead" ||
        task.taskType === "template") &&
      task.status === TaskStatus.PROCESSING;
    refs.abortBtn.hidden = !canAbort;
    const isAborting = this.abortingTaskIds.has(task.id);
    if (canAbort && refs.lastAborting !== isAborting) {
      refs.lastAborting = isAborting;
      refs.abortBtn.disabled = isAborting;
      this.setButtonLabel(
        refs.abortBtn,
        getString(
          isAborting
            ? "task-queue-action-aborting-label"
            : "task-queue-action-abort-label",
        ),
      );
    }

    refs.retryBtn.hidden = task.status !== TaskStatus.FAILED;

    const canCompleteDeepRead =
      task.taskType === "deepRead" && task.status === TaskStatus.COMPLETED;
    refs.completeDeepReadBtn.hidden = !canCompleteDeepRead;
    const isChecking = this.checkingDeepReadIds.has(task.id);
    if (canCompleteDeepRead && refs.lastCheckingDeepRead !== isChecking) {
      refs.lastCheckingDeepRead = isChecking;
      refs.completeDeepReadBtn.disabled = isChecking;
      this.setButtonLabel(
        refs.completeDeepReadBtn,
        getString(
          isChecking
            ? "task-queue-action-checking-label"
            : "task-queue-action-complete-deep-read-label",
        ),
      );
    }

    const canPrioritize =
      task.status === TaskStatus.PENDING || task.status === TaskStatus.FAILED;
    refs.prioritizeBtn.hidden = !canPrioritize;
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

  private async handleCompleteDeepReadClick(refs: TaskCardRefs): Promise<void> {
    const taskId = refs.task.id;
    this.checkingDeepReadIds.add(taskId);
    this.updateTaskCard(refs, refs.task);
    try {
      await this.requeueDeepReadTask(refs.task);
    } finally {
      this.checkingDeepReadIds.delete(taskId);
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
      confirmLabel: getString("task-queue-action-delete-label"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;
    this.deleteTask(task.id);
  }

  private openQueueMoreMenu(): void {
    if (!this.moreActionsBtn) return;
    const completedCount = this.tasks.filter(
      (t) => t.status === TaskStatus.COMPLETED,
    ).length;
    const failedCount = this.tasks.filter(
      (t) => t.status === TaskStatus.FAILED,
    ).length;
    const totalCount = this.tasks.length;

    createPopoverMenu(
      this.moreActionsBtn,
      [
        {
          label: getString("task-queue-clear-completed-label"),
          icon: "check-circle",
          disabled: completedCount === 0,
          onClick: () => {
            void this.confirmClearCompletedTasks();
          },
        },
        {
          label: getString("task-queue-clear-failed-label"),
          icon: "alert-circle",
          disabled: failedCount === 0,
          onClick: () => {
            void this.confirmClearFailedTasks();
          },
        },
        { separator: true },
        {
          label: getString("task-queue-clear-all-label"),
          icon: "trash",
          danger: true,
          disabled: totalCount === 0,
          onClick: () => {
            void this.confirmClearAllTasks();
          },
        },
      ],
      this.getDoc(),
    );
  }

  private async confirmClearFailedTasks(): Promise<void> {
    const failedTasks = this.tasks.filter(
      (t) => t.status === TaskStatus.FAILED,
    );
    if (failedTasks.length === 0) return;

    const confirmed = await openConfirmSheet({
      title: getString("task-queue-clear-failed-confirm-title"),
      message: getString("task-queue-clear-failed-confirm-message", {
        args: { count: failedTasks.length },
      }),
      confirmLabel: getString("task-queue-clear-failed-label"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;

    if (this.manager) {
      for (const task of failedTasks) {
        await this.manager.removeTask(task.id);
      }
    }
    this.syncFromManager();
  }

  private async confirmClearAllTasks(): Promise<void> {
    const totalCount = this.tasks.length;
    if (totalCount === 0) return;

    const confirmed = await openConfirmSheet({
      title: getString("task-queue-clear-all-confirm-title"),
      message: getString("task-queue-clear-all-confirm-message", {
        args: { count: totalCount },
      }),
      confirmLabel: getString("task-queue-clear-all-label"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;

    if (this.manager) {
      await this.manager.clearAll();
    }
    this.syncFromManager();
  }

  private async confirmClearCompletedTasks(): Promise<void> {
    const completedCount = this.tasks.filter(
      (t) => t.status === TaskStatus.COMPLETED,
    ).length;
    if (completedCount === 0) return;

    const confirmed = await openConfirmSheet({
      title: getString("task-queue-clear-completed-confirm-title"),
      message: getString("task-queue-clear-completed-confirm-message", {
        args: { count: completedCount },
      }),
      confirmLabel: getString("task-queue-clear-completed-label"),
      danger: true,
      doc: this.getDoc(),
    });
    if (!confirmed) return;
    await this.clearCompletedTasks();
  }

  private async retryAllFailedTasks(): Promise<void> {
    const failedIds = this.tasks
      .filter((t) => t.status === TaskStatus.FAILED)
      .map((t) => t.id);
    if (failedIds.length === 0) return;

    if (this.retryAllFailedBtn) {
      this.retryAllFailedBtn.disabled = true;
    }

    try {
      if (this.manager) {
        for (const id of failedIds) {
          await this.manager.retryTask(id);
        }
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
      `taskType: ${task.taskType || "summary"}`,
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
    const counts: Record<TaskStatus | "all", number> = {
      all: this.tasks.length,
      [TaskStatus.PRIORITY]: 0,
      [TaskStatus.PROCESSING]: 0,
      [TaskStatus.PENDING]: 0,
      [TaskStatus.COMPLETED]: 0,
      [TaskStatus.SKIPPED]: 0,
      [TaskStatus.BLOCKED]: 0,
      [TaskStatus.FAILED]: 0,
    };

    for (const task of this.tasks) {
      counts[task.status] = (counts[task.status] || 0) + 1;
    }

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

    if (this.retryAllFailedBtn) {
      this.retryAllFailedBtn.disabled = counts[TaskStatus.FAILED] === 0;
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
   * 添加任务
   *
   * @param task 任务数据
   */
  public addTask(task: TaskItem): void {
    this.tasks.push(task);
    this.updateStats();
    this.syncTemplateFilterSelect();
    this.renderTaskList();
  }

  /**
   * 更新任务
   *
   * @param taskId 任务 ID
   * @param updates 更新数据
   */
  public updateTask(
    taskId: string,
    updates: Partial<Omit<TaskItem, "id">>,
  ): void {
    const task = this.tasks.find((t) => t.id === taskId);
    if (task) {
      Object.assign(task, updates);
      this.updateStats();
      this.renderTaskList();
    }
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
  public async retryTask(taskId: string): Promise<void> {
    try {
      if (this.manager) {
        await this.manager.retryTask(taskId);
      }
    } finally {
      this.syncFromManager();
    }
  }

  public async requeueDeepReadTask(task: TaskItem): Promise<void> {
    try {
      if (!this.manager) {
        this.manager = TaskQueueManager.getInstance();
      }

      const item = await Zotero.Items.getAsync(task.itemId);
      if (!item) {
        throw new Error(getString("task-queue-error-deep-read-item-not-found"));
      }

      const artifact = await TaskArtifacts.probe("deepRead", item);
      if (artifact.probeFailed) {
        throw new Error(
          getString("task-queue-deep-read-integrity-probe-failed", {
            args: { reason: artifact.reason || "probe-failed" },
          }),
        );
      }

      if (artifact.exists) {
        const markedComplete =
          await this.manager.markTaskCompletedIfArtifactReady(
            task.id,
            getString("task-detail-deep-read-artifact-fixed"),
          );
        if (markedComplete || task.status === TaskStatus.COMPLETED) {
          this.syncFromManager();
          new ztoolkit.ProgressWindow("zotero-aiuto", {
            closeOnClick: true,
            closeTime: 3000,
          })
            .createLine({
              text: getString("task-queue-deep-read-complete-no-need"),
              type: "success",
            })
            .show();
          return;
        }
      }

      await this.manager.addDeepReadTask(item, true, {
        summaryMode: "deepRead",
      });

      new ztoolkit.ProgressWindow("zotero-aiuto", {
        closeOnClick: true,
        closeTime: 3000,
      })
        .createLine({
          text: getString("task-queue-deep-read-integrity-checked"),
          type: "success",
        })
        .show();
    } catch (error: any) {
      new ztoolkit.ProgressWindow("zotero-aiuto", {
        closeOnClick: true,
        closeTime: 5000,
      })
        .createLine({
          text: error?.message || String(error),
          type: "error",
        })
        .show();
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
   * 获取所有任务
   *
   * @returns 任务列表
   */
  public getTasks(): TaskItem[] {
    return this.tasks;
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
    this.checkingDeepReadIds?.clear();
    this.lastTemplateOptionsKey = "";
    this.templateSelect = null;
    this.templateSelectWrap = null;
    this.taskListContainer = null;
    this.emptyStateEl = null;
    this.lastEmptyMode = "none";
    this.headerWrapperEl = null;
    this.onboardingEl = null;
    this.retryAllFailedBtn = null;
    this.moreActionsBtn = null;
    this.searchInputHandle = null;
    super.onDestroy();
  }
}
