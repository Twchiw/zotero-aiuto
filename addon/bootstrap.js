var chromeHandle;
var pluginScope;
var Services;

function install(data, reason) {}

async function startup(data, reason) {
  if (!Services) {
    Services = ChromeUtils.importESModule(
      "resource://gre/modules/Services.sys.mjs",
    ).Services;
  }
  if (typeof Zotero === "undefined" || !Zotero) {
    throw new Error("zotero-aiuto: Zotero global is unavailable at startup.");
  }
  // Zotero beta builds may append a +revision or dotted build identifier.
  var versionMatch =
    /^(\d+)(?:\.\d+)*(?:[-.](?:beta|dev|alpha|rc)[\w.-]*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(
      String(Zotero.version),
    );
  var majorVersion = versionMatch ? Number(versionMatch[1]) : 0;
  if (majorVersion < 7)
    throw new Error(
      "zotero-aiuto: requires Zotero 7 or later, got: " + Zotero.version,
    );

  var missing = [];
  if (
    !Zotero.PreferencePanes ||
    typeof Zotero.PreferencePanes.register !== "function"
  )
    missing.push("PreferencePanes.register");
  if (
    !Zotero.ItemTreeManager ||
    typeof Zotero.ItemTreeManager.registerColumn !== "function"
  )
    missing.push("ItemTreeManager.registerColumn");
  if (typeof IOUtils === "undefined") missing.push("IOUtils");
  if (typeof PathUtils === "undefined") missing.push("PathUtils");
  if (typeof Localization === "undefined") missing.push("Localization");
  if (missing.length)
    throw new Error(
      "zotero-aiuto: Zotero " +
        Zotero.version +
        " is missing required capabilities: " +
        missing.join(", "),
    );

  var rootURI = data.rootURI || data.resourceURI.spec;
  if (rootURI.slice(-1) !== "/") rootURI += "/";
  var scriptRoot = rootURI + "content/scripts/";

  try {
    var aomStartup = Components.classes[
      "@mozilla.org/addons/addon-manager-startup;1"
    ].getService(Components.interfaces.amIAddonManagerStartup);
    chromeHandle = aomStartup.registerChrome(
      Services.io.newURI(rootURI + "manifest.json"),
      [["content", "__addonRef__", rootURI + "content/"]],
    );

    // Run plugin code in its own sandbox compartment to isolate globals.
    pluginScope = new Components.utils.Sandbox(
      Services.scriptSecurityManager.getSystemPrincipal(),
      {
        sandboxName: data.id,
        wantGlobalProperties: [
          "TextEncoder",
          "TextDecoder",
          "URL",
          "XMLHttpRequest",
          "fetch",
          "Blob",
          "File",
          "FormData",
          "atob",
          "btoa",
        ],
      },
    );
    pluginScope.Zotero = Zotero;
    pluginScope.Services = Services;
    pluginScope.Components = Components;
    pluginScope.ChromeUtils = ChromeUtils;
    pluginScope.rootURI = rootURI;
    pluginScope._globalThis = pluginScope;
    pluginScope.globalThis = pluginScope;
    pluginScope.console = Zotero.getMainWindow()
      ? Zotero.getMainWindow().console
      : { log: Zotero.debug, error: Zotero.logError };
    var nativeBrowserGlobals = {
      DOMParser: typeof DOMParser === "undefined" ? undefined : DOMParser,
      XMLSerializer:
        typeof XMLSerializer === "undefined" ? undefined : XMLSerializer,
      AbortController:
        typeof AbortController === "undefined" ? undefined : AbortController,
    };
    Object.keys(nativeBrowserGlobals).forEach(function (name) {
      // Startup can precede the first main window. Resolve window-only APIs
      // when used, and avoid retaining constructors from a closed window.
      Object.defineProperty(pluginScope, name, {
        configurable: true,
        get: function () {
          if (nativeBrowserGlobals[name]) return nativeBrowserGlobals[name];
          var mainWindow = Zotero.getMainWindow();
          return mainWindow ? mainWindow[name] : undefined;
        },
      });
    });
    var timers = ChromeUtils.importESModule(
      "resource://gre/modules/Timer.sys.mjs",
    );
    pluginScope.setTimeout = timers.setTimeout;
    pluginScope.clearTimeout = timers.clearTimeout;
    pluginScope.setInterval = timers.setInterval;
    pluginScope.clearInterval = timers.clearInterval;
    pluginScope.IOUtils = IOUtils;
    pluginScope.PathUtils = PathUtils;
    pluginScope.Localization = Localization;

    loadPluginScript(scriptRoot + "__addonRef__.js");
    await Zotero.__addonInstance__.hooks.onStartup(reason === APP_STARTUP);
  } catch (error) {
    try {
      await shutdown(data, reason);
    } catch (cleanupError) {
      Zotero.logError(cleanupError);
    }
    throw error;
  }
}

async function onMainWindowLoad(data, reason) {
  if (Zotero.__addonInstance__)
    await Zotero.__addonInstance__.hooks.onMainWindowLoad(data.window);
}

async function onMainWindowUnload(data, reason) {
  if (Zotero.__addonInstance__)
    await Zotero.__addonInstance__.hooks.onMainWindowUnload(data.window);
}

async function shutdown(data, reason) {
  if (reason === APP_SHUTDOWN) return;
  try {
    if (Zotero && Zotero.__addonInstance__)
      await Zotero.__addonInstance__.hooks.onShutdown();
  } finally {
    if (chromeHandle) {
      chromeHandle.destruct();
      chromeHandle = null;
    }
    pluginScope = null;
  }
}

function uninstall(data, reason) {}

function loadPluginScript(uri) {
  if (Services.scriptloader.loadSubScriptWithOptions) {
    // Newer Gecko rejects packaged jar:file: scripts unless their trusted URL is explicitly allowed.
    Services.scriptloader.loadSubScriptWithOptions(uri, {
      target: pluginScope,
      allowUnsafeURL: true,
      charset: "UTF-8",
    });
  } else {
    Services.scriptloader.loadSubScript(uri, pluginScope, "UTF-8");
  }
}
