import { expect } from "chai";
import {
  getLocaleID,
  getString,
  localizeAttribute,
  localizeLabel,
  localizePlaceholder,
  localizeText,
  localizeTitle,
  localizeTooltip,
} from "../src/utils/locale";

describe("i18n getString helper", function () {
  let previousAddon: any;
  let globalAddon: any;

  beforeEach(function () {
    previousAddon = (globalThis as any).addon;
    globalAddon = previousAddon || { data: {} };
    (globalThis as any).addon = globalAddon;
    globalAddon.data = globalAddon.data || {};
  });

  afterEach(function () {
    if (previousAddon) {
      (globalThis as any).addon = previousAddon;
      previousAddon.data = previousAddon.data || {};
      previousAddon.data.locale = undefined;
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
        expect(getLocaleID("prefixed-key")).to.equal(
          "zotero-aiuto-prefixed-key",
        );
        expect(getString("status")).to.equal("状态");
      },
    );
  });

  it("applies localized text and common attributes", function () {
    class FakeElement {
      textContent = "";
      attributes = new Map<string, string>();
      setAttribute(name: string, value: string) {
        this.attributes.set(name, value);
      }
    }

    withMessages(
      {
        "helper-text": "正文",
        "helper-title": "标题",
        "helper-placeholder": "请输入",
        "helper-label": "按钮",
        "helper-tooltip": "提示",
        "helper-aria": "无障碍标签",
      },
      () => {
        const text = new FakeElement();
        const title = new FakeElement();
        const placeholder = new FakeElement();
        const label = new FakeElement();
        const tooltip = new FakeElement();
        const aria = new FakeElement();

        localizeText(text as unknown as Element, "helper-text");
        localizeTitle(title as unknown as Element, "helper-title");
        localizePlaceholder(
          placeholder as unknown as Element,
          "helper-placeholder",
        );
        localizeLabel(label as unknown as Element, "helper-label");
        localizeTooltip(tooltip as unknown as Element, "helper-tooltip");
        localizeAttribute(
          aria as unknown as Element,
          "aria-label",
          "helper-aria",
        );

        expect(text.textContent).to.equal("正文");
        expect(title.attributes.get("title")).to.equal("标题");
        expect(placeholder.attributes.get("placeholder")).to.equal("请输入");
        expect(label.attributes.get("label")).to.equal("按钮");
        expect(tooltip.attributes.get("tooltiptext")).to.equal("提示");
        expect(aria.attributes.get("aria-label")).to.equal("无障碍标签");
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
