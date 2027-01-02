import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import console from "node:console";
import { URL } from "node:url";
import { test } from "node:test";
import vm from "node:vm";
import { transformSync } from "esbuild";

function compile(name) {
  const source = readFileSync(
    new URL(`../src/modules/views/${name}.ts`, import.meta.url),
    "utf8",
  );
  return transformSync(source, { loader: "ts", format: "cjs" }).code;
}
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
const item = (id, checked = false) => ({
  id: `item-${id}`,
  type: "item",
  name: `item ${id}`,
  item: { id },
  children: [],
  checked,
  expanded: false,
});
const collection = (id, children, expanded = false) => {
  const node = {
    id: `col-${id}`,
    type: "collection",
    name: `collection ${id}`,
    collection: { id },
    children,
    checked: false,
    expanded,
  };
  for (const child of children) child.parentNode = node;
  return node;
};
function setup() {
  class BaseView {
    constructor() {
      this.isVisible = true;
    }
    show() {
      this.isVisible = true;
    }
    onDestroy() {}
  }
  const taskQueue = { getAllTasks: () => [] };
  const Zotero = {
    Libraries: { getAll: () => [] },
    Promise: { delay: async () => {} },
    ItemFields: { getID: (name) => (name === "title" ? 1 : 0) },
    Attachments: { LINK_MODE_IMPORTED_FILE: 0 },
    DB: { queryAsync: async () => [] },
  };
  const imports = {
    "./BaseView": { BaseView },
    "./ui/icons": {
      createIcon: (name, { doc }) => doc.createElementNS(null, name),
    },
    "../taskQueue": { TaskQueueManager: { getInstance: () => taskQueue } },
    "../templates/templateStore": {
      TemplateStore: {
        listTemplates: () => [
          { id: "note" },
          { id: "skip" },
          { id: "pending" },
        ],
      },
    },
    "../templates/templateRenderer": { formatIsoDate: () => "2026-12-30" },
    "../templates/templateContext": { buildItemContext: () => ({}) },
    "../templates/templateMarkdownWriter": {
      extractAttachmentFileNameFromPath: (path, title = "") => {
        const match = String(path ?? "").match(
          /^(?:attachments|storage):(.*)$/s,
        );
        if (match) {
          const name = (match[1].split("/").pop() || "").trim();
          if (name) return name;
        }
        return String(title ?? "").trim();
      },
      isMarkdownAttachmentFile: (fileName, contentType) =>
        /\.md$/i.test(fileName) ||
        String(contentType ?? "").toLowerCase() === "text/markdown",
      getTemplateWriteMarkdownActions: (template) =>
        [
          ...(template.steps || []).flatMap((step) => step.actions || []),
          ...(template.finalActions || []),
        ].filter((action) => action?.type === "writeMarkdown"),
    },
    "../templates/templateRunPolicy": {
      needsNotes: () => false,
      inspectTemplateRun: async (template) => ({
        complete: template.id === "note",
        shouldSkip: template.id === "skip",
        decisionPending: template.id === "pending",
      }),
    },
    "../templates/templateCompletion": {
      getCompletedTemplateTaskMap: () => new Map([[1, new Set(["task"])]]),
      getCompletedTemplateIdsFromNotes: (notes) =>
        new Set(notes.map((note) => note.html)),
    },
    "../../utils/locale": { getString: (key) => key },
  };
  for (const name of [
    "ui/theme",
    "LibraryText",
    "LibraryTreeRenderer",
    "LibraryTreeSelection",
    "LibraryScan",
    "LibraryScannerView",
  ]) {
    const module = { exports: {} };
    vm.runInNewContext(
      compile(name),
      {
        module,
        exports: module.exports,
        require: (name) => imports[name] || {},
        Zotero,
        console,
        Error,
        Map,
        Set,
      },
      { filename: name + ".ts" },
    );
    imports["./" + name] = module.exports;
  }
  const view = new imports["./LibraryScannerView"].LibraryScannerView();
  view.getActiveWorkflowTemplates = () => [];
  view.getScanTargetLabel = () => "test";
  view.syncConfigPanel = () => {};
  view.refreshItemStatusPills = () => {};
  view.prepareScanUI = () => {};
  view.updateUI = () => {};
  view.updateSelectedCount = () => {};
  view.showScanError = (error) => {
    view.lastError = error;
  };
  view.log = () => {};
  view.treeContainer = { scrollTop: 27 };
  return { view, Zotero };
}

