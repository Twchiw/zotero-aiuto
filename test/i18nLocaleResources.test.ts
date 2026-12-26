import { expect } from "chai";
import { getString } from "../src/utils/locale";

describe("i18n getString helper", function () {
  let previousAddon: any;
  let globalAddon: any;
  let previousLocale: any;

  beforeEach(function () {
    previousAddon = (globalThis as any).addon;
    globalAddon = previousAddon || { data: {} };
    (globalThis as any).addon = globalAddon;
    globalAddon.data = globalAddon.data || {};
    previousLocale = globalAddon.data.locale;
  });

  afterEach(function () {
    if (previousAddon) {
      (globalThis as any).addon = previousAddon;
      previousAddon.data = previousAddon.data || {};
      previousAddon.data.locale = previousLocale;
    } else {
      delete globalAddon.data.locale;
    }
  });

  it("falls back to the raw key when locale data is unavailable", function () {
    delete globalAddon.data.locale;
    expect(getString("missing-ui-key")).to.equal("missing-ui-key");
  });

  it("formats prefixed messages and attributes", function () {
    withMessages(
      {
        "zotero-aiuto-prefixed-key": "Prefixed value",
        "zotero-aiuto-status": "状态",
      },
      () => {
        expect(getString("prefixed-key")).to.equal("Prefixed value");
        expect(getString("status")).to.equal("状态");
      },
    );
  });

  it("keeps current template and endpoint labels available", function () {
    withMessages(
      {
        "settings-prompts-title-summary": "总结模板",
        "settings-templates-section-steps": "步骤",
        "llm-endpoint-provider-openai-compat": "OpenAI 兼容",
        "task-queue-title": "任务队列",
      },
      () => {
        expect(getString("settings-prompts-title-summary")).to.equal(
          "总结模板",
        );
        expect(getString("settings-templates-section-steps")).to.equal("步骤");
        expect(getString("llm-endpoint-provider-openai-compat")).to.equal(
          "OpenAI 兼容",
        );
        expect(getString("task-queue-title")).to.equal("任务队列");
      },
    );
  });

  function withMessages(messages: Record<string, string>, run: () => void) {
    globalAddon.data.locale = {
      current: {
        formatMessagesSync(requests: Array<{ id: string }>) {
          return requests.map(({ id }) => ({
            value:
              messages[id] ??
              Object.entries(messages).find(([key]) =>
                id.endsWith(`-${key}`),
              )?.[1],
          }));
        },
      },
    };
    run();
  }
});
