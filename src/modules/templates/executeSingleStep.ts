import { getString } from "../../utils/locale";
import { isDeepReadSlotDone } from "../deepReadEngine";
import { isAbortError } from "../llmproviders/shared/requestAbort";
import type { LLMResponse } from "../llmproviders/types";
import {
  appendTemplateSlotsToNoteHtml,
  extractTemplatePlanMetadata,
  fillDeepReadSlot,
  markDeepReadSlotRunning,
  resetRunningDeepReadSlots,
  updateTemplateSlotNote,
  upsertTemplatePlanMetadataComment,
} from "./templateNoteWriter";
import {
  assembleMergedOutput,
  buildStepSectionTitle,
  renderTemplateStringWithDedup,
} from "./templateRenderer";
import type { ProcessingTemplate, TemplateStep } from "./types";
import { buildContentInput } from "./templateInput";
import {
  isStepManagedBySlotResume,
  extractSlotInnerMarkdown,
  resolveSingleStepSlotId,
} from "./templateStepSlots";
import {
  type StepExecutionContext,
  withDynamicHeader,
  runStepActions,
  recordSlotWrite,
} from "./templateStepExecution";

function isPureStructuredJsonStep(
  template: ProcessingTemplate,
  step: TemplateStep,
  stepIndex: number,
): boolean {
  const stepOwnedActions = template.steps.flatMap((owner) =>
    (owner.actions || []).map((action) => ({ ownerStepId: owner.id, action })),
  );
  const finalActions = (template.finalActions || []).map((action) => ({
    ownerStepId: undefined as string | undefined,
    action,
  }));
  const allActions = [...stepOwnedActions, ...finalActions];

  const consumedByStructuredJson = allActions.some(
    ({ ownerStepId, action }) => {
      if (action.type === "addTags" || action.type === "assignCollections") {
        return action.sourceStepId === step.id;
      }
      if (action.type === "writeField" && action.mode === "json") {
        return (
          (action.sourceStepId || action.stepId || ownerStepId) === step.id
        );
      }
      return false;
    },
  );
  if (!consumedByStructuredJson) return false;

  const consumedByTextOutput = allActions.some(({ ownerStepId, action }) => {
    if (
      action.type !== "writeNote" &&
      action.type !== "writeMarkdown" &&
      !(action.type === "writeField" && action.mode !== "json")
    ) {
      return false;
    }
    if (action.contentSource === "merged") {
      return step.includeInMergedOutput;
    }
    return (action.stepId || ownerStepId) === step.id;
  });
  if (consumedByTextOutput) return false;

  const laterSteps = template.steps.slice(stepIndex + 1);
  const referencedLater = laterSteps.some((later) => {
    const sources = [
      later.promptTemplate,
      later.sectionTitleTemplate || "",
      later.chapterConfig?.planningPreference || "",
      later.chapterConfig?.chapterTitleTemplate || "",
    ];
    return sources.some(
      (tpl) =>
        tpl.includes(`steps.${step.id}.output`) ||
        (later === template.steps[stepIndex + 1] &&
          tpl.includes("previousOutput")),
    );
  });

  return !referencedLater;
}

