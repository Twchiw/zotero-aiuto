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
import {
  clampDeepReadChapterLimit,
  getGlobalSystemPrompt,
  parseChapterStructureResult,
  type ChapterInfo,
} from "../../utils/prompts";
import { AiNoteService } from "../aiNoteService";
import {
  ContentExtractor,
  type AnalyzableTextSource,
  type ResolvedAnalyzableContent,
} from "../contentExtractor";
import {
  buildMineruMultimodalParts,
  getConfiguredMineruMaxImages,
  type MineruMultimodalBuildResult,
} from "../mineruImageProcessor";
import type { MineruMarkdownAsset } from "../mineruMarkdownSaver";
import {
  computeCacheHitRate,
  mergeLlmUsage,
} from "../llmproviders/shared/multimodal";
import {
  extractDoneDeepReadSlotHtml,
  isDeepReadSlotDone,
  type DeepReadSlot,
} from "../deepReadEngine";
import { type LLMPdfProcessMode } from "../llmEndpointManager";
import { decodeMathHtmlEntities } from "../noteMarkdown";
import type {
  ConversationMessage,
  LLMAbortSignal,
  LLMResponse,
  LLMUsage,
} from "../llmproviders/types";
import {
  isAbortError,
  throwIfAborted,
} from "../llmproviders/shared/requestAbort";
import LLMService, {
  type LLMChatRequest,
  type LLMContentInput,
  type LLMGenerateRequest,
} from "../llmService";
import { getConfiguredMaxTextChars, PDFExtractor } from "../pdfExtractor";
import {
  DEFAULT_EXCLUDED_TAG_PREFIXES,
  getItemTags,
  listLibraryCollections,
  listLibraryTags,
} from "../zoteroItemTaxonomy";
import {
  executeAddTagsAction,
  executeAssignCollectionsAction,
} from "./taxonomyActionExecutor";
import {
  parseExtraMap,
  parseFieldsJsonObject,
  readItemFieldValue,
  writeItemFieldMappings,
  writeItemFieldValue,
} from "./itemFieldService";
import { evaluateSkipRules, extractNoteTitle } from "./skipRuleEngine";
import {
  buildChapterPlanResponseFormat,
  buildChapterPlanningSystemPrompt,
  buildChapterPlanningUserPrompt,
  enrichChaptersWithHeadingTree,
  isStructuredOutputUnsupportedError,
} from "./chapterPlanner";
import {
  formatHeadingTreeForPlanning,
  parseMarkdownHeadingTree,
} from "./markdownHeadingTree";
import {
  appendTemplateSlotsToNoteHtml,
  buildTemplateChapterSkeletonHtml,
  extractTemplatePlanMetadata,
  fillDeepReadSlot,
  finalizeTemplateSlotNote,
  findMatchingTemplateNoteForOverwrite,
  findResumableTemplateNote,
  getDeepReadSlotStatus,
  hasDeepReadV2Slots,
  markDeepReadSlotRunning,
  resetRunningDeepReadSlots,
  saveTemplateSkeletonNote,
  updateTemplateSlotNote,
  upsertTemplatePlanMetadataComment,
  writeTemplateNote,
  type AppendTemplateSlotItem,
} from "./templateNoteWriter";
import {
  assembleMergedOutput,
  buildChapterSectionTitle,
  buildEmptyContextSnapshot,
  buildItemMetadataBlock,
  buildItemMetadataDeltaBlockWithMeta,
  buildLibraryContextBlock,
  buildStepSectionTitle,
  formatIsoDate,
  formatMergedSection,
  renderTemplateString,
  renderTemplateStringWithDedup,
  type LargeVarSource,
} from "./templateRenderer";
import type {
  ActionContentSource,
  AddTagsAction,
  AssignCollectionsAction,
  ProcessingTemplate,
  TemplateAction,
  TemplateActionHandlers,
  TemplateActionResult,
  TemplateChapterResult,
  TemplateContextSnapshot,
  TemplateExecutionOptions,
  TemplateExecutionResult,
  TemplateInputs,
  TemplatePipelineSharedContext,
  TemplateStep,
  TemplateStepResult,
  TemplateUsageSummary,
  WriteNoteAction,
} from "./types";

interface LoadedAttachmentPayload {
  content: string;
  isBase64: boolean;
  textSource?: AnalyzableTextSource;
  assets?: MineruMarkdownAsset[];
  missingAssetPaths?: string[];
  pdfMode: LLMPdfProcessMode;
  includeImages: boolean;
  maxTextChars: number;
  maxImages: number;
  multimodalResult?: MineruMultimodalBuildResult;
  contentInput: LLMContentInput;
  warnings: string[];
}

interface ResolvedPrefixPlan {
  systemPrompt: string;
  staticPrefixBlocks?: string[];
  postDocumentPrefix?: string;
  outputLanguagePlacement: "system" | "postDocument";
  promptCacheKey: string;
  dynamicHeader: string;
  injectedLargeVars: Map<string, LargeVarSource>;
}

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

function isLoadedAttachmentPayload(
  value: unknown,
): value is LoadedAttachmentPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LoadedAttachmentPayload>;
  return (
    typeof candidate.content === "string" &&
    typeof candidate.isBase64 === "boolean" &&
    typeof candidate.pdfMode === "string" &&
    typeof candidate.includeImages === "boolean" &&
    Boolean(candidate.contentInput)
  );
}

function isResolvedRawAttachment(
  value: unknown,
): value is ResolvedAnalyzableContent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ResolvedAnalyzableContent>;
  return (
    typeof candidate.content === "string" &&
    typeof candidate.isBase64 === "boolean" &&
    typeof candidate.kind === "string"
  );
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

