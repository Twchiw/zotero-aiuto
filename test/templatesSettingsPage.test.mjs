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
      selectionStart: 0,
      selectionEnd: 0,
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
      replaceChildren(...nodes) {
        while (children.length) element.removeChild(children[0]);
        element.append(...nodes);
      },
      removeAttribute(name) {
        attrs.delete(name);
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
      closest() {
        return null;
      },
      getBoundingClientRect() {
        return {
          left: 100,
          top: 100,
          right: 200,
          bottom: 130,
          width: 100,
          height: 30,
        };
      },
      focus() {},
      select() {},
      setSelectionRange(start, end) {
        element.selectionStart = start;
        element.selectionEnd = end;
      },
      scrollIntoView() {},
      click() {
        this.dispatchEvent(new Event("click", { bubbles: true }));
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
        if (name === "id") element.id = String(value);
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
    const attrMatch = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
    if (attrMatch) {
      const val = node.getAttribute?.(attrMatch[1]);
      if (attrMatch[2] === undefined) return val !== null;
      return val === attrMatch[2];
    }
    if (selector.startsWith("#")) return node.id === selector.slice(1);
    if (selector.startsWith(".")) {
      return node.classList?.contains(selector.slice(1));
    }
    return node.tag === selector;
  };

  const docTarget = new EventTarget();
  const head = createElement("head");
  const body = createElement("body");
  const documentElement = createElement("html");
  const win = new EventTarget();
  Object.assign(win, {
    innerWidth: 1200,
    innerHeight: 860,
    CustomEvent,
    Event,
    getComputedStyle: () => ({ overflowY: "visible" }),
  });

  const document = Object.assign(docTarget, {
    head,
    body,
    documentElement,
    defaultView: win,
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
  });
  head.ownerDocument = document;
  body.ownerDocument = document;
  documentElement.ownerDocument = document;
  return { document, body };
}

