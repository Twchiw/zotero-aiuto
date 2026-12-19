import { NoteGenerator } from "./noteGenerator";
import { AiNoteService } from "./aiNoteService";
import { hasIncompleteDeepReadContent } from "./deepReadEngine";
import { evaluateSkipRules } from "./templates/skipRuleEngine";
import { buildTemplateContextSnapshot } from "./templates/templateEngine";
import { findResumableTemplateNote } from "./templates/templateNoteWriter";
import type { ProcessingTemplate } from "./templates/types";

export type FixedTaskArtifactType = "summary" | "deepRead";

export interface TaskArtifactProbeResult {
  exists: boolean;
  probeFailed?: boolean;
  reason?: string;
}

export class TaskArtifacts {
  public static async probe(
    taskType: FixedTaskArtifactType,
    item: Zotero.Item,
  ): Promise<TaskArtifactProbeResult> {
    try {
      switch (taskType) {
        case "summary":
          return this.probeSummary(item);
        case "deepRead":
          return this.probeDeepRead(item);
      }

      return {
        exists: false,
        probeFailed: true,
        reason: "unsupported-task-type",
      };
    } catch (error) {
      ztoolkit.log(
        `[zotero-aiuto] Failed to probe ${taskType} artifact for item ${item.id}:`,
        error,
      );
      return {
        exists: false,
        probeFailed: true,
        reason: "probe-failed",
      };
    }
  }

  public static async probeTemplate(
    template: ProcessingTemplate,
    item: Zotero.Item,
  ): Promise<TaskArtifactProbeResult> {
    try {
      const contextSnapshot = await buildTemplateContextSnapshot(
        template,
        item,
      );
      const slotResumeAction =
        template.finalActions.find(
          (a) => a.type === "writeNote" && a.enableSlotResume,
        ) ||
        template.steps
          .flatMap((s) => s.actions || [])
          .find((a) => a.type === "writeNote" && a.enableSlotResume);
      const hasChapterLoop = template.steps.some(
        (s) => s.mode === "chapter_loop",
      );
      if (
        slotResumeAction &&
        slotResumeAction.type === "writeNote" &&
        hasChapterLoop
      ) {
        const resumable = await findResumableTemplateNote({
          item,
          templateId: template.id,
          titleTemplate: slotResumeAction.titleTemplate,
          context: contextSnapshot,
        });
        if (resumable) {
          return { exists: false, reason: "template-slots-incomplete" };
        }
      }

      if (template.skipRules?.enabled) {
        const skipResult = await evaluateSkipRules(
          template,
          item,
          contextSnapshot,
        );
        if (skipResult.shouldSkip) {
          return { exists: true, reason: skipResult.reason };
        }
      }

      return { exists: false, reason: "template-artifact-missing" };
    } catch (error) {
      ztoolkit.log(
        `[zotero-aiuto] Failed to probe template artifact (${template.id}) for item ${item.id}:`,
        error,
      );
      return { exists: false, probeFailed: true, reason: "probe-failed" };
    }
  }

  private static async probeSummary(
    item: Zotero.Item,
  ): Promise<TaskArtifactProbeResult> {
    const note = await NoteGenerator.findExistingNote(item);
    if (!note) {
      return { exists: false, reason: "summary-note-missing" };
    }

    return this.noteHasUsableContent(note)
      ? { exists: true }
      : { exists: false, reason: "summary-note-empty" };
  }

  private static async probeDeepRead(
    item: Zotero.Item,
  ): Promise<TaskArtifactProbeResult> {
    const note = await AiNoteService.findNote(item, "deepRead");
    if (!note) {
      return { exists: false, reason: "deep-read-note-missing" };
    }

    if (!this.noteHasUsableContent(note)) {
      return { exists: false, reason: "deep-read-note-empty" };
    }

    const noteHtml: string = (note as any).getNote?.() || "";
    if (hasIncompleteDeepReadContent(noteHtml)) {
      return { exists: false, reason: "deep-read-slots-incomplete" };
    }

    return { exists: true };
  }

  private static noteHasUsableContent(note: Zotero.Item): boolean {
    const noteHtml: string = (note as any).getNote?.() || "";
    const textContent = noteHtml.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
    return textContent.trim().length > 0;
  }
}

export default TaskArtifacts;
