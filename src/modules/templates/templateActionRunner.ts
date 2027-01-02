import { getString } from "../../utils/locale";
import {
  LLMRequestAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import type { LLMAbortSignal, LLMResponse } from "../llmproviders/types";
import type {
  CommittedActionRecord,
  CommittedFieldEntry,
  TaskRetryMode,
  TaskRunRecoveryState,
} from "../taskQueueTypes";
import {
  parseFieldsJsonObject,
  readItemFieldValue,
  writeItemFieldMappings,
  writeItemFieldValue,
} from "./itemFieldService";
import {
  resolveRecoveryTargetDrift,
  type RecoveryDriftResolver,
} from "./recoveryDiffSheet";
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
  buildCommittedActionRecord,
  buildTemplateActionKey,
  makeWrittenPreview,
  sha256Hex,
  verifyCommittedActionTarget,
} from "./templateRecovery";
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

function buildResumedSkippedResult(
  action: TemplateAction,
  record: CommittedActionRecord,
  detail: string,
): TemplateActionResult {
  const result: TemplateActionResult = {
    type: action.type,
    status: "completed",
    resumedFromRecovery: true,
    detail,
  };
  if (record.target?.kind === "note" && record.target.noteId) {
    result.noteId = record.target.noteId;
  } else if (
    record.target?.kind === "field" &&
    record.target.mode === "text" &&
    record.target.fields[0]
  ) {
    result.fieldName = record.target.fields[0].resolvedFieldName;
  }
  return result;
}