function loadPageModule(options = {}) {
  const { document, body } = createDomFixture();
  const loggedErrors = [];
  const savedTemplates = [];
  const extraKeyScanCalls = [];
  const clearedExtraCacheLibs = [];
  const prefs = new Map([
    ["outputLanguage", "简体中文"],
    ["temperature", "0.7"],
    ["topP", "1.0"],
    ["maxTokens", "8192"],
  ]);

  const standardFieldOptions = [
    { name: "title", label: "标题", shortVariable: "title" },
    { name: "shortTitle", label: "短标题", shortVariable: "shortTitle" },
    { name: "abstractNote", label: "摘要", shortVariable: "abstract" },
    {
      name: "publicationTitle",
      label: "刊物",
      shortVariable: "publicationTitle",
    },
    { name: "DOI", label: "DOI", shortVariable: "doi" },
    { name: "publisher", label: "出版社" },
    { name: "archive", label: "档案馆" },
    { name: "date", label: "日期" },
  ];
  const shortVariableMap = {
    title: "title",
    shortTitle: "shortTitle",
    publicationTitle: "publicationTitle",
    abstractNote: "abstract",
    DOI: "doi",
  };
  let libraryExtraKeys = options.libraryExtraKeys || [
    { key: "Summary", count: 12 },
    { key: "Method", count: 8 },
    { key: "Citation Key", count: 5 },
  ];
  let listLibraryExtraKeysImpl = options.listLibraryExtraKeysImpl || null;

  const templatesStore = [
    {
      id: "builtin-summary",
      name: "AI 总结",
      description: "快速提炼研究背景、核心方法、实验结论与局限",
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
      runStrategy: "custom",
      skipRules: {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[总结] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      steps: [
        {
          id: "summary",
          name: "AI 总结",
          mode: "single",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "请阅读《{{title}}》",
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
      name: "AI 精读",
      description: "先拆解章节结构，再按章并发精读并支持断点续跑",
      enabled: true,
      builtin: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "[总结] {{title}}",
          matchMode: "template",
          maxChars: 12000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: true,
      },
      runStrategy: "custom",
      skipRules: {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[精读] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      steps: [
        {
          id: "plan",
          name: "章节结构规划",
          mode: "single",
          sectionTitleTemplate: "## 章节结构",
          includeInMergedOutput: true,
          promptTemplate: "规划《{{title}}》章节",
        },
        {
          id: "chapter_reading",
          name: "逐章拆解精读",
          mode: "chapter_loop",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate:
            "精读《{{title}}》的「{{chapter_title_zh}}（{{chapter_title_en}}）」",
          chapterConfig: {
            planningPreference: "",
            chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
            maxChapters: 12,
            contextPolicy: "none",
            concurrency: 3,
            confirmChaptersBeforeRun: false,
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
    {
      id: "builtin-metadata-extract",
      name: "元数据提取",
      description: "提取简称、核心总结与研究方法并写入字段/Extra",
      enabled: true,
      builtin: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: ["shortTitle"],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      runStrategy: "custom",
      skipRules: {
        enabled: false,
        logic: "OR",
        conditions: [],
      },
      steps: [
        {
          id: "extract_metadata",
          name: "元数据与方法提取",
          mode: "single",
          sectionTitleTemplate: "",
          includeInMergedOutput: true,
          promptTemplate: "提取《{{title}}》的简称与方法",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          mode: "json",
          sourceStepId: "extract_metadata",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
          contentSource: "step",
          stepId: "extract_metadata",
          mappings: [
            {
              jsonKey: "shortTitle",
              targetType: "standardField",
              fieldName: "shortTitle",
              writeMode: "overwrite",
            },
            {
              jsonKey: "Summary",
              targetType: "extraKey",
              fieldName: "Summary",
              writeMode: "overwrite",
            },
            {
              jsonKey: "Method",
              targetType: "extraKey",
              fieldName: "Method",
              writeMode: "overwrite",
            },
          ],
        },
      ],
      registerStatusColumn: false,
    },
  ];

  const endpoints = [
    {
      id: "ep-deepseek",
      name: "DeepSeek",
      providerType: "openai-compat",
      model: "deepseek-chat",
      reasoningEffort: "minimal",
      enabled: true,
    },
    {
      id: "ep-openai",
      name: "OpenAI Responses",
      providerType: "openai-responses",
      model: "gpt-4.1",
      reasoningEffort: "high",
      enabled: true,
    },
  ];

  const clone = (v) => JSON.parse(JSON.stringify(v));

  const globals = {
    Zotero: {
      locale: "zh-CN",
      ...(options.omitLibraries ? {} : { Libraries: { userLibraryID: 1 } }),
      getMainWindow: () => ({ document }),
      getActiveZoteroPane: () => ({
        getSelectedItems: () => options.selectedItems || [],
      }),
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
        return {
          getString: (key, opts) =>
            opts?.args ? `${key}:${JSON.stringify(opts.args)}` : key,
        };
      }
      if (specifier.endsWith("/utils/prefs")) {
        return {
          getPref: (k) => prefs.get(k),
          setPref: (k, v) => prefs.set(k, v),
        };
      }
      if (specifier.endsWith("/utils/outputLanguage")) {
        return {
          OUTPUT_LANGUAGE_DOMAINS: [
            "general",
            "science",
            "engineering",
            "arts",
            "business",
            "humanities",
            "medicine",
            "law",
          ],
        };
      }
      if (specifier.endsWith("/llmEndpointManager")) {
        return {
          LLMEndpointManager: {
            getEndpoints: () => clone(endpoints),
          },
        };
      }
      if (specifier.endsWith("/libraryStatusColumn")) {
        return { syncTemplateStatusColumns: () => {} };
      }
      if (specifier.endsWith("/zoteroItemTaxonomy")) {
        return { listLibraryCollections: () => options.collectionNodes || [] };
      }
      if (specifier.endsWith("/templates/builtinTemplates")) {
        return {
          DEFAULT_DEEP_READ_CHAPTER_PROMPT:
            "请精读“{{chapter_title_zh}}（{{chapter_title_en}}）”这一章。",
          cloneProcessingTemplate: clone,
          getBuiltinProcessingTemplateById: (id) => {
            const hit = templatesStore.find((t) => t.id === id && t.builtin);
            return hit ? clone(hit) : null;
          },
        };
      }
      if (specifier.endsWith("/templates/templateStore")) {
        return {
          TemplateStore: {
            listTemplates: () => templatesStore.map(clone),
            getTemplate: (id) => {
              const hit = templatesStore.find((t) => t.id === id);
              return hit ? clone(hit) : null;
            },
            saveTemplate: (t) => {
              const copy = clone(t);
              if (copy.identifier !== undefined) {
                copy.identifier = copy.identifier.trim();
              }
              savedTemplates.push(copy);
              const idx = templatesStore.findIndex((x) => x.id === copy.id);
              if (idx >= 0) templatesStore[idx] = copy;
              else templatesStore.push(copy);
              return clone(copy);
            },
            deleteTemplate: (id) => {
              const idx = templatesStore.findIndex((x) => x.id === id);
              if (idx >= 0) templatesStore.splice(idx, 1);
              return idx >= 0;
            },
            resetBuiltinTemplate: (id) => {
              const hit = templatesStore.find((t) => t.id === id);
              return hit ? clone(hit) : null;
            },
            exportTemplate: (id) => JSON.stringify({ id }),
            exportAllTemplates: () => JSON.stringify(templatesStore),
          },
          exportTemplateJson: (t) => JSON.stringify(t),
          validateProcessingTemplate: (tpl) => {
            const errs = [];
            if (!tpl.name?.trim()) errs.push("name is required");
            for (const step of tpl.steps || []) {
              if (!step.promptTemplate?.trim()) {
                errs.push(`step "${step.id}" promptTemplate is required`);
              }
            }
            if (
              tpl.inputs?.existingNotes?.matchMode === "regex" &&
              tpl.inputs.existingNotes.titlePattern?.trim()
            ) {
              try {
                new RegExp(tpl.inputs.existingNotes.titlePattern.trim(), "i");
              } catch (e) {
                errs.push(`invalid regex: ${e.message}`);
              }
            }
            for (const c of tpl.skipRules?.conditions || []) {
              if (
                c.type === "noteTitleMatch" &&
                c.matchMode === "regex" &&
                c.pattern?.trim()
              ) {
                try {
                  new RegExp(c.pattern.trim(), "i");
                } catch (e) {
                  errs.push(`invalid skip regex: ${e.message}`);
                }
              }
            }
            return errs;
          },
        };
      }
      if (specifier.endsWith("/templates/templateRenderer")) {
        return {
          needsRuntimeContext: (value) => value.includes("{{allTags}}"),
        };
      }
      if (specifier.endsWith("/templates/templateOutputs")) {
        return loadTs("../src/modules/templates/templateOutputs.ts");
      }
      if (specifier.endsWith("/templates/templateRunPolicy")) {
        return { inspectTemplateRun: options.inspectTemplateRun };
      }
      if (specifier.endsWith("/templates/types")) {
        return {
          getTemplateNoteTag: (id) => `AI-Template:${id}`,
        };
      }
      if (specifier.endsWith("/templates/itemFieldService")) {
        return {
          STANDARD_FIELD_SHORT_VARIABLE_MAP: shortVariableMap,
          listStandardFieldOptions: () => standardFieldOptions.map(clone),
          clearLibraryExtraKeysCache: (libId) => {
            clearedExtraCacheLibs.push(libId);
          },
          listLibraryExtraKeys: async (libId, opts = {}) => {
            extraKeyScanCalls.push({
              libId,
              forceRefresh: Boolean(opts.forceRefresh),
            });
            if (listLibraryExtraKeysImpl) {
              return listLibraryExtraKeysImpl(libId, opts);
            }
            return libraryExtraKeys.map(clone);
          },
        };
      }
      if (specifier === "./icons")
        return loadTs("../src/modules/views/ui/icons.ts");
      if (specifier === "./theme")
        return loadTs("../src/modules/views/ui/theme.ts");
      if (specifier === "../ui/icons")
        return loadTs("../src/modules/views/ui/icons.ts");
      if (/^\.\/Template\w+$/.test(specifier))
        return loadTs(`../src/modules/views/settings/${specifier.slice(2)}.ts`);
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
  return {
    TemplatesSettingsPage,
    createUnifiedWindowScaffold: loadTs(
      "../src/modules/views/layout/windowScaffold.ts",
    ).createUnifiedWindowScaffold,
    document,
    body,
    prefs,
    loggedErrors,
    savedTemplates,
    templatesStore,
    extraKeyScanCalls,
    clearedExtraCacheLibs,
    setLibraryExtraKeys: (next) => {
      libraryExtraKeys = next;
    },
    setListLibraryExtraKeysImpl: (impl) => {
      listLibraryExtraKeysImpl = impl;
    },
  };
}

test("Single-step template renders 3 v2 cards, shows step shell, and collapses advanced options by default", async () => {
  const { TemplatesSettingsPage, document, body, loggedErrors } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();

  assert.equal(loggedErrors.length, 0);
  assert.equal(page.isDirty(), false);
  assert.equal(await page.canLeave(), true);

  // Old chrome must be completely gone
  assert.equal(container.querySelector(".ai-tpl-switcher"), null);
  assert.ok(
    container.querySelector("#setting-step-mode-0 .ai-segmented__item"),
  );
  assert.equal(container.querySelector(".ai-tpl-savebar"), null);

  // Single-page 3-card layout
  assert.equal(container.querySelectorAll(".ai-tpl-v2-card").length, 3);
  assert.equal(container.querySelectorAll(".ai-tpl-v2-step-card").length, 1);
  assert.ok(container.querySelector("#setting-step-prompt-0"));

  // Attachment full text exposes PDF choices only while enabled.
  const pdfSelect = container.querySelector("#setting-tpl-pdf-mode");
  const pdfRow = pdfSelect.parentNode;
  const pdfChip = container
    .querySelectorAll(".ai-toggle-chip")
    .find(
      (chip) =>
        chip.querySelector(".ai-toggle-chip__label")?.textContent ===
        "settings-templates-v2-chip-pdf",
    );
  assert.ok(pdfChip);
  assert.equal(pdfRow.hidden, false);
  assert.equal(pdfSelect.querySelectorAll(".ai-select__option").length, 3);
  pdfChip.click();
  assert.equal(pdfRow.hidden, true);
  pdfChip.click();
  assert.equal(pdfRow.hidden, false);

  // Existing notes row is hidden when chip is off
  const inNotes = container.querySelector(".ai-tpl-v2-in-notes");
  assert.ok(inNotes);
  assert.equal(inNotes.hidden, true);

  // Advanced options bar is collapsed by default
  const advBar = container.querySelector(".ai-advanced-bar");
  assert.ok(advBar);
  assert.equal(advBar.classList.contains("is-expanded"), false);

  // Header shows builtin pill and hides steps pill for single-step template
  assert.equal(container.querySelectorAll(".ai-pill--indigo").length, 0);
});

test("Multi-step chapter template renders step cards, existing notes row, and slot resume toggle", async () => {
  const { TemplatesSettingsPage, document, body, loggedErrors } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  assert.equal(loggedErrors.length, 0);
  assert.equal(body.querySelector(".ai-modal-backdrop"), null);
  assert.equal(page.isDirty(), false);

  // Two step cards, second is chapter_loop
  const stepCards = container.querySelectorAll(".ai-tpl-v2-step-card");
  assert.equal(stepCards.length, 2);
  assert.equal(stepCards[1].classList.contains("is-chapter"), true);
  assert.ok(container.querySelector(".ai-tpl-v2-chapter-bar"));

  // Existing notes row is visible because builtin-deep-read has existingNotes enabled
  const inNotes = container.querySelector(".ai-tpl-v2-in-notes");
  assert.ok(inNotes);
  assert.equal(inNotes.hidden, false);

  // Slot resume toggle is rendered inside writeNote action card
  assert.ok(container.querySelector("#setting-act-note-slot-final-0"));
});

test("Step options toggle independently and disclosure styles hide collapsed bodies", () => {
  const { TemplatesSettingsPage, document, body } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  const disclosures = container
    .querySelectorAll(".ai-tpl-v2-step-disclosure")
    .map((wrap) => wrap.querySelector(".ai-disclosure"));
  assert.equal(disclosures.length, 3);
  const [first, second, third] = disclosures;
  const trigger = first.querySelector(".ai-disclosure__trigger");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(first.classList.contains("is-expanded"), false);
  trigger.click();
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(first.classList.contains("is-expanded"), true);
  assert.equal(second.classList.contains("is-expanded"), false);
  assert.equal(third.classList.contains("is-expanded"), false);
  trigger.click();
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(first.classList.contains("is-expanded"), false);

  const css = readFileSync(
    new URL("../addon/content/zotero-aiuto-theme.css", import.meta.url),
    "utf8",
  );
  const bodyRule = css.match(
    /\.ai-tpl-v2-step-disclosure \.ai-disclosure__body \{([^}]*)\}/,
  );
  assert.ok(bodyRule);
  assert.doesNotMatch(bodyRule[1], /display\s*:/);
  assert.match(
    css,
    /\.ai-tpl-v2-step-disclosure \.ai-disclosure\.is-expanded \.ai-disclosure__body \{[^}]*display:\s*flex/,
  );
});

test("Title measurement follows editing, fallback and template switches", () => {
  const { TemplatesSettingsPage, document, body } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  let input = container.querySelector("#setting-tpl-name");
  let measure = container.querySelector(".ai-tpl-v2-title-measure");
  assert.equal(measure.textContent, input.value);
  assert.equal(measure.getAttribute("aria-hidden"), "true");
  input.value = "自动分类与 AI 标签混排";
  input.dispatchEvent(new Event("input"));
  assert.equal(measure.textContent, input.value);
  assert.equal(input.getAttribute("title"), input.value);
  input.value = "";
  input.dispatchEvent(new Event("input"));
  input.dispatchEvent(new Event("blur"));
  assert.equal(measure.textContent, input.value);
  assert.ok(input.value);

  page.selectTemplate("builtin-deep-read");
  input = container.querySelector("#setting-tpl-name");
  measure = container.querySelector(".ai-tpl-v2-title-measure");
  assert.equal(measure.textContent, "AI 精读");
  assert.equal(input.getAttribute("title"), input.value);

  const css = readFileSync(
    new URL("../addon/content/zotero-aiuto-theme.css", import.meta.url),
    "utf8",
  );
  assert.match(css, /\.ai-tpl-v2-title-wrap\s*\{[^}]*min-width:\s*0/);
  assert.match(css, /\.ai-tpl-v2-title-input\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.ai-tpl-v2-title-measure\s*\{[^}]*white-space:\s*pre/);
});

test("Autosave dispatches zotero-aiuto:templates-changed and never prompts on template switch", async () => {
  const {
    TemplatesSettingsPage,
    document,
    body,
    savedTemplates,
    loggedErrors,
  } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const events = [];
  document.addEventListener("zotero-aiuto:templates-changed", (e) => {
    events.push(e.detail);
  });

  const page = new TemplatesSettingsPage(container);
  page.render();

  // Typing in title triggers debounced save; flushPendingSave persists immediately
  const titleInput = container.querySelector("#setting-tpl-name");
  titleInput.value = "AI 总结（重命名）";
  titleInput.dispatchEvent(new Event("input"));
  assert.equal(savedTemplates.length, 0);
  assert.equal(page.isDirty(), false);

  page.flushPendingSave();
  assert.equal(savedTemplates.length, 1);
  assert.equal(savedTemplates[0].name, "AI 总结（重命名）");
  assert.equal(events.length, 1);
  assert.equal(events[0].activeTemplateId, "builtin-summary");

  // Switching template does not open confirmation modal and flushes cleanly
  page.selectTemplate("builtin-deep-read");
  assert.equal(body.querySelector(".ai-modal-backdrop"), null);
  assert.equal(await page.canLeave(), true);
  // Dynamic import("../../../hooks") is unavailable inside node:vm; ensure no other errors occurred
  const unexpectedErrors = loggedErrors.filter(
    (entry) => !String(entry?.[0] || "").includes("刷新右键菜单失败"),
  );
  assert.equal(
    unexpectedErrors.length,
    0,
    `Unexpected errors: ${JSON.stringify(unexpectedErrors)}`,
  );
});

test("Variable chip inserts token into prompt and debounced autosave fires automatically", async () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();

  const promptTa = container.querySelector("#setting-step-prompt-0");
  promptTa.selectionStart = promptTa.value.length;
  promptTa.selectionEnd = promptTa.value.length;

  const chips = container.querySelectorAll(".ai-tpl-var-chip");
  assert.ok(chips.length >= 4);
  chips[1].click(); // {{authors}}
  assert.ok(promptTa.value.includes("{{authors}}"));
  assert.equal(savedTemplates.length, 1);

  promptTa.value = `${promptTa.value}\n补充分析`;
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(savedTemplates.length, 1);

  await new Promise((r) => setTimeout(r, 520));
  assert.equal(savedTemplates.length, 2);
  assert.ok(savedTemplates[1].steps[0].promptTemplate.includes("补充分析"));
});

test("Template-level inheritance overrides persist correctly to TemplateStore", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();

  // Endpoint override
  const epOptions = container.querySelectorAll(
    "#setting-tpl-endpoint .ai-select__option",
  );
  assert.equal(epOptions.length, 3);
  epOptions[2].click(); // ep-openai

  // Output language override
  const langOptions = container.querySelectorAll(
    "#setting-tpl-output-language .ai-select__option",
  );
  langOptions[2].click(); // English

  // PDF parsing mode override
  const pdfOptions = container.querySelectorAll(
    "#setting-tpl-pdf-mode .ai-select__option",
  );
  pdfOptions[0].click(); // mineru

  // Temperature -> custom
  const tempModeOptions = container.querySelectorAll(
    "#setting-tpl-generation-temperature-mode .ai-select__option",
  );
  tempModeOptions[1].click(); // custom
  const tempInput = container.querySelector(
    "#setting-tpl-generation-temperature",
  );
  assert.equal(tempInput.hidden, false);
  tempInput.value = "0.25";
  tempInput.dispatchEvent(new Event("input"));

  // Max Tokens -> custom
  const maxTokModeOptions = container.querySelectorAll(
    "#setting-tpl-generation-maxOutputTokens-mode .ai-select__option",
  );
  maxTokModeOptions[1].click(); // custom
  const maxTokInput = container.querySelector(
    "#setting-tpl-generation-maxOutputTokens",
  );
  maxTokInput.value = "4096";
  maxTokInput.dispatchEvent(new Event("input"));

  page.flushPendingSave();

  const saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.endpointId, "ep-openai");
  assert.equal(saved.outputLanguage, "English");
  assert.equal(saved.pdfModeOverride, "mineru");
  assert.equal(saved.generationOverrides.temperature, 0.25);
  assert.equal(saved.generationOverrides.maxOutputTokens, 4096);

  // Switch temperature back to auto -> removes key
  tempModeOptions[0].click();
  assert.equal(tempInput.hidden, true);
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").generationOverrides
      .temperature,
    undefined,
  );
});

test("Template identifier edits in place, validates, saves once and cancels", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  const button = container.querySelector(".ai-tpl-v2-identifier");
  const input = container.querySelector("#setting-tpl-identifier");
  assert.equal(button.textContent, "# builtin-summary");
  assert.equal(button.getAttribute("title"), "AI-Template:builtin-summary");
  assert.equal(input.hidden, true);
  for (const value of ["", "bad value", "builtin-deep-read"]) {
    button.click();
    input.value = value;
    input.dispatchEvent(new Event("blur"));
    assert.equal(savedTemplates.length, 0);
    assert.equal(
      container.querySelectorAll(".ai-tpl-v2-header .ai-tpl-v2-inline-error")[1]
        .hidden,
      false,
    );
  }
  button.click();
  input.value = " report_reverse ";
  const enter = new Event("keydown", { cancelable: true });
  Object.defineProperty(enter, "key", { value: "Enter" });
  input.dispatchEvent(enter);
  input.dispatchEvent(new Event("blur"));
  assert.equal(savedTemplates.length, 1);
  assert.equal(savedTemplates[0].identifier, "report_reverse");
  assert.equal(button.textContent, "# report_reverse");
  assert.equal(button.getAttribute("title"), "AI-Template:report_reverse");
  button.click();
  input.value = "discarded";
  const escape = new Event("keydown", { cancelable: true });
  Object.defineProperty(escape, "key", { value: "Escape" });
  input.dispatchEvent(escape);
  input.dispatchEvent(new Event("blur"));
  assert.equal(savedTemplates.length, 1);
  assert.equal(button.textContent, "# report_reverse");
  button.click();
  input.value = "before-switch";
  page.selectTemplate("builtin-deep-read");
  input.dispatchEvent(new Event("blur"));
  assert.equal(savedTemplates.length, 2);
  assert.equal(savedTemplates[1].identifier, "before-switch");
  assert.equal(savedTemplates[1].id, "builtin-summary");
});

test("IME composition keys leave identifier editing active", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  new TemplatesSettingsPage(container).render();
  const button = container.querySelector(".ai-tpl-v2-identifier");
  const input = container.querySelector("#setting-tpl-identifier");
  button.click();
  input.value = "composed";
  for (const key of ["Enter", "Escape"]) {
    const event = new Event("keydown", { cancelable: true });
    Object.defineProperties(event, {
      key: { value: key },
      isComposing: { value: true },
    });
    input.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
    assert.equal(input.hidden, false);
    assert.equal(savedTemplates.length, 0);
  }
  input.dispatchEvent(new Event("blur"));
  assert.equal(savedTemplates[0].identifier, "composed");
});

for (const rename of [false, true]) {
  for (const hold of [false, true]) {
    test(`identifier blur preserves ${hold ? "held" : "quick"} sidebar click${rename ? " with rename" : ""}`, async () => {
      const {
        TemplatesSettingsPage,
        createUnifiedWindowScaffold,
        document,
        body,
        savedTemplates,
        templatesStore,
      } = loadPageModule();
      const host = document.createElement("div");
      const container = document.createElement("div");
      body.append(host, container);
      const page = new TemplatesSettingsPage(container);
      page.render();
      const sections = () => [
        {
          id: "templates",
          label: "Templates",
          items: templatesStore.map((t) => ({
            id: `template:${t.id}`,
            label: t.name,
            statusDot: t.enabled ? "enabled" : "disabled",
            indented: true,
          })),
        },
      ];
      let selections = 0;
      const scaffold = createUnifiedWindowScaffold(host, sections(), (id) => {
        selections++;
        page.selectTemplate(id.slice("template:".length));
      });
      document.addEventListener("zotero-aiuto:templates-changed", (event) => {
        const update = event.detail.sidebarItemUpdate;
        if (
          update &&
          scaffold.updateItem(
            `template:${update.id}`,
            update.label,
            update.enabled ? "enabled" : "disabled",
          )
        )
          return;
        scaffold.updateSections(
          sections(),
          event.detail.activeTemplateId
            ? `template:${event.detail.activeTemplateId}`
            : undefined,
        );
      });
      if (rename) {
        const title = container.querySelector("#setting-tpl-name");
        title.value = "Renamed summary";
        title.dispatchEvent(new Event("input"));
      }
      container.querySelector(".ai-tpl-v2-identifier").click();
      const input = container.querySelector("#setting-tpl-identifier");
      input.value = "summary_new";
      const target = scaffold.sidebar.querySelector(
        '[data-route="template:builtin-deep-read"]',
      );
      target.dispatchEvent(new Event("mousedown"));
      input.dispatchEvent(new Event("blur"));
      if (hold) await new Promise((resolve) => setTimeout(resolve, 10));
      target.dispatchEvent(new Event("mouseup"));
      if (scaffold.sidebar.contains(target)) target.click();
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(selections, 1);
      assert.equal(
        container.querySelector(".ai-tpl-v2-identifier").textContent,
        "# builtin-deep-read",
      );
      assert.equal(savedTemplates.length, 1);
      assert.equal(savedTemplates[0].id, "builtin-summary");
      assert.equal(savedTemplates[0].identifier, "summary_new");
      assert.equal(
        savedTemplates[0].name,
        rename ? "Renamed summary" : "AI 总结",
      );
      assert.equal(
        scaffold.sidebar
          .querySelector('[data-route="template:builtin-summary"]')
          .querySelector(".ai-sidebar__item-label").textContent,
        rename ? "Renamed summary" : "AI 总结",
      );
      assert.equal(
        templatesStore.find((t) => t.id === "builtin-deep-read").identifier,
        undefined,
      );
    });
  }
}

test("Invalid regex prevents saving corrupted data and displays inline error", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  const modeOptions = container.querySelectorAll(
    "#setting-tpl-existing-note-mode .ai-select__option",
  );
  modeOptions[1].click(); // regex
  const countAfterMode = savedTemplates.length;

  const patInput = container.querySelector(
    "#setting-tpl-existing-note-pattern",
  );
  patInput.value = "[invalid(regex";
  patInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();

  // Must NOT save corrupted regex
  assert.equal(savedTemplates.length, countAfterMode);

  // Inline error inside existingNotes row must be visible
  const errEl = container.querySelector(
    ".ai-tpl-v2-in-notes .ai-tpl-v2-inline-error",
  );
  assert.ok(errEl);
  assert.equal(errEl.hidden, false);

  // Fixing regex restores autosave
  patInput.value = "^\\[总结\\]";
  patInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();
  assert.equal(savedTemplates.length, countAfterMode + 1);
  assert.equal(errEl.hidden, true);
});