function withDynamicHeader(header: string, prompt: string): string {
  if (!header) return prompt;
  if (!prompt) return header;
  return `${header}\n\n${prompt}`;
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

function formatCreators(item: Zotero.Item): {
  authors: string;
  firstAuthor: string;
} {
  try {
    const creators = (item.getCreators?.() || []) as Array<{
      creatorType?: string;
      firstName?: string;
      lastName?: string;
      name?: string;
    }>;
    if (!creators.length) return { authors: "", firstAuthor: "" };
    const formatOne = (c: (typeof creators)[number]) =>
      c.name?.trim() ||
      [c.firstName?.trim(), c.lastName?.trim()].filter(Boolean).join(" ");
    const authorsList = creators
      .filter((c) => !c.creatorType || c.creatorType === "author")
      .map(formatOne)
      .filter(Boolean);
    const list = authorsList.length
      ? authorsList
      : creators.map(formatOne).filter(Boolean);
    return {
      authors: list.join(", "),
      firstAuthor: list[0] || "",
    };
  } catch {
    return { authors: "", firstAuthor: "" };
  }
}

function extractYear(rawDate: string): string {
  const match = String(rawDate || "").match(
    /\b(1[5-9]\d{2}|20\d{2}|21\d{2})\b/,
  );
  return match ? match[1] : "";
}

export function collectExcludeTagPrefixes(
  template: ProcessingTemplate,
): string[] {
  const allActions: TemplateAction[] = [
    ...template.finalActions,
    ...template.steps.flatMap((step) => step.actions || []),
  ];
  const addTagsActions = allActions.filter(
    (action): action is AddTagsAction => action.type === "addTags",
  );

  if (!addTagsActions.length) {
    return [...DEFAULT_EXCLUDED_TAG_PREFIXES];
  }

  // 若所有 addTags 动作都显式置空 excludeTagPrefixes: []，则不排除任何前缀
  const allExplicitlyEmpty = addTagsActions.every(
    (action) =>
      Array.isArray(action.excludeTagPrefixes) &&
      action.excludeTagPrefixes.length === 0,
  );
  if (allExplicitlyEmpty) {
    return [];
  }

  const prefixes = new Set<string>(DEFAULT_EXCLUDED_TAG_PREFIXES);
  for (const action of addTagsActions) {
    for (const p of action.excludeTagPrefixes || []) {
      const trimmed = p.trim();
      if (trimmed) prefixes.add(trimmed);
    }
  }
  return Array.from(prefixes);
}

export function collectCollectionFilter(template: ProcessingTemplate): {
  scopeCollectionIds?: number[];
  excludedCollectionIds?: number[];
} {
  const allActions: TemplateAction[] = [
    ...template.finalActions,
    ...template.steps.flatMap((step) => step.actions || []),
  ];
  const assignActions = allActions.filter(
    (action): action is AssignCollectionsAction =>
      action.type === "assignCollections",
  );
  if (!assignActions.length) return {};
  if (assignActions.length === 1) {
    return {
      scopeCollectionIds: assignActions[0].scopeCollectionIds,
      excludedCollectionIds: assignActions[0].excludedCollectionIds,
    };
  }

  const allScoped = assignActions.every(
    (action) =>
      Array.isArray(action.scopeCollectionIds) &&
      action.scopeCollectionIds.length > 0,
  );
  const scopeCollectionIds = allScoped
    ? Array.from(
        new Set(assignActions.flatMap((a) => a.scopeCollectionIds || [])),
      )
    : undefined;

  const excludedSets = assignActions.map(
    (action) => new Set(action.excludedCollectionIds || []),
  );
  const firstExcluded = assignActions[0].excludedCollectionIds || [];
  const excludedCollectionIds = firstExcluded.filter((id) =>
    excludedSets.every((set) => set.has(id)),
  );

  return {
    scopeCollectionIds,
    excludedCollectionIds: excludedCollectionIds.length
      ? excludedCollectionIds
      : undefined,
  };
}

async function readMatchingExistingNotes(
  item: Zotero.Item,
  template: ProcessingTemplate,
  context: TemplateContextSnapshot,
  allowedRestrictedEndpointId?: string,
): Promise<{ text: string; consumedRestrictedEndpointId?: string }> {
  const cfg = template.inputs.existingNotes;
  if (!cfg?.enabled) return { text: "" };

  const noteIDs: number[] = item.getNotes?.() || [];
  if (!noteIDs.length) return { text: "" };

  const rawPattern = (cfg.titlePattern || "").trim();
  const matchMode = cfg.matchMode || "template";
  const maxChars = cfg.maxChars && cfg.maxChars > 0 ? cfg.maxChars : 20000;
  let regex: RegExp | null = null;
  let expectedTitle = "";

  if (rawPattern) {
    if (matchMode === "regex") {
      try {
        regex = new RegExp(rawPattern, "i");
      } catch {
        return { text: "" };
      }
    } else {
      expectedTitle = renderTemplateString(rawPattern, context)
        .trim()
        .toLowerCase();
      // 非空标题模板渲染为空（如缺失 {{doi}}）时视为无匹配，避免退化为读取全部笔记
      if (!expectedTitle) {
        return { text: "" };
      }
    }
  }

  const normalizedAllowedEndpoint = (allowedRestrictedEndpointId || "").trim();
  let consumedRestrictedEndpointId: string | undefined;
  const blocks: string[] = [];
  for (const nid of noteIDs) {
    const note = await Zotero.Items.getAsync(nid);
    if (!note || note.deleted) continue;
    const html = String((note as Zotero.Item).getNote?.() || "");
    const noteRestrictedEndpointId =
      extractTemplatePlanMetadata(html)?.restrictedEndpointId?.trim() || "";
    if (
      noteRestrictedEndpointId &&
      noteRestrictedEndpointId !== normalizedAllowedEndpoint
    ) {
      // 带有受限来源端点的骨架笔记只允许发往原锁定端点，阻止改绑或跨端点模板借道 existingNotes 读取
      continue;
    }
    const title = extractNoteTitle(html);
    if (rawPattern) {
      if (regex && !regex.test(title)) continue;
      if (
        !regex &&
        expectedTitle &&
        title.toLowerCase() !== expectedTitle &&
        !title.toLowerCase().includes(expectedTitle)
      ) {
        continue;
      }
    }
    const plainText = html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, "\n")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (plainText) {
      if (noteRestrictedEndpointId) {
        consumedRestrictedEndpointId = noteRestrictedEndpointId;
      }
      blocks.push(title ? `### ${title}\n${plainText}` : plainText);
    }
  }

  const combined = blocks.join("\n\n").trim();
  const text =
    combined.length > maxChars
      ? `${combined.slice(0, maxChars)}\n...`
      : combined;
  return { text, consumedRestrictedEndpointId };
}

function normalizeTagPrefixesKey(prefixes: readonly string[]): string {
  return JSON.stringify(
    Array.from(new Set(prefixes.map((p) => p.trim()).filter(Boolean))).sort(),
  );
}

function normalizeCollectionFilterKey(filter: {
  scopeCollectionIds?: number[];
  excludedCollectionIds?: number[];
}): string {
  const normalizeIds = (ids?: number[]) => {
    if (!Array.isArray(ids) || ids.length === 0) return null;
    const sorted = Array.from(
      new Set(ids.filter((id) => Number.isFinite(id))),
    ).sort((a, b) => a - b);
    return sorted.length > 0 ? sorted : null;
  };
  return JSON.stringify({
    scope: normalizeIds(filter.scopeCollectionIds),
    excluded: normalizeIds(filter.excludedCollectionIds),
  });
}

/**
 * 判定同组模板的文库标签与合集筛选规则是否完全一致，决定能否纳入共享 `<LibraryContext>`。
 */
export function resolveSharedLibraryFilterPolicy(
  templates: readonly ProcessingTemplate[],
): {
  shareAllTags: boolean;
  shareAllCollections: boolean;
  sharedExcludeTagPrefixes?: string[];
  sharedCollectionFilter?: {
    scopeCollectionIds?: number[];
    excludedCollectionIds?: number[];
  };
} {
  const tagTemplates = templates.filter((t) => t.inputs.libraryAllTags);
  let shareAllTags = false;
  let sharedExcludeTagPrefixes: string[] | undefined;
  if (tagTemplates.length > 0) {
    const firstPrefixes = collectExcludeTagPrefixes(tagTemplates[0]);
    const firstKey = normalizeTagPrefixesKey(firstPrefixes);
    shareAllTags = tagTemplates.every(
      (t) => normalizeTagPrefixesKey(collectExcludeTagPrefixes(t)) === firstKey,
    );
    if (shareAllTags) {
      sharedExcludeTagPrefixes = firstPrefixes;
    }
  }

  const colTemplates = templates.filter((t) => t.inputs.libraryAllCollections);
  let shareAllCollections = false;
  let sharedCollectionFilter:
    | { scopeCollectionIds?: number[]; excludedCollectionIds?: number[] }
    | undefined;
  if (colTemplates.length > 0) {
    const firstFilter = collectCollectionFilter(colTemplates[0]);
    const firstKey = normalizeCollectionFilterKey(firstFilter);
    shareAllCollections = colTemplates.every(
      (t) =>
        normalizeCollectionFilterKey(collectCollectionFilter(t)) === firstKey,
    );
    if (shareAllCollections) {
      sharedCollectionFilter = firstFilter;
    }
  }

  return {
    shareAllTags,
    shareAllCollections,
    sharedExcludeTagPrefixes,
    sharedCollectionFilter,
  };
}

/**
 * 按模板 `inputs` 声明按需采集上下文快照。
 * 未勾选 `attachmentFulltext` 时绝不触碰附件。
 */
