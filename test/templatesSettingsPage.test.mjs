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

function loadPageModule() {
  const { document, body } = createDomFixture();
  const loggedErrors = [];
  const savedTemplates = [];
  const prefs = new Map([
    ["outputLanguage", "简体中文"],
    ["temperature", "0.7"],
    ["topP", "1.0"],
    ["maxTokens", "8192"],
  ]);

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
          noteTags: ["AI-Template:builtin-summary", "AI-Summary"],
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
          sectionTitleTemplate: "### {{chapter_index}}. {{title_zh}}",
          includeInMergedOutput: true,
          promptTemplate: "精读《{{title}}》的「{{chapter_title}}」",
          chapterConfig: {
            planningPrompt: "plan {{title}}",
            maxChapters: 12,
            contextPolicy: "none",
            concurrency: 3,
          },
        },
      ],
      finalActions: [
        {
          type: "writeNote",
          titleTemplate: "[精读] {{title}}",
          noteTags: ["AI-Template:builtin-deep-read", "AI-DeepRead"],
          writeMode: "overwrite",
          contentSource: "merged",
          enableSlotResume: true,
        },
      ],
      registerStatusColumn: true,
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
      pdfProcessMode: "text",
    },
    {
      id: "ep-openai",
      name: "OpenAI Responses",
      providerType: "openai-responses",
      model: "gpt-4.1",
      reasoningEffort: "high",
      enabled: true,
      pdfProcessMode: "base64",
    },
  ];

  const clone = (v) => JSON.parse(JSON.stringify(v));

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
            getEffectivePdfProcessMode: (ep) => ep?.pdfProcessMode || "base64",
          },
        };
      }
      if (specifier.endsWith("/libraryStatusColumn")) {
        return { syncTemplateStatusColumns: () => {} };
      }
      if (specifier.endsWith("/zoteroItemTaxonomy")) {
        return { listLibraryCollections: () => [] };
      }
      if (specifier.endsWith("/templates/builtinTemplates")) {
        return {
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
              if (
                step.mode === "chapter_loop" &&
                !step.chapterConfig?.planningPrompt?.trim()
              ) {
                errs.push(`chapter_loop requires planningPrompt`);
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
      if (specifier.endsWith("/templates/types")) {
        return {
          getTemplateNoteTag: (id) => `AI-Template:${id}`,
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
  return {
    TemplatesSettingsPage,
    document,
    body,
    prefs,
    loggedErrors,
    savedTemplates,
    templatesStore,
  };
}

test("Single-step template renders 3 v2 cards, hides step shell, and collapses advanced options by default", async () => {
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
  assert.equal(container.querySelector(".ai-segmented__item"), null);
  assert.equal(container.querySelector(".ai-tpl-savebar"), null);

  // Single-page 3-card layout
  assert.equal(container.querySelectorAll(".ai-tpl-v2-card").length, 3);
  assert.equal(container.querySelectorAll(".ai-tpl-v2-step-card").length, 0);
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
  assert.equal(disclosures.length, 2);
  const [first, second] = disclosures;
  const trigger = first.querySelector(".ai-disclosure__trigger");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(first.classList.contains("is-expanded"), false);
  trigger.click();
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.equal(first.classList.contains("is-expanded"), true);
  assert.equal(second.classList.contains("is-expanded"), false);
  trigger.click();
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(first.classList.contains("is-expanded"), false);

  const css = readFileSync(
    new URL("../addon/content/zotero-aiuto-theme.css", import.meta.url),
    "utf8",
  );
  for (const scope of ["ai-tpl-v2-step-disclosure", "ai-tpl-v2-action-more"]) {
    const bodyRule = css.match(
      new RegExp(`\\.${scope} \\.ai-disclosure__body \\{([^}]*)\\}`),
    );
    assert.ok(bodyRule);
    assert.doesNotMatch(bodyRule[1], /display\s*:/);
    assert.match(
      css,
      new RegExp(
        `\\.${scope} \\.ai-disclosure\\.is-expanded \\.ai-disclosure__body \\{[^}]*display:\\s*flex`,
      ),
    );
  }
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