test("Generation overrides preserve temperature=0 and reject empty maxOutputTokens", () => {
  const { TemplatesSettingsPage, document, body, prefs, templatesStore } =
    loadPageModule();
  prefs.set("temperature", 0);

  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();

  const tempInput = container.querySelector(
    "#setting-tpl-generation-temperature",
  );
  assert.equal(tempInput.value, "0");

  // Switching temperature to custom uses 0 rather than falling back to 0.7
  const tempModeOptions = container.querySelectorAll(
    "#setting-tpl-generation-temperature-mode .ai-select__option",
  );
  tempModeOptions[1].click();
  page.flushPendingSave();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").generationOverrides
      .temperature,
    0,
  );

  // Set custom maxOutputTokens = 2048, then clear the input -> must NOT save 0
  const maxTokModeOptions = container.querySelectorAll(
    "#setting-tpl-generation-maxOutputTokens-mode .ai-select__option",
  );
  maxTokModeOptions[1].click();
  const maxTokInput = container.querySelector(
    "#setting-tpl-generation-maxOutputTokens",
  );
  maxTokInput.value = "2048";
  maxTokInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").generationOverrides
      .maxOutputTokens,
    2048,
  );

  maxTokInput.value = "";
  maxTokInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").generationOverrides
      .maxOutputTokens,
    2048,
  );

  // Blur restores previous valid value
  maxTokInput.dispatchEvent(new Event("blur"));
  assert.equal(maxTokInput.value, "2048");
});

test("Reasoning effort override can be set and cleared back to inheritance without changing other overrides", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);

  const page = new TemplatesSettingsPage(container);
  page.render();
  page.draft.generationOverrides = { temperature: 0.2 };
  const select = container.querySelector("#setting-tpl-reasoning-effort");
  assert.ok(select);
  assert.equal(select.getValue(), "");

  select.querySelectorAll(".ai-select__option")[5].click(); // high
  let saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.generationOverrides.reasoningEffort, "high");

  // Clearing the template override must omit the key so LLMService can fall
  // through to endpoint and global settings. Other overrides survive.
  const rerenderedSelect = container.querySelector(
    "#setting-tpl-reasoning-effort",
  );
  rerenderedSelect.querySelectorAll(".ai-select__option")[0].click();
  saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.generationOverrides.reasoningEffort, undefined);
  assert.equal(saved.generationOverrides.temperature, 0.2);
});

test("Reasoning effort selector saves and displays every supported level", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
  for (const [index, level] of levels.entries()) {
    let select = container.querySelector("#setting-tpl-reasoning-effort");
    select.querySelectorAll(".ai-select__option")[index + 1].click();
    const saved = templatesStore.find((t) => t.id === "builtin-summary");
    assert.equal(saved.generationOverrides.reasoningEffort, level);
    select = container.querySelector("#setting-tpl-reasoning-effort");
    assert.equal(select.getValue(), level);
  }
});

test("Reasoning inheritance displays the current model's setting", () => {
  const { TemplatesSettingsPage, document, body } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const label = () =>
    container.querySelector("#setting-tpl-reasoning-effort .ai-select__value")
      .textContent;
  assert.equal(
    label(),
    'settings-templates-v2-reasoning-inherit:{"value":"minimal"}',
  );
  container
    .querySelectorAll("#setting-tpl-endpoint .ai-select__option")[2]
    .click();
  assert.equal(
    label(),
    'settings-templates-v2-reasoning-inherit-selected:{"value":"high"}',
  );
});

test("Step 1 field and Extra pickers support search, custom add, lazy library scan, and refresh", async () => {
  const {
    TemplatesSettingsPage,
    document,
    body,
    templatesStore,
    extraKeyScanCalls,
    clearedExtraCacheLibs,
    setLibraryExtraKeys,
  } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  // Never scan library Extra keys on initial render
  assert.equal(extraKeyScanCalls.length, 0);

  // Field pickers are always available
  assert.equal(
    container.querySelectorAll(
      ".ai-tpl-v2-custom-fields-subrow .ai-editor-picker",
    ).length,
    2,
  );
  assert.equal(extraKeyScanCalls.length, 0);

  // Standard field search by Chinese label and internal name
  const fieldSearch = container.querySelector(
    "#setting-tpl-item-fields-search",
  );
  assert.ok(fieldSearch);
  fieldSearch.value = "出版";
  fieldSearch.dispatchEvent(new Event("input"));
  const matchedChinese = container.querySelectorAll(
    ".ai-tpl-field-picker .ai-tpl-col-item",
  );
  assert.equal(matchedChinese.length, 1);
  assert.equal(matchedChinese[0].getAttribute("data-field-name"), "publisher");

  fieldSearch.value = "archive";
  fieldSearch.dispatchEvent(new Event("input"));
  const matchedEnglish = container.querySelectorAll(
    ".ai-tpl-field-picker .ai-tpl-col-item",
  );
  assert.equal(matchedEnglish.length, 1);
  assert.equal(matchedEnglish[0].getAttribute("data-field-name"), "archive");

  // Select archive field
  const archiveCb = matchedEnglish[0].querySelector("input");
  archiveCb.checked = true;
  archiveCb.dispatchEvent(new Event("change"));
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.itemFields,
    ["archive"],
  );

  // Add custom Extra key (case-insensitive dedup)
  const extraInput = container.querySelector("#setting-tpl-extra-keys-input");
  extraInput.value = "MyNote";
  container
    .querySelectorAll(".ai-tpl-extra-picker__add-row .ai-btn")[0]
    .click();
  extraInput.value = "mynote";
  container
    .querySelectorAll(".ai-tpl-extra-picker__add-row .ai-btn")[0]
    .click();
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.extraKeys,
    ["MyNote"],
  );

  // Browse library Extra keys lazily triggers scan
  const browseBtn = container.querySelector(".ai-tpl-extra-picker__browse-btn");
  browseBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(extraKeyScanCalls.length, 1);
  assert.equal(extraKeyScanCalls[0].forceRefresh, false);

  // Candidates sorted by frequency include Summary · 12
  const candidateLabels = container
    .querySelectorAll(".ai-tpl-extra-picker__panel .ai-tpl-col-item")
    .map((el) => el.getAttribute("data-extra-key"));
  assert.equal(candidateLabels[0], "Summary");
  assert.equal(candidateLabels[1], "Method");

  // Select Summary candidate from library
  const summaryRow = container.querySelector(
    '.ai-tpl-extra-picker__panel [data-extra-key="Summary"]',
  );
  const summaryCb = summaryRow.querySelector("input");
  summaryCb.checked = true;
  summaryCb.dispatchEvent(new Event("change"));
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.extraKeys,
    ["MyNote", "Summary"],
  );

  // Refresh calls forceRefresh: true and updates list
  setLibraryExtraKeys([{ key: "FreshKey", count: 99 }]);
  const refreshBtn = container
    .querySelectorAll(".ai-tpl-extra-picker__panel .ai-btn")
    .find((btn) => btn.textContent === "" || btn.querySelector("span"));
  assert.ok(refreshBtn);
  refreshBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(extraKeyScanCalls.length, 2);
  assert.equal(extraKeyScanCalls[1].forceRefresh, true);
  assert.deepEqual(clearedExtraCacheLibs, [1]);
  assert.ok(
    container.querySelector(
      '.ai-tpl-extra-picker__panel [data-extra-key="FreshKey"]',
    ),
  );
});

test("Step 1 Extra picker degrades safely when Zotero.Libraries is absent", async () => {
  const { TemplatesSettingsPage, document, body, extraKeyScanCalls } =
    loadPageModule({ omitLibraries: true });
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  assert.equal(
    container.querySelectorAll(
      ".ai-tpl-v2-custom-fields-subrow .ai-editor-picker",
    ).length,
    2,
  );
  container.querySelector(".ai-tpl-extra-picker__browse-btn").click();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(extraKeyScanCalls.length, 0);
});

