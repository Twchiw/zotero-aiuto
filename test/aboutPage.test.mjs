import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { build, transform } from "esbuild";
import { URL } from "node:url";
import { Buffer } from "node:buffer";

const NodeEvent = globalThis.Event;
const NodeEventTarget = globalThis.EventTarget;
const NodeAbortController = globalThis.AbortController;

const checkerBundle = await build({
  entryPoints: [
    new URL("../src/modules/updateChecker.ts", import.meta.url).pathname,
  ],
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
});
const checker = await import(
  `data:text/javascript;base64,${Buffer.from(checkerBundle.outputFiles[0].text).toString("base64")}`
);

class FixtureNode extends NodeEventTarget {
  constructor(tag, doc, text = "") {
    super();
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.parentNode = null;
    this.childNodes = [];
    this.attributes = new Map();
    this.classes = new Set();
    this.className = "";
    this.disabled = false;
    this._text = text;
    this.classList = {
      add: (...names) => names.forEach((name) => this.classes.add(name)),
      remove: (...names) => names.forEach((name) => this.classes.delete(name)),
      contains: (name) => this.classes.has(name),
      toggle: (name, force) => {
        const enabled = force === undefined ? !this.classes.has(name) : force;
        if (enabled) this.classes.add(name);
        else this.classes.delete(name);
        return enabled;
      },
    };
  }
  set textContent(value) {
    this.childNodes = [];
    this._text = String(value ?? "");
  }
  get textContent() {
    return (
      this._text +
      this.childNodes.map((child) => child.textContent ?? "").join("")
    );
  }
  appendChild(node) {
    this._text = "";
    node.parentNode = this;
    this.childNodes.push(node);
    return node;
  }
  append(...nodes) {
    for (const node of nodes)
      this.appendChild(
        typeof node === "string"
          ? this.ownerDocument.createTextNode(node)
          : node,
      );
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }
  get isConnected() {
    return (
      this === this.ownerDocument.body || Boolean(this.parentNode?.isConnected)
    );
  }
  click() {
    this.dispatchEvent(new NodeEvent("click"));
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector) {
    const result = [];
    const match = (node) =>
      selector.startsWith(".")
        ? String(node.className ?? "")
            .split(/\s+/)
            .includes(selector.slice(1))
        : String(node.tagName ?? "").toLowerCase() === selector.toLowerCase();
    const visit = (node) => {
      for (const child of node.childNodes) {
        if (match(child)) result.push(child);
        if (child.childNodes) visit(child);
      }
    };
    visit(this);
    return result;
  }
}

function makeDocument() {
  const doc = {
    createElement: (tag) => new FixtureNode(tag, doc),
    createElementNS: (_namespace, tag) => new FixtureNode(tag, doc),
    createTextNode: (text) => ({ textContent: String(text), parentNode: null }),
  };
  doc.body = new FixtureNode("body", doc);
  doc.defaultView = { open() {} };
  return doc;
}

const strings = {
  "settings-about-subtitle": "AI-powered reading assistant",
  "settings-about-check-updates": "Check for updates",
  "settings-about-checking": "Checking…",
  "settings-about-project": "Project",
  "settings-about-license": "License",
  "settings-about-links-label": "Project links",
  "settings-about-open-release": "Open release page",
  "settings-about-up-to-date": "You are up to date ({ $version })",
  "settings-about-update-available": "Version { $version } is available",
  "settings-about-update-failed": "Update check failed",
};
function getString(id, options) {
  let value = strings[id] ?? id;
  for (const [key, replacement] of Object.entries(options?.args ?? {}))
    value = value.replace(`{ $${key} }`, replacement);
  return value;
}
function createElement(doc, tag, options = {}) {
  const node = doc.createElement(tag);
  node.className = options.className ?? "";
  node._text = options.textContent ?? "";
  for (const [key, value] of Object.entries(options.attributes ?? {}))
    node.setAttribute(key, value);
  for (const child of options.children ?? [])
    if (child) node.appendChild(child);
  return node;
}
function createIcon(name, { className = "", doc }) {
  const icon = createElement(doc, "svg", {
    className: `ai-icon ${className}`.trim(),
  });
  icon.setAttribute("data-icon", name);
  return icon;
}
function createButton({ label, icon, className = "", doc, onClick }) {
  const button = createElement(doc, "button", {
    className: `ai-btn ${className}`.trim(),
    attributes: { type: "button" },
  });
  if (icon) button.appendChild(createIcon(icon, { doc }));
  if (label) button.appendChild(doc.createTextNode(label));
  if (onClick) button.addEventListener("click", onClick);
  return button;
}

