import { testFixture } from "./test-fixture.mjs";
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
      "i18nLocaleResources",
      "prompts",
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
  banner: { js: testFixture },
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