test("Step 2 removes fake placeholders, renders dynamic chips, auto-adds inputs, and warns without deleting prompt", async () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  assert.ok(container.querySelector(".ai-editor-menu .ai-tpl-var-chip"));
  const chipTexts = container
    .querySelectorAll(".ai-tpl-var-chip")
    .map((el) => el.textContent);
  assert.equal(chipTexts.includes("{{field.name}}"), false);
  assert.equal(chipTexts.includes("{{extra.key}}"), false);

  // Open "+ 插入字段 / Extra" floating picker
  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  await new Promise((r) => setTimeout(r, 10));
  const panel = body.querySelector(".ai-tpl-insert-panel");
  assert.ok(panel);

  // Picking abstractNote inserts short variable {{abstract}} without adding to itemFields
  const abstractOpt = panel.querySelector('[data-insert-field="abstractNote"]');
  assert.ok(abstractOpt);
  assert.equal(abstractOpt.getAttribute("data-insert-token"), "{{abstract}}");
  abstractOpt.click();
  const promptTa = container.querySelector("#setting-step-prompt-0");
  assert.ok(promptTa.value.includes("{{abstract}}"));
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.itemFields,
    [],
  );

  // Picking publisher inserts {{field.publisher}} and auto-adds to Step 1 itemFields
  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  await new Promise((r) => setTimeout(r, 10));
  const panel2 = body.querySelector(".ai-tpl-insert-panel");
  panel2.querySelector('[data-insert-field="publisher"]').click();
  assert.ok(promptTa.value.includes("{{field.publisher}}"));
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.itemFields,
    ["publisher"],
  );
  assert.ok(
    container
      .querySelectorAll(".ai-tpl-var-chip--dynamic")
      .some((el) => el.textContent === "{{field.publisher}}"),
  );

  // Inserting custom Chinese Extra key auto-adds to Step 1 extraKeys
  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  await new Promise((r) => setTimeout(r, 10));
  const panel3 = body.querySelector(".ai-tpl-insert-panel");
  const customInput = panel3.querySelector("#setting-tpl-insert-custom-extra");
  customInput.value = "核心结论";
  const insertCustomBtn = panel3.querySelector(
    ".ai-tpl-insert-panel__custom-extra .ai-btn",
  );
  insertCustomBtn.click();
  assert.ok(promptTa.value.includes("{{extra.核心结论}}"));
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.extraKeys,
    ["核心结论"],
  );

  // Removing publisher from Step 1 triggers warning bar WITHOUT modifying promptTemplate
  const promptBeforeRemove = promptTa.value;
  const pubRemoveBtn = container.querySelector(
    '.ai-tpl-field-picker [data-field-name="publisher"] .ai-tpl-col-chip__remove',
  );
  assert.ok(pubRemoveBtn);
  pubRemoveBtn.click();
  assert.equal(promptTa.value, promptBeforeRemove);
  const warningBar = container.querySelector(".ai-tpl-v2-vars-warning");
  assert.ok(warningBar);
  assert.equal(warningBar.hidden, false);
  assert.ok(
    warningBar
      .querySelector(".ai-tpl-v2-vars-warning__text")
      .textContent.includes("{{field.publisher}}"),
  );

  // Quick-add button restores publisher to Step 1 and hides warning
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warningBar.hidden, true);
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.itemFields,
    ["publisher"],
  );
});

test("Step 3 writeField switches between text and json modes, edits mappings, and pins Step 1 Extra keys", async () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  // Add a writeField action (defaults to text mode)
  const addFieldBtn = container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-field",
    );
  assert.ok(addFieldBtn);
  addFieldBtn.click();

  let saved = templatesStore.find((t) => t.id === "builtin-summary");
  const wfAction = saved.finalActions[saved.finalActions.length - 1];
  assert.equal(wfAction.type, "writeField");
  assert.equal(wfAction.mode, "text");
  assert.equal(wfAction.sourceStepId, "summary");
  assert.deepEqual(wfAction.mappings, []);

  // Switch to json mode -> auto-initializes 1 blank mapping row
  const segItems = container.querySelectorAll(
    ".ai-tpl-v2-wf-mode-switch .ai-segmented__item",
  );
  assert.equal(segItems.length, 2);
  segItems[1].click();

  assert.equal(container.querySelectorAll(".ai-tpl-v2-mapping-row").length, 1);
  saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.finalActions[1].mode, "json");
  assert.equal(saved.finalActions[1].mappings.length, 1);

  // Add a second mapping row and edit jsonKey
  container.querySelector(".ai-tpl-v2-mapping-add-btn").click();
  assert.equal(container.querySelectorAll(".ai-tpl-v2-mapping-row").length, 2);

  const keyInput0 = container.querySelector("#setting-act-fld-map-key-1-0");
  keyInput0.value = "Summary";
  keyInput0.dispatchEvent(new Event("input"));
  page.flushPendingSave();

  // Pin a Step 1 Extra key and verify it appears in the pinned group of Step 3 Extra combo
  templatesStore.find((t) => t.id === "builtin-summary").inputs.extraKeys = [
    "MyPinnedKey",
  ];
  page.selectTemplate("builtin-deep-read");
  page.selectTemplate("builtin-summary");
  const extraComboTrigger = container.querySelector(
    ".ai-tpl-extra-combo__trigger",
  );
  extraComboTrigger.click();
  await new Promise((r) => setTimeout(r, 10));
  const firstOption = body
    .querySelectorAll(".ai-tpl-float-picker__option")
    .find((el) => el.classList.contains("is-pinned"));
  assert.ok(firstOption);
  assert.equal(firstOption.getAttribute("data-extra-key"), "MyPinnedKey");
  firstOption.click();
  page.flushPendingSave();

  saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.finalActions[1].mappings[0].jsonKey, "Summary");
  assert.equal(saved.finalActions[1].mappings[0].fieldName, "MyPinnedKey");

  // Delete second mapping row
  const rowDeleteBtns = container.querySelectorAll(
    ".ai-tpl-v2-mapping-row .ai-btn",
  );
  rowDeleteBtns[rowDeleteBtns.length - 1].click();
  assert.equal(container.querySelectorAll(".ai-tpl-v2-mapping-row").length, 1);

  // Add a follow-up step, point writeField sourceStepId to it, then delete that step -> falls back
  container.querySelectorAll(".ai-editor-add-step")[0].click();
  saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.steps.length, 2);
  const addedStepId = saved.steps[1].id;
  const sourceOpts = container.querySelectorAll(
    "#setting-act-fld-source-step-final-1 .ai-select__option",
  );
  const addedStepOpt = sourceOpts.find(
    (opt) => opt.getAttribute("data-value") === addedStepId,
  );
  assert.ok(addedStepOpt);
  addedStepOpt.click();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").finalActions[1]
      .sourceStepId,
    addedStepId,
  );

  // Delete the second step
  const stepCards = container.querySelectorAll(".ai-tpl-v2-step-card");
  assert.equal(stepCards.length, 2);
  const step2TrashBtns = stepCards[1].querySelectorAll(
    ".ai-tpl-v2-step-card__right .ai-btn",
  );
  step2TrashBtns[step2TrashBtns.length - 1].click();
  saved = templatesStore.find((t) => t.id === "builtin-summary");
  assert.equal(saved.steps.length, 1);
  assert.equal(saved.finalActions[1].sourceStepId, "summary");
});

test("Builtin metadata extract template renders JSON mapping table with 3 rows", () => {
  const { TemplatesSettingsPage, document, body, loggedErrors } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-metadata-extract");

  assert.equal(loggedErrors.length, 0);
  const rows = container.querySelectorAll(".ai-tpl-v2-mapping-row");
  assert.equal(rows.length, 3);
  assert.equal(
    container.querySelector("#setting-act-fld-map-key-0-0").value,
    "shortTitle",
  );
  assert.equal(
    container.querySelector("#setting-act-fld-map-key-0-1").value,
    "Summary",
  );
  assert.equal(
    container.querySelector("#setting-act-fld-map-key-0-2").value,
    "Method",
  );
  assert.equal(
    container
      .querySelector("#setting-act-fld-map-name-0-0")
      .getAttribute("data-value"),
    "shortTitle",
  );
  assert.equal(
    container.querySelector("#setting-act-fld-map-name-0-1").value,
    "Summary",
  );
  assert.equal(
    container.querySelector("#setting-act-fld-map-name-0-2").value,
    "Method",
  );
});

test("Step 3 pinned Extra keys stay live without switching templates", async () => {
  const { TemplatesSettingsPage, document, body } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  // Add a writeField action (text mode, defaults to extraKey)
  const addFieldBtn = container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-field",
    );
  assert.ok(addFieldBtn);
  addFieldBtn.click();

  // Open Step 1 custom fields and add a new Extra key without switching templates
  assert.equal(
    container.querySelectorAll(
      ".ai-tpl-v2-custom-fields-subrow .ai-editor-picker",
    ).length,
    2,
  );

  const extraInput = container.querySelector("#setting-tpl-extra-keys-input");
  extraInput.value = "LivePinnedA";
  container
    .querySelectorAll(".ai-tpl-extra-picker__add-row .ai-btn")[0]
    .click();

  const openStep3Extra = async () => {
    const trigger = container.querySelector(".ai-tpl-extra-combo__trigger");
    trigger.click();
    await new Promise((r) => setTimeout(r, 10));
    return body
      .querySelectorAll(".ai-tpl-float-picker__option")
      .filter((el) => el.classList.contains("is-pinned"))
      .map((el) => el.getAttribute("data-extra-key"));
  };

  assert.deepEqual(await openStep3Extra(), ["LivePinnedA"]);
  // Close dropdown
  container.querySelector(".ai-tpl-extra-combo__trigger").click();

  // Remove LivePinnedA in Step 1 without switching templates and re-open Step 3 dropdown
  const removeBtn = container.querySelector(
    '.ai-tpl-extra-picker [data-extra-key="LivePinnedA"] .ai-tpl-col-chip__remove',
  );
  assert.ok(removeBtn);
  removeBtn.click();

  assert.equal((await openStep3Extra()).includes("LivePinnedA"), false);
});

test("Floating panel closes on canLeave and external scroll, ignores internal scroll, and restores Escape focus to trigger button", async () => {
  const { TemplatesSettingsPage, document, body } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const addFieldBtn = container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-field",
    );
  addFieldBtn.click();

  const wrap = container.querySelector(".ai-tpl-extra-combo");
  const toggleBtn = container.querySelector(".ai-tpl-extra-combo__trigger");
  let toggleFocusCount = 0;
  toggleBtn.focus = () => {
    toggleFocusCount++;
  };

  // Open Extra combo floating panel
  toggleBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  let panel = body.querySelector(".ai-tpl-float-panel");
  assert.ok(panel);
  assert.equal(wrap.getAttribute("aria-expanded"), null);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");

  // Internal scroll inside panel does NOT close panel
  const internalScroll = new Event("scroll", { bubbles: false });
  Object.defineProperty(internalScroll, "target", { value: panel });
  document.dispatchEvent(internalScroll);
  assert.ok(body.querySelector(".ai-tpl-float-panel"));

  // External scroll closes panel
  const externalScroll = new Event("scroll", { bubbles: false });
  Object.defineProperty(externalScroll, "target", { value: body });
  document.dispatchEvent(externalScroll);
  assert.equal(body.querySelector(".ai-tpl-float-panel"), null);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");

  // Escape restores focus to toggleBtn
  const focusBeforeEsc = toggleFocusCount;
  toggleBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(body.querySelector(".ai-tpl-float-panel"));
  const escEvent = new Event("keydown", { cancelable: true });
  escEvent.key = "Escape";
  document.dispatchEvent(escEvent);
  assert.equal(body.querySelector(".ai-tpl-float-panel"), null);
  assert.equal(toggleFocusCount - focusBeforeEsc, 1);

  // canLeave() cleans up open floating panel
  toggleBtn.click();
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(body.querySelector(".ai-tpl-float-panel"));
  const canLeave = await page.canLeave();
  assert.equal(canLeave, true);
  assert.equal(body.querySelector(".ai-tpl-float-panel"), null);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
});

