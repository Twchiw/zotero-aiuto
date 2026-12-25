/**
 * ================================================================
 * AI 提示词配置管理模块
 * ================================================================
 *
 * 本模块集中管理：
 * 1. 默认论文总结提示词与系统角色提示词
 * 2. 提示词构建与默认值比较工具
 * 3. 逐章精读章节结构定义与三态 JSON 解析器
 *
 * @module prompts
 * @author AI-Butler Team
 */

/**
 * 默认的论文总结提示词模板
 */
export const DEFAULT_SUMMARY_PROMPT = `帮我用中文讲一下这篇论文，讲的越详细越好，我有这个领域的通用基础，但是没有这个小方向的基础。输出的时候只包含关于论文的讲解，不要包含寒暄的内容。开始时先用一段话总结这篇论文的核心内容。`;

/**
 * 系统角色提示词
 */
export const SYSTEM_ROLE_PROMPT =
  "You are a helpful academic assistant. 如果有公式，应该用$内联公式$和$$行间公式$$格式。";

/**
 * 构建完整的用户消息
 */
export function buildUserMessage(prompt: string, text: string): string {
  if (!text || !text.trim()) {
    return prompt;
  }
  return `${prompt}

<Paper>
${text}
</Paper>`;
}

/**
 * 获取默认的总结提示词
 */
export function getDefaultSummaryPrompt(): string {
  return DEFAULT_SUMMARY_PROMPT;
}

export function isKnownDefaultSummaryPrompt(value?: string): boolean {
  return isKnownDefaultPrompt(value, [DEFAULT_SUMMARY_PROMPT]);
}

export function getConfiguredSummaryPrompt(value?: string): string {
  return resolveConfiguredDefaultPrompt(value, DEFAULT_SUMMARY_PROMPT, [
    DEFAULT_SUMMARY_PROMPT,
  ]);
}

// ================================================================
// 逐章精读章节结构与三态解析契约
// ================================================================

export interface ChapterInfo {
  id: string;
  chapter_title_zh: string;
  chapter_title_en: string;
  sourceHeadingIds?: string[];
  charCount?: number;
}

export type ChapterParseStatus = "chapters" | "empty" | "invalid";
export type ChapterParseSource = "json" | "regex" | "invalid";

export interface ChapterParseResult {
  status: ChapterParseStatus;
  chapters: ChapterInfo[];
  source: ChapterParseSource;
}

export type DeepReadSlotStatus = "pending" | "running" | "done" | "error";

export const DEFAULT_DEEP_READ_CHAPTER_LIMIT = 12;
export const MAX_DEEP_READ_CHAPTER_LIMIT = 24;

export function clampDeepReadChapterLimit(
  maxChapters: number = DEFAULT_DEEP_READ_CHAPTER_LIMIT,
): number {
  if (!Number.isFinite(maxChapters)) {
    return DEFAULT_DEEP_READ_CHAPTER_LIMIT;
  }
  return Math.max(
    1,
    Math.min(MAX_DEEP_READ_CHAPTER_LIMIT, Math.round(maxChapters)),
  );
}

/**
 * 三态解析章节规划响应：
 * - 合法 JSON 且包含非空有效章节数组 -> { status: "chapters", chapters, source: "json" }
 * - 合法 JSON 明确返回 {"chapters": []} 或 [] -> { status: "empty", chapters: [], source: "json" }
 * - JSON 损坏时尝试 regex 提取 "chapter_title_zh" / "chapter_title_en" -> { status: "chapters", chapters, source: "regex" }
 * - 其他无法解析、缺 chapters 数组或数组元素全部无效 -> { status: "invalid", chapters: [], source: "invalid" }
 */
