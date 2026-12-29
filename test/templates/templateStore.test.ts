import { expect } from "chai";
import {
  BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
  BUILTIN_DEEP_READ_TEMPLATE_ID,
  BUILTIN_METADATA_EXTRACT_TEMPLATE_ID,
  BUILTIN_SUMMARY_TEMPLATE_ID,
  createBlankProcessingTemplate,
  getBuiltinProcessingTemplateById,
  getBuiltinProcessingTemplates,
} from "../../src/modules/templates/builtinTemplates";
import {
  exportAllTemplatesJson,
  exportTemplateJson,
  importTemplatesFromJson,
  TemplateStore,
  validateProcessingTemplate,
} from "../../src/modules/templates/templateStore";
import { nextNoteTitleTemplate } from "../../src/modules/templates/types";
import { getString } from "../../src/utils/locale";
import { getPref, setPref } from "../../src/utils/prefs";

describe("templateStore & builtinTemplates", function () {
  beforeEach(function () {
    setPref("processingTemplates", "[]");
    setPref("deletedBuiltinTemplateIds", "[]");
    setPref("autoRunTemplateOrder", "[]");
    setPref("autoScanIncludeCollections", "[]");
    setPref("autoScanExcludeCollections", "[]");
  });

  it("allocates distinct note titles and rejects conflicting step and final overwrite targets", function () {
    const template = createBlankProcessingTemplate("notes");
    const note = template.finalActions[0];
    if (note.type !== "writeNote") throw new Error("Expected note");
    const second = { ...note, titleTemplate: nextNoteTitleTemplate(template) };
    expect(second.titleTemplate).to.equal("[AI 2] {{title}}");
    template.finalActions.push(second);
    expect(validateProcessingTemplate(template)).to.deep.equal([]);
    template.steps[0].actions = [
      { ...note, titleTemplate: " [ai]  {{ title }} " },
    ];
    expect(nextNoteTitleTemplate(template)).to.equal("[AI 3] {{title}}");
    expect(() => TemplateStore.saveTemplate(template)).to.throw();
    template.steps[0].actions = [];
    second.titleTemplate = note.titleTemplate;
    expect(validateProcessingTemplate(template)).to.have.lengthOf(1);
  });

  it("round-trips independent taxonomy modes and defaults missing or invalid modes to append", function () {
    const template = getBuiltinProcessingTemplateById(
      BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
    )!;
    const [tags, collections] = template.finalActions;
    if (tags.type !== "addTags" || collections.type !== "assignCollections")
      throw new Error("Missing taxonomy actions");
    expect([tags.writeMode, collections.writeMode]).to.deep.equal([
      "append",
      "append",
    ]);
    tags.writeMode = "overwrite";
    const [copy] = importTemplatesFromJson(exportTemplateJson(template));
    expect(copy.finalActions).to.deep.include.members([tags]);
    expect(copy.finalActions[1]).to.include({ writeMode: "append" });
    const [fallback] = importTemplatesFromJson(
      JSON.stringify({
        ...template,
        finalActions: [
          { ...tags, writeMode: undefined },
          { ...collections, writeMode: "invalid" },
        ],
      }),
    );
    for (const action of fallback.finalActions)
      expect(action).to.include({ writeMode: "append" });
  });

  it("round trips policy, custom checks and fill-empty writes", function () {
    const template = createBlankProcessingTemplate("policy");
    expect(template.runStrategy).to.equal("auto");
    template.runStrategy = "custom";
    template.skipRules = {
      enabled: true,
      logic: "AND",
      conditions: [
        { type: "allOutputs", enabled: true },
        { type: "anyOutput", enabled: false },
        { type: "outputExists", outputKey: "key", enabled: true },
        { type: "outsideTargetCollections", collectionIds: [1], enabled: true },
      ],
    };
    const action = getBuiltinProcessingTemplateById(
      BUILTIN_METADATA_EXTRACT_TEMPLATE_ID,
    )!.finalActions[0];
    if (action.type !== "writeField") throw new Error("expected field");
    action.writeMode = "fillEmpty";
    action.mappings![0].writeMode = "fillEmpty";
    template.finalActions = [action];
    const [copy] = importTemplatesFromJson(exportTemplateJson(template));
    expect(copy.runStrategy).to.equal("custom");
    expect(copy.skipRules).to.deep.equal(template.skipRules);
    expect(copy.finalActions).to.deep.equal(template.finalActions);
  });

  it("reserves current and historical identifiers across templates", function () {
    const first = createBlankProcessingTemplate("stable-one");
    first.identifier = "report_reverse";
    const saved = TemplateStore.saveTemplate(first);
    expect(saved.id).to.equal("stable-one");
    saved.identifier = "new_report";
    const renamed = TemplateStore.saveTemplate(saved);
    expect(renamed.identifierAliases).to.include("report_reverse");
    const second = createBlankProcessingTemplate("stable-two");
    second.identifier = "REPORT_REVERSE";
    expect(() => TemplateStore.saveTemplate(second)).to.throw(
      getString("settings-templates-identifier-duplicate"),
    );
    second.identifier = "bad identifier";
    expect(() => TemplateStore.saveTemplate(second)).to.throw();
    second.identifier = "";
    expect(() => TemplateStore.saveTemplate(second)).to.throw();
    expect(TemplateStore.getTemplate("stable-one")?.identifier).to.equal(
      "new_report",
    );
  });

  it("retains old identifiers when resetting a built-in template", function () {
    const template = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    template.identifier = "renamed_builtin";
    TemplateStore.saveTemplate(template);
    const reset = TemplateStore.resetBuiltinTemplate(template.id);
    expect(reset.identifier).to.equal(template.id);
    expect(reset.identifierAliases).to.include("renamed_builtin");
    expect(
      TemplateStore.getTemplate(template.id)?.identifierAliases,
    ).to.include("renamed_builtin");
  });

  for (const restoreAll of [false, true]) {
    it(`reserves deleted builtin history through ${restoreAll ? "bulk" : "single"} restoration`, function () {
      const builtin = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
      builtin.identifier = "historic_builtin";
      TemplateStore.saveTemplate(builtin);
      builtin.identifier = "current_builtin";
      TemplateStore.saveTemplate(builtin);
      TemplateStore.deleteTemplate(builtin.id);
      const other = createBlankProcessingTemplate("other-owner");
      for (const identifier of ["historic_builtin", "current_builtin"]) {
        other.identifier = identifier;
        expect(() => TemplateStore.saveTemplate(other)).to.throw();
      }
      if (restoreAll) TemplateStore.restoreBuiltinTemplates();
      else TemplateStore.resetBuiltinTemplate(builtin.id);
      expect(
        TemplateStore.getTemplate(builtin.id)?.identifierAliases,
      ).to.include.members(["historic_builtin", "current_builtin"]);
      expect(() => TemplateStore.saveTemplate(other)).to.throw();
    });
  }

  it("rejects conflicting restoration without changing preferences", function () {
    const builtin = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    builtin.identifier = "reserved_history";
    TemplateStore.saveTemplate(builtin);
    TemplateStore.deleteTemplate(builtin.id);
    const other = createBlankProcessingTemplate("conflicting-owner");
    other.identifier = "reserved_history";
    const raw = JSON.parse(getPref("processingTemplates"));
    raw.push(other);
    setPref("processingTemplates", JSON.stringify(raw));
    const before = getPref("processingTemplates");
    const deleted = getPref("deletedBuiltinTemplateIds");
    expect(() => TemplateStore.resetBuiltinTemplate(builtin.id)).to.throw();
    expect(() => TemplateStore.restoreBuiltinTemplates()).to.throw();
    expect(getPref("processingTemplates")).to.equal(before);
    expect(getPref("deletedBuiltinTemplateIds")).to.equal(deleted);
  });

  it("keeps built-in prompts Chinese through cached template reads", function () {
    const zotero = globalThis.Zotero as any;
    const previousLocale = zotero.locale;
    try {
      zotero.locale = "en-US";
      const first = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
      const cached = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
      expect(first.steps[0].promptTemplate).to.include("中文");
      expect(cached.steps[0].promptTemplate).to.equal(
        first.steps[0].promptTemplate,
      );
    } finally {
      zotero.locale = previousLocale;
    }
  });

  it("applies newTemplatePdfProcessMode to templates without an explicit override", function () {
    setPref("newTemplatePdfProcessMode", "mineru");
    const legacy = {
      ...getBuiltinProcessingTemplates()[0],
      id: "no-override",
      builtin: false,
    };
    delete legacy.pdfModeOverride;
    setPref("processingTemplates", JSON.stringify([legacy]));
    expect(TemplateStore.getTemplate("no-override")?.pdfModeOverride).to.equal(
      "mineru",
    );
    const fresh = TemplateStore.saveTemplate({ ...legacy, id: "fresh" });
    expect(fresh.pdfModeOverride).to.equal("mineru");
    const imported = TemplateStore.importTemplates(
      JSON.stringify({ ...legacy, id: "imported" }),
    );
    expect(imported[0].pdfModeOverride).to.equal("mineru");
    setPref("newTemplatePdfProcessMode", "text");
    expect(TemplateStore.getTemplate("no-override")?.pdfModeOverride).to.equal(
      "text",
    );
  });

  it("preserves invalid template preferences and retries after repair", function () {
    const valid = {
      ...getBuiltinProcessingTemplates()[0],
      id: "saved",
      extraUserField: { value: 42 },
    };
    for (const raw of [
      "{broken",
      JSON.stringify([valid, { name: "invalid" }]),
    ]) {
      setPref("processingTemplates", raw);
      expect(() => TemplateStore.listTemplates()).to.throw(
        getString("template-error-stored-data"),
      );
      expect(() => TemplateStore.saveTemplate(valid)).to.throw(
        getString("template-error-stored-data"),
      );
      expect(getPref("processingTemplates")).to.equal(raw);
    }
    setPref("processingTemplates", JSON.stringify([valid]));
    expect(TemplateStore.getTemplate("saved")).not.to.equal(null);
    expect(
      JSON.parse(getPref("processingTemplates"))[0].extraUserField,
    ).to.deep.equal({ value: 42 });
  });

  it("uses updated builtin definitions live without copying them into processingTemplates", function () {
    const data = addon.data as any;
    const originalLocale = data.locale;
    let name = "Original builtin";
    data.locale = { current: { formatMessagesSync: () => [{ value: name }] } };
    try {
      expect(
        TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)?.name,
      ).to.equal(name);
      name = "Updated builtin";
      setPref("processingTemplates", "[] ");
      expect(
        TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)?.name,
      ).to.equal(name);
      expect(JSON.parse(getPref("processingTemplates"))).to.deep.equal([]);
    } finally {
      data.locale = originalLocale;
    }
  });

  it("rejects invalid stored PDF modes without modifying any preferences", function () {
    const template = getBuiltinProcessingTemplates()[0];
    for (const value of [null, "", "invalid", 42, false]) {
      const raw = JSON.stringify([{ ...template, pdfModeOverride: value }]);
      setPref("processingTemplates", raw);
      expect(() => TemplateStore.listTemplates()).to.throw(
        getString("template-error-stored-data"),
      );
      expect(getPref("processingTemplates")).to.equal(raw);
    }
  });

  it("reset removes only the builtin override and falls back to newTemplatePdfProcessMode", function () {
    setPref("newTemplatePdfProcessMode", "mineru");
    const builtin = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    TemplateStore.saveTemplate({
      ...builtin,
      name: "Edited",
      pdfModeOverride: "text",
    });
    const other = {
      ...getBuiltinProcessingTemplates()[1],
      id: "custom",
      pdfModeOverride: "mineru",
      extraField: { retained: true },
    };
    const entries = JSON.parse(getPref("processingTemplates"));
    entries.push(other);
    setPref("processingTemplates", JSON.stringify(entries));
    expect(
      TemplateStore.resetBuiltinTemplate(builtin.id).pdfModeOverride,
    ).to.equal("mineru");
    expect(JSON.parse(getPref("processingTemplates"))).to.deep.equal([other]);
    const data = addon.data as any;
    const originalLocale = data.locale;
    data.locale = {
      current: { formatMessagesSync: () => [{ value: "Updated definition" }] },
    };
    try {
      setPref("processingTemplates", getPref("processingTemplates") + " ");
      const updated = TemplateStore.getTemplate(builtin.id)!;
      expect(updated.name).to.equal("Updated definition");
      expect(updated.pdfModeOverride).to.equal("mineru");
    } finally {
      data.locale = originalLocale;
    }
  });

  it("rejects invalid PDF modes in every import form before writing any templates", function () {
    const original = TemplateStore.saveTemplate({
      ...getBuiltinProcessingTemplates()[0],
      id: "existing",
      name: "Existing",
      pdfModeOverride: "text",
    });
    const valid = { ...original, id: "first", name: "First" };
    for (const mode of [null, "", "invalid", 42, false]) {
      const invalid = { ...original, name: "Overwrite", pdfModeOverride: mode };
      const singleEnvelope = JSON.parse(exportTemplateJson(original));
      singleEnvelope.template = invalid;
      const collection = JSON.parse(exportAllTemplatesJson([valid, original]));
      collection.templates[1] = invalid;
      for (const payload of [
        invalid,
        singleEnvelope,
        [valid, invalid],
        collection,
      ]) {
        const raw = JSON.stringify(payload);
        const before = getPref("processingTemplates");
        expect(() => importTemplatesFromJson(raw)).to.throw(
          getString("template-error-invalid-template", {
            args: { reason: "invalid pdfModeOverride" },
          }),
        );
        expect(() => TemplateStore.importTemplates(raw)).to.throw(
          getString("template-error-invalid-template", {
            args: { reason: "invalid pdfModeOverride" },
          }),
        );
        expect(getPref("processingTemplates")).to.equal(before);
        expect(TemplateStore.getTemplate("existing")?.name).to.equal(
          "Existing",
        );
        expect(TemplateStore.getTemplate("first")).to.equal(null);
        expect(JSON.parse(raw)).to.deep.equal(payload);
      }
    }
  });

  it("accepts imported templates without a PDF mode", function () {
    const template: any = {
      ...getBuiltinProcessingTemplates()[0],
      id: "missing-mode",
    };
    delete template.pdfModeOverride;
    const json = JSON.stringify(template);
    expect(importTemplatesFromJson(json)[0].pdfModeOverride).to.equal(
      undefined,
    );
    expect(TemplateStore.importTemplates(json)[0].pdfModeOverride).to.be.oneOf([
      "text",
      "base64",
      "mineru",
    ]);
  });

  it("initializes untouched builtins with newTemplatePdfProcessMode", function () {
    setPref("newTemplatePdfProcessMode", "mineru");
    const templates = TemplateStore.listTemplatesSnapshot();
    expect(
      templates.every((template) => template.pdfModeOverride === "mineru"),
    ).to.equal(true);
    expect(JSON.parse(getPref("processingTemplates"))).to.deep.equal([]);
  });

  it("provides 4 editable built-in templates including metadata-only auto taxonomy and metadata extract", function () {
    const builtins = getBuiltinProcessingTemplates();
    expect(builtins.map((t) => t.id)).to.deep.equal([
      BUILTIN_SUMMARY_TEMPLATE_ID,
      BUILTIN_DEEP_READ_TEMPLATE_ID,
      BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
      BUILTIN_METADATA_EXTRACT_TEMPLATE_ID,
    ]);

    const deepRead = builtins.find(
      (t) => t.id === BUILTIN_DEEP_READ_TEMPLATE_ID,
    )!;
    expect(deepRead.steps[0].mode).to.equal("chapter_loop");
    expect(deepRead.steps[0].sectionTitleTemplate).to.equal("");
    expect(deepRead.steps[0].promptTemplate).to.include("{{chapter_title_zh}}");
    expect(deepRead.steps[0].promptTemplate).to.include("{{chapter_title_en}}");
    expect(deepRead.steps[0].promptTemplate).to.not.include("全文全文");
    expect(deepRead.sendMineruImages).to.equal(true);
    expect(deepRead.steps[0].chapterConfig).to.deep.equal({
      planningPreference: "",
      chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
      maxChapters: 12,
      contextPolicy: "full_history",
      concurrency: 1,
      confirmChaptersBeforeRun: false,
    });
    expect(deepRead.steps[1].id).to.equal("q_core_contribution");
    expect(deepRead.steps[1].sectionTitleTemplate).to.equal("## 核心贡献判断");
    expect(deepRead.steps[2].id).to.equal("q_limits_questions");
    expect(deepRead.steps[2].sectionTitleTemplate).to.equal("## 局限与疑问");
    expect(deepRead.finalActions[0]).to.include({
      type: "writeNote",
      enableSlotResume: true,
    });

    const summary = builtins.find((t) => t.id === BUILTIN_SUMMARY_TEMPLATE_ID)!;
    expect(summary.sendMineruImages).to.equal(true);

    const taxonomy = builtins.find(
      (t) => t.id === BUILTIN_AUTO_TAXONOMY_TEMPLATE_ID,
    )!;
    expect(taxonomy.inputs.attachmentFulltext).to.equal(false);
    expect(taxonomy.inputs.libraryAllTags).to.equal(true);
    expect(taxonomy.inputs.libraryAllCollections).to.equal(true);
    expect(taxonomy.steps[0].promptTemplate).to.include("<ItemMetadata>");
    expect(taxonomy.steps[0].promptTemplate).to.include("<LibraryContext>");
    expect(taxonomy.steps[0].promptTemplate).to.not.include("{{allTags}}");
    expect(taxonomy.steps[0].promptTemplate).to.not.include(
      "{{allCollections}}",
    );
    expect(taxonomy.steps[0].promptTemplate).to.not.include("{{abstract}}");
    expect(taxonomy.finalActions.map((a) => a.type)).to.deep.equal([
      "addTags",
      "assignCollections",
    ]);

    const metadata = getBuiltinProcessingTemplateById(
      BUILTIN_METADATA_EXTRACT_TEMPLATE_ID,
    )!;
    expect(metadata).to.not.equal(null);
    expect(metadata.inputs.attachmentFulltext).to.equal(false);
    expect(metadata.inputs.metadataAndAbstract).to.equal(true);
    expect(metadata.inputs.itemFields).to.deep.equal(["shortTitle"]);
    expect(metadata.inputs.extraKeys).to.deep.equal([]);
    expect(metadata.inputs.itemTags).to.equal(false);
    expect(metadata.inputs.libraryAllTags).to.equal(false);
    expect(metadata.inputs.libraryAllCollections).to.equal(false);
    expect(metadata.skipRules).to.deep.equal({
      enabled: false,
      logic: "OR",
      conditions: [],
    });
    expect(metadata.registerStatusColumn).to.equal(false);
    expect(metadata.steps).to.have.lengthOf(1);
    expect(metadata.steps[0].id).to.equal("extract_metadata");
    for (const token of [
      "<ItemMetadata>",
      '"shortTitle"',
      '"Summary"',
      '"Method"',
    ]) {
      expect(metadata.steps[0].promptTemplate).to.include(token);
    }
    for (const duplicated of ["{{title}}", "{{abstract}}"]) {
      expect(metadata.steps[0].promptTemplate).to.not.include(duplicated);
    }
    expect(metadata.finalActions).to.have.lengthOf(1);
    const writeAction = metadata.finalActions[0];
    expect(writeAction.type).to.equal("writeField");
    if (writeAction.type === "writeField") {
      expect(writeAction.mode).to.equal("json");
      expect(writeAction.sourceStepId).to.equal("extract_metadata");
      expect(writeAction.mappings).to.deep.equal([
        {
          jsonKey: "shortTitle",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
        },
        {
          jsonKey: "Summary",
          targetType: "extraKey",
          fieldName: "Summary",
          writeMode: "overwrite",
        },
        {
          jsonKey: "Method",
          targetType: "extraKey",
          fieldName: "Method",
          writeMode: "overwrite",
        },
      ]);
    }
  });

  it("supports CRUD, editing built-in templates, and resetting built-in templates to defaults", function () {
    const custom = TemplateStore.saveTemplate({
      id: "custom-brief",
      name: "一句话速览",
      enabled: true,
      endpointId: "ep-fast",
      outputLanguage: "English",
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

  it("restores deleted and edited builtins while preserving custom templates and empty lists", function () {
    const builtins = TemplateStore.listTemplates();
    const custom = TemplateStore.saveTemplate({
      ...builtins[0],
      id: "custom-restore",
      name: "Custom",
    });
    TemplateStore.saveTemplate({ ...builtins[0], name: "Edited" });
    expect(TemplateStore.deleteTemplate(builtins[1].id)).to.equal(true);
    TemplateStore.restoreBuiltinTemplates();
    TemplateStore.restoreBuiltinTemplates();
    expect(
      JSON.parse(getPref("processingTemplates") as string),
    ).to.have.lengthOf(1);
    const restored = TemplateStore.listTemplates();
    expect(restored).to.have.lengthOf(builtins.length + 1);
    expect(restored.find((item) => item.id === builtins[0].id)?.name).to.equal(
      builtins[0].name,
    );
    expect(restored.find((item) => item.id === builtins[1].id)).to.exist;
    expect(restored.find((item) => item.id === custom.id)?.name).to.equal(
      "Custom",
    );
    for (const item of restored)
      expect(TemplateStore.deleteTemplate(item.id)).to.equal(true);
    expect(TemplateStore.listTemplates()).to.deep.equal([]);
    expect(TemplateStore.listTemplates()).to.deep.equal([]);
    TemplateStore.restoreBuiltinTemplates();
    expect(TemplateStore.listTemplates()).to.have.lengthOf(builtins.length);
  });

  it("round-trips single and collection JSON exports", function () {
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
        runStrategy: "custom",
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

  it("strips spoofed builtin flags, deletes builtins, and validates existingNotes regex", function () {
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

    // Deleting built-ins clears auto-run references
    TemplateStore.saveAutoRunTemplateOrder([
      { templateId: BUILTIN_SUMMARY_TEMPLATE_ID, enabled: true },
    ]);
    const summary = TemplateStore.getTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)!;
    TemplateStore.saveTemplate({ ...summary, name: "Edited Summary" });
    expect(TemplateStore.deleteTemplate(BUILTIN_SUMMARY_TEMPLATE_ID)).to.equal(
      true,
    );
    expect(TemplateStore.getAutoRunTemplateOrder()).to.deep.equal([]);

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

  it("createBlankProcessingTemplate produces canonical defaults without double-escaped newlines", function () {
    const tpl = createBlankProcessingTemplate("custom-blank-1");
    expect(tpl.id).to.equal("custom-blank-1");
    expect(tpl.enabled).to.equal(true);
    expect(tpl.registerStatusColumn).to.equal(true);
    expect(tpl.skipRules).to.deep.equal({
      enabled: false,
      logic: "OR",
      conditions: [],
    });
    expect(tpl.steps).to.have.length(1);
    expect(tpl.steps[0].id).to.equal("step-1");
    expect(tpl.steps[0].promptTemplate).to.equal("{{title}}\n\n{{abstract}}");
    expect(tpl.steps[0].promptTemplate).to.not.include("\\n");
  });

  it("normalizes writeField json mode, sourceStepId fallback, and preserves structures when switching modes", function () {
    const jsonImported = importTemplatesFromJson(
      JSON.stringify({
        id: "wf-json",
        name: "WF JSON",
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
            id: "extract",
            name: "Extract",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "{{title}}",
          },
        ],
        finalActions: [
          {
            type: "writeField",
            mode: "json",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "overwrite",
            contentSource: "step",
            stepId: " extract ",
            mappings: [
              {
                jsonKey: " Summary ",
                targetType: "extraKey",
                fieldName: " Summary ",
                writeMode: "append",
              },
              {
                jsonKey: "shortTitle",
                targetType: "unknown",
                fieldName: "shortTitle",
                writeMode: "invalid",
              },
              "invalid-entry",
            ],
          },
        ],
      }),
    )[0];

    const jsonAction = jsonImported.finalActions[0];
    expect(jsonAction.type).to.equal("writeField");
    if (jsonAction.type === "writeField") {
      expect(jsonAction.mode).to.equal("json");
      expect(jsonAction.sourceStepId).to.equal("extract");
      expect(jsonAction.targetType).to.equal("standardField");
      expect(jsonAction.fieldName).to.equal("shortTitle");
      expect(jsonAction.mappings).to.deep.equal([
        {
          jsonKey: "Summary",
          targetType: "extraKey",
          fieldName: "Summary",
          writeMode: "append",
        },
        {
          jsonKey: "shortTitle",
          targetType: "standardField",
          fieldName: "shortTitle",
          writeMode: "overwrite",
        },
      ]);
    }

    const switchedToText = importTemplatesFromJson(
      JSON.stringify({
        ...jsonImported,
        finalActions: [
          {
            ...jsonAction,
            mode: "text",
          },
        ],
      }),
    )[0].finalActions[0];

    expect(switchedToText.type).to.equal("writeField");
    if (switchedToText.type === "writeField") {
      expect(switchedToText.mode).to.equal("text");
      expect(switchedToText.sourceStepId).to.equal("extract");
      expect(switchedToText.mappings).to.have.lengthOf(2);
    }

    const defaulted = importTemplatesFromJson(
      JSON.stringify({
        ...jsonImported,
        finalActions: [
          {
            type: "writeField",
            targetType: "extraKey",
            fieldName: "Note",
            writeMode: "overwrite",
            contentSource: "merged",
          },
        ],
      }),
    )[0].finalActions[0];

    expect(defaulted.type).to.equal("writeField");
    if (defaulted.type === "writeField") {
      expect(defaulted.mode).to.equal("text");
    }

    const explicitEmptySource = importTemplatesFromJson(
      JSON.stringify({
        ...jsonImported,
        finalActions: [
          {
            type: "writeField",
            mode: "json",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "overwrite",
            contentSource: "step",
            stepId: "extract",
            sourceStepId: "",
            mappings: [],
          },
        ],
      }),
    )[0].finalActions[0];

    expect(explicitEmptySource.type).to.equal("writeField");
    if (explicitEmptySource.type === "writeField") {
      expect(explicitEmptySource.sourceStepId).to.equal("");
    }
  });

  it("normalizes and round-trips new chapterConfig fields without requiring planningPrompt", function () {
    const imported = importTemplatesFromJson(
      JSON.stringify({
        id: "tpl-ch-cfg",
        name: "Chapter Config Template",
        enabled: true,
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          itemTags: false,
          libraryAllTags: false,
          libraryAllCollections: false,
          attachmentFulltext: true,
        },
        skipRules: { enabled: false, logic: "OR", conditions: [] },
        steps: [
          {
            id: "chapters",
            name: "逐章",
            mode: "chapter_loop",
            sectionTitleTemplate: "",
            includeInMergedOutput: true,
            promptTemplate: "Read {{chapter_title_zh}}",
            chapterConfig: {
              planningPreference: "合并细碎实验小节",
              chapterTitleTemplate:
                "## {{chapter_index}}. {{chapter_title_zh}}",
              maxChapters: 30,
              contextPolicy: "none",
              concurrency: 12,
              confirmChaptersBeforeRun: true,
            },
          },
        ],
        finalActions: [],
      }),
    )[0];

    expect(imported.steps[0].chapterConfig).to.deep.equal({
      planningPreference: "合并细碎实验小节",
      chapterTitleTemplate: "## {{chapter_index}}. {{chapter_title_zh}}",
      maxChapters: 24,
      contextPolicy: "none",
      concurrency: 8,
      confirmChaptersBeforeRun: true,
    });

    const exported = exportTemplateJson(imported);
    const reimported = importTemplatesFromJson(exported)[0];
    expect(reimported.steps[0].chapterConfig).to.deep.equal(
      imported.steps[0].chapterConfig,
    );
  });

  it("normalizes systemPromptMode, systemPrompt, sendMineruImages, and maps legacy last_round to full_history with concurrency 1", function () {
    const imported = importTemplatesFromJson(
      JSON.stringify({
        id: "tpl-wave2-norm",
        name: "Wave 2 Normalize",
        enabled: true,
        systemPromptMode: "append",
        systemPrompt: "  补充领域术语规范  ",
        sendMineruImages: false,
        inputs: {
          metadataAndAbstract: true,
          itemFields: [],
          extraKeys: [],
          itemTags: false,
          libraryAllTags: false,
          libraryAllCollections: false,
          attachmentFulltext: true,
        },
        skipRules: { enabled: false, logic: "OR", conditions: [] },
        steps: [
          {
            id: "chapters",
            name: "逐章",
            mode: "chapter_loop",
            includeInMergedOutput: true,
            promptTemplate: "Read {{chapter_title_zh}}",
            chapterConfig: {
              maxChapters: 10,
              contextPolicy: "last_round",
              concurrency: 4,
            },
          },
        ],
        finalActions: [],
      }),
    )[0];

    expect(imported.systemPromptMode).to.equal("append");
    expect(imported.systemPrompt).to.equal("补充领域术语规范");
    expect(imported.sendMineruImages).to.equal(false);
    expect(imported.steps[0].chapterConfig?.contextPolicy).to.equal(
      "full_history",
    );
    expect(imported.steps[0].chapterConfig?.concurrency).to.equal(1);

    const invalidMode = importTemplatesFromJson(
      JSON.stringify({
        ...imported,
        id: "tpl-invalid-sys-mode",
        systemPromptMode: "unknown_mode",
        systemPrompt: "   ",
      }),
    )[0];
    expect(invalidMode.systemPromptMode).to.equal(undefined);
    expect(invalidMode.systemPrompt).to.equal(undefined);
  });

  it("normalizes and validates writeMarkdown actions and markdownExists skip condition", function () {
    const imported = importTemplatesFromJson(
      JSON.stringify({
        id: "tpl-md-store",
        name: "MD Export",
        enabled: true,
        runStrategy: "custom",
        skipRules: {
          enabled: true,
          logic: "OR",
          conditions: [{ type: "markdownExists", enabled: true }],
        },
        steps: [
          {
            id: "s1",
            name: "Step 1",
            mode: "single",
            includeInMergedOutput: true,
            promptTemplate: "Summarize {{title}}",
          },
        ],
        finalActions: [
          {
            type: "writeMarkdown",
            destination: "localFolder",
            folderPath: "/tmp/md",
            fileNameTemplate: "{{citationKey}} - {{title}}.md",
            writeMode: "append",
            contentSource: "merged",
          },
        ],
      }),
    )[0];

    expect(imported.skipRules.conditions).to.deep.equal([
      { type: "markdownExists", enabled: true },
    ]);
    expect(imported.finalActions[0]).to.deep.equal({
      type: "writeMarkdown",
      destination: "localFolder",
      folderPath: "/tmp/md",
      fileNameTemplate: "{{citationKey}} - {{title}}.md",
      writeMode: "append",
      contentSource: "merged",
    });
    expect(validateProcessingTemplate(imported)).to.deep.equal([]);

    const missingFolderErrors = validateProcessingTemplate({
      ...imported,
      finalActions: [
        {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath: "",
          fileNameTemplate: "",
          writeMode: "overwrite",
          contentSource: "merged",
        },
      ],
    });
    expect(missingFolderErrors).to.have.lengthOf(2);
  });
});
