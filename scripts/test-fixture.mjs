export const testFixture = `(() => {
const fs = require("node:fs");
const path = require("node:path");
const { FluentBundle, FluentResource } = require("@fluent/bundle");
const bundle = new FluentBundle("zh-CN", { useIsolating: false });
for (const file of ["addon.ftl", "mainWindow.ftl", "preferences.ftl"]) {
  const src = fs.readFileSync(path.resolve("addon/locale/zh-CN", file), "utf8");
  bundle.addResource(new FluentResource(src));
}
const fixturePrefs = new Map();
globalThis.Zotero = { locale: "zh-CN", Collections: { get: () => false }, Prefs: {
  get: (key) => fixturePrefs.get(key),
  set: (key, value) => fixturePrefs.set(key, value),
  clear: (key) => fixturePrefs.delete(key),
} };
globalThis.addon = {
  data: {
    locale: {
      current: {
        formatMessagesSync(requests) {
          return requests.map(({ id, args }) => {
            const msg = bundle.getMessage(id);
            if (!msg) return null;
            const value = msg.value ? bundle.formatPattern(msg.value, args) : null;
            const attributes = Object.entries(msg.attributes || {}).map(([name, pattern]) => ({
              name,
              value: bundle.formatPattern(pattern, args),
            }));
            return { value, attributes };
          });
        },
      },
    },
  },
};
globalThis.ztoolkit = { log() {} };
})();`;
