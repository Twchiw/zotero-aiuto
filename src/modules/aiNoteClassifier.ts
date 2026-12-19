export type NoteTag = { tag: string };

export const LEGACY_SUMMARY_NOTE_TAG = "AI-Generated";
export const SUMMARY_NOTE_TAG = "AI-Summary";
export const DEEP_READ_NOTE_TAG = "AI-DeepRead";
export const INCOMPLETE_NOTE_TAG = "AI-Incomplete";
const TABLE_NOTE_TAG = "AI-Table";
const CHAT_NOTE_TAGS = ["zotero-aiuto-Chat", "AI-Butler-Chat"];
const MINDMAP_NOTE_TAG = "AI-Mindmap";
const IMAGE_NOTE_TAGS = ["AI-Image-Summary", "AI-ImageSummary"];
export const TEMPLATE_NOTE_TAG_PREFIX = "AI-Template:";

// Accept existing Zotero notes without rewriting their titles or tags.
const AI_SUMMARY_HEADING_RE =
  /<h[12]>\s*(?:AI\s*总结|(?:zotero-aiuto|AI\s*(?:管家|Butler))\s*-\s*(?!\s*(?:后续追问|Follow-up)))/i;
const DEEP_READ_HEADING_RE =
  /<h[12]>\s*(?:AI\s*精读|(?:zotero-aiuto|AI\s*管家)\s*-\s*精读)\s*-/;
const DEEP_READ_SLOT_MARKER_RE =
  /<!--\s*zab:(?:slot|deep-read-plan):[\s\S]*?-->/i;
const CHAT_HEADING_RE =
  /<h2>\s*(?:zotero-aiuto|AI\s*(?:管家|Butler))\s*-?\s*(?:后续追问|追问|Follow-up(?: Chat)?)(?:\s*-|\s*笔记|[\s<])/i;
export const MINDMAP_HEADING_RE =
  /(?:zotero-aiuto|AI\s*(?:管家|Butler))\s*(?:思维导图|Mind Map)\s*-/i;
const IMAGE_HEADING_RE =
  /(?:zotero-aiuto|AI\s*(?:管家|Butler))\s*(?:一图总结|One-Image Summary)\s*-/i;
const TABLE_HEADING_RE = /(?:zotero-aiuto|AI\s*管家).*(?:填表|表格)/;
const REVIEW_HEADING_RE = /(?:zotero-aiuto|AI\s*管家).*(?:文献综述|综述)/;

export type ZoteroAiutoNoteType =
  | "summary"
  | "deepRead"
  | "template"
  | "imageSummary"
  | "mindmap"
  | "tableFill"
  | "chat"
  | "review";

export function hasNoteTag(tags: NoteTag[], tag: string): boolean {
  return tags.some((t) => t.tag === tag);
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

export function isFollowUpChatNote(tags: NoteTag[], noteHtml: string): boolean {
  const hasSummaryTag =
    hasNoteTag(tags, LEGACY_SUMMARY_NOTE_TAG) ||
    hasNoteTag(tags, SUMMARY_NOTE_TAG) ||
    hasNoteTag(tags, DEEP_READ_NOTE_TAG);
  return (
    CHAT_NOTE_TAGS.some((tag) => hasNoteTag(tags, tag)) ||
    (!hasSummaryTag && CHAT_HEADING_RE.test(noteHtml))
  );
}

export function isRegularSummaryNote(
  tags: NoteTag[],
  noteHtml: string,
): boolean {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return false;
  const isMisTaggedSummary = isMisTaggedDeepReadSummaryNote(tags, noteHtml);
  const isTableNote = hasNoteTag(tags, TABLE_NOTE_TAG);
  const isMindmapNote =
    hasNoteTag(tags, MINDMAP_NOTE_TAG) || MINDMAP_HEADING_RE.test(noteHtml);
  const isImageNote =
    IMAGE_NOTE_TAGS.some((tag) => hasNoteTag(tags, tag)) ||
    IMAGE_HEADING_RE.test(noteHtml);
  const isReviewNote =
    hasNoteTag(tags, "AI-Review") || REVIEW_HEADING_RE.test(noteHtml);
  const isDeepRead =
    !isMisTaggedSummary &&
    (hasNoteTag(tags, DEEP_READ_NOTE_TAG) ||
      DEEP_READ_HEADING_RE.test(noteHtml));

  if (
    isDeepRead ||
    isTableNote ||
    isMindmapNote ||
    isImageNote ||
    isReviewNote ||
    isFollowUpChatNote(tags, noteHtml)
  ) {
    return false;
  }

  return (
    isMisTaggedSummary ||
    hasNoteTag(tags, SUMMARY_NOTE_TAG) ||
    hasNoteTag(tags, LEGACY_SUMMARY_NOTE_TAG) ||
    AI_SUMMARY_HEADING_RE.test(noteHtml)
  );
}

export function isDeepReadNote(tags: NoteTag[], noteHtml: string): boolean {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return false;
  if (isMisTaggedDeepReadSummaryNote(tags, noteHtml)) {
    return false;
  }
  return (
    hasNoteTag(tags, DEEP_READ_NOTE_TAG) || DEEP_READ_HEADING_RE.test(noteHtml)
  );
}

export function isMisTaggedDeepReadSummaryNote(
  tags: NoteTag[],
  noteHtml: string,
): boolean {
  return (
    hasNoteTag(tags, DEEP_READ_NOTE_TAG) &&
    AI_SUMMARY_HEADING_RE.test(noteHtml) &&
    !DEEP_READ_HEADING_RE.test(noteHtml) &&
    !DEEP_READ_SLOT_MARKER_RE.test(noteHtml)
  );
}

export function isLegacySummaryNote(
  tags: NoteTag[],
  noteHtml: string,
): boolean {
  return (
    hasNoteTag(tags, LEGACY_SUMMARY_NOTE_TAG) &&
    !hasNoteTag(tags, SUMMARY_NOTE_TAG) &&
    !hasNoteTag(tags, DEEP_READ_NOTE_TAG) &&
    isRegularSummaryNote(tags, noteHtml)
  );
}

export function classifyZoteroAiutoNote(
  tags: NoteTag[],
  noteHtml: string,
): ZoteroAiutoNoteType | null {
  if (hasNoteTag(tags, INCOMPLETE_NOTE_TAG)) return null;
  if (isFollowUpChatNote(tags, noteHtml)) {
    return "chat";
  }
  if (isTemplateNote(tags)) {
    return "template";
  }
  if (isDeepReadNote(tags, noteHtml)) {
    return "deepRead";
  }
  if (isRegularSummaryNote(tags, noteHtml)) {
    return "summary";
  }
  if (
    IMAGE_NOTE_TAGS.some((tag) => hasNoteTag(tags, tag)) ||
    IMAGE_HEADING_RE.test(noteHtml)
  ) {
    return "imageSummary";
  }
  if (hasNoteTag(tags, MINDMAP_NOTE_TAG) || MINDMAP_HEADING_RE.test(noteHtml)) {
    return "mindmap";
  }
  if (hasNoteTag(tags, TABLE_NOTE_TAG) || TABLE_HEADING_RE.test(noteHtml)) {
    return "tableFill";
  }
  if (hasNoteTag(tags, "AI-Review") || REVIEW_HEADING_RE.test(noteHtml)) {
    return "review";
  }

  return null;
}
