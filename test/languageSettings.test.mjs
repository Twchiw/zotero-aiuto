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
  };
  const imports = {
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
      dataPage.applyImportedJson(importText);
    },
  };
}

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
