import {
  hasDeepReadV2Slots,
  hasIncompleteDeepReadContent,
} from "./deepReadEngine";

export type NoteTag = { tag: string };

export const SUMMARY_NOTE_TAG = "AI-Summary";
export const DEEP_READ_NOTE_TAG = "AI-DeepRead";
export const INCOMPLETE_NOTE_TAG = "AI-Incomplete";
export const TEMPLATE_NOTE_TAG_PREFIX = "AI-Template:";

export type ZoteroAiutoNoteType = "summary" | "deepRead" | "template";

export interface ZoteroAiutoNoteInspection {
  category: ZoteroAiutoNoteType | null;
  hasSlots: boolean;
  isComplete: boolean;
  templateIds: string[];
}

export function hasNoteTag(tags: NoteTag[], tag: string): boolean {
  return tags.some((entry) => entry.tag === tag);
}

export function getTemplateIdsFromNoteTags(tags: NoteTag[]): string[] {
  const ids: string[] = [];
  for (const entry of tags) {
    const raw = String(entry?.tag || "").trim();
    if (raw.toLowerCase().startsWith(TEMPLATE_NOTE_TAG_PREFIX.toLowerCase())) {
      const id = raw.slice(TEMPLATE_NOTE_TAG_PREFIX.length).trim();
      if (id && !ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

export function isTemplateNote(tags: NoteTag[]): boolean {
  return getTemplateIdsFromNoteTags(tags).length > 0;
}

export function isRegularSummaryNote(
  tags: NoteTag[],
  _noteHtml?: string,
): boolean {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return false;
  if (hasNoteTag(tags, DEEP_READ_NOTE_TAG)) return false;
  return hasNoteTag(tags, SUMMARY_NOTE_TAG);
}

export function isDeepReadNote(tags: NoteTag[], _noteHtml?: string): boolean {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return false;
  return hasNoteTag(tags, DEEP_READ_NOTE_TAG);
}

export function classifyZoteroAiutoNote(
  tags: NoteTag[],
  _noteHtml?: string,
): ZoteroAiutoNoteType | null {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return null;
  if (isTemplateNote(tags)) return "template";
  if (isDeepReadNote(tags)) return "deepRead";
  if (isRegularSummaryNote(tags)) return "summary";
  return null;
}

/**
 * Canonical AI note inspection combining tag classification with zab:slot
 * completion status from deepReadEngine.ts.
 */
export function inspectZoteroAiutoNote(
  tags: NoteTag[],
  noteHtml = "",
): ZoteroAiutoNoteInspection {
  const html = String(noteHtml || "");
  const templateIds = getTemplateIdsFromNoteTags(tags);
  const hasIncompleteTag = hasNoteTag(tags, INCOMPLETE_NOTE_TAG);
  const hasSlots = hasDeepReadV2Slots(html);
  const hasIncompleteSlots = hasSlots && hasIncompleteDeepReadContent(html);

  let category: ZoteroAiutoNoteType | null = null;
  if (templateIds.length > 0) {
    category = "template";
  } else if (hasNoteTag(tags, DEEP_READ_NOTE_TAG) || hasSlots) {
    category = "deepRead";
  } else if (hasNoteTag(tags, SUMMARY_NOTE_TAG)) {
    category = "summary";
  }

  return {
    category,
    hasSlots,
    isComplete: category !== null && !hasIncompleteTag && !hasIncompleteSlots,
    templateIds,
  };
}
