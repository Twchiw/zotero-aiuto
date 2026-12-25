/**
 * 模板变量渲染与合并结果拼接工具（纯函数模块）。
 */

import type { ChapterInfo } from "../../utils/prompts";
import { shiftMarkdownHeadingLevels } from "../deepReadEngine";
import type { TemplateContextSnapshot, TemplateStep } from "./types";

const TEMPLATE_VARIABLE_RE =
  /\{\{\s*([\p{L}\p{N}_.-]+(?:[ \t]+[\p{L}\p{N}_.-]+)*)\s*\}\}/gu;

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

  if (token.startsWith("steps.") && token.endsWith(".output")) {
    const stepId = token
      .slice("steps.".length, token.length - ".output".length)
      .trim();
    if (!stepId) return undefined;
    return context.stepOutputs[stepId] ?? "";
  }

  return undefined;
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
