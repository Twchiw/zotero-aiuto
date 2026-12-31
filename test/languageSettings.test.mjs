import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { URL } from "node:url";
import vm from "node:vm";
import { transformSync } from "esbuild";

const { Event, EventTarget } = globalThis;

function settingsFixture(initialPrefs, globalAdvanced = false) {
  const prefs = new Map(Object.entries(initialPrefs));
  const preferences = {
    getPref: (key) => prefs.get(key),
    getUserPref: (key) => prefs.get(key),
    setPref: (key, value) => prefs.set(key, value),
    clearPref: (key) => prefs.delete(key),
  };
  let importText;
  const elements = [];
  function createElement(tag) {
    const attrs = new Map();
    const children = [];
    const classes = new Set();
    const element = Object.assign(new EventTarget(), {
      tag,
      value: "",
      style: { setProperty() {} },
      childNodes: children,
      className: "",
      classList: {
        add: (...names) => names.forEach((n) => classes.add(n)),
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
        children.push(child);
        return child;
      },
      append(...nodes) {
        nodes.forEach((n) => children.push(n));
      },
      remove() {},
      focus() {},
      click() {
        this.dispatchEvent(new Event("click"));
      },
      setAttribute(name, value) {
        attrs.set(name, String(value));
      },
      getAttribute(name) {
        return attrs.get(name) ?? null;
      },
      querySelector(selector) {
        const find = (node) => {
          for (const child of node.childNodes || []) {
            if (selector === "span" && child.tag === "span") {
              return child;
            }
            if (
              selector.startsWith(".") &&
              (child.className || "").split(/\s+/).includes(selector.slice(1))
            ) {
              return child;
            }
            const nested = find(child);
            if (nested) return nested;
          }
          return null;
        };
        return find(element);
      },
      querySelectorAll(selector) {
        if (selector === "div") {
          return children.filter((child) => child.tag === "div");
        }
        return [];
      },
    });
    elements.push(element);
    return element;
  }
  const head = createElement("head");
  const document = {
    head,
    body: createElement("body"),
    documentElement: createElement("html"),
    createElement,
    createElementNS: (_, tag) => createElement(tag),
    getElementById: () => null,
    addEventListener() {},
    removeEventListener() {},
  };
  const notifications = [];
  const globals = {
    URL,
    Zotero: {
      locale: "en-US",
      getMainWindow: () => ({ document }),
      Prefs: { clear() {} },
    },
    Services: {
      prompt: {
        confirm: () => true,
        prompt: (_window, _title, _label, text) => {
          text.value = importText;
          return true;
        },
      },
    },
    ztoolkit: {
      ProgressWindow: class {
        createLine(line) {
          notifications.push(line);
          return this;
        }
        show() {}
      },
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const locale = {
    getString: (id, options) =>
      options?.args?.count === undefined ? id : id + " " + options.args.count,
  };
  function load(path, imports) {
    const source = readFileSync(
      new URL("../src/" + path + ".ts", import.meta.url),
      "utf8",
    );
    const module = { exports: {} };
    vm.runInNewContext(
      transformSync(source, { loader: "ts", format: "cjs" }).code,
      {
        module,
        require: (key) => imports[key] || {},
        CustomEvent: globalThis.CustomEvent,
        ...globals,
      },
    );
    return module.exports;
  }
  const prompts = load("utils/prompts", {
    "./prefs": preferences,
    "./locale": locale,
  });
  const queue = {
    reloads: 0,
    tasks: ["pending"],
    reloadSettings() {
      this.reloads++;
    },
    async clearAll() {
      this.tasks.length = 0;
    },
  };
  const theme = load("modules/views/ui/theme", {
    "../../../../package.json": {
      config: { addonRef: "zotero-aiuto" },
    },
  });
  const icons = load("modules/views/ui/icons", {
    "./theme": theme,
  });
  const rawComponents = load("modules/views/ui/components", {
    "../../../utils/locale": locale,
    "./icons": icons,
    "./theme": theme,
  });
  const components = {
    ...rawComponents,
    openConfirmSheet: async () => true,
    openModalSheet: () => ({ close() {} }),
  };
  const scanner = {
    reloads: 0,
    reload() {
      this.reloads++;
    },
  };
  const imports = {
    "../../autoScanManager": {
      AutoScanManager: { getInstance: () => scanner },
    },
    "../../llmEndpointManager": load("modules/llmEndpointManager", {
      "../utils/prefs": preferences,
      "../utils/locale": locale,
      "../utils/modelDefaults.json": JSON.parse(
        readFileSync(
          new URL("../src/utils/modelDefaults.json", import.meta.url),
          "utf8",
        ),
      ),
      "./llmproviders/shared/reasoning": load(
        "modules/llmproviders/shared/reasoning",
        {},
      ),
    }),
    "../../taskQueue": { TaskQueueManager: { getInstance: () => queue } },
    "../../../utils/prefs": preferences,
    "../../../utils/prompts": prompts,
    "../../../utils/locale": locale,
    "../../../utils/modelDefaults.json": {},
    "../../../utils/outputLanguage": load("utils/outputLanguage", {
      "./prefs": preferences,
    }),
    "../ui/components": components,
    "../ui/icons": icons,
    "../ui/theme": theme,
  };
  const types = load("modules/templates/types", {});
  const builtin = load("modules/templates/builtinTemplates", {
    "../../utils/locale": locale,
    "../../utils/prompts": prompts,
    "./types": types,
  });
  imports["./settingsImport"] = load("modules/views/settings/settingsImport", {
    ...imports,
    "../../templates/types": types,
    "../../templates/templateOutputs": load(
      "modules/templates/templateOutputs",
      {
        "../../utils/locale": locale,
      },
    ),
    "../../templates/templateRenderer": load(
      "modules/templates/templateRenderer",
      {},
    ),
    "../../mineruConfig": load("modules/mineruConfig", {
      "../utils/locale": locale,
      "../utils/prefs": preferences,
    }),
    "../../llmproviders/shared/reasoning": load(
      "modules/llmproviders/shared/reasoning",
      {},
    ),
    "../../llmproviders/shared/requestHeaders": load(
      "modules/llmproviders/shared/requestHeaders",
      { "../../../utils/locale": locale },
    ),
    "../../templates/builtinTemplates": builtin,
    "../../templates/templateStore": load("modules/templates/templateStore", {
      "../../utils/locale": locale,
      "../../utils/prefs": preferences,
      "./builtinTemplates": builtin,
      "./types": types,
    }),
  });
  const { GeneralDataSettingsPage } = load(
    "modules/views/settings/GeneralDataSettingsPage",
    imports,
  );
  const dataPage = new GeneralDataSettingsPage(document.body);
  dataPage.render = () => {};
  const outputLanguage = imports["../../../utils/outputLanguage"];
  const { EndpointSettingsPanel } = load(
    "modules/views/ui/EndpointSettingsPanel",
    {
      "../../../utils/prefs": preferences,
      "../../../utils/prompts": prompts,
      "../../../utils/locale": locale,
      "../../../utils/outputLanguage": outputLanguage,
      "./components": components,
      "./theme": theme,
    },
  );
  const panel = Object.create(EndpointSettingsPanel.prototype);
  panel.pendingPrefs = new Map();
  panel.options = {};
  if (globalAdvanced) panel.buildGlobalAdvancedContent(document);
  else panel.appendOutputLanguageRows(document, document.body);
  return {
    queue,
    scanner,
    notifications,
    preferences,
    builtin,
    endpoints: imports["../../llmEndpointManager"].LLMEndpointManager,
    settingsImport: imports["./settingsImport"],
    prefs,
    elements,
    prompts,
    dataPage,
    panel,
    change(id, value, event = "change") {
      const element = elements.find((node) => node.id === "setting-" + id);
      if (typeof element.setValue === "function") {
        const dropdown = element.childNodes[1];
        const option = dropdown?.childNodes.find(
          (child) => child.getAttribute("data-value") === value,
        );
        if (option) {
          option.dispatchEvent(new Event("click"));
          return;
        }
      }
      element.value = value;
      element.dispatchEvent(new Event(event));
    },
    exportJSON() {
      dataPage.exportSettings();
      return elements.findLast((element) => element.tag === "textarea").value;
    },
    importJSON(text) {
      importText = text;
      return dataPage.applyImportedJson(importText);
    },
  };
}

test("invalid configuration cannot enable scanning or overwrite runtime data", () => {
  const fixture = settingsFixture({ autoScan: false, taskQueue: "pending" });
  const raw = JSON.stringify({
    autoScan: "maybe",
    taskQueue: "replaced",
    unknown: 1,
    mineruMaxImages: "invalid",
  });
  assert.throws(
    () => fixture.importJSON(raw),
    /autoScan[\s\S]*taskQueue[\s\S]*unknown[\s\S]*mineruMaxImages/,
  );
  assert.deepEqual(Object.fromEntries(fixture.prefs), {
    autoScan: false,
    taskQueue: "pending",
  });
});

test("preview and cancellation do not write or reload, confirmation counts changed settings", () => {
  const fixture = settingsFixture({ autoScan: false, theme: "auto" });
  const raw = JSON.stringify({
    autoScan: true,
    theme: "auto",
    mineruCustomApiUrl: "https://example.org/parse",
    mineruApiKey: "secret",
  });
  fixture.dataPage.importSettings();
  const textarea = fixture.elements.findLast((el) => el.tag === "textarea");
  textarea.value = raw;
  textarea.dispatchEvent(new Event("input"));
  const status = fixture.elements.find((el) =>
    el.className.includes("ai-json-status--ok"),
  );
  assert.match(
    status.textContent,
    /scan-warning[\s\S]*target-warning[\s\S]*https:\/\/example.org/,
  );
  assert.doesNotMatch(status.textContent, /secret|private/);
  const button = (key) =>
    fixture.elements.find(
      (el) =>
        el.tag === "button" &&
        el.childNodes.some((node) => node.textContent === key),
    );
  button("ui-confirm-cancel").click();
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.queue.reloads, 0);
  assert.equal(fixture.scanner.reloads, 0);
  fixture.dataPage.importSettings();
  const second = fixture.elements.findLast((el) => el.tag === "textarea");
  second.value = raw;
  second.dispatchEvent(new Event("input"));
  const confirm = fixture.elements.findLast(
    (el) =>
      el.tag === "button" &&
      el.childNodes.some(
        (node) => node.textContent === "settings-data-import-confirm",
      ),
  );
  assert.equal(confirm.disabled, false);
  confirm.click();
  assert.equal(
    fixture.notifications.at(-1).text,
    "settings-data-import-success 3",
  );
  assert.equal(fixture.prefs.get("autoScan"), true);
  assert.equal(fixture.scanner.reloads, 1);
  assert.equal(fixture.importJSON(raw).count, 0);
  assert.equal(fixture.queue.reloads, 1);
});

test("failed writes restore explicit and unset preferences without reloading services", () => {
  const fixture = settingsFixture({ autoScan: false, theme: "auto" });
  const write = fixture.preferences.setPref;
  fixture.preferences.setPref = (key, value) => {
    write(key, value);
    if (key === "theme" && value === "dark") throw new Error("write failed");
  };
  assert.throws(
    () =>
      fixture.importJSON(
        JSON.stringify({ autoScan: true, stream: true, theme: "dark" }),
      ),
    /theme.*import-write/,
  );
  assert.deepEqual(Object.fromEntries(fixture.prefs), {
    autoScan: false,
    theme: "auto",
  });
  assert.equal(fixture.queue.reloads, 0);
  assert.equal(fixture.scanner.reloads, 0);
});

test("stale previews and invalid numeric, endpoint and dependency values fail before writing", () => {
  const fixture = settingsFixture({ autoScan: false });
  const { previewSettings, applySettings } = fixture.settingsImport;
  const preview = previewSettings(JSON.stringify({ autoScan: true }));
  fixture.prefs.set("theme", "dark");
  assert.throws(() => applySettings(preview), /import-stale/);
  const bad = {
    theme: "invalid",
    mineruCustomApiUrl: "https://example.org/parse?token=private",
    mineruServiceMode: "custom",
    maxTokens: "1.5",
    temperature: "2.1",
    topP: "1.1",
    mineruMaxImages: -1,
    batchSize: "0",
    maxRetries: "3x",
    autoContinuationRounds: "11",
    llmEndpoints: JSON.stringify([
      {
        id: "a",
        name: "test",
        providerType: "openai",
        enabled: true,
        model: "test",
        apiUrl: "file:///bad",
        apiKey: "key",
      },
    ]),
    processingTemplates: JSON.stringify([{ id: "x", enabled: "false" }]),
    autoRunTemplateOrder: JSON.stringify([
      {
        templateId: "builtin-summary",
        enabled: true,
        dependsOnTemplateIds: ["builtin-summary"],
      },
    ]),
  };
  for (const [key, value] of Object.entries(bad)) {
    assert.throws(
      () =>
        fixture.importJSON(JSON.stringify({ autoScan: true, [key]: value })),
      new RegExp(key),
    );
  }
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.queue.reloads, 0);
});

