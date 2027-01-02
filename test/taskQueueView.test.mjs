import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";
import { URL } from "node:url";
import { transformSync } from "esbuild";

const TaskStatus = Object.fromEntries(
  [
    "priority",
    "processing",
    "pending",
    "failed",
    "aborted",
    "blocked",
    "skipped",
    "completed",
  ].map((s) => [s.toUpperCase(), s]),
);
function load(name, imports = {}) {
  const source = readFileSync(
    new URL(`../src/modules/views/${name}.ts`, import.meta.url),
    "utf8",
  );
  const module = { exports: {} };
  vm.runInNewContext(
    transformSync(source, { loader: "ts", format: "cjs" }).code,
    {
      module,
      exports: module.exports,
      require: (id) => imports[id] ?? {},
      Set,
      Map,
    },
  );
  return module.exports;
}
const { filterAndSortTasks, countTaskStatuses } = load("TaskQueueFilters", {
  "../taskQueue": { TaskStatus },
});
const task = (id, status, extra = {}) => ({
  id,
  status,
  title: id,
  itemId: 1,
  taskType: "template",
  createdAt: new Date(2026, 0, +id || 1),
  ...extra,
});

test("筛选组合、搜索和排序保持独立，统计基于完整任务集合", () => {
  const tasks = [
    task("1", "completed", { templateId: "a" }),
    task("2", "failed", { templateId: "a", skipReason: "No PDF" }),
    task("3", "failed", { templateId: "b", title: "No PDF" }),
    task("4", "processing", { templateId: "a" }),
  ];
  assert.deepEqual(
    Array.from(filterAndSortTasks(tasks, "all", "all", ""), (t) => t.id),
    ["4", "3", "2", "1"],
  );
  assert.deepEqual(
    Array.from(filterAndSortTasks(tasks, "failed", "a", "pdf"), (t) => t.id),
    ["2"],
  );
  assert.equal(filterAndSortTasks(tasks, "all", "all", "missing").length, 0);
  const counts = countTaskStatuses(tasks);
  assert.equal(counts.all, 4);
  assert.equal(counts.failed, 2);
  assert.equal(counts.processing, 1);
  assert.equal(counts.pending, 0);
  assert.deepEqual(
    tasks.map((t) => t.id),
    ["1", "2", "3", "4"],
  );
});

