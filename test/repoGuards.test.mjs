import test from "node:test";
import assert from "node:assert/strict";
import {
  checkBootstrapAndManifestInvariants,
  checkCiWorkflowScripts,
  checkGeneralDataPrefTypeSets,
  checkLlmArchitectureBoundaries,
  checkPrefsParity,
  checkSourcePrefAndConfigDiscipline,
  isValidZotero11MinVersion,
  runAllRepoGuards,
} from "../scripts/check-repo-guards.mjs";

test("live repository passes all repo guards", () => {
  const errors = runAllRepoGuards();
  assert.deepEqual(errors, []);
});

test("checkPrefsParity: positive cases including multiline strings and all primitive types", () => {
  const prefsJs = `
    // comment mentioning pref("__prefsPrefix__.ignored", "x");
    pref("__prefsPrefix__.apiUrl", "https://example.com");
    pref(
      "__prefsPrefix__.prompt",
      "line1\\n\\"quoted\\" line2",
    );
    pref(
      "__prefsPrefix__.jsonSingleQuoted",
      '{"a":true,"b":[1,2]}',
    );
    pref("__prefsPrefix__.enabled", true);
    pref("__prefsPrefix__.retryCount", 2);
  `;
  const prefsDts = `
    declare namespace _ZoteroTypes {
      interface Prefs {
        PluginPrefsMap: {
          "apiUrl": string;
          "prompt": string;
          "jsonSingleQuoted": string;
          "enabled": boolean;
          "retryCount": number;
        };
      }
    }
  `;
  assert.deepEqual(checkPrefsParity(prefsJs, prefsDts), []);
});

test("checkPrefsParity: negative cases detect missing keys, extra keys, duplicates, and type mismatch", () => {
  const prefsJs = `
    pref("__prefsPrefix__.a", "text");
    pref("__prefsPrefix__.b", 3);
    pref("__prefsPrefix__.c", true);
    pref("__prefsPrefix__.c", false);
  `;
  const prefsDts = `
    declare namespace _ZoteroTypes {
      interface Prefs {
        PluginPrefsMap: {
          "a": boolean;
          "c": boolean;
          "orphan": string;
        };
      }
    }
  `;
  const errors = checkPrefsParity(prefsJs, prefsDts);
  assert.ok(
    errors.some((e) => e.includes("Duplicate pref key in addon/prefs.js: c")),
  );
  assert.ok(errors.some((e) => e.includes('Pref "a" type mismatch')));
  assert.ok(
    errors.some((e) =>
      e.includes('Pref "b" declared in addon/prefs.js is missing'),
    ),
  );
  assert.ok(
    errors.some((e) =>
      e.includes('Pref "orphan" declared in typings/prefs.d.ts is missing'),
    ),
  );
});

test("checkGeneralDataPrefTypeSets: catches missing integer/boolean keys and unknown exports", () => {
  const prefsJs = `
    pref("__prefsPrefix__.flag", false);
    pref("__prefsPrefix__.count", 2);
    pref("__prefsPrefix__.name", "abc");
  `;
  const validGeneral = `
    const EXPORT_PREF_KEYS = ["flag", "count", "name"];
    const BOOLEAN_PREF_KEYS = new Set<PrefKey>(["flag"]);
    const INTEGER_PREF_KEYS = new Set<PrefKey>(["count"]);
  `;
  assert.deepEqual(checkGeneralDataPrefTypeSets(prefsJs, validGeneral), []);

  const brokenGeneral = `
    const EXPORT_PREF_KEYS = ["flag", "deletedKey"];
    const BOOLEAN_PREF_KEYS = new Set(["flag", "name"]);
    const INTEGER_PREF_KEYS = new Set([]);
  `;
  const errors = checkGeneralDataPrefTypeSets(prefsJs, brokenGeneral);
  assert.ok(errors.some((e) => e.includes('Number pref "count" is missing')));
  assert.ok(
    errors.some((e) =>
      e.includes(
        'BOOLEAN_PREF_KEYS contains non-boolean or unknown pref "name"',
      ),
    ),
  );
  assert.ok(
    errors.some((e) =>
      e.includes('EXPORT_PREF_KEYS contains unknown pref "deletedKey"'),
    ),
  );
});