export async function buildTemplateContextSnapshot(
  template: ProcessingTemplate,
  item: Zotero.Item,
  options: {
    date?: string;
    inputsOverride?: TemplateInputs;
    excludeTagPrefixesOverride?: string[];
    collectionFilterOverride?: {
      scopeCollectionIds?: number[];
      excludedCollectionIds?: number[];
    };
    allowedRestrictedEndpointId?: string;
    onRestrictedNoteConsumed?: (endpointId: string) => void;
  } = {},
): Promise<TemplateContextSnapshot> {
  const inputs = options.inputsOverride || template.inputs;
  const snapshot = buildEmptyContextSnapshot(
    template.id,
    template.name,
    options.date || formatIsoDate(),
  );

  // 基础标题字段用于 skip rule 变量展开和笔记标题模板，始终安全读取
  snapshot.title = readItemFieldValue(item, "standardField", "title");
  snapshot.shortTitle = readItemFieldValue(item, "standardField", "shortTitle");
  const dateField = readItemFieldValue(item, "standardField", "date");
  snapshot.year = extractYear(dateField);

  if (inputs.metadataAndAbstract) {
    const { authors, firstAuthor } = formatCreators(item);
    snapshot.authors = authors;
    snapshot.firstAuthor = firstAuthor;
    snapshot.publicationTitle =
      readItemFieldValue(item, "standardField", "publicationTitle") ||
      readItemFieldValue(item, "standardField", "bookTitle") ||
      readItemFieldValue(item, "standardField", "proceedingsTitle");
    snapshot.abstract = readItemFieldValue(
      item,
      "standardField",
      "abstractNote",
    );
    snapshot.doi = readItemFieldValue(item, "standardField", "DOI");
    try {
      const itemTypeID = (item as { itemTypeID?: number }).itemTypeID;
      if (
        typeof itemTypeID === "number" &&
        typeof Zotero !== "undefined" &&
        typeof Zotero.ItemTypes?.getName === "function"
      ) {
        snapshot.itemType = Zotero.ItemTypes.getName(itemTypeID) || "";
      }
    } catch {
      snapshot.itemType = "";
    }
  }

  for (const fieldName of inputs.itemFields || []) {
    const trimmed = fieldName.trim();
    if (!trimmed) continue;
    snapshot.itemFields[trimmed] = readItemFieldValue(
      item,
      "standardField",
      trimmed,
    );
  }

  const extraKeys = inputs.extraKeys || [];
  if (extraKeys.length > 0) {
    const rawExtra = readItemFieldValue(item, "standardField", "extra");
    const extraMap = parseExtraMap(rawExtra);
    for (const key of extraKeys) {
      const trimmed = key.trim();
      if (!trimmed) continue;
      const lower = trimmed.toLowerCase();
      const matchedEntry = Object.entries(extraMap).find(
        ([k]) => k.toLowerCase() === lower,
      );
      snapshot.extraValues[trimmed] = matchedEntry ? matchedEntry[1] : "";
    }
  }

  if (inputs.itemTags) {
    const tags = getItemTags(item);
    snapshot.itemTags = tags.join(", ");
  }

  if (inputs.libraryAllTags) {
    const excludePrefixes =
      options.excludeTagPrefixesOverride ?? collectExcludeTagPrefixes(template);
    const allTags = await listLibraryTags(item.libraryID, {
      excludePrefixes: excludePrefixes.length ? excludePrefixes : undefined,
    });
    snapshot.allTags = allTags.join(", ");
  }

  if (inputs.libraryAllCollections) {
    const filter =
      options.collectionFilterOverride ?? collectCollectionFilter(template);
    const nodes = listLibraryCollections(item.libraryID, filter);
    snapshot.allCollections = nodes.map((node) => node.path).join("\n");
  }

  if (inputs.existingNotes?.enabled) {
    const effectiveTemplate = options.inputsOverride
      ? { ...template, inputs }
      : template;
    const allowedRestrictedEndpointId =
      options.allowedRestrictedEndpointId !== undefined
        ? options.allowedRestrictedEndpointId
        : template.endpointId?.trim() || "";
    const notesResult = await readMatchingExistingNotes(
      item,
      effectiveTemplate,
      snapshot,
      allowedRestrictedEndpointId,
    );
    snapshot.existingNotes = notesResult.text;
    if (notesResult.consumedRestrictedEndpointId) {
      options.onRestrictedNoteConsumed?.(
        notesResult.consumedRestrictedEndpointId,
      );
    }
  }

  return snapshot;
}

async function extractRawAttachmentContent(
  item: Zotero.Item,
  abortSignal?: LLMAbortSignal,
  pdfModeOverride?: LLMPdfProcessMode,
  onProgress?: import("../pdfExtractor").PdfExtractionProgressCallback,
): Promise<ResolvedAnalyzableContent> {
  throwIfAborted(abortSignal);
  const enableSizeLimit = getPref("enablePdfSizeLimit");
  if (enableSizeLimit && (await PDFExtractor.hasPDFAttachment(item))) {
    const maxPdfSizeMB = parseFloat(String(getPref("maxPdfSizeMB") || "50"));
    const fileSizeMB = await PDFExtractor.getPdfFileSize(item);
    if (fileSizeMB > maxPdfSizeMB) {
      throw new Error(
        getString("note-generator-error-pdf-too-large", {
          args: { size: fileSizeMB.toFixed(1), max: maxPdfSizeMB },
        }),
      );
    }
  }

  const pdfMode: LLMPdfProcessMode = pdfModeOverride || "mineru";
  const preferBase64 = pdfMode === "base64";
  return ContentExtractor.extractAnalyzableContentFromItem(
    item,
    preferBase64,
    pdfMode,
    onProgress,
    { abortSignal },
  );
}

async function buildLoadedAttachmentPayload(
  extracted: ResolvedAnalyzableContent,
  pdfMode: LLMPdfProcessMode,
  includeImages: boolean,
  maxTextChars: number,
  maxImages: number,
): Promise<LoadedAttachmentPayload> {
  const warnings: string[] = [];
  let effectiveContent = extracted.content;
  let multimodalResult: MineruMultimodalBuildResult | undefined;
  let contentInput: LLMContentInput;

  if (extracted.textSource === "mineru-markdown" && !extracted.isBase64) {
    const cleanedMarkdown = PDFExtractor.cleanMarkdownText(extracted.content);
    const truncatedMeta = PDFExtractor.truncateTextWithMeta(
      cleanedMarkdown,
      maxTextChars,
    );
    effectiveContent = truncatedMeta.text;
    multimodalResult = await buildMineruMultimodalParts(
      effectiveContent,
      extracted.assets || [],
      { includeImages, maxTextChars: 0, maxImages },
    );
    const hasImages =
      includeImages &&
      multimodalResult.parts.some((part) => part.type === "image");
    contentInput = hasImages
      ? {
          kind: "multimodal",
          parts: multimodalResult.parts,
          fallbackText: multimodalResult.textOnlyFallback,
        }
      : {
          kind: "inline",
          content: multimodalResult.textOnlyFallback,
          isBase64: false,
          preserveFormatting: true,
        };
    if (truncatedMeta.truncated) {
      warnings.push(
        getString("llm-warning-text-truncated", {
          args: {
            original: truncatedMeta.originalLength,
            truncated: truncatedMeta.truncatedLength,
          },
        }),
      );
    }
    if (multimodalResult.stats.skippedOversized > 0) {
      warnings.push(
        getString("mineru-warning-oversized-images-skipped", {
          args: { count: multimodalResult.stats.skippedOversized },
        }),
      );
    }
  } else {
    contentInput = {
      kind: "inline",
      content: extracted.content,
      isBase64: extracted.isBase64,
    };
  }

  return {
    content: effectiveContent,
    isBase64: extracted.isBase64,
    textSource: extracted.textSource,
    assets: extracted.assets,
    missingAssetPaths: extracted.missingAssetPaths,
    pdfMode,
    includeImages,
    maxTextChars,
    maxImages,
    multimodalResult,
    contentInput,
    warnings,
  };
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

interface SlotResumeNoteBinding {
  action: WriteNoteAction;
  ownerStepId?: string;
}

function findSlotResumeNoteBinding(
  template: ProcessingTemplate,
): SlotResumeNoteBinding | null {
  const finalAction = template.finalActions.find(
    (action): action is WriteNoteAction =>
      action.type === "writeNote" &&
      action.enableSlotResume === true &&
      action.writeMode !== "append",
  );
  if (finalAction) {
    return { action: finalAction };
  }
  for (const step of template.steps) {
    const stepAction = (step.actions || []).find(
      (action): action is WriteNoteAction =>
        action.type === "writeNote" &&
        action.enableSlotResume === true &&
        action.writeMode !== "append",
    );
    if (stepAction) {
      return { action: stepAction, ownerStepId: step.id };
    }
  }
  return null;
}

function isStepManagedBySlotResume(
  step: TemplateStep,
  binding: SlotResumeNoteBinding | null,
): boolean {
  if (!binding) return false;
  if (binding.action.contentSource === "step") {
    const targetStepId = (
      binding.action.stepId ||
      binding.ownerStepId ||
      ""
    ).trim();
    return Boolean(targetStepId && step.id === targetStepId);
  }
  return step.includeInMergedOutput === true;
}

function normalizeSlotId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]+/g, "_");
}

function resolveChapterSlotId(
  stepId: string,
  chapterId: string,
  existingHtml: string,
): string {
  const candidates = [
    normalizeSlotId(`${stepId}_${chapterId}`),
    normalizeSlotId(`chapter_${chapterId}`),
    normalizeSlotId(chapterId),
  ];
  if (existingHtml) {
    for (const candidate of candidates) {
      if (getDeepReadSlotStatus(existingHtml, candidate) !== null) {
        return candidate;
      }
    }
  }
  return candidates[0];
}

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