test("valid built-in templates round trip and dangling references fail", () => {
  const fixture = settingsFixture({});
  const templates = fixture.builtin.getBuiltinProcessingTemplates();
  const raw = JSON.stringify({
    processingTemplates: JSON.stringify(templates),
    autoRunTemplateOrder: JSON.stringify(
      templates.map((t) => ({ templateId: t.id, enabled: true })),
    ),
  });
  assert.equal(fixture.importJSON(raw).count, 2);
  templates[0].endpointId = "absent";
  assert.throws(
    () =>
      fixture.importJSON(
        JSON.stringify({ processingTemplates: JSON.stringify(templates) }),
      ),
    /processingTemplates.*dependency/,
  );
});

test("shared configuration keeps the recipient MinerU mode and rejects invalid private values", () => {
  const source = settingsFixture({
    mineruServiceMode: "custom",
    mineruCustomApiUrl: "https://example.org/parse",
    theme: "dark",
  });
  const raw = source.exportJSON();
  assert.doesNotMatch(raw, /mineruServiceMode|mineruCustomApiUrl/);
  const fixture = settingsFixture({
    mineruServiceMode: "official",
    theme: "auto",
    llmEndpoints: "[]",
  });
  assert.equal(fixture.importJSON(raw).count, 1);
  assert.equal(fixture.prefs.get("mineruServiceMode"), "official");
  assert.throws(
    () =>
      fixture.importJSON(
        JSON.stringify({
          exportMode: "shared",
          theme: "light",
          autoScan: "maybe",
        }),
      ),
    /autoScan/,
  );
  assert.equal(fixture.prefs.get("theme"), "dark");
});

