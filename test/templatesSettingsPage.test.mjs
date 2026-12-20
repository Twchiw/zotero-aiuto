import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { URL } from "node:url";
import vm from "node:vm";
import { transformSync } from "esbuild";

const {
  CustomEvent,
  Event,
  EventTarget,
  clearInterval,
  clearTimeout,
  setInterval,
  setTimeout,
} = globalThis;

function createDomFixture() {
  const createElement = (tag) => {
    const attrs = new Map();
    const children = [];
    const classes = new Set();
    let textContentValue = "";
    const element = new EventTarget();
    Object.assign(element, {
      tag,
      style: { setProperty() {} },
      childNodes: children,
      parentNode: null,
      ownerDocument: null,
      isConnected: true,
      hidden: false,
      disabled: false,
      value: "",
      checked: false,
      scrollTop: 0,
      classList: {
        add: (...names) => names.forEach((n) => n && classes.add(n)),
        remove: (...names) => names.forEach((n) => classes.delete(n)),
        toggle: (name, force) => {
          const on = force === undefined ? !classes.has(name) : Boolean(force);
          if (on) classes.add(name);
          else classes.delete(name);
          return on;
        },
        contains: (name) => classes.has(name),
      },
      appendChild(child) {
        if (!child) return child;
        child.parentNode = element;
        children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentNode = element;
        const idx = children.indexOf(ref);
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        return child;
      },
      replaceChild(nextChild, oldChild) {
        const idx = children.indexOf(oldChild);
        if (idx >= 0) {
          nextChild.parentNode = element;
          children[idx] = nextChild;
        }
        return oldChild;
      },
      removeChild(child) {
        const idx = children.indexOf(child);
        if (idx >= 0) children.splice(idx, 1);
        child.parentNode = null;
        return child;
      },
      append(...nodes) {
        for (const node of nodes) {
          if (node) element.appendChild(node);
        }
      },
      remove() {
        element.parentNode?.removeChild(element);
      },
      contains(target) {
        if (target === element) return true;
        return children.some((c) => c.contains?.(target));
      },
      focus() {},
      scrollIntoView() {},
      click() {
        this.dispatchEvent(new Event("click", { bubbles: true }));
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      querySelector(selector) {
        return element.querySelectorAll(selector)[0] || null;
      },
      querySelectorAll(selector) {
        const parts = selector.trim().split(/\s+/);
        if (parts.length > 1) {
          const roots = element.querySelectorAll(parts[0]);
          const rest = parts.slice(1).join(" ");
          return roots.flatMap((r) => r.querySelectorAll(rest));
        }
        const hits = [];
        const walk = (node) => {
          for (const child of node.childNodes || []) {
            if (matchesSelector(child, parts[0])) hits.push(child);
            walk(child);
          }
        };
        walk(element);
        return hits;
      },
    });
    Object.defineProperties(element, {
      children: { get: () => children },
      firstChild: { get: () => children[0] || null },
      className: {
        get: () => [...classes].join(" "),
        set: (val) => {
          classes.clear();
          for (const token of String(val || "").split(/\s+/)) {
            if (token) classes.add(token);
          }
        },
      },
      textContent: {
        get: () => textContentValue,
        set: (val) => {
          textContentValue = String(val ?? "");
          children.length = 0;
        },
      },
      innerHTML: {
        get: () => "",
        set: (val) => {
          if (val === "") {
            children.length = 0;
            textContentValue = "";
          }
        },
      },
    });
    return element;
  };

  const matchesSelector = (node, selector) => {
    if (selector.startsWith("#")) return node.id === selector.slice(1);
    if (selector.startsWith(".")) {
      return node.classList?.contains(selector.slice(1));
    }
    return node.tag === selector;
  };

  const head = createElement("head");
  const body = createElement("body");
  const documentElement = createElement("html");
  const document = {
    head,
    body,
    documentElement,
    defaultView: null,
    activeElement: null,
    createElement(tag) {
      const el = createElement(tag);
      el.ownerDocument = document;
      return el;
    },
    createElementNS(_, tag) {
      const el = createElement(tag);
      el.ownerDocument = document;
      return el;
    },
    getElementById(id) {
      return body.querySelector(`#${id}`) || head.querySelector(`#${id}`);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  head.ownerDocument = document;
  body.ownerDocument = document;
  documentElement.ownerDocument = document;
  return { document, body };
}

function loadPageModule() {
  const { document, body } = createDomFixture();
  const loggedErrors = [];
  const globals = {
    Zotero: {
      locale: "zh-CN",
      Libraries: { userLibraryID: 1 },
      getMainWindow: () => ({ document }),
      Utilities: { Internal: { copyTextToClipboard() {} } },
    },
    Services: {
      prefs: {
        getBoolPref: () => false,
      },
    },
    ztoolkit: {
      log: (...args) => loggedErrors.push(args),
      ProgressWindow: class {
        createLine() {
          return this;
        }
        show() {}
      },
    },
    Event,
    CustomEvent,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  const context = vm.createContext(globals);
  const cache = new Map();

  const packageJson = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );

  const builtinTemplates = [
    {
      id: "builtin-summary",
      name: "论文单轮总结",
      description: "单轮总结",
      enabled: true,
      builtin: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: true, logic: "OR", conditions: [] },
      steps: [
        {
          id: "summary",
          name: "论文单轮总结",
          mode: "single",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[总结] {{title}}",
          noteTags: ["AI-Template:builtin-summary"],
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
      registerStatusColumn: true,
    },
    {
      id: "builtin-deep-read",
      name: "论文逐章精读",
      description: "逐章精读",
      enabled: true,
      builtin: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      skipRules: { enabled: true, logic: "OR", conditions: [] },
      steps: [
        {
          id: "chapter_reading",
          name: "逐章精读",
          mode: "chapter_loop",
          sectionTitleTemplate: "### {{chapter_index}}. {{title_zh}}",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}",
          chapterConfig: {
            planningPrompt: "plan {{title}}",
            maxChapters: 12,
            contextPolicy: "last_round",
          },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          noteTags: ["AI-Template:builtin-deep-read"],
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
      registerStatusColumn: true,
    },
  ];

  const loadTs = (relPath) => {
    if (cache.has(relPath)) return cache.get(relPath);
    const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
    const { code } = transformSync(source, {
      loader: "ts",
      format: "cjs",
      target: "es2022",
    });
    const module = { exports: {} };
    cache.set(relPath, module.exports);

    const resolveRequire = (specifier) => {
      if (specifier.endsWith("package.json")) return packageJson;
      if (specifier.endsWith("/utils/locale")) {
        return { getString: (key) => key };
      }
      if (specifier.endsWith("/utils/prefs")) {
        return { getPref: () => undefined, setPref: () => {} };
      }
      if (specifier.endsWith("/llmEndpointManager")) {
        return { LLMEndpointManager: { getEndpoints: () => [] } };
      }
      if (specifier.endsWith("/libraryStatusColumn")) {
        return { syncTemplateStatusColumns: () => {} };
      }
      if (specifier.endsWith("/zoteroItemTaxonomy")) {
        return { listLibraryCollections: () => [] };
      }
      if (specifier.endsWith("/templates/builtinTemplates")) {
        return {
          cloneProcessingTemplate: (t) => JSON.parse(JSON.stringify(t)),
          getBuiltinProcessingTemplateById: (id) =>
            builtinTemplates.find((t) => t.id === id) || null,
        };
      }
      if (specifier.endsWith("/templates/templateStore")) {
        return {
          TemplateStore: {
            listTemplates: () =>
              builtinTemplates.map((t) => JSON.parse(JSON.stringify(t))),
            saveTemplate: (t) => JSON.parse(JSON.stringify(t)),
            exportTemplate: (id) => JSON.stringify({ id }),
            exportAllTemplates: () => JSON.stringify(builtinTemplates),
          },
          exportTemplateJson: (t) => JSON.stringify(t),
        };
      }
      if (specifier.endsWith("/templates/types")) {
        return {
          getTemplateNoteTag: (id) => `AI-Template:${id}`,
          PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA: "collection",
          PROCESSING_TEMPLATE_EXPORT_SCHEMA: "single",
        };
      }
      if (specifier === "./icons")
        return loadTs("../src/modules/views/ui/icons.ts");
      if (specifier === "./theme")
        return loadTs("../src/modules/views/ui/theme.ts");
      if (specifier === "../ui/icons")
        return loadTs("../src/modules/views/ui/icons.ts");
      if (specifier === "../ui/theme")
        return loadTs("../src/modules/views/ui/theme.ts");
      if (specifier === "../ui/components") {
        return loadTs("../src/modules/views/ui/components.ts");
      }
      throw new Error(`Unexpected require: ${specifier} from ${relPath}`);
    };

    const fn = vm.runInContext(
      `(function(exports, require, module){${code}})`,
      context,
      { filename: relPath },
    );
    fn(module.exports, resolveRequire, module);
    cache.set(relPath, module.exports);
    return module.exports;
  };

  const { TemplatesSettingsPage } = loadTs(
    "../src/modules/views/settings/TemplatesSettingsPage.ts",
  );
  return { TemplatesSettingsPage, document, body, loggedErrors };
}

test("TemplatesSettingsPage renders all tabs and switches templates without false dirty state or blank screen", async () => {
  const { TemplatesSettingsPage, document, body, loggedErrors } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();

  // 1. Freshly opened built-in template MUST NOT be marked dirty
  assert.equal(page.isDirty(), false);
  assert.equal(await page.canLeave(), true);
  assert.ok(container.querySelector(".ai-tpl-page"));
  assert.ok(container.querySelector(".ai-tpl-switcher"));

  // 2. Switching to the "steps" tab (步骤流水线) must render step cards without TDZ error or mutating draft
  const segButtons = container.querySelectorAll(".ai-segmented__item");
  assert.equal(segButtons.length, 3);
  segButtons[1].click(); // "steps"

  assert.equal(
    loggedErrors.length,
    0,
    `Unexpected errors: ${JSON.stringify(loggedErrors)}`,
  );
  assert.equal(page.isDirty(), false);
  const stepCards = container.querySelectorAll(".ai-tpl-step-card");
  assert.equal(stepCards.length, 1);

  // 3. Switching template while on "steps" tab must NOT prompt and must NOT leave page blank
  const switcherOptions = container.querySelectorAll(
    "#setting-tpl-switcher .ai-select__option",
  );
  assert.equal(switcherOptions.length, 2);
  switcherOptions[1].click(); // switch to "论文逐章精读"
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(
    loggedErrors.length,
    0,
    `Unexpected errors: ${JSON.stringify(loggedErrors)}`,
  );
  assert.equal(body.querySelector(".ai-modal-backdrop"), null); // no false unsaved modal!
  assert.equal(page.isDirty(), false);
  assert.ok(container.querySelector(".ai-tpl-page"));
  assert.equal(container.querySelectorAll(".ai-tpl-step-card").length, 1);
  assert.ok(container.querySelector(".ai-tpl-step-chapter-box"));

  // 4. Switching to "actions" tab also remains clean and renders actions
  const segButtonsAfter = container.querySelectorAll(".ai-segmented__item");
  segButtonsAfter[2].click(); // "actions"
  assert.equal(page.isDirty(), false);
  assert.equal(container.querySelectorAll(".ai-tpl-action-card").length, 1);

  // 5. Adding a step action when step.actions was initially undefined attaches it and marks dirty
  segButtonsAfter[1].click(); // back to "steps"
  const addStepActionBtns = container.querySelectorAll(
    ".ai-tpl-step-card .ai-tpl-add-bar .ai-btn",
  );
  assert.ok(addStepActionBtns.length >= 1);
  addStepActionBtns[0].click();
  assert.equal(page.isDirty(), true);
  assert.equal(
    container.querySelectorAll(".ai-tpl-step-card .ai-tpl-action-card").length,
    1,
  );

  // 6. Switching writeNote contentSource to "step" initializes action.stepId immediately
  segButtonsAfter[2].click(); // "actions"
  const srcOptions = container.querySelectorAll(
    "#setting-act-note-src-final-0 .ai-select__option",
  );
  assert.equal(srcOptions.length, 2);
  srcOptions[1].click(); // "step"
  assert.equal(page.isDirty(), true);
  assert.equal(page.draft.finalActions[0].contentSource, "step");
  assert.equal(page.draft.finalActions[0].stepId, "chapter_reading");

  // 7. Editing a field on basics tab also keeps draft dirty
  segButtonsAfter[0].click(); // "basics"
  const nameInput = container.querySelector("#setting-tpl-name");
  assert.ok(nameInput);
  nameInput.value = "论文逐章精读（已修改）";
  nameInput.dispatchEvent(new Event("input"));
  assert.equal(page.isDirty(), true);
});