test("checkSourcePrefAndConfigDiscipline: honors valid exemptions and comments while catching violations", () => {
  const pluginConfig = {
    prefsPrefix: "extensions.zotero.zotero-aiuto",
    addonID: "zotero-aiuto@github.com",
  };
  const cleanFiles = [
    {
      path: "src/utils/prefs.ts",
      content: `
        // Example: "extensions.zotero.zotero-aiuto.stream"
        export function getPref(k: any) { return Zotero.Prefs.get(k, true); }
      `,
    },
    {
      path: "src/modules/special [file] (v2).ts",
      content: `
        /* Comment mentioning Zotero.Prefs.get and zotero-aiuto@github.com and <!-- zab:slot:x:done --> */
        const x = getPref("stream");
      `,
    },
    {
      path: "src/modules/deepReadEngine.ts",
      content: `const re = /<!-- zab:slot:([^:]+):done -->/;`,
    },
  ];
  assert.deepEqual(
    checkSourcePrefAndConfigDiscipline(cleanFiles, pluginConfig),
    [],
  );

  const badFiles = [
    {
      path: "src/modules/taskQueue.ts",
      content: `
        const key = "extensions.zotero.zotero-aiuto.taskQueue";
        const id = "zotero-aiuto@github.com";
        const v = Zotero.Prefs.get(key, true);
        const w = getPref("maxRetries" as any);
        const y = (getPref as (k: string) => unknown)("stream");
        const z = /<!-- zab:slot:([^:]+):pending -->/;
      `,
    },
  ];
  const errors = checkSourcePrefAndConfigDiscipline(badFiles, pluginConfig);
  assert.ok(
    errors.some((e) => e.includes("direct Zotero.Prefs.* access is forbidden")),
  );
  assert.ok(errors.some((e) => e.includes("hardcoded prefsPrefix")));
  assert.ok(errors.some((e) => e.includes("hardcoded addonID")));
  assert.ok(errors.some((e) => e.includes("untyped literal pref bypass")));
  assert.ok(errors.some((e) => e.includes("wrapped pref cast")));
  assert.ok(errors.some((e) => e.includes("raw zab:slot HTML marker parsing")));
});

test("checkLlmArchitectureBoundaries: enforces ProviderRegistry isolation and provider registration parity", () => {
  const validFiles = [
    {
      path: "src/modules/llmService.ts",
      content: `import { ProviderRegistry } from "./llmproviders/ProviderRegistry";`,
    },
    {
      path: "src/modules/llmEndpointManager.ts",
      content: `export type LLMEndpointProviderType = "openai" | "ollama";`,
    },
    {
      path: "src/modules/llmproviders/index.ts",
      content: `
        export { default as OpenAIProvider } from "./OpenAIProvider";
        export { default as OllamaProvider } from "./OllamaProvider";
      `,
    },
    {
      path: "src/modules/llmproviders/OpenAIProvider.ts",
      content: `
        class OpenAIProvider {
          readonly id = "openai";
          readonly capabilities: LLMProviderCapabilities = {} as any;
        }
        ProviderRegistry.register(new OpenAIProvider());
        export default OpenAIProvider;
      `,
    },
    {
      path: "src/modules/llmproviders/OllamaProvider.ts",
      content: `
        class OllamaProvider {
          readonly id = "ollama";
          readonly capabilities: LLMProviderCapabilities = {} as any;
        }
        ProviderRegistry.register(new OllamaProvider());
        export default OllamaProvider;
      `,
    },
  ];
  assert.deepEqual(checkLlmArchitectureBoundaries(validFiles), []);

  const brokenFiles = [
    ...validFiles.slice(0, 4),
    {
      path: "src/modules/templates/templateEngine.ts",
      content: `import { ProviderRegistry } from "../llmproviders/ProviderRegistry";`,
    },
  ];
  const errors = checkLlmArchitectureBoundaries(brokenFiles);
  assert.ok(
    errors.some((e) =>
      e.includes(
        "must call LLMService instead of referencing ProviderRegistry",
      ),
    ),
  );
  assert.ok(errors.some((e) => e.includes("exports missing provider module")));
  assert.ok(
    errors.some((e) =>
      e.includes(
        'LLMEndpointProviderType "ollama" has no exported self-registered provider',
      ),
    ),
  );
});