test("template chapter flags and final action step dependencies must be valid", () => {
  const fixture = settingsFixture({});
  const templates = fixture.builtin.getBuiltinProcessingTemplates();
  const chapter = templates
    .flatMap((t) => t.steps)
    .find((step) => step.mode === "chapter_loop");
  const check = () =>
    fixture.importJSON(
      JSON.stringify({ processingTemplates: JSON.stringify(templates) }),
    );
  chapter.chapterConfig.confirmChaptersBeforeRun = "maybe";
  assert.throws(check, /processingTemplates.*template/);
  chapter.chapterConfig.confirmChaptersBeforeRun = false;
  const action = templates[0].finalActions[0];
  action.contentSource = "step";
  delete action.stepId;
  assert.throws(check, /processingTemplates.*dependency/);
  action.stepId = templates[0].steps[0].id;
  assert.equal(check().count, 1);
});

test("backup drafts stay disabled until setup and unknown endpoint fields are rejected", () => {
  const fixture = settingsFixture({});
  const endpoint = fixture.endpoints.createEndpoint("openai");
  fixture.endpoints.saveEndpoints([endpoint]);
  const raw = fixture.dataPage.buildExportJson("backup");
  const received = settingsFixture({});
  assert.equal(received.importJSON(raw).needsSetup, true);
  assert.equal(
    JSON.parse(received.prefs.get("llmEndpoints"))[0].enabled,
    false,
  );
  const invalid = JSON.stringify({
    llmEndpoints: JSON.stringify([{ ...endpoint, taskQueue: "pending" }]),
  });
  assert.throws(
    () => received.importJSON(invalid),
    /llmEndpoints.*endpoint-invalid/,
  );
});

