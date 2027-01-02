/**
 * 统一多模板执行引擎。
 *
 * 职责：
 * - 按需采集输入源（未勾选 attachmentFulltext 时不读取 PDF/附件，无附件条目可直接执行）
 * - 跳过规则评估与逐章 zab:slot 断点续跑优先
 * - 模板级模型端点绑定（固定 endpointId 或走全局路由 + Prompt Cache 会话端点固定）
 * - 步骤流水线（single / chapter_loop / 多轮引用前步 / 合并输出）
 * - 可插拔动作执行器注册表（内置 writeNote / writeField / addTags / assignCollections，支持外部覆写）
 */

import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import { getGlobalSystemPrompt, type ChapterInfo } from "../../utils/prompts";
import { AiNoteService } from "../aiNoteService";
import { type ResolvedAnalyzableContent } from "../contentExtractor";
import { type LLMPdfProcessMode } from "../llmEndpointManager";
import {
  computeCacheHitRate,
  mergeLlmUsage,
} from "../llmproviders/shared/multimodal";
import {
  isAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import type { LLMResponse, LLMUsage } from "../llmproviders/types";
import LLMService, {
  type LLMChatRequest,
  type LLMGenerateRequest,
} from "../llmService";
import { getConfiguredMineruMaxImages } from "../mineruImageProcessor";
import { getConfiguredMaxTextChars } from "../pdfExtractor";
import { isStructuredOutputUnsupportedError } from "./chapterPlanner";
import { evaluateTemplateExecution } from "./templateRunPolicy";
import {
  extractTemplatePlanMetadata,
  finalizeTemplateSlotNote,
} from "./templateNoteWriter";
import {
  assembleMergedOutput,
  buildItemMetadataBlock,
  buildItemMetadataDeltaBlockWithMeta,
  buildLibraryContextBlock,
  type LargeVarSource,
} from "./templateRenderer";
import type {
  ProcessingTemplate,
  TemplateContextSnapshot,
  TemplateExecutionOptions,
  TemplateExecutionResult,
  TemplateInputs,
  TemplatePipelineSharedContext,
  TemplateStepResult,
  TemplateUsageSummary,
} from "./types";
import { executeActionList } from "./templateActionRunner";
import {
  buildTemplateContextSnapshot,
  collectCollectionFilter,
  collectExcludeTagPrefixes,
  normalizeCollectionFilterKey,
  normalizeTagPrefixesKey,
} from "./templateContext";
import {
  buildLoadedAttachmentPayload,
  extractRawAttachmentContent,
  isLoadedAttachmentPayload,
  isResolvedRawAttachment,
  type LoadedAttachmentPayload,
} from "./templateInput";
import type {
  CommittedActionRecord,
  TaskRunRecoveryState,
} from "../taskQueueTypes";
import {
  cloneRecoveryState,
  computeTemplateInputVersion,
  generateRunId,
  RunCheckpointStore,
  type RunCheckpointData,
} from "./templateRecovery";
import {
  findSlotResumeNoteBinding,
  isStepManagedBySlotResume,
  resolveSingleStepSlotId,
  type SlotResumeNoteBinding,
} from "./templateStepSlots";
import { isDeepReadSlotDone } from "../deepReadEngine";
import {
  type StepExecutionContext,
  type StepExecutionState,
  recordSlotWrite,
  runStepActions,
  type ResolvedPrefixPlan,
} from "./templateStepExecution";
import { executeSingleStep } from "./executeSingleStep";
import { executeChapterLoopStep } from "./executeChapterLoopStep";

export {
  buildTemplateContextSnapshot,
  collectCollectionFilter,
  collectExcludeTagPrefixes,
  resolveSharedLibraryFilterPolicy,
} from "./templateContext";

export { extractSlotInnerMarkdown } from "./templateStepSlots";
function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function clampCacheKey(key: string): string {
  if (key.length <= 64) return key;
  const suffix = fnv1aHex(key);
  return `${key.slice(0, 55)}:${suffix}`;
}

function resolveLibraryInjectedVarsFromBlock(block: string): Set<string> {
  const vars = new Set<string>();
  if (!block) return vars;
  if (block.includes("文库现有标签：")) vars.add("allTags");
  if (block.includes("文库现有合集路径：")) vars.add("allCollections");
  return vars;
}

function areTemplateInputsEqual(a: TemplateInputs, b: TemplateInputs): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function templateReferencesExistingNotes(
  template: ProcessingTemplate,
): boolean {
  return template.steps.some((step) =>
    /\{\{\s*existingNotes\s*\}\}/.test(step.promptTemplate || ""),
  );
}

function buildPrefixPlan(params: {
  template: ProcessingTemplate;
  parentItem: Zotero.Item;
  contextSnapshot: TemplateContextSnapshot;
  baseItemSnapshot?: TemplateContextSnapshot;
  pipelineContext?: TemplatePipelineSharedContext;
  attachmentPayload: LoadedAttachmentPayload | null;
  effectivePdfMode: LLMPdfProcessMode;
}): ResolvedPrefixPlan {
  const {
    template,
    parentItem,
    contextSnapshot,
    pipelineContext,
    attachmentPayload,
    effectivePdfMode,
  } = params;
  const globalSystem = getGlobalSystemPrompt();
  const tplSystem = template.systemPrompt?.trim() || "";
  const mode = template.systemPromptMode || "inherit";
  const hasOverride = mode === "override" && Boolean(tplSystem);
  const hasAppend = mode === "append" && Boolean(tplSystem);
  const baseSnap = params.baseItemSnapshot || contextSnapshot;

  // 模式 A：全文模式 / 含全文同端点流水线
  if (attachmentPayload) {
    const systemPrompt = hasOverride ? tplSystem : globalSystem;
    const systemOverrideSig = hasOverride ? fnv1aHex(tplSystem) : "global";
    const metaInputs = pipelineContext?.sharedInputs || template.inputs;
    const metaBlock = buildItemMetadataBlock(baseSnap, metaInputs);
    const libBlock = buildLibraryContextBlock(contextSnapshot, template.inputs);
    const notesSharedInMeta = Boolean(metaInputs.existingNotes?.enabled);
    const deltaInputs: TemplateInputs = notesSharedInMeta
      ? template.inputs
      : { ...template.inputs, existingNotes: { enabled: false } };
    const delta = pipelineContext?.baseItemSnapshot
      ? buildItemMetadataDeltaBlockWithMeta(
          pipelineContext.baseItemSnapshot,
          contextSnapshot,
          deltaInputs,
        )
      : { block: "", updatedLargeVars: new Set<string>() };
    const injectedLargeVars = new Map<string, LargeVarSource>();
    for (const v of metaBlock.injectedVars) {
      injectedLargeVars.set(v, "ItemMetadata");
    }
    for (const v of libBlock.injectedVars) {
      injectedLargeVars.set(v, "LibraryContext");
    }
    for (const v of delta.updatedLargeVars) {
      injectedLargeVars.set(v, "ItemUpdates");
    }
    const dynamicParts: string[] = [];
    if (libBlock.block) dynamicParts.push(libBlock.block);
    if (delta.block) dynamicParts.push(delta.block);
    if (
      !notesSharedInMeta &&
      template.inputs.existingNotes?.enabled &&
      contextSnapshot.existingNotes.trim() &&
      !templateReferencesExistingNotes(template)
    ) {
      dynamicParts.push(`已有笔记：\n${contextSnapshot.existingNotes.trim()}`);
    }
    const itemKey = String(
      (parentItem as { key?: string }).key || parentItem.id,
    );
    return {
      systemPrompt,
      ...(metaBlock.block ? { staticPrefixBlocks: [metaBlock.block] } : {}),
      ...(hasAppend ? { postDocumentPrefix: tplSystem } : {}),
      outputLanguagePlacement: "postDocument",
      promptCacheKey: clampCacheKey(
        `paper:${itemKey}:${effectivePdfMode}:${systemOverrideSig}`,
      ),
      dynamicHeader: dynamicParts.join("\n\n"),
      injectedLargeVars,
    };
  }

  // 模式 B：纯元数据模式
  const isSharedMetaGroup =
    Boolean(pipelineContext) &&
    (pipelineContext?.sameEndpointTemplateCount ?? 0) >= 2 &&
    !pipelineContext?.hasSharedFulltext;

  if (isSharedMetaGroup && pipelineContext) {
    const sharedInputs = pipelineContext.sharedInputs || template.inputs;
    const systemPrompt = hasOverride ? tplSystem : globalSystem;
    let libBlockText = pipelineContext.cachedLibraryContextBlock;
    if (libBlockText === undefined) {
      libBlockText = buildLibraryContextBlock(baseSnap, sharedInputs).block;
      pipelineContext.cachedLibraryContextBlock = libBlockText;
    }
    const libInjectedVars = resolveLibraryInjectedVarsFromBlock(libBlockText);
    const metaBlock = buildItemMetadataBlock(baseSnap, sharedInputs);
    const staticPrefixBlocks = [libBlockText, metaBlock.block].filter(Boolean);
    const unsharedLibInputs: TemplateInputs = {
      ...template.inputs,
      libraryAllTags: Boolean(
        template.inputs.libraryAllTags && !sharedInputs.libraryAllTags,
      ),
      libraryAllCollections: Boolean(
        template.inputs.libraryAllCollections &&
        !sharedInputs.libraryAllCollections,
      ),
    };
    const perTemplateLibBlock = buildLibraryContextBlock(
      contextSnapshot,
      unsharedLibInputs,
    );
    const notesSharedInMeta = Boolean(sharedInputs.existingNotes?.enabled);
    const deltaInputs: TemplateInputs = notesSharedInMeta
      ? template.inputs
      : { ...template.inputs, existingNotes: { enabled: false } };
    const delta = pipelineContext.baseItemSnapshot
      ? buildItemMetadataDeltaBlockWithMeta(
          pipelineContext.baseItemSnapshot,
          contextSnapshot,
          deltaInputs,
        )
      : { block: "", updatedLargeVars: new Set<string>() };
    const injectedLargeVars = new Map<string, LargeVarSource>();
    for (const v of libInjectedVars) {
      injectedLargeVars.set(v, "LibraryContext");
    }
    for (const v of metaBlock.injectedVars) {
      injectedLargeVars.set(v, "ItemMetadata");
    }
    for (const v of perTemplateLibBlock.injectedVars) {
      injectedLargeVars.set(v, "LibraryContext");
    }
    for (const v of delta.updatedLargeVars) {
      injectedLargeVars.set(v, "ItemUpdates");
    }
    const dynamicParts: string[] = [];
    if (perTemplateLibBlock.block) {
      dynamicParts.push(perTemplateLibBlock.block);
    }
    if (delta.block) dynamicParts.push(delta.block);
    if (
      !notesSharedInMeta &&
      template.inputs.existingNotes?.enabled &&
      contextSnapshot.existingNotes.trim() &&
      !templateReferencesExistingNotes(template)
    ) {
      dynamicParts.push(`已有笔记：\n${contextSnapshot.existingNotes.trim()}`);
    }
    const groupKey = pipelineContext.endpointGroupKey || "default";
    const librarySig = libBlockText ? fnv1aHex(libBlockText) : "nolib";
    return {
      systemPrompt,
      ...(staticPrefixBlocks.length > 0 ? { staticPrefixBlocks } : {}),
      ...(hasAppend ? { postDocumentPrefix: tplSystem } : {}),
      outputLanguagePlacement: "postDocument",
      promptCacheKey: clampCacheKey(`meta-pipe:${groupKey}:${librarySig}`),
      dynamicHeader: dynamicParts.join("\n\n"),
      injectedLargeVars,
    };
  }

  // 单模板纯元数据模式
  const systemPrompt = hasOverride
    ? tplSystem
    : hasAppend
      ? `${globalSystem}\n\n${tplSystem}`
      : globalSystem;
  const libBlock = buildLibraryContextBlock(contextSnapshot, template.inputs);
  const metaBlock = buildItemMetadataBlock(contextSnapshot, template.inputs);
  const staticPrefixBlocks = [libBlock.block, metaBlock.block].filter(Boolean);
  const injectedLargeVars = new Map<string, LargeVarSource>();
  for (const v of libBlock.injectedVars) {
    injectedLargeVars.set(v, "LibraryContext");
  }
  for (const v of metaBlock.injectedVars) {
    injectedLargeVars.set(v, "ItemMetadata");
  }
  const librarySig = libBlock.block ? fnv1aHex(libBlock.block) : "nolib";
  return {
    systemPrompt,
    ...(staticPrefixBlocks.length > 0 ? { staticPrefixBlocks } : {}),
    outputLanguagePlacement: "system",
    promptCacheKey: clampCacheKey(`tpl:${template.id}:${librarySig}`),
    dynamicHeader: "",
    injectedLargeVars,
  };
}

interface SessionEndpointState {
  endpointId?: string;
  fixedByTemplate: boolean;
  requiresPinnedIsolation?: boolean;
  consumedPinnedPeerContext?: boolean;
  consumedPinnedEndpointId?: string;
  detached?: boolean;
  excludeEndpointIds?: string[];
  pipelineContext?: TemplatePipelineSharedContext;
}

export function isExistingNotesInputAuthorized(
  own: TemplateInputs["existingNotes"],
  shared: TemplateInputs["existingNotes"],
): boolean {
  if (!shared?.enabled) return true;
  if (!own?.enabled) return false;
  const ownPattern = (own.titlePattern || "").trim();
  const sharedPattern = (shared.titlePattern || "").trim();
  const ownMode = own.matchMode || "template";
  const sharedMode = shared.matchMode || "template";
  const ownMax = own.maxChars && own.maxChars > 0 ? own.maxChars : 20000;
  const sharedMax =
    shared.maxChars && shared.maxChars > 0 ? shared.maxChars : 20000;
  if (ownMode !== "regex" && /\{\{/.test(ownPattern)) return false;
  if (sharedMode !== "regex" && /\{\{/.test(sharedPattern)) return false;
  return (
    ownPattern === sharedPattern &&
    ownMode === sharedMode &&
    ownMax === sharedMax
  );
}

function hasExtraPeerInputData(
  template: ProcessingTemplate,
  pipelineContext: TemplatePipelineSharedContext | undefined,
  effectivePdfMode: LLMPdfProcessMode,
  includeImages: boolean,
): boolean {
  if (!pipelineContext) return false;
  const own = template.inputs;
  const ownPdfMode: LLMPdfProcessMode = template.pdfModeOverride || "mineru";
  const ownIncludeImages = template.sendMineruImages !== false;
  if (
    pipelineContext.hasSharedFulltext &&
    (!own.attachmentFulltext ||
      effectivePdfMode !== ownPdfMode ||
      includeImages !== ownIncludeImages)
  ) {
    return true;
  }
  const shared = pipelineContext.sharedInputs;
  if (!shared) return false;
  if (shared.metadataAndAbstract && !own.metadataAndAbstract) return true;
  if (shared.itemTags && !own.itemTags) return true;
  if (shared.libraryAllTags) {
    if (!own.libraryAllTags) return true;
    const ownTagKey = normalizeTagPrefixesKey(
      collectExcludeTagPrefixes(template),
    );
    const sharedTagKey = normalizeTagPrefixesKey(
      pipelineContext.sharedExcludeTagPrefixes || [],
    );
    if (ownTagKey !== sharedTagKey) return true;
  }
  if (shared.libraryAllCollections) {
    if (!own.libraryAllCollections) return true;
    const ownColKey = normalizeCollectionFilterKey(
      collectCollectionFilter(template),
    );
    const sharedColKey = normalizeCollectionFilterKey(
      pipelineContext.sharedCollectionFilter || {},
    );
    if (ownColKey !== sharedColKey) return true;
  }
  if (
    !isExistingNotesInputAuthorized(own.existingNotes, shared.existingNotes)
  ) {
    return true;
  }
  if (shared.attachmentFulltext && !own.attachmentFulltext) return true;
  const ownFields = new Set(
    (own.itemFields || []).map((f) => f.trim()).filter(Boolean),
  );
  if (
    (shared.itemFields || []).some((f) => {
      const trimmed = f.trim();
      return Boolean(trimmed && !ownFields.has(trimmed));
    })
  ) {
    return true;
  }
  const ownExtra = new Set(
    (own.extraKeys || []).map((k) => k.trim().toLowerCase()).filter(Boolean),
  );
  if (
    (shared.extraKeys || []).some((k) => {
      const trimmed = k.trim().toLowerCase();
      return Boolean(trimmed && !ownExtra.has(trimmed));
    })
  ) {
    return true;
  }
  return false;
}

/**
 * 判断故障切换后动态加入已有端点组的模板，是否与该组既有共享输入/过滤规则完全兼容。
 * 若旧组包含该模板未授权的已有笔记、文库过滤规则或显式绑定伙伴的额外输入，禁止直接并入旧组。
 */
export function isTemplateCompatibleWithExistingGroup(
  template: ProcessingTemplate,
  groupCtx: TemplatePipelineSharedContext,
): boolean {
  const shared = groupCtx.sharedInputs;
  if (!shared) return true;
  if (
    shared.existingNotes?.enabled &&
    !isExistingNotesInputAuthorized(
      template.inputs.existingNotes,
      shared.existingNotes,
    )
  ) {
    return false;
  }
  if (shared.libraryAllTags) {
    if (
      template.inputs.libraryAllTags &&
      normalizeTagPrefixesKey(collectExcludeTagPrefixes(template)) !==
        normalizeTagPrefixesKey(groupCtx.sharedExcludeTagPrefixes || [])
    ) {
      return false;
    }
    if (!template.inputs.libraryAllTags && groupCtx.hasExplicitBoundPeers) {
      return false;
    }
  }
  if (shared.libraryAllCollections) {
    if (
      template.inputs.libraryAllCollections &&
      normalizeCollectionFilterKey(collectCollectionFilter(template)) !==
        normalizeCollectionFilterKey(groupCtx.sharedCollectionFilter || {})
    ) {
      return false;
    }
    if (
      !template.inputs.libraryAllCollections &&
      groupCtx.hasExplicitBoundPeers
    ) {
      return false;
    }
  }
  if (groupCtx.hasSharedFulltext) {
    const ownPdfMode: LLMPdfProcessMode = template.pdfModeOverride || "mineru";
    const ownIncludeImages = template.sendMineruImages !== false;
    const groupPdfMode: LLMPdfProcessMode = groupCtx.sharedPdfMode || "mineru";
    const groupIncludeImages = groupCtx.sharedSendMineruImages !== false;
    if (!template.inputs.attachmentFulltext && groupCtx.hasExplicitBoundPeers) {
      return false;
    }
    if (
      template.inputs.attachmentFulltext &&
      (groupPdfMode !== ownPdfMode || groupIncludeImages !== ownIncludeImages)
    ) {
      return false;
    }
  }
  if (groupCtx.hasExplicitBoundPeers && !template.endpointId?.trim()) {
    const effectivePdfMode: LLMPdfProcessMode = template.inputs
      .attachmentFulltext
      ? template.pdfModeOverride || groupCtx.sharedPdfMode || "mineru"
      : groupCtx.sharedPdfMode || template.pdfModeOverride || "mineru";
    const includeImages =
      (template.inputs.attachmentFulltext
        ? template.sendMineruImages
        : groupCtx.sharedSendMineruImages) !== false;
    if (
      hasExtraPeerInputData(template, groupCtx, effectivePdfMode, includeImages)
    ) {
      return false;
    }
  }
  return true;
}

function syncPreferredEndpoint(
  session: SessionEndpointState,
  response: LLMResponse,
): void {
  if (
    !session.fixedByTemplate &&
    !session.requiresPinnedIsolation &&
    response.endpointId &&
    response.endpointId !== session.endpointId
  ) {
    session.endpointId = response.endpointId;
    if (!session.detached && session.pipelineContext) {
      session.pipelineContext.pinnedEndpointId = response.endpointId;
    }
  }
}

function withExcludedEndpoints<
  T extends { excludeEndpointIds?: string[] } | undefined,
>(transport: T, excludeEndpointIds?: string[]): T {
  if (!excludeEndpointIds?.length) return transport;
  const merged = Array.from(
    new Set([...(transport?.excludeEndpointIds || []), ...excludeEndpointIds]),
  );
  return { ...(transport || {}), excludeEndpointIds: merged } as T;
}

function createSessionEndpoint(
  template: ProcessingTemplate,
  needsMultiTurnCache: boolean,
  pipelineContext?: TemplatePipelineSharedContext,
): SessionEndpointState {
  const boundEndpointId = template.endpointId?.trim();
  if (boundEndpointId) {
    return {
      endpointId: boundEndpointId,
      fixedByTemplate: true,
      pipelineContext,
    };
  }
  const pinned = pipelineContext?.pinnedEndpointId?.trim();
  if (pinned) {
    return {
      endpointId: pinned,
      fixedByTemplate: false,
      requiresPinnedIsolation: pipelineContext?.hasExplicitBoundPeers === true,
      pipelineContext,
    };
  }
  if (needsMultiTurnCache && getPref("enablePromptCacheOptimization")) {
    try {
      const endpoint = LLMService.acquireChatSessionEndpoint();
      if (pipelineContext) {
        pipelineContext.pinnedEndpointId = endpoint.id;
      }
      return {
        endpointId: endpoint.id,
        fixedByTemplate: false,
        pipelineContext,
      };
    } catch {
      return {
        fixedByTemplate: false,
        pipelineContext,
      };
    }
  }
  return {
    fixedByTemplate: false,
    pipelineContext,
  };
}

async function callModelGenerate(
  session: SessionEndpointState,
  request: LLMGenerateRequest,
): Promise<LLMResponse> {
  const transport = withExcludedEndpoints(
    request.transport,
    session.excludeEndpointIds,
  );
  const req =
    transport !== request.transport ? { ...request, transport } : request;
  if (session.endpointId) {
    if (session.fixedByTemplate) {
      return LLMService.generateWithEndpoint(session.endpointId, req);
    }
    const response = await LLMService.generateWithPreferredEndpoint(
      session.endpointId,
      req,
    );
    syncPreferredEndpoint(session, response);
    return response;
  }
  const response = await LLMService.generate(req);
  syncPreferredEndpoint(session, response);
  return response;
}

async function callModelChat(
  session: SessionEndpointState,
  request: LLMChatRequest,
): Promise<LLMResponse> {
  const transport = withExcludedEndpoints(
    request.transport,
    session.excludeEndpointIds,
  );
  const req =
    transport !== request.transport ? { ...request, transport } : request;
  if (session.endpointId) {
    if (session.fixedByTemplate) {
      return LLMService.chatWithEndpoint(session.endpointId, req);
    }
    const response = await LLMService.chatWithPreferredEndpoint(
      session.endpointId,
      req,
    );
    syncPreferredEndpoint(session, response);
    return response;
  }
  const response = await LLMService.chat(req);
  syncPreferredEndpoint(session, response);
  return response;
}

/**
 * 统一模板执行入口。
 */
export async function executeTemplate(
  template: ProcessingTemplate,
  item: Zotero.Item,
  options: TemplateExecutionOptions = {},
): Promise<TemplateExecutionResult> {
  if (!item || item.deleted) {
    throw new Error(getString("template-error-item-unavailable"));
  }
  const parentItem = (await AiNoteService.resolveParentItem(item)) || item;
  throwIfAborted(options.abortSignal);

  options.onProgress?.({
    stage: "preparing",
    progress: 5,
    message: getString("template-progress-preparing", {
      args: { name: template.name },
    }),
  });

  // 1. 构建按需上下文快照（此时不读取 PDF 附件）
  let consumedRestrictedNoteEndpointId: string | undefined;
  const contextSnapshot = await buildTemplateContextSnapshot(
    template,
    parentItem,
    {
      date: options.date,
      onRestrictedNoteConsumed: (epId) => {
        consumedRestrictedNoteEndpointId = epId;
      },
    },
  );

  // 2. 逐章断点续跑优先于跳过规则
  const slotResumeBinding = findSlotResumeNoteBinding(template);
  const slotResumeAction = slotResumeBinding?.action || null;
  const hasChapterLoopStep = template.steps.some(
    (step) => step.mode === "chapter_loop",
  );
  const recoveryMode = options.recoveryMode;
  const isResumeFailed = recoveryMode === "resumeFailed";
  const decision = await evaluateTemplateExecution(
    template,
    parentItem,
    contextSnapshot,
    options.forceOverwrite,
    recoveryMode,
  );
  const resumableNote = decision.resume;
  const persistedRestrictedEndpointId =
    resumableNote?.restrictedEndpointId || "";
  if (decision.shouldSkip) {
    const skipResult = {
      shouldSkip: true,
      matchedConditions: decision.matchedConditions,
      reason: decision.reason,
    };
    options.onProgress?.({
      stage: "skipped",
      progress: 100,
      message: getString("template-progress-skipped", {
        args: { name: template.name },
      }),
    });
    return {
      status: "skipped",
      templateId: template.id,
      templateName: template.name,
      resumed: false,
      skipResult,
      mergedOutput: "",
      stepResults: [],
      actionResults: [],
      contextSnapshot,
    };
  }

  // 2b. 初始化运行恢复上下文与跨重启检查点
  const runId =
    options.runId ||
    (isResumeFailed ? options.recovery?.runId : undefined) ||
    generateRunId(template.id, parentItem.id);
  const inputVersion = await computeTemplateInputVersion(
    template,
    parentItem,
    contextSnapshot,
  );
  let loadedCheckpoint: RunCheckpointData | null = null;
  if (isResumeFailed && options.recovery) {
    loadedCheckpoint = await RunCheckpointStore.load(runId);
  }
  const canReuseCheckpoint = Boolean(
    isResumeFailed &&
    loadedCheckpoint &&
    loadedCheckpoint.templateId === template.id &&
    loadedCheckpoint.itemId === parentItem.id &&
    loadedCheckpoint.inputVersion === inputVersion,
  );
  const recoveryState: TaskRunRecoveryState =
    isResumeFailed && options.recovery
      ? {
          runId,
          templateId: template.id,
          inputVersion,
          completedStepIds: canReuseCheckpoint
            ? [...(loadedCheckpoint?.completedStepIds || [])]
            : [],
          committedActions: cloneRecoveryState(options.recovery)
            .committedActions,
          ...(options.recovery.failedActionKey
            ? { failedActionKey: options.recovery.failedActionKey }
            : {}),
          ...(options.recovery.failedReason
            ? { failedReason: options.recovery.failedReason }
            : {}),
        }
      : {
          runId,
          templateId: template.id,
          inputVersion,
          completedStepIds: [],
          committedActions: [],
        };
  const checkpointData: RunCheckpointData =
    canReuseCheckpoint && loadedCheckpoint
      ? {
          ...loadedCheckpoint,
          completedStepIds: [...loadedCheckpoint.completedStepIds],
          stepOutputs: { ...loadedCheckpoint.stepOutputs },
          stepMeta: loadedCheckpoint.stepMeta
            ? { ...loadedCheckpoint.stepMeta }
            : {},
          updatedAt: new Date().toISOString(),
        }
      : {
          runId,
          templateId: template.id,
          itemId: parentItem.id,
          inputVersion,
          updatedAt: new Date().toISOString(),
          completedStepIds: [],
          stepOutputs: {},
          stepMeta: {},
          mergedOutput: "",
        };
  let usedCheckpoint = false;

  const allStepsCompletedFromCheckpoint = Boolean(
    canReuseCheckpoint &&
    !resumableNote &&
    template.steps.length > 0 &&
    template.steps.every(
      (step) =>
        recoveryState.completedStepIds.includes(step.id) &&
        step.id in checkpointData.stepOutputs,
    ),
  );

  if (resumableNote || allStepsCompletedFromCheckpoint) {
    options.onProgress?.({
      stage: "resuming",
      progress: 10,
      message: getString("template-progress-resuming", {
        args: { name: template.name },
      }),
    });
  }

  // 4. 创建会话端点，PDF 处理模式与多模态开关按模板/共享上下文确定
  let pipelineContext = options.pipelineContext;
  if (persistedRestrictedEndpointId && resumableNote && pipelineContext) {
    const groupKey = pipelineContext.endpointGroupKey?.trim() || "";
    const pinnedId = pipelineContext.pinnedEndpointId?.trim() || "";
    const matchesRestrictedEndpoint =
      groupKey === persistedRestrictedEndpointId &&
      (!pinnedId || pinnedId === persistedRestrictedEndpointId);
    if (!matchesRestrictedEndpoint) {
      // 重试时队列若按轮询为其他端点（如 B 组）构建了共享上下文，而受限槽位锁定回 A：
      // 必须彻底脱离该异端点共享组，防止把 B 组私有输入发往 A。
      pipelineContext = undefined;
    }
  }
  const session = createSessionEndpoint(
    template,
    hasChapterLoopStep || template.steps.length > 1,
    pipelineContext,
  );
  if (persistedRestrictedEndpointId && resumableNote) {
    // 槽位笔记已记录受限来源端点：即使经过任务失败清理与手动重试，仍严格锁定回原端点，禁止向其他端点发送历史
    session.endpointId = persistedRestrictedEndpointId;
    session.fixedByTemplate = true;
    session.requiresPinnedIsolation = false;
    session.consumedPinnedPeerContext = true;
    session.consumedPinnedEndpointId = persistedRestrictedEndpointId;
  } else if (consumedRestrictedNoteEndpointId) {
    // 显式绑定模板通过 existingNotes 合法消费受限骨架后，将来源端点限制传播至本会话与后续衍生骨架
    session.consumedPinnedEndpointId = consumedRestrictedNoteEndpointId;
  }

  // 5. 在勾选 attachmentFulltext 或共享全文流水线时提取附件（两层内存缓存：原始文档 + 构建结果）
  const shouldLoadFulltext = Boolean(
    !allStepsCompletedFromCheckpoint &&
    (template.inputs.attachmentFulltext || pipelineContext?.hasSharedFulltext),
  );
  const effectivePdfMode: LLMPdfProcessMode = template.inputs.attachmentFulltext
    ? template.pdfModeOverride || pipelineContext?.sharedPdfMode || "mineru"
    : pipelineContext?.sharedPdfMode || template.pdfModeOverride || "mineru";
  const includeImages =
    (template.inputs.attachmentFulltext
      ? template.sendMineruImages
      : pipelineContext?.sharedSendMineruImages) !== false;

  if (session.requiresPinnedIsolation) {
    session.requiresPinnedIsolation = hasExtraPeerInputData(
      template,
      pipelineContext,
      effectivePdfMode,
      includeImages,
    );
    if (
      session.requiresPinnedIsolation &&
      resumableNote &&
      pipelineContext?.taintedTemplateIds?.has(template.id)
    ) {
      session.consumedPinnedPeerContext = true;
    }
  }

  const collectedWarnings: string[] = [];
  const pushWarning = (warning: string) => {
    const trimmed = warning.trim();
    if (trimmed && !collectedWarnings.includes(trimmed)) {
      collectedWarnings.push(trimmed);
    }
  };
  let accumulatedUsage: LLMUsage | undefined;
  let usageCalls = 0;
  const recordResponse = (response: LLMResponse) => {
    usageCalls += 1 + (response.continuationRounds || 0);
    accumulatedUsage = mergeLlmUsage(accumulatedUsage, response.usage);
    if (Array.isArray(response.warnings)) {
      for (const w of response.warnings) {
        if (typeof w === "string") pushWarning(w);
      }
    }
  };

  let attachmentPayload: LoadedAttachmentPayload | null = null;
  if (shouldLoadFulltext) {
    const maxTextChars = getConfiguredMaxTextChars();
    const maxImages = getConfiguredMineruMaxImages();
    const rawCacheKey = effectivePdfMode;
    const builtCacheKey = `${effectivePdfMode}::${includeImages}::${maxTextChars}::${maxImages}`;

    if (pipelineContext) {
      pipelineContext.cachedRawAttachments ??= new Map();
      pipelineContext.cachedBuiltPayloads ??= new Map();
    }

    const cachedBuilt =
      pipelineContext?.cachedBuiltPayloads?.get(builtCacheKey);
    const legacyCached = pipelineContext?.cachedAttachment;

    if (isLoadedAttachmentPayload(cachedBuilt)) {
      attachmentPayload = cachedBuilt;
    } else if (
      isLoadedAttachmentPayload(legacyCached) &&
      legacyCached.pdfMode === effectivePdfMode &&
      legacyCached.includeImages === includeImages &&
      legacyCached.maxTextChars === maxTextChars &&
      legacyCached.maxImages === maxImages
    ) {
      attachmentPayload = legacyCached;
    } else {
      const cachedRaw = pipelineContext?.cachedRawAttachments?.get(rawCacheKey);
      let rawExtracted: ResolvedAnalyzableContent;
      if (isResolvedRawAttachment(cachedRaw)) {
        rawExtracted = cachedRaw;
      } else {
        options.onProgress?.({
          stage: "extracting",
          progress: 15,
          message: getString("progress-note-pdf-processing-message"),
        });
        rawExtracted = await extractRawAttachmentContent(
          parentItem,
          options.abortSignal,
          effectivePdfMode,
          (message, progress, meta) =>
            options.onProgress?.({
              stage: "extracting",
              progress,
              message,
              extractionFallback: meta?.extractionFallback,
            }),
        );
        pipelineContext?.cachedRawAttachments?.set(rawCacheKey, rawExtracted);
      }
      attachmentPayload = await buildLoadedAttachmentPayload(
        rawExtracted,
        effectivePdfMode,
        includeImages,
        maxTextChars,
        maxImages,
      );
      if (pipelineContext) {
        pipelineContext.cachedBuiltPayloads?.set(
          builtCacheKey,
          attachmentPayload,
        );
        pipelineContext.cachedAttachment = attachmentPayload;
      }
    }
    for (const w of attachmentPayload.warnings) pushWarning(w);
  }

  // 5b. 捕获共享流水线基准快照（不可变第 2 层）并构造三层前缀计划
  let baseItemSnapshot: TemplateContextSnapshot | undefined =
    pipelineContext?.baseItemSnapshot;
  const isSharedGroup =
    Boolean(pipelineContext) &&
    (Boolean(pipelineContext?.hasSharedFulltext) ||
      (pipelineContext?.sameEndpointTemplateCount ?? 0) >= 2);
  if (pipelineContext && isSharedGroup && !baseItemSnapshot) {
    const sharedInputs = pipelineContext.sharedInputs || template.inputs;
    // 共享基准快照始终排除带端点限制的笔记（allowedRestrictedEndpointId: ""），
    // 允许读取的显式绑定模板会自动通过自身 contextSnapshot 在第 3 层 <ItemUpdates> 补充受限内容，
    // 防止同组全局模板复用基准快照并在故障切换时泄露受限笔记。
    baseItemSnapshot =
      !consumedRestrictedNoteEndpointId &&
      areTemplateInputsEqual(sharedInputs, template.inputs) &&
      !pipelineContext.sharedExcludeTagPrefixes &&
      !pipelineContext.sharedCollectionFilter
        ? JSON.parse(JSON.stringify(contextSnapshot))
        : await buildTemplateContextSnapshot(template, parentItem, {
            date: options.date,
            inputsOverride: sharedInputs,
            excludeTagPrefixesOverride:
              pipelineContext.sharedExcludeTagPrefixes,
            collectionFilterOverride: pipelineContext.sharedCollectionFilter,
            allowedRestrictedEndpointId: "",
          });
    pipelineContext.baseItemSnapshot = baseItemSnapshot;
  }

  let prefixPlan = buildPrefixPlan({
    template,
    parentItem,
    contextSnapshot,
    baseItemSnapshot,
    pipelineContext,
    attachmentPayload,
    effectivePdfMode,
  });

  // 当全局模板与显式绑定端点 A 的模板共享输入/全文时，脱离 A 后按本模板自身输入重建上下文再切向备用端点。
  let detachPromise: Promise<void> | null = null;
  const detachFromPinnedPeer = async (
    failedEndpointId: string,
  ): Promise<void> => {
    if (session.detached) return;
    if (detachPromise) {
      await detachPromise;
      return;
    }
    detachPromise = (async () => {
      session.detached = true;
      session.requiresPinnedIsolation = false;
      session.endpointId = undefined;
      session.excludeEndpointIds = Array.from(
        new Set([...(session.excludeEndpointIds || []), failedEndpointId]),
      );

      const ownPdfMode: LLMPdfProcessMode =
        template.pdfModeOverride || "mineru";
      if (!template.inputs.attachmentFulltext) {
        attachmentPayload = null;
      } else {
        const ownIncludeImages = template.sendMineruImages !== false;
        const maxTextChars = getConfiguredMaxTextChars();
        const maxImages = getConfiguredMineruMaxImages();
        const rawCacheKey = ownPdfMode;
        const builtCacheKey = `${ownPdfMode}::${ownIncludeImages}::${maxTextChars}::${maxImages}`;
        const cachedBuilt =
          pipelineContext?.cachedBuiltPayloads?.get(builtCacheKey);
        if (isLoadedAttachmentPayload(cachedBuilt)) {
          attachmentPayload = cachedBuilt;
        } else {
          const cachedRaw =
            pipelineContext?.cachedRawAttachments?.get(rawCacheKey);
          const rawExtracted = isResolvedRawAttachment(cachedRaw)
            ? cachedRaw
            : await extractRawAttachmentContent(
                parentItem,
                options.abortSignal,
                ownPdfMode,
              );
          pipelineContext?.cachedRawAttachments?.set(rawCacheKey, rawExtracted);
          attachmentPayload = await buildLoadedAttachmentPayload(
            rawExtracted,
            ownPdfMode,
            ownIncludeImages,
            maxTextChars,
            maxImages,
          );
          pipelineContext?.cachedBuiltPayloads?.set(
            builtCacheKey,
            attachmentPayload,
          );
        }
      }

      prefixPlan = buildPrefixPlan({
        template,
        parentItem,
        contextSnapshot,
        baseItemSnapshot: undefined,
        pipelineContext: undefined,
        attachmentPayload,
        effectivePdfMode: ownPdfMode,
      });
    })();
    await detachPromise;
  };

  const resolveRemainingIsolatedAttempts = (
    transport?: LLMGenerateRequest["transport"],
  ): number => {
    const totalAllowed =
      transport?.retry === false
        ? 1
        : typeof transport?.maxAttempts === "number" &&
            Number.isFinite(transport.maxAttempts) &&
            transport.maxAttempts > 0
          ? Math.floor(transport.maxAttempts)
          : LLMService.getMaxAttemptCount();
    return Math.max(0, totalAllowed - 1);
  };

  const callModelGenerateIsolated = async (
    buildRequest: () => LLMGenerateRequest,
  ): Promise<LLMResponse> => {
    if (
      session.requiresPinnedIsolation &&
      session.endpointId &&
      !session.fixedByTemplate
    ) {
      const pinnedId = session.endpointId;
      const initialReq = buildRequest();
      // 已在端点 A 上消费显式绑定伙伴的受限上下文后，后续步骤的衍生输出可能含受限信息，禁止切往其他端点。
      if (session.consumedPinnedPeerContext) {
        return LLMService.generateWithEndpoint(pinnedId, initialReq);
      }
      try {
        const response = await LLMService.generateWithEndpoint(pinnedId, {
          ...initialReq,
          transport: { ...initialReq.transport, retry: false },
        });
        session.consumedPinnedPeerContext = true;
        session.consumedPinnedEndpointId = pinnedId;
        if (pipelineContext) {
          pipelineContext.taintedTemplateIds ??= new Set();
          pipelineContext.taintedTemplateIds.add(template.id);
        }
        return response;
      } catch (error) {
        if (
          isAbortError(error, initialReq.transport?.abortSignal) ||
          (Boolean(initialReq.generation?.responseFormat) &&
            isStructuredOutputUnsupportedError(error))
        ) {
          throw error;
        }
        const remainingAttempts = resolveRemainingIsolatedAttempts(
          initialReq.transport,
        );
        if (remainingAttempts <= 0) {
          throw error;
        }
        await detachFromPinnedPeer(pinnedId);
        const retryReq = buildRequest();
        try {
          return await callModelGenerate(session, {
            ...retryReq,
            transport: {
              ...retryReq.transport,
              maxAttempts: remainingAttempts,
            },
          });
        } catch (retryError) {
          if (
            (retryError as { noFallbackEndpoints?: boolean })
              ?.noFallbackEndpoints
          ) {
            throw error;
          }
          throw retryError;
        }
      }
    }
    return callModelGenerate(session, buildRequest());
  };

  const callModelChatIsolated = async (
    buildRequest: () => LLMChatRequest,
  ): Promise<LLMResponse> => {
    if (
      session.requiresPinnedIsolation &&
      session.endpointId &&
      !session.fixedByTemplate
    ) {
      const pinnedId = session.endpointId;
      const initialReq = buildRequest();
      // 已在端点 A 上消费显式绑定伙伴的受限上下文后，后续对话/章节可能携带衍生受限信息，禁止切往其他端点。
      if (session.consumedPinnedPeerContext) {
        return LLMService.chatWithEndpoint(pinnedId, initialReq);
      }
      try {
        const response = await LLMService.chatWithEndpoint(pinnedId, {
          ...initialReq,
          transport: { ...initialReq.transport, retry: false },
        });
        session.consumedPinnedPeerContext = true;
        session.consumedPinnedEndpointId = pinnedId;
        if (pipelineContext) {
          pipelineContext.taintedTemplateIds ??= new Set();
          pipelineContext.taintedTemplateIds.add(template.id);
        }
        return response;
      } catch (error) {
        if (
          isAbortError(error, initialReq.transport?.abortSignal) ||
          (Boolean(initialReq.generation?.responseFormat) &&
            isStructuredOutputUnsupportedError(error))
        ) {
          throw error;
        }
        const remainingAttempts = resolveRemainingIsolatedAttempts(
          initialReq.transport,
        );
        if (remainingAttempts <= 0) {
          throw error;
        }
        await detachFromPinnedPeer(pinnedId);
        const retryReq = buildRequest();
        try {
          return await callModelChat(session, {
            ...retryReq,
            transport: {
              ...retryReq.transport,
              maxAttempts: remainingAttempts,
            },
          });
        } catch (retryError) {
          if (
            (retryError as { noFallbackEndpoints?: boolean })
              ?.noFallbackEndpoints
          ) {
            throw error;
          }
          throw retryError;
        }
      }
    }
    return callModelChat(session, buildRequest());
  };

  // 6. 执行步骤流水线
  const stepResults: TemplateStepResult[] = [];
  const mergedEntries: StepExecutionContext["mergedEntries"] = [];

  const slotScopeId = slotResumeBinding?.ownerStepId || "";
  const slotActionIndex = slotResumeBinding
    ? slotResumeBinding.ownerStepId
      ? (
          template.steps.find((s) => s.id === slotResumeBinding.ownerStepId)
            ?.actions || []
        ).indexOf(slotResumeBinding.action)
      : (template.finalActions || []).indexOf(slotResumeBinding.action)
    : -1;

  const handleActionCommitted = async (
    actionResult: import("./types").TemplateActionResult,
    record?: CommittedActionRecord,
  ): Promise<void> => {
    if (record) {
      const idx = recoveryState.committedActions.findIndex(
        (entry) => entry.actionKey === record.actionKey,
      );
      if (idx >= 0) {
        recoveryState.committedActions[idx] = record;
      } else {
        recoveryState.committedActions.push(record);
      }
      if (
        !record.slotPartial &&
        recoveryState.failedActionKey === record.actionKey
      ) {
        recoveryState.failedActionKey = undefined;
        recoveryState.failedReason = undefined;
      }
    }
    await options.onActionCommitted?.(actionResult, record);
  };

  const state: StepExecutionState = {
    activeResumeNote: resumableNote?.note || null,
    activeResumeHtml: resumableNote?.html || "",
    slotNoteFinalized: false,
    runId,
    recoveryMode,
    recovery: recoveryState,
    slotScopeId,
    slotActionIndex,
    slotAction: slotResumeAction || undefined,
    parentItem,
    onActionCommitted: handleActionCommitted,
  };
  const stepPlans: Record<string, ChapterInfo[]> = {};
  const existingPlanMeta = state.activeResumeHtml
    ? extractTemplatePlanMetadata(state.activeResumeHtml)
    : null;
  if (existingPlanMeta?.stepPlans) {
    Object.assign(stepPlans, existingPlanMeta.stepPlans);
  }
  const slotManagedStepIds = new Set<string>();
  const pendingSingleStepSlots: StepExecutionContext["pendingSingleStepSlots"] =
    [];

  const onStepOutputReady = async (
    completedStep: import("./types").TemplateStep,
    output: string,
    sectionTitle?: string,
  ): Promise<void> => {
    if (!recoveryState.completedStepIds.includes(completedStep.id)) {
      recoveryState.completedStepIds.push(completedStep.id);
    }
    checkpointData.completedStepIds = [...recoveryState.completedStepIds];
    checkpointData.stepOutputs[completedStep.id] = output;
    checkpointData.stepMeta ??= {};
    checkpointData.stepMeta[completedStep.id] = {
      stepName: completedStep.name,
      mode: completedStep.mode,
      ...(sectionTitle ? { sectionTitle } : {}),
      includedInMergedOutput: completedStep.includeInMergedOutput,
    };
    checkpointData.mergedOutput = assembleMergedOutput(mergedEntries);
    checkpointData.updatedAt = new Date().toISOString();
    if (state.lastResponse) {
      checkpointData.lastResponseMeta = {
        endpointId: state.lastResponse.endpointId,
        modelId: state.lastResponse.model,
        providerName: state.lastResponse.providerName,
      };
    }
    await RunCheckpointStore.save(checkpointData);
    await options.onRecoveryStateChange?.(cloneRecoveryState(recoveryState));
  };

  const isSlotResumeContentReady = (
    binding: SlotResumeNoteBinding | null,
  ): boolean => {
    if (!binding || !state.activeResumeNote) return false;
    if (binding.action.contentSource === "step") {
      const targetStepId = (
        binding.action.stepId ||
        binding.ownerStepId ||
        ""
      ).trim();
      return Boolean(targetStepId && slotManagedStepIds.has(targetStepId));
    }
    const mergedSteps = template.steps.filter(
      (step) => step.includeInMergedOutput,
    );
    return (
      mergedSteps.length > 0 &&
      mergedSteps.every((step) => slotManagedStepIds.has(step.id))
    );
  };

  const totalSteps = template.steps.length;

  for (let stepIndex = 0; stepIndex < totalSteps; stepIndex++) {
    const step = template.steps[stepIndex];
    throwIfAborted(options.abortSignal);
    const stepBaseProgress = 20 + Math.round((stepIndex / totalSteps) * 65);
    contextSnapshot.stepName = step.name;

    const ctx: StepExecutionContext = {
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
      slotResumeAction,
      isSlotResumeContentReady,
      callModelGenerateIsolated,
      stepPlans,
      existingPlanMeta,
      callModelChatIsolated,
      onStepOutputReady,
      get prefixPlan() {
        return prefixPlan;
      },
      get attachmentPayload() {
        return attachmentPayload;
      },
    };

    if (
      canReuseCheckpoint &&
      recoveryState.completedStepIds.includes(step.id) &&
      step.id in checkpointData.stepOutputs
    ) {
      usedCheckpoint = true;
      const restoredOutput = checkpointData.stepOutputs[step.id];
      const restoredSectionTitle =
        checkpointData.stepMeta?.[step.id]?.sectionTitle;
      const managedBySlot = isStepManagedBySlotResume(step, slotResumeBinding);
      if (managedBySlot) {
        if (state.activeResumeNote && state.activeResumeHtml) {
          const singleSlotId = resolveSingleStepSlotId(
            step.id,
            state.activeResumeHtml,
          );
          if (
            step.mode === "chapter_loop" ||
            isDeepReadSlotDone(state.activeResumeHtml, singleSlotId)
          ) {
            slotManagedStepIds.add(step.id);
          }
        } else if (step.mode === "single") {
          const singleSlotTitle =
            (restoredSectionTitle || "").replace(/^#+\s*/, "").trim() ||
            step.name;
          pendingSingleStepSlots.push({
            step,
            slotId: resolveSingleStepSlotId(step.id, ""),
            title: singleSlotTitle,
            output: restoredOutput,
          });
        }
      }
      contextSnapshot.stepOutputs[step.id] = restoredOutput;
      contextSnapshot.previousOutput = restoredOutput;
      mergedEntries.push({
        step,
        content: restoredOutput,
        sectionTitle: restoredSectionTitle,
      });
      const currentMerged = assembleMergedOutput(mergedEntries);
      contextSnapshot.mergedOutput = currentMerged;
      const stepActionResults = await runStepActions(
        ctx,
        currentMerged,
        state.lastResponse,
      );
      stepResults.push({
        stepId: step.id,
        stepName: step.name,
        mode: step.mode,
        output: restoredOutput,
        sectionTitle: restoredSectionTitle,
        includedInMergedOutput: step.includeInMergedOutput,
        actionResults: stepActionResults,
      });
      continue;
    }

    if (step.mode === "chapter_loop") {
      await executeChapterLoopStep(ctx);
    } else {
      await executeSingleStep(ctx);
    }
  }

  // 7. 组装合并输出并执行 finalActions
  const mergedOutput = assembleMergedOutput(mergedEntries);
  contextSnapshot.mergedOutput = mergedOutput;

  options.onProgress?.({
    stage: "actions",
    progress: 90,
    message: getString("template-progress-actions"),
  });

  // 当启用了 zab:slot 续跑且目标输出步骤均已由 zab:slot 骨架管理完成时，
  // 无损收尾笔记（补齐标签、移除 AI-Incomplete、附加来源注释），不以 mergedOutput 覆盖销毁槽位与元数据。
  const shouldFinalizeFinalSlotNote =
    Boolean(
      slotResumeBinding &&
      slotResumeBinding.ownerStepId === undefined &&
      state.activeResumeNote,
    ) && isSlotResumeContentReady(slotResumeBinding);

  if (
    shouldFinalizeFinalSlotNote &&
    !state.slotNoteFinalized &&
    slotResumeAction &&
    state.activeResumeNote
  ) {
    state.activeResumeHtml = await finalizeTemplateSlotNote({
      parentItem,
      templateId: template.id,
      note: state.activeResumeNote,
      noteTags: slotResumeAction.noteTags,
      response: state.lastResponse,
    });
    state.slotNoteFinalized = true;
    await recordSlotWrite(state, options, false, {
      slotPartial: false,
      forceUpdate: true,
      savedHtml: state.activeResumeHtml,
    });
  }

  const finalActionResults = await executeActionList({
    template,
    item: parentItem,
    actions: template.finalActions || [],
    contextSnapshot,
    stepOutputs: contextSnapshot.stepOutputs,
    mergedOutput,
    response: state.lastResponse,
    abortSignal: options.abortSignal,
    actionHandlers: options.actionHandlers,
    automatic: options.automatic,
    onActionResult: options.onActionResult,
    onActionCommitted: handleActionCommitted,
    slotCreated: state.slotCreated,
    skipWriteNoteAction: shouldFinalizeFinalSlotNote ? slotResumeAction : null,
    existingNoteOverride: state.activeResumeNote,
    existingNoteOverrideTarget: slotResumeAction,
    runId,
    recoveryMode,
    recovery: recoveryState,
    resolveRecoveryDrift: options.resolveRecoveryDrift,
  });

  // 全部步骤与输出动作完成后清理检查点
  await RunCheckpointStore.remove(runId);

  options.onProgress?.({
    stage: "completed",
    progress: 100,
    message: getString("template-progress-completed", {
      args: { name: template.name },
    }),
  });

  for (const step of stepResults) {
    for (const action of step.actionResults) {
      if (action.warning) pushWarning(action.warning);
    }
  }
  for (const action of finalActionResults) {
    if (action.warning) pushWarning(action.warning);
  }

  const cacheHitRate = computeCacheHitRate(accumulatedUsage);
  const usageSummary: TemplateUsageSummary | undefined =
    usageCalls > 0
      ? {
          ...(accumulatedUsage || {}),
          ...(cacheHitRate !== undefined ? { cacheHitRate } : {}),
          calls: usageCalls,
        }
      : undefined;

  return {
    status: "completed",
    templateId: template.id,
    templateName: template.name,
    resumed: Boolean(resumableNote || usedCheckpoint),
    mergedOutput,
    stepResults,
    actionResults: finalActionResults,
    contextSnapshot,
    lastResponse: state.lastResponse,
    ...(usageSummary ? { usageSummary } : {}),
    ...(collectedWarnings.length > 0 ? { warnings: collectedWarnings } : {}),
  };
}