test("opening a cached view and reporting refresh failure leave the DOM in place", async () => {
  const { view } = setup();
  const messages = [];
  view.hasScanResult = true;
  view.treeRoot = [collection(1, [item(1, true)])];
  view.totalUnprocessed = 1;
  const spinning = new Set();
  view.rescanButton = {
    disabled: false,
    querySelector: () => ({
      classList: {
        toggle: (name, enabled) =>
          enabled ? spinning.add(name) : spinning.delete(name),
      },
    }),
  };
  view.treeContainer.replaceChildren = () =>
    assert.fail("replaced cached tree");
  view.getDoc = () => ({});
  view.setInfo = (message) => messages.push(message);
  view.updateHeaderInfo = () => messages.push("reset-header");
  view.prepareScanUI = Object.getPrototypeOf(view).prepareScanUI;
  view.showScanError = Object.getPrototypeOf(view).showScanError;
  const pending = deferred();
  view.scanLibrary = () => pending.promise;
  const run = view.show();
  assert.equal(view.rescanButton.disabled, true);
  assert.equal(spinning.has("ai-about-spin"), true);
  assert.deepEqual(messages, []);
  assert.equal(view.totalUnprocessed, 1);
  assert.equal(view.treeRoot.length, 1);
  pending.reject(new Error("offline"));
  await run;
  assert.equal(view.rescanButton.disabled, false);
  assert.equal(spinning.has("ai-about-spin"), false);
  view.updateHeadingAndSummary(); // Applying template settings after a failed refresh
  assert.deepEqual(messages, ["library-scanner-refresh-failed"]);
  assert.equal(view.treeRoot[0].children[0].checked, true);
});

test("scan icon stops after success or hiding, and stays active for a newer scan", async () => {
  const { view } = setup();
  const spinning = new Set();
  view.rescanButton = {
    disabled: false,
    querySelector: () => ({
      classList: {
        toggle: (name, enabled) =>
          enabled ? spinning.add(name) : spinning.delete(name),
      },
    }),
  };
  view.prepareScanUI = Object.getPrototypeOf(view).prepareScanUI;
  view.hasScanResult = true;
  view.updateHeadingAndSummary = () => {};
  const first = deferred();
  const second = deferred();
  let count = 0;
  view.scanLibrary = () => (++count === 1 ? first.promise : second.promise);
  const a = view.runScan();
  const b = view.runScan();
  first.resolve({ tree: [], total: 0 });
  await a;
  assert.equal(view.rescanButton.disabled, true);
  assert.equal(spinning.has("ai-about-spin"), true);
  second.resolve({ tree: [], total: 0 });
  await b;
  assert.equal(view.rescanButton.disabled, false);
  assert.equal(spinning.has("ai-about-spin"), false);

  const third = deferred();
  view.scanLibrary = () => third.promise;
  const c = view.runScan();
  view.onHide();
  assert.equal(view.rescanButton.disabled, false);
  assert.equal(spinning.has("ai-about-spin"), false);
  third.resolve({ tree: [], total: 0 });
  await c;
});

test("refresh keeps the previous tree and merges interactions at publication", async () => {
  const { view } = setup();
  const old = collection(1, [item(1), item(2)]);
  view.treeRoot = [old];
  view.totalUnprocessed = 2;
  view.hasScanResult = true;
  const pending = deferred();
  view.scanLibrary = () => pending.promise;
  const run = view.runScan();
  assert.equal(view.treeRoot[0], old);
  assert.equal(view.scanResultIsFresh, false);
  old.children[1].checked = true;
  old.expanded = true;
  const next = collection(1, [item(2), item(3)]);
  pending.resolve({ tree: [next], total: 2 });
  await run;
  assert.equal(view.treeRoot[0], next);
  assert.equal(next.children[0].checked, true);
  assert.equal(next.children[1].checked, false);
  assert.equal(next.expanded, true);
  assert.equal(view.treeContainer.scrollTop, 27);
  assert.equal(view.scanResultIsFresh, true);
});

