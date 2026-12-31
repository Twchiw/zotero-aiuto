/**
 * 模板变量渲染与合并结果拼接工具（纯函数模块）。
 */

import type { ChapterInfo } from "../../utils/prompts";
import { shiftMarkdownHeadingLevels } from "../deepReadEngine";
import type {
  TemplateContextSnapshot,
  TemplateInputs,
  TemplateStep,
} from "./types";

const TEMPLATE_VARIABLE_RE =
  /\{\{\s*([\p{L}\p{N}_.-]+(?:[ \t]+[\p{L}\p{N}_.-]+)*)\s*\}\}/gu;

function outputStepId(token: string): string | undefined {
  if (!token.startsWith("steps.") || !token.endsWith(".output")) return;
  return token.slice("steps.".length, -".output".length).trim();
}

export function referencedOutputSteps(source: string): string[] {
  const ids: string[] = [];
  for (const [, raw] of source.matchAll(TEMPLATE_VARIABLE_RE)) {
    const id = outputStepId(raw.trim());
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

/** 生成内容在输出检查时尚不可用，文库和笔记输入则在执行前按需加载。 */
export function needsRuntimeContext(
  template: string,
  context?: TemplateContextSnapshot,
): boolean {
  for (const [, raw] of template.matchAll(TEMPLATE_VARIABLE_RE)) {
    const token = raw.trim();
    if (
      token === "previousOutput" ||
      token === "mergedOutput" ||
      token.startsWith("chapter_") ||
      outputStepId(token) !== undefined
    )
      return true;
    if (
      !context?.runtimeInputsResolved &&
      ["allTags", "allCollections", "existingNotes"].includes(token)
    )
      return true;
  }
  return false;
}

export interface RenderTemplateOptions {
  /** 为 true 时保留未识别的占位符原样，否则替换为空字符串（默认 false） */
  keepUnknown?: boolean;
}

export function formatIsoDate(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function buildEmptyContextSnapshot(
  templateId = "",
  templateName = "",
  date: string = formatIsoDate(),
): TemplateContextSnapshot {
  return {
    templateId,
    templateName,
    date,
    title: "",
    shortTitle: "",
    citationKey: "",
    authors: "",
    firstAuthor: "",
    year: "",
    publicationTitle: "",
    abstract: "",
    doi: "",
    itemType: "",
    itemFields: {},
    extraValues: {},
    existingNotes: "",
    itemTags: "",
    allTags: "",
    allCollections: "",
    previousOutput: "",
    stepOutputs: {},
    mergedOutput: "",
  };
}

function lookupExtraValue(
  extraValues: Record<string, string>,
  keyName: string,
): string | undefined {
  if (Object.prototype.hasOwnProperty.call(extraValues, keyName)) {
    return extraValues[keyName];
  }
  const lower = keyName.toLowerCase();
  for (const [key, value] of Object.entries(extraValues)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function resolveVariableValue(
  token: string,
  context: TemplateContextSnapshot,
  extras?: Record<string, string>,
): string | undefined {
  if (extras && Object.prototype.hasOwnProperty.call(extras, token)) {
    return extras[token];
  }

  switch (token) {
    case "title":
      return context.title;
    case "shortTitle":
      return context.shortTitle;
    case "citationKey":
      return context.citationKey;
    case "authors":
      return context.authors;
    case "firstAuthor":
      return context.firstAuthor;
    case "year":
      return context.year;
    case "publicationTitle":
      return context.publicationTitle;
    case "abstract":
      return context.abstract;
    case "doi":
      return context.doi;
    case "itemType":
      return context.itemType;
    case "templateName":
      return context.templateName;
    case "date":
      return context.date;
    case "existingNotes":
      return context.existingNotes;
    case "itemTags":
      return context.itemTags;
    case "allTags":
      return context.allTags;
    case "allCollections":
      return context.allCollections;
    case "previousOutput":
      return context.previousOutput;
    case "mergedOutput":
      return context.mergedOutput;
    case "stepName":
      return context.stepName ?? "";
    case "chapter_index":
      return context.chapter_index ?? "";
    case "chapter_title_zh":
      return context.chapter_title_zh ?? "";
    case "chapter_title_en":
      return context.chapter_title_en ?? "";
    default:
      break;
  }

  if (token.startsWith("field.")) {
    const fieldName = token.slice("field.".length).trim();
    if (!fieldName) return undefined;
    if (Object.prototype.hasOwnProperty.call(context.itemFields, fieldName)) {
      return context.itemFields[fieldName];
    }
    return "";
  }

  if (token.startsWith("extra.")) {
    const keyName = token.slice("extra.".length).trim();
    if (!keyName) return undefined;
    return lookupExtraValue(context.extraValues, keyName) ?? "";
  }

  const stepId = outputStepId(token);
  if (stepId !== undefined) {
    if (!stepId) return undefined;
    return context.stepOutputs[stepId] ?? "";
  }

  return undefined;
}

export type LargeVarSource = "ItemMetadata" | "LibraryContext" | "ItemUpdates";

const LARGE_VAR_LABELS: Record<string, string> = {
  abstract: "摘要",
  allTags: "文库现有标签",
  allCollections: "文库现有合集",
  existingNotes: "已有笔记",
};

const DEFAULT_LARGE_VAR_SOURCES: Record<string, LargeVarSource> = {
  abstract: "ItemMetadata",
  allTags: "LibraryContext",
  allCollections: "LibraryContext",
  existingNotes: "ItemMetadata",
};

const DEFAULT_EXISTING_NOTES_MAX_CHARS = 20000;

function compareStable(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function dedupeAndSortStrings(values: Iterable<string>): string[] {
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = String(raw ?? "").trim();
    if (trimmed) seen.add(trimmed);
  }
  return Array.from(seen).sort(compareStable);
}

/**
 * 合并多个模板的上下文输入声明，生成稳定的并集配置（供同端点共享前缀使用）。
 */
export function mergeTemplateInputsUnion(
  inputsList: readonly TemplateInputs[],
): TemplateInputs {
  let metadataAndAbstract = false;
  let itemTags = false;
  let libraryAllTags = false;
  let libraryAllCollections = false;
  let attachmentFulltext = false;
  const itemFields: string[] = [];
  const extraKeys: string[] = [];
  let hasEnabledExistingNotes = false;
  let unifiedPattern: string | undefined;
  let unifiedMatchMode: "template" | "regex" | undefined;
  let unifiedMaxChars: number | undefined;
  let notesRuleDiverged = false;

  for (const inputs of inputsList) {
    if (inputs.metadataAndAbstract) metadataAndAbstract = true;
    if (inputs.itemTags) itemTags = true;
    if (inputs.libraryAllTags) libraryAllTags = true;
    if (inputs.libraryAllCollections) libraryAllCollections = true;
    if (inputs.attachmentFulltext) attachmentFulltext = true;
    itemFields.push(...(inputs.itemFields || []));
    extraKeys.push(...(inputs.extraKeys || []));
    if (inputs.existingNotes?.enabled) {
      hasEnabledExistingNotes = true;
      const rawMc = inputs.existingNotes.maxChars;
      const mc =
        typeof rawMc === "number" && Number.isFinite(rawMc) && rawMc > 0
          ? Math.round(rawMc)
          : DEFAULT_EXISTING_NOTES_MAX_CHARS;
      const pat = (inputs.existingNotes.titlePattern || "").trim();
      const mode: "template" | "regex" =
        inputs.existingNotes.matchMode === "regex" ? "regex" : "template";
      const hasDynamicPlaceholder = mode !== "regex" && /\{\{/.test(pat);
      if (hasDynamicPlaceholder) {
        notesRuleDiverged = true;
      } else if (!notesRuleDiverged) {
        if (unifiedPattern === undefined) {
          unifiedPattern = pat;
          unifiedMatchMode = mode;
          unifiedMaxChars = mc;
        } else if (
          unifiedPattern !== pat ||
          unifiedMatchMode !== mode ||
          unifiedMaxChars !== mc
        ) {
          notesRuleDiverged = true;
        }
      }
    }
  }

  return {
    metadataAndAbstract,
    itemFields: dedupeAndSortStrings(itemFields),
    extraKeys: dedupeAndSortStrings(extraKeys),
    ...(hasEnabledExistingNotes
      ? {
          existingNotes: notesRuleDiverged
            ? { enabled: false }
            : {
                enabled: true,
                titlePattern: unifiedPattern || "",
                matchMode: unifiedMatchMode || "template",
                maxChars: unifiedMaxChars ?? DEFAULT_EXISTING_NOTES_MAX_CHARS,
              },
        }
      : {}),
    itemTags,
    libraryAllTags,
    libraryAllCollections,
    attachmentFulltext,
  };
}

/**
 * 构建确定性格式的 `<LibraryContext>` 文库级共享前缀块（第 1 层）。
 */
export function buildLibraryContextBlock(
  snapshot: TemplateContextSnapshot,
  inputs: TemplateInputs,
): { block: string; injectedVars: Set<string> } {
  const lines: string[] = [];
  const injectedVars = new Set<string>();

  if (inputs.libraryAllTags && snapshot.allTags.trim()) {
    lines.push(`文库现有标签：${snapshot.allTags.trim()}`);
    injectedVars.add("allTags");
  }
  if (inputs.libraryAllCollections && snapshot.allCollections.trim()) {
    lines.push(`文库现有合集路径：\n${snapshot.allCollections.trim()}`);
    injectedVars.add("allCollections");
  }

  if (lines.length === 0) {
    return { block: "", injectedVars };
  }
  return {
    block: `<LibraryContext>\n${lines.join("\n")}\n</LibraryContext>`,
    injectedVars,
  };
}

/**
 * 构建确定性格式的 `<ItemMetadata>` 条目级共享前缀块（第 2 层）。
 */
export function buildItemMetadataBlock(
  snapshot: TemplateContextSnapshot,
  inputs: TemplateInputs,
): { block: string; injectedVars: Set<string> } {
  const lines: string[] = [];
  const injectedVars = new Set<string>();

  if (inputs.metadataAndAbstract) {
    if (snapshot.title.trim()) lines.push(`标题：${snapshot.title.trim()}`);
    if (snapshot.authors.trim()) lines.push(`作者：${snapshot.authors.trim()}`);
    if (snapshot.year.trim()) lines.push(`年份：${snapshot.year.trim()}`);
    if (snapshot.publicationTitle.trim()) {
      lines.push(`期刊/会议：${snapshot.publicationTitle.trim()}`);
    }
    if (snapshot.doi.trim()) lines.push(`DOI：${snapshot.doi.trim()}`);
    if (snapshot.itemType.trim()) {
      lines.push(`条目类型：${snapshot.itemType.trim()}`);
    }
    if (snapshot.abstract.trim()) {
      lines.push(`摘要：${snapshot.abstract.trim()}`);
      injectedVars.add("abstract");
    }
  }

  for (const fieldName of dedupeAndSortStrings(inputs.itemFields || [])) {
    const val = (snapshot.itemFields[fieldName] ?? "").trim();
    if (val) {
      lines.push(`字段[${fieldName}]：${val}`);
    }
  }

  for (const keyName of dedupeAndSortStrings(inputs.extraKeys || [])) {
    const val = (lookupExtraValue(snapshot.extraValues, keyName) ?? "").trim();
    if (val) {
      lines.push(`Extra[${keyName}]：${val}`);
    }
  }

  if (inputs.itemTags && snapshot.itemTags.trim()) {
    lines.push(`条目标签：${snapshot.itemTags.trim()}`);
  }

  if (inputs.existingNotes?.enabled && snapshot.existingNotes.trim()) {
    lines.push(`已有笔记：\n${snapshot.existingNotes.trim()}`);
    injectedVars.add("existingNotes");
  }

  if (lines.length === 0) {
    return { block: "", injectedVars };
  }
  return {
    block: `<ItemMetadata>\n${lines.join("\n")}\n</ItemMetadata>`,
    injectedVars,
  };
}

/**
 * 对比基准快照与当前快照，输出被前序模板新增或修改的字段增量块 `<ItemUpdates>` 及结构化大字段变更集合（第 3 层动态区）。
 */
export function buildItemMetadataDeltaBlockWithMeta(
  baseSnapshot: TemplateContextSnapshot,
  currentSnapshot: TemplateContextSnapshot,
  inputs: TemplateInputs,
): { block: string; updatedLargeVars: Set<string> } {
  const lines: string[] = [];
  const updatedLargeVars = new Set<string>();
  const pushIfChanged = (
    label: string,
    baseVal: string,
    currVal: string,
    largeVarName?: string,
  ) => {
    const cleanCurr = (currVal ?? "").trim();
    const cleanBase = (baseVal ?? "").trim();
    if (cleanCurr !== cleanBase) {
      if (cleanCurr) {
        lines.push(`${label}：${cleanCurr}`);
      } else if (cleanBase) {
        lines.push(`${label}：（已清空）`);
      }
      if (largeVarName) {
        updatedLargeVars.add(largeVarName);
      }
    }
  };

  if (inputs.metadataAndAbstract) {
    pushIfChanged("标题", baseSnapshot.title, currentSnapshot.title);
    pushIfChanged("作者", baseSnapshot.authors, currentSnapshot.authors);
    pushIfChanged("年份", baseSnapshot.year, currentSnapshot.year);
    pushIfChanged(
      "期刊/会议",
      baseSnapshot.publicationTitle,
      currentSnapshot.publicationTitle,
    );
    pushIfChanged("DOI", baseSnapshot.doi, currentSnapshot.doi);
    pushIfChanged("条目类型", baseSnapshot.itemType, currentSnapshot.itemType);
    pushIfChanged(
      "摘要",
      baseSnapshot.abstract,
      currentSnapshot.abstract,
      "abstract",
    );
  }

  for (const fieldName of dedupeAndSortStrings(inputs.itemFields || [])) {
    pushIfChanged(
      `字段[${fieldName}]`,
      baseSnapshot.itemFields[fieldName] ?? "",
      currentSnapshot.itemFields[fieldName] ?? "",
    );
  }

  for (const keyName of dedupeAndSortStrings(inputs.extraKeys || [])) {
    pushIfChanged(
      `Extra[${keyName}]`,
      lookupExtraValue(baseSnapshot.extraValues, keyName) ?? "",
      lookupExtraValue(currentSnapshot.extraValues, keyName) ?? "",
    );
  }

  if (inputs.itemTags) {
    pushIfChanged("条目标签", baseSnapshot.itemTags, currentSnapshot.itemTags);
  }

  if (inputs.existingNotes?.enabled) {
    const cleanCurr = (currentSnapshot.existingNotes ?? "").trim();
    const cleanBase = (baseSnapshot.existingNotes ?? "").trim();
    if (cleanCurr !== cleanBase) {
      if (cleanCurr) {
        lines.push(`已有笔记：\n${cleanCurr}`);
      } else if (cleanBase) {
        lines.push("已有笔记：（已清空）");
      }
      updatedLargeVars.add("existingNotes");
    }
  }

  if (lines.length === 0) {
    return { block: "", updatedLargeVars };
  }
  return {
    block: `<ItemUpdates>\n${lines.join("\n")}\n</ItemUpdates>`,
    updatedLargeVars,
  };
}

/**
 * 对比基准快照与当前快照，仅输出被前序模板新增或修改的字段增量块 `<ItemUpdates>`（第 3 层动态区）。
 */
export function buildItemMetadataDeltaBlock(
  baseSnapshot: TemplateContextSnapshot,
  currentSnapshot: TemplateContextSnapshot,
  inputs: TemplateInputs,
): string {
  return buildItemMetadataDeltaBlockWithMeta(
    baseSnapshot,
    currentSnapshot,
    inputs,
  ).block;
}

/**
 * 从 `<ItemUpdates>` 增量块中识别发生变更（含清空）的大字段变量名。
 */
export function extractDeltaUpdatedLargeVars(deltaBlock: string): Set<string> {
  const vars = new Set<string>();
  if (!deltaBlock) return vars;
  if (/(?:^|\n)摘要：/.test(deltaBlock)) vars.add("abstract");
  if (/(?:^|\n)已有笔记：/.test(deltaBlock)) vars.add("existingNotes");
  return vars;
}

/**
 * 渲染模板字符串并对已在共享前缀区注入的大字段自动去重为简短引用提示。
 * 短字段（title、authors、year、shortTitle、doi、itemTags、field.*、extra.*、steps.*.output 等）一律保持原位渲染。
 */
export function renderTemplateStringWithDedup(
  template: string,
  context: TemplateContextSnapshot,
  extras?: Record<string, string>,
  injectedLargeVars?: ReadonlyMap<string, LargeVarSource> | ReadonlySet<string>,
  options: RenderTemplateOptions = {},
): string {
  const source = String(template ?? "");
  if (!source) return "";
  const keepUnknown = options.keepUnknown ?? false;

  return source.replace(TEMPLATE_VARIABLE_RE, (match, rawToken: string) => {
    const token = rawToken.trim();
    if (
      injectedLargeVars &&
      Object.prototype.hasOwnProperty.call(LARGE_VAR_LABELS, token)
    ) {
      const targetSource =
        injectedLargeVars instanceof Map
          ? injectedLargeVars.get(token)
          : injectedLargeVars.has(token)
            ? DEFAULT_LARGE_VAR_SOURCES[token]
            : undefined;
      if (targetSource) {
        return `[见上文 <${targetSource}> 中的${LARGE_VAR_LABELS[token]}]`;
      }
    }
    const resolved = resolveVariableValue(token, context, extras);
    if (resolved === undefined) {
      return keepUnknown ? match : "";
    }
    return String(resolved ?? "");
  });
}

/**
 * 安全渲染模板字符串中的所有变量占位符。
 * 使用 replacer 函数避免替换文本中的 `$&` / `$1` 等符号被误展开。
 */
export function renderTemplateString(
  template: string,
  context: TemplateContextSnapshot,
  extras?: Record<string, string>,
  options: RenderTemplateOptions = {},
): string {
  const source = String(template ?? "");
  if (!source) return "";
  const keepUnknown = options.keepUnknown ?? false;

  return source.replace(TEMPLATE_VARIABLE_RE, (match, rawToken: string) => {
    const token = rawToken.trim();
    const resolved = resolveVariableValue(token, context, extras);
    if (resolved === undefined) {
      return keepUnknown ? match : "";
    }
    return String(resolved ?? "");
  });
}

function stripLeadingHeadingMarkers(text: string): string {
  return text
    .trim()
    .replace(/^#{1,6}(?:[ \t]+|$)/, "")
    .replace(/[ \t]+#+$/, "")
    .trim();
}

function normalizeHeadingComparisonText(text: string): string {
  return stripLeadingHeadingMarkers(text).replace(/\s+/g, " ").toLowerCase();
}

/**
 * 渲染步骤级标题（规范化为 H2，空模板返回空字符串）。
 */
export function buildStepSectionTitle(
  step: TemplateStep,
  context: TemplateContextSnapshot,
): string {
  const pattern = step.sectionTitleTemplate?.trim();
  if (!pattern) return "";
  const rendered = renderTemplateString(pattern, context, {
    stepName: step.name,
  }).trim();
  const clean = stripLeadingHeadingMarkers(rendered);
  return clean ? `## ${clean}` : "";
}

/**
 * 渲染章节标题（仅读取 `step.chapterConfig.chapterTitleTemplate`）。
 * 若步骤级 `step.sectionTitleTemplate` 非空，章节标题规范化为 `###`（H3）；
 * 若步骤级标题为空，章节标题规范化为 `##`（H2）。
 */
export function buildChapterSectionTitle(
  step: TemplateStep,
  chapter: ChapterInfo,
  chapterIndex: number,
  context: TemplateContextSnapshot,
): string {
  const hasStepHeading = Boolean(buildStepSectionTitle(step, context));
  const level = hasStepHeading ? 3 : 2;
  const prefix = "#".repeat(level);
  const pattern = step.chapterConfig?.chapterTitleTemplate?.trim();
  const titleZh =
    chapter.chapter_title_zh?.trim() || chapter.chapter_title_en?.trim() || "";
  const titleEn = chapter.chapter_title_en?.trim() || "";
  const fallbackTitle =
    titleZh && titleEn && titleZh !== titleEn
      ? `${chapterIndex}. ${titleZh} (${titleEn})`
      : `${chapterIndex}. ${titleZh || titleEn || `Chapter ${chapterIndex}`}`;

  if (!pattern) {
    return `${prefix} ${fallbackTitle}`;
  }

  const rendered = renderTemplateString(pattern, context, {
    stepName: step.name,
    chapter_index: String(chapterIndex),
    chapter_title_zh: titleZh,
    chapter_title_en: titleEn,
  }).trim();
  const clean = stripLeadingHeadingMarkers(rendered);
  return `${prefix} ${clean || fallbackTitle}`;
}

/**
 * 根据步骤标题模板与内容组装单步合并块。
 * - 若 sectionTitle 为 ATX 标题，先去重等价重复首行，再将正文标题下移至 level + 1 以上。
 */
export function formatMergedSection(
  sectionTitle: string | undefined,
  content: string,
): string {
  const cleanContent = String(content ?? "").trim();
  const cleanTitle = String(sectionTitle ?? "").trim();
  if (!cleanTitle) {
    return cleanContent;
  }
  if (!cleanContent) {
    return cleanTitle;
  }

  const headingMatch = cleanTitle.match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?$/);
  if (!headingMatch) {
    const firstLine = cleanContent.split(/\r?\n/, 1)[0].trim();
    if (firstLine === cleanTitle) {
      return cleanContent;
    }
    return `${cleanTitle}\n\n${cleanContent}`;
  }

  const level = headingMatch[1].length;
  const targetComparable = normalizeHeadingComparisonText(headingMatch[2]);
  const lines = cleanContent.split(/\r?\n/);
  const firstNonEmptyIdx = lines.findIndex((line) => line.trim().length > 0);
  let body = cleanContent;
  if (firstNonEmptyIdx !== -1) {
    const firstLineMatch = lines[firstNonEmptyIdx]
      .trim()
      .match(/^#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?$/);
    if (
      firstLineMatch &&
      normalizeHeadingComparisonText(firstLineMatch[1]) === targetComparable
    ) {
      body = lines
        .slice(firstNonEmptyIdx + 1)
        .join("\n")
        .trim();
    }
  }

  if (!body) {
    return cleanTitle;
  }
  const shiftedBody = shiftMarkdownHeadingLevels(body, Math.min(6, level + 1));
  return `${cleanTitle}\n\n${shiftedBody}`;
}

/**
 * 按步骤顺序把标记了 `includeInMergedOutput = true` 的结果拼接为最终合并 Markdown。
 */
export function assembleMergedOutput(
  sections: Array<{
    step: TemplateStep;
    content: string;
    sectionTitle?: string;
  }>,
): string {
  const blocks: string[] = [];
  for (const entry of sections) {
    if (!entry.step.includeInMergedOutput) continue;
    const content = String(entry.content ?? "").trim();
    if (!content) continue;
    const block = formatMergedSection(entry.sectionTitle, content);
    if (block) {
      blocks.push(block);
    }
  }
  return blocks.join("\n\n").trim();
}