class Node {
  constructor() {
    this.children = [];
    this.style = {};
    this.dataset = {};
    this.classList = { toggle() {} };
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  append(...children) {
    children.forEach((child) => this.appendChild(child));
  }
  addEventListener(type, fn) {
    this[type] = fn;
  }
  setAttribute() {}
  querySelector() {
    return null;
  }
}

test("卡片操作使用最新任务，并随状态更新操作按钮", () => {
  const buttons = [];
  const { TaskCardRenderer } = load("TaskCardRenderer", {
    "../taskQueue": { TaskStatus },
    "../../utils/locale": { getString: (key) => key },
    "./ui/components": {
      createButton: (options) => {
        const node = new Node();
        node.options = options;
        buttons.push(node);
        return node;
      },
    },
  });
  const calls = [];
  const host = {
    getDoc: () => ({}),
    createElement: () => new Node(),
    sanitizeTaskElementId: (id) => id,
    locateTaskItem: (id, title) => calls.push(["locate", id, title]),
    getStatusPillClass: (s) => s,
    copyTextToClipboard: (s) => calls.push(["copy", s]),
    buildTaskErrorCopyText: (t) => t.id,
    prioritizeTask: (id) => calls.push(["priority", id]),
    retryTask: (id, options) =>
      calls.push(options ? ["retry", id, options] : ["retry", id]),
    confirmRestartTask: (t) => calls.push(["restart", t.id]),
    handleAbortClick: (refs) => calls.push(["abort", refs.task.id]),
    confirmDeleteTask: (t) => calls.push(["delete", t.id]),
    getTaskStageLabel: () => "stage",
    buildTaskStageTooltip: () => "tooltip",
    getTaskTypeBadgeText: () => "template",
    abortingTaskIds: new Set(),
  };
  const renderer = new TaskCardRenderer(host);
  const refs = renderer.createTaskCard(task("1", "failed"));
  assert.equal(refs.retryBtn.hidden, false);
  assert.equal(refs.abortBtn.hidden, true);
  assert.equal(refs.prioritizeBtn.hidden, true);
  renderer.updateTaskCard(
    refs,
    task("1", "blocked", {
      blockedByTemplateIds: ["tpl-a"],
      error: "缺少前置任务 tpl-a",
    }),
  );
  assert.equal(refs.deleteBtn.textContent, "task-queue-action-cancel-blocked");
  assert.equal(refs.errorTextEl.textContent, "缺少前置任务 tpl-a");
  renderer.updateTaskCard(refs, task("1", "pending"));
  assert.equal(refs.deleteBtn.textContent, "task-queue-action-delete-label");
  assert.equal(refs.prioritizeBtn.hidden, false);
  assert.equal(refs.retryBtn.hidden, true);
  const next = task("2", "processing", { itemId: 7 });
  renderer.updateTaskCard(refs, next);
  assert.equal(refs.retryBtn.hidden, true);
  assert.equal(refs.abortBtn.hidden, false);
  const event = { stopPropagation() {} };
  for (const button of buttons) button.options.onClick(event);
  refs.root.dblclick();
  assert.deepEqual(calls, [
    ["copy", "2"],
    ["locate", 7, "2"],
    ["priority", "2"],
    ["retry", "2"],
    ["restart", "2"],
    ["abort", "2"],
    ["delete", "2"],
    ["locate", 7, "2"],
  ]);
  renderer.updateTaskCard(
    refs,
    task("2", "aborted", {
      outputSummary: "新增 1",
      outputs: [
        { outcome: "added", target: "笔记 42", itemId: 42 },
        { outcome: "skipped", target: "字段", reason: "缺少值" },
      ],
    }),
  );
  assert.equal(refs.retryBtn.hidden, true);
  assert.equal(refs.restartBtn.hidden, true);
  assert.equal(refs.outputs.hidden, false);
  const [, note, field] = refs.outputs.children;
  assert.match(field.textContent, /缺少值/);
  assert.equal(field.children.length, 0);
  note.children[0].options.onClick(event);
  assert.deepEqual(calls.at(-1), ["locate", 42, "笔记 42"]);
  renderer.updateTaskCard(refs, task("2", "pending"));
  assert.equal(refs.outputs.hidden, true);
});

test("视图切换状态筛选并重置全部筛选控件", () => {
  const { TaskQueueView } = load("TaskQueueView", {
    "./BaseView": { BaseView: class {} },
    "../taskQueue": { TaskStatus },
    "./TaskQueueFilters": { filterAndSortTasks, countTaskStatuses },
  });
  const view = new TaskQueueView();
  view.tasks = [task("1", "failed"), task("2", "completed")];
  let refreshes = 0;
  view.updateStats = () => refreshes++;
  view.renderTaskList = () => refreshes++;
  const changes = [];
  view.searchInputHandle = {
    setValue: (value) => changes.push(["search", value]),
  };
  view.templateSelect = {
    setValue: (value) => changes.push(["template", value]),
  };
  view.filterTemplateId = "example";
  view.searchQuery = "query";
  view.filterTasks("failed");
  assert.equal(view.filterStatus, "failed");
  view.resetFilters();
  assert.equal(view.filterStatus, "all");
  assert.equal(view.filterTemplateId, "all");
  assert.equal(view.searchQuery, "");
  assert.deepEqual(changes, [
    ["search", ""],
    ["template", "all"],
  ]);
  assert.equal(refreshes, 4);
  assert.equal(view.getFilteredSortedTasks().length, 2);
});

function queueActions(tasks) {
  const calls = [];
  const { TaskQueueView } = load("TaskQueueView", {
    "./BaseView": {
      BaseView: class {
        createElement() {
          return new Node();
        }
        getDoc() {
          return {};
        }
      },
    },
    "../taskQueue": { TaskStatus },
    "./TaskQueueFilters": { filterAndSortTasks, countTaskStatuses },
    "../../utils/locale": {
      getString: (key, options) => key + ":" + (options?.args?.count ?? ""),
    },
    "./ui/components": {
      createButton: (options) => {
        const button = new Node();
        button.disabled = options.disabled;
        button.click = options.onClick;
        button.lastElementChild = button.appendChild(new Node());
        button.lastElementChild.textContent = options.label;
        return button;
      },
      createPopoverMenu: (_, items) => {
        view.menu = items;
      },
      openConfirmSheet: (options) => {
        view.sheet = options;
        return new Promise((resolve) => {
          view.confirm = resolve;
        });
      },
    },
  });
  const view = new TaskQueueView();
  view.manager = {
    refreshFromStorage() {},
    getAllTasks: () => tasks,
    getTask: (id) => tasks.find((t) => t.id === id),
    canRetryTask(id) {
      const current = this.getTask(id);
      return current?.status === "failed" && !current.settling;
    },
    async retryTask(id) {
      calls.push(id);
      this.getTask(id).status = "priority";
    },
    async removeTask(id) {
      calls.push(id);
      tasks.splice(tasks.indexOf(this.getTask(id)), 1);
    },
  };
  view.tasks = tasks;
  const header = view.createHeaderTop({});
  const retry = header.children[1].children[1];
  view.taskListContainer = new Node();
  view.createTaskCard = (t) => ({ root: new Node(), task: t });
  view.updateTaskCard = () => {};
  view.renderEmptyState = () => {};
  view.taskListContainer.insertBefore = (node) =>
    view.taskListContainer.appendChild(node);
  view.taskListContainer.removeChild = (node) => {
    const children = view.taskListContainer.children;
    children.splice(children.indexOf(node), 1);
  };
  view.renderTaskList();
  return { view, retry, calls };
}

test("终止后等待执行器释放的失败任务可清空，暂时不可重试", () => {
  const a = task("1", "failed", { templateId: "a", settling: true });
  const { view, retry } = queueActions([a]);
  view.filterTasks("failed");
  view.openQueueMoreMenu();
  assert.equal(retry.disabled, true);
  assert.equal(view.menu[0].disabled, false);
  assert.equal(view.menu[2].disabled, true);
  assert.equal(view.menu[2].label, "task-queue-retry-failed-short:0");
  a.settling = false;
  view.syncFromManager();
  assert.equal(retry.disabled, false);
  assert.equal(
    retry.lastElementChild.textContent,
    "task-queue-retry-filtered:1",
  );
});

test("筛选模板 A 后重试只提交 A，模板 B 保持失败", async () => {
  const a = task("1", "failed", { templateId: "a" });
  const b = task("2", "failed", { templateId: "b" });
  const { view, retry, calls } = queueActions([a, b]);
  view.filterTemplateId = "a";
  view.renderTaskList();
  retry.click();
  await setImmediate();
  assert.deepEqual(calls, ["1"]);
  assert.equal(b.status, "failed");
});

test("组合筛选更新当前操作数量，零结果禁用，菜单单列全队列总数", () => {
  const { view, retry } = queueActions([
    task("1", "failed", { templateId: "a", title: "PDF" }),
    task("2", "failed", { templateId: "a" }),
    task("3", "failed", { templateId: "b", title: "PDF" }),
    task("4", "completed", { templateId: "a", title: "PDF" }),
  ]);
  assert.equal(
    retry.lastElementChild.textContent,
    "task-queue-retry-failed-short:3",
  );
  view.filterTemplateId = "a";
  view.searchQuery = "pdf";
  view.filterTasks("failed");
  assert.equal(
    retry.lastElementChild.textContent,
    "task-queue-retry-filtered:1",
  );
  view.openQueueMoreMenu();
  assert.deepEqual(
    Array.from(view.menu, (entry) => entry.label).filter(Boolean),
    [
      "task-queue-clear-filtered-label:1",
      "task-queue-retry-failed-short:3",
      "task-queue-clear-failed-label:3",
      "task-queue-clear-completed-label:1",
      "task-queue-clear-all-label:4",
    ],
  );
  view.filterTasks("completed");
  assert.equal(retry.disabled, true);
  assert.equal(
    retry.lastElementChild.textContent,
    "task-queue-retry-filtered:0",
  );
  view.openQueueMoreMenu();
  assert.equal(view.menu[0].disabled, true);
  view.searchQuery = "missing";
  view.filterTasks("failed");
  assert.equal(retry.disabled, true);
  view.resetFilters();
  assert.equal(retry.disabled, false);
  assert.equal(
    retry.lastElementChild.textContent,
    "task-queue-retry-failed-short:3",
  );
});

for (const scope of ["filtered", "failed"]) {
  test(`清空 ${scope} 只移除确认前选中且仍失败的任务`, async () => {
    const tasks = [
      task("1", "failed", { templateId: "a" }),
      task("2", "failed", { templateId: "a" }),
      task("3", "failed", { templateId: "b" }),
      task("4", "pending", { templateId: "a" }),
    ];
    const { view, calls } = queueActions(tasks);
    view.filterTemplateId = "a";
    view.renderTaskList();
    view.openQueueMoreMenu();
    view.menu
      .find((entry) =>
        entry.label?.startsWith(`task-queue-clear-${scope}-label`),
      )
      .onClick();
    assert.equal(
      view.sheet.message,
      `task-queue-clear-${scope}-confirm-message:${scope === "filtered" ? 2 : 3}`,
    );
    tasks[1].status = "processing";
    tasks[3].status = "failed";
    view.resetFilters();
    view.confirm(true);
    await setImmediate();
    assert.deepEqual(calls, scope === "filtered" ? ["1"] : ["1", "3"]);
    assert.equal(tasks.find((t) => t.id === "2").status, "processing");
    assert.equal(tasks.find((t) => t.id === "4").status, "failed");
    if (scope === "filtered")
      assert.equal(tasks.find((t) => t.id === "3").status, "failed");
  });
}

test("筛选已终止任务后只清空选中的终止记录", async () => {
  const { view, calls, retry } = queueActions([
    task("1", "aborted"),
    task("2", "failed"),
  ]);
  view.filterTasks("aborted");
  view.openQueueMoreMenu();
  assert.equal(retry.disabled, true);
  assert.equal(view.menu[0].disabled, false);
  view.menu[0].onClick();
  view.confirm(true);
  await setImmediate();
  assert.deepEqual(calls, ["1"]);
});

test("含部分恢复记录的失败与终止卡片区分仅补失败输出、继续未完成项与从头重跑", () => {
  const { TaskCardRenderer } = load("TaskCardRenderer", {
    "../taskQueue": { TaskStatus },
    "../../utils/locale": { getString: (key) => key },
    "./ui/components": {
      createButton: (options) => {
        const node = new Node();
        node.options = options;
        node.textContent = options.label;
        return node;
      },
    },
  });
  const calls = [];
  const renderer = new TaskCardRenderer({
    getDoc: () => ({}),
    createElement: () => new Node(),
    sanitizeTaskElementId: (id) => id,
    locateTaskItem: () => {},
    getStatusPillClass: (s) => s,
    copyTextToClipboard: () => {},
    buildTaskErrorCopyText: (t) => t.id,
    prioritizeTask: () => {},
    retryTask: (id, opts) => calls.push(["retry", id, opts?.mode]),
    confirmRestartTask: (t) => calls.push(["confirmRestart", t.id]),
    handleAbortClick: () => {},
    confirmDeleteTask: () => {},
    getTaskStageLabel: () => "stage",
    buildTaskStageTooltip: () => "tooltip",
    getTaskTypeBadgeText: () => "template",
    abortingTaskIds: new Set(),
  });
  const partialRecovery = {
    runId: "run-1",
    templateId: "tpl-a",
    completedStepIds: ["s1"],
    committedActions: [
      {
        runId: "run-1",
        actionKey: "k1",
        scopeId: "",
        actionType: "writeNote",
        writeMode: "append",
        status: "completed",
        committedAt: "2027-01-02T00:00:00.000Z",
        target: { kind: "note", noteId: 101, title: "Summary" },
      },
    ],
  };

  // 普通失败任务：显示「重试」，隐藏「从头重跑」
  const plainFailed = task("f0", "failed");
  const refs = renderer.createTaskCard(plainFailed);
  assert.equal(refs.retryBtn.hidden, false);
  assert.equal(refs.retryBtn.textContent, "task-queue-action-retry-label");
  assert.equal(refs.restartBtn.hidden, true);

  // 含部分恢复记录的失败任务：显示「仅补失败输出」与「从头重跑」
  const partialFailed = task("f1", "failed", { recovery: partialRecovery });
  renderer.updateTaskCard(refs, partialFailed);
  assert.equal(refs.retryBtn.hidden, false);
  assert.equal(
    refs.retryBtn.textContent,
    "task-queue-action-resume-failed-label",
  );
  assert.equal(refs.restartBtn.hidden, false);

  const event = { stopPropagation() {} };
  refs.retryBtn.options.onClick(event);
  refs.restartBtn.options.onClick(event);
  assert.deepEqual(calls, [
    ["retry", "f1", "resumeFailed"],
    ["confirmRestart", "f1"],
  ]);

  // 含部分恢复记录的终止任务：显示「继续未完成项」与「从头重跑」
  calls.length = 0;
  const partialAborted = task("a1", "aborted", { recovery: partialRecovery });
  renderer.updateTaskCard(refs, partialAborted);
  assert.equal(refs.retryBtn.hidden, false);
  assert.equal(
    refs.retryBtn.textContent,
    "task-queue-action-resume-aborted-label",
  );
  assert.equal(refs.restartBtn.hidden, false);
  refs.retryBtn.options.onClick(event);
  assert.deepEqual(calls, [["retry", "a1", "resumeFailed"]]);

  // 无部分恢复记录的终止任务：隐藏两个按钮（保持 #21 约束）
  renderer.updateTaskCard(refs, task("a0", "aborted"));
  assert.equal(refs.retryBtn.hidden, true);
  assert.equal(refs.restartBtn.hidden, true);
});

test("从头重跑前弹出影响确认清单，确认后以 restart 模式重试，顶栏重试失败不选中终止任务", async () => {
  const retryCalls = [];
  let confirmSheetOptions = null;
  let resolveConfirm = null;
  const { TaskQueueView } = load("TaskQueueView", {
    "./BaseView": {
      BaseView: class {
        createElement() {
          return new Node();
        }
        getDoc() {
          return {};
        }
      },
    },
    "../taskQueue": { TaskStatus },
    "../templates/templateRecovery": {
      buildRestartImpactLines: (recovery) => [
        `steps:${recovery.completedStepIds.length}`,
        ...recovery.committedActions.map(
          (r) => `impact:${r.actionType}:${r.writeMode}`,
        ),
      ],
    },
    "./TaskQueueFilters": { filterAndSortTasks, countTaskStatuses },
    "../../utils/locale": {
      getString: (key, options) =>
        key +
        (options?.args?.title
          ? `:${options.args.title}`
          : options?.args?.count !== undefined
            ? `:${options.args.count}`
            : ""),
    },
    "./ui/components": {
      createButton: (options) => {
        const button = new Node();
        button.disabled = options.disabled;
        button.click = options.onClick;
        button.lastElementChild = button.appendChild(new Node());
        button.lastElementChild.textContent = options.label;
        return button;
      },
      createPopoverMenu: () => {},
      openConfirmSheet: (options) => {
        confirmSheetOptions = options;
        return new Promise((resolve) => {
          resolveConfirm = resolve;
        });
      },
    },
  });

  const partialRecovery = {
    runId: "run-9",
    templateId: "tpl-a",
    completedStepIds: ["s1"],
    committedActions: [
      {
        runId: "run-9",
        actionKey: "k-note",
        scopeId: "",
        actionType: "writeNote",
        writeMode: "append",
        status: "completed",
        committedAt: "2027-01-02T00:00:00.000Z",
      },
      {
        runId: "run-9",
        actionKey: "k-md",
        scopeId: "",
        actionType: "writeMarkdown",
        writeMode: "createNew",
        status: "completed",
        committedAt: "2027-01-02T00:00:00.000Z",
      },
    ],
  };
  const failedPartial = task("f1", "failed", {
    title: "Paper A",
    recovery: partialRecovery,
  });
  const abortedPartial = task("a1", "aborted", {
    title: "Paper B",
    recovery: partialRecovery,
  });
  const tasks = [failedPartial, abortedPartial];

  const view = new TaskQueueView();
  view.manager = {
    refreshFromStorage() {},
    getAllTasks: () => tasks,
    getTask: (id) => tasks.find((t) => t.id === id),
    canRetryTask: (id) => tasks.find((t) => t.id === id)?.status === "failed",
    async retryTask(id, opts) {
      retryCalls.push([id, opts?.mode]);
    },
  };
  view.tasks = tasks;
  const header = view.createHeaderTop({});
  const retryFailedBtn = header.children[1].children[1];
  view.taskListContainer = new Node();
  view.createTaskCard = (t) => ({ root: new Node(), task: t });
  view.updateTaskCard = () => {};
  view.renderEmptyState = () => {};
  view.taskListContainer.insertBefore = (node) =>
    view.taskListContainer.appendChild(node);
  view.taskListContainer.removeChild = () => {};
  view.renderTaskList();

  // 顶栏批量重试失败只计数 FAILED，不选中含恢复状态的 ABORTED
  assert.equal(
    retryFailedBtn.lastElementChild.textContent,
    "task-queue-retry-failed-short:1",
  );
  retryFailedBtn.click();
  await setImmediate();
  assert.deepEqual(retryCalls, [["f1", undefined]]);

  // 取消从头重跑确认弹窗不会触发 restart
  retryCalls.length = 0;
  const cancelPromise = view.confirmRestartTask(failedPartial);
  assert.equal(confirmSheetOptions.title, "task-queue-restart-confirm-title");
  assert.equal(confirmSheetOptions.danger, true);
  assert.match(confirmSheetOptions.message, /steps:1/);
  assert.match(confirmSheetOptions.message, /impact:writeNote:append/);
  assert.match(confirmSheetOptions.message, /impact:writeMarkdown:createNew/);
  resolveConfirm(false);
  await cancelPromise;
  assert.deepEqual(retryCalls, []);

  // 确认从头重跑后以 { mode: "restart" } 触发重试
  const okPromise = view.confirmRestartTask(abortedPartial);
  resolveConfirm(true);
  await okPromise;
  assert.deepEqual(retryCalls, [["a1", "restart"]]);
});
