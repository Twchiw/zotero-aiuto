import { type ChapterInfo } from "../../utils/prompts";
import type { LLMResponse } from "../llmproviders/types";
import { type LLMChatRequest, type LLMGenerateRequest } from "../llmService";
import {
  type extractTemplatePlanMetadata,
  finalizeTemplateSlotNote,
} from "./templateNoteWriter";
import { type LargeVarSource } from "./templateRenderer";
import type {
  ProcessingTemplate,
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
}

// 槽位笔记在模型调用前就已落盘，每轮执行只记录首次写入。
export async function recordSlotWrite(
  state: StepExecutionState,
  options: TemplateExecutionOptions,
  created: boolean,
) {
  if (state.slotCreated !== undefined || !state.activeResumeNote) return;
  state.slotCreated = created;
  const result = {
    type: "writeNote",
    status: "completed",
    noteId: state.activeResumeNote.id,
    detail: "slot-resume-updated",
    slotCreated: created,
  } as const;
  options.onActionResult?.(result);
  await options.onActionCommitted?.(result);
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
    await recordSlotWrite(state, options, false);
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
    onActionCommitted: options.onActionCommitted,
    slotCreated: state.slotCreated,
    skipWriteNoteAction: shouldFinalizeStepOwnedSlot ? slotResumeAction : null,
    existingNoteOverride: state.activeResumeNote,
    existingNoteOverrideTarget: slotResumeAction,
  });
}