test("empty results are cached and failed or superseded scans cannot publish", async () => {
  const { view } = setup();
  view.scanLibrary = async () => ({ tree: [], total: 0 });
  await view.runScan();
  assert.equal(view.hasScanResult, true);
  const first = deferred(),
    second = deferred();
  let count = 0;
  view.scanLibrary = () => (++count === 1 ? first.promise : second.promise);
  const a = view.runScan(),
    b = view.runScan();
  second.reject(new Error("offline"));
  await b;
  first.resolve({ tree: [collection(1, [item(1)])], total: 1 });
  await a;
  assert.equal(view.treeRoot.length, 0);
  assert.equal(view.hasScanResult, true);
  assert.equal(view.scanResultIsFresh, false);
  assert.equal(view.lastError.message, "offline");
  view.scanLibrary = async () => ({
    tree: [collection(2, [item(2)])],
    total: 1,
  });
  await view.runScan();
  assert.equal(view.scanResultIsFresh, true);
});

test("hide and destroy invalidate pending scans", async () => {
  for (const action of ["onHide", "onDestroy"]) {
    const { view } = setup();
    const pending = deferred();
    view.scanLibrary = () => pending.promise;
    const run = view.runScan();
    view[action]();
    pending.resolve({ tree: [collection(1, [item(1)])], total: 1 });
    await run;
    assert.equal(view.treeRoot.length, 0);
    assert.equal(view.hasScanResult, false);
  }
});

test("collection invocation clears unrelated selection even with a search active", async () => {
  const { view } = setup();
  const a = collection(1, [item(1, true)]),
    b = collection(2, [item(2)]);
  view.treeRoot = [a, b];
  view.hasScanResult = true;
  view.searchQuery = "other";
  view.currentVisibleIds = new Set([a.id, a.children[0].id]);
  view.setPreselectedCollectionId(2);
  const pending = deferred();
  view.scanLibrary = () => pending.promise;
  const run = view.show();
  assert.equal(a.children[0].checked, false);
  assert.equal(b.children[0].checked, true);
  pending.resolve({
    tree: [collection(1, [item(1)]), collection(2, [item(2)])],
    total: 2,
  });
  await run;
  assert.equal(view.treeRoot[0].children[0].checked, false);
  assert.equal(view.treeRoot[1].children[0].checked, true);
});

test("collection refresh reconciles moved papers and edits made while scanning", async () => {
  const { view } = setup();
  const target = collection(1, [item(1), item(2)]);
  const other = collection(2, [item(3)]);
  view.treeRoot = [target, other];
  view.hasScanResult = true;
  view.setPreselectedCollectionId(1);
  const pending = deferred();
  view.scanLibrary = () => pending.promise;
  const run = view.show();
  view.toggleNodeSelection(target.children[1], false);
  view.toggleNodeSelection(other.children[0], true);
  const freshTarget = collection(1, [item(2), item(4)]);
  const freshOther = collection(2, [item(1), item(3)]);
  pending.resolve({ tree: [freshTarget, freshOther], total: 4 });
  await run;
  assert.deepEqual(
    freshTarget.children.map((n) => n.checked),
    [false, true],
  );
  assert.deepEqual(
    freshOther.children.map((n) => n.checked),
    [false, true],
  );
  assert.equal(freshTarget.indeterminate, true);
});

test("a newly preselected collection reveals its path under a collapsed parent", async () => {
  const { view } = setup();
  view.hasScanResult = true;
  view.treeRoot = [collection(1, [item(1)])];
  const target = collection(2, [item(2)]);
  const parent = collection(1, [item(1), target]);
  view.setPreselectedCollectionId(2);
  view.scanLibrary = async () => ({ tree: [parent], total: 2 });
  await view.show();
  assert.equal(parent.expanded, true);
  assert.equal(target.expanded, true);
  assert.equal(target.children[0].checked, true);
  assert.equal(parent.children[0].checked, false);
});

