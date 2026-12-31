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
  const globals = {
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
        createLine() {
          return this;
        }
        show() {}
      },
    },
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  const locale = { getString: (id) => id };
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
    tasks: ["pending"],
    reloadSettings() {},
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
  const imports = {
    "../../llmEndpointManager": load("modules/llmEndpointManager", {
      "../utils/prefs": preferences,
      "../utils/locale": locale,
      "../utils/modelDefaults.json": {},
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
    customHeaders: "X-Key: local-header",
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
