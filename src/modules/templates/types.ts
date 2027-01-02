import type { ChapterInfo } from "../../utils/prompts";
import type { LLMAbortSignal, LLMResponse } from "../llmproviders/types";
import type { CollectionNode, TaxonomyWriteMode } from "../zoteroItemTaxonomy";
import type { NoteTag } from "../aiNoteClassifier";
import type { LLMGenerationOptions } from "../llmService";
import type { LLMPdfProcessMode } from "../llmEndpointManager";

export const TEMPLATE_NOTE_TAG_PREFIX = "AI-Template:";
export const PROCESSING_TEMPLATE_EXPORT_SCHEMA =
  "zotero-aiuto.processing-template";
export const PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA =
  "zotero-aiuto.processing-templates";
export const PROCESSING_TEMPLATE_EXPORT_VERSION = 1;

export type FieldTargetType = "standardField" | "extraKey";
export type FieldWriteMode = "overwrite" | "append" | "fillEmpty";
export type WriteFieldActionMode = "text" | "json";
export type NoteWriteMode = "overwrite" | "append" | "createNew";
export type MarkdownSaveDestination = "localFolder" | "attachment";
export type MarkdownWriteMode = "overwrite" | "append" | "createNew";
export type ActionContentSource = "merged" | "step";
export type ChapterContextPolicy = "full_history" | "none";
export type TemplateSystemPromptMode = "inherit" | "append" | "override";
export type SkipRuleLogic = "OR" | "AND";

export interface TemplateExistingNotesInput {
  enabled: boolean;
  /** 按标题模板或正则筛选需要注入的前置笔记 */
  titlePattern?: string;
  /** 默认按简单包含/模板匹配，也可设为 regex */
  matchMode?: "template" | "regex";
  maxChars?: number;
}

export interface TemplateInputs {
  /** 条目标题、作者、年份、期刊、DOI、摘要等基础元数据 */
  metadataAndAbstract: boolean;
  /** 指定读取的 Zotero 标准字段名（如 shortTitle、extra、archive） */
  itemFields: string[];
  /** 指定从 Extra 解析的自定义键（Key: Value） */
  extraKeys: string[];
  /** 读取条目已有子笔记内容 */
  existingNotes?: TemplateExistingNotesInput;
  /** 条目原有标签 */
  itemTags: boolean;
  /** 文库现有全部标签 */
  libraryAllTags: boolean;
  /** 文库现有全部合集树（含完整路径） */
  libraryAllCollections: boolean;
  /** PDF / EPUB / 快照全文（复用三模式解析） */
  attachmentFulltext: boolean;
}

export type TemplateRunStrategy = "auto" | "always" | "custom";
export type SkipCondition =
  | { type: "allOutputs" | "anyOutput" | "noteExists"; enabled: boolean }
  | { type: "outputExists"; outputKey: string; enabled: boolean }
  | {
      type: "fieldNotEmpty" | "fieldEmpty" | "fieldContains";
      value?: string;
      targetType: FieldTargetType;
      fieldName: string;
      enabled: boolean;
    }
  | {
      type: "noteTitleMatch";
      /** 支持变量模板展开（如 "[总结] {{title}}"）或正则 */
      pattern: string;
      matchMode: "template" | "regex";
      enabled: boolean;
    }
  | {
      type: "hasNonEmptyTags" | "tagContains" | "tagPrefix";
      value?: string;
      /** 忽略以指定前缀开头的系统标签（如 ["AI-"]） */
      ignorePrefixes?: string[];
      enabled: boolean;
    }
  | {
      type: "inTargetCollections" | "outsideTargetCollections";
      /** 条目已位于任一指定合集时命中 */
      collectionIds?: number[];
      /** 或位于指定基准父合集子树下时命中 */
      rootCollectionId?: number;
      enabled: boolean;
    }
  | {
      type: "markdownExists";
      enabled: boolean;
    };

export interface TemplateSkipRules {
  enabled: boolean;
  logic: SkipRuleLogic;
  conditions: SkipCondition[];
}