for (const method of [
  "getAsync",
  "loadDataTypes",
  "getCollections",
  "isRegularItem",
]) {
  test(`a failed ${method} read keeps cached selections until a successful refresh`, async () => {
    const { view, Zotero } = setup();
    const previous = collection(1, [item(1, true)]);
    view.hasScanResult = true;
    view.treeRoot = [previous];
    view.totalUnprocessed = 1;
    view.scanResultIsFresh = true;
    const paper = {
      id: 1,
      isRegularItem: () => true,
      getCollections: () => [],
    };
    Zotero.Libraries.getAll = () => [
      { libraryType: "user", libraryID: 1, name: "test" },
    ];
    Zotero.Collections = { getByLibrary: () => [] };
    Zotero.Items = {
      getAll: async () => [1],
      getAsync: async (ids) => (Array.isArray(ids) ? [paper] : paper),
      loadDataTypes: async () => {},
    };
    const target =
      method === "getAsync" || method === "loadDataTypes"
        ? Zotero.Items
        : paper;
    target[method] = () => {
      throw new Error("read failed");
    };
    await view.runScan();
    assert.equal(view.treeRoot[0], previous);
    assert.equal(view.treeRoot[0].children[0].checked, true);
    assert.equal(view.scanResultIsFresh, false);
    assert.equal(view.lastError.message, "read failed");
    Zotero.Items.getAsync = async (ids) => (Array.isArray(ids) ? [] : false);
    Zotero.Items.loadDataTypes = async () => {};
    await view.runScan();
    assert.equal(view.treeRoot.length, 0);
    assert.equal(view.totalUnprocessed, 0);
    assert.equal(view.scanResultIsFresh, true);
  });
}

test("a library read failure rejects the whole scan", async () => {
  const { view, Zotero } = setup();
  Zotero.Libraries.getAll = () => [
    { libraryType: "user", libraryID: 1, name: "test" },
  ];
  Zotero.Collections = { getByLibrary: () => [] };
  Zotero.Items = {
    getAll: async () => {
      throw new Error("library unavailable");
    },
  };
  view.setInfo = () => {};
  await assert.rejects(
    view.scanLibrary(view.activeScanId),
    /library unavailable/,
  );
});

test("stale selections cannot be enqueued while refreshing or after failure", async () => {
  const { view } = setup();
  view.treeRoot = [collection(1, [item(1, true)])];
  view.scanResultIsFresh = false;
  view.collectSelectedItems = () => {
    throw new Error("stale selection was read");
  };
  await view.handleConfirm();
});