export function parseChapterStructureResult(
  responseText: string,
  maxChapters: number = DEFAULT_DEEP_READ_CHAPTER_LIMIT,
): ChapterParseResult {
  const text = String(responseText ?? "");
  const limit = clampDeepReadChapterLimit(maxChapters);

  const jsonCandidates: string[] = [
    ...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi),
  ].map((match) => match[1]);
  const objectMatch = text.match(/\{[\s\S]*\}/);
  if (objectMatch) {
    jsonCandidates.push(objectMatch[0]);
  }
  const arrayMatch = text.match(/\[[\s\S]*\]/);
  if (arrayMatch) {
    jsonCandidates.push(arrayMatch[0]);
  }
  jsonCandidates.push(text);

  let sawExplicitEmpty = false;
  let sawInvalidNonEmptyArray = false;

  for (const candidate of jsonCandidates) {
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }

    const rawChapters = Array.isArray(parsed)
      ? parsed
      : isRecord(parsed) && Array.isArray(parsed.chapters)
        ? parsed.chapters
        : null;

    if (rawChapters === null) {
      continue;
    }

    if (rawChapters.length === 0) {
      sawExplicitEmpty = true;
      continue;
    }

    const chapters = normalizeChapterArray(rawChapters, limit);
    if (chapters.length > 0) {
      return { status: "chapters", chapters, source: "json" };
    }
    sawInvalidNonEmptyArray = true;
  }

  if (sawExplicitEmpty && !sawInvalidNonEmptyArray) {
    return { status: "empty", chapters: [], source: "json" };
  }
  if (sawInvalidNonEmptyArray) {
    return { status: "invalid", chapters: [], source: "invalid" };
  }

  // Regex 兜底：仅识别 chapter_title_zh / chapter_title_en，不将旧 title_zh / title_en 作为主契约
  const zhMatches = [
    ...text.matchAll(/"chapter_title_zh"\s*:\s*"((?:\\.|[^"\\])*)"/g),
  ];
  const enMatches = [
    ...text.matchAll(/"chapter_title_en"\s*:\s*"((?:\\.|[^"\\])*)"/g),
  ];
  const pairCount = Math.max(zhMatches.length, enMatches.length);
  if (pairCount > 0) {
    const chapters: ChapterInfo[] = [];
    const seen = new Set<string>();
    for (let index = 0; index < pairCount; index++) {
      if (chapters.length >= limit) break;
      const titleZh = unescapeJsonString(zhMatches[index]?.[1] || "").trim();
      const titleEn = unescapeJsonString(enMatches[index]?.[1] || "").trim();
      if (!titleZh && !titleEn) continue;
      const normalizedZh = titleZh || titleEn;
      const key = `${normalizedZh}\n${titleEn}`.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      chapters.push({
        id: `ch${chapters.length + 1}`,
        chapter_title_zh: normalizedZh,
        chapter_title_en: titleEn,
      });
    }
    if (chapters.length > 0) {
      return { status: "chapters", chapters, source: "regex" };
    }
  }

  return { status: "invalid", chapters: [], source: "invalid" };
}

function unescapeJsonString(value: string): string {
  try {
    return JSON.parse(`"${value}"`) as string;
  } catch {
    return value;
  }
}

function normalizeChapterArray(
  value: unknown,
  maxChapters: number,
): ChapterInfo[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const seen = new Set<string>();
  const limit = clampDeepReadChapterLimit(maxChapters);
  return value.reduce<ChapterInfo[]>((chapters, entry, index) => {
    if (chapters.length >= limit) {
      return chapters;
    }
    if (!isRecord(entry)) {
      return chapters;
    }
    const titleZh = normalizeOptionalString(entry.chapter_title_zh);
    const titleEn = normalizeOptionalString(entry.chapter_title_en);
    if (!titleZh && !titleEn) {
      return chapters;
    }
    const normalizedTitleZh = titleZh || titleEn;
    const normalizedTitleEn = titleEn;
    const key = `${normalizedTitleZh}\n${normalizedTitleEn}`.toLowerCase();
    if (seen.has(key)) {
      return chapters;
    }
    seen.add(key);

    const chapter: ChapterInfo = {
      id: normalizeChapterId(entry.id, index),
      chapter_title_zh: normalizedTitleZh,
      chapter_title_en: normalizedTitleEn,
    };

    if (Array.isArray(entry.sourceHeadingIds)) {
      const ids = Array.from(
        new Set(
          entry.sourceHeadingIds
            .map((item) => (typeof item === "string" ? item.trim() : ""))
            .filter(Boolean),
        ),
      );
      if (ids.length > 0) {
        chapter.sourceHeadingIds = ids;
      }
    }

    if (
      typeof entry.charCount === "number" &&
      Number.isFinite(entry.charCount) &&
      entry.charCount >= 0
    ) {
      chapter.charCount = Math.round(entry.charCount);
    }

    chapters.push(chapter);
    return chapters;
  }, []);
}

function normalizeChapterId(value: unknown, index: number): string {
  if (typeof value === "string" && value.trim()) {
    return value.trim().replace(/^chapter_/, "") || `ch${index + 1}`;
  }
  return `ch${index + 1}`;
}

function normalizeOptionalString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

// ================================================================

function normalizePromptForDefaultComparison(value: string): string {
  return value.replace(/\r\n/g, "\n").trim();
}

function isKnownDefaultPrompt(
  value: string | undefined,
  defaults: string[],
): boolean {
  if (!value || !value.trim()) {
    return true;
  }
  const normalized = normalizePromptForDefaultComparison(value);
  return defaults.some(
    (item) => normalizePromptForDefaultComparison(item) === normalized,
  );
}

function resolveConfiguredDefaultPrompt(
  value: string | undefined,
  defaultValue: string,
  knownDefaults: string[],
): string {
  return isKnownDefaultPrompt(value, knownDefaults)
    ? defaultValue
    : value!.trim();
}
