import { getString } from "../../utils/locale";
import { throwIfAborted } from "../llmproviders/shared/requestAbort";
import type { LLMAbortSignal, LLMResponse } from "../llmproviders/types";
import {
  parseFieldsJsonObject,
  writeItemFieldMappings,
  writeItemFieldValue,
} from "./itemFieldService";
import {
  executeAddTagsAction,
  executeAssignCollectionsAction,
} from "./taxonomyActionExecutor";
import {
  getTemplateWriteMarkdownActions,
  writeTemplateMarkdown,
} from "./templateMarkdownWriter";
import { writeTemplateNote } from "./templateNoteWriter";
import {
  getTemplateWriteNoteActions,
  type ActionContentSource,
  type ProcessingTemplate,
  type TemplateAction,
  type TemplateActionHandlers,
  type TemplateActionResult,
  type TemplateContextSnapshot,
  type TemplateStep,
  type WriteNoteAction,
} from "./types";

function resolveActionContent(
  contentSource: ActionContentSource,
  stepId: string | undefined,
  mergedOutput: string,
  stepOutputs: Record<string, string>,
  fallbackStepName: string,
): string {
  if (contentSource === "merged") {
    return mergedOutput;
  }
  const targetStepId = stepId?.trim();
  if (!targetStepId || !(targetStepId in stepOutputs)) {
    throw new Error(
      getString("template-error-missing-content-source", {
        args: { step: fallbackStepName, stepId: targetStepId || "(empty)" },
      }),
    );
  }
  return stepOutputs[targetStepId];
}

