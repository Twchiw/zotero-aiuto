import { expect } from "chai";
import {
  DEEP_READ_SLOT_PREFIX,
  appendTemplateSlotsToNoteHtml,
  fillDeepReadSlot,
  markDeepReadSlotRunning,
  repairDeepReadSlotMath,
  replaceDeepReadSlotHtml,
  shiftMarkdownHeadingLevels,
} from "../src/modules/deepReadEngine";

function runningSlotHtml(
  slotId: string,
  title: string,
  level: 2 | 3 = 2,
): string {
  return [
    `<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:running -->`,
    `<h${level}>${title}</h${level}>`,
    "<p>🔄 正在生成...</p>",
    `<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:end -->`,
  ].join("\n");
}

describe("Deep read slot HTML replacement and heading hierarchy", function () {
  it("keeps `$&` in generated content from splicing the slot block in", function () {
    const filled = replaceDeepReadSlotHtml(
      runningSlotHtml("method", "Methods"),
      "method",
      '<p>Complete clinical cure requires CSSS <span class="math">$&lt;9$</span>.</p>',
      "done",
    );

    expect(filled).to.contain("$&lt;9$");
    expect(filled).to.not.contain(":running -->");
    expect(filled).to.not.contain("🔄 正在生成...");
  });

  it("keeps `$&` from duplicating previously generated slots on refill", function () {
    const doneNote = [
      `<!-- ${DEEP_READ_SLOT_PREFIX}:intro:done -->`,
      "<h2>Introduction</h2>",
      "<p>Done intro content.</p>",
      `<!-- ${DEEP_READ_SLOT_PREFIX}:intro:end -->`,
      runningSlotHtml("results", "Results"),
    ].join("\n");

    const filled = replaceDeepReadSlotHtml(
      doneNote,
      "results",
      "<p>NO level $&gt;25$ ppm was not observed.</p>",
      "done",
    );

    expect(filled).to.contain("$&gt;25$");
    expect(filled).to.not.contain("🔄 正在生成...");
    expect(filled.match(/zab:slot:intro:done/g)).to.have.length(1);
  });

  it("still replaces the slot with the new content", function () {
    const filled = replaceDeepReadSlotHtml(
      runningSlotHtml("method", "Methods"),
      "method",
      "<p>Freshly generated methods content.</p>",
      "done",
    );

    expect(filled).to.contain("Freshly generated methods content.");
    expect(filled).to.contain(`<!-- ${DEEP_READ_SLOT_PREFIX}:method:done -->`);
    expect(filled).to.not.contain("<h2>Methods</h2>");
  });

  it("shifts ATX heading levels while leaving fenced code blocks untouched", function () {
    const md = [
      "# Top Title",
      "",
      "## Subsection",
      "",
      "```python",
      "# Python comment stays untouched",
      "## Another comment",
      "```",
      "",
      "~~~bash",
      "# Shell comment stays untouched",
      "~~~",
      "",
      "### Detail",
    ].join("\n");

    const shifted = shiftMarkdownHeadingLevels(md, 3);
    expect(shifted).to.include("### Top Title");
    expect(shifted).to.include("#### Subsection");
    expect(shifted).to.include("##### Detail");
    expect(shifted).to.include("# Python comment stays untouched");
    expect(shifted).to.include("## Another comment");
    expect(shifted).to.include("# Shell comment stays untouched");
  });

  it("turns long prose H1 lines into plain paragraphs without affecting heading shift", function () {
    const prose =
      "在互联网安全领域，基于域名系统（DNS）的反射放大分布式拒绝服务（DRDoS）攻击一直是一项严峻的挑战。尽管学术界和工业界已经提出了多种防御措施，但开放DNS基础设施依然频繁被攻击者滥用。";
    const md = `## 概述\n\n# ${prose}`;
    const shifted = shiftMarkdownHeadingLevels(md, 3);
    expect(shifted).to.include("### 概述");
    expect(shifted).to.include(`\n\n${prose}`);
    expect(shifted).to.not.include(`# ${prose}`);
  });

  it("renders H2/H3 slot headings, deduplicates equivalent leading titles, and prevents level collisions", function () {
    const h2Note = runningSlotHtml("ch1", "1. 引言", 2);
    const filledH2 = fillDeepReadSlot(
      h2Note,
      "ch1",
      "## 1. 引言\n\n## 本章作用\n\n### 关键概念\n\n内容",
      "1. 引言",
      "done",
      2,
    );
    expect(filledH2.match(/<h2>1\. 引言<\/h2>/g)).to.have.length(1);
    expect(filledH2).to.include("<h3>本章作用</h3>");
    expect(filledH2).to.include("<h4>关键概念</h4>");
    expect(filledH2).to.not.include("<h2>本章作用</h2>");

    const h3Note = runningSlotHtml("ch2", "2. 方法", 3);
    const filledH3 = fillDeepReadSlot(
      h3Note,
      "ch2",
      "# 2. 方法\n\n### 核心公式\n\n推导",
      "2. 方法",
      "done",
      3,
    );
    expect(filledH3.match(/<h3>2\. 方法<\/h3>/g)).to.have.length(1);
    expect(filledH3).to.include("<h4>核心公式</h4>");
    expect(filledH3).to.not.include("<h3>核心公式</h3>");

    const runningH3 = markDeepReadSlotRunning(h3Note, "ch2", "2. 方法", 3);
    expect(runningH3).to.include("<h3>2. 方法</h3>");
  });

  it("appends missing template slots without duplicating existing ones or section headings", function () {
    const initial = [
      "<h1>[精读] Paper</h1>",
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:done -->`,
      "<h2>1. 引言</h2>",
      "<p>已完成内容</p>",
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:end -->`,
    ].join("\n");

    const updated = appendTemplateSlotsToNoteHtml(initial, [
      { id: "ch1", title: "1. 引言", headingLevel: 2 },
      {
        id: "ch2",
        title: "2. 方法",
        headingLevel: 3,
        sectionHeading: "阶段一：逐章精读",
      },
      {
        id: "ch3",
        title: "3. 实验",
        headingLevel: 3,
        sectionHeading: "阶段一：逐章精读",
      },
      { id: "step_q1", title: "核心贡献判断", headingLevel: 2 },
    ]);

    expect(updated.match(/zab:slot:ch1:/g)).to.have.length(2);
    expect(updated.match(/<h2>阶段一：逐章精读<\/h2>/g)).to.have.length(1);
    expect(updated).to.include("<h3>2. 方法</h3>");
    expect(updated).to.include("<h3>3. 实验</h3>");
    expect(updated).to.include("<h2>核心贡献判断</h2>");
    expect(updated).to.include(
      `<!-- ${DEEP_READ_SLOT_PREFIX}:step_q1:pending -->`,
    );
  });

  it("repairs math slot expansion artifacts inside H3 slots as well as H2 slots", function () {
    const corrupted = [
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:done -->`,
      '<h3>1. Method</h3><p>x <span class="math">$',
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:running -->`,
      "<h3>1. Method</h3><p>🔄 正在生成...</p>",
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:end -->`,
      "lt;1$</span></p>",
      `<!-- ${DEEP_READ_SLOT_PREFIX}:ch1:end -->`,
    ].join("");
    const repaired = repairDeepReadSlotMath(corrupted);
    expect(repaired).to.include("$&lt;1$");
    expect(repaired).to.not.include(":running -->");
  });
});
