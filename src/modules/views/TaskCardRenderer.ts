import {
  TaskStatus,
  type RetryTaskOptions,
  type TaskItem,
} from "../taskQueue";
import { createButton } from "./ui/components";
import { getString } from "../../utils/locale";

function hasPartialRecovery(task: TaskItem): boolean {
  return Boolean(
    task.recovery &&
      ((task.recovery.committedActions?.length ?? 0) > 0 ||
        (task.recovery.completedStepIds?.length ?? 0) > 0),
  );
}

export interface TaskCardRefs {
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
  outputs: HTMLElement;
  detailsWrap: HTMLElement;
  outputLine: HTMLElement;
  skipLine: HTMLElement;
  blockedLine: HTMLElement;
  stageLine: HTMLElement;
  detailLine: HTMLElement;
  errorWrap: HTMLElement;
  errorTextEl: HTMLElement;
  metaEl: HTMLElement;
  cacheBadge: HTMLElement;
  prioritizeBtn: HTMLButtonElement;
  retryBtn: HTMLButtonElement;
  restartBtn: HTMLButtonElement;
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
}

interface CardHost {
  getDoc(): Document;
  createElement<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    options?: {
      id?: string;
      className?: string;
      styles?: Partial<CSSStyleDeclaration>;
      attributes?: Record<string, string>;
      innerHTML?: string;
      textContent?: string;
      children?: HTMLElement[];
    },
    doc?: Document,
  ): HTMLElementTagNameMap[K];
  sanitizeTaskElementId(id: string): string;
  locateTaskItem(id: number, title: string): Promise<void>;
  getStatusPillClass(status: TaskStatus): string;
  copyTextToClipboard(text: string): Promise<void>;
  buildTaskErrorCopyText(task: TaskItem): string;
  prioritizeTask(id: string): Promise<void>;
  retryTask(id: string, options?: RetryTaskOptions): Promise<void>;
  confirmRestartTask?(task: TaskItem): Promise<void>;
  handleAbortClick(refs: TaskCardRefs): Promise<void>;
  confirmDeleteTask(task: TaskItem): Promise<void>;
  getTaskStageLabel(task: TaskItem): string;
  buildTaskStageTooltip(task: TaskItem): string;
  getTaskTypeBadgeText(task: TaskItem): string;
  abortingTaskIds: Set<string>;
}