async function loadCjs(path, imports, globals = {}) {
  const source = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
  const js = (await transform(source, { loader: "ts", format: "cjs" })).code;
  const module = { exports: {} };
  vm.runInNewContext(
    js,
    {
      module,
      exports: module.exports,
      require: (key) => imports[key] ?? {},
      AbortController: NodeAbortController,
      ...globals,
    },
    { filename: path },
  );
  return module.exports;
}

const aboutModule = await loadCjs("src/modules/views/settings/AboutPage.ts", {
  "../../../../package.json": {
    config: { addonRef: "zotero-aiuto" },
    license: "AGPL-3.0-or-later",
  },
  "../../../utils/locale": { getString },
  "../../updateChecker": {
    checkForPluginUpdate: checker.checkForPluginUpdate,
    getInstalledAddonVersion: checker.getInstalledAddonVersion,
    getPluginRepoLinks: checker.getPluginRepoLinks,
  },
  "../ui/components": { createButton },
  "../ui/icons": { createIcon },
  "../ui/theme": { createHtmlElement: createElement },
});
const { AboutPage } = aboutModule;

test("version parser validates input and compares build and prerelease identifiers", () => {
  assert.equal(checker.isValidVersion("1.0.0"), true);
  for (const invalid of [
    "bad",
    "",
    "v",
    "1..0",
    "1.0.0-",
    "1.0.0-beta..1",
    "1.0.0+",
  ])
    assert.equal(checker.isValidVersion(invalid), false, invalid);
  assert.equal(checker.compareVersions("1.0.0-beta-1", "1.0.0-beta-2"), -1);
  assert.equal(checker.compareVersions("1.0.0+build-a", "1.0.0"), 0);
});

test("release URLs reject unsafe protocols, hosts, and traversal and use safe fallbacks", () => {
  const links = checker.getPluginRepoLinks();
  const fallback = `${links.repoUrl}/releases/tag/v1.2.3`;
  for (const hostile of [
    "javascript:void(0)",
    "https://evil.example/Twchiw/zotero-aiuto/releases/tag/v1.2.3",
    "https://github.com:8443/Twchiw/zotero-aiuto/releases/tag/v1.2.3",
    "https://github.com/Twchiw/zotero-aiuto/releases/../issues",
    "https://github.com/Twchiw/zotero-aiuto/releases/../releases/tag/v1.2.3",
    "https://github.com/Twchiw/zotero-aiuto/releases/%2e%2e%2fissues",
    "https://github.com/Twchiw/zotero-aiuto/releases/%2e%2e/tag/v1.2.3",
  ])
    assert.equal(checker.sanitizeReleaseUrl(hostile, links, "1.2.3"), fallback);
  assert.equal(
    checker.sanitizeReleaseUrl(
      "https://github.com/tWChiW/ZOTERO-AIUTO/releases/tag/v1.2.3",
      links,
    ),
    "https://github.com/tWChiW/ZOTERO-AIUTO/releases/tag/v1.2.3",
  );
  assert.equal(
    checker.parseGithubLatestRelease(
      { tag_name: "v1.2.3", html_url: "javascript:void(0)" },
      links.releasesUrl,
      links,
    ).releaseUrl,
    fallback,
  );
});

test("invalid GitHub versions (including double-v) trigger manifest fallback; invalid local or dual sources reject", async () => {
  let calls = 0;
  const result = await checker.checkForPluginUpdate({
    currentVersion: "1.0.0",
    fetchJson: async () =>
      ++calls === 1
        ? {
            tag_name: "vv2.0.0",
            html_url: "https://github.com/Twchiw/zotero-aiuto/releases",
          }
        : {
            addons: {
              "zotero-aiuto@github.com": {
                updates: [{ version: "1.0.1", update_link: "x" }],
              },
            },
          },
  });
  assert.equal(calls, 2);
  assert.equal(result.latestVersion, "1.0.1");
  await assert.rejects(
    checker.checkForPluginUpdate({
      currentVersion: "bad",
      fetchJson: async () => ({ tag_name: "v2.0.0" }),
    }),
    /invalid_current_version/,
  );
  await assert.rejects(
    checker.checkForPluginUpdate({
      fetchJson: async (url) =>
        url.includes("api.github.com")
          ? { tag_name: "bad" }
          : {
              addons: {
                "zotero-aiuto@github.com": {
                  updates: [{ version: "still-bad", update_link: "x" }],
                },
              },
            },
    }),
    /missing_valid/,
  );
});

test("manifest filters malformed versions and returns only safe constructed release URLs", () => {
  const parsed = checker.parseUpdateManifestLatestRelease(
    {
      addons: {
        id: {
          updates: [
            { version: "bad", update_link: "x" },
            { version: "1.0.0+build-a", update_link: "x" },
            { version: "2.0.0-beta..1", update_link: "x" },
          ],
        },
      },
    },
    "id",
    "https://github.com/Twchiw/zotero-aiuto",
  );
  assert.equal(parsed.latestVersion, "1.0.0+build-a");
  assert.equal(
    parsed.releaseUrl,
    "https://github.com/Twchiw/zotero-aiuto/releases/tag/v1.0.0+build-a",
  );
  assert.equal(
    checker.parseUpdateManifestLatestRelease(
      { addons: { id: { updates: [{ version: "bad", update_link: "x" }] } } },
      "id",
      "https://github.com/Twchiw/zotero-aiuto",
    ),
    null,
  );
});

