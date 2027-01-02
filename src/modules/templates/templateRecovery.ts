import { getString } from "../../utils/locale";
import { ContentExtractor } from "../contentExtractor";
import type {
  CommittedActionRecord,
  CommittedActionTarget,
  CommittedFieldEntry,
  TaskRunRecoveryState,
} from "../taskQueueTypes";
import { getItemTags } from "../zoteroItemTaxonomy";
import {
  readItemFieldValue,
  type WriteFieldMappingsResult,
} from "./itemFieldService";
import { extractNoteTitle } from "./skipRuleEngine";
import type {
  AddTagsActionData,
  AssignCollectionsActionData,
} from "./taxonomyActionExecutor";
import type { WriteMarkdownResult } from "./templateMarkdownWriter";
import type { TemplateWriteResult } from "./templateNoteWriter";
import {
  noteTitleTarget,
  type ProcessingTemplate,
  type TemplateAction,
  type TemplateActionResult,
  type TemplateContextSnapshot,
  type WriteFieldAction,
  type WriteMarkdownAction,
  type WriteNoteAction,
} from "./types";

const CHECKPOINT_DIR_NAME = "zotero-aiuto-run-checkpoints";
const MAX_PREVIEW_LENGTH = 4000;

let runSequence = 0;

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(String(text ?? ""));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function generateRunId(templateId: string, itemId: number): string {
  const safeTemplate = String(templateId || "tpl")
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .slice(0, 32);
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return `run-${safeTemplate}-${itemId}-${crypto.randomUUID()}`;
  }
  runSequence += 1;
  return `run-${safeTemplate}-${itemId}-${Date.now().toString(36)}-${runSequence}`;
}