export class TaskCardRenderer {
  constructor(private host: CardHost) {}
  public createTaskCard(task: TaskItem): TaskCardRefs {
    const doc = this.host.getDoc();

    const root = this.host.createElement("article", {
      id: `zotero-aiuto-task-${this.host.sanitizeTaskElementId(task.id)}`,
      className: "ai-task-card task-item",
      attributes: {
        "data-task-id": task.id,
        "data-item-id": String(task.itemId),
        "data-status": task.status,
      },
    });

    root.addEventListener("dblclick", () => {
      const current = refs.task;
      void this.host.locateTaskItem(current.itemId, current.title);
    });

    // 第一行：语义圆点 + 标题 + 右侧徽标组
    const header = this.host.createElement("div", {
      className: "ai-task-card__header",
    });

    const titleWrap = this.host.createElement("div", {
      className: "ai-task-card__title-wrap",
    });

    const statusDot = this.host.createElement("span", {
      className: `ai-status-dot ai-status-dot--${task.status}`,
      attributes: { "aria-hidden": "true" },
    });

    const titleEl = this.host.createElement("h3", {
      className: "ai-task-card__title",
      textContent: task.title,
    });
    titleEl.title = `${task.title}\n${getString("task-queue-locate-tooltip")}`;

    titleWrap.appendChild(statusDot);
    titleWrap.appendChild(titleEl);

    const badges = this.host.createElement("div", {
      className: "ai-task-card__badges",
    });

    const pipelineBadge = this.host.createElement("span", {
      className: "ai-task-badge ai-task-badge--pipeline",
    });
    const typeBadge = this.host.createElement("span", {
      className: "ai-task-badge ai-task-badge--template",
    });
    const statusBadge = this.host.createElement("span", {
      className: this.host.getStatusPillClass(task.status),
    });

    badges.appendChild(pipelineBadge);
    badges.appendChild(typeBadge);
    badges.appendChild(statusBadge);
    header.appendChild(titleWrap);
    header.appendChild(badges);

    // 进度条区域
    const progressWrap = this.host.createElement("div", {
      className: "ai-task-card__progress",
    });
    const progressRow = this.host.createElement("div", {
      className: "ai-task-card__progress-row",
    });
    const progressStageEl = this.host.createElement("span");
    const progressPctEl = this.host.createElement("span", {
      className: "ai-task-card__progress-pct",
    });
    progressRow.appendChild(progressStageEl);
    progressRow.appendChild(progressPctEl);

    const progressTrack = this.host.createElement("div", {
      className: "ai-task-card__progress-track",
    });
    const progressBar = this.host.createElement("div", {
      className: "ai-task-card__progress-bar",
    });
    progressTrack.appendChild(progressBar);
    progressWrap.appendChild(progressRow);
    progressWrap.appendChild(progressTrack);

    // 补充细节区域（摘要 / 跳过原因 / 阻断依赖 / 运行中阶段）
    const detailsWrap = this.host.createElement("div", {
      className: "ai-task-card__details",
    });
    const outputLine = this.host.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--success",
    });
    const skipLine = this.host.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--muted",
    });
    const blockedLine = this.host.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--warn",
    });
    const stageLine = this.host.createElement("div", {
      className: "ai-task-card__detail-line",
    });
    const detailLine = this.host.createElement("div", {
      className: "ai-task-card__detail-line ai-task-card__detail-line--muted",
    });
    const outputs = this.host.createElement("details", {});
    detailsWrap.appendChild(outputLine);
    detailsWrap.appendChild(outputs);
    detailsWrap.appendChild(skipLine);
    detailsWrap.appendChild(blockedLine);
    detailsWrap.appendChild(stageLine);
    detailsWrap.appendChild(detailLine);

    // 错误摘要区（可自由选中复制 + 一键复制按钮）
    const errorWrap = this.host.createElement("div", {
      className: "ai-task-card__error",
    });
    const errorTextEl = this.host.createElement("div", {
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
        void this.host.copyTextToClipboard(
          this.host.buildTaskErrorCopyText(cur),
        );
      },
    });
    errorWrap.appendChild(errorTextEl);
    errorWrap.appendChild(copyErrorBtn);

    // 底部：左侧元信息 + 右侧操作按钮
    const footer = this.host.createElement("div", {
      className: "ai-task-card__footer",
    });

    const metaEl = this.host.createElement("div", {
      className: "ai-task-card__meta",
    });

    const metaText = this.host.createElement("span", {});
    const cacheBadge = this.host.createElement("span", {
      className: "ai-pill ai-pill--info",
    });
    metaEl.append(metaText, cacheBadge);
    cacheBadge.hidden = true;

    const actions = this.host.createElement("div", {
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
        void this.host.locateTaskItem(cur.itemId, cur.title);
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
        void this.host.prioritizeTask(refs.task.id);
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
        const current = refs.task;
        if (hasPartialRecovery(current)) {
          void this.host.retryTask(current.id, { mode: "resumeFailed" });
        } else {
          void this.host.retryTask(current.id);
        }
      },
    });

    const restartBtn = createButton({
      label: getString("task-queue-action-restart-label"),
      icon: "rotate-ccw",
      variant: "subtle",
      size: "sm",
      doc,
      onClick: (event) => {
        event.stopPropagation();
        const current = refs.task;
        if (this.host.confirmRestartTask) {
          void this.host.confirmRestartTask(current);
        } else {
          void this.host.retryTask(current.id, { mode: "restart" });
        }
      },
    });
    restartBtn.hidden = true;

    const abortBtn = createButton({
      label: getString("task-queue-action-abort-label"),
      icon: "stop",
      variant: "danger-outline",
      size: "sm",
      title: getString("task-queue-abort-tooltip"),
      doc,
      onClick: (event) => {
        event.stopPropagation();
        void this.host.handleAbortClick(refs);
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
        void this.host.confirmDeleteTask(refs.task);
      },
    });

    actions.appendChild(locateBtn);
    actions.appendChild(prioritizeBtn);
    actions.appendChild(retryBtn);
    actions.appendChild(restartBtn);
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
      outputs,
      detailsWrap,
      outputLine,
      skipLine,
      blockedLine,
      stageLine,
      detailLine,
      errorWrap,
      errorTextEl,
      metaEl: metaText,
      cacheBadge,
      prioritizeBtn,
      retryBtn,
      restartBtn,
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

  public updateTaskCard(refs: TaskCardRefs, task: TaskItem): void {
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
      [TaskStatus.ABORTED]: getString("progress-aborted"),
      [TaskStatus.FAILED]: getString("task-queue-status-failed"),
      [TaskStatus.PRIORITY]: getString("task-queue-status-priority"),
    };

    const nextStageText =
      task.status === TaskStatus.PROCESSING
        ? this.host.getTaskStageLabel(task)
        : statusLabels[task.status];
    const nextTooltip = this.host.buildTaskStageTooltip(task);

    if (refs.lastStatus !== task.status) {
      refs.root.dataset.status = task.status;
      refs.statusDot.className = `ai-status-dot ai-status-dot--${task.status}`;
      refs.statusBadge.className = this.host.getStatusPillClass(task.status);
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
    const nextTypeBadgeText = this.host.getTaskTypeBadgeText(task);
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
      const stageLabel = this.host.getTaskStageLabel(task);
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
      JSON.stringify(task.outputs),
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

      refs.outputs.hidden = !task.outputs?.length;
      refs.outputs.textContent = "";
      if (task.outputs?.length) {
        const summary = this.host.createElement("summary", {});
        summary.textContent = getString("task-output-details");
        refs.outputs.appendChild(summary);
        for (const row of task.outputs) {
          const line = this.host.createElement("div", {
            className: "ai-task-card__detail-line",
          });
          line.textContent = [
            getString("task-output-" + row.outcome),
            row.target,
            row.reason,
          ]
            .filter(Boolean)
            .join(" · ");
          if (row.itemId || row.path) {
            line.appendChild(
              createButton({
                doc: this.host.getDoc(),
                label: getString(
                  row.itemId
                    ? "task-queue-action-locate"
                    : "task-output-copy-path",
                ),
                variant: "subtle",
                size: "sm",
                onClick: (event) => {
                  event.stopPropagation();
                  if (row.itemId)
                    void this.host.locateTaskItem(row.itemId, row.target);
                  else if (row.path)
                    void this.host.copyTextToClipboard(row.path);
                },
              }),
            );
          }
          refs.outputs.appendChild(line);
        }
      }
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

    const usage = task.usageSummary;
    const inputTokens = usage?.inputTokens ?? 0;
    const cachedTokens = usage?.cachedInputTokens;
    refs.cacheBadge.hidden = !(inputTokens > 0 && cachedTokens !== undefined);
    if (!refs.cacheBadge.hidden && usage && cachedTokens !== undefined) {
      const rate =
        usage.cacheHitRate ??
        (Math.min(Math.max(0, cachedTokens), inputTokens) / inputTokens) * 100;
      refs.cacheBadge.textContent = getString("task-queue-cache-badge", {
        args: { rate: rate.toFixed(1) },
      });
      refs.cacheBadge.title = getString("task-queue-cache-details", {
        args: {
          input: inputTokens,
          cached: cachedTokens,
          written: usage.cacheCreationInputTokens ?? "—",
          calls: usage.calls,
        },
      });
    }

    // 操作按钮显隐与状态
    const canAbort =
      task.taskType === "template" && task.status === TaskStatus.PROCESSING;
    refs.abortBtn.hidden = !canAbort;
    const isAborting = this.host.abortingTaskIds.has(task.id);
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

    this.setButtonLabel(
      refs.deleteBtn,
      getString(
        task.status === TaskStatus.BLOCKED
          ? "task-queue-action-cancel-blocked"
          : "task-queue-action-delete-label",
      ),
    );
    const partial = hasPartialRecovery(task);
    const canResumeOrRetry =
      task.status === TaskStatus.FAILED ||
      (task.status === TaskStatus.ABORTED && partial);
    refs.retryBtn.hidden = !canResumeOrRetry;
    if (canResumeOrRetry) {
      this.setButtonLabel(
        refs.retryBtn,
        getString(
          partial
            ? task.status === TaskStatus.ABORTED
              ? "task-queue-action-resume-aborted-label"
              : "task-queue-action-resume-failed-label"
            : "task-queue-action-retry-label",
        ),
      );
    }
    refs.restartBtn.hidden = !(
      partial &&
      (task.status === TaskStatus.FAILED || task.status === TaskStatus.ABORTED)
    );

    refs.prioritizeBtn.hidden = task.status !== TaskStatus.PENDING;
  }
}
