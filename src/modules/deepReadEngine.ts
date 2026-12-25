/**
 * 逐章精读 zab:slot 槽位读写、标题层级规范化与断点续跑辅助。
 *
 * 所有原始 `zab:slot` marker 的生成与解析集中在此模块内。
 */

import { getString } from "../utils/locale";
import type { DeepReadSlotStatus } from "../utils/prompts";
import { escapeHtml, markdownToZoteroNoteHtml } from "./noteMarkdown";

export type DeepReadSlot = {
  id: string;
  title: string;
  prompt?: string;
  phaseId?: string;
  phaseTitle?: string;
  phaseType?: "sequential_dynamic" | "independent";
  status: DeepReadSlotStatus;
  headingLevel?: 2 | 3;
  sectionHeading?: string;
};

export interface AppendTemplateSlotItem {
  id: string;
  title: string;
  headingLevel?: 2 | 3;
  sectionHeading?: string;
}

export const DEEP_READ_SLOT_PREFIX = "zab:slot";
export const DEEP_READ_PLAN_META_PREFIX = "zab:deep-read-plan";

function normalizeHeadingLevel(level?: 2 | 3): 2 | 3 {
  return level === 3 ? 3 : 2;
}

function normalizeTitleForComparison(title: string): string {
  return title
    .replace(/^#{1,6}\s+/, "")
    .replace(/\s*#+\s*$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function stripLeadingDuplicateMarkdownTitle(
  markdown: string,
  slotTitle?: string,
): string {
  const cleanTarget = normalizeTitleForComparison(slotTitle || "");
  if (!cleanTarget) return markdown;
  const lines = String(markdown ?? "").split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex === -1) return markdown;
  const match = lines[firstIndex]
    .trim()
    .match(/^(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?$/);
  if (!match) return markdown;
  if (normalizeTitleForComparison(match[2]) !== cleanTarget) {
    return markdown;
  }
  return lines
    .slice(firstIndex + 1)
    .join("\n")
    .trimStart();
}

function matchFenceOpen(
  line: string,
): { char: "`" | "~"; length: number } | null {
  const match = line.match(/^[ ]{0,3}(`{3,}|~{3,})/);
  if (!match) return null;
  const marker = match[1];
  const char = marker[0] as "`" | "~";
  if (char === "`" && line.slice(match[0].length).includes("`")) return null;
  return { char, length: marker.length };
}

function isFenceClose(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const pattern = new RegExp(
    `^[ ]{0,3}${fence.char}{${fence.length},}[ \\t]*$`,
  );
  return pattern.test(line);
}

/**
 * 将 Markdown 正文中的 ATX 标题整体下移，使最高级标题至少达到 `minHeadingLevel`。
 * - 跳过围栏代码块（``` / ~~~）内部，避免误改代码注释。
 * - 保持各标题之间的相对层级关系（上限 6）。
 * - 保留单行长句 `# 超过60字以句号结尾` 的去标题处理。
 */
export function shiftMarkdownHeadingLevels(
  markdown: string,
  minHeadingLevel: number,
): string {
  const source = String(markdown ?? "");
  if (!source) return source;
  const targetMin = Math.max(1, Math.min(6, Math.round(minHeadingLevel)));
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);

  // 第一遍：跳过围栏代码块，找到正文最高级 ATX 标题
  let topLevel: number | null = null;
  let fence: { char: "`" | "~"; length: number } | null = null;

  for (const line of lines) {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      continue;
    }
    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      continue;
    }
    const match = line.match(
      /^([ ]{0,3})(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/,
    );
    if (!match) continue;
    const markers = match[2];
    const title = match[3].trim();
    if (!title) continue;
    if (markers.length === 1 && looksLikeProseHeading(title)) {
      continue;
    }
    if (topLevel === null || markers.length < topLevel) {
      topLevel = markers.length;
    }
  }

  const delta =
    topLevel !== null && topLevel < targetMin ? targetMin - topLevel : 0;

  // 第二遍：跳过围栏代码块，应用标题偏移与长句去标题
  fence = null;
  const out = lines.map((line) => {
    if (fence) {
      if (isFenceClose(line, fence)) fence = null;
      return line;
    }
    const open = matchFenceOpen(line);
    if (open) {
      fence = open;
      return line;
    }
    const match = line.match(
      /^([ ]{0,3})(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/,
    );
    if (!match) return line;
    const indent = match[1];
    const markers = match[2];
    const title = match[3].trim();
    if (!title) return line;
    if (markers.length === 1 && looksLikeProseHeading(title)) {
      return `${indent}${title}`;
    }
    const nextLevel = Math.min(6, markers.length + delta);
    return `${indent}${"#".repeat(nextLevel)} ${title}`;
  });

  return out.join(eol);
}

/**
 * 填充指定槽位内容并更新状态为 done 或 error。
 * - 若正文首行与 `slotTitle` 等价，先剥离重复标题。
 * - 槽位标题输出为 `<h{headingLevel}>`，正文标题至少从 `headingLevel + 1` 开始。
 */
export function fillDeepReadSlot(
  noteHtml: string,
  slotId: string,
  markdown: string,
  slotTitle?: string,
  status: "done" | "error" = "done",
  headingLevel: 2 | 3 = 2,
): string {
  const level = normalizeHeadingLevel(headingLevel);
  const headingHtml = slotTitle
    ? `<h${level}>${escapeHtml(slotTitle)}</h${level}>\n`
    : "";
  const bodyMinLevel = slotTitle ? Math.min(6, level + 1) : level;
  const htmlContent =
    status === "done"
      ? `${headingHtml}${markdownToDeepReadSlotHtml(markdown, slotTitle, bodyMinLevel)}`
      : `${headingHtml}<p>❌ ${escapeHtml(markdown)}</p>`;
  return replaceDeepReadSlotHtml(noteHtml, slotId, htmlContent, status);
}

function markdownToDeepReadSlotHtml(
  markdown: string,
  slotTitle: string | undefined,
  minHeadingLevel: number,
): string {
  const deduped = stripLeadingDuplicateMarkdownTitle(markdown, slotTitle);
  const normalizedMarkdown = shiftMarkdownHeadingLevels(
    neutralizeStrikethroughMarkdown(deduped),
    minHeadingLevel,
  );
  const html = markdownToZoteroNoteHtml(normalizedMarkdown);
  return normalizeDeepReadSlotHtml(
    stripStrikethroughHtml(html),
    minHeadingLevel,
  );
}

function normalizeDeepReadSlotHtml(
  html: string,
  minHeadingLevel: number,
): string {
  const fallbackTag = `h${Math.max(2, Math.min(6, minHeadingLevel))}`;
  return html.replace(/<h1>([\s\S]*?)<\/h1>/g, (_match, title: string) => {
    const plainTitle = stripHtml(title).trim();
    if (looksLikeProseHeading(plainTitle)) {
      return `<p>${title}</p>`;
    }
    return `<${fallbackTag}>${title}</${fallbackTag}>`;
  });
}

function neutralizeStrikethroughMarkdown(markdown: string): string {
  return markdown.replace(/~~/g, "\\~\\~");
}

function stripStrikethroughHtml(html: string): string {
  return html
    .replace(/<\/?(?:del|s|strike)\b[^>]*>/gi, "")
    .replace(/\sstyle="[^"]*text-decoration\s*:\s*line-through;?[^"]*"/gi, "")
    .replace(/\sstyle='[^']*text-decoration\s*:\s*line-through;?[^']*'/gi, "");
}

function looksLikeProseHeading(text: string): boolean {
  const normalized = text.replace(/\s+/g, "").trim();
  return normalized.length >= 60 && /[。！？.!?]$/.test(normalized);
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, "");
}

function wrapDeepReadSlotHtml(
  slotId: string,
  innerHtml: string,
  status: DeepReadSlotStatus,
): string {
  return `<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:${status} -->\n${stripStrikethroughHtml(innerHtml)}\n<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:end -->`;
}

export function replaceDeepReadSlotHtml(
  noteHtml: string,
  slotId: string,
  innerHtml: string,
  status: DeepReadSlotStatus,
): string {
  const pattern = new RegExp(
    `<!-- ${DEEP_READ_SLOT_PREFIX}:${escapeRegExp(slotId)}:(?:pending|running|done|error) -->[\\s\\S]*?<!-- ${DEEP_READ_SLOT_PREFIX}:${escapeRegExp(slotId)}:end -->`,
  );
  const replacement = wrapDeepReadSlotHtml(slotId, innerHtml, status);
  // Use a replacer function so `$` sequences inside the generated HTML stay
  // literal. With a string replacement, String.prototype.replace would expand
  // `$&`, `$'`, `$n` and friends, corrupting content such as LaTeX `$<9$`
  // (escaped to `$&lt;9$`) by splicing the matched slot block into the text.
  if (pattern.test(noteHtml)) {
    return noteHtml.replace(pattern, () => replacement);
  }

  return noteHtml;
}

/**
 * 安全向已有骨架笔记追加尚未存在的 zab:slot 槽位。
 */
export function appendTemplateSlotsToNoteHtml(
  noteHtml: string,
  slots: AppendTemplateSlotItem[],
): string {
  const missingSlots = slots.filter(
    (slot) => getDeepReadSlotStatus(noteHtml, slot.id) === null,
  );
  if (!missingSlots.length) return noteHtml;

  const parts: string[] = [];
  let lastSectionHeading = "";
  for (let index = 0; index < missingSlots.length; index++) {
    const slot = missingSlots[index];
    const level = normalizeHeadingLevel(slot.headingLevel);
    const sectionHeading = slot.sectionHeading?.trim() || "";
    if (sectionHeading && sectionHeading !== lastSectionHeading) {
      const escapedHeading = escapeHtml(sectionHeading);
      const headingExists = new RegExp(
        `<h2\\b[^>]*>\\s*${escapeRegExp(escapedHeading)}\\s*</h2>`,
        "i",
      ).test(noteHtml);
      if (!headingExists) {
        parts.push(`<h2>${escapedHeading}</h2>`);
      }
      lastSectionHeading = sectionHeading;
    }
    parts.push(
      [
        `<!-- ${DEEP_READ_SLOT_PREFIX}:${slot.id}:pending -->`,
        `<h${level}>${escapeHtml(slot.title)}</h${level}>`,
        `<p>${getString("deep-read-slot-waiting-placeholder")}</p>`,
        `<!-- ${DEEP_READ_SLOT_PREFIX}:${slot.id}:end -->`,
      ].join("\n"),
    );
    if (index < missingSlots.length - 1) {
      parts.push("<hr/>");
    }
  }

  const trimmed = String(noteHtml ?? "").trimEnd();
  if (!trimmed) {
    return parts.join("\n");
  }
  return [trimmed, "<hr/>", ...parts].join("\n");
}

export function repairDeepReadSlotMath(noteHtml: string): string {
  // Only undo the recognizable replacement expansion, never genuine unfinished rounds.
  const openSlots: Array<{
    id: string;
    status: string;
    start: number;
    bodyStart: number;
  }> = [];
  const parts: string[] = [];
  let copiedUntil = 0;
  const markers =
    /<!-- zab:slot:([^:<>\s]+):(pending|running|done|error|end) -->/g;
  for (const marker of noteHtml.matchAll(markers)) {
    const [comment, slotId, status] = marker;
    const start = marker.index!;
    const end = start + comment.length;
    if (status !== "end") {
      openSlots.push({ id: slotId, status, start, bodyStart: end });
      continue;
    }
    const closedSlot = openSlots.pop();
    const parentSlot = openSlots[openSlots.length - 1];
    if (!closedSlot || closedSlot.id !== slotId) {
      openSlots.length = 0;
      continue;
    }
    if (
      closedSlot.status !== "running" ||
      parentSlot?.status !== "done" ||
      parentSlot.id !== slotId
    ) {
      continue;
    }
    const mathStart = noteHtml.lastIndexOf(
      '<span class="math">',
      closedSlot.start,
    );
    const body = noteHtml.slice(closedSlot.bodyStart, start);
    if (
      mathStart < parentSlot.bodyStart ||
      !/^<span class="math">[^<]*$/.test(
        noteHtml.slice(mathStart, closedSlot.start),
      ) ||
      !/^\s*<h[23]>[^<]*<\/h[23]>\s*<p>[^<]*<\/p>\s*$/.test(body) ||
      !hasDeepReadPlaceholderText(stripHtml(body)) ||
      !/^(?:gt|lt|amp|quot|#\d+|#x[\da-f]+);/i.test(noteHtml.slice(end))
    ) {
      continue;
    }
    parts.push(noteHtml.slice(copiedUntil, closedSlot.start), "$&");
    copiedUntil = end;
  }
  return parts.length ? parts.join("") + noteHtml.slice(copiedUntil) : noteHtml;
}

export function getDeepReadSlotStatus(
  noteHtml: string,
  slotId: string,
): DeepReadSlotStatus | null {
  const match = noteHtml.match(
    new RegExp(
      `<!-- ${DEEP_READ_SLOT_PREFIX}:${escapeRegExp(slotId)}:(pending|running|done|error) -->`,
    ),
  );
  const status = (match?.[1] as DeepReadSlotStatus | undefined) || null;
  if (status) return status;
  return null;
}

export function shouldRunDeepReadSlot(
  noteHtml: string,
  slotId: string,
): boolean {
  const status = getDeepReadSlotStatus(noteHtml, slotId);
  return status === "pending" || status === "running" || status === "error";
}

export function isDeepReadSlotDone(noteHtml: string, slotId: string): boolean {
  return getDeepReadSlotStatus(noteHtml, slotId) === "done";
}

export function extractDoneDeepReadSlotHtml(
  noteHtml: string,
  slotId: string,
): string | null {
  const escaped = escapeRegExp(slotId);
  const match = noteHtml.match(
    new RegExp(
      `<!-- ${DEEP_READ_SLOT_PREFIX}:${escaped}:done -->\\s*([\\s\\S]*?)\\s*<!-- ${DEEP_READ_SLOT_PREFIX}:${escaped}:end -->`,
    ),
  );
  return match?.[1] ?? null;
}

export function hasDeepReadV2Slots(noteHtml: string): boolean {
  return noteHtml.includes(`<!-- ${DEEP_READ_SLOT_PREFIX}:`);
}

export function hasRunnableDeepReadSlots(noteHtml: string): boolean {
  return new RegExp(
    `<!--\\s*${escapeRegExp(DEEP_READ_SLOT_PREFIX)}:(?![^>]*:end\\s*-->)[\\s\\S]*?:(?:pending|running|error)\\s*-->`,
  ).test(noteHtml);
}

export function hasIncompleteDeepReadContent(noteHtml: string): boolean {
  if (hasRunnableDeepReadSlots(noteHtml)) return true;
  const textContent = decodeBasicHtmlEntities(stripHtml(noteHtml));
  return hasDeepReadPlaceholderText(textContent);
}

function hasDeepReadPlaceholderText(text: string): boolean {
  const compact = text.replace(/\s+/g, "").trim();
  const spaced = text.replace(/\s+/g, " ").trim().toLowerCase();
  return (
    /(?:⏳等待生成\.\.\.|🔄正在生成\.\.\.|已取消，重新运行AI精读时会从这里继续。?|❌)/.test(
      compact,
    ) ||
    /(?:waiting for generation|generating\.\.\.|cancelled\. re-run ai deep reading to continue from here|❌)/i.test(
      spaced,
    )
  );
}

export function markDeepReadSlotRunning(
  noteHtml: string,
  slotId: string,
  slotTitle?: string,
  headingLevel: 2 | 3 = 2,
): string {
  const level = normalizeHeadingLevel(headingLevel);
  return replaceDeepReadSlotHtml(
    noteHtml,
    slotId,
    `<h${level}>${escapeHtml(slotTitle || "")}</h${level}>\n<p>${getString("deep-read-slot-running-placeholder")}</p>`,
    "running",
  );
}

export function resetRunningDeepReadSlots(noteHtml: string): string {
  return noteHtml.replace(
    /<!-- zab:slot:([^:]+):running -->[\s\S]*?<!-- zab:slot:\1:end -->/g,
    (_match, slotId: string) =>
      `<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:pending -->\n<p>${getString("deep-read-slot-cancelled-placeholder")}</p>\n<!-- ${DEEP_READ_SLOT_PREFIX}:${slotId}:end -->`,
  );
}

function decodeBasicHtmlEntities(value: string): string {
  return value
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
