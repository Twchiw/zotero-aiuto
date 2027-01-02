import { type ChapterInfo } from "../../utils/prompts";
import type { LLMResponse } from "../llmproviders/types";
import { type LLMChatRequest, type LLMGenerateRequest } from "../llmService";
import type {
  CommittedActionRecord,
  TaskRetryMode,
  TaskRunRecoveryState,
} from "../taskQueueTypes";
import {
  type extractTemplatePlanMetadata,
  finalizeTemplateSlotNote,
} from "./templateNoteWriter";
import { buildCommittedActionRecord } from "./templateRecovery";
import { type LargeVarSource } from "./templateRenderer";
import type {
  ProcessingTemplate,
  TemplateActionResult,
  TemplateContextSnapshot,
  TemplateExecutionOptions,
  TemplateStep,
  TemplateStepResult,
  WriteNoteAction,
} from "./types";
import { executeActionList } from "./templateActionRunner";
import { type LoadedAttachmentPayload } from "./templateInput";
import { type SlotResumeNoteBinding } from "./templateStepSlots";

export interface ResolvedPrefixPlan {
  systemPrompt: string;
  staticPrefixBlocks?: string[];
  postDocumentPrefix?: string;
  outputLanguagePlacement: "system" | "postDocument";
  promptCacheKey: string;
  dynamicHeader: string;
  injectedLargeVars: Map<string, LargeVarSource>;
}

export function withDynamicHeader(header: string, prompt: string): string {
  if (!header) return prompt;
  if (!prompt) return header;
  return `${header}\n\n${prompt}`;
}

export interface StepExecutionState {
  lastResponse?: LLMResponse;
  activeResumeNote: Zotero.Item | null;
  activeResumeHtml: string;
  slotNoteFinalized: boolean;
  slotCreated?: boolean;
  runId?: string;
  recoveryMode?: TaskRetryMode;
  recovery?: TaskRunRecoveryState;
  slotScopeId?: string;
  slotActionIndex?: number;
  slotAction?: WriteNoteAction;
  parentItem?: Zotero.Item;
  onActionCommitted?: (
    action: TemplateActionResult,
    record?: CommittedActionRecord,
  ) => Promise<void>;
}

// 槽位笔记在模型调用前就已落盘：首次写入通知 onActionResult，并在后续增量更新及最终 finalize 时刷新 CommittedActionRecord。
export async function recordSlotWrite(
  state: StepExecutionState,
  options: TemplateExecutionOptions,
  created: boolean,
  slotOptions?: {
    slotPartial?: boolean;
    forceUpdate?: boolean;
    savedHtml?: string;
  },
) {
  if (!state.activeResumeNote) return;
  if (slotOptions?.savedHtml !== undefined) {
    state.activeResumeHtml = slotOptions.savedHtml;
  }
  const isFirstWrite = state.slotCreated === undefined;
  const shouldEmitCommit =
    isFirstWrite ||
    slotOptions?.forceUpdate === true ||
    slotOptions?.slotPartial === false;
  if (!shouldEmitCommit) return;

  if (isFirstWrite) {
    state.slotCreated = created;
  }
  const result: TemplateActionResult = {
    type: "writeNote",
    status: "completed",
    noteId: state.activeResumeNote.id,
    detail: "slot-resume-updated",
    slotCreated: state.slotCreated,
  };
  if (isFirstWrite) {
    options.onActionResult?.(result);
  }
  const latestHtml = slotOptions?.savedHtml ?? state.activeResumeHtml;
  const record =
    state.runId &&
    state.slotAction &&
    state.slotActionIndex !== undefined &&
    state.slotActionIndex >= 0 &&
    state.parentItem
      ? await buildCommittedActionRecord({
          runId: state.runId,
          scopeId: state.slotScopeId || "",
          actionIndex: state.slotActionIndex,
          action: state.slotAction,
          result,
          item: state.parentItem,
          slotPartial: slotOptions?.slotPartial ?? !state.slotNoteFinalized,
          noteHtmlOverride: latestHtml,
        })
      : undefined;
  if (state.onActionCommitted) {
    await state.onActionCommitted(result, record);
  } else {
    await options.onActionCommitted?.(result, record);
  }
}

