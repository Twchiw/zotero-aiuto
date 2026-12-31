import { artifactTagBelongsTo } from "./templateIdentity";
import { getString } from "../../utils/locale";
import {
  inspectZoteroAiutoNote,
  hasNoteTag,
  INCOMPLETE_NOTE_TAG,
} from "../aiNoteClassifier";
import {
  hasIncompleteDeepReadContent,
  repairDeepReadSlotMath,
} from "../deepReadEngine";
import {
  readItemFieldValue,
  isValidStandardFieldForItem,
} from "./itemFieldService";
import { collectSkipContext, evaluateSkipRulesPure } from "./skipRuleEngine";
import { hasTaxonomyResult } from "./taxonomyHistory";
import { hasGeneratedBody } from "./templateCompletion";
import { buildItemContext } from "./templateContext";
import { checkMarkdownOutputs } from "./templateMarkdownWriter";
import {
  extractTemplatePlanMetadata,
  findMatchingTemplateNoteCandidate,
  listChildNoteRecords,
  selectResumableNote,
  type TemplateNoteCandidate,
} from "./templateNoteWriter";
import { listTemplateOutputs, outputContext } from "./templateOutputs";
import {
  hasPendingOutputVariable,
  renderTemplateString,
} from "./templateRenderer";
import {
  findSlotResumeNoteBinding,
  isStepManagedBySlotResume,
} from "./templateStepSlots";
import {
  normalizeTitleForMatch,
  getTemplateWriteNoteActions,
  getTemplateIdentifiers,
  getTemplateNoteTag,
  templateHasWriteNoteAction,
  templateHasWriteMarkdownAction,
  type ProcessingTemplate,
  type TemplateContextSnapshot,
  type TemplateOutputCheck,
  type SkipEvaluationResult,
} from "./types";

export interface TemplateRunDecision extends SkipEvaluationResult {
  complete: boolean;
  outputs: TemplateOutputCheck[];
  resume: {
    note: Zotero.Item;
    html: string;
    restrictedEndpointId: string;
  } | null;
}

type NoteRecord = TemplateNoteCandidate & { note: Zotero.Item };

export function needsNotes(template: ProcessingTemplate): boolean {
  return (
    templateHasWriteNoteAction(template) ||
    (template.runStrategy === "custom" &&
      template.skipRules.enabled &&
      template.skipRules.conditions.some(
        (c) =>
          c.enabled && (c.type === "noteTitleMatch" || c.type === "noteExists"),
      ))
  );
}

function findResume(
  template: ProcessingTemplate,
  context: TemplateContextSnapshot,
  records: NoteRecord[],
) {
  const binding = findSlotResumeNoteBinding(template);
  if (
    !binding ||
    !template.steps.some(
      (step) =>
        step.mode === "chapter_loop" &&
        isStepManagedBySlotResume(step, binding),
    )
  ) {
    return null;
  }
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  if (hasPendingOutputVariable(binding.action.titleTemplate)) return null;
  const candidate = selectResumableNote(
    records,
    templateTags,
    normalizeTitleForMatch(
      renderTemplateString(binding.action.titleTemplate, context),
    ),
    getTemplateWriteNoteActions(template).length === 1,
  );
  if (!candidate) return null;
  const restrictedEndpointId =
    extractTemplatePlanMetadata(candidate.html)?.restrictedEndpointId?.trim() ||
    "";
  const boundEndpoint = template.endpointId?.trim();
  const resume =
    !boundEndpoint ||
    !restrictedEndpointId ||
    boundEndpoint === restrictedEndpointId
      ? {
          note: candidate.note,
          html: repairDeepReadSlotMath(candidate.html),
          restrictedEndpointId,
        }
      : null;
  return { action: binding.action, resume };
}

