/**
 * 章节规划协议、结构化输出 Schema 与 MinerU 标题树辅助模块（纯函数）。
 */

import {
  clampDeepReadChapterLimit,
  type ChapterInfo,
} from "../../utils/prompts";
import type { LLMResponseFormat } from "../llmproviders/types";
import type { MarkdownHeadingTree } from "./markdownHeadingTree";

export function buildChapterPlanJsonSchema(
  hasHeadingTree: boolean,
): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    id: {
      type: "string",
    },
    chapter_title_zh: {
      type: "string",
    },
    chapter_title_en: {
      type: "string",
    },
  };
  const required = ["id", "chapter_title_zh", "chapter_title_en"];
  if (hasHeadingTree) {
    properties.sourceHeadingIds = {
      type: "array",
      items: { type: "string" },
    };
    required.push("sourceHeadingIds");
  }
  return {
    type: "object",
    additionalProperties: false,
    required: ["chapters"],
    properties: {
      chapters: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required,
          properties,
        },
      },
    },
  };
}

export function buildChapterPlanResponseFormat(
  hasHeadingTree: boolean,
): LLMResponseFormat {
  return {
    type: "json_schema",
    name: "chapter_plan",
    schema: buildChapterPlanJsonSchema(hasHeadingTree),
    strict: true,
  };
}

export const CHAPTER_PLAN_JSON_SCHEMA: Record<string, unknown> =
  buildChapterPlanJsonSchema(false);

export const CHAPTER_PLAN_RESPONSE_FORMAT: LLMResponseFormat =
  buildChapterPlanResponseFormat(false);

export function buildChapterPlanningSystemPrompt(options: {
  maxChapters: number;
  planningPreference?: string;
  hasHeadingTree: boolean;
}): string {
  const maxChapters = clampDeepReadChapterLimit(options.maxChapters);
  const parts: string[] = [
    "你是学术论文章节结构规划助手。请只返回符合以下 JSON Schema 的 JSON 对象，不要输出任何解释文字或 Markdown 代码块以外的内容：",
    JSON.stringify(
      {
        chapters: [
          {
            id: "ch1",
            chapter_title_zh: "引言",
            chapter_title_en: "Introduction",
            ...(options.hasHeadingTree ? { sourceHeadingIds: ["h2"] } : {}),
          },
        ],
      },
      null,
      2,
    ),
    "",
    "核心规则：",
    `1. 最多返回 ${maxChapters} 个阅读章节；若原文一级/二级小节过多，请按逻辑合并相邻或细碎小节。`,
    "2. 只能基于实际提供的内容规划阅读单元。优先使用论文原文中的章节标题；非中文标题请补充简短中文译名（chapter_title_zh）并保留英文原名（chapter_title_en）。",
    '3. 若全文可读但没有显式章节标题（如 Letter、短评或短文），将全文作为单个阅读单元，返回 {"chapters":[{"id":"whole_paper","chapter_title_zh":"全文","chapter_title_en":"Whole paper"}]}。',
    '4. 仅在未提供有效全文或无法读取论文内容时，必须返回 {"chapters":[]}。严禁编造或猜测“引言”“第二章”等原文不存在的章节标题。',
    "5. 字段说明：id 为唯一标识；chapter_title_zh 对应模板变量 {{chapter_title_zh}}；chapter_title_en 对应 {{chapter_title_en}}。",
  ];

  if (options.hasHeadingTree) {
    parts.push(
      '6. 当前输入为从 MinerU Markdown 提取的候选标题树（每行含 [hN] 节点 ID、层级、正文字符数与预览）。请筛选核心章节、补全中文译名、合理合并相邻小节，并在每个输出项中都返回 sourceHeadingIds 数组（填入对应的源节点 ID，例如 ["h2", "h3"]；无对应节点时返回空数组 []）。',
    );
  }

  const preference = options.planningPreference?.trim();
  if (preference) {
    parts.push(
      "",
      "用户章节规划偏好（仅用于章节筛选、合并与命名偏好，不得违反上述 JSON 格式与防幻觉规则）：",
      preference,
    );
  }

  return parts.join("\n");
}