test("Library Extra key loader guards stale async responses against newer refresh requests", async () => {
  const { TemplatesSettingsPage, document, body, setListLibraryExtraKeysImpl } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const deferreds = [];
  setListLibraryExtraKeysImpl(
    () =>
      new Promise((resolve, reject) => {
        deferreds.push({ resolve, reject });
      }),
  );

  // Open custom fields and start first (slow) scan
  assert.equal(
    container.querySelectorAll(
      ".ai-tpl-v2-custom-fields-subrow .ai-editor-picker",
    ).length,
    2,
  );
  container.querySelector(".ai-tpl-extra-picker__browse-btn").click();
  assert.equal(deferreds.length, 1);

  // Trigger a second (newer) forceRefresh before first resolves
  const refreshBtn = container.querySelector(
    ".ai-tpl-extra-picker__panel .ai-tpl-col-picker__header .ai-btn",
  );
  assert.ok(refreshBtn);
  refreshBtn.click();
  assert.equal(deferreds.length, 2);

  // Resolve newer request first
  deferreds[1].resolve([{ key: "NewKey", count: 7 }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    container.querySelector(
      '.ai-tpl-extra-picker__panel [data-extra-key="NewKey"]',
    ),
  );

  // Resolve stale first request afterwards -> must NOT overwrite NewKey
  deferreds[0].resolve([{ key: "StaleKey", count: 1 }]);
  await new Promise((r) => setTimeout(r, 10));
  assert.ok(
    container.querySelector(
      '.ai-tpl-extra-picker__panel [data-extra-key="NewKey"]',
    ),
  );
  assert.equal(
    container.querySelector(
      '.ai-tpl-extra-picker__panel [data-extra-key="StaleKey"]',
    ),
    null,
  );
});

test("Switching targetType to standardField clears illegal fieldName and clearing JSON sourceStepId removes stepId", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  // Text mode: add writeField, set extraKey name to non-standard, then switch to standardField
  const addFieldBtn = container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-field",
    );
  addFieldBtn.click();

  const textNameInput = container.querySelector(
    "#setting-act-fld-name-final-1",
  );
  textNameInput.value = "CustomExtraKey";
  textNameInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").finalActions[1]
      .fieldName,
    "CustomExtraKey",
  );

  container
    .querySelectorAll("#setting-act-fld-target-final-1 .ai-select__option")[0]
    .click();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").finalActions[1]
      .fieldName,
    "",
  );

  // Switch to JSON mode, set mapping fieldName to illegal Extra key, switch mapping to standardField -> cleared
  const segItems = container.querySelectorAll(
    ".ai-tpl-v2-wf-mode-switch .ai-segmented__item",
  );
  segItems[1].click();

  const mapNameInput = container.querySelector("#setting-act-fld-map-name-1-0");
  mapNameInput.value = "AnotherCustomKey";
  mapNameInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();
  container
    .querySelectorAll("#setting-act-fld-map-target-1-0 .ai-select__option")[0]
    .click();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").finalActions[1]
      .mappings[0].fieldName,
    "",
  );

  // Changing JSON sourceStepId deletes redundant stepId; clearing keeps explicit ""
  const tpl = templatesStore.find((t) => t.id === "builtin-summary");
  tpl.finalActions[1].stepId = "summary";
  page.selectTemplate("builtin-deep-read");
  page.selectTemplate("builtin-summary");

  // Select a real step in JSON sourceStepSelect -> clears redundant stepId
  const summaryStepOpt = container
    .querySelectorAll("#setting-act-fld-source-step-final-1 .ai-select__option")
    .find((opt) => opt.getAttribute("data-value") === "summary");
  assert.ok(summaryStepOpt);
  summaryStepOpt.click();
  let savedAction = templatesStore.find((t) => t.id === "builtin-summary")
    .finalActions[1];
  assert.equal(savedAction.sourceStepId, "summary");
  assert.equal("stepId" in savedAction, false);

  // Add a second step, switch sourceStepId to it, confirm stepId stays absent
  container.querySelectorAll(".ai-editor-add-step")[0].click();
  const addedStepId = templatesStore.find((t) => t.id === "builtin-summary")
    .steps[1].id;
  templatesStore.find(
    (t) => t.id === "builtin-summary",
  ).finalActions[1].stepId = "legacy-step";
  page.selectTemplate("builtin-deep-read");
  page.selectTemplate("builtin-summary");
  const addedStepOpt = container
    .querySelectorAll("#setting-act-fld-source-step-final-1 .ai-select__option")
    .find((opt) => opt.getAttribute("data-value") === addedStepId);
  assert.ok(addedStepOpt);
  addedStepOpt.click();
  savedAction = templatesStore.find((t) => t.id === "builtin-summary")
    .finalActions[1];
  assert.equal(savedAction.sourceStepId, addedStepId);
  assert.equal("stepId" in savedAction, false);

  // Explicit empty option clears sourceStepId to "" and deletes redundant stepId
  const tplEmpty = templatesStore.find((t) => t.id === "builtin-summary");
  tplEmpty.finalActions[1].sourceStepId = "";
  tplEmpty.finalActions[1].stepId = "legacy-step";
  page.selectTemplate("builtin-deep-read");
  page.selectTemplate("builtin-summary");
  const noneOpt = container
    .querySelectorAll("#setting-act-fld-source-step-final-1 .ai-select__option")
    .find((opt) => opt.getAttribute("data-value") === "");
  assert.ok(noneOpt);
  noneOpt.click();
  savedAction = templatesStore.find((t) => t.id === "builtin-summary")
    .finalActions[1];
  assert.equal(savedAction.sourceStepId, "");
  assert.equal("stepId" in savedAction, false);
});

test("Insert panel preserves customExtraInput node across async Extra key loading", async () => {
  const { TemplatesSettingsPage, document, body, setListLibraryExtraKeysImpl } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  let resolveScan;
  setListLibraryExtraKeysImpl(
    () =>
      new Promise((resolve) => {
        resolveScan = resolve;
      }),
  );

  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  const inputBefore = body.querySelector("#setting-tpl-insert-custom-extra");
  assert.ok(inputBefore);
  inputBefore.value = "KeepMe";

  resolveScan([{ key: "AsyncLoadedKey", count: 3 }]);
  await new Promise((r) => setTimeout(r, 10));

  const inputAfter = body.querySelector("#setting-tpl-insert-custom-extra");
  assert.strictEqual(inputAfter, inputBefore);
  assert.equal(inputAfter.value, "KeepMe");
  assert.ok(body.querySelector('[data-insert-extra="AsyncLoadedKey"]'));
});

test("Inserting metadata-dependent short variables auto-enables metadataAndAbstract chip and saves", async () => {
  for (const fieldName of ["abstractNote", "publicationTitle", "DOI"]) {
    const { TemplatesSettingsPage, document, body, templatesStore } =
      loadPageModule();
    templatesStore.find(
      (t) => t.id === "builtin-summary",
    ).inputs.metadataAndAbstract = false;

    const container = document.createElement("div");
    body.appendChild(container);
    const page = new TemplatesSettingsPage(container);
    page.render();

    const metadataChip = container
      .querySelectorAll(".ai-toggle-chip")
      .find(
        (chip) =>
          chip.querySelector(".ai-toggle-chip__label")?.textContent ===
          "settings-templates-input-metadata",
      );
    assert.ok(metadataChip);
    assert.equal(metadataChip.getAttribute("aria-pressed"), "false");

    container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
    await new Promise((r) => setTimeout(r, 10));
    const opt = body.querySelector(`[data-insert-field="${fieldName}"]`);
    assert.ok(opt);
    opt.click();

    assert.equal(
      templatesStore.find((t) => t.id === "builtin-summary").inputs
        .metadataAndAbstract,
      true,
    );
    assert.equal(metadataChip.getAttribute("aria-pressed"), "true");
  }
});

test("Step 2 warns on unchecked metadataAndAbstract variables, ignores always-read vars, and quick-adds without modifying prompt", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const findChip = (labelKey) =>
    container
      .querySelectorAll(".ai-toggle-chip")
      .find(
        (chip) =>
          chip.querySelector(".ai-toggle-chip__label")?.textContent ===
          labelKey,
      );

  const metadataChip = findChip("settings-templates-input-metadata");
  const promptTa = container.querySelector("#setting-step-prompt-0");
  const warningBar = container.querySelector(".ai-tpl-v2-vars-warning");

  // Always-read variables and mismatched-case tokens must NOT warn when metadataAndAbstract is turned off
  const alwaysReadPrompt =
    "{{title}} / {{shortTitle}} / {{year}} / {{templateName}} / {{date}} / {{Authors}} / {{ALLTAGS}}";
  promptTa.value = alwaysReadPrompt;
  promptTa.dispatchEvent(new Event("input"));
  metadataChip.click();
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").inputs
      .metadataAndAbstract,
    false,
  );
  assert.equal(warningBar.hidden, true);

  // Spaced placeholders like {{ authors }} and {{ extra.Citation Key }} are detected properly
  promptTa.value = "Ref: {{ authors }} / {{ extra.Citation Key }}";
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  assert.equal(
    warningBar.querySelector(".ai-tpl-v2-vars-warning__text").textContent,
    `settings-templates-v2-vars-unread-warning:${JSON.stringify({
      vars: "{{authors}}、{{extra.Citation Key}}",
    })}`,
  );

  // Every metadata-gated variable triggers warning (deduplicated, in appearance order)
  const metadataVars = [
    "{{authors}}",
    "{{firstAuthor}}",
    "{{publicationTitle}}",
    "{{abstract}}",
    "{{doi}}",
    "{{itemType}}",
  ];
  const fullPrompt = `${metadataVars.join(" ")} {{authors}}`;
  promptTa.value = fullPrompt;
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  const warnText = warningBar.querySelector(
    ".ai-tpl-v2-vars-warning__text",
  ).textContent;
  assert.equal(
    warnText,
    `settings-templates-v2-vars-unread-warning:${JSON.stringify({
      vars: metadataVars.join("、"),
    })}`,
  );

  // Quick-add restores metadataAndAbstract, hides warning, saves, and keeps prompt untouched
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(promptTa.value, fullPrompt);
  assert.equal(warningBar.hidden, true);
  assert.equal(metadataChip.getAttribute("aria-pressed"), "true");
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").inputs
      .metadataAndAbstract,
    true,
  );
});

test("Step 2 warns and quick-adds itemTags, existingNotes, allTags, and allCollections precisely", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();

  const findChip = (labelKey) =>
    container
      .querySelectorAll(".ai-toggle-chip")
      .find(
        (chip) =>
          chip.querySelector(".ai-toggle-chip__label")?.textContent ===
          labelKey,
      );

  const itemTagsChip = findChip("settings-templates-v2-chip-item-tags");
  const existingNotesChip = findChip(
    "settings-templates-v2-chip-existing-notes",
  );
  const existingNotesRow = container.querySelector(".ai-tpl-v2-in-notes");
  const tagsCb = container.querySelector("#setting-tpl-input-all-tags");
  const colsCb = container.querySelector("#setting-tpl-input-all-collections");
  const promptTa = container.querySelector("#setting-step-prompt-0");
  const warningBar = container.querySelector(".ai-tpl-v2-vars-warning");

  // itemTags (including manual Step 1 toggle refreshing warning immediately)
  promptTa.value = "Tags: {{itemTags}}";
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warningBar.hidden, true);
  assert.equal(itemTagsChip.getAttribute("aria-pressed"), "true");
  assert.equal(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.itemTags,
    true,
  );
  itemTagsChip.click();
  assert.equal(warningBar.hidden, false);
  itemTagsChip.click();
  assert.equal(warningBar.hidden, true);

  // existingNotes when previously undefined -> initializes default config and reveals row
  promptTa.value = "Notes: {{existingNotes}}";
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warningBar.hidden, true);
  assert.equal(existingNotesChip.getAttribute("aria-pressed"), "true");
  assert.equal(existingNotesRow.hidden, false);
  assert.deepEqual(
    templatesStore.find((t) => t.id === "builtin-summary").inputs.existingNotes,
    {
      enabled: true,
      titlePattern: "",
      matchMode: "template",
      maxChars: 12000,
    },
  );
  existingNotesChip.click();
  assert.equal(warningBar.hidden, false);
  existingNotesChip.click();
  assert.equal(warningBar.hidden, true);

  // allTags only -> checks ONLY libraryAllTags, never libraryAllCollections
  promptTa.value = "All tags: {{allTags}}";
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warningBar.hidden, true);
  assert.equal(tagsCb.checked, true);
  assert.equal(colsCb.checked, false);
  let savedInputs = templatesStore.find(
    (t) => t.id === "builtin-summary",
  ).inputs;
  assert.equal(savedInputs.libraryAllTags, true);
  assert.equal(savedInputs.libraryAllCollections, false);

  // Unchecking tagsCb directly refreshes warning immediately
  tagsCb.checked = false;
  tagsCb.dispatchEvent(new Event("change"));
  assert.equal(warningBar.hidden, false);

  // allCollections only -> checks ONLY libraryAllCollections, never libraryAllTags
  promptTa.value = "All collections: {{allCollections}}";
  promptTa.dispatchEvent(new Event("input"));
  assert.equal(warningBar.hidden, false);
  warningBar.querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warningBar.hidden, true);
  assert.equal(tagsCb.checked, false);
  assert.equal(colsCb.checked, true);
  savedInputs = templatesStore.find((t) => t.id === "builtin-summary").inputs;
  assert.equal(savedInputs.libraryAllTags, false);
  assert.equal(savedInputs.libraryAllCollections, true);

  // Changing the independent collection checkbox immediately refresh warning
  colsCb.checked = false;
  colsCb.dispatchEvent(new Event("change"));
  assert.equal(warningBar.hidden, false);
  colsCb.checked = !colsCb.checked;
  colsCb.dispatchEvent(new Event("change"));
  assert.equal(warningBar.hidden, true);
  colsCb.checked = !colsCb.checked;
  colsCb.dispatchEvent(new Event("change"));
  assert.equal(warningBar.hidden, false);
});

