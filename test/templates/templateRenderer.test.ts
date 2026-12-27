import { expect } from "chai";
import { buildTemplateContextSnapshot } from "../../src/modules/templates/templateContext";
import {
  assembleMergedOutput,
  buildChapterSectionTitle,
  buildEmptyContextSnapshot,
  buildItemMetadataBlock,
  buildItemMetadataDeltaBlock,
  buildItemMetadataDeltaBlockWithMeta,
  buildLibraryContextBlock,
  buildStepSectionTitle,
  extractDeltaUpdatedLargeVars,
  formatMergedSection,
  mergeTemplateInputsUnion,
  renderTemplateString,
  renderTemplateStringWithDedup,
  type LargeVarSource,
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
      chapter_title_zh: "方法",
      chapter_title_en: "Method",
    };

    const template = [
      "{{title}} | {{shortTitle}} | {{authors}} | {{firstAuthor}} | {{year}}",
      "{{publicationTitle}} | {{doi}} | {{itemType}} | {{templateName}} | {{date}}",
      "{{abstract}}",
      "{{field.archive}} | {{extra.ai-score}} | {{extra.citation key}}",
      "{{existingNotes}} | {{itemTags}} | {{allTags}} | {{allCollections}}",
      "{{previousOutput}} | {{steps.s1.output}} | {{mergedOutput}}",
      "{{stepName}} | {{chapter_index}} | {{chapter_title_zh}} | {{chapter_title_en}}",
      "Legacy: [{{title_zh}}|{{title_en}}]",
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
    expect(rendered).to.include("Legacy: [|]");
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

  it("separates step heading and chapter heading and enforces strict H1 -> H2 -> H3+ hierarchy", function () {
    const context = buildEmptyContextSnapshot("tpl", "Demo", "2026-12-19");
    const stepNoSectionHeading: TemplateStep = {
      id: "chapters_h2",
      name: "逐章精读",
      mode: "chapter_loop",
      sectionTitleTemplate: "",
      includeInMergedOutput: true,
      promptTemplate: "Read {{chapter_title_zh}}",
      chapterConfig: {
        chapterTitleTemplate:
          "### {{chapter_index}}. {{chapter_title_zh}} ({{chapter_title_en}})",
        maxChapters: 12,
        contextPolicy: "full_history",
      },
    };
    const stepWithSectionHeading: TemplateStep = {
      id: "chapters_h3",
      name: "逐章精读",
      mode: "chapter_loop",
      sectionTitleTemplate: "# {{stepName}}",
      includeInMergedOutput: true,
      promptTemplate: "Read {{chapter_title_zh}}",
      chapterConfig: {
        chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
        maxChapters: 12,
        contextPolicy: "full_history",
      },
    };
    const chapter = {
      id: "ch1",
      chapter_title_zh: "引言",
      chapter_title_en: "Introduction",
    };

    expect(buildStepSectionTitle(stepNoSectionHeading, context)).to.equal("");
    expect(
      buildChapterSectionTitle(stepNoSectionHeading, chapter, 1, context),
    ).to.equal("## 1. 引言 (Introduction)");

    expect(buildStepSectionTitle(stepWithSectionHeading, context)).to.equal(
      "## 逐章精读",
    );
    expect(
      buildChapterSectionTitle(stepWithSectionHeading, chapter, 1, context),
    ).to.equal("### 1. 引言");

    // Empty-variable sectionTitleTemplate must not skip H2 -> H3
    const stepEmptyRenderedHeading: TemplateStep = {
      ...stepWithSectionHeading,
      sectionTitleTemplate: "## {{unknownVar}}",
    };
    expect(buildStepSectionTitle(stepEmptyRenderedHeading, context)).to.equal(
      "",
    );
    expect(
      buildChapterSectionTitle(stepEmptyRenderedHeading, chapter, 1, context),
    ).to.equal("## 1. 引言");
  });

  it("deduplicates equivalent leading headings and shifts body headings in formatMergedSection", function () {
    const mergedSection = formatMergedSection(
      "## 1. 引言",
      "### 1. 引言\n\n## 背景\n\n### 细节",
    );
    expect(mergedSection).to.equal("## 1. 引言\n\n### 背景\n\n#### 细节");

    const stepChapter: TemplateStep = {
      id: "chapters",
      name: "逐章精读",
      mode: "chapter_loop",
      sectionTitleTemplate: "",
      includeInMergedOutput: true,
      promptTemplate: "Read {{chapter_title_zh}}",
      chapterConfig: {
        chapterTitleTemplate:
          "## {{chapter_index}}. {{chapter_title_zh}} ({{chapter_title_en}})",
        maxChapters: 12,
        contextPolicy: "full_history",
      },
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
      { id: "ch1", chapter_title_zh: "引言", chapter_title_en: "Introduction" },
      1,
      buildEmptyContextSnapshot("tpl", "Demo", "2026-12-19"),
    );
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
      "## 1. 引言 (Introduction)\n\nChapter body.\n\n## 总评\n\nAlready has heading.",
    );
  });

  it("merges TemplateInputs deterministically and disables shared existingNotes on any filter divergence (P0-1)", function () {
    const divergedPattern = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: true,
        itemFields: ["shortTitle", "archive", "shortTitle"],
        extraKeys: ["Method", "AI-Score"],
        existingNotes: {
          enabled: true,
          titlePattern: "[总结]",
          matchMode: "template",
          maxChars: 5000,
        },
        itemTags: false,
        libraryAllTags: true,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: false,
        itemFields: ["publicationTitle", "archive"],
        extraKeys: ["Summary", "AI-Score"],
        existingNotes: {
          enabled: true,
          titlePattern: "[精读]",
          matchMode: "template",
          maxChars: 5000,
        },
        itemTags: true,
        libraryAllTags: false,
        libraryAllCollections: true,
        attachmentFulltext: true,
      },
    ]);

    expect(divergedPattern).to.deep.equal({
      metadataAndAbstract: true,
      itemFields: ["archive", "publicationTitle", "shortTitle"],
      extraKeys: ["AI-Score", "Method", "Summary"],
      existingNotes: { enabled: false },
      itemTags: true,
      libraryAllTags: true,
      libraryAllCollections: true,
      attachmentFulltext: true,
    });

    const divergedMode = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: " ^A$ ",
          matchMode: "regex",
          maxChars: 20000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "^A$",
          matchMode: "template",
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    ]);
    expect(divergedMode.existingNotes).to.deep.equal({ enabled: false });

    const divergedMaxChars = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "^A$",
          matchMode: "regex",
          maxChars: 5000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "^A$",
          matchMode: "regex",
          maxChars: 8000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    ]);
    expect(divergedMaxChars.existingNotes).to.deep.equal({ enabled: false });

    const identicalDefaultMax = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: " ^A$ ",
          matchMode: "regex",
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "^A$",
          matchMode: "regex",
          maxChars: 20000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    ]);
    expect(identicalDefaultMax.existingNotes).to.deep.equal({
      enabled: true,
      titlePattern: "^A$",
      matchMode: "regex",
      maxChars: 20000,
    });
  });

  it("builds deterministic LibraryContext, ItemMetadata, and ItemUpdates delta blocks", function () {
    const inputs = {
      metadataAndAbstract: true,
      itemFields: ["shortTitle", "archive"],
      extraKeys: ["AI-Topic", "Citation Key"],
      existingNotes: { enabled: true },
      itemTags: true,
      libraryAllTags: true,
      libraryAllCollections: true,
      attachmentFulltext: false,
    };
    const baseSnapshot = {
      ...buildEmptyContextSnapshot("tpl-a", "A", "2026-12-26"),
      title: "Paper Title",
      authors: "Alice, Bob",
      year: "2026",
      abstract: "Long abstract content",
      itemFields: { archive: "arXiv:2601.0001", shortTitle: "" },
      extraValues: { "Citation Key": "alice2026", "AI-Topic": "" },
      itemTags: "classic",
      allTags: "NLP, Vision",
      allCollections: "AI\nAI / NLP",
      existingNotes: "Prior reading note",
    };

    const lib = buildLibraryContextBlock(baseSnapshot, inputs);
    expect(lib.block).to.equal(
      "<LibraryContext>\n文库现有标签：NLP, Vision\n文库现有合集路径：\nAI\nAI / NLP\n</LibraryContext>",
    );
    expect(Array.from(lib.injectedVars)).to.have.members([
      "allTags",
      "allCollections",
    ]);

    const meta = buildItemMetadataBlock(baseSnapshot, inputs);
    expect(meta.block).to.include("<ItemMetadata>");
    expect(meta.block).to.include("标题：Paper Title");
    expect(meta.block).to.include("摘要：Long abstract content");
    expect(meta.block).to.include("字段[archive]：arXiv:2601.0001");
    expect(meta.block).to.not.include("字段[shortTitle]");
    expect(meta.block).to.include("Extra[Citation Key]：alice2026");
    expect(meta.block).to.not.include("Extra[AI-Topic]");
    expect(meta.block).to.include("条目标签：classic");
    expect(meta.block).to.include("已有笔记：\nPrior reading note");
    expect(Array.from(meta.injectedVars)).to.have.members([
      "abstract",
      "existingNotes",
    ]);

    expect(
      buildItemMetadataDeltaBlock(baseSnapshot, baseSnapshot, inputs),
    ).to.equal("");

    const updatedSnapshot = {
      ...baseSnapshot,
      itemFields: { ...baseSnapshot.itemFields, shortTitle: "Short" },
      extraValues: { ...baseSnapshot.extraValues, "AI-Topic": "Transformers" },
      itemTags: "classic, NLP",
    };
    const delta = buildItemMetadataDeltaBlock(
      baseSnapshot,
      updatedSnapshot,
      inputs,
    );
    expect(delta).to.equal(
      "<ItemUpdates>\n字段[shortTitle]：Short\nExtra[AI-Topic]：Transformers\n条目标签：classic, NLP\n</ItemUpdates>",
    );
  });

  it("deduplicates only injected large variables while preserving short variables inline", function () {
    const context = {
      ...buildEmptyContextSnapshot("tpl-1", "Tpl", "2026-12-26"),
      title: "My Paper",
      authors: "Alice",
      year: "2026",
      shortTitle: "Short",
      doi: "10.1000/xyz",
      abstract: "Very long abstract...",
      itemTags: "t1, t2",
      allTags: "tag-a, tag-b",
      allCollections: "ColA\nColB",
      existingNotes: "Very long note...",
      itemFields: { archive: "arXiv:1" },
      extraValues: { Method: "Transformer" },
      stepOutputs: { s1: "Step1Res" },
      previousOutput: "PrevRes",
    };
    const template =
      "Title={{title}} Author={{authors}} Year={{year}} Short={{shortTitle}} DOI={{doi}} Tags={{itemTags}} Field={{field.archive}} Extra={{extra.Method}} Prev={{previousOutput}} S1={{steps.s1.output}} | Abs={{abstract}} LibTags={{allTags}} LibCols={{allCollections}} Notes={{existingNotes}}";
    const injected = new Set([
      "abstract",
      "allTags",
      "allCollections",
      "existingNotes",
    ]);
    const rendered = renderTemplateStringWithDedup(
      template,
      context,
      undefined,
      injected,
    );
    expect(rendered).to.include(
      "Title=My Paper Author=Alice Year=2026 Short=Short DOI=10.1000/xyz Tags=t1, t2 Field=arXiv:1 Extra=Transformer Prev=PrevRes S1=Step1Res",
    );
    expect(rendered).to.include("Abs=[见上文 <ItemMetadata> 中的摘要]");
    expect(rendered).to.include(
      "LibTags=[见上文 <LibraryContext> 中的文库现有标签]",
    );
    expect(rendered).to.include(
      "LibCols=[见上文 <LibraryContext> 中的文库现有合集]",
    );
    expect(rendered).to.include("Notes=[见上文 <ItemMetadata> 中的已有笔记]");
    expect(rendered).to.not.include("Very long abstract...");
    expect(rendered).to.not.include("tag-a, tag-b");
    expect(rendered).to.not.include("Very long note...");
  });

  it("reports cleared fields in ItemUpdates and points updated large vars to <ItemUpdates> (P2-5)", function () {
    const inputs = {
      metadataAndAbstract: true,
      itemFields: ["shortTitle"],
      extraKeys: ["AI-Topic"],
      existingNotes: { enabled: true },
      itemTags: true,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: false,
    };
    const baseSnapshot = {
      ...buildEmptyContextSnapshot("tpl-a", "A", "2026-12-26"),
      abstract: "Original abstract",
      itemFields: { shortTitle: "OrigShort" },
      extraValues: { "AI-Topic": "NLP" },
      itemTags: "old-tag",
      existingNotes: "Old note",
    };
    const clearedSnapshot = {
      ...buildEmptyContextSnapshot("tpl-b", "B", "2026-12-26"),
      abstract: "",
      itemFields: { shortTitle: "" },
      extraValues: { "AI-Topic": "" },
      itemTags: "",
      existingNotes: "",
    };

    const delta = buildItemMetadataDeltaBlock(
      baseSnapshot,
      clearedSnapshot,
      inputs,
    );
    expect(delta).to.include("摘要：（已清空）");
    expect(delta).to.include("字段[shortTitle]：（已清空）");
    expect(delta).to.include("Extra[AI-Topic]：（已清空）");
    expect(delta).to.include("条目标签：（已清空）");
    expect(delta).to.include("已有笔记：（已清空）");

    const updatedVars = extractDeltaUpdatedLargeVars(delta);
    expect(Array.from(updatedVars)).to.have.members([
      "abstract",
      "existingNotes",
    ]);

    const sourceMap = new Map<string, LargeVarSource>([
      ["abstract", "ItemUpdates"],
      ["allTags", "LibraryContext"],
      ["existingNotes", "ItemUpdates"],
    ]);
    const rendered = renderTemplateStringWithDedup(
      "Abs={{abstract}} Tags={{allTags}} Notes={{existingNotes}}",
      clearedSnapshot,
      undefined,
      sourceMap,
    );
    expect(rendered).to.equal(
      "Abs=[见上文 <ItemUpdates> 中的摘要] Tags=[见上文 <LibraryContext> 中的文库现有标签] Notes=[见上文 <ItemUpdates> 中的已有笔记]",
    );
  });

  it("disables shared existingNotes when template titlePattern contains dynamic placeholders (P0-A)", function () {
    const dynamicA = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "{{templateName}}",
          matchMode: "template",
          maxChars: 5000,
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    ]);
    expect(dynamicA.existingNotes).to.deep.equal({ enabled: false });

    const dynamicSame = mergeTemplateInputsUnion([
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "{{templateName}}",
          matchMode: "template",
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        existingNotes: {
          enabled: true,
          titlePattern: "{{templateName}}",
          matchMode: "template",
        },
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
    ]);
    expect(dynamicSame.existingNotes).to.deep.equal({ enabled: false });
  });

  it("returns structured updatedLargeVars without being misled by note body text (P2-5)", function () {
    const inputs = {
      metadataAndAbstract: true,
      itemFields: [],
      extraKeys: [],
      existingNotes: { enabled: true },
      itemTags: false,
      libraryAllTags: false,
      libraryAllCollections: false,
      attachmentFulltext: false,
    };
    const baseSnapshot = {
      ...buildEmptyContextSnapshot("tpl-a", "A", "2026-12-26"),
      abstract: "Original abstract",
      existingNotes: "Old note",
    };
    const currentSnapshot = {
      ...baseSnapshot,
      existingNotes: "Updated note\n摘要：note text that mimics abstract line",
    };

    const result = buildItemMetadataDeltaBlockWithMeta(
      baseSnapshot,
      currentSnapshot,
      inputs,
    );
    expect(result.block).to.include("已有笔记：");
    expect(result.block).to.include("摘要：note text");
    expect(Array.from(result.updatedLargeVars)).to.deep.equal([
      "existingNotes",
    ]);
  });

  it("renders {{citationKey}} from context snapshot", function () {
    const context = {
      ...buildEmptyContextSnapshot("tpl-ck", "CK", "2026-12-27"),
      citationKey: "vaswani2017attention",
      title: "Attention Is All You Need",
    };
    expect(
      renderTemplateString("{{citationKey}} - {{title}}", context),
    ).to.equal("vaswani2017attention - Attention Is All You Need");
  });

  it("populates firstAuthor and authors in snapshot even when metadataAndAbstract is false without leaking into ItemMetadata", async function () {
    const item = {
      id: 99,
      getField: (name: string) => {
        if (name === "title") return "Meta Design";
        if (name === "date") return "2026";
        return "";
      },
      getCreators: () => [
        { firstName: "Qingyu", lastName: "Duan", creatorType: "author" },
      ],
      getTags: () => [],
      getNotes: () => [],
      getAttachments: () => [],
    } as unknown as Zotero.Item;

    const template = {
      id: "tpl-no-meta",
      name: "No Meta",
      enabled: true,
      inputs: {
        metadataAndAbstract: false,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR" as const, conditions: [] },
      steps: [],
      finalActions: [],
    };

    const snapshot = await buildTemplateContextSnapshot(template, item, {
      date: "2026-12-27",
    });
    expect(snapshot.firstAuthor).to.equal("Qingyu Duan");
    expect(snapshot.authors).to.equal("Qingyu Duan");
    expect(
      renderTemplateString("{{firstAuthor}} - {{title}}", snapshot),
    ).to.equal("Qingyu Duan - Meta Design");
    expect(buildItemMetadataBlock(snapshot, template.inputs).block).to.equal(
      "",
    );
  });
});