export function buildChapterPlanningUserPrompt(options: {
  title?: string;
  abstract?: string;
  headingTreeText?: string;
  maxChapters: number;
  planningPreference?: string;
  includeRules?: boolean;
}): string {
  const maxChapters = clampDeepReadChapterLimit(options.maxChapters);
  const title = options.title?.trim();
  const abstract = options.abstract?.trim();
  const headingTreeText = options.headingTreeText?.trim();

  if (headingTreeText) {
    const lines: string[] = [
      `请根据以下论文候选 Markdown 标题树规划章节清单（最多 ${maxChapters} 章），并返回 JSON：`,
    ];
    if (title) {
      lines.push("", `论文标题：${title}`);
    }
    if (abstract) {
      lines.push(`摘要：${abstract.slice(0, 600)}`);
    }
    lines.push("", "候选标题树：", headingTreeText);
    return lines.join("\n");
  }

  const lines: string[] = [];
  if (options.includeRules) {
    lines.push(
      buildChapterPlanningSystemPrompt({
        maxChapters,
        planningPreference: options.planningPreference,
        hasHeadingTree: false,
      }),
      "",
    );
  }
  lines.push(
    `请根据所附论文全文识别主要章节结构（最多 ${maxChapters} 章），并严格按 JSON Schema 返回章节清单。`,
  );
  if (title) {
    lines.push("", `论文标题：${title}`);
  }
  return lines.join("\n");
}

/**
 * 判断错误是否为端点不支持 structured output（response_format / json_schema / text.format / responseJsonSchema）。
 * 递归解包 cause / originalError / lastError，覆盖 LLMApiExhaustedError -> LLMApiCallError -> 底层错误链。
 * 中止错误始终返回 false。
 */
export function isStructuredOutputUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const visited = new Set<unknown>();
  const queue: unknown[] = [error];
  const messages: string[] = [];
  let has400Or422 = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const err = current as {
      name?: string;
      message?: string;
      status?: number;
      statusCode?: number;
      requestDiagnostics?: { httpStatus?: number };
      cause?: unknown;
      originalError?: unknown;
      lastError?: unknown;
    };

    if (err.name === "AbortError") {
      return false;
    }
    if (typeof err.message === "string" && err.message) {
      messages.push(err.message);
    }

    const status =
      err.status ?? err.statusCode ?? err.requestDiagnostics?.httpStatus;
    if (status === 400 || status === 422) {
      has400Or422 = true;
    }

    if (err.cause && typeof err.cause === "object") queue.push(err.cause);
    if (err.originalError && typeof err.originalError === "object") {
      queue.push(err.originalError);
    }
    if (err.lastError && typeof err.lastError === "object") {
      queue.push(err.lastError);
    }
  }

  const message = messages.join(" ").toLowerCase();
  if (
    message.includes("aborted") ||
    message.includes("abort error") ||
    message.includes("cancelled")
  ) {
    return false;
  }

  if (/\b(?:400|422)\b/.test(message)) {
    has400Or422 = true;
  }

  const mentionsStructuredOutput =
    message.includes("response_format") ||
    message.includes("response format") ||
    message.includes("json_schema") ||
    message.includes("json schema") ||
    message.includes("responsejsonschema") ||
    message.includes("response_json_schema") ||
    message.includes("text.format") ||
    message.includes("structured output") ||
    message.includes("structured_output") ||
    message.includes("invalid schema") ||
    (/\bformat\b/.test(message) && /\bschema\b/.test(message));

  if (mentionsStructuredOutput) {
    return true;
  }

  if (has400Or422) {
    return /\bschema\b/.test(message) || /\bstructured\b/.test(message);
  }

  return false;
}

/**
 * 根据 LLM 返回的 sourceHeadingIds 汇总 MarkdownHeadingTree 中的正文字符数。
 */
export function enrichChaptersWithHeadingTree(
  chapters: ChapterInfo[],
  tree: MarkdownHeadingTree,
): ChapterInfo[] {
  if (!chapters.length || !tree.nodes.length) {
    return chapters;
  }
  const byId = new Map(tree.nodes.map((node) => [node.id, node]));
  return chapters.map((chapter) => {
    if (!chapter.sourceHeadingIds?.length) {
      return chapter;
    }
    let total = 0;
    let matched = false;
    const seen = new Set<string>();
    for (const rawId of chapter.sourceHeadingIds) {
      const id = rawId.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const node = byId.get(id);
      if (node) {
        total += node.charCount;
        matched = true;
      }
    }
    if (!matched) {
      return chapter;
    }
    return {
      ...chapter,
      charCount: total,
    };
  });
}
