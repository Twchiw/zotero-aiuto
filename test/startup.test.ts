import { assert } from "chai";
import { config } from "../package.json";
import { getString } from "../src/utils/locale";
import { createUnifiedWindowScaffold } from "../src/modules/views/layout/windowScaffold";
import { AboutPage } from "../src/modules/views/settings/AboutPage";

describe("startup", function () {
  it("should have plugin instance defined", function () {
    assert.isNotEmpty(
      (Zotero as unknown as Record<string, unknown>)[config.addonInstance],
    );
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
      "Aiuto",
      getString("settings-about-subtitle"),
      getString("settings-about-check-updates"),
      getString("settings-about-project"),
      getString("settings-about-license"),
      "AGPL-3.0-or-later",
    ];

    for (const text of expectedTexts) assert.include(renderedText, text);
    assert.equal(host.querySelectorAll("button").length, 3);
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

  it("mounts library toolbar button per Zotero 11 library-view and keeps views isolated", async function () {
    const win = Zotero.getMainWindow();
    const doc = win.document;
    const addonInstance = (Zotero as unknown as Record<string, any>)[
      config.addonInstance
    ];
    const hooks = addonInstance.hooks;
    const expectedTooltip = getString("library-toolbar-zotero-aiuto");
    assert.notEqual(expectedTooltip, "library-toolbar-zotero-aiuto");

    const rawViews = Array.from(
      ((win as unknown as Record<string, any>).ZoteroPane?.libraryViews ||
        []) as Iterable<Element>,
    );
    const primaryView = rawViews[0] as
      | (Element & {
          tabID?: string;
          getElement?: (id: string) => Element | null;
        })
      | undefined;
    assert.isDefined(primaryView, "expected a loaded Zotero 11 library-view");

    const btnSelector = '[data-zotero-aiuto-library-toolbar-btn="true"]';
    const primaryToolbar =
      primaryView!.getElement?.("zotero-items-toolbar") ||
      primaryView!.querySelector(".zotero-items-toolbar");
    assert.isNotNull(primaryToolbar, "expected library-view items toolbar");

    const initialButtons = primaryToolbar!.querySelectorAll(btnSelector);
    assert.equal(initialButtons.length, 1);
    assert.equal(
      initialButtons[0]
        .querySelector("toolbarbutton")
        ?.getAttribute("tooltiptext"),
      expectedTooltip,
    );

    await hooks.onLibraryViewLoad(win, primaryView);
    const afterReloadButtons = primaryToolbar!.querySelectorAll(btnSelector);
    assert.equal(afterReloadButtons.length, 1);
    assert.equal(
      afterReloadButtons[0]
        .querySelector("toolbarbutton")
        ?.getAttribute("tooltiptext"),
      expectedTooltip,
    );

    const secondView = doc.createElement("library-view") as Element & {
      tabID?: string;
      getElement?: (id: string) => Element | null;
    };
    const secondTabId = "test-tab-2";
    const secondToolbarId = `zotero-items-toolbar-${secondTabId}`;
    secondView.setAttribute("hidden", "true");
    secondView.tabID = secondTabId;
    const secondToolbar = doc.createXULElement("hbox");
    secondToolbar.setAttribute("id", secondToolbarId);
    secondToolbar.setAttribute("class", "zotero-items-toolbar");
    secondView.appendChild(secondToolbar);
    secondView.getElement = (id: string) =>
      id === "zotero-items-toolbar" ? secondToolbar : null;

    const mountRoot = doc.documentElement;
    assert.isNotNull(mountRoot, "expected main window documentElement");
    mountRoot.appendChild(secondView);

    try {
      await hooks.onLibraryViewLoad(win, secondView);

      const primaryAfterSecond = primaryToolbar!.querySelectorAll(btnSelector);
      const secondButtons = secondToolbar.querySelectorAll(btnSelector);
      assert.equal(primaryAfterSecond.length, 1);
      assert.equal(secondButtons.length, 1);
      assert.notEqual(
        primaryAfterSecond[0].getAttribute("id"),
        secondButtons[0].getAttribute("id"),
      );
      assert.equal(
        secondButtons[0].getAttribute("id"),
        `zotero-aiuto-library-toolbar-btn-${secondTabId}`,
      );
      assert.equal(
        secondButtons[0]
          .querySelector("toolbarbutton")
          ?.getAttribute("tooltiptext"),
        expectedTooltip,
      );

      await hooks.onLibraryViewUnload(win, secondView);
      assert.equal(secondToolbar.querySelectorAll(btnSelector).length, 0);
      assert.equal(primaryToolbar!.querySelectorAll(btnSelector).length, 1);
    } finally {
      await hooks.onLibraryViewUnload(win, secondView);
      secondView.remove();
    }
  });
});