test("preview distinguishes endpoint paths and template bindings while hiding credentials", () => {
  const fixture = settingsFixture({});
  const endpoint = fixture.endpoints.createEndpoint("openai");
  endpoint.apiKey = "secret-key";
  endpoint.apiUrl = "https://example.org/v1/responses?token=secret-1";
  const templates = fixture.builtin.getBuiltinProcessingTemplates();
  fixture.prefs.set("llmEndpoints", JSON.stringify([endpoint]));
  fixture.prefs.set("processingTemplates", JSON.stringify(templates));
  templates[0].endpointId = endpoint.id;
  endpoint.apiUrl = "https://example.org/v1/other?token=secret-2";
  const raw = JSON.stringify({
    llmEndpoints: JSON.stringify([endpoint]),
    processingTemplates: JSON.stringify(templates),
  });
  const { previewSettings, describeChanges } = fixture.settingsImport;
  const text = describeChanges(previewSettings(raw));
  assert.match(text, /v1\/responses.*v1\/other/);
  assert.match(text, /import-route/);
  assert.ok(text.includes(templates[0].id + " → " + endpoint.id));
  assert.doesNotMatch(text, /secret|token/);
});

test("preview warns about automatic processing and PDF destination changes", () => {
  const order = [{ templateId: "builtin-summary", enabled: false }];
  const fixture = settingsFixture({
    autoScan: true,
    newTemplatePdfProcessMode: "text",
    autoRunTemplateOrder: JSON.stringify(order),
  });
  order[0].enabled = true;
  const raw = JSON.stringify({
    autoRunTemplateOrder: JSON.stringify(order),
    newTemplatePdfProcessMode: "mineru",
  });
  const { previewSettings, describeChanges } = fixture.settingsImport;
  const preview = describeChanges(previewSettings(raw));
  assert.match(preview, /target-warning/);
  assert.match(preview, /builtin-summary × → builtin-summary ✓/);
  assert.match(preview, /text → mineru/);
});

