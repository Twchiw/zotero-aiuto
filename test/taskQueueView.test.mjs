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
    retryTask: (id) => calls.push(["retry", id]),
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