export function makeWrittenPreview(
  text: string,
  maxLength = MAX_PREVIEW_LENGTH,
): string {
  const normalized = String(text ?? "");
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength)}…`;
}

function normalizePathPart(raw: string | undefined): string {
  return String(raw ?? "")
    .replace(/\\/g, "/")
    .replace(/\/+$/g, "")
    .trim();
}

/**
 * 为模板动作生成跨重启稳定的唯一动作键。
 * scopeId 为步骤 ID（步骤级动作）或 ""（最终动作）。
 */
export function buildTemplateActionKey(
  scopeId: string,
  actionIndex: number,
  action: TemplateAction,
): string {
  const scope = String(scopeId || "").trim();
  switch (action.type) {
    case "writeNote":
      return JSON.stringify([
        scope,
        actionIndex,
        action.type,
        noteTitleTarget(action.titleTemplate),
        action.writeMode,
        action.contentSource,
        String(action.stepId || "").trim(),
      ]);
    case "writeMarkdown":
      return JSON.stringify([
        scope,
        actionIndex,
        action.type,
        action.destination,
        normalizePathPart(action.folderPath),
        String(action.fileNameTemplate || "").trim(),
        action.writeMode,
        action.contentSource,
        String(action.stepId || "").trim(),
      ]);
    case "writeField":
      if (action.mode === "json") {
        const mappings = (action.mappings || []).map((m) => [
          String(m.jsonKey || "").trim(),
          m.targetType,
          String(m.fieldName || "").trim(),
          m.writeMode,
        ]);
        return JSON.stringify([
          scope,
          actionIndex,
          action.type,
          "json",
          String(action.sourceStepId || action.stepId || "").trim(),
          mappings,
        ]);
      }
      return JSON.stringify([
        scope,
        actionIndex,
        action.type,
        "text",
        action.targetType,
        String(action.fieldName || "").trim(),
        action.writeMode,
        action.contentSource,
        String(action.stepId || "").trim(),
      ]);
    case "addTags":
      return JSON.stringify([
        scope,
        actionIndex,
        action.type,
        String(action.sourceStepId || "").trim(),
        action.writeMode,
      ]);
    case "assignCollections":
      return JSON.stringify([
        scope,
        actionIndex,
        action.type,
        String(action.sourceStepId || "").trim(),
        action.writeMode,
      ]);
  }
}

export function resolveTemplateActionWriteMode(
  action: TemplateAction,
): string | undefined {
  switch (action.type) {
    case "writeNote":
    case "writeMarkdown":
    case "addTags":
    case "assignCollections":
      return action.writeMode;
    case "writeField":
      if (action.mode === "json") {
        const modes = Array.from(
          new Set((action.mappings || []).map((m) => m.writeMode)),
        );
        return modes.length === 1 ? modes[0] : "mixed";
      }
      return action.writeMode;
  }
}

function normalizeTemplateForInputVersion(template: ProcessingTemplate) {
  return {
    id: template.id,
    endpointId: template.endpointId?.trim() || "",
    outputLanguage: template.outputLanguage?.trim() || "",
    generationOverrides: template.generationOverrides || null,
    pdfModeOverride: template.pdfModeOverride || "",
    systemPromptMode: template.systemPromptMode || "inherit",
    systemPrompt: template.systemPrompt || "",
    sendMineruImages: template.sendMineruImages !== false,
    inputs: {
      metadataAndAbstract: Boolean(template.inputs.metadataAndAbstract),
      itemFields: [...(template.inputs.itemFields || [])].map((f) => f.trim()),
      extraKeys: [...(template.inputs.extraKeys || [])].map((k) => k.trim()),
      existingNotes: template.inputs.existingNotes || null,
      itemTags: Boolean(template.inputs.itemTags),
      libraryAllTags: Boolean(template.inputs.libraryAllTags),
      libraryAllCollections: Boolean(template.inputs.libraryAllCollections),
      attachmentFulltext: Boolean(template.inputs.attachmentFulltext),
    },
    steps: (template.steps || []).map((step) => ({
      id: step.id,
      name: step.name,
      mode: step.mode,
      sectionTitleTemplate: step.sectionTitleTemplate || "",
      includeInMergedOutput: Boolean(step.includeInMergedOutput),
      promptTemplate: step.promptTemplate || "",
      chapterConfig: step.chapterConfig || null,
    })),
  };
}

async function resolvePrimaryAttachmentSignature(
  item: Zotero.Item,
): Promise<Record<string, unknown> | null> {
  try {
    const attachments =
      await ContentExtractor.getPreferredAnalyzableAttachments(item);
    const primary = attachments[0];
    if (!primary) return null;
    const path = await primary.getFilePathAsync?.().catch(() => "");
    let size: number | undefined;
    let lastModified: number | undefined;
    if (
      path &&
      typeof IOUtils !== "undefined" &&
      typeof IOUtils.stat === "function"
    ) {
      try {
        const info = await IOUtils.stat(path);
        if (typeof info?.size === "number") size = info.size;
        if (typeof info?.lastModified === "number") {
          lastModified = info.lastModified;
        }
      } catch {
        // Ignore stat errors in mock/unavailable file environments
      }
    }
    return {
      id: primary.id,
      key: (primary as { key?: string }).key || "",
      dateModified: (primary as { dateModified?: string }).dateModified || "",
      path: path || "",
      size: size ?? null,
      lastModified: lastModified ?? null,
    };
  } catch {
    return null;
  }
}

function collectWrittenFieldTargets(template: ProcessingTemplate): {
  standardFields: Set<string>;
  extraKeys: Set<string>;
} {
  const standardFields = new Set<string>();
  const extraKeys = new Set<string>();
  const actions = [
    ...(template.steps || []).flatMap((step) => step.actions || []),
    ...(template.finalActions || []),
  ];
  for (const action of actions) {
    if (action.type !== "writeField") continue;
    if (action.mode === "json") {
      for (const mapping of action.mappings || []) {
        const name = String(mapping.fieldName || "")
          .trim()
          .toLowerCase();
        if (!name) continue;
        if (mapping.targetType === "extraKey") extraKeys.add(name);
        else standardFields.add(name);
      }
    } else {
      const name = String(action.fieldName || "")
        .trim()
        .toLowerCase();
      if (!name) continue;
      if (action.targetType === "extraKey") extraKeys.add(name);
      else standardFields.add(name);
    }
  }
  return { standardFields, extraKeys };
}

/**
 * 计算当前模板与条目输入的 SHA-256 版本号。
 * 刻意排除与输入无关的 item.dateModified 及本模板自身写入目标，避免前置动作落盘后误判输入变更。
 */
export async function computeTemplateInputVersion(
  template: ProcessingTemplate,
  item: Zotero.Item,
  contextSnapshot?: TemplateContextSnapshot,
): Promise<string> {
  const writtenTargets = collectWrittenFieldTargets(template);
  const itemMeta: Record<string, unknown> = {
    id: item.id,
    key: (item as { key?: string }).key || "",
  };

  const includeStd = (name: string) =>
    !writtenTargets.standardFields.has(name.trim().toLowerCase());
  const includeExtra = (name: string) =>
    !writtenTargets.extraKeys.has(name.trim().toLowerCase());

  if (contextSnapshot) {
    if (includeStd("title")) itemMeta.title = contextSnapshot.title;
    if (template.inputs.metadataAndAbstract) {
      if (includeStd("shortTitle")) {
        itemMeta.shortTitle = contextSnapshot.shortTitle;
      }
      itemMeta.authors = contextSnapshot.authors;
      if (includeStd("date")) itemMeta.year = contextSnapshot.year;
      if (includeStd("publicationTitle")) {
        itemMeta.publicationTitle = contextSnapshot.publicationTitle;
      }
      if (includeStd("abstractNote")) {
        itemMeta.abstract = contextSnapshot.abstract;
      }
      if (includeStd("DOI")) itemMeta.doi = contextSnapshot.doi;
      itemMeta.itemType = contextSnapshot.itemType;
    }
    if (template.inputs.itemFields?.length) {
      const filtered: Record<string, string> = {};
      for (const f of template.inputs.itemFields) {
        if (includeStd(f)) {
          filtered[f] = contextSnapshot.itemFields[f] ?? "";
        }
      }
      itemMeta.itemFields = filtered;
    }
    if (template.inputs.extraKeys?.length) {
      const filtered: Record<string, string> = {};
      for (const k of template.inputs.extraKeys) {
        if (includeExtra(k)) {
          filtered[k] = contextSnapshot.extraValues[k] ?? "";
        }
      }
      itemMeta.extraValues = filtered;
    }
  } else {
    if (includeStd("title")) {
      itemMeta.title = String(item.getField?.("title") || "");
    }
    if (template.inputs.metadataAndAbstract) {
      if (includeStd("shortTitle")) {
        itemMeta.shortTitle = String(item.getField?.("shortTitle") || "");
      }
      const creators = (item.getCreators?.() || []) as Array<{
        firstName?: string;
        lastName?: string;
        name?: string;
      }>;
      itemMeta.authors = creators
        .map((c) =>
          c.name
            ? String(c.name).trim()
            : [c.firstName, c.lastName].filter(Boolean).join(" ").trim(),
        )
        .filter(Boolean)
        .join(", ");
      if (includeStd("date")) {
        const rawDate = String(item.getField?.("date") || "");
        const yearMatch = rawDate.match(/\b(\d{4})\b/);
        itemMeta.year = yearMatch ? yearMatch[1] : rawDate.trim();
      }
      if (includeStd("publicationTitle")) {
        itemMeta.publicationTitle = String(
          item.getField?.("publicationTitle") || "",
        );
      }
      if (includeStd("abstractNote")) {
        itemMeta.abstract = String(item.getField?.("abstractNote") || "");
      }
      if (includeStd("DOI")) {
        itemMeta.doi = String(item.getField?.("DOI") || "");
      }
      itemMeta.itemType = String(
        (item as { itemType?: string }).itemType || "",
      );
    }
    if (template.inputs.itemFields?.length) {
      const fields: Record<string, string> = {};
      for (const f of template.inputs.itemFields) {
        if (includeStd(f)) {
          fields[f] = readItemFieldValue(item, "standardField", f);
        }
      }
      itemMeta.itemFields = fields;
    }
    if (template.inputs.extraKeys?.length) {
      const extra: Record<string, string> = {};
      for (const k of template.inputs.extraKeys) {
        if (includeExtra(k)) {
          extra[k] = readItemFieldValue(item, "extraKey", k);
        }
      }
      itemMeta.extraValues = extra;
    }
  }

  const primaryAttachment = template.inputs.attachmentFulltext
    ? await resolvePrimaryAttachmentSignature(item)
    : null;

  const payload = JSON.stringify({
    v: 1,
    template: normalizeTemplateForInputVersion(template),
    item: itemMeta,
    attachment: primaryAttachment,
  });
  return sha256Hex(payload);
}

export interface RunCheckpointStepMeta {
  stepName: string;
  mode: "single" | "chapter_loop";
  sectionTitle?: string;
  includedInMergedOutput: boolean;
}

export interface RunCheckpointData {
  runId: string;
  taskId?: string;
  templateId: string;
  itemId: number;
  inputVersion: string;
  updatedAt: string;
  completedStepIds: string[];
  stepOutputs: Record<string, string>;
  stepMeta?: Record<string, RunCheckpointStepMeta>;
  mergedOutput: string;
  lastResponseMeta?: {
    endpointId?: string;
    modelId?: string;
    providerName?: string;
  };
}

function sanitizeCheckpointFileName(runId: string): string {
  const safe = String(runId || "").replace(/[^A-Za-z0-9._-]+/g, "_");
  return `${safe || "run"}.json`;
}

function getHostCheckpointDir(): string | undefined {
  if (
    typeof Zotero === "undefined" ||
    !Zotero?.DataDirectory?.dir ||
    typeof PathUtils === "undefined" ||
    typeof PathUtils.join !== "function"
  ) {
    return undefined;
  }
  return PathUtils.join(Zotero.DataDirectory.dir, CHECKPOINT_DIR_NAME);
}

function hasHostIO(): boolean {
  return (
    Boolean(getHostCheckpointDir()) &&
    typeof IOUtils !== "undefined" &&
    typeof IOUtils.writeUTF8 === "function" &&
    typeof IOUtils.readUTF8 === "function" &&
    typeof IOUtils.exists === "function"
  );
}

/**
 * 跨重启检查点存储：
 * - 宿主环境原子写入 `<DataDirectory>/zotero-aiuto-run-checkpoints/<runId>.json`
 * - 无宿主 DataDirectory 的测试环境自动回退内存存储
 */
class RunCheckpointStoreImpl {
  private readonly memory = new Map<string, string>();

  private hostPath(runId: string): string | undefined {
    const dir = getHostCheckpointDir();
    if (!dir) return undefined;
    return PathUtils.join(dir, sanitizeCheckpointFileName(runId));
  }

  public async save(data: RunCheckpointData): Promise<void> {
    const serialized = JSON.stringify(data);
    this.memory.set(data.runId, serialized);

    const dir = getHostCheckpointDir();
    if (!dir || !hasHostIO()) return;

    if (typeof IOUtils.makeDirectory === "function") {
      await IOUtils.makeDirectory(dir, {
        createAncestors: true,
        ignoreExisting: true,
      });
    }
    const filePath = PathUtils.join(
      dir,
      sanitizeCheckpointFileName(data.runId),
    );
    await IOUtils.writeUTF8(filePath, serialized, {
      tmpPath: `${filePath}.tmp`,
      flush: true,
    });
  }

  public async load(runId: string): Promise<RunCheckpointData | null> {
    if (!runId) return null;
    const filePath = this.hostPath(runId);
    if (filePath && hasHostIO()) {
      try {
        if (await IOUtils.exists(filePath)) {
          const raw = await IOUtils.readUTF8(filePath);
          const parsed = JSON.parse(raw) as RunCheckpointData;
          if (parsed && parsed.runId === runId) {
            return parsed;
          }
        }
      } catch {
        return null;
      }
      return null;
    }

    const mem = this.memory.get(runId);
    if (!mem) return null;
    try {
      return JSON.parse(mem) as RunCheckpointData;
    } catch {
      return null;
    }
  }

  public async remove(runId: string): Promise<void> {
    if (!runId) return;
    this.memory.delete(runId);
    const filePath = this.hostPath(runId);
    if (
      filePath &&
      typeof IOUtils !== "undefined" &&
      typeof IOUtils.remove === "function"
    ) {
      await IOUtils.remove(filePath, { ignoreAbsent: true }).catch(() => {});
      await IOUtils.remove(`${filePath}.tmp`, { ignoreAbsent: true }).catch(
        () => {},
      );
    }
  }

  public async pruneOrphans(activeRunIds: Iterable<string>): Promise<number> {
    const active = new Set<string>();
    const activeFiles = new Set<string>();
    for (const id of activeRunIds) {
      if (!id) continue;
      active.add(id);
      activeFiles.add(sanitizeCheckpointFileName(id));
    }

    let removed = 0;
    for (const id of Array.from(this.memory.keys())) {
      if (!active.has(id)) {
        this.memory.delete(id);
        removed += 1;
      }
    }

    const dir = getHostCheckpointDir();
    if (
      dir &&
      typeof IOUtils !== "undefined" &&
      typeof IOUtils.exists === "function" &&
      typeof IOUtils.getChildren === "function" &&
      typeof IOUtils.remove === "function"
    ) {
      try {
        if (await IOUtils.exists(dir)) {
          const children = await IOUtils.getChildren(dir);
          for (const childPath of children) {
            const name = childPath.slice(
              Math.max(
                childPath.lastIndexOf("/"),
                childPath.lastIndexOf("\\"),
              ) + 1,
            );
            if (!name.endsWith(".json") && !name.endsWith(".json.tmp")) {
              continue;
            }
            const baseName = name.endsWith(".tmp") ? name.slice(0, -4) : name;
            if (!activeFiles.has(baseName)) {
              await IOUtils.remove(childPath, { ignoreAbsent: true }).catch(
                () => {},
              );
              removed += 1;
            }
          }
        }
      } catch {
        // Best-effort cleanup
      }
    }

    return removed;
  }

  public async clearAll(): Promise<void> {
    this.memory.clear();
    const dir = getHostCheckpointDir();
    if (
      dir &&
      typeof IOUtils !== "undefined" &&
      typeof IOUtils.exists === "function" &&
      typeof IOUtils.getChildren === "function" &&
      typeof IOUtils.remove === "function"
    ) {
      try {
        if (await IOUtils.exists(dir)) {
          const children = await IOUtils.getChildren(dir);
          for (const childPath of children) {
            await IOUtils.remove(childPath, { ignoreAbsent: true }).catch(
              () => {},
            );
          }
        }
      } catch {
        // Best-effort cleanup
      }
    }
  }

  public resetMemoryForTests(): void {
    this.memory.clear();
  }
}

export const RunCheckpointStore = new RunCheckpointStoreImpl();

export function cloneRecoveryState(
  state: TaskRunRecoveryState,
): TaskRunRecoveryState {
  return JSON.parse(JSON.stringify(state)) as TaskRunRecoveryState;
}

export function syncCommittedActionTypes(
  recovery?: TaskRunRecoveryState,
): string[] | undefined {
  if (!recovery?.committedActions?.length) return undefined;
  const completed = recovery.committedActions
    .filter((entry) => entry.status === "completed")
    .map((entry) => entry.actionType);
  return completed.length ? completed : undefined;
}

function formatFieldEntriesPreview(entries: CommittedFieldEntry[]): string {
  return entries
    .map((entry) => {
      const name =
        entry.targetType === "extraKey"
          ? `Extra.${entry.resolvedFieldName || entry.fieldName}`
          : entry.resolvedFieldName || entry.fieldName;
      const prefix = entry.jsonKey ? `${entry.jsonKey} → ${name}` : name;
      return `${prefix}: ${entry.writtenPreview ?? ""}`;
    })
    .join("\n");
}

function sortStringsNormalized(values: string[]): string[] {
  return Array.from(
    new Set(
      values
        .map((v) =>
          String(v || "")
            .trim()
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ).sort();
}

function sortNumbersUnique(values: number[]): number[] {
  return Array.from(new Set(values.filter((v) => Number.isFinite(v)))).sort(
    (a, b) => a - b,
  );
}

/**
 * 为已提交的动作结果构造带目标与 SHA-256 指纹的结构化记录。
 */
export async function buildCommittedActionRecord(params: {
  runId: string;
  scopeId: string;
  actionIndex: number;
  action: TemplateAction;
  result: TemplateActionResult;
  item: Zotero.Item;
  slotPartial?: boolean;
  noteHtmlOverride?: string;
  noteTitleOverride?: string;
  existingFieldEntries?: CommittedFieldEntry[];
}): Promise<CommittedActionRecord> {
  const { runId, scopeId, actionIndex, action, result, item } = params;
  const actionKey = buildTemplateActionKey(scopeId, actionIndex, action);
  const committedAt = new Date().toISOString();
  const writeMode = resolveTemplateActionWriteMode(action);

  let target: CommittedActionTarget | undefined;
  let targetFingerprint: string | undefined;
  let writtenPreview: string | undefined;

  if (action.type === "writeNote") {
    const writeRes = result.data as TemplateWriteResult | undefined;
    const noteId = result.noteId ?? writeRes?.noteId;
    let html = params.noteHtmlOverride ?? writeRes?.html;
    if (
      html === undefined &&
      noteId &&
      typeof Zotero?.Items?.getAsync === "function"
    ) {
      try {
        const note = await Zotero.Items.getAsync(noteId);
        if (note && !note.deleted) {
          html = String(note.getNote?.() || "");
        }
      } catch {
        // Ignore lookup error
      }
    }
    const title =
      params.noteTitleOverride ||
      writeRes?.title ||
      (html ? extractNoteTitle(html) : "");
    target = {
      kind: "note",
      ...(noteId ? { noteId } : {}),
      ...(title ? { title } : {}),
    };
    if (html !== undefined) {
      targetFingerprint = await sha256Hex(html);
      writtenPreview = makeWrittenPreview(html);
    }
  } else if (action.type === "writeMarkdown") {
    const mdRes = result.data as WriteMarkdownResult | undefined;
    if (mdRes) {
      target = {
        kind: "markdown",
        destination: mdRes.destination,
        targetPath: mdRes.targetPath,
        fileName: mdRes.fileName,
        ...(mdRes.attachmentId ? { attachmentId: mdRes.attachmentId } : {}),
      };
      let content = mdRes.content;
      if (
        content === undefined &&
        mdRes.targetPath &&
        typeof IOUtils !== "undefined" &&
        typeof IOUtils.exists === "function" &&
        typeof IOUtils.readUTF8 === "function"
      ) {
        try {
          if (await IOUtils.exists(mdRes.targetPath)) {
            content = await IOUtils.readUTF8(mdRes.targetPath);
          }
        } catch {
          // Ignore
        }
      }
      if (content !== undefined) {
        targetFingerprint = await sha256Hex(content);
        writtenPreview = makeWrittenPreview(content);
      }
    }
  } else if (action.type === "writeField") {
    if (action.mode === "json") {
      const mappingResult = result.data as WriteFieldMappingsResult | undefined;
      const mergedByKey = new Map<string, CommittedFieldEntry>();
      for (const prev of params.existingFieldEntries || []) {
        const key = (prev.jsonKey || prev.fieldName).toLowerCase();
        mergedByKey.set(key, prev);
      }
      if (mappingResult) {
        const mappingByKey = new Map(
          (action.mappings || []).map((m) => [
            m.jsonKey.trim().toLowerCase(),
            m,
          ]),
        );
        for (const entry of mappingResult.written) {
          const val = entry.nextValue;
          const m = mappingByKey.get(entry.jsonKey.toLowerCase());
          mergedByKey.set(entry.jsonKey.toLowerCase(), {
            jsonKey: entry.jsonKey,
            targetType: entry.targetType,
            fieldName: entry.fieldName,
            resolvedFieldName: entry.resolvedFieldName,
            writeMode: m?.writeMode,
            valueFingerprint: await sha256Hex(val),
            writtenPreview: makeWrittenPreview(val, 800),
          });
        }
        for (const entry of mappingResult.unchanged) {
          const key = entry.jsonKey.toLowerCase();
          if (!mergedByKey.has(key)) {
            const m = mappingByKey.get(key);
            mergedByKey.set(key, {
              jsonKey: entry.jsonKey,
              targetType: entry.targetType,
              fieldName: entry.fieldName,
              resolvedFieldName: entry.resolvedFieldName,
              writeMode: m?.writeMode,
              valueFingerprint: await sha256Hex(entry.value),
              writtenPreview: makeWrittenPreview(entry.value, 800),
            });
          }
        }
      }
      const fields = Array.from(mergedByKey.values());
      target = { kind: "field", mode: "json", fields };
      if (fields.length > 0) {
        targetFingerprint = await sha256Hex(
          JSON.stringify(
            fields.map((f) => [
              f.jsonKey || "",
              f.targetType,
              f.resolvedFieldName,
              f.valueFingerprint,
            ]),
          ),
        );
        writtenPreview = makeWrittenPreview(formatFieldEntriesPreview(fields));
      }
    } else {
      const singleRes = result.data as
        | {
            previousValue?: string;
            nextValue?: string;
            resolvedFieldName?: string;
          }
        | undefined;
      const resolvedFieldName =
        singleRes?.resolvedFieldName || result.fieldName || action.fieldName;
      const nextValue =
        singleRes?.nextValue !== undefined
          ? singleRes.nextValue
          : readItemFieldValue(item, action.targetType, resolvedFieldName);
      const fp = await sha256Hex(nextValue);
      const entry: CommittedFieldEntry = {
        targetType: action.targetType,
        fieldName: action.fieldName,
        resolvedFieldName,
        writeMode: action.writeMode,
        valueFingerprint: fp,
        writtenPreview: makeWrittenPreview(nextValue),
      };
      target = { kind: "field", mode: "text", fields: [entry] };
      targetFingerprint = fp;
      writtenPreview = makeWrittenPreview(nextValue);
    }
  } else if (action.type === "addTags") {
    const tagRes = result.data as AddTagsActionData | undefined;
    const tags = tagRes
      ? Array.from(
          new Set([...(tagRes.added || []), ...(tagRes.alreadyPresent || [])]),
        )
      : [];
    const finalTags = tagRes?.finalTags
      ? [...tagRes.finalTags]
      : getItemTags(item);
    target = {
      kind: "tags",
      tags,
      ...(action.writeMode === "overwrite" ? { finalTags } : {}),
    };
    const fpSource =
      action.writeMode === "overwrite"
        ? sortStringsNormalized(finalTags)
        : sortStringsNormalized(tags);
    targetFingerprint = await sha256Hex(JSON.stringify(fpSource));
    writtenPreview = (action.writeMode === "overwrite" ? finalTags : tags).join(
      ", ",
    );
  } else if (action.type === "assignCollections") {
    const colRes = result.data as AssignCollectionsActionData | undefined;
    const collectionIds = colRes ? [...(colRes.assignedIds || [])] : [];
    const afterIds = colRes?.afterIds
      ? [...colRes.afterIds]
      : [...(item.getCollections?.() || [])];
    target = {
      kind: "collections",
      collectionIds,
      ...(action.writeMode === "overwrite" ? { afterIds } : {}),
    };
    const fpSource =
      action.writeMode === "overwrite"
        ? sortNumbersUnique(afterIds)
        : sortNumbersUnique(collectionIds);
    targetFingerprint = await sha256Hex(JSON.stringify(fpSource));
    writtenPreview = (
      action.writeMode === "overwrite" ? afterIds : collectionIds
    ).join(", ");
  }

  return {
    runId,
    actionKey,
    scopeId: String(scopeId || "").trim(),
    actionType: action.type,
    writeMode,
    status: result.status,
    committedAt,
    ...(target ? { target } : {}),
    ...(targetFingerprint ? { targetFingerprint } : {}),
    ...(writtenPreview !== undefined ? { writtenPreview } : {}),
    ...(params.slotPartial !== undefined
      ? { slotPartial: params.slotPartial }
      : {}),
  };
}

export type RecoveryTargetStatus =
  "unchanged" | "modified" | "deleted" | "unverifiable";

export interface TargetVerificationResult {
  status: RecoveryTargetStatus;
  targetLabel: string;
  currentContent: string;
  writtenPreview: string;
  currentFingerprint?: string;
  canCreateCopy: boolean;
}

const ACTION_TYPE_LABEL_KEYS: Record<
  CommittedActionRecord["actionType"],
  | "task-output-writeNote"
  | "task-output-writeMarkdown"
  | "task-output-writeField"
  | "task-output-addTags"
  | "task-output-assignCollections"
> = {
  writeNote: "task-output-writeNote",
  writeMarkdown: "task-output-writeMarkdown",
  writeField: "task-output-writeField",
  addTags: "task-output-addTags",
  assignCollections: "task-output-assignCollections",
};

export function formatCommittedTargetLabel(
  record: CommittedActionRecord,
): string {
  const typeLabel = getString(ACTION_TYPE_LABEL_KEYS[record.actionType]);
  const target = record.target;
  if (!target) return typeLabel;
  switch (target.kind) {
    case "note":
      return `${typeLabel} · ${target.title || target.noteId || ""}`.replace(
        /\s*·\s*$/,
        "",
      );
    case "markdown":
      return `${typeLabel} · ${target.fileName || target.targetPath || ""}`.replace(
        /\s*·\s*$/,
        "",
      );
    case "field": {
      const names = target.fields
        .map((f) =>
          f.targetType === "extraKey"
            ? `Extra.${f.resolvedFieldName || f.fieldName}`
            : f.resolvedFieldName || f.fieldName,
        )
        .filter(Boolean);
      return names.length ? `${typeLabel} · ${names.join(", ")}` : typeLabel;
    }
    case "tags":
      return target.tags.length
        ? `${typeLabel} · ${target.tags.join(", ")}`
        : typeLabel;
    case "collections":
      return target.collectionIds.length
        ? `${typeLabel} · ${target.collectionIds.join(", ")}`
        : typeLabel;
  }
}

/**
 * 读取已提交动作对应的真实目标并校验其 SHA-256 指纹。
 * 覆盖：笔记、本地 Markdown、附件 Markdown、单字段/JSON 多字段映射、标签、合集。
 */
export async function verifyCommittedActionTarget(
  record: CommittedActionRecord,
  item: Zotero.Item,
): Promise<TargetVerificationResult> {
  const targetLabel = formatCommittedTargetLabel(record);
  const writtenPreview = record.writtenPreview ?? "";
  const target = record.target;

  if (!target || !record.targetFingerprint) {
    return {
      status: "unverifiable",
      targetLabel,
      currentContent: "",
      writtenPreview,
      canCreateCopy:
        record.actionType === "writeNote" ||
        record.actionType === "writeMarkdown",
    };
  }

  if (target.kind === "note") {
    if (!target.noteId || typeof Zotero?.Items?.getAsync !== "function") {
      return {
        status: "unverifiable",
        targetLabel,
        currentContent: "",
        writtenPreview,
        canCreateCopy: true,
      };
    }
    const note = await Zotero.Items.getAsync(target.noteId);
    if (!note || note.deleted || (item && note.parentID !== item.id)) {
      return {
        status: "deleted",
        targetLabel,
        currentContent: "",
        writtenPreview,
        canCreateCopy: true,
      };
    }
    const currentHtml = String(note.getNote?.() || "");
    const currentFingerprint = await sha256Hex(currentHtml);
    return {
      status:
        currentFingerprint === record.targetFingerprint
          ? "unchanged"
          : "modified",
      targetLabel,
      currentContent: makeWrittenPreview(currentHtml),
      writtenPreview,
      currentFingerprint,
      canCreateCopy: true,
    };
  }

  if (target.kind === "markdown") {
    if (target.destination === "attachment") {
      if (
        !target.attachmentId ||
        typeof Zotero?.Items?.getAsync !== "function"
      ) {
        return {
          status: "unverifiable",
          targetLabel,
          currentContent: "",
          writtenPreview,
          canCreateCopy: true,
        };
      }
      const att = await Zotero.Items.getAsync(target.attachmentId);
      if (!att || att.deleted || (item && att.parentID !== item.id)) {
        return {
          status: "deleted",
          targetLabel,
          currentContent: "",
          writtenPreview,
          canCreateCopy: true,
        };
      }
      const path = (await att.getFilePathAsync?.()) || target.targetPath || "";
      if (
        !path ||
        typeof IOUtils === "undefined" ||
        typeof IOUtils.exists !== "function" ||
        typeof IOUtils.readUTF8 !== "function"
      ) {
        return {
          status: "unverifiable",
          targetLabel,
          currentContent: "",
          writtenPreview,
          canCreateCopy: true,
        };
      }
      if (!(await IOUtils.exists(path))) {
        return {
          status: "deleted",
          targetLabel,
          currentContent: "",
          writtenPreview,
          canCreateCopy: true,
        };
      }
      const current = await IOUtils.readUTF8(path);
      const currentFingerprint = await sha256Hex(current);
      return {
        status:
          currentFingerprint === record.targetFingerprint
            ? "unchanged"
            : "modified",
        targetLabel,
        currentContent: makeWrittenPreview(current),
        writtenPreview,
        currentFingerprint,
        canCreateCopy: true,
      };
    }

    // localFolder
    const path = target.targetPath || "";
    if (
      !path ||
      typeof IOUtils === "undefined" ||
      typeof IOUtils.exists !== "function" ||
      typeof IOUtils.readUTF8 !== "function"
    ) {
      return {
        status: "unverifiable",
        targetLabel,
        currentContent: "",
        writtenPreview,
        canCreateCopy: true,
      };
    }
    if (!(await IOUtils.exists(path))) {
      return {
        status: "deleted",
        targetLabel,
        currentContent: "",
        writtenPreview,
        canCreateCopy: true,
      };
    }
    const current = await IOUtils.readUTF8(path);
    const currentFingerprint = await sha256Hex(current);
    return {
      status:
        currentFingerprint === record.targetFingerprint
          ? "unchanged"
          : "modified",
      targetLabel,
      currentContent: makeWrittenPreview(current),
      writtenPreview,
      currentFingerprint,
      canCreateCopy: true,
    };
  }

  if (target.kind === "field") {
    if (target.mode === "text" && target.fields.length === 1) {
      const entry = target.fields[0];
      const currentVal = readItemFieldValue(
        item,
        entry.targetType,
        entry.resolvedFieldName || entry.fieldName,
      );
      const currentFingerprint = await sha256Hex(currentVal);
      if (currentFingerprint === entry.valueFingerprint) {
        return {
          status: "unchanged",
          targetLabel,
          currentContent: makeWrittenPreview(currentVal),
          writtenPreview,
          currentFingerprint,
          canCreateCopy: false,
        };
      }
      return {
        status:
          !currentVal.trim() && writtenPreview.trim() ? "deleted" : "modified",
        targetLabel,
        currentContent: makeWrittenPreview(currentVal),
        writtenPreview,
        currentFingerprint,
        canCreateCopy: false,
      };
    }

    const currentTuples: Array<[string, string, string, string]> = [];
    const currentLines: string[] = [];
    let allEmpty = true;
    for (const entry of target.fields) {
      const currentVal = readItemFieldValue(
        item,
        entry.targetType,
        entry.resolvedFieldName || entry.fieldName,
      );
      if (currentVal.trim()) allEmpty = false;
      const fp = await sha256Hex(currentVal);
      currentTuples.push([
        entry.jsonKey || "",
        entry.targetType,
        entry.resolvedFieldName,
        fp,
      ]);
      const name =
        entry.targetType === "extraKey"
          ? `Extra.${entry.resolvedFieldName || entry.fieldName}`
          : entry.resolvedFieldName || entry.fieldName;
      const prefix = entry.jsonKey ? `${entry.jsonKey} → ${name}` : name;
      currentLines.push(`${prefix}: ${makeWrittenPreview(currentVal, 800)}`);
    }
    const currentFingerprint = await sha256Hex(JSON.stringify(currentTuples));
    if (currentFingerprint === record.targetFingerprint) {
      return {
        status: "unchanged",
        targetLabel,
        currentContent: makeWrittenPreview(currentLines.join("\n")),
        writtenPreview,
        currentFingerprint,
        canCreateCopy: false,
      };
    }
    return {
      status: allEmpty && writtenPreview.trim() ? "deleted" : "modified",
      targetLabel,
      currentContent: makeWrittenPreview(currentLines.join("\n")),
      writtenPreview,
      currentFingerprint,
      canCreateCopy: false,
    };
  }

  if (target.kind === "tags") {
    const currentTags = getItemTags(item);
    const currentLower = new Set(sortStringsNormalized(currentTags));
    if (record.writeMode === "overwrite") {
      const currentFp = await sha256Hex(
        JSON.stringify(sortStringsNormalized(currentTags)),
      );
      return {
        status:
          currentFp === record.targetFingerprint
            ? "unchanged"
            : currentTags.length === 0 && (target.finalTags?.length ?? 0) > 0
              ? "deleted"
              : "modified",
        targetLabel,
        currentContent: currentTags.join(", "),
        writtenPreview,
        currentFingerprint: currentFp,
        canCreateCopy: false,
      };
    }
    const expected = sortStringsNormalized(target.tags);
    const stillPresent = expected.filter((tag) => currentLower.has(tag));
    const currentFp = await sha256Hex(JSON.stringify(stillPresent));
    return {
      status:
        currentFp === record.targetFingerprint
          ? "unchanged"
          : stillPresent.length === 0 && expected.length > 0
            ? "deleted"
            : "modified",
      targetLabel,
      currentContent: currentTags.join(", "),
      writtenPreview,
      currentFingerprint: currentFp,
      canCreateCopy: false,
    };
  }

  if (target.kind === "collections") {
    const currentIds = sortNumbersUnique(item.getCollections?.() || []);
    if (record.writeMode === "overwrite") {
      const currentFp = await sha256Hex(JSON.stringify(currentIds));
      return {
        status:
          currentFp === record.targetFingerprint
            ? "unchanged"
            : currentIds.length === 0 && (target.afterIds?.length ?? 0) > 0
              ? "deleted"
              : "modified",
        targetLabel,
        currentContent: currentIds.join(", "),
        writtenPreview,
        currentFingerprint: currentFp,
        canCreateCopy: false,
      };
    }
    const currentSet = new Set(currentIds);
    const expected = sortNumbersUnique(target.collectionIds);
    const stillPresent = expected.filter((id) => currentSet.has(id));
    const currentFp = await sha256Hex(JSON.stringify(stillPresent));
    return {
      status:
        currentFp === record.targetFingerprint
          ? "unchanged"
          : stillPresent.length === 0 && expected.length > 0
            ? "deleted"
            : "modified",
      targetLabel,
      currentContent: currentIds.join(", "),
      writtenPreview,
      currentFingerprint: currentFp,
      canCreateCopy: false,
    };
  }

  return {
    status: "unverifiable",
    targetLabel,
    currentContent: "",
    writtenPreview,
    canCreateCopy: false,
  };
}

/**
 * 为「从头重跑」影响确认弹窗生成人类可读的影响明细行。
 */
export function buildRestartImpactLines(
  recovery: TaskRunRecoveryState | undefined,
): string[] {
  if (!recovery) return [];
  const lines: string[] = [];
  if (recovery.completedStepIds.length > 0) {
    lines.push(
      getString("task-queue-restart-confirm-steps", {
        args: { count: recovery.completedStepIds.length },
      }),
    );
  }
  for (const record of recovery.committedActions) {
    if (record.status !== "completed") continue;
    const target = formatCommittedTargetLabel(record);
    if (record.writeMode === "append") {
      lines.push(
        getString("task-queue-restart-impact-append", { args: { target } }),
      );
    } else if (record.writeMode === "createNew") {
      lines.push(
        getString("task-queue-restart-impact-create", { args: { target } }),
      );
    } else if (record.writeMode === "overwrite") {
      lines.push(
        getString("task-queue-restart-impact-overwrite", { args: { target } }),
      );
    } else {
      lines.push(
        getString("task-queue-restart-impact-other", { args: { target } }),
      );
    }
  }
  return lines;
}

export function isWriteNoteOrMarkdownAction(
  action: TemplateAction,
): action is WriteNoteAction | WriteMarkdownAction {
  return action.type === "writeNote" || action.type === "writeMarkdown";
}

export function isJsonWriteFieldAction(
  action: TemplateAction,
): action is WriteFieldAction {
  return action.type === "writeField" && action.mode === "json";
}
