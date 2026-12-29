import { getTemplateIdentifiers } from "./types";
import {
  getTemplateIdsFromNoteTags,
  hasNoteTag,
  INCOMPLETE_NOTE_TAG,
  type NoteTag,
} from "../aiNoteClassifier";
import { hasIncompleteDeepReadContent } from "../deepReadEngine";

export interface TemplateCompletionNote {
  id?: number;
  html: string;
  tags: NoteTag[];
  deleted?: boolean;
}

export interface TemplateCompletionTarget {
  id: string;
  name: string;
  identifier?: string;
  identifierAliases?: string[];
}

export interface TemplateCompletionTask {
  itemId: number;
  templateId?: string;
  taskType?: string;
  status: string;
}

export interface TemplateCompletionStatus {
  state: "notRun" | "inProgress" | "complete";
  completed: TemplateCompletionTarget[];
  pending: TemplateCompletionTarget[];
}

function hasGeneratedBody(html: string): boolean {
  const body = String(html || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<h1\b[^>]*>[\s\S]*?<\/h1\s*>/gi, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&(?:amp|lt|gt|quot|#39);/gi, "x")
    .replace(/\s+/g, " ")
    .trim();

  return Boolean(body) || /<(?:img|table|svg|video|audio)\b/i.test(html);
}

/**
 * Return distinct template IDs with a saved, non-incomplete note artifact.
 * A single template can write or append to several child notes, but it counts
 * once for the parent item.
 */
export function getCompletedTemplateIdsFromNotes(
  notes: TemplateCompletionNote[],
): Set<string> {
  const completed = new Set<string>();
  const seenNoteIds = new Set<number>();

  for (const note of notes) {
    if (note.deleted) continue;
    if (typeof note.id === "number") {
      if (seenNoteIds.has(note.id)) continue;
      seenNoteIds.add(note.id);
    }
    if (hasNoteTag(note.tags, INCOMPLETE_NOTE_TAG)) continue;
    if (!hasGeneratedBody(note.html)) continue;
    if (hasIncompleteDeepReadContent(note.html)) continue;

    for (const templateId of getTemplateIdsFromNoteTags(note.tags)) {
      completed.add(templateId);
    }
  }

  return completed;
}

/**
 * Return completed or skipped template tasks, grouped by parent item.
 * These records cover templates whose final actions do not write a note.
 */
export function getCompletedTemplateTaskMap(
  tasks: TemplateCompletionTask[],
): Map<number, Set<string>> {
  const completedByItem = new Map<number, Set<string>>();

  for (const task of tasks) {
    const templateId = String(task.templateId || "").trim();
    if (
      task.taskType !== "template" ||
      !templateId ||
      (task.status !== "completed" && task.status !== "skipped")
    ) {
      continue;
    }

    let completed = completedByItem.get(task.itemId);
    if (!completed) {
      completed = new Set<string>();
      completedByItem.set(task.itemId, completed);
    }
    completed.add(templateId);
  }

  return completedByItem;
}

export function getTemplateCompletionStatus(
  targets: TemplateCompletionTarget[],
  completedTemplateIds: ReadonlySet<string>,
): TemplateCompletionStatus | null {
  if (targets.length === 0) return null;

  const completed: TemplateCompletionTarget[] = [];
  const pending: TemplateCompletionTarget[] = [];
  const seenTemplateIds = new Set<string>();

  for (const target of targets) {
    if (!target.id || seenTemplateIds.has(target.id)) continue;
    seenTemplateIds.add(target.id);
    (getTemplateIdentifiers(target).some((id) => completedTemplateIds.has(id))
      ? completed
      : pending
    ).push(target);
  }

  if (seenTemplateIds.size === 0) return null;

  return {
    state:
      completed.length === 0
        ? "notRun"
        : pending.length === 0
          ? "complete"
          : "inProgress",
    completed,
    pending,
  };
}