export async function executeSingleStep(
  ctx: StepExecutionContext,
): Promise<void> {
  const {
    template,
    parentItem,
    contextSnapshot,
    options,
    session,
    slotResumeBinding,
    state,
    stepResults,
    mergedEntries,
    slotManagedStepIds,
    pendingSingleStepSlots,
    recordResponse,
    step,
    stepIndex,
    stepBaseProgress,
    callModelGenerateIsolated,
  } = ctx;
  const renderedSectionTitle = buildStepSectionTitle(step, contextSnapshot);
  const singleSlotTitle =
    renderedSectionTitle.replace(/^#+\s*/, "").trim() || step.name;
  const managedBySlot = isStepManagedBySlotResume(step, slotResumeBinding);
  const singleSlotId = managedBySlot
    ? resolveSingleStepSlotId(step.id, state.activeResumeHtml)
    : "";

  if (
    managedBySlot &&
    state.activeResumeNote &&
    state.activeResumeHtml &&
    isDeepReadSlotDone(state.activeResumeHtml, singleSlotId)
  ) {
    const resumedOutput = extractSlotInnerMarkdown(
      state.activeResumeHtml,
      singleSlotId,
    );
    slotManagedStepIds.add(step.id);
    contextSnapshot.stepOutputs[step.id] = resumedOutput;
    contextSnapshot.previousOutput = resumedOutput;
    mergedEntries.push({
      step,
      content: resumedOutput,
      sectionTitle: renderedSectionTitle || undefined,
    });
    const currentMerged = assembleMergedOutput(mergedEntries);
    contextSnapshot.mergedOutput = currentMerged;
    await ctx.onStepOutputReady?.(
      step,
      resumedOutput,
      renderedSectionTitle || undefined,
    );
    const stepActionResults = await runStepActions(
      ctx,
      currentMerged,
      state.lastResponse,
    );
    stepResults.push({
      stepId: step.id,
      stepName: step.name,
      mode: step.mode,
      output: resumedOutput,
      sectionTitle: renderedSectionTitle || undefined,
      includedInMergedOutput: step.includeInMergedOutput,
      actionResults: stepActionResults,
    });
    return;
  }

  options.onProgress?.({
    stage: "step",
    progress: stepBaseProgress,
    message: getString("template-progress-step", {
      args: { step: step.name },
    }),
    stepId: step.id,
    stepName: step.name,
  });

  if (managedBySlot && state.activeResumeNote) {
    state.activeResumeHtml = await updateTemplateSlotNote({
      onSaved: (savedHtml) =>
        recordSlotWrite(state, options, false, {
          slotPartial: true,
          forceUpdate: true,
          savedHtml,
        }),
      parentItem,
      templateId: template.id,
      note: state.activeResumeNote,
      updater: (html) => {
        const withSlot = appendTemplateSlotsToNoteHtml(html, [
          { id: singleSlotId, title: singleSlotTitle, headingLevel: 2 },
        ]);
        return markDeepReadSlotRunning(
          withSlot,
          singleSlotId,
          singleSlotTitle,
          2,
        );
      },
    });
  }

  let response: LLMResponse;
  let outputText: string;
  try {
    response = await callModelGenerateIsolated(() => ({
      task: "custom",
      skipOutputLanguage: isPureStructuredJsonStep(template, step, stepIndex),
      outputLanguage: template.outputLanguage,
      prompt: withDynamicHeader(
        ctx.prefixPlan.dynamicHeader,
        renderTemplateStringWithDedup(
          step.promptTemplate,
          contextSnapshot,
          undefined,
          ctx.prefixPlan.injectedLargeVars,
        ),
      ),
      content: buildContentInput(ctx.attachmentPayload),
      generation: {
        ...template.generationOverrides,
        systemPrompt: ctx.prefixPlan.systemPrompt,
        ...(ctx.prefixPlan.staticPrefixBlocks
          ? { staticPrefixBlocks: ctx.prefixPlan.staticPrefixBlocks }
          : {}),
        ...(ctx.prefixPlan.postDocumentPrefix
          ? { postDocumentPrefix: ctx.prefixPlan.postDocumentPrefix }
          : {}),
        outputLanguagePlacement: ctx.prefixPlan.outputLanguagePlacement,
        promptCacheKey: ctx.prefixPlan.promptCacheKey,
      },
      transport: { abortSignal: options.abortSignal },
      onProgress: (chunk) => options.onStreamChunk?.(chunk, step.id),
    }));
    recordResponse(response);
    state.lastResponse = response;
    outputText = response.text.trim();

    if (managedBySlot && state.activeResumeNote) {
      state.activeResumeHtml = await updateTemplateSlotNote({
        onSaved: (savedHtml) =>
          recordSlotWrite(state, options, false, {
            slotPartial: true,
            forceUpdate: true,
            savedHtml,
          }),
        parentItem,
        templateId: template.id,
        note: state.activeResumeNote,
        updater: (html) => {
          const filled = fillDeepReadSlot(
            html,
            singleSlotId,
            outputText,
            singleSlotTitle,
            "done",
            2,
          );
          if (session.consumedPinnedEndpointId) {
            const currentMeta = extractTemplatePlanMetadata(filled);
            if (
              currentMeta &&
              currentMeta.restrictedEndpointId !==
                session.consumedPinnedEndpointId
            ) {
              return upsertTemplatePlanMetadataComment(filled, {
                ...currentMeta,
                restrictedEndpointId: session.consumedPinnedEndpointId,
              });
            }
          }
          return filled;
        },
      });
      slotManagedStepIds.add(step.id);
    } else if (managedBySlot) {
      pendingSingleStepSlots.push({
        step,
        slotId: singleSlotId,
        title: singleSlotTitle,
        output: outputText,
      });
    }
  } catch (error) {
    if (managedBySlot && state.activeResumeNote) {
      if (isAbortError(error, options.abortSignal)) {
        try {
          state.activeResumeHtml = await updateTemplateSlotNote({
            onSaved: (savedHtml) =>
              recordSlotWrite(state, options, false, {
                slotPartial: true,
                forceUpdate: true,
                savedHtml,
              }),
            parentItem,
            templateId: template.id,
            note: state.activeResumeNote,
            updater: (html) => resetRunningDeepReadSlots(html),
          });
        } catch {
          // 保持原始中止错误。
        }
      } else {
        const message = error instanceof Error ? error.message : String(error);
        try {
          state.activeResumeHtml = await updateTemplateSlotNote({
            onSaved: (savedHtml) =>
              recordSlotWrite(state, options, false, {
                slotPartial: true,
                forceUpdate: true,
                savedHtml,
              }),
            parentItem,
            templateId: template.id,
            note: state.activeResumeNote,
            updater: (html) =>
              fillDeepReadSlot(
                html,
                singleSlotId,
                message,
                singleSlotTitle,
                "error",
                2,
              ),
          });
        } catch {
          try {
            state.activeResumeHtml = await updateTemplateSlotNote({
              onSaved: (savedHtml) =>
                recordSlotWrite(state, options, false, {
                  slotPartial: true,
                  forceUpdate: true,
                  savedHtml,
                }),
              parentItem,
              templateId: template.id,
              note: state.activeResumeNote,
              updater: (html) => resetRunningDeepReadSlots(html),
            });
          } catch {
            // 保持原始错误。
          }
        }
      }
    }
    throw error;
  }

  contextSnapshot.stepOutputs[step.id] = outputText;
  contextSnapshot.previousOutput = outputText;
  mergedEntries.push({
    step,
    content: outputText,
    sectionTitle: renderedSectionTitle || undefined,
  });

  const currentMerged = assembleMergedOutput(mergedEntries);
  contextSnapshot.mergedOutput = currentMerged;
  await ctx.onStepOutputReady?.(
    step,
    outputText,
    renderedSectionTitle || undefined,
  );

  const stepActionResults = await runStepActions(ctx, currentMerged, response);

  stepResults.push({
    stepId: step.id,
    stepName: step.name,
    mode: step.mode,
    output: outputText,
    sectionTitle: renderedSectionTitle || undefined,
    includedInMergedOutput: step.includeInMergedOutput,
    actionResults: stepActionResults,
    response,
  });
}
