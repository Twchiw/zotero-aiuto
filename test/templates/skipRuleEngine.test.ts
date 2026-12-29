import { expect } from "chai";
import {
  evaluateSkipRulesPure,
  evaluateSkipRules,
  extractNoteTitle,
} from "../../src/modules/templates/skipRuleEngine";
import { createBlankProcessingTemplate } from "../../src/modules/templates/builtinTemplates";
import { buildEmptyContextSnapshot } from "../../src/modules/templates/templateRenderer";
import type { CollectionNode } from "../../src/modules/zoteroItemTaxonomy";
import type { SkipEvaluationContext } from "../../src/modules/templates/types";

function makeContext(
  overrides: Partial<SkipEvaluationContext> = {},
): SkipEvaluationContext {
  const templateContext = {
    ...buildEmptyContextSnapshot("tpl-1", "Summary", "2026-12-19"),
    title: "ResNet",
  };
  const collectionNodes: CollectionNode[] = [
    {
      id: 1,
      key: "A",
      name: "Topics",
      parentId: null,
      libraryID: 1,
      depth: 0,
      segments: ["Topics"],
      path: "Topics",
    },
    {
      id: 2,
      key: "B",
      name: "Vision",
      parentId: 1,
      libraryID: 1,
      depth: 1,
      segments: ["Topics", "Vision"],
      path: "Topics / Vision",
    },
    {
      id: 3,
      key: "C",
      name: "Inbox",
      parentId: null,
      libraryID: 1,
      depth: 0,
      segments: ["Inbox"],
      path: "Inbox",
    },
  ];
  return {
    fields: {},
    extra: "",
    notes: [],
    itemTags: [],
    collectionIds: [],
    collectionNodes,
    templateContext,
    ...overrides,
  };
}