export interface StepExecutionContext {
  readonly template: ProcessingTemplate;
  readonly parentItem: Zotero.Item;
  readonly contextSnapshot: TemplateContextSnapshot;
  readonly options: TemplateExecutionOptions;
  readonly step: TemplateStep;
  readonly stepIndex: number;
  readonly stepBaseProgress: number;
  readonly session: { readonly consumedPinnedEndpointId?: string };
  readonly slotResumeBinding: SlotResumeNoteBinding | null;
  readonly slotResumeAction: WriteNoteAction | null;
  readonly state: StepExecutionState;
  readonly stepResults: TemplateStepResult[];
  readonly mergedEntries: Array<{
    step: TemplateStep;
    content: string;
    sectionTitle?: string;
  }>;
  readonly slotManagedStepIds: Set<string>;
  readonly pendingSingleStepSlots: Array<{
    step: TemplateStep;
    slotId: string;
    title: string;
    output: string;
  }>;
  readonly recordResponse: (response: LLMResponse) => void;
  readonly isSlotResumeContentReady: (
    binding: SlotResumeNoteBinding | null,
  ) => boolean;
  readonly callModelGenerateIsolated: (
    buildRequest: () => LLMGenerateRequest,
  ) => Promise<LLMResponse>;
  // 端点切换会重建这两项，每次构造请求时都要从上下文重新读取。
  readonly prefixPlan: ResolvedPrefixPlan;
  readonly attachmentPayload: LoadedAttachmentPayload | null;
  readonly callModelChatIsolated: (
    buildRequest: () => LLMChatRequest,
  ) => Promise<LLMResponse>;
  readonly stepPlans: Record<string, ChapterInfo[]>;
  readonly existingPlanMeta: ReturnType<typeof extractTemplatePlanMetadata>;
  readonly onStepOutputReady?: (
    step: TemplateStep,
    output: string,
    sectionTitle?: string,
  ) => Promise<void>;
}

export async function runStepActions(
  ctx: StepExecutionContext,
  currentMerged: string,
  stepResponse: LLMResponse | undefined,
) {
  const {
    template,
    parentItem,
    step,
    contextSnapshot,
    options,
    slotResumeBinding,
    slotResumeAction,
    state,
    isSlotResumeContentReady,
  } = ctx;
  const shouldFinalizeStepOwnedSlot =
    Boolean(
      slotResumeBinding &&
      slotResumeAction &&
      state.activeResumeNote &&
      slotResumeBinding.ownerStepId === step.id &&
      step.actions?.includes(slotResumeAction),
    ) && isSlotResumeContentReady(slotResumeBinding);

  if (
    shouldFinalizeStepOwnedSlot &&
    !state.slotNoteFinalized &&
    slotResumeAction &&
    state.activeResumeNote
  ) {
    state.activeResumeHtml = await finalizeTemplateSlotNote({
      parentItem,
      templateId: template.id,
      note: state.activeResumeNote,
      noteTags: slotResumeAction.noteTags,
      response: stepResponse,
    });
    state.slotNoteFinalized = true;
    await recordSlotWrite(state, options, false, {
      slotPartial: false,
      forceUpdate: true,
      savedHtml: state.activeResumeHtml,
    });
  }

  return executeActionList({
    template,
    item: parentItem,
    actions: step.actions || [],
    contextSnapshot,
    step,
    stepOutputs: contextSnapshot.stepOutputs,
    mergedOutput: currentMerged,
    response: stepResponse,
    abortSignal: options.abortSignal,
    actionHandlers: options.actionHandlers,
    automatic: options.automatic,
    onActionResult: options.onActionResult,
    onActionCommitted: state.onActionCommitted || options.onActionCommitted,
    slotCreated: state.slotCreated,
    skipWriteNoteAction: shouldFinalizeStepOwnedSlot ? slotResumeAction : null,
    existingNoteOverride: state.activeResumeNote,
    existingNoteOverrideTarget: slotResumeAction,
    runId: state.runId,
    recoveryMode: state.recoveryMode,
    recovery: state.recovery,
    resolveRecoveryDrift: options.resolveRecoveryDrift,
  });
}
