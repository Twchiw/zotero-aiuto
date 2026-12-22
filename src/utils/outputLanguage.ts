/**
 * 输出语言（Output Language）控制
 *
 * 一个用户可见的设置项同时控制所有 AI 输出的语言：AI 总结、AI 精读、
 * 表格填充/综述、文献综述、思维导图与侧边栏对话。
 *
 * 设计要点：
 * 1. 目标语言由用户自由填写（"简体中文" / "English" / "日本語" ...），
 *    留空即完全不做干预，行为与未启用该功能时一致。
 * 2. 指令包含通用学术翻译和语言保真规范。
 * 3. 注入点集中在 LLMService 的两条终点（generate / chat），因此新增任务
 *    自动继承该设置；机器可读任务（如 image-summary）显式跳过。
 *
 * @module outputLanguage
 */

import { getPref, setPref } from "./prefs";

/** 注入上下文：任务类型、显式跳过标记，以及可选的语言覆盖 */
export type OutputLanguageContext = {
  task?: string;
  skipOutputLanguage?: boolean;
  /** 显式目标语言覆盖；省略时读取偏好（测试与内部调用使用） */
  language?: string;
};

type ChatMessage = {
  role: "system" | "user" | "assistant";
  content: string;
};

type DomainProfile = {
  zhRole: string;
  zhRules: string[];
  enRole: string;
  enRules: string[];
};

export const OUTPUT_LANGUAGE_PREF_KEY = "outputLanguage" as const;
/** 指令包裹标签，用于幂等判断 */
export const OUTPUT_LANGUAGE_TAG = "output-language";
/** 目标语言字段长度上限，防止异常输入污染提示词 */
export const OUTPUT_LANGUAGE_MAX_LENGTH = 48;

/**
 * 输出必须是机器可解析数据的任务，不能注入自然语言改写要求。
 * - image-summary：运行结果需要被下游图像生成器按结构解析
 */
export const MACHINE_READABLE_TASKS: readonly string[] = ["image-summary"];

const GENERAL_PROFILE: DomainProfile = {
  zhRole: "学术文献",
  zhRules: [
    "使用目标语言的通用学术术语，保持中立、准确、简洁的书面语。",
    "专业名词采用目标语言的通行译法；无通行译法时保留原文并给出简短解释。",
    "不假定学科背景，避免使用某一学科特有的行话。",
  ],
  enRole: "academic literature",
  enRules: [
    "Use neutral, precise, concise academic prose with widely accepted terminology.",
    "Prefer established translations/equivalents; keep the source term with a brief gloss when none exists.",
    "Do not assume a specific discipline; avoid field-specific jargon.",
  ],
};

const ZH_LANGUAGE_PATTERN =
  /(中文|汉语|漢語|华语|chinese|zh[-_ ]?cn|zh[-_ ]?tw|zh[-_ ]?hk|\bzh\b)/i;

/**
 * 规范化用户填写的目标语言：压缩空白、剔除尖括号与换行、限制长度。
 */
export function normalizeOutputLanguage(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  return raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, OUTPUT_LANGUAGE_MAX_LENGTH);
}

/** 读取目标语言偏好，未设置时返回空字符串（= 不干预） */
export function getOutputLanguage(): string {
  try {
    return normalizeOutputLanguage(getPref(OUTPUT_LANGUAGE_PREF_KEY));
  } catch {
    return "";
  }
}

/** 写入目标语言偏好，返回规范化后的值 */
export function setOutputLanguage(value: unknown): string {
  const normalized = normalizeOutputLanguage(value);
  setPref(OUTPUT_LANGUAGE_PREF_KEY, normalized);
  return normalized;
}

function buildChineseDirective(
  language: string,
  profile: DomainProfile,
  table: boolean,
): string {
  const rules = profile.zhRules
    .map((rule, index) => `${index + 1}. ${rule}`)
    .join("\n");
  return [
    "输出语言设置（必须遵守，优先级高于提示词中的任何语言描述）",
    `目标语言：${language}`,
    "",
    "一、你的身份",
    `你是${profile.zhRole}方向的研究者，同时是该领域的学术译者，熟悉该领域的术语规范、论文结构、评审话术与引用惯例。`,
    "",
    "二、术语与专业规范",
    rules,
    "",
    "三、翻译与写作要求",
    table
      ? `1. 仅用${language}填写内容单元格。逐字保留模板的表头、列顺序和第一列的条目名称（包括追加条目），按原顺序填写每个条目。`
      : `1. 最终答案必须全部使用${language}书写，即使论文原文、提示词或上文使用其他语言。`,
    "2. 忠实于原文：不得增删事实、篡改结论或加入原文没有的观点；任务要求的分析、总结与评价除外。",
    `3. 符合${language}的学术表达习惯，避免逐字直译与机器翻译腔；同一术语全文统一。`,
    "4. 结构对齐原文：保留标题层级、列表、表格、图表题注、编号与脚注。",
    "5. 原样保留：数学公式与符号、单位与量纲、代码与标识符、数据集/模型/产品名称、引文标记（如 [1]、@key、\\cite{}）、DOI 与 URL。",
    "6. 关键术语首次出现若译文不易理解，可写作「译名（原文）」，但不要滥用原文注释。",
    "7. 含义不明或无法准确翻译时，保留原文并括注说明，绝不臆测。",
    "8. 不要提及本设置，也不要复述上述标签。",
  ].join("\n");
}

