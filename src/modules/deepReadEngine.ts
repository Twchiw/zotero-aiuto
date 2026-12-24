import { markdownToZoteroNoteHtml, escapeHtml } from "./noteMarkdown";
import {
  generateChapterPrompts,
  type ChapterInfo,
  type DeepReadSlotStatus,
  type MultiRoundIndependentPhase,
  type MultiRoundPromptItem,
  type MultiRoundPromptPhase,
  type MultiRoundPromptTemplate,
  type MultiRoundSequentialDynamicPhase,
} from "../utils/prompts";
import { getString } from "../utils/locale";

export type DeepReadSlot = {
  id: string;
  title: string;
  prompt: string;
  phaseId: string;
  phaseTitle: string;
  phaseType: "sequential_dynamic" | "independent";
  status: DeepReadSlotStatus;
};

export type PlannedDeepRead = {
  chapters: ChapterInfo[];
  slots: DeepReadSlot[];
  sequentialSlots: DeepReadSlot[];
  independentSlots: DeepReadSlot[];
};

export type DeepReadPlanMetadata = {
  templateId: string;
  chapters: ChapterInfo[];
  template?: MultiRoundPromptTemplate;
};

export const DEEP_READ_SLOT_PREFIX = "zab:slot";
export const DEEP_READ_PLAN_META_PREFIX = "zab:deep-read-plan";

export function planDeepReadSlots(
  template: MultiRoundPromptTemplate,
  chapters: ChapterInfo[],
): PlannedDeepRead {
  const slots: DeepReadSlot[] = [];
  const sequentialSlots: DeepReadSlot[] = [];
  const independentSlots: DeepReadSlot[] = [];

  for (const phase of template.phases) {
    if (phase.type === "sequential_dynamic") {
      const phaseSlots = createSequentialSlots(phase, chapters);
      slots.push(...phaseSlots);
      sequentialSlots.push(...phaseSlots);
      continue;
    }

    const phaseSlots = createIndependentSlots(phase);
    slots.push(...phaseSlots);
    independentSlots.push(...phaseSlots);
  }

  validatePlannedSlotIds(slots);
  return { chapters, slots, sequentialSlots, independentSlots };
}

export function buildDeepReadSkeletonHtml(
  itemTitle: string,
  template: MultiRoundPromptTemplate,
  planned: PlannedDeepRead,
): string {
  const parts: string[] = [
    buildPlanMetadataComment(template, planned.chapters),
    `<h1>${getString("deep-read-note-title", { args: { title: escapeHtml(truncateTitle(itemTitle)) } })}</h1>`,
    `<h2>${getString("deep-read-chapter-analysis-heading")}</h2>`,
    ...buildChapterListHtml(planned.chapters),
  ];

  for (const phase of template.phases) {
    const phaseSlots = planned.slots.filter(
      (slot) => slot.phaseId === phase.id,
    );
    if (!phaseSlots.length) continue;
    for (let index = 0; index < phaseSlots.length; index++) {
      const slot = phaseSlots[index];
      parts.push(buildPendingSlotHtml(slot));
      if (index < phaseSlots.length - 1) {
        parts.push("<hr/>");
      }
    }
  }

  return parts.join("\n");
}

export function ensureDeepReadSlotsHtml(
  noteHtml: string,
  planned: PlannedDeepRead,
): string {
  const missingSlots = planned.slots.filter(
    (slot) => getDeepReadSlotStatus(noteHtml, slot.id) === null,
  );
  if (!missingSlots.length) return noteHtml;

  return [
    noteHtml,
    "<hr/>",
    ...missingSlots.flatMap((slot, index) => {
      const parts = [buildPendingSlotHtml(slot)];
      if (index < missingSlots.length - 1) parts.push("<hr/>");
      return parts;
    }),
  ].join("\n");
}

export function fillDeepReadSlot(
  noteHtml: string,
  slotId: string,
  markdown: string,
  slotTitle?: string,
  status: "done" | "error" = "done",
): string {
  const headingHtml = shouldPrependSlotHeading(markdown, slotTitle)
    ? `<h2>${escapeHtml(slotTitle || "")}</h2>\n`
    : "";
  const htmlContent =
    status === "done"
      ? `${headingHtml}${markdownToDeepReadSlotHtml(markdown)}`
      : `${headingHtml}<p>❌ ${escapeHtml(markdown)}</p>`;
  return replaceDeepReadSlotHtml(noteHtml, slotId, htmlContent, status);
}

function markdownToDeepReadSlotHtml(markdown: string): string {
  const normalizedMarkdown = normalizeDeepReadSlotMarkdown(
    neutralizeStrikethroughMarkdown(markdown),
  );
  const html = markdownToZoteroNoteHtml(normalizedMarkdown);
  return normalizeDeepReadSlotHtml(stripStrikethroughHtml(html));
}

