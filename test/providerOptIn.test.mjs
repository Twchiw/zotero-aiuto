import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import vm from "node:vm";
import { transformSync } from "esbuild";

const compile = (source) =>
  transformSync(source, { loader: "ts", format: "cjs" }).code;

const LEGACY_PREF_KEYS = [
  "provider",
  "openaiApiUrl",
  "openaiApiKey",
  "openaiApiModel",
  "openaiCompatApiUrl",
  "openaiCompatApiKey",
  "openaiCompatModel",
  "geminiApiUrl",
  "geminiApiKey",
  "geminiModel",
  "anthropicApiUrl",
  "anthropicApiKey",
  "anthropicModel",
];

test("provider setup requires a process opt-in, writes canonical llmEndpoints, and never uses manual credentials", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "zotero-aiuto-opt-in-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await mkdir(join(root, "src", "utils"), { recursive: true });
  for (const file of [
    "scripts/gen-env-setup.mjs",
    "src/utils/modelDefaults.json",
    "package.json",
  ]) {
    await copyFile(file, join(root, file));
  }
  await writeFile(
    join(root, ".env"),
    [
      "ZOTERO_AIUTO_LIVE_PROVIDER_TESTS=1",
      "ZOTERO_AIUTO_PROVIDER=openai",
      "GEMINI_API_KEY=standard-gemini-fixture",
      "OPENAI_API_KEY=standard-openai-fixture",
      "MANUAL_GEMINI_API_KEY=manual-gemini-fixture",
      "MANUAL_OPENAI_API_KEY=manual-openai-fixture",
      "STREAM=false",
      "TEMPERATURE=0.3",
      "TOP_P=0.9",
      "MAX_TOKENS=4096",
      "REQUEST_TIMEOUT_MS=45000",
    ].join("\n"),
  );

  const prefix = "extensions.zotero.zotero-aiuto.";

  for (const enabled of [false, true]) {
    const env = { ...process.env };
    delete env.ZOTERO_AIUTO_LIVE_PROVIDER_TESTS;
    if (enabled) env.ZOTERO_AIUTO_LIVE_PROVIDER_TESTS = "1";

    execFileSync(process.execPath, ["scripts/gen-env-setup.mjs"], {
      cwd: root,
      env,
    });

    const setup = await readFile(
      join(root, "test/00.env-setup.test.ts"),
      "utf8",
    );
    assert.equal(setup.includes("standard-gemini-fixture"), enabled);
    assert.equal(setup.includes("standard-openai-fixture"), enabled);
    assert.ok(!setup.includes("manual-gemini-fixture"));
    assert.ok(!setup.includes("manual-openai-fixture"));

    const prefs = new Map();
    const runtime = vm.createContext({
      Zotero: {
        Prefs: {
          set(key, value) {
            prefs.set(key, value);
          },
        },
      },
      module: { exports: {} },
    });
    vm.runInContext(compile(setup), runtime);

    assert.equal(runtime.__zoteroAiutoLiveProviderTests, enabled);
    for (const legacyKey of LEGACY_PREF_KEYS) {
      assert.equal(
        prefs.has(prefix + legacyKey),
        false,
        `must not write legacy pref ${legacyKey}`,
      );
    }

    if (!enabled) {
      assert.equal(prefs.size, 0);
      continue;
    }

    const rawEndpoints = prefs.get(prefix + "llmEndpoints");
    assert.equal(typeof rawEndpoints, "string");
    const endpoints = JSON.parse(rawEndpoints);
    assert.equal(Array.isArray(endpoints), true);
    assert.deepEqual(
      endpoints.map((ep) => ep.providerType),
      ["openai", "google"],
    );
    assert.equal(endpoints[0].apiKey, "standard-openai-fixture");
    assert.equal(endpoints[0].apiUrl, "https://api.openai.com/v1/responses");
    assert.equal(endpoints[0].enabled, true);
    assert.equal("pdfProcessMode" in endpoints[0], false);
    assert.equal(endpoints[1].apiKey, "standard-gemini-fixture");
    assert.equal(
      endpoints[1].apiUrl,
      "https://generativelanguage.googleapis.com",
    );
    assert.equal(endpoints[1].enabled, true);
    assert.equal("pdfProcessMode" in endpoints[1], false);

    assert.equal(prefs.get(prefix + "stream"), false);
    assert.equal(prefs.get(prefix + "temperature"), "0.3");
    assert.equal(prefs.get(prefix + "topP"), "0.9");
    assert.equal(prefs.get(prefix + "maxTokens"), "4096");
    assert.equal(prefs.get(prefix + "requestTimeout"), "45000");
  }
});