async function resolveCommittedFieldsForJsonRewrite(
  item: Zotero.Item,
  record: CommittedActionRecord,
): Promise<Map<string, CommittedFieldEntry>> {
  const unchangedMap = new Map<string, CommittedFieldEntry>();
  if (record.target?.kind !== "field") return unchangedMap;
  for (const entry of record.target.fields) {
    const key = (entry.jsonKey || "").trim().toLowerCase();
    if (!key) continue;
    const current = readItemFieldValue(
      item,
      entry.targetType,
      entry.resolvedFieldName || entry.fieldName,
    );
    if ((await sha256Hex(current)) === entry.valueFingerprint) {
      unchangedMap.set(key, entry);
    }
  }
  return unchangedMap;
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
  onActionCommitted?: (
    action: TemplateActionResult,
    record?: CommittedActionRecord,
  ) => Promise<void>;
  slotCreated?: boolean;
  skipWriteNoteAction?: WriteNoteAction | null;
  existingNoteOverride?: Zotero.Item | null;
  existingNoteOverrideTarget?: WriteNoteAction | null;
  runId?: string;
  recoveryMode?: TaskRetryMode;
  recovery?: TaskRunRecoveryState;
  resolveRecoveryDrift?: RecoveryDriftResolver;
}): Promise<TemplateActionResult[]> {
  const results: TemplateActionResult[] = [];
  const scopeId = params.step?.id || "";
  const isResumeFailed = params.recoveryMode === "resumeFailed";
  const driftResolver =
    params.resolveRecoveryDrift || resolveRecoveryTargetDrift;

  const commitImmediately = async (
    actionIndex: number,
    action: TemplateAction,
    actionResult: TemplateActionResult,
    commitOptions?: {
      existingFieldEntries?: CommittedFieldEntry[];
      slotPartial?: boolean;
    },
  ): Promise<void> => {
    results.push(actionResult);
    if (actionResult.slotCreated !== undefined) return;
    params.onActionResult?.(actionResult);
    if (actionResult.status === "completed") {
      const record = params.runId
        ? await buildCommittedActionRecord({
            runId: params.runId,
            scopeId,
            actionIndex,
            action,
            result: actionResult,
            item: params.item,
            existingFieldEntries: commitOptions?.existingFieldEntries,
            ...(commitOptions?.slotPartial !== undefined
              ? { slotPartial: commitOptions.slotPartial }
              : {}),
          })
        : undefined;
      await params.onActionCommitted?.(actionResult, record);
    }
  };

  for (
    let actionIndex = 0;
    actionIndex < params.actions.length;
    actionIndex++
  ) {
    const action = params.actions[actionIndex];
    const actionKey = buildTemplateActionKey(scopeId, actionIndex, action);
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

    let overrideCreateNew = false;
    let bypassConflictCheck = false;
    let rewriteRecord: CommittedActionRecord | undefined;
    let jsonCommittedFields: Map<string, CommittedFieldEntry> | undefined;
    let existingFieldEntries: CommittedFieldEntry[] | undefined;

    if (isResumeFailed && params.recovery?.committedActions?.length) {
      const existingRecord = params.recovery.committedActions.find(
        (entry) =>
          entry.actionKey === actionKey && entry.status === "completed",
      );
      if (existingRecord) {
        const isPartialJsonField =
          action.type === "writeField" &&
          action.mode === "json" &&
          (existingRecord.slotPartial === true ||
            params.recovery.failedActionKey === actionKey);

        if (isPartialJsonField && existingRecord.target?.kind === "field") {
          existingFieldEntries = existingRecord.target.fields;
          jsonCommittedFields = new Map();
          for (const entry of existingRecord.target.fields) {
            const key = (entry.jsonKey || "").trim().toLowerCase();
            if (key) jsonCommittedFields.set(key, entry);
          }
        } else if (!existingRecord.slotPartial) {
          const verification = await verifyCommittedActionTarget(
            existingRecord,
            params.item,
          );
          if (
            verification.status === "unchanged" ||
            verification.status === "unverifiable"
          ) {
            results.push(
              buildResumedSkippedResult(
                action,
                existingRecord,
                "resumed-from-recovery",
              ),
            );
            continue;
          }
          const choice = await driftResolver({
            targetLabel: verification.targetLabel,
            actionType: existingRecord.actionType,
            writeMode: existingRecord.writeMode,
            status: verification.status,
            writtenPreview: verification.writtenPreview,
            currentContent: verification.currentContent,
            canCreateCopy: verification.canCreateCopy,
            automatic: params.automatic,
            abortSignal: params.abortSignal,
          });
          if (choice === "cancel") {
            throw new LLMRequestAbortError(
              getString("recovery-drift-cancelled"),
            );
          }
          if (choice === "skip") {
            results.push(
              buildResumedSkippedResult(
                action,
                existingRecord,
                "recovery-preserved-skip",
              ),
            );
            continue;
          }
          if (choice === "copy" && verification.canCreateCopy) {
            overrideCreateNew = true;
          } else if (choice === "rewrite") {
            bypassConflictCheck = true;
            rewriteRecord = existingRecord;
            if (
              action.type === "writeField" &&
              action.mode === "json" &&
              existingRecord.target?.kind === "field"
            ) {
              existingFieldEntries = existingRecord.target.fields;
              jsonCommittedFields = await resolveCommittedFieldsForJsonRewrite(
                params.item,
                existingRecord,
              );
            }
          }
        }
      }
    }

    try {
      if (action.type === "writeNote") {
        const effectiveAction: WriteNoteAction = overrideCreateNew
          ? { ...action, writeMode: "createNew" }
          : action;
        if (params.actionHandlers?.writeNote) {
          const res = await params.actionHandlers.writeNote({
            template: params.template,
            item: params.item,
            action: effectiveAction,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          });
          await commitImmediately(actionIndex, action, res);
          continue;
        }
        const content = resolveActionContent(
          effectiveAction.contentSource,
          effectiveAction.stepId ?? params.step?.id,
          params.mergedOutput,
          params.stepOutputs,
          params.step?.name || params.template.name,
        );
        let noteOverride: Zotero.Item | null | undefined =
          !params.existingNoteOverrideTarget ||
          action === params.existingNoteOverrideTarget
            ? params.existingNoteOverride
            : undefined;
        if (overrideCreateNew) {
          noteOverride = undefined;
        } else if (
          bypassConflictCheck &&
          rewriteRecord?.target?.kind === "note" &&
          rewriteRecord.target.noteId &&
          typeof Zotero?.Items?.getAsync === "function"
        ) {
          const targetNote = await Zotero.Items.getAsync(
            rewriteRecord.target.noteId,
          );
          if (
            targetNote &&
            !targetNote.deleted &&
            targetNote.parentID === params.item.id
          ) {
            noteOverride = targetNote;
          }
        }
        const writeResult = await writeTemplateNote({
          item: params.item,
          templateId: params.template.id,
          action: effectiveAction,
          context: params.contextSnapshot,
          markdown: content,
          protection: {
            automatic: params.automatic,
            abortSignal: params.abortSignal,
            ...(bypassConflictCheck ? { bypassConflictCheck: true } : {}),
          },
          response: params.response,
          allowTagFallback:
            getTemplateWriteNoteActions(params.template).length === 1,
          existingNoteOverride: noteOverride,
        });
        await commitImmediately(actionIndex, action, {
          type: "writeNote",
          status: "completed",
          noteId: writeResult.noteId,
          detail: writeResult.mode,
          data: writeResult,
        });
        continue;
      }

      if (action.type === "writeMarkdown") {
        const effectiveAction = overrideCreateNew
          ? { ...action, writeMode: "createNew" as const }
          : action;
        if (params.actionHandlers?.writeMarkdown) {
          const res = await params.actionHandlers.writeMarkdown({
            template: params.template,
            item: params.item,
            action: effectiveAction,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          });
          await commitImmediately(actionIndex, action, res);
          continue;
        }
        const content = resolveActionContent(
          effectiveAction.contentSource,
          effectiveAction.stepId ?? params.step?.id,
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
        const targetPathOverride =
          !overrideCreateNew &&
          bypassConflictCheck &&
          rewriteRecord?.target?.kind === "markdown" &&
          rewriteRecord.target.destination === "localFolder"
            ? rewriteRecord.target.targetPath
            : undefined;
        const existingAttachmentIdOverride =
          !overrideCreateNew &&
          bypassConflictCheck &&
          rewriteRecord?.target?.kind === "markdown" &&
          rewriteRecord.target.destination === "attachment"
            ? rewriteRecord.target.attachmentId
            : undefined;
        const writeResult = await writeTemplateMarkdown({
          item: params.item,
          templateId: params.template.id,
          action: effectiveAction,
          context: params.contextSnapshot,
          markdown: content,
          protection: {
            automatic: params.automatic,
            abortSignal: params.abortSignal,
            ...(bypassConflictCheck ? { bypassConflictCheck: true } : {}),
          },
          allowTagFallback: attachmentMarkdownActionCount <= 1,
          ...(targetPathOverride ? { targetPathOverride } : {}),
          ...(existingAttachmentIdOverride
            ? { existingAttachmentIdOverride }
            : {}),
        });
        await commitImmediately(actionIndex, action, {
          type: "writeMarkdown",
          status: "completed",
          detail: writeResult.mode,
          data: writeResult,
        });
        continue;
      }

      if (action.type === "writeField") {
        if (params.actionHandlers?.writeField) {
          const res = await params.actionHandlers.writeField({
            template: params.template,
            item: params.item,
            action,
            contextSnapshot: params.contextSnapshot,
            step: params.step,
            stepOutputs: params.stepOutputs,
            mergedOutput: params.mergedOutput,
            response: params.response,
            abortSignal: params.abortSignal,
          });
          await commitImmediately(actionIndex, action, res, {
            existingFieldEntries,
          });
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
          const driftedJsonKeys = new Set<string>();
          if (bypassConflictCheck && rewriteRecord?.target?.kind === "field") {
            for (const entry of rewriteRecord.target.fields) {
              const key = (entry.jsonKey || "").trim().toLowerCase();
              if (key && !jsonCommittedFields?.has(key)) {
                driftedJsonKeys.add(key);
              }
            }
          }
          const effectiveMappings = (action.mappings || []).map((mapping) => {
            const key = String(mapping.jsonKey || "")
              .trim()
              .toLowerCase();
            if (driftedJsonKeys.has(key) && mapping.writeMode === "fillEmpty") {
              return { ...mapping, writeMode: "overwrite" as const };
            }
            return mapping;
          });
          const mappingResult = await writeItemFieldMappings(
            params.item,
            effectiveMappings,
            parsedObject,
            jsonCommittedFields
              ? {
                  committedFields: jsonCommittedFields,
                  hashValue: sha256Hex,
                  onCommittedFieldDrift: async (entry, currentValue) => {
                    const targetName =
                      entry.targetType === "extraKey"
                        ? `Extra.${entry.resolvedFieldName || entry.fieldName}`
                        : entry.resolvedFieldName || entry.fieldName;
                    const choice = await driftResolver({
                      targetLabel: `${getString("task-output-writeField")} · ${entry.jsonKey ? `${entry.jsonKey} → ` : ""}${targetName}`,
                      actionType: "writeField",
                      writeMode: entry.writeMode,
                      status:
                        !currentValue.trim() && entry.writtenPreview?.trim()
                          ? "deleted"
                          : "modified",
                      writtenPreview: entry.writtenPreview || "",
                      currentContent: makeWrittenPreview(currentValue),
                      canCreateCopy: false,
                      automatic: params.automatic,
                      abortSignal: params.abortSignal,
                    });
                    if (choice === "cancel") {
                      throw new LLMRequestAbortError(
                        getString("recovery-drift-cancelled"),
                      );
                    }
                    return choice === "rewrite" ? "rewrite" : "skip";
                  },
                }
              : undefined,
          );
          const hasCompletedMappings =
            mappingResult.changed || mappingResult.unchanged.length > 0;
          const isPartialJsonCommit =
            hasCompletedMappings && mappingResult.skipped.length > 0;
          await commitImmediately(
            actionIndex,
            action,
            {
              type: "writeField",
              status: hasCompletedMappings ? "completed" : "skipped",
              valueChanged: mappingResult.changed,
              detail: getString("template-fields-result-summary", {
                args: {
                  written: mappingResult.written.length,
                  unchanged: mappingResult.unchanged.length,
                  skipped: mappingResult.skipped.length,
                },
              }),
              data: mappingResult,
            },
            {
              existingFieldEntries,
              slotPartial: isPartialJsonCommit,
            },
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
        const effectiveWriteMode =
          bypassConflictCheck && action.writeMode === "fillEmpty"
            ? "overwrite"
            : action.writeMode;
        const fieldResult = await writeItemFieldValue(
          params.item,
          action.targetType,
          action.fieldName,
          content,
          effectiveWriteMode,
        );
        await commitImmediately(actionIndex, action, {
          type: "writeField",
          status: "completed",
          fieldName: fieldResult.resolvedFieldName || action.fieldName,
          valueChanged: fieldResult.changed,
          data: fieldResult,
        });
        continue;
      }

      if (action.type === "addTags") {
        const res = params.actionHandlers?.addTags
          ? await params.actionHandlers.addTags({
              template: params.template,
              item: params.item,
              action,
              contextSnapshot: params.contextSnapshot,
              step: params.step,
              stepOutputs: params.stepOutputs,
              mergedOutput: params.mergedOutput,
              response: params.response,
              abortSignal: params.abortSignal,
            })
          : await executeAddTagsAction(
              action,
              params.item,
              params.stepOutputs,
              params.contextSnapshot,
            );
        await commitImmediately(actionIndex, action, res);
        continue;
      }

      if (action.type === "assignCollections") {
        const res = params.actionHandlers?.assignCollections
          ? await params.actionHandlers.assignCollections({
              template: params.template,
              item: params.item,
              action,
              contextSnapshot: params.contextSnapshot,
              step: params.step,
              stepOutputs: params.stepOutputs,
              mergedOutput: params.mergedOutput,
              response: params.response,
              abortSignal: params.abortSignal,
            })
          : await executeAssignCollectionsAction(
              action,
              params.item,
              params.stepOutputs,
              params.contextSnapshot,
            );
        await commitImmediately(actionIndex, action, res);
      }
    } catch (error) {
      if (error && typeof error === "object") {
        (error as { failedActionKey?: string }).failedActionKey ??= actionKey;
      }
      throw error;
    }
  }
  return results;
}
