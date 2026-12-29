import { expect } from "chai";
import { templateHasWriteNoteAction } from "../../src/modules/templates/types";
import {
  getCompletedTemplateIdsFromNotes,
  getCompletedTemplateTaskMap,
  getTemplateCompletionStatus,
} from "../../src/modules/templates/templateCompletion";

function note(options: {
  id?: number;
  templateId: string;
  html?: string;
  deleted?: boolean;
  incomplete?: boolean;
}) {
  const tags = [{ tag: `AI-Template:${options.templateId}` }];
  if (options.incomplete) tags.push({ tag: "AI-Incomplete" });
  return {
    id: options.id,
    tags,
    html: options.html ?? "<h1>Paper</h1><p>Generated result</p>",
    deleted: options.deleted,
  };
}

describe("template completion", function () {
  it("requires a note artifact even when only a step writes the note", function () {
    expect(
      templateHasWriteNoteAction({
        finalActions: [],
        steps: [
          {
            id: "extract",
            name: "Extract",
            mode: "single",
            includeInMergedOutput: false,
            promptTemplate: "Extract keywords",
            actions: [
              {
                type: "writeNote",
                titleTemplate: "Keywords",
                writeMode: "overwrite",
                contentSource: "step",
              },
            ],
          },
        ],
      }),
    ).to.equal(true);
  });

  it("counts distinct templates with saved completed notes only", function () {
    const completed = getCompletedTemplateIdsFromNotes([
      note({ id: 1, templateId: "summary" }),
      note({
        id: 2,
        templateId: "summary",
        html: "<h1>Paper</h1><p>Appended</p>",
      }),
      note({ id: 3, templateId: "deleted", deleted: true }),
      note({ id: 4, templateId: "incomplete-tag", incomplete: true }),
      note({
        id: 5,
        templateId: "incomplete-slot",
        html: "<h1>Paper</h1><!-- zab:slot:chapter-1:pending --><p>Waiting for generation...</p>",
      }),
      note({
        id: 6,
        templateId: "empty",
        html: "<h1>Paper</h1>",
      }),
      note({
        id: 7,
        templateId: "deep-read",
        html: "<h1>Paper</h1><!-- zab:slot:chapter-1:done --><p>Completed chapter.</p>",
      }),
    ]);

    expect([...completed].sort()).to.deep.equal(["deep-read", "summary"]);
  });

  it("recognizes current and historical identifiers as the stable template", function () {
    const target = {
      id: "stable",
      name: "Report",
      identifier: "current",
      identifierAliases: ["old"],
    };
    const completed = getCompletedTemplateIdsFromNotes([
      note({ templateId: "old" }),
    ]);
    expect(getTemplateCompletionStatus([target], completed)?.state).to.equal(
      "complete",
    );
    expect(
      getTemplateCompletionStatus([target], new Set(["current"]))?.state,
    ).to.equal("complete");
    expect(
      getTemplateCompletionStatus([target], new Set(["other"]))?.state,
    ).to.equal("notRun");
  });

  it("deduplicates note IDs and template IDs across note tags", function () {
    const duplicate = note({ id: 9, templateId: "same" });
    const completed = getCompletedTemplateIdsFromNotes([
      duplicate,
      { ...duplicate, html: "<h1>Paper</h1><p>Duplicate lookup</p>" },
      {
        id: 10,
        tags: [
          { tag: "AI-Template:same" },
          { tag: "AI-Template:second" },
          { tag: "AI-Template:second" },
        ],
        html: "<h1>Paper</h1><p>Generated result</p>",
      },
    ]);

    expect([...completed].sort()).to.deep.equal(["same", "second"]);
  });

  it("returns not-run, partial, complete, and empty workflow states", function () {
    const targets = [
      { id: "a", name: "Summary" },
      { id: "b", name: "Deep Read" },
      { id: "c", name: "Tags" },
    ];

    expect(getTemplateCompletionStatus([], new Set())).to.equal(null);
    expect(getTemplateCompletionStatus(targets, new Set())?.state).to.equal(
      "notRun",
    );
    const partial = getTemplateCompletionStatus(targets, new Set(["a"]));
    expect(partial?.state).to.equal("inProgress");
    expect(partial?.completed.map((target) => target.name)).to.deep.equal([
      "Summary",
    ]);
    expect(partial?.pending.map((target) => target.name)).to.deep.equal([
      "Deep Read",
      "Tags",
    ]);
    expect(
      getTemplateCompletionStatus(targets, new Set(["a", "b", "c"]))?.state,
    ).to.equal("complete");
  });

  it("uses completed or skipped task records for note-less templates", function () {
    const completed = getCompletedTemplateTaskMap([
      {
        itemId: 1,
        templateId: "taxonomy",
        taskType: "template",
        status: "completed",
      },
      {
        itemId: 1,
        templateId: "taxonomy",
        taskType: "template",
        status: "skipped",
      },
      {
        itemId: 1,
        templateId: "pending",
        taskType: "template",
        status: "processing",
      },
      {
        itemId: 2,
        templateId: "other-item",
        taskType: "template",
        status: "completed",
      },
      {
        itemId: 1,
        templateId: "not-template",
        taskType: "summary",
        status: "completed",
      },
    ]);

    expect([...(completed.get(1) || [])]).to.deep.equal(["taxonomy"]);
    expect([...(completed.get(2) || [])]).to.deep.equal(["other-item"]);
  });
});
