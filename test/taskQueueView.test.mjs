import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { URL } from "node:url";
import { transformSync } from "esbuild";

const TaskStatus = Object.fromEntries(
  [
    "priority",
    "processing",
    "pending",
    "failed",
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
  renderer.updateTaskCard(refs, task("1", "pending"));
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