export async function executeActionList(params: {
  template: ProcessingTemplate;
  item: Zotero.Item;
  actions: TemplateAction[];
  contextSnapshot: TemplateContextSnapshot;
  step?: TemplateStep;
  stepOutputs: Record<string, string>;
  mergedOutput: string;
  response?: LLMResponse;
  abortSignal?: LLMAbortSignal;
  actionHandlers?: TemplateActionHandlers;
  automatic?: boolean;
  onActionResult?: (action: TemplateActionResult) => void;
  onActionCommitted?: (action: TemplateActionResult) => Promise<void>;
  slotCreated?: boolean;
  skipWriteNoteAction?: WriteNoteAction | null;
  existingNoteOverride?: Zotero.Item | null;
  existingNoteOverrideTarget?: WriteNoteAction | null;
}): Promise<TemplateActionResult[]> {
  const results: TemplateActionResult[] = [];
  const checkpoint = async () => {
    const committed = results.at(-1);
    if (committed?.slotCreated !== undefined) return;
    if (committed) params.onActionResult?.(committed);
    if (committed?.status === "completed")
      await params.onActionCommitted?.(committed);
  };
  for (const action of params.actions) {
    await checkpoint();
    throwIfAborted(params.abortSignal);
    if (params.skipWriteNoteAction && action === params.skipWriteNoteAction) {
      results.push({
        type: "writeNote",
        status: "completed",
        noteId: params.existingNoteOverride?.id,
        detail: "slot-resume-updated",
        slotCreated: params.slotCreated,
      });
      continue;
    }

    if (action.type === "writeNote") {
      if (params.actionHandlers?.writeNote) {
        results.push(
          await params.actionHandlers.writeNote({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          }),
        );
        continue;
      }
      const content = resolveActionContent(
        action.contentSource,
        action.stepId ?? params.step?.id,
        params.mergedOutput,
        params.stepOutputs,
        params.step?.name || params.template.name,
      );
      const writeResult = await writeTemplateNote({
        item: params.item,
        templateId: params.template.id,
        action,
        context: params.contextSnapshot,
        markdown: content,
        protection: {
          automatic: params.automatic,
          abortSignal: params.abortSignal,
        },
        response: params.response,
        allowTagFallback:
          getTemplateWriteNoteActions(params.template).length === 1,
        existingNoteOverride:
          !params.existingNoteOverrideTarget ||
          action === params.existingNoteOverrideTarget
            ? params.existingNoteOverride
            : undefined,
      });
      results.push({
        type: "writeNote",
        status: "completed",
        noteId: writeResult.noteId,
        detail: writeResult.mode,
        data: writeResult,
      });
      continue;
    }

    if (action.type === "writeMarkdown") {
      if (params.actionHandlers?.writeMarkdown) {
        results.push(
          await params.actionHandlers.writeMarkdown({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          }),
        );
        continue;
      }
      const content = resolveActionContent(
        action.contentSource,
        action.stepId ?? params.step?.id,
        params.mergedOutput,
        params.stepOutputs,
        params.step?.name || params.template.name,
      );
      const attachmentMarkdownActionCount = getTemplateWriteMarkdownActions(
        params.template,
      ).filter(
        (act) =>
          act.type === "writeMarkdown" && act.destination === "attachment",
      ).length;
      const writeResult = await writeTemplateMarkdown({
        item: params.item,
        templateId: params.template.id,
        action,
        context: params.contextSnapshot,
        markdown: content,
        protection: {
          automatic: params.automatic,
          abortSignal: params.abortSignal,
        },
        allowTagFallback: attachmentMarkdownActionCount <= 1,
      });
      results.push({
        type: "writeMarkdown",
        status: "completed",
        detail: writeResult.mode,
        data: writeResult,
      });
      continue;
    }

    if (action.type === "writeField") {
      if (params.actionHandlers?.writeField) {
        results.push(
          await params.actionHandlers.writeField({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          }),
        );
        continue;
      }
      if (action.mode === "json") {
        const sourceStepId = (
          action.sourceStepId ||
          action.stepId ||
          params.step?.id ||
          ""
        ).trim();
        if (!sourceStepId || !(sourceStepId in params.stepOutputs)) {
          throw new Error(
            getString("template-error-missing-content-source", {
              args: {
                step: params.step?.name || params.template.name,
                stepId: sourceStepId || "(empty)",
              },
            }),
          );
        }
        const parsedObject = parseFieldsJsonObject(
          params.stepOutputs[sourceStepId],
        );
        const mappingResult = await writeItemFieldMappings(
          params.item,
          action.mappings || [],
          parsedObject,
        );
        results.push({
          type: "writeField",
          status:
            mappingResult.changed || mappingResult.unchanged.length > 0
              ? "completed"
              : "skipped",
          valueChanged: mappingResult.changed,
          detail: getString("template-fields-result-summary", {
            args: {
              written: mappingResult.written.length,
              unchanged: mappingResult.unchanged.length,
              skipped: mappingResult.skipped.length,
            },
          }),
          data: mappingResult,
        });
        continue;
      }
      const content = resolveActionContent(
        action.contentSource,
        action.stepId ?? params.step?.id,
        params.mergedOutput,
        params.stepOutputs,
        params.step?.name || params.template.name,
      );
      const fieldResult = await writeItemFieldValue(
        params.item,
        action.targetType,
        action.fieldName,
        content,
        action.writeMode,
      );
      results.push({
        type: "writeField",
        status: "completed",
        fieldName: action.fieldName,
        valueChanged: fieldResult.changed,
        data: fieldResult,
      });
      continue;
    }

    if (action.type === "addTags") {
      if (params.actionHandlers?.addTags) {
        results.push(
          await params.actionHandlers.addTags({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          }),
        );
      } else {
        results.push(
          await executeAddTagsAction(
            action,
            params.item,
            params.stepOutputs,
            params.contextSnapshot,
          ),
        );
      }
      continue;
    }

    if (action.type === "assignCollections") {
      if (params.actionHandlers?.assignCollections) {
        results.push(
          await params.actionHandlers.assignCollections({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          }),
        );
      } else {
        results.push(
          await executeAssignCollectionsAction(
            action,
            params.item,
            params.stepOutputs,
            params.contextSnapshot,
          ),
        );
      }
    }
  }
  await checkpoint();
  return results;
}
