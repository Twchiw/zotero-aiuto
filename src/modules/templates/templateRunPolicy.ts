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
import {
  buildItemContext,
  buildTemplateContextSnapshot,
} from "./templateContext";
import type { CollectionNode } from "../zoteroItemTaxonomy";
import {
  checkMarkdownOutputs,
  type MarkdownOutputCheckOptions,
} from "./templateMarkdownWriter";
import {
  extractTemplatePlanMetadata,
  findMatchingTemplateNoteCandidate,
  listChildNoteRecords,
  selectResumableNote,
  type TemplateNoteCandidate,
} from "./templateNoteWriter";
import { listTemplateOutputs, outputContext } from "./templateOutputs";
import { needsRuntimeContext, renderTemplateString } from "./templateRenderer";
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

export type TemplateNoteRecord = TemplateNoteCandidate & {
  note?: Zotero.Item;
};

export interface CachedNoteInspection {
  inspection: ReturnType<typeof inspectZoteroAiutoNote>;
  hasBody: boolean;
  incompleteDeepRead: boolean;
}

export interface InspectTemplateRunOptions {
  markdown?: MarkdownOutputCheckOptions;
  noteInspectionCache?: Map<number, CachedNoteInspection>;
}

function getCachedNoteInspection(
  record: TemplateNoteRecord,
  cache?: Map<number, CachedNoteInspection>,
): CachedNoteInspection {
  if (cache) {
    const cached = cache.get(record.id);
    if (cached) return cached;
  }
  const inspection = inspectZoteroAiutoNote(record.tags, record.html);
  const entry: CachedNoteInspection = {
    inspection,
    hasBody: hasGeneratedBody(record.html),
    incompleteDeepRead:
      !inspection.hasSlots && hasIncompleteDeepReadContent(record.html),
  };
  cache?.set(record.id, entry);
  return entry;
}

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
  records: TemplateNoteRecord[],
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
  if (needsRuntimeContext(binding.action.titleTemplate, context)) return null;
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
  const allowed =
    !boundEndpoint ||
    !restrictedEndpointId ||
    boundEndpoint === restrictedEndpointId;
  if (!allowed) {
    return { action: binding.action, hasResume: false, resume: null };
  }
  const resume = candidate.note
    ? {
        note: candidate.note,
        html: repairDeepReadSlotMath(candidate.html),
        restrictedEndpointId,
      }
    : null;
  return { action: binding.action, hasResume: true, resume };
}

