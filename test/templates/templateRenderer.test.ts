import { expect } from "chai";
import {
  assembleMergedOutput,
  buildChapterSectionTitle,
  buildEmptyContextSnapshot,
  renderTemplateString,
} from "../../src/modules/templates/templateRenderer";
import type { TemplateStep } from "../../src/modules/templates/types";

describe("templateRenderer", function () {
  it("renders all supported metadata, field, extra, list, and flow variables safely", function () {
    const context = {
      ...buildEmptyContextSnapshot("tpl-1", "精读模板", "2026-12-19"),
      title: "Attention Is All You Need",
      shortTitle: "Attention",
      authors: "Ashish Vaswani, Noam Shazeer",
      firstAuthor: "Ashish Vaswani",
      year: "2017",
      publicationTitle: "NeurIPS",
      abstract: "Formula $& and $1 stay literal.",
      doi: "10.5555/3295222.3295349",
      itemType: "conferencePaper",
      itemFields: { archive: "arXiv:1706.03762" },
      extraValues: { "AI-Score": "9.8", "Citation Key": "vaswani2017" },
      existingNotes: "Prior note",
      itemTags: "transformer, nlp",
      allTags: "transformer, nlp, cv",
      allCollections: "AI / NLP\nAI / Vision",
      previousOutput: "Prev output $&",
      stepOutputs: { s1: "Step 1 output" },
      mergedOutput: "Merged output",
      stepName: "Summary",
      chapter_index: "2",
      title_zh: "方法",
      title_en: "Method",
    };

    const template = [
      "{{title}} | {{shortTitle}} | {{authors}} | {{firstAuthor}} | {{year}}",
      "{{publicationTitle}} | {{doi}} | {{itemType}} | {{templateName}} | {{date}}",
      "{{abstract}}",
      "{{field.archive}} | {{extra.ai-score}} | {{extra.citation key}}",
      "{{existingNotes}} | {{itemTags}} | {{allTags}} | {{allCollections}}",
      "{{previousOutput}} | {{steps.s1.output}} | {{mergedOutput}}",
      "{{stepName}} | {{chapter_index}} | {{title_zh}} | {{title_en}}",
      "Unknown: [{{doesNotExist}}]",
    ].join("\n");

    const rendered = renderTemplateString(template, context);
    expect(rendered).to.include(
      "Attention Is All You Need | Attention | Ashish Vaswani, Noam Shazeer | Ashish Vaswani | 2017",
    );
    expect(rendered).to.include(
      "NeurIPS | 10.5555/3295222.3295349 | conferencePaper | 精读模板 | 2026-12-19",
    );
    expect(rendered).to.include("Formula $& and $1 stay literal.");
    expect(rendered).to.include("arXiv:1706.03762 | 9.8 | vaswani2017");
    expect(rendered).to.include(
      "Prior note | transformer, nlp | transformer, nlp, cv | AI / NLP\nAI / Vision",
    );
    expect(rendered).to.include(
      "Prev output $& | Step 1 output | Merged output",
    );
    expect(rendered).to.include("Summary | 2 | 方法 | Method");
    expect(rendered).to.include("Unknown: []");

    expect(
      renderTemplateString("Keep {{doesNotExist}}", context, undefined, {
        keepUnknown: true,
      }),
    ).to.equal("Keep {{doesNotExist}}");
  });

  it("renders Unicode and Chinese variable names alongside ASCII variables", function () {
    const context = {
      ...buildEmptyContextSnapshot("tpl-u", "中文模板", "2026-12-25"),
      itemFields: { shortTitle: "短标题" },
      extraValues: {
        研究方法: "混合方法研究",
        "Citation Key": "duan2026design",
        "tex.研究-标签": "开放式元设计",
      },
      stepOutputs: { extract_metadata: '{"Summary":"OK"}' },
    };

    const rendered = renderTemplateString(
      "{{extra.研究方法}} | {{extra.Citation Key}} | {{extra.tex.研究-标签}} | {{field.shortTitle}} | {{steps.extract_metadata.output}}",
      context,
    );
    expect(rendered).to.equal(
      '混合方法研究 | duan2026design | 开放式元设计 | 短标题 | {"Summary":"OK"}',
    );
  });

  it("formats chapter section titles and assembles merged markdown according to includeInMergedOutput", function () {
    const context = buildEmptyContextSnapshot("tpl", "Demo", "2026-12-19");
    const stepChapter: TemplateStep = {
      id: "chapters",
      name: "逐章精读",
      mode: "chapter_loop",
      sectionTitleTemplate:
        "### {{chapter_index}}. {{title_zh}} ({{title_en}})",
      includeInMergedOutput: true,
      promptTemplate: "Read {{title_zh}}",
    };
    const stepHidden: TemplateStep = {
      id: "hidden",
      name: "内部草稿",
      mode: "single",
      includeInMergedOutput: false,
      promptTemplate: "Draft",
    };
    const stepSummary: TemplateStep = {
      id: "summary",
      name: "总评",
      mode: "single",
      sectionTitleTemplate: "## 总评",
      includeInMergedOutput: true,
      promptTemplate: "Summarize",
    };

    const chTitle = buildChapterSectionTitle(
      stepChapter,
      { id: "ch1", title_zh: "引言", title_en: "Introduction" },
      1,
      context,
    );
    expect(chTitle).to.equal("### 1. 引言 (Introduction)");

    const merged = assembleMergedOutput([
      { step: stepChapter, sectionTitle: chTitle, content: "Chapter body." },
      { step: stepHidden, sectionTitle: "## Draft", content: "Hidden body." },
      {
        step: stepSummary,
        sectionTitle: "## 总评",
        content: "## 总评\n\nAlready has heading.",
      },
    ]);
    expect(merged).to.equal(
      "### 1. 引言 (Introduction)\n\nChapter body.\n\n## 总评\n\nAlready has heading.",
    );
  });
});
