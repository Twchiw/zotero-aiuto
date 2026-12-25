#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), "..");

/**
 * Strip JS/TS line comments and block comments while preserving string literals
 * and regex-like content well enough for static invariant scanning.
 */
export function stripComments(source) {
  let out = "";
  let i = 0;
  const n = source.length;
  let state = "code"; // code | single | double | template | line | block
  let escaped = false;

  while (i < n) {
    const ch = source[i];
    const next = i + 1 < n ? source[i + 1] : "";

    if (state === "line") {
      if (ch === "\n") {
        state = "code";
        out += "\n";
      }
      i++;
      continue;
    }

    if (state === "block") {
      if (ch === "*" && next === "/") {
        state = "code";
        i += 2;
        continue;
      }
      if (ch === "\n") out += "\n";
      i++;
      continue;
    }

    if (state === "single" || state === "double" || state === "template") {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (
        (state === "single" && ch === "'") ||
        (state === "double" && ch === '"') ||
        (state === "template" && ch === "`")
      ) {
        state = "code";
      }
      i++;
      continue;
    }

    if (ch === "/" && next === "/") {
      state = "line";
      i += 2;
      continue;
    }
    if (ch === "/" && next === "*") {
      state = "block";
      i += 2;
      continue;
    }
    if (ch === "'") {
      state = "single";
      out += ch;
      i++;
      continue;
    }
    if (ch === '"') {
      state = "double";
      out += ch;
      i++;
      continue;
    }
    if (ch === "`") {
      state = "template";
      out += ch;
      i++;
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Parse pref("__prefsPrefix__.<key>", <literal>) calls from addon/prefs.js.
 */
export function parsePrefsJs(source) {
  const cleaned = stripComments(source);
  const prefs = new Map();
  const errors = [];
  const callRe =
    /\bpref\(\s*(["'])__prefsPrefix__\.([^"']+)\1\s*,\s*([\s\S]*?)\s*,?\s*\)\s*;/g;

  let match;
  while ((match = callRe.exec(cleaned)) !== null) {
    const key = match[2];
    const rawVal = match[3].trim();
    if (prefs.has(key)) {
      errors.push(`Duplicate pref key in addon/prefs.js: ${key}`);
      continue;
    }
    let type;
    if (rawVal === "true" || rawVal === "false") {
      type = "boolean";
    } else if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) {
      type = "number";
    } else if (
      (rawVal.startsWith('"') && rawVal.endsWith('"')) ||
      (rawVal.startsWith("'") && rawVal.endsWith("'")) ||
      (rawVal.startsWith("`") && rawVal.endsWith("`"))
    ) {
      type = "string";
    } else {
      errors.push(`Unrecognized pref default literal for "${key}": ${rawVal}`);
      continue;
    }
    prefs.set(key, type);
  }

  return { prefs, errors };
}

/**
 * Parse PluginPrefsMap entries from typings/prefs.d.ts.
 */
export function parsePrefsDts(source) {
  const cleaned = stripComments(source);
  const blockMatch = cleaned.match(/PluginPrefsMap\s*:\s*\{([\s\S]*?)\}/);
  const prefs = new Map();
  const errors = [];
  if (!blockMatch) {
    errors.push("Could not locate PluginPrefsMap block in typings/prefs.d.ts");
    return { prefs, errors };
  }

  const entryRe =
    /(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_]+))\s*:\s*(string|boolean|number)\s*;/g;
  let match;
  while ((match = entryRe.exec(blockMatch[1])) !== null) {
    const key = match[1] || match[2] || match[3];
    const type = match[4];
    if (prefs.has(key)) {
      errors.push(`Duplicate pref key in typings/prefs.d.ts: ${key}`);
      continue;
    }
    prefs.set(key, type);
  }

  return { prefs, errors };
}

/**
 * Guard 1: addon/prefs.js and typings/prefs.d.ts must match 1-to-1 in keys and types.
 */
export function checkPrefsParity(prefsJsSource, prefsDtsSource) {
  const jsParsed = parsePrefsJs(prefsJsSource);
  const dtsParsed = parsePrefsDts(prefsDtsSource);
  const errors = [...jsParsed.errors, ...dtsParsed.errors];

  for (const [key, jsType] of jsParsed.prefs.entries()) {
    if (!dtsParsed.prefs.has(key)) {
      errors.push(
        `Pref "${key}" declared in addon/prefs.js is missing from typings/prefs.d.ts`,
      );
      continue;
    }
    const dtsType = dtsParsed.prefs.get(key);
    if (jsType !== dtsType) {
      errors.push(
        `Pref "${key}" type mismatch: addon/prefs.js has ${jsType}, typings/prefs.d.ts has ${dtsType}`,
      );
    }
  }

  for (const key of dtsParsed.prefs.keys()) {
    if (!jsParsed.prefs.has(key)) {
      errors.push(
        `Pref "${key}" declared in typings/prefs.d.ts is missing from addon/prefs.js`,
      );
    }
  }

  return errors;
}

function extractStringArrayConst(source, constName) {
  const cleaned = stripComments(source);
  const re = new RegExp(
    `const\\s+${constName}\\b[^=]*=\\s*(?:new\\s+Set(?:<[^>]+>)?\\s*\\()?\\s*\\[([\\s\\S]*?)\\]`,
  );
  const match = cleaned.match(re);
  if (!match) return null;
  const items = [];
  const strRe = /(["'])([^"']+)\1/g;
  let m;
  while ((m = strRe.exec(match[1])) !== null) {
    items.push(m[2]);
  }
  return items;
}

/**
 * Guard 2: GeneralDataSettingsPage BOOLEAN_PREF_KEYS / INTEGER_PREF_KEYS / EXPORT_PREF_KEYS
 * must stay aligned with addon/prefs.js types and keys.
 */
export function checkGeneralDataPrefTypeSets(prefsJsSource, generalDataSource) {
  const { prefs, errors } = parsePrefsJs(prefsJsSource);
  const boolKeys = extractStringArrayConst(
    generalDataSource,
    "BOOLEAN_PREF_KEYS",
  );
  const intKeys = extractStringArrayConst(
    generalDataSource,
    "INTEGER_PREF_KEYS",
  );
  const exportKeys = extractStringArrayConst(
    generalDataSource,
    "EXPORT_PREF_KEYS",
  );

  if (!boolKeys)
    errors.push("Missing BOOLEAN_PREF_KEYS in GeneralDataSettingsPage.ts");
  if (!intKeys)
    errors.push("Missing INTEGER_PREF_KEYS in GeneralDataSettingsPage.ts");
  if (!exportKeys)
    errors.push("Missing EXPORT_PREF_KEYS in GeneralDataSettingsPage.ts");
  if (!boolKeys || !intKeys || !exportKeys) return errors;

  const boolSet = new Set(boolKeys);
  const intSet = new Set(intKeys);

  for (const [key, type] of prefs.entries()) {
    if (type === "boolean" && !boolSet.has(key)) {
      errors.push(
        `Boolean pref "${key}" is missing from GeneralDataSettingsPage BOOLEAN_PREF_KEYS`,
      );
    }
    if (type === "number" && !intSet.has(key)) {
      errors.push(
        `Number pref "${key}" is missing from GeneralDataSettingsPage INTEGER_PREF_KEYS`,
      );
    }
  }

  for (const key of boolSet) {
    if (prefs.get(key) !== "boolean") {
      errors.push(
        `BOOLEAN_PREF_KEYS contains non-boolean or unknown pref "${key}"`,
      );
    }
  }
  for (const key of intSet) {
    if (prefs.get(key) !== "number") {
      errors.push(
        `INTEGER_PREF_KEYS contains non-number or unknown pref "${key}"`,
      );
    }
  }
  for (const key of exportKeys) {
    if (!prefs.has(key)) {
      errors.push(`EXPORT_PREF_KEYS contains unknown pref "${key}"`);
    }
  }

  return errors;
}

/**
 * Guard 3: Source preference & plugin-identity discipline.
 * - No direct Zotero.Prefs.* outside src/utils/prefs.ts
 * - No hardcoded prefsPrefix or addonID literals in src/ runtime code
 * - No literal `getPref("..." as any)` / `setPref("..." as any)` bypasses
 */
export function checkSourcePrefAndConfigDiscipline(files, pluginConfig) {
  const errors = [];
  const prefsPrefix = pluginConfig.prefsPrefix;
  const addonID = pluginConfig.addonID;

  for (const file of files) {
    const rel = file.path.replaceAll("\\", "/");
    const cleaned = stripComments(file.content);

    if (rel !== "src/utils/prefs.ts" && /\bZotero\.Prefs\./.test(cleaned)) {
      errors.push(
        `${rel}: direct Zotero.Prefs.* access is forbidden outside src/utils/prefs.ts`,
      );
    }

    if (prefsPrefix && cleaned.includes(prefsPrefix)) {
      errors.push(
        `${rel}: hardcoded prefsPrefix "${prefsPrefix}" found; read from package.json config instead`,
      );
    }

    if (addonID && cleaned.includes(addonID)) {
      errors.push(
        `${rel}: hardcoded addonID "${addonID}" found; read from package.json config instead`,
      );
    }

    const literalAnyPrefRe =
      /\b(?:getPref|setPref|getUserPref|clearPref)\(\s*(["'])[^"']+\1\s+as\s+any\b/g;
    let m;
    while ((m = literalAnyPrefRe.exec(cleaned)) !== null) {
      errors.push(
        `${rel}: untyped literal pref bypass "${m[0]}" is forbidden; declare key in addon/prefs.js and typings/prefs.d.ts`,
      );
    }

    const wrappedPrefCastRe =
      /\(\s*(?:getPref|setPref|getUserPref|clearPref)\s+as\s+[^)]+\)/g;
    while ((m = wrappedPrefCastRe.exec(cleaned)) !== null) {
      errors.push(
        `${rel}: wrapped pref cast "${m[0]}" is forbidden; use typed getPref/setPref/getUserPref/clearPref directly`,
      );
    }

    if (
      rel !== "src/modules/deepReadEngine.ts" &&
      /<!--\s*zab:slot:/.test(cleaned)
    ) {
      errors.push(
        `${rel}: raw zab:slot HTML marker parsing is forbidden outside src/modules/deepReadEngine.ts; reuse deepReadEngine / inspectZoteroAiutoNote helpers`,
      );
    }
  }

  return errors;
}

/**
 * Guard 4: LLM Provider architecture boundaries.
 * - No ProviderRegistry reference outside src/modules/llmService.ts and src/modules/llmproviders/
 * - Every LLMEndpointProviderType has a registered provider file exported from llmproviders/index.ts with capabilities
 */
export function checkLlmArchitectureBoundaries(files) {
  const errors = [];
  const fileMap = new Map(
    files.map((f) => [f.path.replaceAll("\\", "/"), f.content]),
  );

  for (const [rel, content] of fileMap.entries()) {
    const cleaned = stripComments(content);
    const allowed =
      rel === "src/modules/llmService.ts" ||
      rel.startsWith("src/modules/llmproviders/");
    if (!allowed && /\bProviderRegistry\b/.test(cleaned)) {
      errors.push(
        `${rel}: business modules must call LLMService instead of referencing ProviderRegistry directly`,
      );
    }
  }

  const endpointMgr = fileMap.get("src/modules/llmEndpointManager.ts");
  const providerIndex = fileMap.get("src/modules/llmproviders/index.ts");
  if (!endpointMgr || !providerIndex) {
    errors.push(
      "Missing src/modules/llmEndpointManager.ts or src/modules/llmproviders/index.ts",
    );
    return errors;
  }

  const cleanedMgr = stripComments(endpointMgr);
  const typeMatch = cleanedMgr.match(
    /export\s+type\s+LLMEndpointProviderType\s*=([\s\S]*?);/,
  );
  if (!typeMatch) {
    errors.push(
      "Could not parse LLMEndpointProviderType union in llmEndpointManager.ts",
    );
    return errors;
  }

  const expectedProviderIds = [];
  const unionStrRe = /(["'])([^"']+)\1/g;
  let m;
  while ((m = unionStrRe.exec(typeMatch[1])) !== null) {
    expectedProviderIds.push(m[2]);
  }

  const cleanedIndex = stripComments(providerIndex);
  const exportedModules = new Set();
  const exportRe =
    /export\s+\{\s*default\s+as\s+[A-Za-z0-9_]+\s*\}\s+from\s+(["'])\.\/([^"']+)\1/g;
  while ((m = exportRe.exec(cleanedIndex)) !== null) {
    exportedModules.add(m[2]);
  }

  const registeredIds = new Set();
  for (const modName of exportedModules) {
    const providerPath = `src/modules/llmproviders/${modName}.ts`;
    const providerSrc = fileMap.get(providerPath);
    if (!providerSrc) {
      errors.push(
        `src/modules/llmproviders/index.ts exports missing provider module: ${providerPath}`,
      );
      continue;
    }
    const cleanedProvider = stripComments(providerSrc);
    const idMatch = cleanedProvider.match(
      /\breadonly\s+id\s*=\s*(["'])([^"']+)\1/,
    );
    if (!idMatch) {
      errors.push(`${providerPath}: missing literal readonly id declaration`);
    } else {
      registeredIds.add(idMatch[2]);
    }
    if (
      !/\breadonly\s+capabilities\s*:\s*LLMProviderCapabilities\b/.test(
        cleanedProvider,
      )
    ) {
      errors.push(
        `${providerPath}: missing typed readonly capabilities: LLMProviderCapabilities`,
      );
    }
    if (!/\bProviderRegistry\.register\s*\(/.test(cleanedProvider)) {
      errors.push(
        `${providerPath}: missing ProviderRegistry.register(...) self-registration`,
      );
    }
  }

  for (const id of expectedProviderIds) {
    if (!registeredIds.has(id)) {
      errors.push(
        `LLMEndpointProviderType "${id}" has no exported self-registered provider in src/modules/llmproviders/index.ts`,
      );
    }
  }

  return errors;
}

/**
 * Validate Zotero 11 version specifiers, including prerelease forms like
 * "11.0-beta.14", "11.0a1", "11.0.1", "11.*".
 */
export function isValidZotero11MinVersion(version) {
  return (
    typeof version === "string" &&
    /^11\.\d+(?:\.\d+)?(?:[-.](?:alpha|beta|rc|pre)\.\d+|[ab]\d+)?$/.test(
      version,
    )
  );
}

/**
 * Guard 5: Bootstrap UTF-8 loading, manifest placeholders & Zotero 11 target,
 * esbuild target, and .gitignore safety.
 */
export function checkBootstrapAndManifestInvariants({
  bootstrapSource,
  manifestSource,
  scaffoldConfigSource,
  gitignoreSource,
}) {
  const errors = [];

  // 1. bootstrap.js explicit UTF-8 + allowUnsafeURL
  const cleanedBootstrap = stripComments(bootstrapSource);
  const loadCalls = [
    ...cleanedBootstrap.matchAll(
      /loadSubScriptWithOptions\s*\(([\s\S]*?)\)\s*;/g,
    ),
  ];
  if (loadCalls.length === 0) {
    errors.push(
      "addon/bootstrap.js must load packaged scripts via loadSubScriptWithOptions",
    );
  }
  for (const call of loadCalls) {
    const args = call[1];
    if (!/charset\s*:\s*(["'])UTF-8\1/i.test(args)) {
      errors.push(
        'addon/bootstrap.js loadSubScriptWithOptions must specify charset: "UTF-8"',
      );
    }
    if (!/allowUnsafeURL\s*:\s*true\b/.test(args)) {
      errors.push(
        "addon/bootstrap.js loadSubScriptWithOptions must specify allowUnsafeURL: true",
      );
    }
  }
  if (/\bloadSubScript\s*\(/.test(cleanedBootstrap)) {
    const plainCalls = [
      ...cleanedBootstrap.matchAll(/\bloadSubScript\s*\(([\s\S]*?)\)\s*;/g),
    ];
    for (const call of plainCalls) {
      if (!/(["'])UTF-8\1/i.test(call[1])) {
        errors.push(
          'addon/bootstrap.js loadSubScript call must specify "UTF-8" charset',
        );
      }
    }
  }

  // 1b. bootstrap.js Sandbox must expose crypto (needed for SHA-256 digests and randomUUID)
  const hasSandbox = /(?:\bnew\s+)?(?:Components\.utils|Cu)\.Sandbox\s*\(/.test(
    cleanedBootstrap,
  );
  const wantGlobalMatch = cleanedBootstrap.match(
    /\bwantGlobalProperties\s*:\s*\[([\s\S]*?)\]/,
  );
  if (!hasSandbox || !wantGlobalMatch) {
    errors.push(
      'addon/bootstrap.js Sandbox must declare wantGlobalProperties including "crypto"',
    );
  } else if (!/(["'])crypto\1/.test(wantGlobalMatch[1])) {
    errors.push(
      'addon/bootstrap.js Sandbox wantGlobalProperties must include "crypto"',
    );
  }

  // 2. manifest.json placeholders and Zotero 11 bounds
  let manifest;
  try {
    manifest = JSON.parse(manifestSource);
  } catch (err) {
    errors.push(`addon/manifest.json is not valid JSON: ${err.message}`);
    return errors;
  }

  const requiredPlaceholders = [
    ["name", "__addonName__"],
    ["version", "__buildVersion__"],
    ["description", "__description__"],
    ["homepage_url", "__homepage__"],
    ["author", "__author__"],
  ];
  for (const [field, expected] of requiredPlaceholders) {
    if (manifest[field] !== expected) {
      errors.push(
        `addon/manifest.json "${field}" must be "${expected}", got "${manifest[field]}"`,
      );
    }
  }

  const zoteroApp = manifest?.applications?.zotero;
  if (!zoteroApp) {
    errors.push("addon/manifest.json missing applications.zotero");
  } else {
    if (zoteroApp.id !== "__addonID__") {
      errors.push(
        `addon/manifest.json applications.zotero.id must be "__addonID__", got "${zoteroApp.id}"`,
      );
    }
    if (!isValidZotero11MinVersion(zoteroApp.strict_min_version)) {
      errors.push(
        `addon/manifest.json strict_min_version must target Zotero 11 (e.g. 11.0-beta.14), got "${zoteroApp.strict_min_version}"`,
      );
    }
    if (zoteroApp.strict_max_version !== "11.*") {
      errors.push(
        `addon/manifest.json strict_max_version must be "11.*", got "${zoteroApp.strict_max_version}"`,
      );
    }
  }

  // 3. zotero-plugin.config.ts Firefox/Gecko target >= 153
  const cleanedScaffold = stripComments(scaffoldConfigSource);
  const targetMatches = [
    ...cleanedScaffold.matchAll(/\btarget\s*:\s*(["'])firefox(\d+)\1/g),
  ];
  if (targetMatches.length === 0) {
    errors.push(
      "zotero-plugin.config.ts must declare firefox<version> esbuild targets",
    );
  }
  for (const m of targetMatches) {
    const ver = Number.parseInt(m[2], 10);
    if (!Number.isFinite(ver) || ver < 153) {
      errors.push(
        `zotero-plugin.config.ts esbuild target firefox${m[2]} must be >= firefox153`,
      );
    }
  }

  // 4. .gitignore must protect .env and .scaffold
  const ignoreLines = new Set(
    gitignoreSource
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#")),
  );
  if (!ignoreLines.has(".env")) {
    errors.push(".gitignore must ignore .env");
  }
  if (!ignoreLines.has(".scaffold") && !ignoreLines.has(".scaffold/")) {
    errors.push(".gitignore must ignore .scaffold");
  }

  return errors;
}

/**
 * Guard 6: Every `npm run <script>` invoked in .github/workflows/*.yml must exist in package.json.
 */
export function checkCiWorkflowScripts(packageJsonSource, workflowFiles) {
  const errors = [];
  let pkg;
  try {
    pkg = JSON.parse(packageJsonSource);
  } catch (err) {
    errors.push(`package.json is not valid JSON: ${err.message}`);
    return errors;
  }

  const scripts = pkg.scripts || {};
  for (const wf of workflowFiles) {
    const rel = wf.path.replaceAll("\\", "/");
    const lines = wf.content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      if (/^\s*#/.test(line)) continue;
      // Strip trailing inline YAML comment when preceded by whitespace
      const withoutComment = line.replace(/\s+#.*$/, "");
      const re = /\bnpm\s+run\s+([A-Za-z0-9:._-]+)/g;
      let m;
      while ((m = re.exec(withoutComment)) !== null) {
        const scriptName = m[1];
        if (!Object.prototype.hasOwnProperty.call(scripts, scriptName)) {
          errors.push(
            `${rel}:${idx + 1}: invokes "npm run ${scriptName}" which does not exist in package.json scripts`,
          );
        }
      }
    }
  }

  return errors;
}

function collectFiles(rootDir, subDir, extFilter) {
  const results = [];
  const start = path.join(rootDir, subDir);
  if (!fs.existsSync(start)) return results;

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (!extFilter || extFilter(entry.name)) {
        results.push({
          path: path.relative(rootDir, full).replaceAll("\\", "/"),
          content: fs.readFileSync(full, "utf8"),
        });
      }
    }
  }
  walk(start);
  return results;
}

export function runAllRepoGuards(rootDir = REPO_ROOT) {
  const read = (rel) => fs.readFileSync(path.join(rootDir, rel), "utf8");
  const pkgSource = read("package.json");
  const pkg = JSON.parse(pkgSource);
  const prefsJs = read("addon/prefs.js");
  const prefsDts = read("typings/prefs.d.ts");
  const generalData = read(
    "src/modules/views/settings/GeneralDataSettingsPage.ts",
  );
  const srcFiles = collectFiles(rootDir, "src", (name) => name.endsWith(".ts"));
  const workflowFiles = collectFiles(
    rootDir,
    ".github/workflows",
    (name) => name.endsWith(".yml") || name.endsWith(".yaml"),
  );

  return [
    ...checkPrefsParity(prefsJs, prefsDts),
    ...checkGeneralDataPrefTypeSets(prefsJs, generalData),
    ...checkSourcePrefAndConfigDiscipline(srcFiles, pkg.config || {}),
    ...checkLlmArchitectureBoundaries(srcFiles),
    ...checkBootstrapAndManifestInvariants({
      bootstrapSource: read("addon/bootstrap.js"),
      manifestSource: read("addon/manifest.json"),
      scaffoldConfigSource: read("zotero-plugin.config.ts"),
      gitignoreSource: read(".gitignore"),
    }),
    ...checkCiWorkflowScripts(pkgSource, workflowFiles),
  ];
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const errors = runAllRepoGuards(REPO_ROOT);
  if (errors.length > 0) {
    console.error(`[check-repo-guards] Found ${errors.length} violation(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log("[check-repo-guards] All repository guards passed.");
}
