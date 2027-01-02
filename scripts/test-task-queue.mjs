import { testFixture } from "./test-fixture.mjs";
import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";

const directory = path.resolve(".scaffold/task-queue-tests");
await mkdir(directory, { recursive: true });
const outfile = path.join(directory, "queue-suite.cjs");
await build({
  stdin: {
    contents: [
      "taskQueue.settings-resume",
      "taskQueue.pipeline",
      "taskQueue.recovery",
      "autoScanManager",
      "collectionSelection",
      "libraryStatusColumn",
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
  // All preferences stay in memory; neither Zotero nor API requests are started.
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
