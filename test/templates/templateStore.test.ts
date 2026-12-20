import { expect } from "chai";
import {
  BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
  BUILTIN_DEEP_READ_TEMPLATE_ID,
  BUILTIN_SUMMARY_TEMPLATE_ID,
  getBuiltinProcessingTemplates,
} from "../../src/modules/templates/builtinTemplates";
import {
  exportAllTemplatesJson,
  exportTemplateJson,
  importTemplatesFromJson,
  TemplateStore,
} from "../../src/modules/templates/templateStore";
import { setPref } from "../../src/utils/prefs";

describe("templateStore & builtinTemplates", function () {
  beforeEach(function () {
    setPref("processingTemplates", "[]");
    setPref("autoRunTemplateOrder", "[]");
    setPref("autoScanIncludeCollections", "[]");
    setPref("autoScanExcludeCollections", "[]");
  });

  it("provides 3 editable built-in templates including metadata-only auto taxonomy", function () {
    const builtins = getBuiltinProcessingTemplates();
    expect(builtins.map((t) => t.id)).to.deep.equal([
      BUILTIN_SUMMARY_TEMPLATE_ID,
      BUILTIN_DEEP_READ_TEMPLATE_ID,
      BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
    ]);

    const deepRead = builtins.find(
      (t) => t.id === BUILTIN_DEEP_READ_TEMPLATE_ID,
    )!;
    expect(deepRead.steps[0].mode).to.equal("chapter_loop");
    expect(deepRead.finalActions[0]).to.include({
      type: "writeNote",
      enableSlotResume: true,
    });

    const taxonomy = builtins.find(
      (t) => t.id === BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
    )!;
    expect(taxonomy.inputs.attachmentFulltext).to.equal(false);
    expect(taxonomy.inputs.libraryAllTags).to.equal(true);
    expect(taxonomy.inputs.libraryAllCollections).to.equal(true);
    expect(taxonomy.finalActions.map((a) => a.type)).to.deep.equal([
      "addTags",
      "assignCollections",
    ]);
  });

  it("supports CRUD, editing built-in templates, and resetting built-in templates to defaults", function () {
    const custom = TemplateStore.saveTemplate({
      id: "custom-brief",
      name: "一句话速览",
      enabled: true,
      endpointId: "ep-fast",
      outputLanguage: "English",
      outputLanguageDomain: "science",
      generationOverrides: {
        temperature: 0.2,
        topP: 0.8,
        maxOutputTokens: 4096,
      },
      pdfModeOverride: "text",
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: ["Priority"],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "brief",
          name: "速览",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "总结 {{title}}",
        },
      ],
      finalActions: [
        {
          type: "writeField",
          targetType: "extraKey",
          fieldName: "AI-Brief",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
    });

    expect(TemplateStore.getTemplate("custom-brief")?.endpointId).to.equal(
      "ep-fast",
    );
    expect(TemplateStore.getTemplate("custom-brief")).to.include({
      outputLanguage: "English",
      outputLanguageDomain: "science",
      pdfModeOverride: "text",
    });
    expect(
      TemplateStore.getTemplate("custom-brief")?.generationOverrides,
    ).to.deep.equal({
      temperature: 0.2,
      topP: 0.8,
      maxOutputTokens: 4096,
    });
    const roundTrip = importTemplatesFromJson(
      exportTemplateJson(TemplateStore.getTemplate("custom-brief")!),
    )[0];
    expect(roundTrip.outputLanguageDomain).to.equal("science");
    expect(roundTrip.generationOverrides?.maxOutputTokens).to.equal(4096);
    expect(roundTrip.pdfModeOverride).to.equal("text");
    expect(custom.id).to.equal("custom-brief");

    const summary = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    TemplateStore.saveTemplate({ ...summary, name: "已修改总结" });
    expect(
      TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)?.name,
    ).to.equal("已修改总结");

    const reset = TemplateStore.resetBuiltinTemplate(
      BUILTIN_SUMMARY_TEMPLATE_ID,
    );
    expect(reset.name).to.not.equal("已修改总结");
    expect(
      TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)?.name,
    ).to.equal(reset.name);

    expect(TemplateStore.deleteTemplate("custom-brief")).to.equal(true);
    expect(TemplateStore.getTemplate("custom-brief")).to.equal(null);
  });

  it("round-trips single and collection JSON exports and converts legacy v2 deep-read exports", function () {
    const [summary, , taxonomy] = getBuiltinProcessingTemplates();
    const singleJson = exportTemplateJson(summary, "2026-12-19T00:00:00.000Z");
    const importedSingle = importTemplatesFromJson(singleJson);
    expect(importedSingle).to.have.lengthOf(1);
    expect(importedSingle[0].id).to.equal(summary.id);

    const allJson = exportAllTemplatesJson(
      [summary, taxonomy],
      "2026-12-19T00:00:00.000Z",
    );
    const importedAll = importTemplatesFromJson(allJson);
    expect(importedAll.map((t) => t.id)).to.deep.equal([
      summary.id,
      taxonomy.id,
    ]);

    const legacyExport = JSON.stringify({
      schema: "zotero-ai-butler.multi-round-prompt-template",
      version: 2,
      exportedAt: "2025-01-01T00:00:00.000Z",
      template: {
        id: "legacy-deep-read",
        name: "旧版精读模板",
        description: "legacy",
        version: 2,
        phases: [
          {
            id: "phase_ch",
            title: "逐章精读",
            type: "sequential_dynamic",
            contextStrategy: "full_history",
            planningPrompt: "Plan chapters JSON",
            fixedPrompts: [],
            chapterTemplate: "Read {{title_zh}}",
            maxChapters: 6,
          },
          {
            id: "phase_ind",
            title: "追问",
            type: "independent",
            prompts: [
              {
                id: "q1",
                title: "核心创新",
                prompt: "Innovations?",
                order: 1,
              },
            ],
          },
        ],
      },
    });

    const converted = importTemplatesFromJson(legacyExport);
    expect(converted).to.have.lengthOf(1);
    expect(converted[0].id).to.equal("legacy-deep-read");
    expect(converted[0].steps).to.have.lengthOf(2);
    expect(converted[0].steps[0].mode).to.equal("chapter_loop");
    expect(converted[0].steps[0].chapterConfig?.maxChapters).to.equal(6);
    expect(converted[0].steps[0].chapterConfig?.contextPolicy).to.equal(
      "full_history",
    );
    expect(converted[0].steps[1].id).to.equal("q1");
    expect(converted[0].finalActions[0]).to.include({
      type: "writeNote",
      enableSlotResume: true,
    });
  });

  it("persists auto-run template order and collection whitelist/blacklist", function () {
    TemplateStore.saveAutoRunTemplateOrder([
      { templateId: BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID, enabled: true },
      {
        templateId: BUILTIN_SUMMARY_TEMPLATE_ID,
        enabled: true,
        dependsOnTemplateIds: [BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID],
      },
    ]);
    expect(TemplateStore.getAutoRunTemplateOrder()).to.deep.equal([
      { templateId: BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID, enabled: true },
      {
        templateId: BUILTIN_SUMMARY_TEMPLATE_ID,
        enabled: true,
        dependsOnTemplateIds: [BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID],
      },
    ]);

    TemplateStore.saveAutoScanIncludeCollections([10, 20]);
    TemplateStore.saveAutoScanExcludeCollections([30]);
    expect(TemplateStore.getAutoScanIncludeCollections()).to.deep.equal([
      10, 20,
    ]);
    expect(TemplateStore.getAutoScanExcludeCollections()).to.deep.equal([30]);
  });

  it("removes orphan references and dependency entries from autoRunTemplateOrder when deleting a template", function () {
    TemplateStore.saveTemplate({
      id: "tpl-orphan",
      name: "前置模板",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "Step",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Analyze {{title}}",
        },
      ],
      finalActions: [],
    });
    TemplateStore.saveTemplate({
      id: "tpl-child",
      name: "后置模板",
      enabled: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "Step",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "Follow up {{title}}",
        },
      ],
      finalActions: [],
    });

    TemplateStore.saveAutoRunTemplateOrder([
      { templateId: "tpl-orphan", enabled: true },
      {
        templateId: "tpl-child",
        enabled: true,
        dependsOnTemplateIds: ["tpl-orphan", BUILTIN_SUMMARY_TEMPLATE_ID],
      },
      {
        templateId: BUILTIN_SUMMARY_TEMPLATE_ID,
        enabled: true,
        dependsOnTemplateIds: ["tpl-orphan"],
      },
    ]);

    expect(TemplateStore.deleteTemplate("tpl-orphan")).to.equal(true);
    expect(TemplateStore.getAutoRunTemplateOrder()).to.deep.equal([
      {
        templateId: "tpl-child",
        enabled: true,
        dependsOnTemplateIds: [BUILTIN_SUMMARY_TEMPLATE_ID],
      },
      {
        templateId: BUILTIN_SUMMARY_TEMPLATE_ID,
        enabled: true,
      },
    ]);
  });

  it("rejects templates containing an invalid regex in noteTitleMatch skip rules", function () {
    expect(() =>
      TemplateStore.saveTemplate({
        id: "tpl-bad-regex",
        name: "非法正则模板",
        enabled: true,
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          itemTags: false,
          libraryAllTags: false,
          libraryAllCollections: false,
          attachmentFulltext: false,
        },
        skipRules: {
          enabled: true,
          logic: "OR",
          conditions: [
            {
              type: "noteTitleMatch",
              pattern: "[unclosed",
              matchMode: "regex",
              enabled: true,
            },
          ],
        },
        steps: [
          {
            id: "s1",
            name: "Step",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "{{title}}",
          },
        ],
        finalActions: [],
      }),
    ).to.throw();
  });

  it("strips spoofed builtin flag on custom templates, blocks deleting builtins, and validates existingNotes regex", function () {
    const spoofed = TemplateStore.saveTemplate({
      id: "custom-spoof",
      name: "Spoofed",
      enabled: true,
      builtin: true,
      inputs: {
        metadataAndAbstract: true,
        itemFields: [],
        extraKeys: [],
        itemTags: false,
        libraryAllTags: false,
        libraryAllCollections: false,
        attachmentFulltext: false,
      },
      skipRules: { enabled: false, logic: "OR", conditions: [] },
      steps: [
        {
          id: "s1",
          name: "Step",
          mode: "single",
          includeInMergedOutput: true,
          promptTemplate: "{{title}}",
        },
      ],
      finalActions: [],
    });
    expect(spoofed.builtin).to.not.equal(true);
    expect(TemplateStore.getTemplate("custom-spoof")?.builtin).to.not.equal(
      true,
    );

    // Built-in templates cannot be deleted via deleteTemplate and remain in autoRunTemplateOrder
    TemplateStore.saveAutoRunTemplateOrder([
      { templateId: BUILTIN_SUMMARY_TEMPLATE_ID, enabled: true },
    ]);
    const summary = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    TemplateStore.saveTemplate({ ...summary, name: "Edited Summary" });
    expect(TemplateStore.deleteTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)).to.equal(
      false,
    );
    expect(TemplateStore.getAutoRunTemplateOrder()).to.deep.equal([
      { templateId: BUILTIN_SUMMARY_TEMPLATE_ID, enabled: true },
    ]);

    // Invalid existingNotes regex is rejected
    expect(() =>
      TemplateStore.saveTemplate({
        id: "tpl-bad-existing-regex",
        name: "Bad Existing Regex",
        enabled: true,
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          existingNotes: {
            enabled: true,
            titlePattern: "[unclosed",
            matchMode: "regex",
          },
          itemTags: false,
          libraryAllTags: false,
          libraryAllCollections: false,
          attachmentFulltext: false,
        },
        skipRules: { enabled: false, logic: "OR", conditions: [] },
        steps: [
          {
            id: "s1",
            name: "Step",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "{{title}}",
          },
        ],
        finalActions: [],
      }),
    ).to.throw();
  });
});
