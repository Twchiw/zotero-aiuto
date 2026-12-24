import { expect } from "chai";
import {
  classifyZoteroAiutoNote,
  inspectZoteroAiutoNote,
  isDeepReadNote,
  isRegularSummaryNote,
} from "../src/modules/aiNoteClassifier";

describe("AI note classifier", function () {
  it("does not treat saved follow-up chat notes as summary notes", function () {
    const noteHtml = "<h2>zotero-aiuto - 后续追问 - Paper</h2><p>Q: why?</p>";
    const oldTitleHtml = "<h2>zotero-aiuto - 后续追问笔记</h2><p>Q: why?</p>";

    expect(isRegularSummaryNote([], noteHtml)).to.equal(false);
    expect(isRegularSummaryNote([], oldTitleHtml)).to.equal(false);
    expect(
      isRegularSummaryNote([{ tag: "zotero-aiuto-Chat" }], noteHtml),
    ).to.equal(false);
  });

  it("recognizes regular summary notes only by the current tag", function () {
    expect(isRegularSummaryNote([{ tag: "AI-Generated" }], "")).to.equal(false);
    expect(
      isRegularSummaryNote([], "<h2>AI 总结 - Paper</h2><p>Summary</p>"),
    ).to.equal(false);
    expect(isRegularSummaryNote([{ tag: "AI-Summary" }], "")).to.equal(true);
  });

  it("does not reject a tagged summary with arbitrary HTML", function () {
    const noteHtml = "<h2>[总结] 作为研究主题</h2>";

    expect(isRegularSummaryNote([{ tag: "AI-Summary" }], noteHtml)).to.equal(
      true,
    );
  });

  it("recognizes AI summary and deep-read tags separately", function () {
    expect(isRegularSummaryNote([{ tag: "AI-Summary" }], "")).to.equal(true);
    expect(isRegularSummaryNote([{ tag: "AI-DeepRead" }], "")).to.equal(false);
    expect(isDeepReadNote([{ tag: "AI-DeepRead" }], "")).to.equal(true);
    expect(classifyZoteroAiutoNote([{ tag: "AI-Summary" }], "")).to.equal(
      "summary",
    );
    expect(classifyZoteroAiutoNote([{ tag: "AI-DeepRead" }], "")).to.equal(
      "deepRead",
    );
  });

  it("recognizes deep-read notes only by the current tag", function () {
    const oldDeepReadHtml = "<h2>AI 精读 - Paper</h2><p>Detail</p>";

    expect(isDeepReadNote([], oldDeepReadHtml)).to.equal(false);
    expect(isDeepReadNote([{ tag: "AI-DeepRead" }], "<p>Detail</p>")).to.equal(
      true,
    );
    expect(isRegularSummaryNote([], oldDeepReadHtml)).to.equal(false);
    expect(
      classifyZoteroAiutoNote([{ tag: "AI-DeepRead" }], oldDeepReadHtml),
    ).to.equal("deepRead");
  });

  it("keeps current deep-read slot notes classified by tag", function () {
    const deepReadHtml = [
      "<h1>[精读] Paper</h1>",
      "<!-- zab:slot:overview:done -->",
      "<p>Detailed reading</p>",
      "<!-- zab:slot:overview:end -->",
    ].join("\n");
    const tags = [{ tag: "AI-DeepRead" }];

    expect(isRegularSummaryNote(tags, deepReadHtml)).to.equal(false);
    expect(isDeepReadNote(tags, deepReadHtml)).to.equal(true);
  });

  it("inspects AI note categories together with zab:slot completeness", function () {
    const completeSlots = [
      "<h1>Deep Read</h1>",
      "<!-- zab:slot:ch1:done --><p>A</p><!-- zab:slot:ch1:end -->",
      "<!-- zab:slot:ch2:done --><p>B</p><!-- zab:slot:ch2:end -->",
    ].join("\n");
    const incompleteSlots = [
      "<h1>Deep Read</h1>",
      "<!-- zab:slot:ch1:done --><p>A</p><!-- zab:slot:ch1:end -->",
      "<!-- zab:slot:ch2:pending --><p>Waiting</p><!-- zab:slot:ch2:end -->",
    ].join("\n");

    expect(
      inspectZoteroAiutoNote([{ tag: "AI-Summary" }], "<p>ok</p>"),
    ).to.deep.equal({
      category: "summary",
      hasSlots: false,
      isComplete: true,
      templateIds: [],
    });

    expect(
      inspectZoteroAiutoNote([{ tag: "AI-DeepRead" }], completeSlots),
    ).to.deep.equal({
      category: "deepRead",
      hasSlots: true,
      isComplete: true,
      templateIds: [],
    });

    expect(
      inspectZoteroAiutoNote([{ tag: "AI-DeepRead" }], incompleteSlots),
    ).to.deep.equal({
      category: "deepRead",
      hasSlots: true,
      isComplete: false,
      templateIds: [],
    });

    expect(
      inspectZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-deep-read" }],
        incompleteSlots,
      ),
    ).to.deep.equal({
      category: "template",
      hasSlots: true,
      isComplete: false,
      templateIds: ["builtin-deep-read"],
    });

    expect(inspectZoteroAiutoNote([], incompleteSlots)).to.deep.equal({
      category: "deepRead",
      hasSlots: true,
      isComplete: false,
      templateIds: [],
    });

    expect(
      inspectZoteroAiutoNote([{ tag: "reading" }], "<p>User note</p>"),
    ).to.deep.equal({
      category: null,
      hasSlots: false,
      isComplete: false,
      templateIds: [],
    });
  });
});