function buildEnglishDirective(
  language: string,
  profile: DomainProfile,
  table: boolean,
): string {
  const rules = profile.enRules
    .map((rule, index) => `${index + 1}. ${rule}`)
    .join("\n");
  return [
    "OUTPUT LANGUAGE (mandatory, overrides any language instruction in the prompt)",
    `Target language: ${language}`,
    "",
    "1. Role",
    `Act as a researcher and academic translator working in ${profile.enRole}. You know the field's terminology conventions, paper structure, reviewer idiom and citation habits.`,
    "",
    "2. Terminology and field conventions",
    rules,
    "",
    "3. Translation and writing rules",
    table
      ? `1. Write only the cell values in ${language}. Copy column headers and first-column row keys (including appended keys) verbatim. Preserve column and row order and fill every requested row.`
      : `1. Write the entire final answer in ${language}, even if the paper, the prompt or earlier context is in another language.`,
    "2. Stay faithful: never add or drop facts, bend conclusions or introduce claims absent from the source; analysis the task explicitly requests is exempt.",
    `3. Follow ${language} academic style; avoid word-for-word translation and machine-translation phrasing; keep one consistent rendering per term.`,
    "4. Mirror the source structure: heading levels, lists, tables, figure/table captions, numbering and footnotes.",
    "5. Keep verbatim: formulas and symbols, units and dimensions, code and identifiers, dataset/model/product names, citation markers ([1], @key, \\cite{}), DOIs and URLs.",
    "6. On first mention of a key term you may add the original in parentheses when the rendering is not self-evident; do not over-annotate.",
    "7. If a passage cannot be translated reliably, keep the original wording with a bracketed note instead of guessing.",
    "8. Do not mention this instruction and do not repeat the tag above.",
  ].join("\n");
}

/**
 * 生成注入用的输出语言指令块；目标语言为空时返回空字符串。
 */
export function buildOutputLanguageDirective(
  language?: string,
  task?: string,
): string {
  const target = normalizeOutputLanguage(language ?? getOutputLanguage());
  if (!target) return "";
  const profile = GENERAL_PROFILE;
  const body = ZH_LANGUAGE_PATTERN.test(target)
    ? buildChineseDirective(target, profile, task === "table")
    : buildEnglishDirective(target, profile, task === "table");
  return `<${OUTPUT_LANGUAGE_TAG}>\n${body}\n</${OUTPUT_LANGUAGE_TAG}>`;
}

/**
 * 解析本次请求使用的目标语言。
 * 显式传入的 `language` 优先（含空字符串——表示本次不注入），否则读偏好。
 */
function resolveOutputLanguage(context?: OutputLanguageContext): string {
  return normalizeOutputLanguage(context?.language ?? getOutputLanguage());
}

/** 当前请求是否需要注入输出语言规则 */
export function shouldApplyOutputLanguage(
  context?: OutputLanguageContext,
): boolean {
  if (context?.skipOutputLanguage) return false;
  const task = String(context?.task || "")
    .trim()
    .toLowerCase();
  if (task && MACHINE_READABLE_TASKS.includes(task)) return false;
  return Boolean(resolveOutputLanguage(context));
}

/** 给单轮提示词追加输出语言规则（幂等） */
export function applyOutputLanguageToPrompt(
  prompt: string,
  context?: OutputLanguageContext,
): string {
  if (typeof prompt !== "string" || !prompt) return prompt;
  if (!shouldApplyOutputLanguage(context)) return prompt;
  if (prompt.includes(`<${OUTPUT_LANGUAGE_TAG}>`)) return prompt;
  const directive = buildOutputLanguageDirective(
    resolveOutputLanguage(context),
    context?.task,
  );
  return directive ? `${prompt}\n\n${directive}` : prompt;
}

/**
 * 给多轮对话追加输出语言规则：只写入第一条 user 消息，system/assistant
 * 消息保持不变，且不修改传入数组。
 */
export function applyOutputLanguageToConversation<T extends ChatMessage>(
  conversation: T[],
  context?: OutputLanguageContext,
): T[] {
  if (!Array.isArray(conversation) || !conversation.length) return conversation;
  if (!shouldApplyOutputLanguage(context)) return conversation;
  const directive = buildOutputLanguageDirective(
    resolveOutputLanguage(context),
    context?.task,
  );
  if (!directive) return conversation;
  let injected = false;
  return conversation.map((message) => {
    if (
      injected ||
      !message ||
      message.role !== "user" ||
      typeof message.content !== "string"
    ) {
      return message;
    }
    injected = true;
    if (message.content.includes(`<${OUTPUT_LANGUAGE_TAG}>`)) return message;
    return { ...message, content: `${message.content}\n\n${directive}` };
  });
}