export interface TemplateChapterConfig {
  /** 可选自然语言章节规划偏好（由引擎拼接到系统规划提示词中） */
  planningPreference?: string;
  /** 章节级标题模板，如 "## {{chapter_index}}. {{chapter_title_zh}}" */
  chapterTitleTemplate?: string;
  /** 默认 12，范围 1–24 */
  maxChapters: number;
  contextPolicy: ChapterContextPolicy;
  /** 独立章节可选并发数（1–8） */
  concurrency?: number;
  /** 规划完成后是否弹出章节清单确认弹窗 */
  confirmChaptersBeforeRun?: boolean;
}

export interface WriteNoteAction {
  type: "writeNote";
  titleTemplate: string;
  noteTags?: string[];
  writeMode: NoteWriteMode;
  contentSource: ActionContentSource;
  stepId?: string;
  enableSlotResume?: boolean;
}

export interface WriteMarkdownAction {
  type: "writeMarkdown";
  destination: MarkdownSaveDestination;
  folderPath?: string;
  fileNameTemplate: string;
  attachmentTags?: string[];
  writeMode: MarkdownWriteMode;
  contentSource: ActionContentSource;
  stepId?: string;
}

export interface WriteFieldMapping {
  jsonKey: string;
  targetType: FieldTargetType;
  fieldName: string;
  writeMode: FieldWriteMode;
}

export interface WriteFieldAction {
  type: "writeField";
  mode?: WriteFieldActionMode;
  targetType: FieldTargetType;
  fieldName: string;
  writeMode: FieldWriteMode;
  contentSource: ActionContentSource;
  stepId?: string;
  sourceStepId?: string;
  mappings?: WriteFieldMapping[];
}

export interface AddTagsAction {
  type: "addTags";
  sourceStepId: string;
  allowCreateNew: boolean;
  writeMode: TaxonomyWriteMode;
  excludeTagPrefixes?: string[];
}

export interface AssignCollectionsAction {
  type: "assignCollections";
  writeMode: TaxonomyWriteMode;
  sourceStepId: string;
  allowMultiple: boolean;
  scopeCollectionIds?: number[];
  excludedCollectionIds?: number[];
  allowCreateSubcollection: boolean;
  createUnderParentIds?: Array<number | null>;
  maxNewDepth?: number;
  removeFromSourceCollectionIds?: number[];
}

export type TemplateAction =
  | WriteNoteAction
  | WriteMarkdownAction
  | WriteFieldAction
  | AddTagsAction
  | AssignCollectionsAction;

export interface TemplateStep {
  id: string;
  name: string;
  mode: "single" | "chapter_loop";
  /** 自定义该轮在合并结果中的标题名称，如 "## {{stepName}}" */
  sectionTitleTemplate?: string;
  /** 是否纳入模板合并结果 */
  includeInMergedOutput: boolean;
  /** 支持变量替换与引用前步输出 {{steps.<id>.output}} / {{previousOutput}} */
  promptTemplate: string;
  /** 仅 chapter_loop 使用 */
  chapterConfig?: TemplateChapterConfig;
  /** 可选：步骤级即时输出动作 */
  actions?: TemplateAction[];
}

