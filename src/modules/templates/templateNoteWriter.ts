import {
  conflict,
  resolveConflict,
  unchanged,
  recordRevision,
  type ArtifactWriteOptions,
} from "./artifactProtection";
import { artifactTagBelongsTo, getArtifactTags } from "./templateIdentity";
/**
 * 模板笔记写入器与泛化 zab:slot 骨架笔记续跑辅助。
 *
 * - 支持按 titleTemplate 渲染自定义笔记标题，彻底告别硬编码标题
 * - 支持 overwrite / append / createNew 三种写入模式
 * - 复用 AiNoteService.withNoteWriteLock、noteMarkdown、LLMNoteMetadataService 与 deepReadEngine 的 zab:slot 能力
 */

import { getString } from "../../utils/locale";
import type { ChapterInfo } from "../../utils/prompts";
import {
  getTemplateIdsFromNoteTags,
  INCOMPLETE_NOTE_TAG,
  type NoteTag,
} from "../aiNoteClassifier";
import { AiNoteService } from "../aiNoteService";
import {
  appendTemplateSlotsToNoteHtml,
  DEEP_READ_SLOT_PREFIX,
  fillDeepReadSlot,
  getDeepReadSlotStatus,
  hasDeepReadV2Slots,
  hasRunnableDeepReadSlots,
  markDeepReadSlotRunning,
  repairDeepReadSlotMath,
  resetRunningDeepReadSlots,
  type AppendTemplateSlotItem,
  type DeepReadSlot,
} from "../deepReadEngine";
import {
  LLMNoteMetadataService,
  type LLMNoteMetadata,
} from "../llmNoteMetadata";
import type { LLMResponse } from "../llmproviders/types";
import { escapeHtml, markdownToZoteroNoteHtml } from "../noteMarkdown";
import { extractNoteTitle } from "./skipRuleEngine";
import { renderTemplateString } from "./templateRenderer";
import {
  getTemplateNoteTag,
  normalizeTitleForMatch,
  type TemplateContextSnapshot,
  type WriteNoteAction,
} from "./types";

export const TEMPLATE_SLOT_PREFIX = DEEP_READ_SLOT_PREFIX;
export const TEMPLATE_PLAN_META_PREFIX = "zab:template-plan";

export interface TemplateNoteCandidate {
  id: number;
  html: string;
  tags: NoteTag[];
  dateModifiedMs?: number;
}

export interface TemplatePlanMetadata {
  templateId: string;
  stepId: string;
  chapters: ChapterInfo[];
  stepPlans?: Record<string, ChapterInfo[]>;
  /** 若该槽位笔记在受限上下文（如显式绑定伙伴共享数据）下生成过内容，持久化记录来源端点 ID 以阻止后续重试跨端点泄露 */
  restrictedEndpointId?: string;
}

export interface TemplateWriteResult {
  note: Zotero.Item;
  noteId: number;
  title: string;
  mode: "created" | "overwritten" | "appended";
  html: string;
}

export { normalizeTitleForMatch } from "./types";

function stripLeadingDuplicateTitle(markdown: string, title: string): string {
  const cleanTitle = normalizeTitleForMatch(title);
  if (!cleanTitle) return markdown;
  const lines = String(markdown ?? "").split(/\r?\n/);
  const firstIndex = lines.findIndex((line) => line.trim().length > 0);
  if (firstIndex === -1) return markdown;
  const headingMatch = lines[firstIndex].trim().match(/^#{1,2}\s+(.+?)\s*#*$/);
  if (headingMatch && normalizeTitleForMatch(headingMatch[1]) === cleanTitle) {
    return lines
      .slice(firstIndex + 1)
      .join("\n")
      .trimStart();
  }
  return markdown;
}

/**
 * 将章节条目规范化为 ChapterInfo（仅读取 chapter_title_zh / chapter_title_en）。
 */
function normalizePlanChapterEntry(
  raw: unknown,
  index: number,
): ChapterInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Record<string, unknown>;
  const rawZh =
    typeof entry.chapter_title_zh === "string" ? entry.chapter_title_zh : "";
  const rawEn =
    typeof entry.chapter_title_en === "string" ? entry.chapter_title_en : "";
  const titleZh = rawZh.trim();
  const titleEn = rawEn.trim();
  if (!titleZh && !titleEn) return null;

  const id =
    typeof entry.id === "string" && entry.id.trim()
      ? entry.id.trim()
      : `ch${index + 1}`;
  const normalized: ChapterInfo = {
    id,
    chapter_title_zh: titleZh || titleEn,
    chapter_title_en: titleEn,
  };
  if (Array.isArray(entry.sourceHeadingIds)) {
    const ids = entry.sourceHeadingIds
      .map((item) => (typeof item === "string" ? item.trim() : ""))
      .filter(Boolean);
    if (ids.length > 0) {
      normalized.sourceHeadingIds = ids;
    }
  }
  if (
    typeof entry.charCount === "number" &&
    Number.isFinite(entry.charCount) &&
    entry.charCount >= 0
  ) {
    normalized.charCount = Math.round(entry.charCount);
  }
  return normalized;
}