test("scan loads regular papers and builds nested, shared and unfiled nodes", async () => {
  const { view, Zotero } = setup();
  view.setInfo = () => {};
  Zotero.Libraries.getAll = () => [
    { libraryType: "user", libraryID: 9, name: "Library" },
    { libraryType: "feed", libraryID: 10 },
  ];
  const folder = (id, parentID, ids) => ({
    id,
    parentID,
    name: "Folder " + id,
    getChildItems: () => ids,
  });
  const root = folder(10, null, [1, 3]);
  const child = folder(11, 10, [1]);
  const empty = folder(12, null, [4]);
  Zotero.Collections = {
    getByLibrary: () => [root, child, empty],
    getByParent: (id) => (id === 10 ? [child] : []),
  };
  const loaded = [],
    libraries = [];
  let loadedDataTypes = null;
  const makeItem = (id) => ({
    id,
    isRegularItem: () => id !== 3,
    parentItemID: id === 4 ? 1 : null,
    getCollections: () => (id === 1 ? [10, 11] : []),
    getDisplayTitle: () => (id === 1 ? "A\u0000B" : ""),
    getField: () => "Fallback",
    getNotes: () => [7],
  });
  Zotero.Items = {
    getAll: async (id) => {
      libraries.push(id);
      return [1, 2, 3, 4];
    },
    getAsync: async (ids) =>
      Array.isArray(ids) ? ids.map(makeItem) : makeItem(ids),
    loadDataTypes: async (items, dataTypes) => {
      loadedDataTypes = dataTypes;
      loaded.push(...items.map((entry) => entry.id));
    },
    get: () => ({ isNote: () => true, getNote: () => "note" }),
  };
  await view.runScan();
  assert.ifError(view.lastError);
  assert.deepEqual(libraries, [9]);
  assert.deepEqual(loaded, [1, 2]);
  assert.deepEqual(
    [...loadedDataTypes],
    ["creators", "tags", "itemData", "childItems", "collections"],
  );
  assert.equal(view.totalUnprocessed, 2);
  const [library] = view.treeRoot;
  assert.deepEqual(
    Array.from(library.children, (n) => n.id),
    ["col-10", "unfiled-9"],
  );
  const [parent, unfiled] = library.children;
  const [nested, copy] = parent.children;
  assert.equal(nested.parentNode, parent);
  assert.equal(nested.children[0].parentNode, nested);
  assert.equal(nested.children[0].item, copy.item);
  assert.notEqual(nested.children[0], copy);
  assert.equal(copy.name, "A B");
  assert.deepEqual([...copy.completedTemplateIds], ["note"]);
  assert.deepEqual([...copy.skippedTemplateIds], ["skip"]);
  assert.deepEqual([...copy.pendingTemplateIds], ["pending"]);
  const pill = view.computeItemStatusPill(
    copy.completedTemplateIds,
    copy.skippedTemplateIds,
    copy.pendingTemplateIds,
    [{ id: "pending", name: "Dynamic" }],
  );
  assert.equal(pill.label, "batch-run-status-pending");
  assert.equal(unfiled.children[0].name, "Fallback");
  assert.equal(unfiled.children[0].parentNode, unfiled);
});

function renderFixture() {
  const { view } = setup();
  const doc = {
    createDocumentFragment: () => doc.createElementNS(null, "fragment"),
    createElementNS() {
      const children = [],
        listeners = new Map(),
        attributes = new Map();
      const element = {
        children,
        style: { setProperty() {} },
        className: "",
        classList: {
          contains: (name) => element.className.split(" ").includes(name),
          toggle(name, value) {
            const classes = new Set(element.className.split(" "));
            if (value) classes.add(name);
            else classes.delete(name);
            element.className = [...classes].join(" ");
          },
        },
        setAttribute: (key, value) => attributes.set(key, value),
        getAttribute: (key) => attributes.get(key),
        appendChild: (child) => children.push(child),
        replaceChildren: (...nodes) =>
          children.splice(0, children.length, ...nodes),
        addEventListener: (name, handler) => listeners.set(name, handler),
        fire: (name) =>
          listeners.get(name)({ target: element, stopPropagation() {} }),
      };
      return element;
    },
  };
  view.getDoc = () => doc;
  view.treeContainer = doc.createElementNS(null, "div");
  const first = collection(1, [item(1)]);
  const second = collection(2, [item(1), item(2)], true);
  view.treeRoot = [first, second];
  view.totalUnprocessed = 2;
  view.updateSelectedCount = () => {
    view.selectedCount = view.countSelectedItems(view.treeRoot);
  };
  view.renderTreeView();
  return { view, first, second };
}

test("checking a collapsed folder syncs duplicates and lazy rows without expanding", () => {
  const { view, first, second } = renderFixture();
  first.checkboxElement.checked = true;
  first.checkboxElement.fire("change");
  assert.equal(first.expanded, false);
  assert.equal(first.children[0].rowElement, undefined);
  assert.equal(second.checkboxElement.indeterminate, true);
  assert.equal(second.children[0].checkboxElement.checked, true);
  assert.ok(second.children[0].rowElement.classList.contains("is-selected"));
  assert.equal(view.selectedCount, 1);

  first.rowElement.fire("click");
  assert.equal(first.expandButtonElement.getAttribute("aria-expanded"), "true");
  assert.equal(first.children[0].checkboxElement.checked, true);
  assert.ok(first.children[0].rowElement.classList.contains("is-selected"));
  first.children[0].rowElement.fire("click");
  assert.equal(second.children[0].checkboxElement.checked, false);
  assert.equal(second.checkboxElement.indeterminate, false);
  assert.equal(view.selectedCount, 0);
});