export interface ProcessingTemplate {
  id: string;
  /** User-facing artifact identifier and previously used identifiers. */
  identifier?: string;
  identifierAliases?: string[];
  name: string;
  description?: string;
  enabled: boolean;
  /** 内置模板允许用户编辑并支持一键重置 */
  builtin?: boolean;
  /** 仅模板级模型绑定；未指定时沿用全局端点路由 */
  endpointId?: string;
  /** 模板级输出偏好，省略时继承全局设置 */
  outputLanguage?: string;
  /** 模板级生成参数，省略的字段继承全局默认 */
  generationOverrides?: Pick<
    LLMGenerationOptions,
    "temperature" | "topP" | "maxOutputTokens" | "reasoningEffort"
  >;
  /** 模板级 PDF 读取方式，省略时跟随端点 */
  pdfModeOverride?: LLMPdfProcessMode;
  /** 模板级系统提示词策略（默认 inherit） */
  systemPromptMode?: TemplateSystemPromptMode;
  /** 模板级系统提示词内容（append/override 模式使用） */
  systemPrompt?: string;
  /** MinerU 模式下是否随正文发送提取的图片（省略时默认 true） */
  sendMineruImages?: boolean;
  /** 上下文输入源声明 */
  inputs: TemplateInputs;
  /** 默认仅当全部输出已存在时跳过 */
  runStrategy?: TemplateRunStrategy;
  /** 自定义跳过规则 */
  skipRules: TemplateSkipRules;
  /** 步骤流水线 */
  steps: TemplateStep[];
  /** 模板级最终输出动作 */
  finalActions: TemplateAction[];
  /** 是否在 Zotero 主文献列表动态注册该模板的独立状态列 */
  registerStatusColumn?: boolean;
}

export interface AutoRunTemplateEntry {
  templateId: string;
  enabled: boolean;
  /** 可选：声明严格前置依赖 */
  dependsOnTemplateIds?: string[];
}

export interface TemplateContextSnapshot {
  /** 按模板配置完成文库和笔记输入采集后置位，区分空结果与尚未读取。 */
  runtimeInputsResolved?: boolean;
  templateId: string;
  templateName: string;
  date: string;
  title: string;
  shortTitle: string;
  citationKey: string;
  authors: string;
  firstAuthor: string;
  year: string;
  publicationTitle: string;
  abstract: string;
  doi: string;
  itemType: string;
  itemFields: Record<string, string>;
  extraValues: Record<string, string>;
  existingNotes: string;
  itemTags: string;
  allTags: string;
  allCollections: string;
  previousOutput: string;
  stepOutputs: Record<string, string>;
  mergedOutput: string;
  stepName?: string;
  chapter_index?: string;
  chapter_title_zh?: string;
  chapter_title_en?: string;
}

export interface SkipEvaluationNote {
  title?: string;
  html: string;
  tags: NoteTag[];
}

export interface SkipEvaluationContext {
  fields: Record<string, string>;
  extra: string;
  notes: SkipEvaluationNote[];
  itemTags: string[];
  collectionIds: number[];
  collectionNodes: CollectionNode[];
  templateContext: TemplateContextSnapshot;
  markdownArtifactsExist?: boolean;
  outputs?: TemplateOutputCheck[];
}

export interface TemplateOutputCheck {
  key: string;
  label: string;
  type: TemplateAction["type"];
  exists: boolean;
  targetUnknown?: boolean;
}
export interface SkipEvaluationResult {
  shouldSkip: boolean;
  matchedConditions: string[];
  checks?: { label: string; matched: boolean; unknown?: boolean }[];
  decisionPending?: boolean;
  reason?: string;
}

export interface TemplateActionExecutionContext {
  template: ProcessingTemplate;
  item: Zotero.Item;
  action: TemplateAction;
  contextSnapshot: TemplateContextSnapshot;
  step?: TemplateStep;
  stepOutputs: Record<string, string>;
  mergedOutput: string;
  response?: LLMResponse;
  abortSignal?: LLMAbortSignal;
}

export interface TemplateActionResult {
  slotCreated?: boolean;
  /** 恢复续跑时通过已提交记录校验并跳过重复执行 */
  resumedFromRecovery?: boolean;
  warning?: string;
  type: TemplateAction["type"];
  status: "completed" | "skipped" | "unsupported";
  detail?: string;
  noteId?: number;
  fieldName?: string;
  valueChanged?: boolean;
  data?: unknown;
}

export type TemplateActionHandler<
  TAction extends TemplateAction = TemplateAction,
> = (
  ctx: Omit<TemplateActionExecutionContext, "action"> & { action: TAction },
) => Promise<TemplateActionResult>;