test("checkBootstrapAndManifestInvariants: accepts prerelease Zotero 11 versions and catches regressions", () => {
  assert.equal(isValidZotero11MinVersion("11.0-beta.14"), true);
  assert.equal(isValidZotero11MinVersion("11.0a1"), true);
  assert.equal(isValidZotero11MinVersion("11.0.2"), true);
  assert.equal(isValidZotero11MinVersion("7.0.0"), false);

  const valid = {
    bootstrapSource: `
      pluginScope = new Components.utils.Sandbox(
        Services.scriptSecurityManager.getSystemPrincipal(),
        {
          wantGlobalProperties: ["fetch", "crypto"],
        },
      );
      function load(uri) {
        Services.scriptloader.loadSubScriptWithOptions(uri, {
          target: pluginScope,
          allowUnsafeURL: true,
          charset: "UTF-8",
        });
      }
    `,
    manifestSource: JSON.stringify({
      name: "__addonName__",
      version: "__buildVersion__",
      description: "__description__",
      homepage_url: "__homepage__",
      author: "__author__",
      applications: {
        zotero: {
          id: "__addonID__",
          strict_min_version: "11.0-beta.14",
          strict_max_version: "11.*",
        },
      },
    }),
    scaffoldConfigSource: `esbuildOptions: [{ target: "firefox153" }]`,
    gitignoreSource: `.env\n.scaffold\n`,
  };
  assert.deepEqual(checkBootstrapAndManifestInvariants(valid), []);

  const broken = {
    bootstrapSource: `
      pluginScope = new Components.utils.Sandbox(
        Services.scriptSecurityManager.getSystemPrincipal(),
        {
          wantGlobalProperties: ["fetch", /* "crypto" */],
        },
      );
      Services.scriptloader.loadSubScriptWithOptions(uri, { target: pluginScope });
    `,
    manifestSource: JSON.stringify({
      name: "hardcoded-name",
      version: "5.2.0",
      description: "__description__",
      homepage_url: "__homepage__",
      author: "__author__",
      applications: {
        zotero: {
          id: "zotero-aiuto@github.com",
          strict_min_version: "7.0",
          strict_max_version: "10.*",
        },
      },
    }),
    scaffoldConfigSource: `esbuildOptions: [{ target: "firefox115" }]`,
    gitignoreSource: `node_modules\n`,
  };
  const errors = checkBootstrapAndManifestInvariants(broken);
  assert.ok(errors.some((e) => e.includes('charset: "UTF-8"')));
  assert.ok(errors.some((e) => e.includes("allowUnsafeURL: true")));
  assert.ok(
    errors.some((e) =>
      e.includes('wantGlobalProperties must include "crypto"'),
    ),
  );
  assert.ok(errors.some((e) => e.includes('"name" must be "__addonName__"')));
  assert.ok(errors.some((e) => e.includes("applications.zotero.id")));
  assert.ok(errors.some((e) => e.includes("strict_min_version")));
  assert.ok(errors.some((e) => e.includes("strict_max_version")));
  assert.ok(errors.some((e) => e.includes("firefox115")));
  assert.ok(errors.some((e) => e.includes(".env")));
  assert.ok(errors.some((e) => e.includes(".scaffold")));
});

test("checkCiWorkflowScripts: detects broken npm run references while ignoring comments", () => {
  const pkg = JSON.stringify({
    scripts: {
      build: "echo ok",
      "test:guards": "node --test test/repoGuards.test.mjs",
    },
  });
  const okWf = [
    {
      path: ".github/workflows/ci.yml",
      content: `
        # npm run deleted:script
        - run: npm run build && npm run test:guards # npm run ignored-comment
      `,
    },
  ];
  assert.deepEqual(checkCiWorkflowScripts(pkg, okWf), []);

  const badWf = [
    {
      path: ".github/workflows/ci.yml",
      content: `
        - run: npm run test:deepread-planning
        - run: npm run test:deepread-recovery
      `,
    },
  ];
  const errors = checkCiWorkflowScripts(pkg, badWf);
  assert.equal(errors.length, 2);
  assert.ok(errors[0].includes("test:deepread-planning"));
  assert.ok(errors[1].includes("test:deepread-recovery"));
});