test("unknown nested keys and malformed aliases cannot enter template or order preferences", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  const check = (key, item) =>
    assert.throws(
      () =>
        fixture.importJSON(
          JSON.stringify({ autoScan: true, [key]: JSON.stringify([item]) }),
        ),
      new RegExp(key),
    );
  check("processingTemplates", { ...template, taskQueue: "pending" });
  check("processingTemplates", { ...template, identifierAliases: 123 });
  check("autoRunTemplateOrder", {
    templateId: template.id,
    enabled: true,
    taskQueue: "pending",
  });
  template.steps[0].taskQueue = "pending";
  check("processingTemplates", template);
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.queue.reloads, 0);
});

test("invalid condition payloads and identifier conflicts prevent automatic scanning", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  const raw = () =>
    JSON.stringify({
      autoScan: true,
      processingTemplates: JSON.stringify([template]),
    });
  template.skipRules.conditions = [
    { type: "noteExists", enabled: true, value: { taskQueue: "pending" } },
  ];
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*template/,
  );
  template.skipRules.conditions = [];
  template.identifierAliases = ["BUILTIN-DEEP-READ"];
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*identifier-duplicate/,
  );
  template.identifierAliases = [];
  template.identifier = " builtin-deep-read ";
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*identifier-duplicate/,
  );
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.scanner.reloads, 0);
});

test("template preview shows the effective PDF mode before and after an override", () => {
  const template = settingsFixture(
    {},
  ).builtin.getBuiltinProcessingTemplates()[0];
  const fixture = settingsFixture({
    newTemplatePdfProcessMode: "text",
    processingTemplates: JSON.stringify([template]),
  });
  template.pdfModeOverride = "mineru";
  const raw = JSON.stringify({
    processingTemplates: JSON.stringify([template]),
  });
  const { previewSettings, describeChanges } = fixture.settingsImport;
  assert.match(describeChanges(previewSettings(raw)), /PDF text.*PDF mineru/);
});

test("duplicate step IDs after trimming prevent automatic scanning", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  template.steps.push({ ...template.steps[0], id: " " + template.steps[0].id });
  assert.throws(
    () =>
      fixture.importJSON(
        JSON.stringify({
          autoScan: true,
          processingTemplates: JSON.stringify([template]),
        }),
      ),
    /processingTemplates.*template/,
  );
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.scanner.reloads, 0);
});

test("shared endpoints reject malformed or unknown fields before updating models", () => {
  const fixture = settingsFixture({});
  const ep = fixture.endpoints.createEndpoint("openai");
  fixture.endpoints.saveEndpoints([ep]);
  const before = fixture.prefs.get("llmEndpoints");
  for (const payload of [
    { apiUrl: 123 },
    { apiKey: {} },
    { customHeaders: false },
    { customHeaders: "{bad" },
    { taskQueue: "pending" },
  ]) {
    const raw = JSON.stringify({
      exportMode: "shared",
      llmEndpoints: JSON.stringify([{ ...ep, model: "changed", ...payload }]),
    });
    assert.throws(
      () => fixture.importJSON(raw),
      /llmEndpoints.*(endpoint-invalid|custom-headers-error-json)/,
    );
    assert.equal(fixture.prefs.get("llmEndpoints"), before);
  }
});

test("endpoint previews identify hidden query changes without exposing values", () => {
  const fixture = settingsFixture({});
  const ep = fixture.endpoints.createEndpoint("openai");
  ep.apiKey = "secret";
  ep.apiUrl = "https://example.org/v1?tenant=privateA";
  fixture.endpoints.saveEndpoints([ep]);
  ep.apiUrl = "https://example.org/v1?tenant=privateB";
  const { previewSettings, describeChanges } = fixture.settingsImport;
  const text = describeChanges(
    previewSettings(JSON.stringify({ llmEndpoints: JSON.stringify([ep]) })),
  );
  assert.match(text, /import-parameters/);
  assert.doesNotMatch(text, /tenant|privateA|privateB|secret/);
});