export type TemplateActionHandlers = Partial<{
  [K in TemplateAction["type"]]: TemplateActionHandler<
    Extract<TemplateAction, { type: K }>
  >;
}>;

export interface TemplateChapterResult {
  chapter: ChapterInfo;
  index: number;
  slotId: string;
  sectionTitle: string;
  output: string;
  status: "completed" | "resumed";
}

export interface TemplateStepResult {
  stepId: string;
  stepName: string;
  mode: TemplateStep["mode"];
  output: string;
  sectionTitle?: string;
  includedInMergedOutput: boolean;
  chapters?: TemplateChapterResult[];
  actionResults: TemplateActionResult[];
  response?: LLMResponse;
}

export interface TemplateExecutionProgress {
  extractionFallback?: boolean;
  stage:
    | "preparing"
    | "skipped"
    | "resuming"
    | "extracting"
    | "step"
    | "chapter-planning"
    | "chapter-confirming"
    | "chapter"
    | "actions"
    | "completed";
  progress: number;
  message: string;
  stepId?: string;
  stepName?: string;
  chapterIndex?: number;
  chapterTotal?: number;
  chapterTitle?: string;
}

export interface TemplateUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number;
  calls: number;
}

export interface TemplatePipelineSharedContext {
  pipelineRunId?: string;
  pinnedEndpointId?: string;
  endpointGroupKey?: string;
  hasExplicitBoundPeers?: boolean;
  /** 记录共享组首次构建 `sharedInputs` 时的成员模板 ID，后续因故障切换动态加入组的模板需先做授权兼容性校验 */
  memberTemplateIds?: Set<string>;
  /** 记录已在该共享组固定端点上消费过显式绑定伙伴受限上下文的模板 ID，防止续跑重试切向备用端点 */
  taintedTemplateIds?: Set<string>;
  sameEndpointTemplateCount?: number;
  sharedInputs?: TemplateInputs;
  sharedExcludeTagPrefixes?: string[];
  sharedCollectionFilter?: {
    scopeCollectionIds?: number[];
    excludedCollectionIds?: number[];
  };
  hasSharedFulltext?: boolean;
  sharedPdfMode?: LLMPdfProcessMode;
  sharedSendMineruImages?: boolean;
  cachedAttachment?: unknown;
  cachedRawAttachments?: Map<string, unknown>;
  cachedBuiltPayloads?: Map<string, unknown>;
  baseItemSnapshot?: TemplateContextSnapshot;
  cachedLibraryContextBlock?: string;
}

export interface TemplateExecutionOptions {
  automatic?: boolean;
  onActionResult?: (action: TemplateActionResult) => void;
  onActionCommitted?: (
    action: TemplateActionResult,
    record?: import("../taskQueueTypes").CommittedActionRecord,
  ) => Promise<void>;
  /** 本次运行的唯一 ID（续跑沿用，首次或从头重跑新建） */
  runId?: string;
  /** 恢复策略：resumeFailed 仅补未完成步骤与动作；restart 从头重跑 */
  recoveryMode?: import("../taskQueueTypes").TaskRetryMode;
  /** 上次部分失败/中断遗留的恢复状态 */
  recovery?: import("../taskQueueTypes").TaskRunRecoveryState;
  /** 恢复状态变更时持久化回调（例如单步完成、inputVersion 更新） */
  onRecoveryStateChange?: (
    state: import("../taskQueueTypes").TaskRunRecoveryState,
  ) => Promise<void>;
  /** 已写入目标发生人工漂移时的交互决策回调 */
  resolveRecoveryDrift?: import("./recoveryDiffSheet").RecoveryDriftResolver;
  /** 强制重跑，忽略跳过规则 */
  forceOverwrite?: boolean;
  /** 中止信号 */
  abortSignal?: LLMAbortSignal;
  /** 进度回调 */
  onProgress?: (info: TemplateExecutionProgress) => void;
  /** 流式文本回调 */
  onStreamChunk?: (chunk: string, stepId: string) => void;
  /** 可插拔动作执行器注册表（内置 writeNote / writeField / addTags / assignCollections，可在此覆写） */
  actionHandlers?: TemplateActionHandlers;
  /** 跳过规则评估时的当前日期覆写（便于测试确定性） */
  date?: string;
  /** 同篇流水线或纯元数据批量执行的共享缓存上下文 */
  pipelineContext?: TemplatePipelineSharedContext;
  /** 章节清单确认回调（未注入且存在 Zotero 主窗口时回退到确认弹窗） */
  confirmChapters?: (request: {
    itemTitle: string;
    stepId: string;
    stepName: string;
    chapters: ChapterInfo[];
    maxChapters: number;
    usedHeadingTree: boolean;
  }) => Promise<ChapterInfo[] | null>;
}

