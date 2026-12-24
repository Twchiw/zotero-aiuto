import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const directory = path.resolve(".scaffold/note-tests");
await mkdir(directory, { recursive: true });
const outfile = path.join(directory, "notes-suite.cjs");
await build({
  stdin: {
    contents: [
      "aiNoteClassifier",
      "deepReadEngine.slotHtml",
      "llmNoteMetadata",
      "noteMarkdown",
      "outputLanguage",
      "llmOutputSanitizer",
      "requestAbort",
    ]
      .map((name) => `import './test/${name}.test.ts';`)
      .join("\n"),
    resolveDir: process.cwd(),
    loader: "ts",
  },
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  define: { __env__: '"test"' },
  banner: {
    js: `(() => {
const fs = require("node:fs");
const path = require("node:path");
const { FluentBundle, FluentResource } = require("@fluent/bundle");
const bundle = new FluentBundle("zh-CN", { useIsolating: false });
for (const file of ["addon.ftl", "mainWindow.ftl", "preferences.ftl"]) {
  const src = fs.readFileSync(path.resolve("addon/locale/zh-CN", file), "utf8");
  bundle.addResource(new FluentResource(src));
}
const fixturePrefs = new Map();
globalThis.Zotero = { locale: "zh-CN", Prefs: {
  get: (key) => fixturePrefs.get(key),
  set: (key, value) => fixturePrefs.set(key, value),
  clear: (key) => fixturePrefs.delete(key),
} };
globalThis.addon = {
  data: {
    locale: {
      current: {
        formatMessagesSync(requests) {
          return requests.map(({ id, args }) => {
            const msg = bundle.getMessage(id);
            if (!msg) return null;
            const value = msg.value ? bundle.formatPattern(msg.value, args) : null;
            const attributes = Object.entries(msg.attributes || {}).map(([name, pattern]) => ({
              name,
              value: bundle.formatPattern(pattern, args),
            }));
            return { value, attributes };
          });
        },
      },
    },
  },
};
globalThis.ztoolkit = { log() {} };
})();`,
  },
  logLevel: "silent",
});
const result = spawnSync(
  process.execPath,
  [
    "node_modules/mocha/bin/mocha.js",
    outfile,
    "--timeout",
    "15000",
    ...process.argv.slice(2),
  ],
  { stdio: "inherit" },
);
process.exitCode = result.status ?? 1;
