import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { URL } from "node:url";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const endpointPanel = read("../src/modules/views/ui/EndpointSettingsPanel.ts");
const settingsPage = read(
  "../src/modules/views/settings/ModelPlatformSettingsPage.ts",
);
const themeTs = read("../src/modules/views/ui/theme.ts");
const theme = read("../addon/content/zotero-aiuto-theme.css");
const zhLocale = read("../addon/locale/zh-CN/mainWindow.ftl");
const enLocale = read("../addon/locale/en-US/mainWindow.ftl");

test("Model & Services uses symmetric external section heads and distinct block spacing", () => {
  assert.match(
    settingsPage,
    /className: "ai-page__body ai-v2-page-body ai-v2-services-body"/,
  );
  assert.match(theme, /\.ai-v2-page-body \{[\s\S]*?gap: 16px;/);
  assert.match(theme, /\.ai-v2-services-body \{[\s\S]*?gap: 28px;/);
  assert.match(settingsPage, /className: "ai-v2-parser-section"/);
  assert.match(settingsPage, /className: "ai-v2-section-head"/);
  assert.match(
    settingsPage,
    /className: "ai-v2-card__title ai-v2-section-head__title"/,
  );
  assert.match(settingsPage, /className: "ai-v2-card"/);
  assert.match(settingsPage, /mineruRow\.classList\.add\("ai-v2-parser-row"\)/);
  assert.doesNotMatch(
    settingsPage,
    /mineruRow\.classList\.add\([^)]*ai-v2-card__row-divided/,
  );
  assert.match(
    settingsPage,
    /pdfRow\.classList\.add\("ai-v2-card__row-divided"\)/,
  );
  assert.match(settingsPage, /classList\.add\("ai-v2-card-advanced"\)/);
  assert.doesNotMatch(
    settingsPage,
    /ai-v2-card__head|ai-v2-card__head-toggle|parserCollapsed|ai-v2-section-heading|ai-v2-parser-toolbar/,
  );
  assert.match(
    theme,
    /\.ai-v2-endpoints-panel,\s*\.ai-v2-parser-section \{[\s\S]*?display: flex;[\s\S]*?flex-direction: column;[\s\S]*?gap: 10px;[\s\S]*?min-width: 0;/,
  );
  assert.match(
    theme,
    /\.ai-v2-card > \.ai-v2-parser-row:first-child \{[\s\S]*?border-top-left-radius: calc\(var\(--ai-radius-lg\) - 1px\);[\s\S]*?border-top-right-radius: calc\(var\(--ai-radius-lg\) - 1px\);/,
  );

  assert.match(endpointPanel, /className: "ai-v2-endpoints-panel"/);
  assert.match(endpointPanel, /className: "ai-v2-section-head"/);
  assert.match(
    endpointPanel,
    /this\.root\.append\(sectionHead, list, globalAdvBar\.root\)/,
  );
  assert.match(theme, /\.ai-v2-ep \{[\s\S]*?background: var\(--ai-surface\);/);
  assert.match(theme, /\.ai-v2-ep-list \{[\s\S]*?gap: 10px;/);
});

test("settings pages share the centered template width and omit page subtitles", () => {
  const general = read(
    "../src/modules/views/settings/GeneralDataSettingsPage.ts",
  );
  const automation = read(
    "../src/modules/views/settings/AutoScanSettingsPage.ts",
  );

  assert.match(
    theme,
    /\.ai-settings-page \{[\s\S]*?width: 100%;[\s\S]*?max-width: 960px;[\s\S]*?box-sizing: border-box;[\s\S]*?margin: 0 auto;/,
  );
  assert.match(theme, /\.ai-tpl-v2-page \{[\s\S]*?max-width: 960px;/);
  assert.match(theme, /\.ai-tpl-v2-page \{[^}]*padding: 0 28px 28px;/);
  assert.match(theme, /\.ai-tpl-v2-page \{[^}]*padding: 0 16px 24px;/);
  assert.match(theme, /--ai-page-padding: 32px 28px 36px;/);
  assert.match(theme, /--ai-page-padding: 26px 20px 28px;/);
  assert.match(
    theme,
    /\.ai-settings-single-pane \{\s*padding: 24px 18px 24px;/,
  );
  assert.match(
    theme,
    /\.ai-settings-single-pane > \.ai-settings-page \{\s*padding-inline: 28px;/,
  );
  assert.match(
    theme,
    /\.ai-settings-single-pane > \.ai-settings-page \{\s*padding-inline: 16px;/,
  );
  for (const source of [settingsPage, general, automation]) {
    assert.doesNotMatch(source, /ai-page__subtitle/);
    assert.match(source, /className: "ai-page__title"/);
  }
  for (const locale of [zhLocale, enLocale]) {
    assert.doesNotMatch(
      locale,
      /settings-(?:services|auto|general)-v2-subtitle/,
    );
  }
  assert.match(theme, /\.ai-task-header__title \{[\s\S]*?font-size: 22px;/);
  assert.match(theme, /\.ai-page__title \{[\s\S]*?font-size: 22px;/);
  assert.match(
    theme,
    /\.zotero-aiuto-compact \.ai-task-header__title \{\s*font-size: 19px;/,
  );
  assert.match(
    theme,
    /\.zotero-aiuto-compact \.ai-page__title \{\s*font-size: 19px;/,
  );
});

test("collapsed endpoints show model and test results while keeping aligned field rows", () => {
  assert.match(endpointPanel, /className: "ai-v2-ep__model"/);
  assert.match(
    theme,
    /\.ai-v2-ep\.is-expanded \.ai-v2-ep__model \{[\s\S]*?display: none;/,
  );
  assert.match(endpointPanel, /if \(this\.testResults\.has\(endpoint\.id\)\)/);
  assert.match(endpointPanel, /settings-services-v2-foot-fail/);
  assert.match(endpointPanel, /is-ok/);
  assert.match(endpointPanel, /is-error/);
  assert.match(endpointPanel, /endpoint-copy-details/);
  assert.doesNotMatch(endpointPanel, /settings-services-v2-foot-untested/);
  assert.match(endpointPanel, /settings-services-v2-browse-models/);
  assert.match(endpointPanel, /className: "ai-v2-field__label-row"/);
  assert.match(theme, /\.ai-v2-field__label-row \{[\s\S]*?min-height: 22px;/);
  assert.match(
    theme,
    /\.zotero-aiuto-dark \.ai-v2-field__action\.ai-btn:hover:not\(:disabled\) \{[\s\S]*?color: var\(--ai-info-fg\);/,
  );
});

test("endpoint fields and advanced settings remain usable in narrow layouts", () => {
  assert.match(
    theme,
    /\.ai-v2-ep__grid \{[\s\S]*?grid-template-columns: 1\.15fr 1fr 1fr;/,
  );
  assert.match(
    theme,
    /@media \(max-width: 700px\)[\s\S]*?grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/,
  );
  assert.match(
    theme,
    /@media \(max-width: 560px\)[\s\S]*?grid-template-columns: 1fr/,
  );
  assert.match(
    theme,
    /\.ai-v2-adv-group \{[\s\S]*?flex-direction: column;\s*overflow: visible;/,
  );
  assert.match(
    theme,
    /\.ai-v2-adv-group \+ \.ai-v2-adv-group \{[\s\S]*?border-top: 1px solid var\(--ai-separator\);/,
  );
});

test("global defaults are a separate de-emphasized collapsed bar and say they apply to all endpoints", () => {
  assert.match(endpointPanel, /private globalAdvancedExpanded = false/);
  assert.match(endpointPanel, /classList\.add\("ai-v2-global-defaults-card"\)/);
  assert.match(endpointPanel, /settings-services-v2-adv-global-scope/);
  assert.match(
    theme,
    /\.ai-v2-global-defaults-card\.ai-advanced-bar \{[\s\S]*?border: 1px solid var\(--ai-separator\);[\s\S]*?background: var\(--ai-surface-2\);[\s\S]*?box-shadow: none;/,
  );
  assert.match(
    theme,
    /\.ai-v2-global-defaults-card\.is-expanded \{[\s\S]*?border-color: var\(--ai-border\);[\s\S]*?background: var\(--ai-surface\);/,
  );
  assert.match(
    theme,
    /\.ai-v2-global-defaults-card \.ai-advanced-bar__trigger \{[\s\S]*?padding: 10px 16px;/,
  );
  assert.match(
    theme,
    /\.ai-v2-global-defaults-card \.ai-advanced-bar__title \{[\s\S]*?font-size: 13px;[\s\S]*?font-weight: 500;[\s\S]*?color: var\(--ai-text-secondary\);/,
  );
  assert.match(
    theme,
    /\.ai-v2-global-defaults-card\.is-expanded \.ai-advanced-bar__title \{[\s\S]*?color: var\(--ai-text\);/,
  );
  assert.match(
    zhLocale,
    /settings-services-v2-adv-global-scope = 应用于所有端点/,
  );
  assert.match(
    enLocale,
    /settings-services-v2-adv-global-scope = Applies to all endpoints/,
  );
  assert.match(
    zhLocale,
    /settings-services-v2-adv-group-endpoint = 端点高级选项/,
  );
  assert.match(
    zhLocale,
    /settings-services-v2-foot-fail = 上次测试：\{ \$time \} · 连接失败（\{ \$ms \} ms）/,
  );
});

test("output language belongs to model global defaults instead of general settings", () => {
  const general = read(
    "../src/modules/views/settings/GeneralDataSettingsPage.ts",
  );
  const globalDefaults = endpointPanel
    .split("private buildGlobalAdvancedContent(doc: Document)")[1]
    .split("private async fetchModels(")[0];
  assert.match(
    globalDefaults,
    /this\.appendOutputLanguageRows\(doc, languageGroup\)/,
  );
  assert.doesNotMatch(general, /buildDefaultsCard|outputLanguagePreset/);
});

test("editing global defaults keeps scope, testing preserves open editors, and theme CSS busts cache", () => {
  assert.match(
    endpointPanel,
    /summary: buildAdvancedSummary\(this.pendingPrefs\)/,
  );
  assert.match(
    endpointPanel,
    /setSummary\(buildAdvancedSummary\(this.pendingPrefs\)\)/,
  );
  assert.match(
    endpointPanel,
    /parts: string\[\] = \[t\("settings-services-v2-adv-global-scope"\)\]/,
  );
  const testHandler = endpointPanel
    .split("private async testEndpoint(")[1]
    .split("private buildEndpointPreview")[0];
  assert.match(
    testHandler,
    /this\.endpoints\.some\(\(item\) => item\.id === endpoint\.id\)/,
  );
  assert.match(testHandler, /this\.updateHeaderStatus\(endpoint\)/);
  assert.match(testHandler, /card\.classList\.add\("has-footer"\)/);
  assert.doesNotMatch(testHandler, /this\.render\(\)/);

  assert.match(themeTs, /THEME_STYLE_CACHE_KEY/);
  assert.match(
    themeTs,
    /zotero-aiuto-theme\.css\?v=\$\{THEME_STYLE_CACHE_KEY\}/,
  );
  assert.match(themeTs, /existingTheme\.getAttribute\("href"\) !== themeHref/);
});

test("global prompt, text limit, and MinerU image limit use shared settings controls", () => {
  assert.match(endpointPanel, /createTextarea\(\s*"globalSystemPrompt"/);
  assert.match(
    endpointPanel,
    /commitGlobalPref\("globalSystemPrompt", promptPrefValue\(\)\)/,
  );
  assert.match(
    endpointPanel,
    /systemPrompt\.value = DEFAULT_SYSTEM_ROLE_PROMPT/,
  );
  assert.match(endpointPanel, /makeUnitNumber\(\s*"maxTextChars"/);
  assert.match(endpointPanel, /createInput\(id, "number", value, value, doc\)/);
  assert.match(endpointPanel, /commitGlobalPref\("maxTextChars", normalized\)/);
  assert.match(settingsPage, /createInput\(\s*"mineruMaxImages"/);
  assert.match(
    settingsPage,
    /setPref\("mineruMaxImages", Math\.floor\(parsedMaxImages\)\)/,
  );
});

test("model setup uses the manual endpoint flow from both entry points", () => {
  const taskQueue = read("../src/modules/views/TaskQueueView.ts");
  assert.match(settingsPage, /endpointPanel\.openAddEndpointDialog\(\)/);
  assert.match(taskQueue, /navigateToSettings\("modelServices"\)/);
  assert.doesNotMatch(settingsPage, /showSetupWizard|quick-setup/);
  assert.doesNotMatch(taskQueue, /showSetupWizard|onboarding-wizard/);
});
