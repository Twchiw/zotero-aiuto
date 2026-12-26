import { expect } from "chai";
import {
  classifyZoteroAiutoNote,
  getTemplateIdsFromNoteTags,
  inspectZoteroAiutoNote,
  isTemplateNote,
} from "../src/modules/aiNoteClassifier";

describe("AI note classifier", function () {
  it("recognizes only AI-Template:<id> tagged notes as template notes", function () {
    expect(isTemplateNote([])).to.equal(false);
    expect(isTemplateNote([{ tag: "AI-Generated" }])).to.equal(false);
    expect(isTemplateNote([{ tag: "AI-Summary" }])).to.equal(false);
    expect(isTemplateNote([{ tag: "AI-DeepRead" }])).to.equal(false);
    expect(isTemplateNote([{ tag: "zotero-aiuto-Chat" }])).to.equal(false);
    expect(isTemplateNote([{ tag: "AI-Template:builtin-summary" }])).to.equal(
      true,
    );
    expect(
      getTemplateIdsFromNoteTags([
        { tag: "ai-template:custom-1" },
        { tag: "AI-Template:custom-1" },
        { tag: "AI-Template:custom-2" },
        { tag: "reading" },
      ]),
    ).to.deep.equal(["custom-1", "custom-2"]);
  });

  it("classifies completed AI-Template:<id> notes and excludes incomplete drafts", function () {
    expect(
      classifyZoteroAiutoNote([{ tag: "AI-Template:builtin-summary" }], ""),
    ).to.equal("template");
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-deep-read" }, { tag: "AI-Incomplete" }],
        "<p>Draft</p>",
      ),
    ).to.equal(null);
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-Summary" }],
        "<h2>AI 总结 - Paper</h2><p>Summary</p>",
      ),
    ).to.equal(null);
    expect(
      classifyZoteroAiutoNote(
        [{ tag: "AI-DeepRead" }],
        "<h2>AI 精读 - Paper</h2><p>Detail</p>",
      ),
    ).to.equal(null);
  });

  it("inspects AI-Template notes together with zab:slot completeness", function () {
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
      inspectZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-summary" }],
        "<p>ok</p>",
      ),
    ).to.deep.equal({
      category: "template",
      hasSlots: false,
      isComplete: true,
      templateIds: ["builtin-summary"],
    });

    expect(
      inspectZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-deep-read" }],
        completeSlots,
      ),
    ).to.deep.equal({
      category: "template",
      hasSlots: true,
      isComplete: true,
      templateIds: ["builtin-deep-read"],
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

    expect(
      inspectZoteroAiutoNote(
        [{ tag: "AI-Template:builtin-summary" }, { tag: "AI-Incomplete" }],
        "<p>partial</p>",
      ),
    ).to.deep.equal({
      category: "template",
      hasSlots: false,
      isComplete: false,
      templateIds: ["builtin-summary"],
    });

    // Legacy tags and untagged slot HTML without AI-Template:<id> return null category
    expect(
      inspectZoteroAiutoNote([{ tag: "AI-Summary" }], "<p>ok</p>"),
    ).to.deep.equal({
      category: null,
      hasSlots: false,
      isComplete: false,
      templateIds: [],
    });

    expect(inspectZoteroAiutoNote([], incompleteSlots)).to.deep.equal({
      category: null,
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
