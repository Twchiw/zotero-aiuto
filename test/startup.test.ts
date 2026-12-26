import { assert } from "chai";
import { config } from "../package.json";
import { getString } from "../src/utils/locale";
import { createUnifiedWindowScaffold } from "../src/modules/views/layout/windowScaffold";
import { AboutPage } from "../src/modules/views/settings/AboutPage";

describe("startup", function () {
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(Zotero[config.addonInstance]);
  });

  it("loads bundled Fluent resources from all plugin locale files", function () {
    const keysFromBundledFiles = [
      "startup-begin",
      "main-window-title",
      "prefpane-caption",
    ];

    for (const key of keysFromBundledFiles) {
      assert.notEqual(getString(key), key);
      assert.notInclude(getString(key), `${config.addonRef}-${key}`);
    }
  });

  it("keeps literal prompt-template variables intact after Fluent loading", function () {
    const notice = getString("settings-prompts-variable-notice");

    assert.include(notice, "{{chapter_index}}");
    assert.include(notice, "{{chapter_title_zh}}");
    assert.include(notice, "{{chapter_title_en}}");
    assert.notInclude(notice, `${config.addonRef}-chapter_index`);
    assert.notInclude(notice, `${config.addonRef}-chapter_title_zh`);
    assert.notInclude(notice, `${config.addonRef}-chapter_title_en`);
  });

  it("renders localized main-window and settings navigation sections", function () {
    const doc = Zotero.getMainWindow().document;
    const host = doc.createElement("div");
    createUnifiedWindowScaffold(
      host,
      [
        {
          id: "main",
          label: getString("sidebar-section-workspace"),
          items: [
            {
              id: "tasks",
              label: getString("main-window-tab-tasks"),
            },
            {
              id: "scanner",
              label: getString("main-window-tab-scanner"),
            },
          ],
        },
        {
          id: "settings",
          label: getString("sidebar-section-settings"),
          items: [
            {
              id: "modelServices",
              label: getString("settings-nav-model-services"),
            },
            {
              id: "automation",
              label: getString("settings-nav-automation"),
            },
          ],
        },
      ],
      () => undefined,
    );

    const renderedText = host.textContent || "";
    assert.include(renderedText, getString("main-window-tab-tasks"));
    assert.include(renderedText, getString("main-window-tab-scanner"));
    assert.include(renderedText, getString("settings-nav-model-services"));
    assert.include(renderedText, getString("settings-nav-automation"));
    assert.notInclude(renderedText, "main-window-tab-tasks");
    assert.notInclude(renderedText, "settings-nav-model-services");
  });

  it("renders a concrete settings subpage with localized text", function () {
    const doc = Zotero.getMainWindow().document;
    const host = doc.createElement("div");

    new AboutPage(host).render();

    const renderedText = host.textContent || "";
    const expectedTexts = [
      getString("settings-about-clean-title"),
      getString("settings-about-subtitle"),
      getString("settings-about-intro-title"),
      getString("settings-about-features-title"),
      getString("settings-about-info-title"),
    ];

    for (const text of expectedTexts) {
      assert.include(renderedText, text);
    }
    assert.notInclude(renderedText, "settings-about-clean-title");
    assert.notInclude(renderedText, "settings-about-intro-title");
  });

  it("loads task queue runtime strings from bundled Fluent resources", function () {
    const keys = [
      "task-queue-title",
      "task-queue-stat-total",
      "task-queue-filter-all",
      "task-queue-clear-completed",
      "task-queue-empty",
      "task-queue-search-placeholder",
    ];

    for (const key of keys) {
      const value = getString(key);
      assert.notEqual(value, key);
      assert.notInclude(value, `${config.addonRef}-${key}`);
    }
  });

  it("loads active menu and collection-clean strings from bundled Fluent resources", function () {
    const keys = [
      "library-toolbar-zotero-aiuto",
      "summary-error-no-items",
      "collection-clean-confirm-title-delete",
      "collection-clean-confirm-label-delete",
    ];

    for (const key of keys) {
      const value = getString(key);
      assert.notEqual(value, key);
      assert.notInclude(value, `${config.addonRef}-${key}`);
    }
  });

  it("loads runtime error and generated-note strings from bundled Fluent resources", function () {
    const keys = ["task-error-item-not-found"];

    for (const key of keys) {
      const value = getString(key);
      assert.notEqual(value, key);
      assert.notInclude(value, `${config.addonRef}-${key}`);
    }
  });
});