test("Quick-adding existingNotes preserves prior filter config and mixed missing inputs sync across multiple steps", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const deepRead = templatesStore.find((t) => t.id === "builtin-deep-read");
  deepRead.inputs.metadataAndAbstract = false;
  deepRead.inputs.itemTags = false;
  deepRead.inputs.libraryAllTags = false;
  deepRead.inputs.libraryAllCollections = false;
  deepRead.inputs.existingNotes = {
    enabled: false,
    titlePattern: "^\\[笔记\\]",
    matchMode: "regex",
    maxChars: 6000,
  };
  deepRead.steps[0].promptTemplate =
    "{{authors}} {{itemTags}} {{existingNotes}} {{allTags}} {{field.publisher}} {{extra.Summary}}";
  deepRead.steps[1].promptTemplate = "{{authors}} {{allTags}}";

  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  const warnings = container.querySelectorAll(".ai-tpl-v2-vars-warning");
  assert.equal(warnings.length, 2);
  assert.equal(warnings[0].hidden, false);
  assert.equal(warnings[1].hidden, false);
  assert.equal(container.querySelector(".ai-tpl-v2-in-notes").hidden, true);

  // Trigger quick-add from step 0 -> restores all missing inputs and clears BOTH step warnings
  warnings[0].querySelector(".ai-tpl-v2-vars-warning__action").click();
  assert.equal(warnings[0].hidden, true);
  assert.equal(warnings[1].hidden, true);
  assert.equal(container.querySelector(".ai-tpl-v2-in-notes").hidden, false);
  assert.equal(
    container.querySelector("#setting-tpl-input-all-tags").checked,
    true,
  );
  assert.equal(
    container.querySelector("#setting-tpl-input-all-collections").checked,
    false,
  );

  const saved = templatesStore.find((t) => t.id === "builtin-deep-read");
  assert.equal(saved.inputs.metadataAndAbstract, true);
  assert.equal(saved.inputs.itemTags, true);
  assert.equal(saved.inputs.libraryAllTags, true);
  assert.equal(saved.inputs.libraryAllCollections, false);
  assert.deepEqual(saved.inputs.itemFields, ["publisher"]);
  assert.deepEqual(saved.inputs.extraKeys, ["Summary"]);
  assert.deepEqual(saved.inputs.existingNotes, {
    enabled: true,
    titlePattern: "^\\[笔记\\]",
    matchMode: "regex",
    maxChars: 6000,
  });
  // Prompts are never auto-modified
  assert.equal(
    saved.steps[0].promptTemplate,
    "{{authors}} {{itemTags}} {{existingNotes}} {{allTags}} {{field.publisher}} {{extra.Summary}}",
  );
});

test("Variable chips and insert panel options expose descriptive i18n tooltips for static, chapter, field, Extra, and step variables", async () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const deepRead = templatesStore.find((t) => t.id === "builtin-deep-read");
  deepRead.inputs.itemFields = ["publisher", "unknownCustomField"];
  deepRead.inputs.extraKeys = ["Summary"];
  deepRead.steps.push({
    id: "unnamed_step",
    name: "",
    mode: "single",
    sectionTitleTemplate: "",
    includeInMergedOutput: true,
    promptTemplate: "summarize",
  });
  deepRead.steps.push({
    id: "final_step",
    name: "最终汇总",
    mode: "single",
    sectionTitleTemplate: "",
    includeInMergedOutput: true,
    promptTemplate: "final",
  });

  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  assert.ok(container.querySelector(".ai-editor-menu .ai-tpl-var-chip"));

  const stepCards = container.querySelectorAll(".ai-tpl-v2-step-card");
  const getChipMap = (card) => {
    const map = new Map();
    const promptWrap = card.querySelector(".ai-tpl-v2-prompt-wrap");
    for (const btn of promptWrap.querySelectorAll(".ai-tpl-var-chip")) {
      map.set(btn.textContent, btn.title);
    }
    return map;
  };

  const expectedStaticTooltips = {
    "{{title}}": "settings-templates-v2-var-tip-title",
    "{{shortTitle}}": "settings-templates-v2-var-tip-short-title",
    "{{authors}}": "settings-templates-v2-var-tip-authors",
    "{{firstAuthor}}": "settings-templates-v2-var-tip-first-author",
    "{{year}}": "settings-templates-v2-var-tip-year",
    "{{publicationTitle}}": "settings-templates-v2-var-tip-publication-title",
    "{{abstract}}": "settings-templates-v2-var-tip-abstract",
    "{{doi}}": "settings-templates-v2-var-tip-doi",
    "{{itemType}}": "settings-templates-v2-var-tip-item-type",
    "{{templateName}}": "settings-templates-v2-var-tip-template-name",
    "{{date}}": "settings-templates-v2-var-tip-date",
    "{{existingNotes}}": "settings-templates-v2-var-tip-existing-notes",
    "{{itemTags}}": "settings-templates-v2-var-tip-item-tags",
    "{{allTags}}": "settings-templates-v2-var-tip-all-tags",
    "{{allCollections}}": "settings-templates-v2-var-tip-all-collections",
    "{{previousOutput}}": "settings-templates-v2-var-tip-previous-output",
    "{{mergedOutput}}": "settings-templates-v2-var-tip-merged-output",
    "{{stepName}}": "settings-templates-v2-var-tip-step-name",
    "{{chapter_index}}": "settings-templates-v2-var-tip-chapter-index",
    "{{chapter_title_zh}}": "settings-templates-v2-var-tip-chapter-title-zh",
    "{{chapter_title_en}}": "settings-templates-v2-var-tip-chapter-title-en",
  };

  const chapterChipMap = getChipMap(stepCards[1]);
  assert.equal(chapterChipMap.has("{{output_language}}"), false);
  assert.equal(chapterChipMap.has("{{title_zh}}"), false);
  assert.equal(chapterChipMap.has("{{title_en}}"), false);
  for (const [token, expectedKey] of Object.entries(expectedStaticTooltips)) {
    assert.equal(
      chapterChipMap.get(token),
      expectedKey,
      `tooltip for ${token}`,
    );
    assert.notEqual(chapterChipMap.get(token), token);
  }

  // Dynamic standard field (localized vs fallback) and Extra key tooltips
  assert.equal(
    chapterChipMap.get("{{field.publisher}}"),
    `settings-templates-v2-var-tip-field-localized:${JSON.stringify({
      label: "出版社",
      field: "publisher",
    })}`,
  );
  assert.equal(
    chapterChipMap.get("{{field.unknownCustomField}}"),
    `settings-templates-v2-var-tip-field:${JSON.stringify({
      field: "unknownCustomField",
    })}`,
  );
  assert.equal(
    chapterChipMap.get("{{extra.Summary}}"),
    `settings-templates-v2-var-tip-extra:${JSON.stringify({
      key: "Summary",
    })}`,
  );

  // Preceding step output chips: named vs unnamed
  const finalChipMap = getChipMap(stepCards[3]);
  assert.equal(
    finalChipMap.get("{{steps.plan.output}}"),
    `settings-templates-v2-var-tip-step-output-named:${JSON.stringify({
      name: "章节结构规划",
      id: "plan",
    })}`,
  );
  assert.equal(
    finalChipMap.get("{{steps.unnamed_step.output}}"),
    `settings-templates-v2-var-tip-step-output:${JSON.stringify({
      id: "unnamed_step",
    })}`,
  );

  // Editing preceding step name immediately updates downstream chip tooltip
  const planNameInput = container.querySelector("#setting-step-name-0");
  planNameInput.value = "新规划名称";
  planNameInput.dispatchEvent(new Event("input"));
  const updatedFinalChipMap = getChipMap(stepCards[3]);
  assert.equal(
    updatedFinalChipMap.get("{{steps.plan.output}}"),
    `settings-templates-v2-var-tip-step-output-named:${JSON.stringify({
      name: "新规划名称",
      id: "plan",
    })}`,
  );

  // Insert panel options also carry consistent tooltips
  stepCards[0].querySelector(".ai-tpl-v2-vars-insert-btn").click();
  await new Promise((r) => setTimeout(r, 10));
  const panel = body.querySelector(".ai-tpl-insert-panel");
  assert.ok(panel);
  assert.equal(
    panel.querySelector('[data-insert-field="publisher"]').title,
    `settings-templates-v2-var-tip-field-localized:${JSON.stringify({
      label: "出版社",
      field: "publisher",
    })}`,
  );
  assert.equal(
    panel.querySelector('[data-insert-field="abstractNote"]').title,
    "settings-templates-v2-var-tip-abstract",
  );
  assert.equal(
    panel.querySelector('[data-insert-extra="Summary"]').title,
    `settings-templates-v2-var-tip-extra:${JSON.stringify({
      key: "Summary",
    })}`,
  );
});

test("Chapter loop card hides planningPrompt, labels prompts, folds preferences, toggles confirm, pins chapter vars, and supports title template chips", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  // planningPrompt textarea is completely removed
  assert.equal(container.querySelector("#setting-step-plan-prompt-1"), null);

  const stepCards = container.querySelectorAll(".ai-tpl-v2-step-card");
  assert.equal(stepCards.length, 2);

  // Single step vs chapter_loop prompt labels
  assert.equal(
    stepCards[0].querySelector(".ai-tpl-v2-prompt-label")?.textContent,
    "settings-templates-v2-step-prompt-label",
  );
  assert.equal(
    stepCards[1].querySelector(".ai-tpl-v2-prompt-label")?.textContent,
    "settings-templates-v2-chapter-prompt-label",
  );
  assert.equal(
    stepCards[1].querySelector(".ai-tpl-v2-prompt-desc")?.textContent,
    "settings-templates-v2-chapter-prompt-desc",
  );

  // Chapter variables pinned at the start of the first row (collapsed)
  const firstRowChips = stepCards[1]
    .querySelector(".ai-tpl-v2-prompt-wrap")
    .querySelectorAll(".ai-tpl-var-chip")
    .map((el) => el.textContent);
  assert.deepEqual(firstRowChips.slice(0, 3), [
    "{{chapter_index}}",
    "{{chapter_title_zh}}",
    "{{chapter_title_en}}",
  ]);
  assert.equal(firstRowChips.includes("{{output_language}}"), false);

  // Planning preference disclosure starts collapsed when empty
  const planPrefDisclosure = stepCards[1].querySelector(
    ".ai-tpl-v2-plan-pref-disclosure .ai-disclosure",
  );
  assert.ok(planPrefDisclosure);
  assert.equal(planPrefDisclosure.classList.contains("is-expanded"), false);

  // Confirm chapters switch persists immediately
  const confirmToggle = container.querySelector(
    "#setting-step-confirm-chapters-1",
  );
  assert.ok(confirmToggle);
  confirmToggle.checked = true;
  confirmToggle.dispatchEvent(new Event("change"));
  assert.equal(
    savedTemplates.at(-1).steps[1].chapterConfig.confirmChaptersBeforeRun,
    true,
  );

  // Chapter title & step group title inputs both have clickable variable chips
  const chapterTitleInput = container.querySelector(
    "#setting-step-chapter-title-1",
  );
  assert.ok(chapterTitleInput);
  chapterTitleInput.value = "## ";
  chapterTitleInput.selectionStart = 3;
  chapterTitleInput.selectionEnd = 3;
  const chapterTitleWrap = chapterTitleInput.parentNode;
  const chapterTitleChipBtns =
    chapterTitleWrap.querySelectorAll(".ai-tpl-var-chip");
  assert.deepEqual(
    chapterTitleChipBtns.map((b) => b.textContent),
    [
      "{{chapter_index}}",
      "{{chapter_title_zh}}",
      "{{chapter_title_en}}",
      "{{stepName}}",
    ],
  );
  chapterTitleChipBtns[1].click();
  assert.equal(chapterTitleInput.value, "## {{chapter_title_zh}}");
  assert.equal(
    savedTemplates.at(-1).steps[1].chapterConfig.chapterTitleTemplate,
    "## {{chapter_title_zh}}",
  );
  assert.equal(
    chapterTitleChipBtns[1].title,
    "settings-templates-v2-var-tip-chapter-title-zh",
  );

  // Step group heading chip insertion
  const secInput = container.querySelector("#setting-step-section-title-1");
  assert.ok(secInput);
  secInput.value = "";
  secInput.selectionStart = 0;
  secInput.selectionEnd = 0;
  secInput.parentNode.querySelectorAll(".ai-tpl-var-chip")[0].click();
  assert.equal(secInput.value, "{{stepName}}");
  assert.equal(
    savedTemplates.at(-1).steps[1].sectionTitleTemplate,
    "{{stepName}}",
  );

  // Single step section heading chip insertion
  const singleSecInput = container.querySelector(
    "#setting-step-section-title-0",
  );
  assert.ok(singleSecInput);
  singleSecInput.value = "## ";
  singleSecInput.selectionStart = 3;
  singleSecInput.selectionEnd = 3;
  singleSecInput.parentNode.querySelectorAll(".ai-tpl-var-chip")[2].click();
  assert.equal(singleSecInput.value, "## {{date}}");

  // WriteNote titleTemplate variable chips
  const noteTitleInput = container.querySelector(
    "#setting-act-note-title-final-0",
  );
  assert.ok(noteTitleInput);
  const noteTitleLabel = container
    .querySelectorAll("label")
    .find((label) => label.getAttribute("for") === noteTitleInput.id);
  const noteTagsInput = container.querySelector(
    "#setting-act-note-tags-final-0",
  );
  const noteTagsLabel = container
    .querySelectorAll("label")
    .find((label) => label.getAttribute("for") === noteTagsInput.id);
  assert.equal(
    noteTitleLabel?.textContent,
    "settings-templates-v2-action-note-title-label",
  );
  assert.equal(
    noteTagsLabel?.textContent,
    "settings-templates-v2-action-note-tags-label",
  );
  assert.equal(
    noteTitleInput.placeholder,
    "settings-templates-v2-action-note-title-placeholder",
  );
  assert.equal(
    noteTagsInput.placeholder,
    "settings-templates-v2-action-note-tags-placeholder",
  );
  assert.equal(noteTitleInput.value, "[精读] {{title}}");
  assert.equal(noteTagsInput.value, "");
  noteTitleInput.value = "[AI] ";
  noteTitleInput.selectionStart = 5;
  noteTitleInput.selectionEnd = 5;
  const noteTitleRow = container.querySelector(
    ".ai-tpl-v2-action-card .ai-tpl-v2-title-vars-row",
  );
  assert.ok(noteTitleRow);
  const noteChips = noteTitleRow.querySelectorAll(".ai-tpl-var-chip");
  assert.deepEqual(
    noteChips.map((b) => b.textContent),
    [
      "{{citationKey}}",
      "{{title}}",
      "{{shortTitle}}",
      "{{firstAuthor}}",
      "{{year}}",
      "{{date}}",
      "{{templateName}}",
    ],
  );
  noteChips[3].click();
  assert.equal(noteTitleInput.value, "[AI] {{firstAuthor}}");
  assert.equal(
    savedTemplates.at(-1).finalActions[0].titleTemplate,
    "[AI] {{firstAuthor}}",
  );
});