function normalizeDeepReadSlotMarkdown(markdown: string): string {
  return markdown.replace(
    /^(#{1,6})\s+(.+?)\s*#*\s*$/gm,
    (match, markers: string, rawTitle: string) => {
      const title = rawTitle.trim();
      if (!title) return match;
      if (markers.length === 1 && looksLikeProseHeading(title)) {
        return title;
      }
      const level = Math.max(2, markers.length);
      return `${"#".repeat(level)} ${title}`;
    },
  );
}

function normalizeDeepReadSlotHtml(html: string): string {
  return html.replace(/<h1>([\s\S]*?)<\/h1>/g, (_match, title: string) => {
    const plainTitle = stripHtml(title).trim();
    if (looksLikeProseHeading(plainTitle)) {
      return `<p>${title}</p>`;
    }
    return `<h2>${title}</h2>`;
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

function hasGeneratedSectionContent(html: string): boolean {
  const text = decodeBasicHtmlEntities(stripHtml(removeLeadingHeading(html)));
  return (
    text.replace(/\s+/g, "").trim().length > 20 &&
    !hasDeepReadPlaceholderText(text)
  );
}

function removeLeadingHeading(html: string): string {
  return html.replace(/^\s*<h[1-6]\b[^>]*>[\s\S]*?<\/h[1-6]>\s*/i, "");
}

function shouldPrependSlotHeading(
  markdown: string,
  slotTitle?: string,
): boolean {
  if (!slotTitle) return false;
  return !/^\s*#{1,2}\s+\S/m.test(markdown);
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
      !/^\s*<h2>[^<]*<\/h2>\s*<p>[^<]*<\/p>\s*$/.test(body) ||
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
): string {
  return replaceDeepReadSlotHtml(
    noteHtml,
    slotId,
    `<h2>${escapeHtml(slotTitle || "")}</h2>\n<p>${getString("deep-read-slot-running-placeholder")}</p>`,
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

export function extractDeepReadPlanMetadata(
  noteHtml: string,
): DeepReadPlanMetadata | null {
  const match = noteHtml.match(
    new RegExp(`<!-- ${DEEP_READ_PLAN_META_PREFIX}:([\\s\\S]*?) -->`),
  );
  if (!match?.[1]) return null;
  try {
    const parsed = JSON.parse(decodeURIComponent(match[1]));
    if (!parsed || !Array.isArray(parsed.chapters)) return null;
    return {
      templateId:
        typeof parsed.templateId === "string" ? parsed.templateId : "",
      chapters: parsed.chapters,
      template: parsed.template,
    };
  } catch {
    return null;
  }
}

export function extractDeepReadChaptersFromHtml(
  noteHtml: string,
): ChapterInfo[] {
  const chapters: ChapterInfo[] = [];
  const seen = new Set<string>();
  const patterns = [
    /第\s*(\d+)\s*章\s*[：:]\s*([^<\n\r]+)/g,
    /Chapter\s*(\d+)\s*[：:]\s*([^<\n\r]+)/gi,
  ];

  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(noteHtml))) {
      const index = Number(match[1]);
      const rawTitle = decodeBasicHtmlEntities(stripHtml(match[2])).trim();
      if (!Number.isInteger(index) || index <= 0 || !rawTitle) continue;

      const parsed = parseRenderedChapterTitle(rawTitle);
      const id = `ch${index}`;
      if (seen.has(id)) continue;
      seen.add(id);
      chapters.push({ id, ...parsed });
    }
  }

  return chapters.sort((left, right) => {
    const leftIndex = Number(left.id.replace(/^ch/, ""));
    const rightIndex = Number(right.id.replace(/^ch/, ""));
    return leftIndex - rightIndex;
  });
}

function parseRenderedChapterTitle(title: string): {
  title_zh: string;
  title_en: string;
} {
  const normalized = title.replace(/\s+/g, " ").trim();
  const pair = normalized.match(/^(.+?)（(.+?)）$/);
  if (pair) {
    return { title_zh: pair[1].trim(), title_en: pair[2].trim() };
  }

  const asciiPair = normalized.match(/^(.+?)\((.+?)\)$/);
  if (asciiPair) {
    return { title_zh: asciiPair[1].trim(), title_en: asciiPair[2].trim() };
  }

  return { title_zh: normalized, title_en: "" };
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

function buildPlanMetadataComment(
  template: MultiRoundPromptTemplate,
  chapters: ChapterInfo[],
): string {
  return `<!-- ${DEEP_READ_PLAN_META_PREFIX}:${encodeURIComponent(
    JSON.stringify({ templateId: template.id, template, chapters }),
  )} -->`;
}

function validatePlannedSlotIds(slots: DeepReadSlot[]): void {
  const seen = new Set<string>();
  for (const slot of slots) {
    if (seen.has(slot.id)) {
      throw new Error(
        getString("deep-read-error-duplicate-slot-id", {
          args: { id: slot.id },
        }),
      );
    }
    seen.add(slot.id);
  }
}

function createSequentialSlots(
  phase: MultiRoundSequentialDynamicPhase,
  chapters: ChapterInfo[],
): DeepReadSlot[] {
  const maxChapters = phase.maxChapters || chapters.length;
  const normalizedChapters = normalizeDeepReadChapters(chapters, maxChapters);
  const prompts = [
    ...phase.fixedPrompts,
    ...generateChapterPrompts(
      normalizedChapters,
      phase.chapterTemplate,
      phase.fixedPrompts.length,
      maxChapters,
    ),
  ].sort((left, right) => left.order - right.order);

  return prompts.map((prompt) => promptToSlot(prompt, phase));
}

function createIndependentSlots(
  phase: MultiRoundIndependentPhase,
): DeepReadSlot[] {
  return phase.prompts
    .slice()
    .sort((left, right) => left.order - right.order)
    .map((prompt) => promptToSlot(prompt, phase));
}

function promptToSlot(
  prompt: MultiRoundPromptItem,
  phase: MultiRoundPromptPhase,
): DeepReadSlot {
  return {
    id: normalizeDeepReadSlotId(prompt.id),
    title: normalizeDeepReadPromptTitle(prompt.title),
    prompt: prompt.prompt,
    phaseId: phase.id,
    phaseTitle: phase.title,
    phaseType: phase.type,
    status: "pending",
  };
}

function normalizeDeepReadChapters(
  chapters: ChapterInfo[],
  maxChapters: number,
): ChapterInfo[] {
  const limit = Math.max(
    1,
    Math.min(12, Number.isFinite(maxChapters) ? Math.round(maxChapters) : 12),
  );
  const seenTitles = new Set<string>();
  return chapters.reduce<ChapterInfo[]>((result, chapter, index) => {
    if (result.length >= limit) return result;
    const titleZh = (
      chapter.title_zh ||
      chapter.title_en ||
      getString("deep-read-chapter-default-title", {
        args: { index: index + 1 },
      })
    ).trim();
    const titleEn = (chapter.title_en || "").trim();
    const titleKey = `${titleZh}\n${titleEn}`.toLowerCase();
    if (seenTitles.has(titleKey)) return result;
    seenTitles.add(titleKey);
    result.push({
      id: `ch${result.length + 1}`,
      title_zh: titleZh,
      title_en: titleEn,
    });
    return result;
  }, []);
}

function normalizeDeepReadSlotId(id: string): string {
  return (
    id
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "_")
      .replace(/_+/g, "_")
      .replace(/^_+|_+$/g, "") || "slot"
  );
}

function normalizeDeepReadPromptTitle(title: string): string {
  return title.trim() === getString("deep-read-phase-review-summary")
    ? getString("deep-read-phase-full-paper")
    : title;
}

function buildPendingSlotHtml(slot: DeepReadSlot): string {
  return [
    `<!-- ${DEEP_READ_SLOT_PREFIX}:${slot.id}:pending -->`,
    `<h2>${escapeHtml(slot.title)}</h2>`,
    `<p>${getString("deep-read-slot-waiting-placeholder")}</p>`,
    `<!-- ${DEEP_READ_SLOT_PREFIX}:${slot.id}:end -->`,
  ].join("\n");
}

function buildChapterListHtml(chapters: ChapterInfo[]): string[] {
  if (!chapters.length) {
    return [`<p>${getString("deep-read-no-chapters-placeholder")}</p>`];
  }

  return chapters.map((chapter, index) => {
    const title = formatChapterTitle(chapter);
    return `<p>${getString("deep-read-chapter-list-item", { args: { index: index + 1, title: escapeHtml(title) } })}</p>`;
  });
}

function formatChapterTitle(chapter: ChapterInfo): string {
  const titleZh = chapter.title_zh.trim();
  const titleEn = chapter.title_en.trim();
  if (titleZh && titleEn && titleZh !== titleEn) {
    return `${titleZh}（${titleEn}）`;
  }
  return titleZh || titleEn || getString("deep-read-untitled-chapter");
}

function truncateTitle(title: string): string {
  return title.length > 100 ? `${title.slice(0, 100)}...` : title;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
