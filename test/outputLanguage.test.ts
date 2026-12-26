import { expect } from "chai";
import {
  OUTPUT_LANGUAGE_MAX_LENGTH,
  applyOutputLanguageToConversation,
  applyOutputLanguageToPrompt,
  buildOutputLanguageDirective,
  mergeSystemPromptWithOutputLanguage,
  normalizeOutputLanguage,
  resolveOutputLanguageDirective,
} from "../src/utils/outputLanguage";

// 刻意不替换全局 Zotero：套件运行在真实 Zotero 进程内，在模块作用域改写
// globalThis.Zotero 会让插件的启动/收尾钩子拿到假对象，mocha 永远等不到结束
// 信号（CI 上表现为 test job 挂起直到超时）。被测函数全部支持显式传入
// language/domain，因此这里不需要任何全局桩，也不会写入真实偏好。

describe("output language control", function () {
  it("normalizes user input instead of trusting it verbatim", function () {
    expect(normalizeOutputLanguage("  简体 中文 \n")).to.equal("简体 中文");
    expect(normalizeOutputLanguage("English <script>")).to.equal(
      "English script",
    );
    expect(normalizeOutputLanguage(undefined)).to.equal("");
    expect(normalizeOutputLanguage("x".repeat(200)).length).to.equal(
      OUTPUT_LANGUAGE_MAX_LENGTH,
    );
  });

  it("produces no directive when the setting is empty", function () {
    expect(buildOutputLanguageDirective("")).to.equal("");
    const prompt = "Summarize this paper.";
    expect(applyOutputLanguageToPrompt(prompt, { language: "" })).to.equal(
      prompt,
    );
  });

  it("preserves general language fidelity rules without discipline injection", function () {
    const zh = buildOutputLanguageDirective("简体中文");
    expect(zh).to.contain("目标语言：简体中文");
    expect(zh).to.contain("忠实于原文");
    expect(zh).not.to.contain("学科口径：");
    const en = buildOutputLanguageDirective("English");
    expect(en).to.contain("Target language: English");
    expect(en).to.contain("Stay faithful");
    expect(en).not.to.contain("Discipline profile:");
  });

  it("injects the rule into single-turn prompts exactly once", function () {
    const prompt = "Explain the argument.";
    const context = { language: "English" };
    const once = applyOutputLanguageToPrompt(prompt, context);
    const twice = applyOutputLanguageToPrompt(once, context);
    expect(once).to.contain(prompt);
    expect(once).to.contain("Target language: English");
    expect(twice).to.equal(once);
    expect(once.split("<output-language>").length - 1).to.equal(1);
  });

  it("injects into the first user message only and keeps the input intact", function () {
    const conversation = [
      { role: "system" as const, content: "system prompt" },
      { role: "user" as const, content: "chapter prompt" },
      { role: "assistant" as const, content: "previous answer" },
      { role: "user" as const, content: "follow up" },
    ];
    const next = applyOutputLanguageToConversation(conversation, {
      language: "简体中文",
    });
    expect(next).to.have.length(4);
    expect(next[0].content).to.equal("system prompt");
    expect(next[1].content).to.contain("<output-language>");
    expect(next[2].content).to.equal("previous answer");
    expect(next[3].content).to.equal("follow up");
    expect(conversation[1].content).to.equal("chapter prompt");
    const again = applyOutputLanguageToConversation(next, {
      language: "简体中文",
    });
    expect(again[1].content).to.equal(next[1].content);
  });

  it("respects explicit opt-out", function () {
    const prompt = "return json";
    const context = { language: "简体中文" };
    expect(
      applyOutputLanguageToPrompt(prompt, {
        ...context,
        skipOutputLanguage: true,
      }),
    ).to.equal(prompt);
    const conversation = [{ role: "user" as const, content: "plan" }];
    expect(
      applyOutputLanguageToConversation(conversation, {
        ...context,
        skipOutputLanguage: true,
      })[0].content,
    ).to.equal("plan");
  });

  it("covers task prompts and chat", function () {
    const base = { language: "English" };
    for (const task of ["summary", "literature-review", "mindmap"]) {
      expect(
        applyOutputLanguageToPrompt("task prompt", { ...base, task }),
      ).to.contain("<output-language>");
    }
    const chat = applyOutputLanguageToConversation(
      [{ role: "user" as const, content: "chat prompt" }],
      { ...base, task: "chat" },
    );
    expect(chat[0].content).to.contain("<output-language>");
  });

  it("honours an explicit empty language even when the pref has a value", function () {
    const prompt = "keep as is";
    expect(applyOutputLanguageToPrompt(prompt, { language: "" })).to.equal(
      prompt,
    );
    expect(
      applyOutputLanguageToConversation(
        [{ role: "user" as const, content: "keep" }],
        { language: "" },
      )[0].content,
    ).to.equal("keep");
  });

  it("exposes resolveOutputLanguageDirective and idempotent mergeSystemPromptWithOutputLanguage", function () {
    expect(resolveOutputLanguageDirective({ language: "" })).to.equal("");
    expect(
      resolveOutputLanguageDirective({
        language: "English",
        skipOutputLanguage: true,
      }),
    ).to.equal("");
    const directive = resolveOutputLanguageDirective({ language: "English" });
    expect(directive).to.contain("<output-language>");
    const merged = mergeSystemPromptWithOutputLanguage("System base", {
      language: "English",
    });
    expect(merged).to.contain("System base");
    expect(merged).to.contain("<output-language>");
    expect(
      mergeSystemPromptWithOutputLanguage(merged, { language: "English" }),
    ).to.equal(merged);
  });
});