test("running policy displays live outputs and checks the current item without saving", async () => {
  const selected = {
    isRegularItem: () => true,
    getField: () => "Selected title",
  };
  const { TemplatesSettingsPage, body, document, savedTemplates } =
    loadPageModule({
      selectedItems: [selected],
      inspectTemplateRun: async (draft, item) => {
        assert.equal(item, selected);
        return {
          shouldSkip: false,
          reason: "missing",
          outputs: [
            { label: draft.finalActions[0].titleTemplate, exists: false },
          ],
        };
      },
    });
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  const policies = container.querySelectorAll(
    "#setting-tpl-run-strategy .ai-segmented__item",
  );
  policies[0].click();
  assert.equal(savedTemplates.at(-1).runStrategy, "auto");
  const title = container.querySelector("#setting-act-note-title-final-0");
  title.value = "Updated report";
  title.dispatchEvent(new Event("input"));
  assert.match(
    container.querySelector(".ai-tpl-run-outputs").textContent,
    /Updated report/,
  );
  page.flushPendingSave();
  const before = savedTemplates.length;
  container.querySelector("#setting-tpl-run-preview").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(
    container.querySelector(".ai-tpl-run-preview").textContent,
    /Selected title.*missing.*Updated report/s,
  );
  assert.equal(savedTemplates.length, before);
  policies[1].click();
  assert.equal(savedTemplates.at(-1).runStrategy, "always");
  assert.ok(container.querySelector(".ai-tpl-run-outputs").hidden);
  policies[2].click();
  assert.equal(savedTemplates.at(-1).runStrategy, "custom");
});

test("Skip rule editor explains field, tag-prefix, and collection matching", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const template = templatesStore.find((t) => t.id === "builtin-summary");
  template.skipRules.conditions = [
    {
      type: "fieldNotEmpty",
      targetType: "extraKey",
      fieldName: "Research Status",
      enabled: true,
    },
    { type: "hasNonEmptyTags", ignorePrefixes: ["AI-"], enabled: true },
    {
      type: "inTargetCollections",
      rootCollectionId: 10,
      collectionIds: [20],
      enabled: true,
    },
  ];
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-summary");
  container.querySelector(".ai-tpl-v2-skip-summary").click();

  assert.ok(container.querySelector("#setting-skip-field-target-0"));
  assert.equal(
    container.querySelector("#setting-skip-field-name-0").value,
    "Research Status",
  );
  assert.equal(
    container.querySelector("#setting-skip-tag-prefixes-1").value,
    "AI-",
  );
  assert.equal(
    container.querySelector(".ai-tpl-v2-skip-collections-hint")?.textContent,
    "settings-templates-skip-collections-hint",
  );
  assert.match(
    container.querySelector(".ai-tpl-v2-skip-summary").textContent,
    /^settings-templates-v2-skip-summary-multi:/,
  );
});

test("Switching to chapter_loop initializes new defaults without planningPrompt and toggles concurrency visibility by contextPolicy", () => {
  const {
    TemplatesSettingsPage,
    document,
    body,
    templatesStore,
    savedTemplates,
  } = loadPageModule();
  const blankTpl = templatesStore.find((t) => t.id === "builtin-summary");
  blankTpl.steps[0].promptTemplate = "{{title}}\n\n{{abstract}}";

  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-summary");

  container
    .querySelectorAll("#setting-step-mode-0 .ai-segmented__item")[1]
    .click();

  const saved = savedTemplates.at(-1);
  assert.equal(saved.steps[0].mode, "chapter_loop");
  assert.equal("planningPrompt" in saved.steps[0].chapterConfig, false);
  assert.deepEqual(saved.steps[0].chapterConfig, {
    planningPreference: "",
    chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
    maxChapters: 12,
    contextPolicy: "full_history",
    concurrency: 1,
    confirmChaptersBeforeRun: false,
  });
  assert.ok(saved.steps[0].promptTemplate.includes("{{chapter_title_zh}}"));
  assert.ok(saved.steps[0].promptTemplate.includes("{{chapter_title_en}}"));

  // Sequential mode hides concurrency input and shows inline hint
  const concInput = container.querySelector("#setting-step-conc-0");
  const concField = concInput.parentNode;
  const concHint = container.querySelector(".ai-tpl-v2-chapter-inline-hint");
  const chapterBar = container.querySelector(".ai-tpl-v2-chapter-bar");
  assert.equal(concField.hidden, true);
  assert.equal(concHint.hidden, false);
  assert.equal(chapterBar.classList.contains("is-sequential"), true);

  // Switching context policy to "none" reveals concurrency input and hides hint
  const ctxOptions = container.querySelectorAll(
    "#setting-step-ctx-0 .ai-select__option",
  );
  assert.equal(ctxOptions.length, 2);
  ctxOptions[0].click();
  assert.equal(concField.hidden, false);
  assert.equal(concHint.hidden, true);
  assert.equal(chapterBar.classList.contains("is-sequential"), false);

  // Also verify modeSelect switching on a multi-step single step
  const deepRead = templatesStore.find((t) => t.id === "builtin-deep-read");
  deepRead.steps[0].promptTemplate = "";
  deepRead.steps[0].chapterConfig = undefined;
  page.selectTemplate("builtin-deep-read");
  const modeOptions = container.querySelectorAll(
    "#setting-step-mode-0 .ai-segmented__item",
  );
  assert.equal(modeOptions.length, 2);
  modeOptions[1].click(); // to chapter_loop
  const viaSelect = savedTemplates.at(-1).steps[0];
  assert.equal(viaSelect.mode, "chapter_loop");
  assert.equal("planningPrompt" in viaSelect.chapterConfig, false);
  assert.equal(
    viaSelect.chapterConfig.chapterTitleTemplate,
    "## {{chapter_index}}. {{chapter_title_zh}}",
  );
  assert.ok(viaSelect.promptTemplate.includes("{{chapter_title_zh}}"));
});

test("Non-empty planningPreference expands disclosure by default and locale strings reflect new contract", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const deepRead = templatesStore.find((t) => t.id === "builtin-deep-read");
  deepRead.steps[1].chapterConfig.planningPreference = "跳过致谢与参考文献";

  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  const planPrefDisclosure = container.querySelector(
    ".ai-tpl-v2-plan-pref-disclosure .ai-disclosure",
  );
  assert.ok(planPrefDisclosure);
  assert.equal(planPrefDisclosure.classList.contains("is-expanded"), true);

  const zhMain = readFileSync(
    new URL("../addon/locale/zh-CN/mainWindow.ftl", import.meta.url),
    "utf8",
  );
  const enMain = readFileSync(
    new URL("../addon/locale/en-US/mainWindow.ftl", import.meta.url),
    "utf8",
  );
  const zhPref = readFileSync(
    new URL("../addon/locale/zh-CN/preferences.ftl", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(zhMain, /settings-templates-v2-ctx-last-round/);
  assert.doesNotMatch(enMain, /settings-templates-v2-ctx-last-round/);
  assert.doesNotMatch(zhPref, /全文全文/);
});

test("Switching templates and deleting a step clear planningPreference expansion state", () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const deepRead = templatesStore.find((t) => t.id === "builtin-deep-read");
  const stepId = deepRead.steps[1].id;

  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  page.selectTemplate("builtin-deep-read");

  // User manually expands planningPreference disclosure
  const trigger = container.querySelector(
    ".ai-tpl-v2-plan-pref-disclosure .ai-disclosure__trigger",
  );
  assert.ok(trigger);
  trigger.click();
  assert.equal(page.analysis.touchedPlanPrefStepIds.has(stepId), true);
  assert.equal(page.analysis.expandedPlanPrefStepIds.has(stepId), true);

  // Switching template resets both expansion sets
  page.selectTemplate("builtin-summary");
  assert.equal(page.analysis.touchedPlanPrefStepIds.size, 0);
  assert.equal(page.analysis.expandedPlanPrefStepIds.size, 0);

  // Switching back and toggling again, then deleting the step removes its id
  page.selectTemplate("builtin-deep-read");
  const triggerAgain = container.querySelector(
    ".ai-tpl-v2-plan-pref-disclosure .ai-disclosure__trigger",
  );
  assert.ok(triggerAgain);
  triggerAgain.click();
  assert.equal(page.analysis.touchedPlanPrefStepIds.has(stepId), true);
  assert.equal(page.analysis.expandedPlanPrefStepIds.has(stepId), true);

  const stepCards = container.querySelectorAll(".ai-tpl-v2-step-card");
  assert.ok(stepCards[1]);
  const rightButtons = Array.from(
    stepCards[1].querySelectorAll(".ai-tpl-v2-step-card__right button"),
  );
  const targetDelete =
    rightButtons.find(
      (btn) =>
        btn.title === "settings-templates-step-delete" ||
        btn.getAttribute?.("aria-label") === "settings-templates-step-delete" ||
        btn.getAttribute?.("title") === "settings-templates-step-delete",
    ) || rightButtons.at(-1);
  assert.ok(targetDelete);
  targetDelete.click();
  assert.equal(page.analysis.touchedPlanPrefStepIds.has(stepId), false);
  assert.equal(page.analysis.expandedPlanPrefStepIds.has(stepId), false);
});

test("template system prompt modes and MinerU images persist and track visibility", async () => {
  const { TemplatesSettingsPage, document, body, templatesStore } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  const modes = container.querySelectorAll(
    "#setting-tpl-system-prompt-mode .ai-select__option",
  );
  const prompt = container.querySelector("#setting-tpl-system-prompt");
  assert.equal(
    prompt.parentNode.classList.contains("ai-tpl-v2-field--system-prompt"),
    true,
  );
  assert.equal(prompt.hidden, true);
  modes[1].click();
  assert.equal(prompt.hidden, false);
  prompt.value = "追加的系统指令";
  prompt.dispatchEvent(new Event("input"));
  prompt.dispatchEvent(new Event("blur"));
  assert.equal(templatesStore[0].systemPromptMode, "append");
  assert.equal(templatesStore[0].systemPrompt, "追加的系统指令");
  modes[2].click();
  assert.equal(templatesStore[0].systemPromptMode, "override");
  modes[0].click();
  assert.equal(prompt.hidden, true);
  assert.equal(templatesStore[0].systemPromptMode, "inherit");
  const toggle = container.querySelector("#setting-tpl-send-mineru-images");
  assert.equal(toggle.checked, true);
  toggle.checked = false;
  toggle.dispatchEvent(new Event("change"));
  assert.equal(templatesStore[0].sendMineruImages, false);
  const pdfOptions = container.querySelectorAll(
    "#setting-tpl-pdf-mode .ai-select__option",
  );
  pdfOptions[1].click();
  assert.equal(toggle.parentNode.parentNode.hidden, true);
  pdfOptions[2].click();
  assert.equal(toggle.parentNode.parentNode.hidden, true);
  pdfOptions[0].click();
  assert.equal(toggle.parentNode.parentNode.hidden, false);
});