describe("skipRuleEngine", function () {
  it("distinguishes title equality from containment, and exact tag presence from absence", function () {
    const ctx = makeContext({
      notes: [{ html: "<h1>论文总结 ResNet</h1>", tags: [] }],
      itemTags: ["AI-X", "Reviewed"],
    });
    const test = (condition: any) =>
      evaluateSkipRulesPure(
        { enabled: true, logic: "OR", conditions: [condition] },
        ctx,
      ).shouldSkip;
    expect(
      test({
        type: "noteTitleMatch",
        pattern: "总结",
        matchMode: "template",
        enabled: true,
      }),
    ).to.equal(false);
    expect(
      test({
        type: "noteTitleMatch",
        pattern: "总结",
        matchMode: "contains",
        enabled: true,
      }),
    ).to.equal(true);
    expect(
      test({
        type: "hasNonEmptyTags",
        mode: "has",
        tag: "reviewed",
        enabled: true,
      }),
    ).to.equal(true);
    expect(
      test({
        type: "hasNonEmptyTags",
        mode: "missing",
        tag: "reviewed",
        enabled: true,
      }),
    ).to.equal(false);
    expect(
      test({
        type: "hasNonEmptyTags",
        mode: "missing",
        tag: "",
        enabled: true,
      }),
    ).to.equal(false);
  });

  it("combines output checks and explicit Markdown attachment matches", function () {
    const ctx = makeContext({
      templateOutputsExist: [true, false],
      markdownAttachmentMatches: { "filename:result.md": true },
    });
    const condition = (mode: "all" | "any") => ({
      type: "templateOutputExists" as const,
      mode,
      enabled: true,
    });
    const run = (conditions: any[], logic: "AND" | "OR") =>
      evaluateSkipRulesPure({ enabled: true, logic, conditions }, ctx);
    expect(run([condition("all")], "OR").shouldSkip).to.equal(false);
    expect(run([condition("any")], "OR").shouldSkip).to.equal(true);
    const result = run(
      [
        condition("any"),
        {
          type: "markdownAttachment",
          matchMode: "filename",
          value: "result.md",
          enabled: true,
        },
      ],
      "AND",
    );
    expect(result.shouldSkip).to.equal(true);
    expect(
      result.conditionResults?.map((entry) => entry.matched),
    ).to.deep.equal([true, true]);
    expect(
      evaluateSkipRulesPure(
        { enabled: true, logic: "OR", conditions: [condition("all")] },
        makeContext(),
      ).shouldSkip,
    ).to.equal(false);
  });

  it("checks actual note and Markdown outputs separately for all and any", async function () {
    const previous = globalThis.Zotero;
    const template = createBlankProcessingTemplate("tpl-1");
    template.finalActions = [
      {
        type: "writeNote",
        titleTemplate: "Summary",
        writeMode: "overwrite",
        contentSource: "merged",
      },
      {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "Summary.md",
        writeMode: "overwrite",
        contentSource: "merged",
      },
    ];
    template.skipRules = {
      enabled: true,
      logic: "OR",
      conditions: [
        { type: "templateOutputExists", mode: "all", enabled: true },
      ],
    };
    const note = {
      deleted: false,
      getNote: () => "<h1>Summary</h1><p>Body</p>",
      getTags: () => [
        { tag: `AI-Template:${template.identifier || template.id}` },
      ],
    };
    globalThis.Zotero = {
      ...previous,
      Items: { getAsync: async (id: number) => (id === 10 ? note : null) },
    } as unknown as typeof Zotero;
    const item = {
      getNotes: () => [10],
      getAttachments: () => [],
    } as unknown as Zotero.Item;
    try {
      const context = makeContext().templateContext;
      expect(
        (await evaluateSkipRules(template, item, context)).shouldSkip,
      ).to.equal(false);
      template.skipRules.conditions[0] = {
        type: "templateOutputExists",
        mode: "any",
        enabled: true,
      };
      expect(
        (await evaluateSkipRules(template, item, context)).shouldSkip,
      ).to.equal(true);
    } finally {
      globalThis.Zotero = previous;
    }
  });

  it("extracts note titles from heading or first plain line", function () {
    expect(extractNoteTitle("<h1>[总结] ResNet</h1><p>Body</p>")).to.equal(
      "[总结] ResNet",
    );
    expect(
      extractNoteTitle("<!-- meta --><p>First line</p><p>Second</p>"),
    ).to.equal("First line");
  });

  it("evaluates fieldNotEmpty for standard fields and Extra keys", function () {
    const ctx = makeContext({
      fields: { archive: "" },
      extra: "AI-Summary-Done: yes\nOther: 1",
    });

    const stdRes = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "fieldNotEmpty",
            targetType: "standardField",
            fieldName: "archive",
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(stdRes.shouldSkip).to.equal(false);

    const extraRes = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "fieldNotEmpty",
            targetType: "extraKey",
            fieldName: "ai-summary-done",
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(extraRes.shouldSkip).to.equal(true);
    expect(extraRes.matchedConditions).to.have.lengthOf(1);
  });

  it("evaluates noteTitleMatch with template and regex", function () {
    const ctx = makeContext({
      notes: [
        {
          html: "<h2>[总结] ResNet</h2><p>Summary</p>",
          tags: [],
        },
      ],
    });

    const templateMatch = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[总结] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(templateMatch.shouldSkip).to.equal(true);

    const regexMatch = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "^\\[总结\\].*ResNet$",
            matchMode: "regex",
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(regexMatch.shouldSkip).to.equal(true);

    const legacyNoteMatch = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "noteTitleMatch",
            pattern: "[总结] {{title}}",
            matchMode: "template",
            enabled: true,
          },
        ],
      },
      makeContext({
        notes: [
          {
            html: "<h2>AI 管家 - ResNet</h2><p>Old summary</p>",
            tags: [{ tag: "AI-Generated" }],
          },
        ],
      }),
    );
    expect(legacyNoteMatch.shouldSkip).to.equal(false);
  });

  it("evaluates hasNonEmptyTags respecting ignorePrefixes and inTargetCollections including subtree", function () {
    const ctx = makeContext({
      itemTags: ["AI-Summary", "AI-Template:x"],
      collectionIds: [2],
    });

    const tagsRes = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "hasNonEmptyTags",
            ignorePrefixes: ["AI-"],
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(tagsRes.shouldSkip).to.equal(false);

    const collSubtreeRes = evaluateSkipRulesPure(
      {
        enabled: true,
        logic: "OR",
        conditions: [
          {
            type: "inTargetCollections",
            rootCollectionId: 1,
            enabled: true,
          },
        ],
      },
      ctx,
    );
    expect(collSubtreeRes.shouldSkip).to.equal(true);
  });

  it("combines multiple conditions with OR and AND logic and respects enabled flag", function () {
    const ctx = makeContext({
      itemTags: ["deep-learning"],
      collectionIds: [3],
    });
    const conditions = [
      {
        type: "hasNonEmptyTags" as const,
        ignorePrefixes: ["AI-"],
        enabled: true,
      },
      {
        type: "inTargetCollections" as const,
        rootCollectionId: 1,
        enabled: true,
      },
    ];

    expect(
      evaluateSkipRulesPure({ enabled: true, logic: "OR", conditions }, ctx)
        .shouldSkip,
    ).to.equal(true);
    expect(
      evaluateSkipRulesPure({ enabled: true, logic: "AND", conditions }, ctx)
        .shouldSkip,
    ).to.equal(false);
    expect(
      evaluateSkipRulesPure({ enabled: false, logic: "OR", conditions }, ctx)
        .shouldSkip,
    ).to.equal(false);
  });

  it("evaluates markdownExists condition from markdownArtifactsExist flag", function () {
    const skipRules = {
      enabled: true,
      logic: "OR" as const,
      conditions: [{ type: "markdownExists" as const, enabled: true }],
    };
    expect(
      evaluateSkipRulesPure(
        skipRules,
        makeContext({ markdownArtifactsExist: true }),
      ).shouldSkip,
    ).to.equal(true);
    expect(
      evaluateSkipRulesPure(
        skipRules,
        makeContext({ markdownArtifactsExist: false }),
      ).shouldSkip,
    ).to.equal(false);
  });
});