function checkTemplateOutputs(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  records: NoteRecord[],
  markdown: boolean[],
  pending: ReturnType<typeof findResume>,
): TemplateOutputCheck[] {
  const descriptors = listTemplateOutputs(template);
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const noteCount = descriptors.filter(
    (d) => d.action.type === "writeNote",
  ).length;
  const availableNotes = noteCount
    ? records.filter((record) => {
        const inspection = inspectZoteroAiutoNote(record.tags, record.html);
        return (
          hasGeneratedBody(record.html) &&
          (inspection.category
            ? inspection.isComplete
            : !hasNoteTag(record.tags, INCOMPLETE_NOTE_TAG)) &&
          (inspection.hasSlots || !hasIncompleteDeepReadContent(record.html))
        );
      })
    : [];
  let markdownIndex = 0;
  return descriptors.map(({ key, label, action, mapping }) => {
    let exists = false;
    let targetUnknown = false;
    switch (action.type) {
      case "writeNote": {
        targetUnknown = hasPendingOutputVariable(action.titleTemplate);
        if (targetUnknown) break;
        const renderedTitle =
          renderTemplateString(
            action.titleTemplate,
            outputContext(template, action, context),
          ).trim() ||
          context.title ||
          context.templateName;
        const match = findMatchingTemplateNoteCandidate(availableNotes, {
          renderedTitle,
          templateTag: templateTags[0],
          templateTags,
          allowTagFallback: noteCount === 1,
        });
        if (match && action !== pending?.action) {
          availableNotes.splice(availableNotes.indexOf(match), 1);
          exists = true;
        }
        break;
      }
      case "writeMarkdown":
        targetUnknown = hasPendingOutputVariable(action.fileNameTemplate);
        exists =
          markdown[markdownIndex++] === true &&
          !targetUnknown &&
          Boolean(action.fileNameTemplate?.trim());
        break;
      case "writeField": {
        const target = action.mode === "json" ? mapping : action;
        exists = Boolean(
          (action.mode !== "json" || mapping?.jsonKey?.trim()) &&
          target?.fieldName?.trim() &&
          (target.targetType === "extraKey" ||
            (target.targetType === "standardField" &&
              isValidStandardFieldForItem(item, target.fieldName))) &&
          readItemFieldValue(item, target.targetType, target.fieldName).trim(),
        );
        break;
      }
      case "addTags":
      case "assignCollections":
        exists = hasTaxonomyResult(item, template.id, action);
        break;
    }
    return {
      key,
      label,
      type: action.type,
      exists,
      ...(targetUnknown ? { targetUnknown } : {}),
    };
  });
}

function priorityDecision(
  template: ProcessingTemplate,
  resume: TemplateRunDecision["resume"],
  forceOverwrite: boolean,
) {
  const run = { shouldSkip: false, resume: null, matchedConditions: [] };
  if (forceOverwrite)
    return { ...run, reason: getString("template-run-force") };
  if (resume)
    return { ...run, resume, reason: getString("template-run-resume") };
  if (template.runStrategy === "always")
    return { ...run, reason: getString("template-run-always") };
  return null;
}

export function decideTemplateRun(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  records: NoteRecord[],
  markdown: boolean[],
  forceOverwrite = false,
): TemplateRunDecision {
  const pending = findResume(template, context, records);
  const resume = forceOverwrite ? null : pending?.resume || null;
  const outputs = checkTemplateOutputs(
    template,
    item,
    context,
    records,
    markdown,
    pending,
  );
  const complete =
    outputs.length > 0 && outputs.every((output) => output.exists);
  const result = {
    complete,
    outputs,
    resume,
    shouldSkip: false,
    matchedConditions: [],
  };
  const priority = priorityDecision(template, resume, forceOverwrite);
  if (priority) return { ...result, ...priority };
  if (template.runStrategy === "custom") {
    if (!template.skipRules.enabled)
      return { ...result, reason: getString("template-run-unmatched") };
    const md = outputs.filter((o) => o.type === "writeMarkdown");
    const evaluated = evaluateSkipRulesPure(
      template.skipRules,
      collectSkipContext(template.skipRules, item, {
        fields: {},
        extra: "",
        notes: records.filter((record) => {
          const tags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
          const ids = inspectZoteroAiutoNote(
            record.tags,
            record.html,
          ).templateIds;
          return (
            ids.length > 0 &&
            ids.every((id) =>
              artifactTagBelongsTo(getTemplateNoteTag(id), tags),
            )
          );
        }),
        itemTags: [],
        collectionIds: [],
        collectionNodes: [],
        templateContext: context,
        outputs,
        markdownArtifactsExist: md.length > 0 && md.every((o) => o.exists),
      }),
    );
    return {
      ...result,
      ...evaluated,
      reason: evaluated.reason || getString("template-run-unmatched"),
    };
  }
  return {
    ...result,
    shouldSkip: complete,
    reason: getString(
      complete ? "template-skip-all-outputs" : "template-run-missing",
    ),
  };
}

/** 预览和批量扫描均使用只读检查。实际执行可复用已构建的上下文。 */
export async function inspectTemplateRun(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context = buildItemContext(template, item),
  forceOverwrite = false,
  notes?: NoteRecord[],
): Promise<TemplateRunDecision> {
  const records = needsNotes(template)
    ? (notes ?? (await listChildNoteRecords(item)))
    : [];
  const markdown = templateHasWriteMarkdownAction(template)
    ? await checkMarkdownOutputs(template, item, context)
    : [];
  return decideTemplateRun(
    template,
    item,
    context,
    records,
    markdown,
    forceOverwrite,
  );
}

/** 实际运行时强制重跑和续跑无需探测输出文件。 */
export async function evaluateTemplateExecution(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  forceOverwrite = false,
): Promise<
  Pick<
    TemplateRunDecision,
    "shouldSkip" | "resume" | "reason" | "matchedConditions"
  >
> {
  const records =
    !forceOverwrite && needsNotes(template)
      ? await listChildNoteRecords(item)
      : [];
  const pending = forceOverwrite
    ? null
    : findResume(template, context, records);
  return (
    priorityDecision(template, pending?.resume || null, forceOverwrite) ??
    inspectTemplateRun(template, item, context, false, records)
  );
}