test("Switching during an Extra scan saves the outgoing prompt and detaches its insert panel", async () => {
  const {
    TemplatesSettingsPage,
    document,
    body,
    savedTemplates,
    setListLibraryExtraKeysImpl,
  } = loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  let resolveScan;
  setListLibraryExtraKeysImpl(
    () =>
      new Promise((resolve) => {
        resolveScan = resolve;
      }),
  );
  const prompt = container.querySelector("#setting-step-prompt-0");
  prompt.value = "切换前的提示词 {{title}}";
  prompt.dispatchEvent(new Event("input"));
  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  assert.ok(body.querySelector("#setting-tpl-insert-custom-extra"));
  assert.equal(savedTemplates.length, 0);

  page.selectTemplate("builtin-deep-read");
  assert.equal(savedTemplates.length, 1);
  assert.equal(savedTemplates[0].id, "builtin-summary");
  assert.equal(savedTemplates[0].steps[0].promptTemplate, prompt.value);
  assert.equal(body.querySelector("#setting-tpl-insert-custom-extra"), null);

  resolveScan([{ key: "LateKey", count: 2 }]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(body.querySelector('[data-insert-extra="LateKey"]'), null);
  assert.equal(savedTemplates.length, 1);
  page.selectTemplate("builtin-summary");
  assert.equal(
    container.querySelector("#setting-step-prompt-0").value,
    prompt.value,
  );
  container.querySelector(".ai-tpl-v2-vars-insert-btn").click();
  assert.ok(body.querySelector('[data-insert-extra="LateKey"]'));
  await page.canLeave();
});

test("Step 3 writeMarkdown leaves skip rules unchanged, validates folderPath, and switches destination", async () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  const addMdBtn = container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-markdown",
    );
  assert.ok(addMdBtn);
  addMdBtn.click();

  assert.equal(savedTemplates.length, 0);
  const folderInput = container.querySelector("#setting-act-md-folder-final-1");
  const fileInput = container.querySelector("#setting-act-md-file-final-1");
  const folderErrEl = container
    .querySelectorAll(".ai-tpl-v2-inline-error")
    .find(
      (el) =>
        el.textContent === "settings-templates-v2-error-empty-markdown-folder",
    );
  assert.ok(folderInput);
  assert.ok(fileInput);
  assert.ok(folderErrEl);
  assert.equal(folderErrEl.hidden, false);
  assert.equal(fileInput.value, "{{citationKey}} - {{title}}.md");
  const hint = container
    .querySelectorAll(".ai-tpl-v2-hint")
    .find(
      (el) =>
        el.textContent === "settings-templates-v2-action-md-variable-hint",
    );
  assert.equal(hint.hidden, true);
  fileInput.value = "{{allTags}}.md";
  fileInput.dispatchEvent(new Event("input"));
  assert.equal(hint.hidden, false);
  fileInput.value = "{{citationKey}} - {{title}}.md";
  fileInput.dispatchEvent(new Event("input"));
  assert.equal(hint.hidden, true);

  folderInput.value = "/tmp/md-out";
  folderInput.dispatchEvent(new Event("input"));
  page.flushPendingSave();

  const saved = savedTemplates.at(-1);
  assert.ok(saved);
  assert.equal(saved.skipRules.enabled, true);
  assert.ok(
    !saved.skipRules.conditions.some((c) => c.type === "markdownExists"),
  );
  const mdAction = saved.finalActions.find((a) => a.type === "writeMarkdown");
  assert.ok(mdAction);
  assert.equal(mdAction.destination, "localFolder");
  assert.equal(mdAction.folderPath, "/tmp/md-out");

  const destBtns = container.querySelectorAll(".ai-segmented__item");
  const attDestBtn = destBtns.find(
    (b) =>
      b.textContent === "settings-templates-v2-action-md-dest-attachment" ||
      b.querySelector("span")?.textContent ===
        "settings-templates-v2-action-md-dest-attachment",
  );
  assert.ok(attDestBtn);
  attDestBtn.click();
  assert.equal(container.querySelector("#setting-act-md-folder-final-1"), null);
  assert.ok(container.querySelector("#setting-act-md-tags-final-1"));
});

test("taxonomy modes save independently and overwrite hides source removal", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  for (const kind of ["tags", "collections"]) {
    container
      .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
      .find(
        (btn) =>
          btn.querySelector("span")?.textContent ===
          "settings-templates-action-add-" + kind,
      )
      .click();
  }
  assert.equal(
    container.querySelectorAll(".ai-taxonomy .ai-disclosure").length,
    0,
  );
  assert.equal(
    container.querySelectorAll(".ai-taxonomy .ai-segmented").length,
    2,
  );
  assert.ok(container.querySelector("#setting-act-tag-ex-final-1"));
  assert.equal(container.querySelectorAll(".ai-taxonomy-hint").length, 0);
  const modes = () =>
    savedTemplates
      .at(-1)
      .finalActions.slice(1)
      .map((action) => action.writeMode);
  const choose = (id, index) =>
    container
      .querySelectorAll("#setting-act-" + id + " .ai-segmented__item")
      .at(index)
      .click();
  const showsSources = () =>
    container
      .querySelectorAll("label")
      .some(
        (label) =>
          label.textContent === "settings-templates-action-remove-sources",
      );
  assert.deepEqual(modes(), ["append", "append"]);
  assert.ok(showsSources());
  choose("assignCollections-mode-final-2", 1);
  assert.deepEqual(modes(), ["append", "overwrite"]);
  assert.equal(showsSources(), false);
  assert.equal(container.querySelectorAll(".ai-taxonomy-hint").length, 1);
  choose("addTags-mode-final-1", 1);
  choose("assignCollections-mode-final-2", 0);
  assert.deepEqual(modes(), ["overwrite", "append"]);
  assert.ok(showsSources());
});

test("compact collection selectors load on demand, search, remove chips and preserve the root selection", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule({
      collectionNodes: [
        { id: 4, path: "Research / AI" },
        { id: 5, path: "Research / HCI" },
        { id: 6, path: "Design" },
      ],
    });
  const container = document.createElement("div");
  body.appendChild(container);
  new TemplatesSettingsPage(container).render();
  container
    .querySelectorAll(".ai-tpl-v2-out-add .ai-btn")
    .find(
      (btn) =>
        btn.querySelector("span")?.textContent ===
        "settings-templates-action-add-collections",
    )
    .click();
  const last = () => savedTemplates.at(-1).finalActions.at(-1);
  const pickers = container.querySelectorAll(".ai-taxonomy-picker");
  assert.equal(pickers.length, 4);
  assert.equal(
    container.querySelectorAll(".ai-taxonomy-picker .ai-tpl-col-item").length,
    0,
  );
  const open = (wrapper) => {
    wrapper.querySelector(
      ".ai-taxonomy-trigger",
    ).popoverTargetElement.isConnected = true;
    const panel = wrapper.querySelector(
      ".ai-taxonomy-trigger",
    ).popoverTargetElement;
    panel.dispatchEvent(
      Object.assign(new Event("beforetoggle"), { newState: "open" }),
    );
    return panel;
  };
  const panel = open(pickers[0]);
  const search = panel.querySelector(".ai-search__input");
  search.value = "research";
  search.dispatchEvent(new Event("input"));
  const boxes = panel.querySelectorAll(".ai-tpl-col-item input");
  assert.equal(boxes.length, 2);
  for (const box of boxes) {
    box.checked = true;
    box.dispatchEvent(new Event("change"));
  }
  assert.deepEqual(last().scopeCollectionIds, [4, 5]);
  pickers[0]
    .querySelector(".ai-taxonomy-summary .ai-tpl-col-chip__remove")
    .click();
  assert.deepEqual(last().scopeCollectionIds, [5]);
  assert.equal(open(pickers[0]).querySelectorAll(".ai-tpl-col-item").length, 3);
  const creation = pickers[2].parentNode.parentNode;
  assert.equal(creation.hidden, true);
  const toggle = container.querySelector("#setting-act-col-create-sub-final-1");
  toggle.checked = true;
  toggle.dispatchEvent(new Event("change"));
  assert.equal(creation.hidden, false);
  const root = open(pickers[2]).querySelector(".ai-tpl-col-item input");
  root.checked = true;
  root.dispatchEvent(new Event("change"));
  assert.deepEqual(last().createUnderParentIds, [null]);
  assert.deepEqual(last().scopeCollectionIds, [5]);
});

test("editor folds independently, keeps draft state across redraws, and restores merged sources", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  const page = new TemplatesSettingsPage(container);
  page.render();
  const step = () => container.querySelector(".ai-tpl-v2-step-card");
  const note = () => container.querySelector(".ai-output");
  const fold = (el) => el.querySelector(".ai-editor-fold").click();
  const options = () =>
    note().querySelectorAll(
      "#setting-act-writeNote-step-final-0 .ai-select__option",
    );
  fold(step());
  assert.equal(step().classList.contains("is-folded"), true);
  assert.equal(note().classList.contains("is-folded"), false);
  assert.equal(savedTemplates.length, 0);
  options()[1].click();
  assert.equal(savedTemplates.at(-1).finalActions[0].contentSource, "step");
  assert.equal(savedTemplates.at(-1).finalActions[0].stepId, "summary");
  fold(note());
  assert.match(note().querySelector(".ai-editor-summary").textContent, / · /);
  page.render();
  assert.equal(note().classList.contains("is-folded"), true);
  fold(note());
  options()[0].click();
  const saved = savedTemplates.at(-1).finalActions[0];
  assert.equal(saved.contentSource, "merged");
  assert.equal(saved.stepId, undefined);
  const read = container.querySelector(".ai-tpl-v2-card");
  fold(read);
  assert.ok(read.classList.contains("is-folded"));
  page.selectTemplate("builtin-deep-read");
  assert.equal(step().classList.contains("is-folded"), false);
});

test("step tools duplicate without sharing edits; variable menu filters and zoom keeps the prompt", () => {
  const { TemplatesSettingsPage, document, body, savedTemplates } =
    loadPageModule();
  const container = document.createElement("div");
  body.appendChild(container);
  new TemplatesSettingsPage(container).render();
  const prompt = container.querySelector("#setting-step-prompt-0");
  const original = prompt.value;
  const tools = container.querySelector(".ai-tpl-v2-vars-container");
  tools.querySelector(".ai-btn--icon").click();
  assert.ok(prompt.classList.contains("is-zoomed"));
  assert.equal(prompt.value, original);
  const search = tools.querySelector(".ai-search__input");
  search.value = "{{year}}";
  search.dispatchEvent(new Event("input"));
  assert.deepEqual(
    tools
      .querySelectorAll(".ai-tpl-var-chip")
      .filter((el) => !el.hidden)
      .map((el) => el.textContent),
    ["{{year}}"],
  );
  container
    .querySelectorAll(".ai-tpl-v2-step-card__right button")
    .find(
      (el) =>
        el.querySelector("span")?.textContent === "settings-editor-copy-step",
    )
    .click();
  const steps = savedTemplates.at(-1).steps;
  assert.equal(steps.length, 2);
  assert.notEqual(steps[0].id, steps[1].id);
  assert.equal(steps[0].promptTemplate, steps[1].promptTemplate);
});

test("input groups stay visible and skip logic follows only enabled conditions", () => {
  const {
    TemplatesSettingsPage,
    body,
    document,
    templatesStore,
    savedTemplates,
  } = loadPageModule();
  const template = templatesStore.find((t) => t.id === "builtin-summary");
  template.inputs.itemFields = ["shortTitle", "publicationTitle"];
  template.skipRules.conditions.unshift({
    type: "hasNonEmptyTags",
    enabled: false,
    ignorePrefixes: ["AI-"],
  });
  const container = document.createElement("div");
  body.appendChild(container);
  new TemplatesSettingsPage(container).render();
  const labels = container.querySelectorAll(
    ".ai-field-menu .ai-taxonomy-summary .ai-tpl-col-chip__label",
  );
  assert.equal(labels[0].textContent, "短标题");
  container
    .querySelector(
      ".ai-field-menu .ai-taxonomy-summary .ai-tpl-col-chip__remove",
    )
    .click();
  assert.deepEqual(savedTemplates.at(-1).inputs.itemFields, [
    "publicationTitle",
  ]);
  const summary = container.querySelector(".ai-tpl-v2-skip-summary");
  const logic = container.querySelector(
    ".ai-tpl-v2-skip-bar__left .ai-segmented",
  );
  assert.match(summary.textContent, /skip-one.*skip-type-note/);
  summary.click();
  assert.ok(logic.hidden);
  assert.equal(container.querySelectorAll(".ai-rule-name").length, 2);
  const first = container.querySelector("#setting-skip-enabled-0");
  first.checked = true;
  first.dispatchEvent(new Event("change"));
  assert.equal(logic.hidden, false);
  logic.querySelectorAll(".ai-segmented__item")[1].click();
  assert.equal(savedTemplates.at(-1).skipRules.logic, "AND");
  const toggle = container.querySelector("#setting-tpl-skip-enabled");
  toggle.checked = false;
  toggle.dispatchEvent(new Event("change"));
  assert.ok(logic.hidden);
  assert.equal(summary.textContent, "settings-editor-skip-off");
  assert.equal(savedTemplates.at(-1).skipRules.conditions.length, 2);
});
