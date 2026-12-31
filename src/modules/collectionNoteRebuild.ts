import { getString } from "../utils/locale";
import {
  getTemplateIdsFromNoteTags,
  INCOMPLETE_NOTE_TAG,
} from "./aiNoteClassifier";
import { ContentExtractor } from "./contentExtractor";
import { LLMEndpointManager } from "./llmEndpointManager";
import {
  getArtifactTags,
  artifactTagBelongsTo,
} from "./templates/templateIdentity";
import { executeActionList } from "./templates/templateActionRunner";
import {
  getTemplateWriteNoteActions,
  type ProcessingTemplate,
  type TemplateExecutionOptions,
  type TemplateExecutionResult,
} from "./templates/types";

export interface NoteRevision {
  noteId: number;
  key: string;
  modified: string;
  digest: string;
}

export async function noteRevision(note: Zotero.Item): Promise<NoteRevision> {
  const { id, key, dateModified } = note;
  const bytes = new TextEncoder().encode(
    JSON.stringify([note.getNote(), note.getTags()]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return {
    noteId: id,
    key,
    modified: dateModified,
    digest: Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join(""),
  };
}

export async function canRebuild(
  item: Zotero.Item,
  template: ProcessingTemplate | null,
): Promise<boolean> {
  if (
    !template?.enabled ||
    !item.isRegularItem() ||
    !item.isEditable() ||
    !Zotero.Libraries.isEditable(item.libraryID) ||
    getTemplateWriteNoteActions(template).length !== 1 ||
    !template.steps.length
  )
    return false;
  const bound = template.endpointId?.trim();
  const endpoints = LLMEndpointManager.getEnabledEndpoints();
  if (
    !endpoints.some(
      (ep) =>
        (!bound || ep.id === bound) && LLMEndpointManager.isEndpointUsable(ep),
    )
  )
    return false;
  return (
    !template.inputs.attachmentFulltext ||
    (await ContentExtractor.hasUsableAnalyzableAttachment(item))
  );
}

export async function currentDraft(
  item: Zotero.Item,
  revision: NoteRevision,
): Promise<Zotero.Item | null> {
  const note = await Zotero.Items.getAsync(revision.noteId);
  if (
    !note ||
    !note.isNote() ||
    !note.isEditable() ||
    note.deleted ||
    note.parentID !== item.id ||
    note.key !== revision.key ||
    note.dateModified !== revision.modified
  )
    return null;
  return (await noteRevision(note)).digest === revision.digest ? note : null;
}

export async function rebuildNote(
  item: Zotero.Item,
  template: ProcessingTemplate,
  revision: NoteRevision,
  options: TemplateExecutionOptions,
  run: (
    template: ProcessingTemplate,
    item: Zotero.Item,
    options: TemplateExecutionOptions,
  ) => Promise<TemplateExecutionResult>,
): Promise<TemplateExecutionResult> {
  const invalid = () =>
    new Error(getString("collection-clean-rebuild-invalid"));
  if (
    !(await canRebuild(item, template)) ||
    !(await currentDraft(item, revision))
  )
    throw invalid();
  // 重启或重试时，若上次已写入新笔记，停止重复生成并保留两份供核对。
  const tags = getArtifactTags(template.id);
  for (const id of item.getNotes()) {
    if (id === revision.noteId) continue;
    const other = await Zotero.Items.getAsync(id);
    if (
      other &&
      other.getTags().some(({ tag }) => artifactTagBelongsTo(tag, tags))
    )
      throw invalid();
  }
  // 禁用步骤写入和槽位草稿，等整个模型流水线成功后才提交唯一的笔记动作。
  const action = getTemplateWriteNoteActions(template)[0];
  const result = await run(
    {
      ...template,
      steps: template.steps.map((step) => ({ ...step, actions: [] })),
      finalActions: [],
    },
    item,
    { ...options, forceOverwrite: true },
  );
  if (result.status !== "completed") return result;
  const step = template.steps.find((step) => step.actions?.includes(action));
  const outputs = result.contextSnapshot.stepOutputs;
  const content =
    action.contentSource === "merged"
      ? result.mergedOutput
      : outputs[action.stepId ?? step?.id ?? ""];
  if (
    !content?.trim() ||
    options.abortSignal?.aborted ||
    !(await currentDraft(item, revision))
  )
    throw invalid();

  const writes = await executeActionList({
    template,
    item,
    step,
    actions: [{ ...action, writeMode: "createNew", enableSlotResume: false }],
    contextSnapshot: result.contextSnapshot,
    stepOutputs: outputs,
    mergedOutput: result.mergedOutput,
    response: result.lastResponse,
    abortSignal: options.abortSignal,
    onActionResult: options.onActionResult,
    onActionCommitted: options.onActionCommitted,
  });
  const saved =
    writes[0]?.noteId && (await Zotero.Items.getAsync(writes[0].noteId));
  if (
    !saved ||
    saved.parentID !== item.id ||
    !saved.getNote()?.trim() ||
    !saved.getTags().some(({ tag }) => artifactTagBelongsTo(tag, tags))
  )
    throw invalid();
  const draft = await currentDraft(item, revision);
  if (!draft || options.abortSignal?.aborted) throw invalid();
  // 保留原稿正文及用户标签，将模板归属转为归档标签。
  for (const { tag } of draft.getTags()) {
    if (
      getTemplateIdsFromNoteTags([{ tag }]).length ||
      tag === INCOMPLETE_NOTE_TAG
    )
      draft.removeTag(tag);
  }
  draft.addTag("AI-Archived:" + template.id);
  await draft.saveTx();
  return { ...result, actionResults: writes };
}