test("prompt references must point to an earlier step before automatic scanning can start", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  const step = template.steps[0];
  const raw = () =>
    JSON.stringify({
      autoScan: true,
      processingTemplates: JSON.stringify([template]),
      autoRunTemplateOrder: JSON.stringify([
        { templateId: template.id, enabled: true },
      ]),
    });
  for (const id of ["absent", step.id, "later"]) {
    step.promptTemplate = "Summarize: {{ steps." + id + ".output }}";
    assert.throws(
      () => fixture.importJSON(raw()),
      /processingTemplates.*dependency/,
    );
  }
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.scanner.reloads, 0);
  step.promptTemplate = "{{title}}";
  template.steps.push({
    ...step,
    id: "later",
    promptTemplate: "{{ steps." + step.id + ".output }}",
  });
  assert.equal(fixture.importJSON(raw()).count, 3);
});

test("output names require valid step references and preview identifies changed fields", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  fixture.prefs.set("processingTemplates", JSON.stringify([template]));
  const raw = () =>
    JSON.stringify({
      autoScan: true,
      processingTemplates: JSON.stringify([template]),
    });
  const note = template.finalActions[0];
  note.titleTemplate = "{{steps.absent.output}}";
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*dependency/,
  );
  note.titleTemplate = "{{steps.summary.output}}";
  template.finalActions.push({
    type: "writeMarkdown",
    destination: "attachment",
    fileNameTemplate: "{{steps.absent.output}}",
    writeMode: "overwrite",
    contentSource: "merged",
  });
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*dependency/,
  );
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.scanner.reloads, 0);
  template.finalActions.pop();
  const { previewSettings, describeChanges } = fixture.settingsImport;
  assert.match(
    describeChanges(previewSettings(raw())),
    /finalActions\[0\]\.titleTemplate/,
  );
  assert.equal(fixture.importJSON(raw()).count, 2);
});

test("active skip rules must reference an existing output after the title changes", () => {
  const fixture = settingsFixture({ autoScan: false });
  const template = fixture.builtin.getBuiltinProcessingTemplates()[0];
  const action = template.finalActions[0];
  const outputKey = () =>
    JSON.stringify(["", "writeNote", action.titleTemplate]);
  template.runStrategy = "custom";
  template.skipRules = {
    enabled: true,
    logic: "OR",
    conditions: [
      { type: "outputExists", enabled: true, outputKey: outputKey() },
    ],
  };
  action.titleTemplate = "{{steps.summary.output}}";
  const raw = () =>
    JSON.stringify({
      autoScan: true,
      processingTemplates: JSON.stringify([template]),
    });
  assert.throws(
    () => fixture.importJSON(raw()),
    /processingTemplates.*dependency/,
  );
  assert.equal(fixture.prefs.get("autoScan"), false);
  assert.equal(fixture.scanner.reloads, 0);
  template.skipRules.conditions[0].outputKey = outputKey();
  assert.equal(fixture.importJSON(raw()).count, 2);
});

test("active templates cannot depend on disabled pipeline entries", () => {
  const fixture = settingsFixture({ autoScan: false });
  const order = [
    { templateId: "builtin-summary", enabled: false },
    {
      templateId: "builtin-deep-read",
      enabled: true,
      dependsOnTemplateIds: ["builtin-summary"],
    },
  ];
  assert.throws(
    () =>
      fixture.importJSON(
        JSON.stringify({
          autoScan: true,
          autoRunTemplateOrder: JSON.stringify(order),
        }),
      ),
    /autoRunTemplateOrder.*dependency/,
  );
  assert.equal(fixture.prefs.get("autoScan"), false);
});

test("shared import rejects duplicate normalized IDs before writing preferences", () => {
  const fixture = settingsFixture({ temperature: "0.7" });
  const endpoint = {
    id: "one",
    providerType: "openai",
    name: "Example",
    model: "demo",
    enabled: true,
  };
  const shared = {
    exportMode: "shared",
    temperature: "1",
    llmEndpoints: JSON.stringify([endpoint, { ...endpoint, id: " one " }]),
  };
  assert.throws(
    () => fixture.importJSON(JSON.stringify(shared)),
    /settings-data-import-endpoint-conflict/,
  );
  assert.equal(fixture.prefs.get("temperature"), "0.7");
  assert.equal(fixture.prefs.has("llmEndpoints"), false);
});

