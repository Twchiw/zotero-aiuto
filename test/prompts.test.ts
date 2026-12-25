import { expect } from "chai";
import {
  DEFAULT_DEEP_READ_CHAPTER_LIMIT,
  DEFAULT_SUMMARY_PROMPT,
  MAX_DEEP_READ_CHAPTER_LIMIT,
  buildUserMessage,
  clampDeepReadChapterLimit,
  getConfiguredSummaryPrompt,
  isKnownDefaultSummaryPrompt,
  parseChapterStructureResult,
} from "../src/utils/prompts";
import {
  appendTemplateSlotsToNoteHtml,
  fillDeepReadSlot,
  getDeepReadSlotStatus,
  hasIncompleteDeepReadContent,
  isDeepReadSlotDone,
  markDeepReadSlotRunning,
  resetRunningDeepReadSlots,
  shouldRunDeepReadSlot,
} from "../src/modules/deepReadEngine";

describe("chapter structure parsing and deep-read slot helpers", function () {
  it("exports expected 12 default / 24 max chapter limits", function () {
    expect(DEFAULT_DEEP_READ_CHAPTER_LIMIT).to.equal(12);
    expect(MAX_DEEP_READ_CHAPTER_LIMIT).to.equal(24);
    expect(clampDeepReadChapterLimit(0)).to.equal(1);
    expect(clampDeepReadChapterLimit(18)).to.equal(18);
    expect(clampDeepReadChapterLimit(40)).to.equal(24);
  });

  it("parses chapter JSON from plain JSON, array, and markdown fences", function () {
    const plain = parseChapterStructureResult(
      '{"chapters":[{"id":"intro","chapter_title_zh":"引言","chapter_title_en":"Introduction","sourceHeadingIds":["h2","h3"],"charCount":1200}]}',
    );
    const fenced = parseChapterStructureResult(
      '```json\n{"chapters":[{"id":"method","chapter_title_zh":"方法","chapter_title_en":"Method"}]}\n```',
    );
    const bareArray = parseChapterStructureResult(
      '[{"id":"exp","chapter_title_zh":"实验","chapter_title_en":"Experiments"}]',
    );

    expect(plain.status).to.equal("chapters");
    expect(plain.source).to.equal("json");
    expect(plain.chapters[0]).to.deep.equal({
      id: "intro",
      chapter_title_zh: "引言",
      chapter_title_en: "Introduction",
      sourceHeadingIds: ["h2", "h3"],
      charCount: 1200,
    });
    expect(fenced.status).to.equal("chapters");
    expect(fenced.chapters[0]).to.include({
      id: "method",
      chapter_title_en: "Method",
    });
    expect(bareArray.status).to.equal("chapters");
    expect(bareArray.chapters[0]).to.include({ id: "exp" });
  });

  it("respects maxChapters above 12 (up to 24)", function () {
    const makeChapters = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `ch${i + 1}`,
        chapter_title_zh: `第${i + 1}章`,
        chapter_title_en: `Chapter ${i + 1}`,
      }));

    const res18 = parseChapterStructureResult(
      JSON.stringify({ chapters: makeChapters(20) }),
      18,
    );
    const res24 = parseChapterStructureResult(
      JSON.stringify({ chapters: makeChapters(30) }),
      30,
    );
    const resDefault = parseChapterStructureResult(
      JSON.stringify({ chapters: makeChapters(20) }),
    );

    expect(res18.chapters).to.have.lengthOf(18);
    expect(res24.chapters).to.have.lengthOf(24);
    expect(resDefault.chapters).to.have.lengthOf(12);
  });

  it("distinguishes explicit empty JSON from invalid responses", function () {
    expect(parseChapterStructureResult('{"chapters": []}')).to.deep.equal({
      status: "empty",
      chapters: [],
      source: "json",
    });
    expect(parseChapterStructureResult("```json\n[]\n```")).to.deep.equal({
      status: "empty",
      chapters: [],
      source: "json",
    });
    expect(parseChapterStructureResult("not chapters at all")).to.deep.equal({
      status: "invalid",
      chapters: [],
      source: "invalid",
    });
    expect(parseChapterStructureResult('{"other": []}')).to.deep.equal({
      status: "invalid",
      chapters: [],
      source: "invalid",
    });
    expect(
      parseChapterStructureResult('{"chapters": [{"id": "ch1"}, {}]}'),
    ).to.deep.equal({
      status: "invalid",
      chapters: [],
      source: "invalid",
    });
    // Legacy title_zh / title_en are no longer the primary contract
    expect(
      parseChapterStructureResult(
        '{"chapters":[{"id":"ch1","title_zh":"引言","title_en":"Introduction"}]}',
      ),
    ).to.deep.equal({
      status: "invalid",
      chapters: [],
      source: "invalid",
    });
  });

  it("extracts malformed JSON with regex fallback for chapter_title_zh/en", function () {
    const parsed = parseChapterStructureResult(
      'chapters: [{"chapter_title_zh":"背景", "chapter_title_en":"Background"}]',
    );
    expect(parsed.status).to.equal("chapters");
    expect(parsed.source).to.equal("regex");
    expect(parsed.chapters[0]).to.deep.equal({
      id: "ch1",
      chapter_title_zh: "背景",
      chapter_title_en: "Background",
    });

    const enOnly = parseChapterStructureResult(
      'broken: [{"chapter_title_en":"Introduction"}, {"chapter_title_en":"Methods"}]',
    );
    expect(enOnly.status).to.equal("chapters");
    expect(enOnly.source).to.equal("regex");
    expect(enOnly.chapters).to.deep.equal([
      {
        id: "ch1",
        chapter_title_zh: "Introduction",
        chapter_title_en: "Introduction",
      },
      {
        id: "ch2",
        chapter_title_zh: "Methods",
        chapter_title_en: "Methods",
      },
    ]);
  });

  it("manages zab:slot status lifecycle and incomplete detection", function () {
    const skeleton = appendTemplateSlotsToNoteHtml("", [
      { id: "ch1", title: "1. 引言", headingLevel: 2 },
      { id: "ch2", title: "2. 方法", headingLevel: 2 },
    ]);
    const running = markDeepReadSlotRunning(skeleton, "ch1", "1. 引言", 2);
    expect(getDeepReadSlotStatus(running, "ch1")).to.equal("running");
    expect(isDeepReadSlotDone(running, "ch1")).to.equal(false);

    const reset = resetRunningDeepReadSlots(running);
    expect(getDeepReadSlotStatus(reset, "ch1")).to.equal("pending");

    const filled = fillDeepReadSlot(
      skeleton,
      "ch1",
      "### 小节\n\n正文",
      "1. 引言",
      "done",
      2,
    );
    expect(getDeepReadSlotStatus(filled, "ch1")).to.equal("done");
    expect(shouldRunDeepReadSlot(filled, "ch1")).to.equal(false);
    expect(shouldRunDeepReadSlot(filled, "ch2")).to.equal(true);
    expect(hasIncompleteDeepReadContent(filled)).to.equal(true);

    const completed = fillDeepReadSlot(
      filled,
      "ch2",
      "方法正文内容足够长",
      "2. 方法",
      "done",
      2,
    );
    expect(hasIncompleteDeepReadContent(completed)).to.equal(false);

    const exportedHtml = [
      "<h1>[Deep Reading] Paper</h1>",
      "<h2>Intro</h2>",
      "<p>Done content with enough detail for the first chapter.</p>",
      "<h2>Method</h2>",
      "<p>⏳ Waiting for generation...</p>",
    ].join("\n");
    expect(hasIncompleteDeepReadContent(exportedHtml)).to.equal(true);
  });

  describe("localized prompt defaults", function () {
    let previousAddon: any;
    let previousLocale: any;
    let previousZotero: any;

    beforeEach(function () {
      previousAddon = (globalThis as any).addon;
      previousLocale = previousAddon?.data?.locale;
      previousZotero = (globalThis as any).Zotero;
      const addon = previousAddon || { data: {} };
      addon.data = addon.data || {};
      (globalThis as any).addon = addon;
      (globalThis as any).Zotero = {
        ...(previousZotero || {}),
        locale: "en-US",
        Prefs: {
          ...(previousZotero?.Prefs || {}),
          get(key: string, ...args: unknown[]) {
            if (key.endsWith(".promptLanguage")) return undefined;
            return previousZotero?.Prefs?.get?.(key, ...args);
          },
        },
      };
      addon.data.locale = {
        current: {
          formatMessagesSync(requests: Array<{ id: string }>) {
            return requests.map(({ id }) => ({
              value: id.endsWith("settings-image-summary-default-language")
                ? "English"
                : undefined,
            }));
          },
        },
      };
    });

    afterEach(function () {
      if (previousAddon) {
        (globalThis as any).addon = previousAddon;
        previousAddon.data = previousAddon.data || {};
        previousAddon.data.locale = previousLocale;
      } else {
        delete (globalThis as any).addon;
      }
      if (previousZotero === undefined) {
        delete (globalThis as any).Zotero;
      } else {
        (globalThis as any).Zotero = previousZotero;
      }
    });

    it("does not override the selected prompt language by default", function () {
      const message = buildUserMessage("请用中文总结这篇论文。", "Paper body");

      expect(message).to.include("请用中文总结这篇论文。");
      expect(message).to.not.include("Please answer in English.");
      expect(message).to.not.include("请用中文回答。");
    });

    it("omits <Paper> wrapper when text is empty or whitespace-only", function () {
      expect(buildUserMessage("Plan chapters.", "")).to.equal("Plan chapters.");
      expect(buildUserMessage("Plan chapters.", "   \n\t  ")).to.equal(
        "Plan chapters.",
      );
    });

    it("preserves custom summary prompts and resolves built-in defaults", function () {
      const customPrompt = "请用中文总结并输出要点。";
      expect(isKnownDefaultSummaryPrompt(customPrompt)).to.equal(false);
      expect(getConfiguredSummaryPrompt(customPrompt)).to.equal(customPrompt);
      expect(isKnownDefaultSummaryPrompt(DEFAULT_SUMMARY_PROMPT)).to.equal(
        true,
      );
      expect(getConfiguredSummaryPrompt(DEFAULT_SUMMARY_PROMPT)).to.equal(
        DEFAULT_SUMMARY_PROMPT,
      );
      expect(getConfiguredSummaryPrompt(undefined)).to.equal(
        DEFAULT_SUMMARY_PROMPT,
      );
    });
  });
});