function checkTemplateOutputs(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  records: TemplateNoteRecord[],
  markdown: boolean[],
  pending: ReturnType<typeof findResume>,
  noteInspectionCache?: Map<number, CachedNoteInspection>,
): TemplateOutputCheck[] {
  const descriptors = listTemplateOutputs(template);
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const noteCount = descriptors.filter(
    (d) => d.action.type === "writeNote",
  ).length;
  const availableNotes = noteCount
    ? records.filter((record) => {
        const { inspection, hasBody, incompleteDeepRead } =
          getCachedNoteInspection(record, noteInspectionCache);
        return (
          hasBody &&
          (inspection.category
            ? inspection.isComplete
            : !hasNoteTag(record.tags, INCOMPLETE_NOTE_TAG)) &&
          !incompleteDeepRead
        );
      })
    : [];
  let markdownIndex = 0;
  return descriptors.map(({ key, label, action, mapping }) => {
    let exists = false;
    let targetUnknown = false;
    switch (action.type) {
      case "writeNote": {
        targetUnknown = needsRuntimeContext(action.titleTemplate, context);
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
        targetUnknown = needsRuntimeContext(action.fileNameTemplate, context);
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
  hasResume = Boolean(resume),
) {
  const run = { shouldSkip: false, resume: null, matchedConditions: [] };
  if (forceOverwrite)
    return { ...run, reason: getString("template-run-force") };
  if (hasResume)
    return { ...run, resume, reason: getString("template-run-resume") };
  if (template.runStrategy === "always")
    return { ...run, reason: getString("template-run-always") };
  return null;
}

export function decideTemplateRun(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  records: TemplateNoteRecord[],
  markdown: boolean[],
  forceOverwrite = false,
  collectionCache?: Map<number, CollectionNode[]>,
  noteInspectionCache?: Map<number, CachedNoteInspection>,
): TemplateRunDecision {
  const pending = findResume(template, context, records);
  const resume = forceOverwrite ? null : pending?.resume || null;
  const hasResume = !forceOverwrite && Boolean(pending?.hasResume);
  const outputs = checkTemplateOutputs(
    template,
    item,
    context,
    records,
    markdown,
    pending,
    noteInspectionCache,
  );
  const complete =
    outputs.length > 0 && outputs.every((output) => output.exists);
  const decisionPending =
    outputs.some((output) => output.targetUnknown) &&
    outputs.every((output) => output.exists || output.targetUnknown);
  const result = {
    complete,
    outputs,
    resume,
    shouldSkip: false,
    matchedConditions: [],
  };
  const priority = priorityDecision(
    template,
    resume,
    forceOverwrite,
    hasResume,
  );
  if (priority) return { ...result, ...priority };
  if (template.runStrategy === "custom") {
    if (!template.skipRules.enabled)
      return { ...result, reason: getString("template-run-unmatched") };
    const md = outputs.filter((o) => o.type === "writeMarkdown");
    const evaluated = evaluateSkipRulesPure(
      template.skipRules,
      collectSkipContext(
        template.skipRules,
        item,
        {
          fields: {},
          extra: "",
          notes: records.filter((record) => {
            const tags =
              getTemplateIdentifiers(template).map(getTemplateNoteTag);
            const ids = getCachedNoteInspection(record, noteInspectionCache)
              .inspection.templateIds;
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
        },
        collectionCache,
      ),
    );
    return {
      ...result,
      ...evaluated,
      reason:
        evaluated.reason ||
        (evaluated.decisionPending
          ? undefined
          : getString("template-run-unmatched")),
    };
  }
  return {
    ...result,
    shouldSkip: complete,
    decisionPending,
    reason: decisionPending
      ? undefined
      : getString(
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
  notes?: TemplateNoteRecord[],
  collectionCache?: Map<number, CollectionNode[]>,
  options?: InspectTemplateRunOptions,
): Promise<TemplateRunDecision> {
  const records = needsNotes(template)
    ? (notes ?? (await listChildNoteRecords(item)))
    : [];
  const markdown = templateHasWriteMarkdownAction(template)
    ? await checkMarkdownOutputs(template, item, context, options?.markdown)
    : [];
  return decideTemplateRun(
    template,
    item,
    context,
    records,
    markdown,
    forceOverwrite,
    collectionCache,
    options?.noteInspectionCache,
  );
}

/** 实际运行时强制重跑和续跑无需探测输出文件。 */
export async function evaluateTemplateExecution(
  template: ProcessingTemplate,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  forceOverwrite = false,
  recoveryMode?: import("../taskQueueTypes").TaskRetryMode,
): Promise<
  Pick<
    TemplateRunDecision,
    "shouldSkip" | "resume" | "reason" | "matchedConditions"
  >
> {
  const isResumeFailed = recoveryMode === "resumeFailed";
  const records =
    (!forceOverwrite || isResumeFailed) && needsNotes(template)
      ? await listChildNoteRecords(item)
      : [];
  const pending =
    forceOverwrite && !isResumeFailed
      ? null
      : findResume(template, context, records);
  if (isResumeFailed) {
    return {
      shouldSkip: false,
      resume: pending?.resume || null,
      matchedConditions: [],
      reason: getString(
        pending?.resume ? "template-run-resume" : "template-run-resume-failed",
      ),
    };
  }
  const priority = priorityDecision(
    template,
    pending?.resume || null,
    forceOverwrite,
  );
  if (priority) return priority;
  const decision = await inspectTemplateRun(
    template,
    item,
    context,
    false,
    records,
  );
  // 队列和自动扫描需要在判断附件是否必需前确认可跳过的输出。
  if (!decision.decisionPending || context.runtimeInputsResolved)
    return decision;
  const { libraryAllTags, libraryAllCollections, existingNotes } =
    template.inputs;
  if (!libraryAllTags && !libraryAllCollections && !existingNotes?.enabled)
    return decision;
  const resolved = await buildTemplateContextSnapshot(template, item, {
    date: context.date,
  });
  return inspectTemplateRun(template, item, resolved, false, records);
}
