import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { URL } from "node:url";
import vm from "node:vm";
import { transformSync } from "esbuild";

const { Event, EventTarget } = globalThis;

function settingsFixture(initialPrefs) {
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
    setTimeout() {},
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
    "../defaults/prompts/deep-read.json": JSON.parse(
      readFileSync(
        new URL("../src/defaults/prompts/deep-read.json", import.meta.url),
        "utf8",
      ),
    ),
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
    "../../../utils/promptLanguageSelect": load("utils/promptLanguageSelect", {
      "./prompts": prompts,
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
  dataPage.renderDefaultPromptLanguageSetting();
  dataPage.renderOutputLanguageSetting();
  return {
    queue,
    prefs,
    prompts,
    dataPage,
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

test("only changing the native template selector updates an untouched built-in prompt", () => {
  const { change, prefs, prompts } = settingsFixture({
    promptLanguage: "auto",
  });
  const original = prompts.getDefaultSummaryPrompt();
  prefs.set("summaryPrompt", original);
  prefs.set("promptVersion", 1);
  for (const language of ["中文", "English", "日本語", ""]) {
    change("outputLanguage", language);
    change("outputLanguage", language, "blur");
    assert.equal(prefs.get("outputLanguage"), language);
    assert.equal(prefs.get("promptLanguage"), "auto");
    assert.equal(prefs.get("summaryPrompt"), original);
    assert.equal(prefs.get("promptVersion"), 1);
  }
  change("outputLanguage", "English");
  change("promptLanguage", "zh-CN");
  assert.equal(prefs.get("summaryPrompt"), prompts.DEFAULT_SUMMARY_PROMPT);
  assert.equal(prefs.get("outputLanguage"), "English");
  prefs.set("summaryPrompt", "My own template");
  change("promptLanguage", "en-US");
  assert.equal(prefs.get("summaryPrompt"), "My own template");
});

test("language settings round-trip through export, reset and import, including older backups", async () => {
  const fixture = settingsFixture({
    promptLanguage: "zh-CN",
    summaryPrompt: "Custom",
  });
  const { change, dataPage, prefs, prompts } = fixture;
  change("outputLanguage", " 日本語 ");
  change("outputLanguageDomain", "law");
  const backup = fixture.exportJSON();
  const saved = {
    promptLanguage: "zh-CN",
    outputLanguage: "日本語",
    outputLanguageDomain: "law",
    summaryPrompt: "Custom",
  };
  for (const [key, value] of Object.entries(saved))
    assert.equal(JSON.parse(backup)[key], value);
  await dataPage.resetAll();
  assert.deepEqual(fixture.queue.tasks, []);
  assert.equal(prefs.get("promptLanguage"), "auto");
  assert.equal(prefs.get("summaryPrompt"), prompts.DEFAULT_SUMMARY_PROMPT_EN);
  assert.equal(prefs.get("outputLanguage"), "");
  assert.equal(prefs.get("outputLanguageDomain"), "general");
  fixture.importJSON(backup);
  for (const [key, value] of Object.entries(saved))
    assert.equal(prefs.get(key), value);
  fixture.importJSON(JSON.stringify({ promptLanguage: "en" }));
  assert.equal(prompts.getDefaultPromptLanguagePreference(), "en-US");
  assert.equal(prefs.get("outputLanguage"), "日本語");
  assert.equal(prefs.get("outputLanguageDomain"), "law");
});