function normalizePlanChapters(raw: unknown): ChapterInfo[] {
  if (!Array.isArray(raw)) return [];
  const result: ChapterInfo[] = [];
  for (let i = 0; i < raw.length; i++) {
    const normalized = normalizePlanChapterEntry(raw[i], i);
    if (normalized) result.push(normalized);
  }
  return result;
}

/**
 * 纯函数：生成完整模板笔记 HTML（包含 h1 标题与可选模型来源元数据）。
 */
export function buildTemplateNoteHtml(params: {
  title: string;
  markdown: string;
  metadata?: LLMNoteMetadata | null;
}): string {
  const cleanTitle = params.title.trim() || "AI Note";
  const bodyMarkdown = stripLeadingDuplicateTitle(params.markdown, cleanTitle);
  const bodyHtml = markdownToZoteroNoteHtml(bodyMarkdown);
  const rawHtml = `<h1>${escapeHtml(cleanTitle)}</h1>\n${bodyHtml}`;
  if (params.metadata) {
    return LLMNoteMetadataService.wrapHtml(rawHtml, params.metadata);
  }
  return rawHtml;
}

/**
 * 纯函数：生成追加模式（append）的分隔线 + 时间戳区块 HTML。
 */
export function buildTemplateAppendBlockHtml(params: {
  title: string;
  markdown: string;
  timestamp?: string;
  metadata?: LLMNoteMetadata | null;
}): string {
  const cleanTitle = params.title.trim();
  const ts = params.timestamp || new Date().toLocaleString();
  const tsLabel = getString("template-note-append-timestamp", {
    args: { timestamp: ts },
  });
  const bodyMarkdown = cleanTitle
    ? stripLeadingDuplicateTitle(params.markdown, cleanTitle)
    : params.markdown;
  const bodyHtml = markdownToZoteroNoteHtml(bodyMarkdown);
  const heading = cleanTitle
    ? `<h2>${escapeHtml(cleanTitle)}</h2>\n<p><em>${escapeHtml(tsLabel)}</em></p>`
    : `<p><em>${escapeHtml(tsLabel)}</em></p>`;
  const blockHtml = `${heading}\n${bodyHtml}`;
  const wrapped = params.metadata
    ? LLMNoteMetadataService.wrapHtml(blockHtml, params.metadata)
    : blockHtml;
  return `<hr/>\n${wrapped}`;
}

/**
 * 纯函数：按渲染后的标题和 `AI-Template:<id>` 标签匹配已有子笔记。
 * 优先级：明确归属优先，同归属按标题匹配；同优先级选最近修改。
 */
export function findMatchingTemplateNoteCandidate<
  T extends TemplateNoteCandidate,
>(
  notes: T[],
  options: {
    renderedTitle: string;
    templateTag: string;
    templateTags?: string[];
    allowTagFallback?: boolean;
  },
): T | null {
  const targetTitle = normalizeTitleForMatch(options.renderedTitle);
  const templateTag = options.templateTag.trim();

  let best: T | null = null;
  let bestScore = 0;

  for (const note of notes) {
    const noteTitle = normalizeTitleForMatch(extractNoteTitle(note.html));
    const titleMatched = Boolean(targetTitle && noteTitle === targetTitle);
    const ownTags = options.templateTags || [templateTag];
    const ids = getTemplateIdsFromNoteTags(note.tags);
    if (
      ids.some((id) => !artifactTagBelongsTo(getTemplateNoteTag(id), ownTags))
    )
      continue;
    const tagMatched = note.tags.some((entry) =>
      artifactTagBelongsTo(entry.tag, ownTags),
    );
    if (!tagMatched || (!titleMatched && options.allowTagFallback === false))
      continue;
    const score = (titleMatched ? 1 : 0) + (tagMatched ? 2 : 0);

    if (
      score > bestScore ||
      (score === bestScore &&
        (note.dateModifiedMs ?? 0) >= (best?.dateModifiedMs ?? 0))
    ) {
      best = note;
      bestScore = score;
    }
  }

  return best;
}