test("search renders only matches and keeps filtered expansion and selection scoped", () => {
  const { view, first, second } = renderFixture();
  view.searchQuery = "item 1";
  view.renderTreeView();
  assert.equal(first.expanded, false);
  assert.equal(first.expandButtonElement.getAttribute("aria-expanded"), "true");
  assert.equal(second.children[1].rowElement, undefined);
  second.checkboxElement.checked = true;
  second.checkboxElement.fire("change");
  assert.equal(first.children[0].checkboxElement.checked, true);
  assert.equal(second.children[1].checked, false);
  second.expandButtonElement.fire("click");
  assert.equal(
    second.expandButtonElement.getAttribute("aria-expanded"),
    "false",
  );
  assert.equal(second.expanded, true);
  view.searchQuery = "";
  view.renderTreeView();
  assert.equal(first.children[0].rowElement, undefined);
  assert.equal(second.children[1].checkboxElement.checked, false);
  assert.equal(second.checkboxElement.indeterminate, true);
});

function createScanModule(customImports = {}) {
  const Zotero = {
    Libraries: { getAll: () => [] },
    Collections: { getByLibrary: () => [], getByParent: () => [] },
    Items: {
      getAll: async () => [],
      getAsync: async () => [],
      loadDataTypes: async () => {},
    },
    ItemFields: { getID: (name) => (name === "title" ? 1 : 0) },
    Attachments: { LINK_MODE_IMPORTED_FILE: 0 },
    DB: { queryAsync: async () => [] },
    Promise: { delay: async () => {} },
  };
  const imports = {
    "../templates/templateRenderer": { formatIsoDate: () => "2027-01-02" },
    "../templates/templateContext": { buildItemContext: () => ({}) },
    "../templates/templateMarkdownWriter": {
      extractAttachmentFileNameFromPath: (path, title = "") => {
        const match = String(path ?? "").match(
          /^(?:attachments|storage):(.*)$/s,
        );
        if (match) {
          const name = (match[1].split("/").pop() || "").trim();
          if (name) return name;
        }
        return String(title ?? "").trim();
      },
      isMarkdownAttachmentFile: (fileName, contentType) =>
        /\.md$/i.test(fileName) ||
        String(contentType ?? "").toLowerCase() === "text/markdown",
      getTemplateWriteMarkdownActions: (template) =>
        [
          ...(template.steps || []).flatMap((step) => step.actions || []),
          ...(template.finalActions || []),
        ].filter((action) => action?.type === "writeMarkdown"),
    },
    "../templates/templateRunPolicy": {
      needsNotes: () => false,
      inspectTemplateRun: async () => ({
        complete: false,
        shouldSkip: false,
        decisionPending: false,
      }),
    },
    "../../utils/locale": { getString: (key) => key },
    ...customImports,
  };
  for (const name of ["LibraryText", "LibraryScan"]) {
    const module = { exports: {} };
    vm.runInNewContext(
      compile(name),
      {
        module,
        exports: module.exports,
        require: (id) => imports[id] || {},
        Zotero,
        console,
        Date,
        Error,
        Map,
        Set,
      },
      { filename: name + ".ts" },
    );
    imports["./" + name] = module.exports;
  }
  return { LibraryScan: imports["./LibraryScan"].LibraryScan, Zotero };
}