test("Zotero HTTP request receives canceller and rejects immediately on abort", async () => {
  let cancelCount = 0;
  globalThis.Zotero = {
    HTTP: {
      request(_method, _url, options) {
        options.cancellerReceiver(() => {
          cancelCount++;
        });
        return new Promise(() => {});
      },
    },
  };
  const controller = new NodeAbortController();
  const pending = checker.defaultFetchJson("https://github.com", {
    signal: controller.signal,
    timeoutMs: 10000,
  });
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(cancelCount, 1);
  delete globalThis.Zotero;
});

test("bootstrap creates the sandbox before publishing its version", async () => {
  const source = await readFile(
    new URL("../addon/bootstrap.js", import.meta.url),
    "utf8",
  );
  let installedVersion;
  const scope = {};
  const sandbox = {
    APP_STARTUP: 1,
    ChromeUtils: {
      importESModule: () => ({ Services: { io: { newURI: (uri) => uri } } }),
    },
    Zotero: {
      version: "11.0",
      PreferencePanes: { register() {} },
      ItemTreeManager: { registerColumn() {} },
      getMainWindow: () => ({ console: globalThis.console }),
      debug() {},
      logError() {},
      __addonInstance__: null,
    },
    Components: {
      classes: {
        "@mozilla.org/addons/addon-manager-startup;1": {
          getService: () => ({ registerChrome: () => ({ destruct() {} }) }),
        },
      },
      interfaces: { amIAddonManagerStartup: {} },
      utils: {
        Sandbox: function Sandbox() {
          return scope;
        },
      },
    },
    Services: {
      io: { newURI: (uri) => uri },
      scriptSecurityManager: { getSystemPrincipal: () => ({}) },
      scriptloader: {
        loadSubScriptWithOptions(_uri, opts) {
          installedVersion = opts.target.addonVersion;
          sandbox.Zotero.__addonInstance__ = {
            data: { version: installedVersion },
            hooks: { onStartup: async () => {} },
          };
        },
      },
    },
    IOUtils: {},
    PathUtils: {},
    Localization: {},
  };
  vm.runInNewContext(source, sandbox);
  await sandbox.startup(
    { id: "test", version: "26.1227.9", rootURI: "file:///addon/" },
    1,
  );
  assert.equal(installedVersion, "26.1227.9");
  assert.equal(sandbox.Zotero.__addonInstance__.data.version, "26.1227.9");
  assert.equal(scope.addonVersion, "26.1227.9");
  scope.addon = { data: { version: scope.addonVersion } };
  globalThis._globalThis = scope;
  assert.equal(checker.getInstalledAddonVersion(), "26.1227.9");
  delete globalThis._globalThis;
});

function setupAbout(dependencies = {}) {
  const doc = makeDocument();
  const container = doc.createElement("main");
  doc.body.appendChild(container);
  const opened = [];
  const page = new AboutPage(container, {
    getVersion: () => "26.1227.9",
    openUrl: (url) => opened.push(url),
    ...dependencies,
  });
  page.render();
  return { doc, container, page, opened };
}
const settle = () =>
  new Promise((resolve) => globalThis.setTimeout(resolve, 0));

test("AboutPage renders identity, badges, description, update button, and two icon link rows", () => {
  const { container } = setupAbout();
  assert.equal(container.querySelector("img").getAttribute("alt"), "Aiuto");
  assert.equal(container.querySelector("h2").textContent, "Aiuto");
  assert.match(
    container.querySelector(".ai-about-hero__badges").textContent,
    /v26\.1227\.9.*AGPL-3\.0-or-later/,
  );
  assert.equal(
    container.querySelector(".ai-about-hero__subtitle").textContent,
    strings["settings-about-subtitle"],
  );
  assert.equal(
    container.querySelector(".ai-about-update__button").textContent,
    "Check for updates",
  );
  const rows = container.querySelectorAll(".ai-about-link");
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map((row) => row.querySelector(".ai-about-link__label").textContent),
    ["Project", "License"],
  );
  assert.deepEqual(
    rows.map((row) => row.querySelector(".ai-icon").getAttribute("data-icon")),
    ["github", "scale"],
  );
  assert.equal(
    rows[0].querySelectorAll(".ai-icon").at(-1).getAttribute("data-icon"),
    "external-link",
  );
});