/**
 * 纯函数：生成模板逐章步骤的 plan 元数据注释。
 */
export function buildTemplatePlanMetadataComment(
  meta: TemplatePlanMetadata,
): string {
  return `<!-- ${TEMPLATE_PLAN_META_PREFIX}:${encodeURIComponent(
    JSON.stringify(meta),
  )} -->`;
}

/**
 * 纯函数：更新或插入笔记 HTML 中的 `zab:template-plan` 元数据注释。
 */
export function upsertTemplatePlanMetadataComment(
  noteHtml: string,
  meta: TemplatePlanMetadata,
): string {
  const existing = extractTemplatePlanMetadata(noteHtml);
  const restrictedEndpointId =
    meta.restrictedEndpointId?.trim() ||
    existing?.restrictedEndpointId?.trim() ||
    undefined;
  const mergedMeta: TemplatePlanMetadata = {
    ...meta,
    ...(restrictedEndpointId ? { restrictedEndpointId } : {}),
  };
  const comment = buildTemplatePlanMetadataComment(mergedMeta);
  const pattern = new RegExp(
    `<!-- ${TEMPLATE_PLAN_META_PREFIX}:[\\s\\S]*? -->`,
  );
  if (pattern.test(noteHtml)) {
    return noteHtml.replace(pattern, () => comment);
  }
  return `${comment}\n${noteHtml}`;
}

/**
 * 纯函数：从笔记 HTML 读取模板章节规划元数据（仅解析 `zab:template-plan`）。
 */
