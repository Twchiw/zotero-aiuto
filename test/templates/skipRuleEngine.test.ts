import { expect } from "chai";
import {
  evaluateSkipRulesPure,
  extractNoteTitle,
} from "../../src/modules/templates/skipRuleEngine";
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
