#!/usr/bin/env node
/* global console */
// Generate the test bootstrap. Only explicit live runs may load provider settings.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const scriptDir = path.dirname(__filename);
const root = path.resolve(scriptDir, "..");
const envPath = path.join(root, ".env");
const outPath = path.join(root, "test", "00.env-setup.test.ts");

function parseEnv(text) {
  const env = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const idx = line.indexOf("=");
    if (idx === -1) continue;
    const k = line.slice(0, idx).trim();
    let v = line.slice(idx + 1).trim();
    if (
      (v.startsWith('"') && v.endsWith('"')) ||
      (v.startsWith("'") && v.endsWith("'"))
    ) {
      v = v.slice(1, -1);
    }
    env[k] = v;
  }
  return env;
}

function requireJSON(p) {
  return JSON.parse(fs.readFileSync(p, "utf8"));
}

function readTestLocaleMessages(locale = "zh-CN") {
  const messages = {};
  for (const file of ["addon.ftl", "mainWindow.ftl", "preferences.ftl"]) {
    const ftlPath = path.join(root, "addon", "locale", locale, file);
    if (!fs.existsSync(ftlPath)) continue;
    for (const line of fs.readFileSync(ftlPath, "utf8").split(/\r?\n/)) {
      const match = /^([\w-]+)\s*=\s*(.*)$/.exec(line);
      if (match) messages[match[1]] = match[2];
    }
  }
  return messages;
}

function normalizeProviderType(raw) {
  const value = String(raw || "")
    .trim()
    .toLowerCase();
  if (value === "gemini") return "google";
  if (value === "claude") return "anthropic";
  if (
    value === "google" ||
    value === "openai" ||
    value === "openai-compat" ||
    value === "anthropic"
  ) {
    return value;
  }
  return "google";
}