test("scan bulk-loads 1,579 items and notes without N+1 DB round-trips", async () => {
  const inspectCalls = [];
  const { LibraryScan, Zotero } = createScanModule({
    "../templates/templateRunPolicy": {
      needsNotes: () => true,
      inspectTemplateRun: async (
        template,
        item,
        _context,
        _force,
        notes,
        _collectionCache,
        options,
      ) => {
        inspectCalls.push({
          templateId: template.id,
          itemId: item.id,
          noteIds: notes.map((n) => n.id),
          noteTags: notes.map((n) => n.tags.map((t) => t.tag)),
          hasCache: options?.noteInspectionCache instanceof Map,
          hasLocalCache: options?.markdown?.localFileExistsCache instanceof Map,
          attachments: options?.markdown?.attachments,
        });
        return { complete: false, shouldSkip: false, decisionPending: false };
      },
    },
  });

  const totalItems = 1579;
  const allIds = Array.from({ length: totalItems }, (_, i) => i + 1);
  const itemsById = new Map(
    allIds.map((id) => [
      id,
      {
        id,
        isRegularItem: () => true,
        isTopLevelItem: () => true,
        getCollections: () => [],
        getDisplayTitle: () => `Paper ${id}`,
      },
    ]),
  );

  const getAsyncBatchSizes = [];
  const loadDataTypesCalls = [];
  const dbQueries = [];
  let yieldCount = 0;

  Zotero.Libraries.getAll = () => [
    { libraryType: "user", libraryID: 1, name: "My Library" },
  ];
  Zotero.Items = {
    getAll: async () => allIds,
    getAsync: async (ids) => {
      assert.equal(Array.isArray(ids), true, "expected batched getAsync(ids)");
      getAsyncBatchSizes.push(ids.length);
      return ids.map((id) => itemsById.get(id));
    },
    loadDataTypes: async (items, dataTypes) => {
      loadDataTypesCalls.push({ count: items.length, dataTypes });
    },
  };
  Zotero.DB.queryAsync = async (sql, params) => {
    dbQueries.push({ sql, params });
    if (sql.includes("FROM itemTags IT")) {
      return [
        { itemID: 10001, tag: "AI-Template:t1" },
        { itemID: 10001, tag: "AI-Incomplete" },
      ];
    }
    if (sql.includes("FROM itemNotes N")) {
      return [
        {
          parentItemID: 1,
          itemID: 10001,
          note: "<h1>S</h1><p>Body</p>",
          dateModified: "2027-01-01 00:00:00",
        },
        // Duplicate row for same noteID should be deduplicated
        {
          parentItemID: 1,
          itemID: 10001,
          note: "<h1>S</h1><p>Body</p>",
          dateModified: "2027-01-01 00:00:00",
        },
        // Note belonging to non-candidate parent should be ignored
        {
          parentItemID: 99999,
          itemID: 10002,
          note: "ignored",
          dateModified: "2027-01-01 00:00:00",
        },
      ];
    }
    assert.fail(`Unexpected SQL query: ${sql}`);
  };

  const templates = Array.from({ length: 6 }, (_, i) => ({
    id: `t${i + 1}`,
    finalActions: [],
    steps: [],
  }));
  const host = {
    hasScanResult: () => false,
    isCurrentScan: () => true,
    log: () => {},
    setInfo: () => {},
    yieldToUI: async () => {
      yieldCount++;
    },
  };

  const result = await new LibraryScan(host, templates).run(1);
  assert.equal(result.total, totalItems);
  // 1,579 items in batches of 500 -> 4 getAsync calls & 4 loadDataTypes calls
  assert.deepEqual(getAsyncBatchSizes, [500, 500, 500, 79]);
  assert.deepEqual(
    loadDataTypesCalls.map((c) => c.count),
    [500, 500, 500, 79],
  );
  assert.deepEqual(Array.from(loadDataTypesCalls[0].dataTypes), [
    "creators",
    "tags",
    "itemData",
    "childItems",
    "collections",
  ]);
  // 2 SQL queries total for notes (no markdown attachment SQL when unused)
  assert.equal(dbQueries.length, 2);
  assert.equal(inspectCalls.length, totalItems * templates.length);
  const firstCall = inspectCalls[0];
  assert.deepEqual([...firstCall.noteIds], [10001]);
  assert.deepEqual(
    Array.from(firstCall.noteTags, (tags) => [...tags]),
    [["AI-Template:t1", "AI-Incomplete"]],
  );
  assert.equal(firstCall.hasCache, true);
  assert.equal(firstCall.hasLocalCache, true);
  assert.equal(firstCall.attachments, undefined);
  assert.ok(
    yieldCount >= 4 && yieldCount < 50,
    `unexpected yields: ${yieldCount}`,
  );
});

