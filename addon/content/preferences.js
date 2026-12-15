/* global Zotero, document, window */
(function () {
  "use strict";

  try {
    // 关键日志：确认脚本文件被加载并执行
    Zotero.debug("[zotero-aiuto] preferences.js script executed.");

    const buttonId = "__addonRef__-openMainWindow";
    const openButton = document.getElementById(buttonId);

    if (openButton) {
      Zotero.debug(
        "[zotero-aiuto] Button found. Attaching click listener directly.",
      );

      openButton.addEventListener("click", function () {
        try {
          Zotero.debug("[zotero-aiuto] Button clicked - opening main window");

          const addonInstance = Zotero.ZoteroAiuto;
          if (
            addonInstance &&
            typeof addonInstance.hooks?.onOpenMainWindow === "function"
          ) {
            Zotero.debug("[zotero-aiuto] Calling onOpenMainWindow hook");
            addonInstance.hooks.onOpenMainWindow();
          } else {
            Zotero.debug("[zotero-aiuto] Hook not found, trying backup method");
            const win = Zotero.getMainWindow();
            if (win && win.document) {
              const menuItem = win.document.getElementById(
                "zotero-itemmenu-zotero-aiuto-summary",
              );
              if (menuItem) {
                menuItem.click();
              } else {
                Zotero.debug("[zotero-aiuto] Menu item not found");
              }
            }
          }
        } catch (e) {
          Zotero.debug("[zotero-aiuto] Error in button click handler: " + e);
        }
      });

      Zotero.debug("[zotero-aiuto] Click listener attached successfully.");
    } else {
      Zotero.debug("[zotero-aiuto] Button not found with ID: " + buttonId);
    }

    const addonInstance = Zotero.ZoteroAiuto;
    if (
      addonInstance &&
      typeof addonInstance.hooks?.onPrefsEvent === "function"
    ) {
      Zotero.debug(
        '[zotero-aiuto] Calling onPrefsEvent hook for "load" event.',
      );
      addonInstance.hooks.onPrefsEvent("load", { window: window });
    }
  } catch (e) {
    Zotero.debug("[zotero-aiuto] Fatal error in preferences.js: " + e);
  }
})();