export interface TemplateExecutionResult {
  status: "completed" | "skipped";
  templateId: string;
  templateName: string;
  resumed: boolean;
  skipResult?: SkipEvaluationResult;
  mergedOutput: string;
  stepResults: TemplateStepResult[];
  actionResults: TemplateActionResult[];
  contextSnapshot: TemplateContextSnapshot;
  lastResponse?: LLMResponse;
  usageSummary?: TemplateUsageSummary;
  warnings?: string[];
}

export interface ProcessingTemplateExport {
  schema: typeof PROCESSING_TEMPLATE_EXPORT_SCHEMA;
  version: typeof PROCESSING_TEMPLATE_EXPORT_VERSION;
  exportedAt: string;
  template: ProcessingTemplate;
}

export interface ProcessingTemplateCollectionExport {
  schema: typeof PROCESSING_TEMPLATE_COLLECTION_EXPORT_SCHEMA;
  version: typeof PROCESSING_TEMPLATE_EXPORT_VERSION;
  exportedAt: string;
  templates: ProcessingTemplate[];
}

export function getTemplateIdentifiers(
  template: Pick<ProcessingTemplate, "id" | "identifier" | "identifierAliases">,
): string[] {
  return [
    ...new Set([
      template.identifier || template.id,
      ...(template.identifierAliases || []),
      template.id,
    ]),
  ];
}

export function getTemplateNoteTag(templateId: string): string {
  return `${TEMPLATE_NOTE_TAG_PREFIX}${templateId.trim()}`;
}

export function normalizeTitleForMatch(title: string): string {
  return String(title ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function getTemplateWriteNoteActions(
  template: Pick<ProcessingTemplate, "steps" | "finalActions">,
): WriteNoteAction[] {
  return [
    ...template.steps.flatMap((step) => step.actions || []),
    ...template.finalActions,
  ].filter((action): action is WriteNoteAction => action.type === "writeNote");
}

export function noteTitleTarget(title: string): string {
  return (
    normalizeTitleForMatch(title).replace(
      /\{\{\s*([^{}]+?)\s*\}\}/g,
      "{{$1}}",
    ) || "{{title}}"
  );
}

export function nextNoteTitleTemplate(template: ProcessingTemplate): string {
  const titles = new Set(
    getTemplateWriteNoteActions(template).map((action) =>
      noteTitleTarget(action.titleTemplate),
    ),
  );
  let title = "[AI] {{title}}";
  let number = 2;
  while (titles.has(noteTitleTarget(title))) {
    title = `[AI ${number++}] {{title}}`;
  }
  return title;
}

export function templateHasWriteNoteAction(
  template: Pick<ProcessingTemplate, "steps" | "finalActions">,
): boolean {
  if (template.finalActions.some((action) => action.type === "writeNote")) {
    return true;
  }
  return template.steps.some((step) =>
    (step.actions || []).some((action) => action.type === "writeNote"),
  );
}

export function templateHasWriteMarkdownAction(
  template: Pick<ProcessingTemplate, "steps" | "finalActions">,
): boolean {
  if (template.finalActions.some((action) => action.type === "writeMarkdown")) {
    return true;
  }
  return template.steps.some((step) =>
    (step.actions || []).some((action) => action.type === "writeMarkdown"),
  );
}