test("AboutPage drives update states, blocks re-entry, opens safe release URL, and retries failures", async () => {
  let resolveUpdate;
  let attempts = 0;
  const { container, opened } = setupAbout({
    checkUpdate: () => {
      attempts++;
      if (attempts === 1)
        return new Promise((resolve) => {
          resolveUpdate = resolve;
        });
      if (attempts === 2)
        return Promise.resolve({
          status: "update-available",
          currentVersion: "26.1227.9",
          latestVersion: "26.1227.10",
          releaseUrl:
            "https://github.com/Twchiw/zotero-aiuto/releases/tag/v26.1227.10",
        });
      if (attempts === 3) throw new Error("offline");
      return Promise.resolve({
        status: "up-to-date",
        currentVersion: "26.1227.9",
        latestVersion: "26.1227.9",
        releaseUrl: "",
      });
    },
  });
  const button = container.querySelector(".ai-about-update__button");
  const status = container.querySelector(".ai-about-update__status");
  button.click();
  assert.equal(button.disabled, true);
  assert.equal(status.textContent, "Checking…");
  button.click();
  assert.equal(attempts, 1);
  resolveUpdate({
    status: "up-to-date",
    currentVersion: "26.1227.9",
    latestVersion: "26.1227.9",
    releaseUrl: "",
  });
  await settle();
  assert.match(status.textContent, /You are up to date/);
  assert.equal(button.disabled, false);
  button.click();
  await settle();
  assert.match(status.textContent, /26\.1227\.10 is available/);
  status.querySelector("button").click();
  assert.equal(
    opened.at(-1),
    "https://github.com/Twchiw/zotero-aiuto/releases/tag/v26.1227.10",
  );
  button.click();
  await settle();
  assert.equal(status.textContent, "Update check failed");
  button.click();
  await settle();
  assert.match(status.textContent, /You are up to date/);
  assert.equal(attempts, 4);
});

test("AboutPage opens project and license rows as full-row buttons", () => {
  const { container, opened } = setupAbout();
  const [project, license] = container.querySelectorAll(".ai-about-link");
  project.click();
  license.click();
  assert.deepEqual(opened, [
    "https://github.com/Twchiw/zotero-aiuto",
    "https://github.com/Twchiw/zotero-aiuto/blob/main/LICENSE",
  ]);
});

test("AboutPage aborts in-flight checks on destroy and rerender without stale DOM writes", async () => {
  let signal;
  let resolveUpdate;
  const { page, container } = setupAbout({
    checkUpdate: (options) => {
      signal = options.signal;
      return new Promise((resolve) => {
        resolveUpdate = resolve;
      });
    },
  });
  container.querySelector(".ai-about-update__button").click();
  page.destroy();
  assert.equal(signal.aborted, true);
  resolveUpdate({
    status: "up-to-date",
    currentVersion: "26.1227.9",
    latestVersion: "26.1227.9",
    releaseUrl: "",
  });
  await settle();
  assert.equal(
    container.querySelector(".ai-about-update__status").textContent,
    "Checking…",
  );

  container.textContent = "";
  page.render();
  container.querySelector(".ai-about-update__button").click();
  const oldSignal = signal;
  const staleResolve = resolveUpdate;
  page.render();
  assert.equal(oldSignal.aborted, true);
  staleResolve({
    status: "up-to-date",
    currentVersion: "26.1227.9",
    latestVersion: "26.1227.9",
    releaseUrl: "",
  });
  await settle();
  assert.equal(
    container.querySelector(".ai-about-update__status").textContent,
    "",
  );
});

test("SettingsView onHide destroys the AboutPage and calls its base lifecycle", async () => {
  let baseCalled = 0;
  class BaseView {
    onHide() {
      baseCalled++;
    }
  }
  const { SettingsView } = await loadCjs("src/modules/views/SettingsView.ts", {
    "./BaseView": { BaseView },
    "./settings/ModelPlatformSettingsPage": {},
    "./settings/TemplatesSettingsPage": {},
    "./settings/AutoScanSettingsPage": {},
    "./settings/GeneralDataSettingsPage": {},
    "./settings/AboutPage": {},
  });
  let destroyed = 0;
  const view = Object.create(SettingsView.prototype);
  view.pages = new Map([
    [
      "about",
      {
        destroy() {
          destroyed++;
        },
      },
    ],
  ]);
  view.onHide();
  assert.equal(baseCalled, 1);
  assert.equal(destroyed, 1);
});

test("MainWindow places About in the sidebar settings section and navigates directly to the About page", async () => {
  const source = await readFile(
    new URL("../src/modules/views/MainWindow.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /id:\s*"settings:general"[\s\S]*?id:\s*"settings:about",\s*label:\s*getString\("settings-about-clean-title"\),\s*icon:\s*"about"/,
  );
  assert.match(source, /void this\.navigateToSettings\("about"\);/);
  assert.doesNotMatch(source, /openAboutModal/);
});