test("output language persists across export, reset, and import", async () => {
  const fixture = settingsFixture({});
  fixture.change("outputLanguagePreset", "__custom__");
  fixture.change("outputLanguage", "日本語");
  const saved = JSON.parse(fixture.exportJSON());
  assert.equal(saved.outputLanguage, "日本語");
  assert.equal("promptLanguage" in saved, false);
  assert.equal("outputLanguageDomain" in saved, false);
  await fixture.dataPage.resetAll();
  assert.equal(fixture.prefs.get("outputLanguage"), "");
  fixture.importJSON(JSON.stringify(saved));
  assert.equal(fixture.prefs.get("outputLanguage"), "日本語");
});

test("shareable preview, clipboard and file omit secrets and local paths", () => {
  const endpoint = {
    id: "one",
    providerType: "openai",
    name: "Example",
    model: "demo",
    enabled: true,
    apiKey: "secret-key",
    customHeaders: "Authorization: secret-header",
    apiUrl:
      "https://secret-user:secret-pass@example.org/secret-path?token=secret-query",
    extra: { token: "secret-extra" },
  };
  const prefs = {
    llmEndpoints: JSON.stringify([endpoint]),
    mineruApiKey: "secret-official",
    mineruCustomApiKey: "secret-custom",
    mineruCustomApiUrl: "https://example.org/?key=secret-mineru",
    processingTemplates: JSON.stringify([
      { folderPath: "/Users/secret-local" },
    ]),
  };
  const fixture = settingsFixture(prefs);
  const button = (key) =>
    fixture.elements.find(
      (el) =>
        el.tag === "button" &&
        el.childNodes.some((node) => node.textContent === key),
    );
  let copied, downloaded;
  fixture.dataPage.copyText = async (_, text) => {
    copied = text;
    return true;
  };
  fixture.dataPage.saveJsonFile = async (_, text) => {
    downloaded = text;
    return "saved";
  };
  const preview = fixture.exportJSON();
  const checkOutputs = (expected) => {
    button("settings-data-export-copy").click();
    button("settings-data-export-download").click();
    assert.equal(copied, expected);
    assert.equal(downloaded, expected);
  };
  assert.doesNotMatch(preview, /secret-/);
  assert.equal(JSON.parse(JSON.parse(preview).llmEndpoints)[0].model, "demo");
  checkOutputs(preview);
  button("settings-data-export-backup").click();
  const textarea = fixture.elements.findLast((el) => el.tag === "textarea");
  assert.deepEqual(JSON.parse(textarea.value), prefs);
  assert.ok(
    fixture.elements.some(
      (el) => el.textContent === "settings-data-export-backup-description",
    ),
  );
  checkOutputs(textarea.value);
  button("settings-data-export-shared").click();
  assert.equal(textarea.value, preview);
  checkOutputs(preview);
});

test("shared import preserves local credentials and disables new endpoints", () => {
  const local = {
    id: "one",
    providerType: "openai",
    name: "Local",
    model: "demo",
    enabled: true,
    apiKey: "local-key",
    customHeaders: JSON.stringify({ "X-Key": "local-header" }),
    apiUrl: "https://local.example.org/v1",
  };
  const fixture = settingsFixture({
    llmEndpoints: JSON.stringify([local, { ...local, id: "other" }]),
    mineruApiKey: "local-official",
    mineruCustomApiKey: "local-custom",
    mineruCustomApiUrl: "https://local.example.org/mineru",
  });
  const shared = {
    exportMode: "shared",
    mineruApiKey: "",
    mineruCustomApiKey: "",
    mineruCustomApiUrl: "",
    llmEndpoints: JSON.stringify([
      {
        ...local,
        model: "updated",
        apiUrl: "https://remote.example.org",
        apiKey: "",
        customHeaders: "",
      },
      { ...local, id: "new" },
    ]),
  };
  assert.equal(fixture.importJSON(JSON.stringify(shared)).needsSetup, true);
  const [matched, added, other] = JSON.parse(fixture.prefs.get("llmEndpoints"));
  assert.equal(matched.model, "updated");
  assert.equal(matched.apiUrl, local.apiUrl);
  assert.equal(matched.apiKey, local.apiKey);
  assert.equal(matched.customHeaders, local.customHeaders);
  assert.equal(added.enabled, false);
  assert.equal(added.apiKey, "");
  assert.equal(other.apiKey, local.apiKey);
  assert.equal(fixture.prefs.get("mineruApiKey"), "local-official");
  assert.equal(fixture.prefs.get("mineruCustomApiKey"), "local-custom");
  assert.equal(
    fixture.prefs.get("mineruCustomApiUrl"),
    "https://local.example.org/mineru",
  );
});