export function extractTemplatePlanMetadata(
  noteHtml: string,
): TemplatePlanMetadata | null {
  const html = String(noteHtml ?? "");
  const templateMatch = html.match(
    new RegExp(`<!-- ${TEMPLATE_PLAN_META_PREFIX}:([\\s\\S]*?) -->`),
  );
  if (templateMatch?.[1]) {
    try {
      const parsed = JSON.parse(decodeURIComponent(templateMatch[1]));
      if (parsed && Array.isArray(parsed.chapters)) {
        const stepPlans: Record<string, ChapterInfo[]> = {};
        if (parsed.stepPlans && typeof parsed.stepPlans === "object") {
          for (const [k, v] of Object.entries(
            parsed.stepPlans as Record<string, unknown>,
          )) {
            const list = normalizePlanChapters(v);
            if (list.length > 0) {
              stepPlans[k] = list;
            }
          }
        }
        const restrictedEndpointId =
          typeof parsed.restrictedEndpointId === "string" &&
          parsed.restrictedEndpointId.trim()
            ? parsed.restrictedEndpointId.trim()
            : undefined;
        return {
          templateId:
            typeof parsed.templateId === "string" ? parsed.templateId : "",
          stepId: typeof parsed.stepId === "string" ? parsed.stepId : "",
          chapters: normalizePlanChapters(parsed.chapters),
          ...(Object.keys(stepPlans).length > 0 ? { stepPlans } : {}),
          ...(restrictedEndpointId ? { restrictedEndpointId } : {}),
        };
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * 纯函数：构造模板 `chapter_loop` 与纳入合并输出步骤的统一 zab:slot 骨架笔记 HTML。
 */
export function buildTemplateChapterSkeletonHtml(params: {
  title: string;
  templateId: string;
  stepId: string;
  chapters: ChapterInfo[];
  stepPlans?: Record<string, ChapterInfo[]>;
  restrictedEndpointId?: string;
  slots: Array<DeepReadSlot | AppendTemplateSlotItem>;
}): string {
  const restrictedEndpointId = params.restrictedEndpointId?.trim() || undefined;
  const meta: TemplatePlanMetadata = {
    templateId: params.templateId,
    stepId: params.stepId,
    chapters: params.chapters,
    ...(params.stepPlans && Object.keys(params.stepPlans).length > 0
      ? { stepPlans: params.stepPlans }
      : {}),
    ...(restrictedEndpointId ? { restrictedEndpointId } : {}),
  };
  const header = [
    buildTemplatePlanMetadataComment(meta),
    `<h1>${escapeHtml(params.title.trim() || "AI Note")}</h1>`,
  ].join("\n");

  if (!params.slots.length) {
    return header;
  }

  const slotsHtml = appendTemplateSlotsToNoteHtml(
    "",
    params.slots.map((slot) => ({
      id: slot.id,
      title: slot.title,
      headingLevel: slot.headingLevel,
      sectionHeading: slot.sectionHeading,
    })),
  );
  return `${header}\n${slotsHtml}`;
}

function resolveTemplateNoteTags(
  templateId: string,
  extraTags?: string[],
): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  const push = (tag: string) => {
    const trimmed = String(tag ?? "").trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    tags.push(trimmed);
  };
  push(getArtifactTags(templateId)[0]);
  if (Array.isArray(extraTags)) {
    for (const tag of extraTags) {
      if (!tag.trim().toLowerCase().startsWith("ai-template:")) push(tag);
    }
  }
  return tags;
}

function ensureNoteTags(
  note: Zotero.Item,
  tags: string[],
  templateId: string,
): void {
  const ownTags = getArtifactTags(templateId);
  for (const entry of (note.getTags?.() || []) as NoteTag[]) {
    if (entry.tag !== tags[0] && artifactTagBelongsTo(entry.tag, ownTags))
      note.removeTag?.(entry.tag);
  }
  const current = ((note.getTags?.() || []) as NoteTag[]).map((t) => t.tag);
  for (const tag of tags) {
    if (!current.includes(tag)) {
      note.addTag(tag);
    }
  }
}

function removeIncompleteNoteTag(note: Zotero.Item): void {
  const current = (note.getTags?.() || []) as Array<{
    tag: string;
    type?: number;
  }>;
  if (!current.some((t) => t.tag === INCOMPLETE_NOTE_TAG)) return;
  if (typeof note.removeTag === "function") {
    note.removeTag(INCOMPLETE_NOTE_TAG);
    return;
  }
  note.setTags?.(
    current
      .filter((t) => t.tag !== INCOMPLETE_NOTE_TAG)
      .map((t) => ({ tag: t.tag, type: t.type ?? 0 })),
  );
}

export async function listChildNoteRecords(
  parentItem: Zotero.Item,
): Promise<Array<TemplateNoteCandidate & { note: Zotero.Item }>> {
  const noteIDs: number[] = parentItem.getNotes?.() || [];
  const records: Array<TemplateNoteCandidate & { note: Zotero.Item }> = [];
  for (const nid of new Set(noteIDs)) {
    const note = await Zotero.Items.getAsync(nid);
    if (!note || note.deleted || note.parentID !== parentItem.id) continue;
    const html = String((note as Zotero.Item).getNote?.() || "");
    const tags = ((note as Zotero.Item).getTags?.() || []) as NoteTag[];
    const dateModifiedMs =
      Date.parse(
        String((note as { dateModified?: string }).dateModified || ""),
      ) || 0;
    records.push({
      id: (note as Zotero.Item).id,
      note: note as Zotero.Item,
      html,
      tags,
      dateModifiedMs,
    });
  }
  return records;
}

/**
 * 查找指定模板下存在未完成 `zab:slot` 槽位的骨架笔记，用于断点续跑。
 */
export async function findResumableTemplateNote(params: {
  item: Zotero.Item;
  templateId: string;
  titleTemplate: string;
  context: TemplateContextSnapshot;
}): Promise<{ note: Zotero.Item; html: string } | null> {
  const parentItem =
    (await AiNoteService.resolveParentItem(params.item)) || params.item;
  const records = await listChildNoteRecords(parentItem);
  const templateTags = getArtifactTags(params.templateId);
  const renderedTitle = normalizeTitleForMatch(
    renderTemplateString(params.titleTemplate, params.context),
  );

  const target = selectResumableNote(records, templateTags, renderedTitle);
  return target
    ? { note: target.note, html: repairDeepReadSlotMath(target.html) }
    : null;
}

export function selectResumableNote<T extends TemplateNoteCandidate>(
  records: T[],
  templateTags: string[],
  renderedTitle: string,
  allowTagFallback = true,
): T | null {
  const resumable = records.filter((record) => {
    if (!hasDeepReadV2Slots(record.html)) return false;
    if (!hasRunnableDeepReadSlots(record.html)) return false;
    const foreignTag = getTemplateIdsFromNoteTags(record.tags).some(
      (id) => !artifactTagBelongsTo(getTemplateNoteTag(id), templateTags),
    );
    if (foreignTag) return false;
    const tagMatched = record.tags.some((entry) =>
      artifactTagBelongsTo(entry.tag, templateTags),
    );
    if (tagMatched && allowTagFallback) return true;
    // 若该骨架笔记已明确带有其他模板的 AI-Template:<id> 标签，不按标题误匹配
    if (!tagMatched && getTemplateIdsFromNoteTags(record.tags).length > 0) {
      return false;
    }
    const titleMatched =
      renderedTitle &&
      normalizeTitleForMatch(extractNoteTitle(record.html)) === renderedTitle;
    const plan = extractTemplatePlanMetadata(record.html);
    return Boolean(
      titleMatched &&
      (tagMatched ||
        (plan &&
          templateTags.some((tag) =>
            artifactTagBelongsTo(getTemplateNoteTag(plan.templateId), [tag]),
          ))),
    );
  });

  if (!resumable.length) return null;
  resumable.sort((a, b) => {
    const rank = (record: TemplateNoteCandidate) =>
      (record.tags.some((entry) =>
        artifactTagBelongsTo(entry.tag, templateTags),
      )
        ? 2
        : 0) +
      (normalizeTitleForMatch(extractNoteTitle(record.html)) === renderedTitle
        ? 1
        : 0);
    return (
      rank(b) - rank(a) || (b.dateModifiedMs ?? 0) - (a.dateModifiedMs ?? 0)
    );
  });
  return resumable[0];
}

/**
 * 查找 overwrite 模式下匹配的既有模板笔记，避免强制重跑或关闭跳过规则时新建重复笔记。
 */
export async function findMatchingTemplateNoteForOverwrite(params: {
  item: Zotero.Item;
  templateId: string;
  titleTemplate: string;
  context: TemplateContextSnapshot;
  allowTagFallback?: boolean;
}): Promise<Zotero.Item | null> {
  const parentItem =
    (await AiNoteService.resolveParentItem(params.item)) || params.item;
  const records = await listChildNoteRecords(parentItem);
  const templateTags = getArtifactTags(params.templateId);
  const templateTag = templateTags[0];
  const renderedTitle =
    renderTemplateString(params.titleTemplate, params.context).trim() ||
    params.context.title ||
    params.context.templateName;
  const match = findMatchingTemplateNoteCandidate(records, {
    renderedTitle,
    templateTag,
    templateTags,
    allowTagFallback: params.allowTagFallback,
  });
  return match?.note || null;
}

async function protectedNoteTarget(
  parent: Zotero.Item,
  templateId: string,
  title: string,
  owned: Zotero.Item | null,
  protection: ArtifactWriteOptions = {},
): Promise<Zotero.Item | null> {
  const records = await listChildNoteRecords(parent);
  const candidates = records.filter(
    (record) =>
      normalizeTitleForMatch(extractNoteTitle(record.html)) ===
      normalizeTitleForMatch(title),
  );
  const target = owned
    ? records.find((record) => record.note.id === owned.id)
    : candidates[0];
  if (!target) {
    if (owned) conflict();
    return null;
  }
  const tags = getArtifactTags(templateId);
  const ids = getTemplateIdsFromNoteTags(target.tags);
  const foreign = ids.some(
    (id) => !artifactTagBelongsTo(getTemplateNoteTag(id), tags),
  );
  if (owned && (foreign || !ids.length)) conflict();
  if (protection.bypassConflictCheck) {
    return target.note;
  }
  if (owned && (await unchanged(target.note, target.html))) return target.note;
  const choice = await resolveConflict(
    target.html,
    !foreign && candidates.length <= 1,
    protection,
  );
  if (choice === "copy") return null;
  if (
    target.note.parentID !== parent.id ||
    target.note.deleted ||
    target.note.getNote() !== target.html ||
    JSON.stringify(target.note.getTags()) !== JSON.stringify(target.tags)
  )
    conflict();
  return target.note;
}

/**
 * 在写锁保护下创建或更新 `chapter_loop` 骨架笔记。
 */
export async function saveTemplateSkeletonNote(params: {
  item: Zotero.Item;
  templateId: string;
  title: string;
  html: string;
  noteTags?: string[];
  existingNote?: Zotero.Item | null;
  protection?: ArtifactWriteOptions;
}): Promise<{ note: Zotero.Item; created: boolean }> {
  const parentItem =
    (await AiNoteService.resolveParentItem(params.item)) || params.item;
  const lockScope = `template:${params.templateId}`;
  const allTags = resolveTemplateNoteTags(params.templateId, params.noteTags);

  return AiNoteService.withNoteWriteLock(parentItem, lockScope, async () => {
    const target = await protectedNoteTarget(
      parentItem,
      params.templateId,
      params.title,
      params.existingNote || null,
      params.protection,
    );
    if (target) {
      target.setNote(params.html);
      ensureNoteTags(target, allTags, params.templateId);
      await target.saveTx();
      await recordRevision(target, target.getNote());
      return { note: target, created: false };
    }

    const note = new Zotero.Item("note");
    note.libraryID = parentItem.libraryID;
    note.parentID = parentItem.id;
    note.setNote(params.html);
    for (const tag of allTags) {
      note.addTag(tag);
    }
    await note.saveTx();
    await recordRevision(note, note.getNote());
    return { note, created: true };
  });
}

/**
 * 在写锁保护下增量更新单个 `zab:slot` 槽位状态与内容。
 */
export async function updateTemplateSlotNote(params: {
  parentItem: Zotero.Item;
  templateId: string;
  note: Zotero.Item;
  updater: (currentHtml: string) => string;
  onSaved?: (savedHtml: string) => Promise<void>;
}): Promise<string> {
  const lockScope = `template:${params.templateId}`;
  return AiNoteService.withNoteWriteLock(
    params.parentItem,
    lockScope,
    async () => {
      const currentHtml = repairDeepReadSlotMath(
        String(params.note.getNote?.() || ""),
      );
      const nextHtml = params.updater(currentHtml);
      if (nextHtml !== currentHtml) {
        params.note.setNote(nextHtml);
        try {
          await params.note.saveTx();
        } catch (error) {
          // 持久化失败时回滚内存笔记内容，避免残留未保存的 running 等中间槽位状态。
          params.note.setNote(currentHtml);
          throw error;
        }
        await params.onSaved?.(nextHtml);
      }
      await recordRevision(params.note, params.note.getNote());
      return nextHtml;
    },
  );
}

/**
 * 无损收尾 `zab:slot` 骨架笔记：
 * - 确保模板标签完整
 * - 移除 `AI-Incomplete` 标签（如有）
 * - 可选附加 `LLMNoteMetadataService` 来源注释而不破坏 `zab:slot` 与 `zab:template-plan`
 */
export async function finalizeTemplateSlotNote(params: {
  parentItem: Zotero.Item;
  templateId: string;
  note: Zotero.Item;
  noteTags?: string[];
  response?: LLMResponse | null;
}): Promise<string> {
  const lockScope = `template:${params.templateId}`;
  const allTags = resolveTemplateNoteTags(params.templateId, params.noteTags);

  return AiNoteService.withNoteWriteLock(
    params.parentItem,
    lockScope,
    async () => {
      let currentHtml = repairDeepReadSlotMath(
        String(params.note.getNote?.() || ""),
      );
      if (
        params.response &&
        !currentHtml.includes("ZOTERO_AIUTO_LLM_BLOCK_BEGIN::v1::")
      ) {
        const metadata = LLMNoteMetadataService.fromResponse(
          "custom",
          params.response,
        );
        currentHtml = LLMNoteMetadataService.wrapHtml(currentHtml, metadata);
      }
      params.note.setNote(currentHtml);
      ensureNoteTags(params.note, allTags, params.templateId);
      removeIncompleteNoteTag(params.note);
      await params.note.saveTx();
      await recordRevision(params.note, params.note.getNote());
      return currentHtml;
    },
  );
}

/**
 * 按模板 writeNote 动作写入笔记（复用并发写锁、Markdown 渲染与 LLM 元数据服务）。
 */
export async function writeTemplateNote(params: {
  item: Zotero.Item;
  templateId: string;
  action: WriteNoteAction;
  context: TemplateContextSnapshot;
  markdown: string;
  response?: LLMResponse | null;
  existingNoteOverride?: Zotero.Item | null;
  protection?: ArtifactWriteOptions;
  allowTagFallback?: boolean;
}): Promise<TemplateWriteResult> {
  const parentItem =
    (await AiNoteService.resolveParentItem(params.item)) || params.item;
  const renderedTitle =
    renderTemplateString(params.action.titleTemplate, params.context).trim() ||
    params.context.title ||
    params.context.templateName;
  const allTags = resolveTemplateNoteTags(
    params.templateId,
    params.action.noteTags,
  );
  const templateTags = getArtifactTags(params.templateId);
  const templateTag = templateTags[0];
  const metadata = params.response
    ? LLMNoteMetadataService.fromResponse("custom", params.response)
    : null;
  const lockScope = `template:${params.templateId}`;

  return AiNoteService.withNoteWriteLock(parentItem, lockScope, async () => {
    let matchedNote: Zotero.Item | null = null;
    const rewriteSpecificCreatedNote = Boolean(
      params.action.writeMode === "createNew" &&
      params.protection?.bypassConflictCheck &&
      params.existingNoteOverride &&
      !params.existingNoteOverride.deleted &&
      params.existingNoteOverride.parentID === parentItem.id,
    );
    if (params.action.writeMode !== "createNew") {
      if (params.existingNoteOverride) {
        matchedNote = params.existingNoteOverride;
      } else {
        const records = await listChildNoteRecords(parentItem);
        const match = findMatchingTemplateNoteCandidate(records, {
          renderedTitle,
          templateTag,
          templateTags,
          allowTagFallback: params.allowTagFallback,
        });
        matchedNote = match?.note || null;
      }
    } else if (rewriteSpecificCreatedNote) {
      matchedNote = params.existingNoteOverride || null;
    }

    if (params.action.writeMode !== "createNew") {
      matchedNote = await protectedNoteTarget(
        parentItem,
        params.templateId,
        renderedTitle,
        matchedNote,
        params.protection,
      );
    }
    if (matchedNote && params.action.writeMode === "append") {
      const existingHtml = String(matchedNote.getNote?.() || "");
      const appendBlock = buildTemplateAppendBlockHtml({
        title: renderedTitle,
        markdown: params.markdown,
        metadata,
      });
      const finalHtml = existingHtml
        ? `${existingHtml}\n${appendBlock}`
        : buildTemplateNoteHtml({
            title: renderedTitle,
            markdown: params.markdown,
            metadata,
          });
      matchedNote.setNote(finalHtml);
      ensureNoteTags(matchedNote, allTags, params.templateId);
      await matchedNote.saveTx();
      await recordRevision(matchedNote, matchedNote.getNote());
      return {
        note: matchedNote,
        noteId: matchedNote.id,
        title: renderedTitle,
        mode: "appended",
        html: finalHtml,
      };
    }

    const fullHtml = buildTemplateNoteHtml({
      title: renderedTitle,
      markdown: params.markdown,
      metadata,
    });

    if (
      matchedNote &&
      (params.action.writeMode === "overwrite" || rewriteSpecificCreatedNote)
    ) {
      matchedNote.setNote(fullHtml);
      ensureNoteTags(matchedNote, allTags, params.templateId);
      await matchedNote.saveTx();
      await recordRevision(matchedNote, matchedNote.getNote());
      return {
        note: matchedNote,
        noteId: matchedNote.id,
        title: renderedTitle,
        mode: "overwritten",
        html: fullHtml,
      };
    }

    const note = new Zotero.Item("note");
    note.libraryID = parentItem.libraryID;
    note.parentID = parentItem.id;
    note.setNote(fullHtml);
    for (const tag of allTags) {
      note.addTag(tag);
    }
    await note.saveTx();
    await recordRevision(note, note.getNote());
    return {
      note,
      noteId: note.id,
      title: renderedTitle,
      mode: "created",
      html: fullHtml,
    };
  });
}

export {
  appendTemplateSlotsToNoteHtml,
  fillDeepReadSlot,
  getDeepReadSlotStatus,
  markDeepReadSlotRunning,
  resetRunningDeepReadSlots,
  repairDeepReadSlotMath,
  hasDeepReadV2Slots,
  hasRunnableDeepReadSlots,
  type AppendTemplateSlotItem,
};