function buildLiveEndpoints(env, modelDefaults) {
  const preferredProvider = normalizeProviderType(env.ZOTERO_AIUTO_PROVIDER);
  const timestamp = "1970-01-01T00:00:00.000Z";
  // Only read standard provider variables; never read MANUAL_* credentials.
  const specs = [
    {
      providerType: "google",
      name: "Google Gemini",
      apiUrlEnv: "GEMINI_API_URL",
      apiKeyEnv: "GEMINI_API_KEY",
      modelEnv: "GEMINI_MODEL",
      defaultApiUrl: "https://generativelanguage.googleapis.com",
      defaultModel: modelDefaults.geminiModel,
      defaultReasoningEffort: "default",
    },
    {
      providerType: "openai",
      name: "OpenAI",
      apiUrlEnv: "OPENAI_API_URL",
      apiKeyEnv: "OPENAI_API_KEY",
      modelEnv: "OPENAI_MODEL",
      defaultApiUrl: "https://api.openai.com/v1/responses",
      defaultModel: modelDefaults.openaiApiModel,
      defaultReasoningEffort: "medium",
    },
    {
      providerType: "openai-compat",
      name: "OpenAI Compatible",
      apiUrlEnv: "OPENAI_COMPAT_API_URL",
      apiKeyEnv: "OPENAI_COMPAT_API_KEY",
      modelEnv: "OPENAI_COMPAT_MODEL",
      defaultApiUrl: "https://api.openai.com/v1/chat/completions",
      defaultModel: modelDefaults.openaiCompatModel,
      defaultReasoningEffort: "default",
    },
    {
      providerType: "anthropic",
      name: "Anthropic",
      apiUrlEnv: "ANTHROPIC_API_URL",
      apiKeyEnv: "ANTHROPIC_API_KEY",
      modelEnv: "ANTHROPIC_MODEL",
      defaultApiUrl: "https://api.anthropic.com",
      defaultModel: modelDefaults.anthropicModel,
      defaultReasoningEffort: "default",
    },
  ];

  const orderedSpecs = [
    ...specs.filter((spec) => spec.providerType === preferredProvider),
    ...specs.filter((spec) => spec.providerType !== preferredProvider),
  ];

  const endpoints = [];
  for (const spec of orderedSpecs) {
    const apiKey = String(env[spec.apiKeyEnv] || "").trim();
    if (!apiKey) continue;
    const apiUrl = String(env[spec.apiUrlEnv] || spec.defaultApiUrl).trim();
    const model = String(env[spec.modelEnv] || spec.defaultModel).trim();
    endpoints.push({
      id: `env-${spec.providerType}`,
      name: spec.name,
      providerType: spec.providerType,
      apiUrl,
      apiKey,
      model,
      customHeaders: "",
      reasoningEffort: spec.defaultReasoningEffort,
      pdfProcessMode: "global",
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }
  return endpoints;
}

// Only a process-level opt-in may enable paid requests. Never read the switch from .env.
const liveProviders = process.env.ZOTERO_AIUTO_LIVE_PROVIDER_TESTS === "1";
let env = {};
if (liveProviders && fs.existsSync(envPath)) {
  env = parseEnv(fs.readFileSync(envPath, "utf8"));
}

const stream = String(env.STREAM || "true").toLowerCase() === "true";
const temperature = env.TEMPERATURE || "0.7";
const topP = env.TOP_P || "1.0";
const maxTokens = env.MAX_TOKENS || "81920";
const requestTimeoutMs = env.REQUEST_TIMEOUT_MS || "300000";

const modelDefaults = requireJSON(
  path.join(root, "src/utils/modelDefaults.json"),
);
const llmEndpoints = liveProviders
  ? buildLiveEndpoints(env, modelDefaults)
  : [];
const kv = [
  ["llmEndpoints", JSON.stringify(llmEndpoints)],
  ["stream", stream],
  ["temperature", temperature],
  ["topP", topP],
  ["maxTokens", maxTokens],
  ["requestTimeout", requestTimeoutMs],
];

const pkgJsonPath = path.join(root, "package.json");
let prefsPrefix = "extensions.zotero.zotero-aiuto";
try {
  const pkg = requireJSON(pkgJsonPath);
  prefsPrefix = pkg?.config?.prefsPrefix || prefsPrefix;
} catch {
  console.warn("[gen-env-setup] package.json not found, using fallback prefix");
}

const testLocaleMessages = readTestLocaleMessages("zh-CN");
const lines = [];
lines.push("// Auto-generated by scripts/gen-env-setup.mjs -- DO NOT EDIT");
lines.push(
  "// Preload environment-based preferences and locale resources for tests",
);
lines.push("(() => {");
lines.push("  try {");
for (const [k, v] of liveProviders ? kv : []) {
  const val = typeof v === "boolean" ? v : JSON.stringify(String(v));
  lines.push(`    // ${k}`);
  lines.push(
    `    Zotero?.Prefs?.set?.(${JSON.stringify(prefsPrefix + "." + k)}, ${val}, true);`,
  );
}
lines.push(
  "    const localeMessages: Record<string, string> = " +
    JSON.stringify(testLocaleMessages) +
    ";",
);
lines.push(
  "    const formatValue = (value: unknown, args?: Record<string, unknown>): string | undefined => {",
);
lines.push("      if (typeof value !== 'string') return undefined;");
lines.push("      let text = value;");
lines.push(
  "      for (const [name, argValue] of Object.entries(args || {})) {",
);
lines.push(
  "        text = text.replace(new RegExp('\\\\{\\\\s*\\\\$' + name + '\\\\s*\\\\}', 'g'), String(argValue));",
);
lines.push("      }");
lines.push("      return text;");
lines.push("    };");
lines.push("    const g = globalThis as Record<string, any>;");
lines.push("    g.addon = g.addon || { data: {} };");
lines.push("    g.addon.data = g.addon.data || {};");
lines.push("    g.addon.data.locale = {");
lines.push("      current: {");
lines.push(
  "        formatMessagesSync(requests: Array<{ id?: string; args?: Record<string, unknown> }>) {",
);
lines.push("          return requests.map(({ id, args }) => {");
lines.push(
  "            const rawId = String(id || '').replace(/^zotero-aiuto-/, '');",
);
lines.push(
  "            const value = localeMessages[rawId] ?? (id ? localeMessages[id] : undefined);",
);
lines.push(
  "            return { value: formatValue(value, args), attributes: [] };",
);
lines.push("          });");
lines.push("        },");
lines.push("      },");
lines.push("    };");
lines.push(`    g.__zoteroAiutoLiveProviderTests = ${liveProviders};`);
lines.push("  } catch { /* ignore in non-test env */ }");
lines.push("})();");
lines.push("export {};\n");

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, lines.join("\n"), "utf8");

console.log("[gen-env-setup] wrote", outPath);