async function executeActionList(params: {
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
  skipWriteNoteAction?: WriteNoteAction | null;
  existingNoteOverride?: Zotero.Item | null;
  existingNoteOverrideTarget?: WriteNoteAction | null;
}): Promise<TemplateActionResult[]> {
  const results: TemplateActionResult[] = [];
  for (const action of params.actions) {
    throwIfAborted(params.abortSignal);
    if (params.skipWriteNoteAction && action === params.skipWriteNoteAction) {
      results.push({
        type: "writeNote",
        status: "completed",
        noteId: params.existingNoteOverride?.id,
        detail: "slot-resume-updated",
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
        response: params.response,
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
  return results;
}

function buildContentInput(
  attachment: LoadedAttachmentPayload | null,
): LLMContentInput {
  if (attachment) {
    return attachment.contentInput;
  }
  return {
    kind: "text",
    text: "",
  };
}

function htmlInlineToMarkdown(html: string): string {
  let text = String(html ?? "");
  text = text.replace(
    /<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, label: string) => {
      const cleanLabel = htmlInlineToMarkdown(label).trim();
      const cleanHref = decodeMathHtmlEntities(href).trim();
      return cleanHref
        ? `[${cleanLabel || cleanHref}](${cleanHref})`
        : cleanLabel;
    },
  );
  text = text.replace(
    /<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi,
    (_m, inner: string) => {
      const content = htmlInlineToMarkdown(inner).trim();
      return content ? `**${content}**` : "";
    },
  );
  text = text.replace(
    /<(?:em|i)\b[^>]*>([\s\S]*?)<\/(?:em|i)>/gi,
    (_m, inner: string) => {
      const content = htmlInlineToMarkdown(inner).trim();
      return content ? `*${content}*` : "";
    },
  );
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/(?:p|div)>/gi, "\n\n");
  text = text.replace(/<[^>]+>/g, "");
  return decodeMathHtmlEntities(text);
}

function htmlBlockToMarkdown(html: string): string {
  const placeholders: string[] = [];
  const stash = (value: string): string => {
    const token = `__ZAB_MD_TOKEN_${placeholders.length}__`;
    placeholders.push(value);
    return token;
  };

  let text = String(html ?? "").replace(/\r\n?/g, "\n");
  text = text.replace(/<!--[\s\S]*?-->/g, "");

  // 保护块级/行内数学公式
  text = text.replace(
    /<pre\b[^>]*class="[^"]*\bmath\b[^"]*"[^>]*>([\s\S]*?)<\/pre>/gi,
    (_m, inner: string) => {
      const formula = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""))
        .trim()
        .replace(/^\$\$\s*/, "")
        .replace(/\s*\$\$$/, "");
      return stash(`\n\n$$\n${formula}\n$$\n\n`);
    },
  );
  text = text.replace(
    /<span\b[^>]*class="[^"]*\bmath\b[^"]*"[^>]*>([\s\S]*?)<\/span>/gi,
    (_m, inner: string) => {
      const formula = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""))
        .trim()
        .replace(/^\$+\s*/, "")
        .replace(/\s*\$+$/, "");
      return stash(`$${formula}$`);
    },
  );

  // 保护代码块与行内代码
  text = text.replace(
    /<pre\b[^>]*>\s*<code\b([^>]*)>([\s\S]*?)<\/code>\s*<\/pre>/gi,
    (_m, attrs: string, inner: string) => {
      const langMatch = attrs.match(/language-([A-Za-z0-9_+-]+)/i);
      const lang = langMatch ? langMatch[1] : "";
      const code = decodeMathHtmlEntities(
        inner.replace(/<[^>]+>/g, ""),
      ).replace(/\n$/, "");
      return stash(`\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`);
    },
  );
  text = text.replace(
    /<code\b[^>]*>([\s\S]*?)<\/code>/gi,
    (_m, inner: string) => {
      const code = decodeMathHtmlEntities(inner.replace(/<[^>]+>/g, ""));
      const fence = code.includes("`") ? "``" : "`";
      return stash(`${fence}${code}${fence}`);
    },
  );

  // 还原 GFM 表格
  text = text.replace(
    /<table\b[^>]*>([\s\S]*?)<\/table>/gi,
    (_m, tableHtml: string) => {
      const rows: string[][] = [];
      const rowMatches = tableHtml.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      for (const rowHtml of rowMatches) {
        const cells: string[] = [];
        const cellMatches =
          rowHtml.match(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi) || [];
        for (const cellHtml of cellMatches) {
          const inner = cellHtml
            .replace(/^<t[hd]\b[^>]*>/i, "")
            .replace(/<\/t[hd]>$/i, "");
          const cellText = htmlInlineToMarkdown(inner)
            .replace(/\n+/g, " ")
            .replace(/\|/g, "\\|")
            .trim();
          cells.push(cellText);
        }
        if (cells.length) rows.push(cells);
      }
      if (!rows.length) return "";
      const colCount = Math.max(...rows.map((r) => r.length));
      const padRow = (r: string[]) =>
        `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? "").join(" | ")} |`;
      const sep = `| ${Array.from({ length: colCount }, () => "---").join(" | ")} |`;
      const lines = [padRow(rows[0]), sep, ...rows.slice(1).map(padRow)];
      return stash(`\n\n${lines.join("\n")}\n\n`);
    },
  );

  // 标题
  text = text.replace(
    /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_m, levelStr: string, inner: string) => {
      const level = Math.max(1, Math.min(6, Number(levelStr) || 3));
      const content = htmlInlineToMarkdown(inner).replace(/\s+/g, " ").trim();
      return `\n\n${"#".repeat(level)} ${content}\n\n`;
    },
  );

  // 引用块
  text = text.replace(
    /<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi,
    (_m, inner: string) => {
      const innerMd = htmlBlockToMarkdown(inner);
      const quoted = innerMd
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
      return `\n\n${quoted}\n\n`;
    },
  );

  // 有序与无序列表
  text = text.replace(/<ol\b[^>]*>([\s\S]*?)<\/ol>/gi, (_m, inner: string) => {
    let idx = 0;
    const items = inner.replace(
      /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
      (_liMatch, liInner: string) => {
        idx++;
        const itemText = htmlInlineToMarkdown(liInner)
          .replace(/\n+/g, "\n   ")
          .trim();
        return `${idx}. ${itemText}\n`;
      },
    );
    return `\n\n${items.replace(/<[^>]+>/g, "").trim()}\n\n`;
  });
  text = text.replace(/<ul\b[^>]*>([\s\S]*?)<\/ul>/gi, (_m, inner: string) => {
    const items = inner.replace(
      /<li\b[^>]*>([\s\S]*?)<\/li>/gi,
      (_liMatch, liInner: string) => {
        const itemText = htmlInlineToMarkdown(liInner)
          .replace(/\n+/g, "\n  ")
          .trim();
        return `- ${itemText}\n`;
      },
    );
    return `\n\n${items.replace(/<[^>]+>/g, "").trim()}\n\n`;
  });

  text = text.replace(/<hr\s*\/?>/gi, "\n\n---\n\n");
  text = htmlInlineToMarkdown(text);

  for (let i = placeholders.length - 1; i >= 0; i--) {
    text = text.replace(`__ZAB_MD_TOKEN_${i}__`, () => placeholders[i]);
  }

  return text
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function extractSlotInnerMarkdown(
  noteHtml: string,
  slotId: string,
): string {
  const innerHtml = extractDoneDeepReadSlotHtml(noteHtml, slotId);
  if (!innerHtml) return "";
  const withoutSlotHeading = innerHtml.replace(
    /^\s*<h[23]\b[^>]*>[\s\S]*?<\/h[23]>\s*/i,
    "",
  );
  return htmlBlockToMarkdown(withoutSlotHeading);
}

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