test("scan preloads markdown attachments via bulk SQL only when needed", async () => {
  const seenByItem = new Map();
  const { LibraryScan, Zotero } = createScanModule({
    "../templates/templateRunPolicy": {
      needsNotes: () => false,
      inspectTemplateRun: async (
        _template,
        item,
        _context,
        _force,
        _notes,
        _collectionCache,
        options,
      ) => {
        seenByItem.set(item.id, options?.markdown?.attachments);
        return { complete: false, shouldSkip: false, decisionPending: false };
      },
    },
  });

  const paper1 = {
    id: 1,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getCollections: () => [],
    getDisplayTitle: () => "Paper 1",
  };
  const paper2 = {
    id: 2,
    isRegularItem: () => true,
    isTopLevelItem: () => true,
    getCollections: () => [],
    getDisplayTitle: () => "Paper 2",
  };
  const queries = [];

  Zotero.Libraries.getAll = () => [
    { libraryType: "user", libraryID: 1, name: "Lib" },
  ];
  Zotero.Items = {
    getAll: async () => [1, 2, 999],
    getAsync: async () => [paper1, paper2],
    loadDataTypes: async (items) => {
      // Simulate item 2 turning out non-regular after loading itemData
      assert.equal(items.length, 2);
    },
  };
  Zotero.DB.queryAsync = async (sql, params) => {
    queries.push({ sql, params });
    if (sql.includes("FROM itemAttachments A")) {
      return [
        {
          parentItemID: 1,
          itemID: 501,
          contentType: "text/markdown",
          path: "storage:summary.md",
          title: "Summary",
        },
        {
          parentItemID: 1,
          itemID: 502,
          contentType: "application/pdf",
          path: "storage:paper.pdf",
          title: "fake.md",
        },
      ];
    }
    if (sql.includes("WHERE IT.itemID IN")) {
      return [{ itemID: 501, tag: "AI-Template:md-tpl" }];
    }
    return [];
  };

  const templates = [
    {
      id: "md-tpl",
      steps: [],
      finalActions: [
        {
          type: "writeMarkdown",
          destination: "attachment",
          fileNameTemplate: "summary.md",
          contentSource: "merged",
          writeMode: "overwrite",
        },
      ],
    },
  ];
  const host = {
    hasScanResult: () => false,
    isCurrentScan: () => true,
    log: () => {},
    setInfo: () => {},
    yieldToUI: async () => {},
  };

  const result = await new LibraryScan(host, templates).run(1);
  assert.equal(result.total, 2);
  assert.equal(queries.length, 2);
  assert.deepEqual([...queries[0].params], [1, 1, 0]);
  assert.deepEqual([...queries[1].params], [501]);
  assert.deepEqual(JSON.parse(JSON.stringify(seenByItem.get(1))), [
    {
      id: 501,
      fileName: "summary.md",
      contentType: "text/markdown",
      tags: [{ tag: "AI-Template:md-tpl" }],
    },
  ]);
  assert.deepEqual([...seenByItem.get(2)], []);
});

test("scan rejects cleanly when bulk DB note query fails", async () => {
  const { LibraryScan, Zotero } = createScanModule({
    "../templates/templateRunPolicy": {
      needsNotes: () => true,
      inspectTemplateRun: async () => ({
        complete: false,
        shouldSkip: false,
        decisionPending: false,
      }),
    },
  });

  Zotero.Libraries.getAll = () => [
    { libraryType: "user", libraryID: 1, name: "Lib" },
  ];
  Zotero.Items = {
    getAll: async () => [1],
    getAsync: async () => [
      {
        id: 1,
        isRegularItem: () => true,
        isTopLevelItem: () => true,
        getCollections: () => [],
        getDisplayTitle: () => "Paper 1",
      },
    ],
    loadDataTypes: async () => {},
  };
  Zotero.DB.queryAsync = async () => {
    throw new Error("db locked");
  };
  const host = {
    hasScanResult: () => false,
    isCurrentScan: () => true,
    log: () => {},
    setInfo: () => {},
    yieldToUI: async () => {},
  };

  await assert.rejects(
    new LibraryScan(host, [{ id: "t1", steps: [], finalActions: [] }]).run(1),
    /db locked/,
  );
});