test("configuration exports omit the retired note rendering theme", () => {
  const fixture = settingsFixture({ markdownTheme: "redstriking" });
  const saved = JSON.parse(fixture.exportJSON());
  assert.equal("markdownTheme" in saved, false);
});

test("global output language presets and pending custom input save correctly", () => {
  const fixture = settingsFixture({ outputLanguage: "English" });
  fixture.change("outputLanguagePreset", "简体中文");
  assert.equal(fixture.prefs.get("outputLanguage"), "简体中文");
  fixture.change("outputLanguagePreset", "__custom__");
  fixture.change("outputLanguage", "  Français  ", "input");
  fixture.panel.flushPendingPersist();
  assert.equal(fixture.prefs.get("outputLanguage"), "Français");
  fixture.change("outputLanguagePreset", "");
  assert.equal(fixture.prefs.get("outputLanguage"), "");
});

test("global prompt reset and text limit persist valid values", () => {
  const fixture = settingsFixture(
    { globalSystemPrompt: "custom", maxTextChars: 500000 },
    true,
  );
  fixture.change("globalSystemPrompt", "updated", "input");
  fixture.panel.flushPendingPersist();
  assert.equal(fixture.prefs.get("globalSystemPrompt"), "updated");
  const reset = fixture.elements.find(
    (el) =>
      el.tag === "button" &&
      el.childNodes.some(
        (node) => node.textContent === "settings-global-system-prompt-reset",
      ),
  );
  reset.click();
  assert.equal(fixture.prefs.get("globalSystemPrompt"), "");
  const prompt = fixture.elements.find(
    (el) => el.id === "setting-globalSystemPrompt",
  );
  assert.equal(prompt.value, fixture.prompts.DEFAULT_SYSTEM_ROLE_PROMPT);
  assert.equal(reset.disabled, true);
  fixture.change("maxTextChars", "0");
  assert.equal(fixture.prefs.get("maxTextChars"), 0);
  fixture.change("maxTextChars", "123.9");
  assert.equal(fixture.prefs.get("maxTextChars"), 123);
  fixture.change("maxTextChars", "-5");
  assert.equal(fixture.prefs.get("maxTextChars"), 123);
});

test("global prompt displays the effective default and retains custom edits", () => {
  for (const saved of [undefined, "", "   "]) {
    const fixture = settingsFixture({ globalSystemPrompt: saved }, true);
    const prompt = fixture.elements.find(
      (el) => el.id === "setting-globalSystemPrompt",
    );
    assert.equal(prompt.value, fixture.prompts.DEFAULT_SYSTEM_ROLE_PROMPT);
    assert.equal(fixture.prefs.get("globalSystemPrompt"), saved);
    prompt.dispatchEvent(new Event("blur"));
    assert.equal(fixture.prefs.get("globalSystemPrompt"), "");
    fixture.change("globalSystemPrompt", "custom", "input");
    fixture.panel.flushPendingPersist();
    assert.equal(fixture.prefs.get("globalSystemPrompt"), "custom");
    fixture.change("globalSystemPrompt", "  ", "blur");
    assert.equal(prompt.value, fixture.prompts.DEFAULT_SYSTEM_ROLE_PROMPT);
    assert.equal(fixture.prompts.getGlobalSystemPrompt(), prompt.value);
  }
  const custom = settingsFixture({ globalSystemPrompt: "custom" }, true);
  assert.equal(
    custom.elements.find((el) => el.id === "setting-globalSystemPrompt").value,
    "custom",
  );
});

test("resetting a pending global prompt edit keeps the default after reopening", async () => {
  const fixture = settingsFixture({ globalSystemPrompt: "custom" }, true);
  fixture.change("globalSystemPrompt", "pending edit", "input");
  const reset = fixture.elements.find(
    (el) =>
      el.tag === "button" &&
      el.childNodes.some(
        (node) => node.textContent === "settings-global-system-prompt-reset",
      ),
  );
  reset.click();
  await new Promise((resolve) => globalThis.setTimeout(resolve, 500));
  assert.equal(fixture.prefs.get("globalSystemPrompt"), "");
  const reopened = settingsFixture(Object.fromEntries(fixture.prefs), true);
  assert.equal(
    reopened.elements.find((el) => el.id === "setting-globalSystemPrompt")
      .value,
    reopened.prompts.DEFAULT_SYSTEM_ROLE_PROMPT,
  );
});