function isSlotDoneInHtml(noteHtml: string, slotId: string): boolean {
  return isDeepReadSlotDone(noteHtml, slotId);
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
  const hasManagedChapterLoopStep = template.steps.some(
    (step) =>
      step.mode === "chapter_loop" &&
      isStepManagedBySlotResume(step, slotResumeBinding),
  );
  let resumableNote: { note: Zotero.Item; html: string } | null = null;

  if (
    !options.forceOverwrite &&
    slotResumeAction &&
    hasManagedChapterLoopStep
  ) {
    resumableNote = await findResumableTemplateNote({
      item: parentItem,
      templateId: template.id,
      titleTemplate: slotResumeAction.titleTemplate,
      context: contextSnapshot,
    });
  }

  const resumablePlanMeta = resumableNote?.html
    ? extractTemplatePlanMetadata(resumableNote.html)
    : null;
  const persistedRestrictedEndpointId =
    resumablePlanMeta?.restrictedEndpointId?.trim() || "";
  if (persistedRestrictedEndpointId) {
    const boundEndpointId = template.endpointId?.trim();
    if (boundEndpointId && boundEndpointId !== persistedRestrictedEndpointId) {
      // 模板已被显式改绑至其他端点时，放弃恢复原受限端点的槽位历史，从头安全重算
      resumableNote = null;
    }
  }

  // 3. 跳过规则判定（未命中续跑且非 forceOverwrite）
  if (!options.forceOverwrite && !resumableNote) {
    const skipResult = await evaluateSkipRules(
      template,
      parentItem,
      contextSnapshot,
    );
    if (skipResult.shouldSkip) {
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
  }

  if (resumableNote) {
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
    template.inputs.attachmentFulltext || pipelineContext?.hasSharedFulltext,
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
  const mergedEntries: Array<{
    step: TemplateStep;
    content: string;
    sectionTitle?: string;
  }> = [];
  let lastResponse: LLMResponse | undefined;
  let activeResumeNote: Zotero.Item | null = resumableNote?.note || null;
  let activeResumeHtml = resumableNote?.html || "";
  let slotNoteFinalized = false;
  const stepPlans: Record<string, ChapterInfo[]> = {};
  const existingPlanMeta = activeResumeHtml
    ? extractTemplatePlanMetadata(activeResumeHtml)
    : null;
  if (existingPlanMeta?.stepPlans) {
    Object.assign(stepPlans, existingPlanMeta.stepPlans);
  }
  const slotManagedStepIds = new Set<string>();
  const pendingSingleStepSlots: Array<{
    step: TemplateStep;
    slotId: string;
    title: string;
    output: string;
  }> = [];

  const isSlotResumeContentReady = (
    binding: SlotResumeNoteBinding | null,
  ): boolean => {
    if (!binding || !activeResumeNote) return false;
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

  const resolveSingleStepSlotId = (
    stepId: string,
    noteHtml: string,
  ): string => {
    const prefixed = normalizeSlotId(`step_${stepId}`);
    if (noteHtml && getDeepReadSlotStatus(noteHtml, prefixed) !== null) {
      return prefixed;
    }
    const raw = normalizeSlotId(stepId);
    if (noteHtml && getDeepReadSlotStatus(noteHtml, raw) !== null) {
      return raw;
    }
    return prefixed;
  };

  const buildUpcomingSingleSlots = (
    currentStepIndex: number,
    noteHtml: string,
  ): AppendTemplateSlotItem[] => {
    if (
      !slotResumeBinding ||
      slotResumeBinding.action.contentSource === "step"
    ) {
      return [];
    }
    const items: AppendTemplateSlotItem[] = [];
    for (let i = currentStepIndex + 1; i < template.steps.length; i++) {
      const candidate = template.steps[i];
      if (candidate.mode === "chapter_loop") {
        break;
      }
      if (candidate.mode !== "single" || !candidate.includeInMergedOutput) {
        continue;
      }
      const title =
        buildStepSectionTitle(candidate, contextSnapshot)
          .replace(/^#+\s*/, "")
          .trim() || candidate.name;
      items.push({
        id: resolveSingleStepSlotId(candidate.id, noteHtml),
        title,
        headingLevel: 2,
      });
    }
    return items;
  };

  const totalSteps = template.steps.length;

  for (let stepIndex = 0; stepIndex < totalSteps; stepIndex++) {
    const step = template.steps[stepIndex];
    throwIfAborted(options.abortSignal);
    const stepBaseProgress = 20 + Math.round((stepIndex / totalSteps) * 65);
    contextSnapshot.stepName = step.name;

    if (step.mode === "chapter_loop") {
      const cfg = step.chapterConfig;
      if (!cfg) {
        throw new Error(
          getString("template-error-invalid-template", {
            args: { reason: `chapter_loop step "${step.id}" missing config` },
          }),
        );
      }

      const maxChapters = clampDeepReadChapterLimit(cfg.maxChapters || 12);

      // 6a. 读取或规划章节结构 JSON
      let chapters: ChapterInfo[] = [];
      let restoredFromPlanMeta = false;
      if (activeResumeHtml) {
        const planMeta = extractTemplatePlanMetadata(activeResumeHtml);
        if (planMeta?.stepPlans?.[step.id]?.length) {
          chapters = planMeta.stepPlans[step.id];
          restoredFromPlanMeta = true;
        } else if (
          planMeta?.chapters?.length &&
          (!planMeta.stepId || planMeta.stepId === step.id)
        ) {
          chapters = planMeta.chapters;
          restoredFromPlanMeta = true;
        }
      }

      if (!chapters.length) {
        options.onProgress?.({
          stage: "chapter-planning",
          progress: stepBaseProgress,
          message: getString("template-progress-chapter-planning", {
            args: { step: step.name },
          }),
          stepId: step.id,
          stepName: step.name,
        });

        const planningPreference = cfg.planningPreference?.trim() || "";
        const resolveCurrentHeadingTree = () => {
          const tree =
            attachmentPayload?.textSource === "mineru-markdown" &&
            !attachmentPayload.isBase64
              ? parseMarkdownHeadingTree(attachmentPayload.content)
              : null;
          const text = tree?.usable ? formatHeadingTreeForPlanning(tree) : "";
          return {
            tree,
            text,
            usable: Boolean(tree?.usable && text),
          };
        };

        const runChapterPlanAttempt = async (allowHeadingTree: boolean) => {
          let lastUsedHeadingTree = false;
          let lastHeadingTree: ReturnType<
            typeof parseMarkdownHeadingTree
          > | null = null;

          // 在 buildPlanRequest 内动态基于最新 attachmentPayload / prefixPlan 生成，
          // 确保脱离显式绑定伙伴后不会残留对方专属全文的标题树预览。
          const buildPlanRequest = (
            withResponseFormat: boolean,
          ): LLMChatRequest => {
            const currentTree = allowHeadingTree
              ? resolveCurrentHeadingTree()
              : { tree: null, text: "", usable: false };
            const effectiveUseHeadingTree = Boolean(
              allowHeadingTree && currentTree.usable,
            );
            lastUsedHeadingTree = effectiveUseHeadingTree;
            lastHeadingTree = effectiveUseHeadingTree ? currentTree.tree : null;

            const systemPrompt = effectiveUseHeadingTree
              ? buildChapterPlanningSystemPrompt({
                  maxChapters,
                  planningPreference,
                  hasHeadingTree: true,
                })
              : prefixPlan.systemPrompt;
            const userPrompt = buildChapterPlanningUserPrompt({
              title: contextSnapshot.title,
              abstract: contextSnapshot.abstract,
              headingTreeText: effectiveUseHeadingTree
                ? currentTree.text
                : undefined,
              maxChapters,
              planningPreference,
              includeRules: !effectiveUseHeadingTree,
            });
            return {
              content: effectiveUseHeadingTree
                ? { kind: "text", text: "" }
                : buildContentInput(attachmentPayload),
              skipOutputLanguage: true,
              conversation: [{ role: "user", content: userPrompt }],
              generation: {
                systemPrompt,
                ...(effectiveUseHeadingTree
                  ? {}
                  : {
                      ...(prefixPlan.staticPrefixBlocks
                        ? { staticPrefixBlocks: prefixPlan.staticPrefixBlocks }
                        : {}),
                      ...(prefixPlan.postDocumentPrefix
                        ? { postDocumentPrefix: prefixPlan.postDocumentPrefix }
                        : {}),
                      promptCacheKey: prefixPlan.promptCacheKey,
                    }),
                ...(withResponseFormat
                  ? {
                      responseFormat: buildChapterPlanResponseFormat(
                        effectiveUseHeadingTree,
                      ),
                    }
                  : {}),
                reasoningEffort: template.generationOverrides?.reasoningEffort,
              },
              transport: { abortSignal: options.abortSignal },
            };
          };

          let response: LLMResponse;
          try {
            response = await callModelChatIsolated(() =>
              buildPlanRequest(true),
            );
          } catch (error) {
            if (
              !isAbortError(error, options.abortSignal) &&
              isStructuredOutputUnsupportedError(error)
            ) {
              response = await callModelChatIsolated(() =>
                buildPlanRequest(false),
              );
            } else {
              throw error;
            }
          }

          recordResponse(response);
          return {
            response,
            parsed: parseChapterStructureResult(response.text, maxChapters),
            usedHeadingTree: lastUsedHeadingTree,
            headingTree: lastHeadingTree,
          };
        };

        const initialHeadingTree = resolveCurrentHeadingTree();
        let attempt = initialHeadingTree.usable
          ? await runChapterPlanAttempt(true)
          : await runChapterPlanAttempt(false);

        let usedHeadingTree = false;
        let usedHeadingTreeData = attempt.headingTree;
        if (attempt.usedHeadingTree) {
          if (attempt.parsed.status === "chapters") {
            usedHeadingTree = true;
          } else {
            attempt = await runChapterPlanAttempt(false);
            usedHeadingTreeData = attempt.headingTree;
          }
        }

        lastResponse = attempt.response;
        const parsed = attempt.parsed;

        if (parsed.status === "empty") {
          throw Object.assign(
            new Error(getString("template-error-chapter-planning-empty")),
            {
              name: "TemplateChapterPlanningEmptyError",
              suppressTaskRetry: true,
            },
          );
        }

        if (parsed.status === "invalid") {
          const preview = attempt.response.text
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 400);
          throw Object.assign(
            new Error(
              `${getString("template-error-chapter-planning")}\n${preview || "(empty response)"}`,
            ),
            { name: "TemplateChapterPlanningError", suppressTaskRetry: true },
          );
        }

        chapters = parsed.chapters.slice(0, maxChapters);
        if (usedHeadingTree && usedHeadingTreeData) {
          chapters = enrichChaptersWithHeadingTree(
            chapters,
            usedHeadingTreeData,
          );
        }

        if (cfg.confirmChaptersBeforeRun === true && !restoredFromPlanMeta) {
          options.onProgress?.({
            stage: "chapter-confirming",
            progress: stepBaseProgress,
            message: getString("template-progress-chapter-confirming", {
              args: { step: step.name },
            }),
            stepId: step.id,
            stepName: step.name,
          });
          const request = {
            itemTitle: contextSnapshot.title || template.name,
            stepId: step.id,
            stepName: step.name,
            chapters,
            maxChapters,
            usedHeadingTree,
          };
          let confirmed: ChapterInfo[] | null;
          if (options.confirmChapters) {
            confirmed = await options.confirmChapters(request);
          } else if (
            typeof Zotero !== "undefined" &&
            typeof Zotero.getMainWindow === "function"
          ) {
            const { openChapterConfirmDialog } =
              await import("../views/ChapterConfirmDialog");
            confirmed = await openChapterConfirmDialog({
              itemTitle: request.itemTitle,
              stepName: request.stepName,
              chapters: request.chapters,
              maxChapters: request.maxChapters,
              usedHeadingTree: request.usedHeadingTree,
              abortSignal: options.abortSignal,
            });
          } else {
            confirmed = chapters;
          }

          if (!confirmed || confirmed.length === 0) {
            throw Object.assign(
              new Error(getString("template-error-chapter-confirm-cancelled")),
              {
                name: "AbortError",
                suppressTaskRetry: true,
                chapterConfirmCancelled: true,
              },
            );
          }
          chapters = confirmed;
        }
      }

      stepPlans[step.id] = chapters;

      // 6b. 若启用 zab:slot 续跑且尚未创建骨架笔记，创建或无损补齐之
      const chapterManagedBySlot = isStepManagedBySlotResume(
        step,
        slotResumeBinding,
      );
      const stepSectionHeading = buildStepSectionTitle(step, contextSnapshot)
        .replace(/^#+\s*/, "")
        .trim();
      const chapterHeadingLevel: 2 | 3 = stepSectionHeading ? 3 : 2;
      const plannedSlots: DeepReadSlot[] = chapters.map((chapter, idx) => {
        const chapterIndex = idx + 1;
        const chapterId = chapter.id || `ch${chapterIndex}`;
        const slotId = resolveChapterSlotId(
          step.id,
          chapterId,
          chapterManagedBySlot ? activeResumeHtml : "",
        );
        const sectionTitle = buildChapterSectionTitle(
          step,
          chapter,
          chapterIndex,
          contextSnapshot,
        );
        return {
          id: slotId,
          title: sectionTitle.replace(/^#+\s*/, "").trim(),
          prompt: renderTemplateString(step.promptTemplate, contextSnapshot, {
            stepName: step.name,
            chapter_index: String(chapterIndex),
            chapter_title_zh: chapter.chapter_title_zh || "",
            chapter_title_en: chapter.chapter_title_en || "",
          }),
          phaseId: step.id,
          phaseTitle: step.name,
          phaseType:
            cfg.contextPolicy === "none" ? "independent" : "sequential_dynamic",
          status: "pending",
          headingLevel: chapterHeadingLevel,
          ...(stepSectionHeading ? { sectionHeading: stepSectionHeading } : {}),
        };
      });

      if (chapterManagedBySlot && slotResumeAction) {
        const noteTitle =
          renderTemplateString(
            slotResumeAction.titleTemplate,
            contextSnapshot,
          ).trim() ||
          contextSnapshot.title ||
          template.name;
        const upcomingSingleSlots = buildUpcomingSingleSlots(
          stepIndex,
          activeResumeHtml,
        );
        const priorSingleSlots: AppendTemplateSlotItem[] =
          pendingSingleStepSlots.map((entry) => ({
            id: entry.slotId,
            title: entry.title,
            headingLevel: 2,
          }));
        const allInitialSlots: AppendTemplateSlotItem[] = [
          ...priorSingleSlots,
          ...plannedSlots.map((slot) => ({
            id: slot.id,
            title: slot.title,
            headingLevel: slot.headingLevel,
            sectionHeading: slot.sectionHeading,
          })),
          ...upcomingSingleSlots,
        ];

        const activeRestrictedEndpointId =
          session.consumedPinnedEndpointId ||
          existingPlanMeta?.restrictedEndpointId;

        if (!activeResumeNote || !hasDeepReadV2Slots(activeResumeHtml)) {
          let skeletonHtml = buildTemplateChapterSkeletonHtml({
            title: noteTitle,
            templateId: template.id,
            stepId: step.id,
            chapters,
            stepPlans,
            restrictedEndpointId: activeRestrictedEndpointId,
            slots: allInitialSlots,
          });
          for (const entry of pendingSingleStepSlots) {
            skeletonHtml = fillDeepReadSlot(
              skeletonHtml,
              entry.slotId,
              entry.output,
              entry.title,
              "done",
              2,
            );
            slotManagedStepIds.add(entry.step.id);
          }
          pendingSingleStepSlots.length = 0;
          const overwriteTarget =
            activeResumeNote ||
            (slotResumeAction.writeMode === "overwrite"
              ? await findMatchingTemplateNoteForOverwrite({
                  item: parentItem,
                  templateId: template.id,
                  titleTemplate: slotResumeAction.titleTemplate,
                  context: contextSnapshot,
                })
              : null);
          activeResumeNote = await saveTemplateSkeletonNote({
            item: parentItem,
            templateId: template.id,
            title: noteTitle,
            html: skeletonHtml,
            noteTags: slotResumeAction.noteTags,
            existingNote: overwriteTarget,
          });
          activeResumeHtml = skeletonHtml;
        } else {
          activeResumeHtml = await updateTemplateSlotNote({
            parentItem,
            templateId: template.id,
            note: activeResumeNote,
            updater: (html) => {
              const withSlots = appendTemplateSlotsToNoteHtml(
                html,
                allInitialSlots,
              );
              return upsertTemplatePlanMetadataComment(withSlots, {
                templateId: template.id,
                stepId: existingPlanMeta?.stepId || step.id,
                chapters: existingPlanMeta?.chapters?.length
                  ? existingPlanMeta.chapters
                  : chapters,
                stepPlans,
                restrictedEndpointId: activeRestrictedEndpointId,
              });
            },
          });
        }
        slotManagedStepIds.add(step.id);
      }

      // 6c. 逐章执行（支持 full_history / none 与独立章节先预热首章再并发）
      const isFullHistory = cfg.contextPolicy !== "none";
      const chapterResults: TemplateChapterResult[] = new Array(
        chapters.length,
      );
      const history: ConversationMessage[] = [];

      const runSingleChapter = async (
        idx: number,
        batchControl?: {
          signal: LLMAbortSignal;
          hasError: () => boolean;
          recordFailure: (error: unknown) => void;
        },
      ): Promise<void> => {
        const effectiveSignal = batchControl?.signal ?? options.abortSignal;
        const chapter = chapters[idx];
        const slot = plannedSlots[idx];
        const chapterIndex = idx + 1;
        const sectionTitle = buildChapterSectionTitle(
          step,
          chapter,
          chapterIndex,
          contextSnapshot,
        );
        let markedRunning = false;
        let slotWriteFailed = false;

        try {
          const buildChapterPrompt = () => {
            const rendered = renderTemplateStringWithDedup(
              step.promptTemplate,
              contextSnapshot,
              {
                stepName: step.name,
                chapter_index: String(chapterIndex),
                chapter_title_zh: chapter.chapter_title_zh || "",
                chapter_title_en: chapter.chapter_title_en || "",
              },
              prefixPlan.injectedLargeVars,
            );
            return idx === 0 || !isFullHistory
              ? withDynamicHeader(prefixPlan.dynamicHeader, rendered)
              : rendered;
          };

          if (
            chapterManagedBySlot &&
            activeResumeNote &&
            activeResumeHtml &&
            isSlotDoneInHtml(activeResumeHtml, slot.id)
          ) {
            const existingContent = extractSlotInnerMarkdown(
              activeResumeHtml,
              slot.id,
            );
            if (existingContent && isFullHistory) {
              history.push(
                { role: "user", content: buildChapterPrompt() },
                { role: "assistant", content: existingContent },
              );
            }
            chapterResults[idx] = {
              chapter,
              index: chapterIndex,
              slotId: slot.id,
              sectionTitle,
              output: existingContent,
              status: "resumed",
            };
            return;
          }

          throwIfAborted(effectiveSignal);
          options.onProgress?.({
            stage: "chapter",
            progress:
              stepBaseProgress +
              Math.round(
                ((idx + 0.5) / Math.max(1, chapters.length)) *
                  (65 / totalSteps),
              ),
            message: getString("template-progress-chapter-item", {
              args: {
                step: step.name,
                index: chapterIndex,
                total: chapters.length,
                title:
                  chapter.chapter_title_zh ||
                  chapter.chapter_title_en ||
                  `Ch ${chapterIndex}`,
              },
            }),
            stepId: step.id,
            stepName: step.name,
            chapterIndex,
            chapterTotal: chapters.length,
            chapterTitle: chapter.chapter_title_zh || chapter.chapter_title_en,
          });

          if (chapterManagedBySlot && activeResumeNote) {
            throwIfAborted(effectiveSignal);
            try {
              activeResumeHtml = await updateTemplateSlotNote({
                parentItem,
                templateId: template.id,
                note: activeResumeNote,
                updater: (html) =>
                  markDeepReadSlotRunning(
                    html,
                    slot.id,
                    slot.title,
                    chapterHeadingLevel,
                  ),
              });
              markedRunning = true;
            } catch (slotErr) {
              slotWriteFailed = true;
              throw slotErr;
            }
          }

          let sentChapterPrompt = "";
          throwIfAborted(effectiveSignal);
          const response = await callModelChatIsolated(() => {
            sentChapterPrompt = buildChapterPrompt();
            const conversation: ConversationMessage[] = isFullHistory
              ? [...history, { role: "user", content: sentChapterPrompt }]
              : [{ role: "user", content: sentChapterPrompt }];
            return {
              content: buildContentInput(attachmentPayload),
              conversation,
              outputLanguage: template.outputLanguage,
              generation: {
                ...template.generationOverrides,
                systemPrompt: prefixPlan.systemPrompt,
                ...(prefixPlan.staticPrefixBlocks
                  ? { staticPrefixBlocks: prefixPlan.staticPrefixBlocks }
                  : {}),
                ...(prefixPlan.postDocumentPrefix
                  ? { postDocumentPrefix: prefixPlan.postDocumentPrefix }
                  : {}),
                outputLanguagePlacement: prefixPlan.outputLanguagePlacement,
                promptCacheKey: prefixPlan.promptCacheKey,
              },
              transport: { abortSignal: effectiveSignal },
              onProgress: (chunk) => options.onStreamChunk?.(chunk, step.id),
            };
          });
          throwIfAborted(effectiveSignal);
          recordResponse(response);
          lastResponse = response;
          const chapterOutput = response.text.trim();

          if (isFullHistory) {
            history.push(
              { role: "user", content: sentChapterPrompt },
              { role: "assistant", content: chapterOutput },
            );
          }

          if (chapterManagedBySlot && activeResumeNote) {
            throwIfAborted(effectiveSignal);
            try {
              activeResumeHtml = await updateTemplateSlotNote({
                parentItem,
                templateId: template.id,
                note: activeResumeNote,
                updater: (html) => {
                  const filled = fillDeepReadSlot(
                    html,
                    slot.id,
                    chapterOutput,
                    slot.title,
                    "done",
                    chapterHeadingLevel,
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
            } catch (slotErr) {
              slotWriteFailed = true;
              throw slotErr;
            }
          }

          chapterResults[idx] = {
            chapter,
            index: chapterIndex,
            slotId: slot.id,
            sectionTitle,
            output: chapterOutput,
            status: "completed",
          };
        } catch (error) {
          if (batchControl) {
            if (isAbortError(error, effectiveSignal)) {
              // 并发兄弟章节被连带中止时，交由 Promise.allSettled 收尾阶段统一重置 running 槽位。
              throw error;
            }
            if (!batchControl.hasError()) {
              batchControl.recordFailure(error);
            }
            if (
              chapterManagedBySlot &&
              activeResumeNote &&
              markedRunning &&
              !slotWriteFailed
            ) {
              const message =
                error instanceof Error ? error.message : String(error);
              try {
                activeResumeHtml = await updateTemplateSlotNote({
                  parentItem,
                  templateId: template.id,
                  note: activeResumeNote,
                  updater: (html) =>
                    fillDeepReadSlot(
                      html,
                      slot.id,
                      message,
                      slot.title,
                      "error",
                      chapterHeadingLevel,
                    ),
                });
              } catch {
                // 不以次生写笔记错误覆盖 firstError。
              }
            }
            throw error;
          }

          if (chapterManagedBySlot && activeResumeNote && markedRunning) {
            if (isAbortError(error, options.abortSignal) || slotWriteFailed) {
              try {
                activeResumeHtml = await updateTemplateSlotNote({
                  parentItem,
                  templateId: template.id,
                  note: activeResumeNote,
                  updater: (html) => resetRunningDeepReadSlots(html),
                });
              } catch {
                // 保持原始中止或写槽位错误。
              }
            } else {
              const message =
                error instanceof Error ? error.message : String(error);
              try {
                activeResumeHtml = await updateTemplateSlotNote({
                  parentItem,
                  templateId: template.id,
                  note: activeResumeNote,
                  updater: (html) =>
                    fillDeepReadSlot(
                      html,
                      slot.id,
                      message,
                      slot.title,
                      "error",
                      chapterHeadingLevel,
                    ),
                });
              } catch {
                // 写入 error 槽位失败时降级重置 running 状态，避免残留运行中标记，同时保持原始模型错误。
                try {
                  activeResumeHtml = await updateTemplateSlotNote({
                    parentItem,
                    templateId: template.id,
                    note: activeResumeNote,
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
      };

      const concurrency =
        cfg.contextPolicy === "none" && cfg.concurrency
          ? Math.max(1, Math.min(8, Math.round(cfg.concurrency)))
          : 1;

      if (concurrency > 1) {
        const pendingIndices: number[] = [];
        for (let idx = 0; idx < chapters.length; idx++) {
          const slot = plannedSlots[idx];
          if (
            chapterManagedBySlot &&
            activeResumeNote &&
            activeResumeHtml &&
            isSlotDoneInHtml(activeResumeHtml, slot.id)
          ) {
            await runSingleChapter(idx);
          } else {
            pendingIndices.push(idx);
          }
        }
        if (pendingIndices.length > 0) {
          // 先串行执行首个未完成章节以完成论文前缀缓存预热，再并发执行其余章节
          const warmupIdx = pendingIndices.shift()!;
          await runSingleChapter(warmupIdx);
        }
        if (pendingIndices.length > 0) {
          const createLinkedBatchController = () => {
            const listeners: Array<() => void> = [];
            let aborted = false;
            let reason: unknown;
            const signal: LLMAbortSignal = {
              get aborted() {
                return aborted;
              },
              get reason() {
                return reason;
              },
              addEventListener(type: "abort", listener: () => void) {
                if (type !== "abort") return;
                if (aborted) listener();
                else listeners.push(listener);
              },
              removeEventListener(type: "abort", listener: () => void) {
                if (type !== "abort") return;
                const pos = listeners.indexOf(listener);
                if (pos >= 0) listeners.splice(pos, 1);
              },
            };
            const abort = (nextReason?: unknown) => {
              if (aborted) return;
              aborted = true;
              reason = nextReason;
              for (const listener of [...listeners]) {
                try {
                  listener();
                } catch {
                  // Ignore listener errors during cascading abort.
                }
              }
              listeners.length = 0;
            };
            const parentSignal = options.abortSignal;
            const onParentAbort = () =>
              abort((parentSignal as { reason?: unknown })?.reason);
            if (parentSignal) {
              if (parentSignal.aborted) {
                onParentAbort();
              } else {
                parentSignal.addEventListener?.("abort", onParentAbort);
              }
            }
            return {
              signal,
              abort,
              dispose: () => {
                parentSignal?.removeEventListener?.("abort", onParentAbort);
              },
            };
          };

          const batchAbort = createLinkedBatchController();
          let hasError = false;
          let firstError: unknown;
          const batchControl = {
            signal: batchAbort.signal,
            hasError: () => hasError,
            recordFailure: (error: unknown) => {
              if (!hasError) {
                hasError = true;
                firstError = error;
                batchAbort.abort(error);
              }
            },
          };

          let nextPos = 0;
          const workerCount = Math.min(concurrency, pendingIndices.length);
          const workers = Array.from({ length: workerCount }, async () => {
            while (
              nextPos < pendingIndices.length &&
              !hasError &&
              !batchAbort.signal.aborted
            ) {
              const targetIdx = pendingIndices[nextPos++];
              await runSingleChapter(targetIdx, batchControl);
            }
          });
          const settled = await Promise.allSettled(workers);
          batchAbort.dispose();

          const rejected = settled.find(
            (item): item is PromiseRejectedResult => item.status === "rejected",
          );
          if (hasError || rejected) {
            if (chapterManagedBySlot && activeResumeNote) {
              try {
                activeResumeHtml = await updateTemplateSlotNote({
                  parentItem,
                  templateId: template.id,
                  note: activeResumeNote,
                  updater: (html) => resetRunningDeepReadSlots(html),
                });
              } catch {
                // 不以次生写笔记错误覆盖 firstError。
              }
            }
            throw hasError ? firstError : rejected!.reason;
          }
        }
      } else {
        for (let idx = 0; idx < chapters.length; idx++) {
          await runSingleChapter(idx);
        }
      }

      const chapterBlocks = chapterResults
        .map((res) => formatMergedSection(res.sectionTitle, res.output))
        .join("\n\n")
        .trim();
      const combinedChapterMarkdown = stepSectionHeading
        ? formatMergedSection(`## ${stepSectionHeading}`, chapterBlocks)
        : chapterBlocks;

      contextSnapshot.stepOutputs[step.id] = combinedChapterMarkdown;
      contextSnapshot.previousOutput = combinedChapterMarkdown;
      mergedEntries.push({
        step,
        content: combinedChapterMarkdown,
      });

      const currentMerged = assembleMergedOutput(mergedEntries);
      contextSnapshot.mergedOutput = currentMerged;

      const shouldFinalizeStepOwnedSlot =
        Boolean(
          slotResumeBinding &&
          slotResumeAction &&
          activeResumeNote &&
          slotResumeBinding.ownerStepId === step.id &&
          step.actions?.includes(slotResumeAction),
        ) && isSlotResumeContentReady(slotResumeBinding);

      if (
        shouldFinalizeStepOwnedSlot &&
        !slotNoteFinalized &&
        slotResumeAction &&
        activeResumeNote
      ) {
        activeResumeHtml = await finalizeTemplateSlotNote({
          parentItem,
          templateId: template.id,
          note: activeResumeNote,
          noteTags: slotResumeAction.noteTags,
          response: lastResponse,
        });
        slotNoteFinalized = true;
      }

      const stepActionResults = await executeActionList({
        template,
        item: parentItem,
        actions: step.actions || [],
        contextSnapshot,
        step,
        stepOutputs: contextSnapshot.stepOutputs,
        mergedOutput: currentMerged,
        response: lastResponse,
        abortSignal: options.abortSignal,
        actionHandlers: options.actionHandlers,
        skipWriteNoteAction: shouldFinalizeStepOwnedSlot
          ? slotResumeAction
          : null,
        existingNoteOverride: activeResumeNote,
        existingNoteOverrideTarget: slotResumeAction,
      });

      stepResults.push({
        stepId: step.id,
        stepName: step.name,
        mode: step.mode,
        output: combinedChapterMarkdown,
        sectionTitle: stepSectionHeading
          ? `## ${stepSectionHeading}`
          : undefined,
        includedInMergedOutput: step.includeInMergedOutput,
        chapters: chapterResults,
        actionResults: stepActionResults,
        response: lastResponse,
      });
      continue;
    }

    // single 步骤
    const renderedSectionTitle = buildStepSectionTitle(step, contextSnapshot);
    const singleSlotTitle =
      renderedSectionTitle.replace(/^#+\s*/, "").trim() || step.name;
    const managedBySlot = isStepManagedBySlotResume(step, slotResumeBinding);
    const singleSlotId = managedBySlot
      ? resolveSingleStepSlotId(step.id, activeResumeHtml)
      : "";

    const runSingleStepActions = async (
      currentMerged: string,
      stepResponse: LLMResponse | undefined,
    ) => {
      const shouldFinalizeStepOwnedSlot =
        Boolean(
          slotResumeBinding &&
          slotResumeAction &&
          activeResumeNote &&
          slotResumeBinding.ownerStepId === step.id &&
          step.actions?.includes(slotResumeAction),
        ) && isSlotResumeContentReady(slotResumeBinding);

      if (
        shouldFinalizeStepOwnedSlot &&
        !slotNoteFinalized &&
        slotResumeAction &&
        activeResumeNote
      ) {
        activeResumeHtml = await finalizeTemplateSlotNote({
          parentItem,
          templateId: template.id,
          note: activeResumeNote,
          noteTags: slotResumeAction.noteTags,
          response: stepResponse,
        });
        slotNoteFinalized = true;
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
        skipWriteNoteAction: shouldFinalizeStepOwnedSlot
          ? slotResumeAction
          : null,
        existingNoteOverride: activeResumeNote,
        existingNoteOverrideTarget: slotResumeAction,
      });
    };

    if (
      managedBySlot &&
      activeResumeNote &&
      activeResumeHtml &&
      isSlotDoneInHtml(activeResumeHtml, singleSlotId)
    ) {
      const resumedOutput = extractSlotInnerMarkdown(
        activeResumeHtml,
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
      const stepActionResults = await runSingleStepActions(
        currentMerged,
        lastResponse,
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
      continue;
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

    if (managedBySlot && activeResumeNote) {
      activeResumeHtml = await updateTemplateSlotNote({
        parentItem,
        templateId: template.id,
        note: activeResumeNote,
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
          prefixPlan.dynamicHeader,
          renderTemplateStringWithDedup(
            step.promptTemplate,
            contextSnapshot,
            undefined,
            prefixPlan.injectedLargeVars,
          ),
        ),
        content: buildContentInput(attachmentPayload),
        generation: {
          ...template.generationOverrides,
          systemPrompt: prefixPlan.systemPrompt,
          ...(prefixPlan.staticPrefixBlocks
            ? { staticPrefixBlocks: prefixPlan.staticPrefixBlocks }
            : {}),
          ...(prefixPlan.postDocumentPrefix
            ? { postDocumentPrefix: prefixPlan.postDocumentPrefix }
            : {}),
          outputLanguagePlacement: prefixPlan.outputLanguagePlacement,
          promptCacheKey: prefixPlan.promptCacheKey,
        },
        transport: { abortSignal: options.abortSignal },
        onProgress: (chunk) => options.onStreamChunk?.(chunk, step.id),
      }));
      recordResponse(response);
      lastResponse = response;
      outputText = response.text.trim();

      if (managedBySlot && activeResumeNote) {
        activeResumeHtml = await updateTemplateSlotNote({
          parentItem,
          templateId: template.id,
          note: activeResumeNote,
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
      if (managedBySlot && activeResumeNote) {
        if (isAbortError(error, options.abortSignal)) {
          try {
            activeResumeHtml = await updateTemplateSlotNote({
              parentItem,
              templateId: template.id,
              note: activeResumeNote,
              updater: (html) => resetRunningDeepReadSlots(html),
            });
          } catch {
            // 保持原始中止错误。
          }
        } else {
          const message =
            error instanceof Error ? error.message : String(error);
          try {
            activeResumeHtml = await updateTemplateSlotNote({
              parentItem,
              templateId: template.id,
              note: activeResumeNote,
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
              activeResumeHtml = await updateTemplateSlotNote({
                parentItem,
                templateId: template.id,
                note: activeResumeNote,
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

    const stepActionResults = await runSingleStepActions(
      currentMerged,
      response,
    );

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
      activeResumeNote,
    ) && isSlotResumeContentReady(slotResumeBinding);

  if (
    shouldFinalizeFinalSlotNote &&
    !slotNoteFinalized &&
    slotResumeAction &&
    activeResumeNote
  ) {
    activeResumeHtml = await finalizeTemplateSlotNote({
      parentItem,
      templateId: template.id,
      note: activeResumeNote,
      noteTags: slotResumeAction.noteTags,
      response: lastResponse,
    });
    slotNoteFinalized = true;
  }

  const finalActionResults = await executeActionList({
    template,
    item: parentItem,
    actions: template.finalActions || [],
    contextSnapshot,
    stepOutputs: contextSnapshot.stepOutputs,
    mergedOutput,
    response: lastResponse,
    abortSignal: options.abortSignal,
    actionHandlers: options.actionHandlers,
    skipWriteNoteAction: shouldFinalizeFinalSlotNote ? slotResumeAction : null,
    existingNoteOverride: activeResumeNote,
    existingNoteOverrideTarget: slotResumeAction,
  });

  options.onProgress?.({
    stage: "completed",
    progress: 100,
    message: getString("template-progress-completed", {
      args: { name: template.name },
    }),
  });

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
    resumed: Boolean(resumableNote),
    mergedOutput,
    stepResults,
    actionResults: finalActionResults,
    contextSnapshot,
    lastResponse,
    ...(usageSummary ? { usageSummary } : {}),
    ...(collectedWarnings.length > 0 ? { warnings: collectedWarnings } : {}),
  };
}
