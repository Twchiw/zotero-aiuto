import { config } from "../package.json";
import { assert } from "chai";
import { TaskQueueManager, TaskStatus } from "../src/modules/taskQueue";
import { TemplateStore } from "../src/modules/templates/templateStore";
import { TemplatesSettingsPage } from "../src/modules/views/settings/TemplatesSettingsPage";
import { LibraryScannerView } from "../src/modules/views/LibraryScannerView";
import { TaskQueueView } from "../src/modules/views/TaskQueueView";

describe("workflow views in the Zotero test window", function () {
  // The test runner has a separate global scope from the installed plugin.
  let toolkit: PropertyDescriptor | undefined;

  before(function () {
    toolkit = Object.getOwnPropertyDescriptor(globalThis, "ztoolkit");
    Object.defineProperty(globalThis, "ztoolkit", {
      configurable: true,
      writable: true,
      value: Reflect.get(Zotero, config.addonInstance).data.ztoolkit,
    });
  });

  after(function () {
    if (toolkit) Object.defineProperty(globalThis, "ztoolkit", toolkit);
    else Reflect.deleteProperty(globalThis, "ztoolkit");
  });

  it("flushes an edited template before switching and renders the batch view", function () {
    const doc = Zotero.getMainWindow().document;
    const host = doc.createElementNS(
      "http://www.w3.org/1999/xhtml",
      "div",
    ) as HTMLElement;
    const [first, second] = TemplateStore.listTemplates();
    const page = new TemplatesSettingsPage(host);
    const scanner = new LibraryScannerView();
    try {
      page.selectTemplate(first.id);
      const input = host.querySelector<HTMLInputElement>("#setting-tpl-name")!;
      input.value = first.name + " (test)";
      input.dispatchEvent(new doc.defaultView!.Event("input"));
      page.selectTemplate(second.id);
      assert.equal(
        TemplateStore.getTemplate(first.id)?.name,
        first.name + " (test)",
      );
      assert.equal(
        host.querySelector<HTMLInputElement>("#setting-tpl-name")!.value,
        second.name,
      );
      assert.exists(scanner.render(doc).querySelector(".ai-scanner-header"));
    } finally {
      page.flushPendingSave();
      TemplateStore.saveTemplate(first);
      scanner.destroy();
    }
  });

  it("filters blocked cards without changing the failed or total counts", function () {
    const manager = TaskQueueManager.getInstance();
    const view = new TaskQueueView();
    const getTasks = manager.getAllTasks;
    const refresh = manager.refreshFromStorage;
    try {
      manager.refreshFromStorage = () => {};
      manager.getAllTasks = () =>
        [TaskStatus.FAILED, TaskStatus.BLOCKED].map((status, i) => ({
          id: String(i),
          itemId: i + 1,
          title: "Paper " + i,
          status,
          createdAt: new Date(),
          progress: 0,
          retryCount: 0,
          maxRetries: 1,
        }));
      const root = view.render(Zotero.getMainWindow().document);
      view.refresh();
      assert.lengthOf(root.querySelectorAll(".ai-task-card"), 2);
      view.filterTasks(TaskStatus.BLOCKED);
      assert.lengthOf(root.querySelectorAll(".ai-task-card"), 1);
      assert.equal(
        root.querySelector(".ai-task-card")?.getAttribute("data-status"),
        TaskStatus.BLOCKED,
      );
      const count = (status: string) =>
        root.querySelector(
          `.ai-status-pill[data-status="${status}"] .stat-value`,
        )?.textContent;
      assert.equal(count("all"), "2");
      assert.equal(count(TaskStatus.FAILED), "1");
      assert.equal(count(TaskStatus.BLOCKED), "1");
    } finally {
      manager.getAllTasks = getTasks;
      manager.refreshFromStorage = refresh;
      view.destroy();
    }
  });
});
