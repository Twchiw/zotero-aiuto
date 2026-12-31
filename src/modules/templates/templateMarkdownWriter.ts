import {
  artifactTagBelongsTo,
  artifactTagKey,
  getArtifactTags,
} from "./templateIdentity";
/**
 * 模板 Markdown 文件与 Zotero 条目 .md 附件写入及产物检查工具。
 */

import {
  conflict,
  resolveConflict,
  unchanged,
  recordRevision,
  type ArtifactWriteOptions,
} from "./artifactProtection";
import { getString } from "../../utils/locale";
import {
  hasPendingOutputVariable,
  renderTemplateString,
} from "./templateRenderer";
import { outputContext } from "./templateOutputs";
import {
  type MarkdownWriteMode,
  getTemplateIdentifiers,
  getTemplateNoteTag,
  type ProcessingTemplate,
  type TemplateContextSnapshot,
  type WriteMarkdownAction,
} from "./types";

const MAX_SEGMENT_LENGTH = 120;
const INVALID_SEGMENT_CHARS_RE = /[<>:"/\\|?*]/g;
const WINDOWS_DRIVE_PREFIX_RE = /^[A-Za-z]:/;

function stripControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      out += "_";
    } else {
      out += input[i];
    }
  }
  return out;
}

export interface ResolveMarkdownPathOptions {
  allowSubdirectories: boolean;
}

export interface WriteMarkdownResult {
  destination: "localFolder" | "attachment";
  mode: MarkdownWriteMode;
  targetPath: string;
  fileName: string;
  attachmentId?: number;
}

function sanitizeSegment(raw: string): string {
  const cleaned = stripControlChars(String(raw || ""))
    .replace(INVALID_SEGMENT_CHARS_RE, "_")
    .replace(/[. ]+$/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return "";
  }
  if (cleaned.length <= MAX_SEGMENT_LENGTH) {
    return cleaned;
  }
  return cleaned
    .slice(0, MAX_SEGMENT_LENGTH)
    .replace(/[. ]+$/g, "")
    .trim();
}

function ensureMarkdownExtension(segment: string): string {
  if (/\.md$/i.test(segment)) {
    return segment;
  }
  const maxBaseLen = MAX_SEGMENT_LENGTH - 3;
  const base =
    segment.length > maxBaseLen
      ? segment
          .slice(0, maxBaseLen)
          .replace(/[. ]+$/g, "")
          .trim() || "untitled"
      : segment;
  return `${base}.md`;
}

function resolveFallbackFileName(context: TemplateContextSnapshot): string {
  const rawTitle = String(context.title || "").replace(/[/\\]/g, "_");
  const cleanTitle = sanitizeSegment(rawTitle);
  return ensureMarkdownExtension(cleanTitle || "untitled");
}

/**
 * 渲染并清洗 Markdown 相对路径（支持可选子目录，严格防止路径穿越）。
 */
export function resolveMarkdownRelativePath(
  fileNameTemplate: string,
  context: TemplateContextSnapshot,
  options: ResolveMarkdownPathOptions,
): string {
  const rawTemplate = String(fileNameTemplate || "").trim();

  if (!options.allowSubdirectories) {
    const rendered = renderTemplateString(rawTemplate, context).trim();
    const flattened = rendered
      .replace(WINDOWS_DRIVE_PREFIX_RE, "")
      .replace(/[/\\]+/g, "_");
    const segment = sanitizeSegment(flattened);
    if (!segment) {
      return resolveFallbackFileName(context);
    }
    return ensureMarkdownExtension(segment);
  }

  let normalizedTemplate = rawTemplate.replace(/\\/g, "/");
  normalizedTemplate = normalizedTemplate.replace(/^\/+/, "");
  normalizedTemplate = normalizedTemplate.replace(/^[A-Za-z]:(?=\/|$)/, "");
  normalizedTemplate = normalizedTemplate.replace(/^\/+/, "");

  const rawTemplateSegments = normalizedTemplate.split("/");
  const safeSegments: string[] = [];
  for (const rawPart of rawTemplateSegments) {
    const trimmedRaw = rawPart.trim();
    if (!trimmedRaw || trimmedRaw === "." || trimmedRaw === "..") {
      continue;
    }
    if (/^[A-Za-z]:$/.test(trimmedRaw)) {
      continue;
    }
    const renderedPart = renderTemplateString(rawPart, context).trim();
    if (!renderedPart || renderedPart === "." || renderedPart === "..") {
      continue;
    }
    if (/^[A-Za-z]:$/.test(renderedPart)) {
      continue;
    }
    const clean = sanitizeSegment(renderedPart);
    if (clean) {
      safeSegments.push(clean);
    }
  }

  if (safeSegments.length === 0) {
    return resolveFallbackFileName(context);
  }

  const lastIdx = safeSegments.length - 1;
  safeSegments[lastIdx] = ensureMarkdownExtension(safeSegments[lastIdx]);
  return safeSegments.join("/");
}

function detectPathSeparator(folderPath: string): "\\" | "/" {
  return folderPath.includes("\\") && !folderPath.includes("/") ? "\\" : "/";
}

function normalizeSepPreservingUnc(
  targetPath: string,
  sep: "\\" | "/",
): string {
  if (sep === "\\" && /^\\\\[^\\/]/.test(targetPath)) {
    return `\\\\${targetPath.slice(2).replace(/[\\/]+/g, sep)}`;
  }
  return targetPath.replace(/[\\/]+/g, sep);
}

function normalizeAbsoluteBase(folderPath: string): string {
  const trimmed = folderPath.trim();
  if (!trimmed) {
    throw new Error(getString("template-error-markdown-folder-required"));
  }
  const sep = detectPathSeparator(trimmed);
  const unified = normalizeSepPreservingUnc(trimmed, sep);
  if (unified === sep || unified === "\\\\" || /^[A-Za-z]:\\$/.test(unified)) {
    return unified;
  }
  return unified.replace(/[\\/]+$/, "");
}

function isPathInsideBase(basePath: string, targetPath: string): boolean {
  const sep = detectPathSeparator(basePath);
  const normalizedBase = normalizeAbsoluteBase(basePath);
  const normalizedTarget = normalizeSepPreservingUnc(targetPath, sep);
  const prefix = normalizedBase.endsWith(sep)
    ? normalizedBase
    : `${normalizedBase}${sep}`;
  if (sep === "\\") {
    return normalizedTarget.toLowerCase().startsWith(prefix.toLowerCase());
  }
  return normalizedTarget.startsWith(prefix);
}

/**
 * 拼接并验证绝对目标路径，确保结果严格位于 folderPath 内部。
 */
export function buildMarkdownTargetPath(
  folderPath: string,
  fileNameTemplate: string,
  context: TemplateContextSnapshot,
): string {
  const base = normalizeAbsoluteBase(folderPath);
  const sep = detectPathSeparator(base);
  const relative = resolveMarkdownRelativePath(fileNameTemplate, context, {
    allowSubdirectories: true,
  });
  const segments = relative.split("/").filter(Boolean);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    throw new Error(getString("template-error-markdown-invalid-path"));
  }
  const joined = base.endsWith(sep)
    ? `${base}${segments.join(sep)}`
    : `${base}${sep}${segments.join(sep)}`;

  if (!isPathInsideBase(base, joined)) {
    throw new Error(getString("template-error-markdown-escape-folder"));
  }
  return joined;
}

/**
 * 合并纯 Markdown 正文（不自动添加 Frontmatter）。
 */
export function mergeMarkdownContent(
  existing: string,
  incoming: string,
  mode: MarkdownWriteMode,
): string {
  if (mode !== "append") {
    return incoming;
  }
  if (!existing.trim()) {
    return incoming;
  }
  return `${existing.trimEnd()}\n\n---\n\n${incoming.trimStart()}`;
}

/**
 * 为 createNew 模式生成不冲突的递增文件名：foo.md -> foo (2).md -> foo (3).md（大小写不敏感）。
 */
export function buildUniqueIndexedFileName(
  fileName: string,
  existingNames: Iterable<string>,
): string {
  const lowerSet = new Set<string>();
  for (const name of existingNames) {
    const trimmed = String(name || "").trim();
    if (trimmed) {
      lowerSet.add(trimmed.toLowerCase());
    }
  }

  const normalized = ensureMarkdownExtension(
    sanitizeSegment(fileName) || "untitled",
  );
  if (!lowerSet.has(normalized.toLowerCase())) {
    return normalized;
  }

  const stem = normalized.replace(/\.md$/i, "");
  let index = 2;
  while (index < 10000) {
    const candidate = `${stem} (${index}).md`;
    if (!lowerSet.has(candidate.toLowerCase())) {
      return candidate;
    }
    index++;
  }
  return `${stem} (${Date.now()}).md`;
}

function splitParentAndFileName(fullPath: string): {
  parentDir: string;
  fileName: string;
  sep: "\\" | "/";
} {
  const sep = detectPathSeparator(fullPath);
  const lastSlash = Math.max(
    fullPath.lastIndexOf("/"),
    fullPath.lastIndexOf("\\"),
  );
  if (lastSlash < 0) {
    return { parentDir: "", fileName: fullPath, sep };
  }
  return {
    parentDir: fullPath.slice(0, lastSlash) || sep,
    fileName: fullPath.slice(lastSlash + 1),
    sep,
  };
}

function collectAttachmentTags(
  templateId: string,
  action: WriteMarkdownAction,
): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const rawList = [
    getArtifactTags(templateId)[0],
    ...(action.attachmentTags || []),
  ];
  for (const tag of rawList) {
    const trimmed = String(tag || "").trim();
    if (
      !trimmed ||
      (trimmed.toLowerCase().startsWith("ai-template:") &&
        trimmed !== rawList[0]) ||
      seen.has(trimmed)
    )
      continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function getAttachmentFileName(att: Zotero.Item): string {
  try {
    const direct = String(
      (att as { attachmentFilename?: unknown }).attachmentFilename ?? "",
    ).trim();
    if (direct) return direct;
  } catch {
    // ignore
  }
  try {
    const title = String(att.getField?.("title") ?? "").trim();
    if (title) return title;
  } catch {
    // ignore
  }
  return "";
}

function isStoredMarkdownAttachment(att: Zotero.Item): boolean {
  if (!att || att.deleted || !att.isAttachment?.()) {
    return false;
  }
  if (att.attachmentLinkMode !== Zotero.Attachments.LINK_MODE_IMPORTED_FILE)
    return false;
  const fileName = getAttachmentFileName(att);
  const contentType = String(
    (att as { attachmentContentType?: unknown }).attachmentContentType ?? "",
  ).toLowerCase();
  return /\.md$/i.test(fileName) || contentType === "text/markdown";
}

function attachmentHasTag(att: Zotero.Item, targetTag: string): boolean {
  const tags = ((att.getTags?.() || []) as Array<{ tag?: string }>) || [];
  return tags.some((entry) =>
    artifactTagKey(targetTag)
      ? artifactTagBelongsTo(String(entry?.tag || ""), [targetTag])
      : String(entry?.tag || "").trim() === targetTag,
  );
}

async function ensureAttachmentTags(
  att: Zotero.Item,
  tags: string[],
  oldTags: string[] = [],
): Promise<void> {
  if (!tags.length) return;
  let changed = false;
  const ownTags = [...oldTags, tags[0]];
  for (const entry of (att.getTags?.() || []) as Array<{ tag: string }>) {
    if (entry.tag !== tags[0] && artifactTagBelongsTo(entry.tag, ownTags)) {
      att.removeTag?.(entry.tag);
      changed = true;
    }
  }
  for (const tag of tags) {
    if (!attachmentHasTag(att, tag)) {
      att.addTag?.(tag);
      changed = true;
    }
  }
  if (changed) {
    await att.saveTx?.();
  }
}

async function getItemMarkdownAttachmentsAsync(
  item: Zotero.Item,
  includeLinked = false,
): Promise<Zotero.Item[]> {
  const ids = (item.getAttachments?.() || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const result: Zotero.Item[] = [];
  for (const id of ids) {
    try {
      const att = await Zotero.Items.getAsync(id);
      if (
        att &&
        !att.deleted &&
        att.parentID === item.id &&
        (isStoredMarkdownAttachment(att) ||
          (includeLinked &&
            att.attachmentLinkMode ===
              Zotero.Attachments.LINK_MODE_LINKED_FILE))
      ) {
        result.push(att);
      }
    } catch {
      continue;
    }
  }
  return result;
}

function getItemMarkdownAttachmentsSync(item: Zotero.Item): Zotero.Item[] {
  const ids = (item.getAttachments?.() || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const result: Zotero.Item[] = [];
  for (const id of ids) {
    try {
      const att = Zotero.Items.get?.(id);
      if (att && att.parentID === item.id && isStoredMarkdownAttachment(att)) {
        result.push(att);
      }
    } catch {
      continue;
    }
  }
  return result;
}

function attachmentHasOtherTemplateTag(
  att: Zotero.Item,
  templateTags: string[],
): boolean {
  const tags = ((att.getTags?.() || []) as Array<{ tag?: string }>) || [];
  return tags.some((entry) => {
    const tag = String(entry?.tag || "").trim();
    return (
      artifactTagKey(tag) !== null && !artifactTagBelongsTo(tag, templateTags)
    );
  });
}

function findMatchingAttachment(
  attachments: Zotero.Item[],
  templateTags: string[],
  targetFileName: string,
  allowTagFallback = true,
): Zotero.Item | null {
  const lowerName = targetFileName.toLowerCase();
  const byTagAndName = attachments.find(
    (att) =>
      templateTags.some((tag) => attachmentHasTag(att, tag)) &&
      !attachmentHasOtherTemplateTag(att, templateTags) &&
      getAttachmentFileName(att).toLowerCase() === lowerName,
  );
  if (byTagAndName) return byTagAndName;

  if (allowTagFallback) {
    const byTag = attachments.find(
      (att) =>
        templateTags.some((tag) => attachmentHasTag(att, tag)) &&
        !attachmentHasOtherTemplateTag(att, templateTags),
    );
    if (byTag) return byTag;
  }
  return null;
}

async function resolveUniqueLocalPath(
  targetPath: string,
): Promise<{ finalPath: string; fileName: string }> {
  const { parentDir, fileName, sep } = splitParentAndFileName(targetPath);
  let candidateName = fileName;
  const stem = fileName.replace(/\.md$/i, "");
  let index = 2;
  while (index < 10000) {
    const candidatePath = parentDir.endsWith(sep)
      ? `${parentDir}${candidateName}`
      : `${parentDir}${sep}${candidateName}`;
    if (!(await IOUtils.exists(candidatePath))) {
      return { finalPath: candidatePath, fileName: candidateName };
    }
    candidateName = `${stem} (${index}).md`;
    index++;
  }
  const fallbackName = `${stem} (${Date.now()}).md`;
  const fallbackPath = parentDir.endsWith(sep)
    ? `${parentDir}${fallbackName}`
    : `${parentDir}${sep}${fallbackName}`;
  return { finalPath: fallbackPath, fileName: fallbackName };
}

async function writeLocalMarkdown(params: {
  item: Zotero.Item;
  templateId: string;
  protection?: ArtifactWriteOptions;
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
}): Promise<WriteMarkdownResult> {
  const { action, context, markdown, item, templateId } = params;
  const targetPath = buildMarkdownTargetPath(
    action.folderPath || "",
    action.fileNameTemplate,
    context,
  );
  const { parentDir, fileName } = splitParentAndFileName(targetPath);
  if (parentDir) {
    await IOUtils.makeDirectory(parentDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
  }

  let finalPath = targetPath;
  let finalFileName = fileName;
  let contentToWrite = markdown;

  let copy = action.writeMode === "createNew";
  const owner = templateId + ":" + (item.key || item.id);
  if (!copy && (await IOUtils.exists(targetPath))) {
    const existing = await IOUtils.readUTF8(targetPath);
    if (!(await unchanged(item, existing, targetPath, owner))) {
      copy =
        (await resolveConflict(existing, true, params.protection || {})) ===
        "copy";
    }
    if (!copy && (await IOUtils.readUTF8(targetPath)) !== existing) conflict();
    if (!copy && action.writeMode === "append")
      contentToWrite = mergeMarkdownContent(existing, markdown, "append");
  }
  if (copy) {
    const resolved = await resolveUniqueLocalPath(targetPath);
    finalPath = resolved.finalPath;
    finalFileName = resolved.fileName;
  }
  await IOUtils.writeUTF8(finalPath, contentToWrite);
  await recordRevision(item, contentToWrite, finalPath, owner);
  return {
    destination: "localFolder",
    mode: action.writeMode,
    targetPath: finalPath,
    fileName: finalFileName,
  };
}

async function writeAttachmentMarkdown(params: {
  item: Zotero.Item;
  templateId: string;
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
  allowTagFallback?: boolean;
  protection?: ArtifactWriteOptions;
}): Promise<WriteMarkdownResult> {
  const {
    item,
    templateId,
    action,
    context,
    markdown,
    allowTagFallback = true,
  } = params;
  const templateTags = getArtifactTags(templateId);
  const targetTags = collectAttachmentTags(templateId, action);
  const baseFileName = resolveMarkdownRelativePath(
    action.fileNameTemplate,
    context,
    { allowSubdirectories: false },
  );

  const existingAttachments = await getItemMarkdownAttachmentsAsync(item, true);

  if (action.writeMode !== "createNew") {
    let matched = findMatchingAttachment(
      existingAttachments.filter(isStoredMarkdownAttachment),
      templateTags,
      baseFileName,
      allowTagFallback,
    );
    const sameName = existingAttachments.filter(
      (att) =>
        getAttachmentFileName(att).toLowerCase() === baseFileName.toLowerCase(),
    );
    const candidate = matched || sameName[0];
    if (candidate) {
      if (params.protection?.automatic && !matched) conflict();
      const existingPath = await candidate.getFilePathAsync?.();
      if (!existingPath) conflict();
      const exists = await IOUtils.exists(existingPath);
      const existing = exists ? await IOUtils.readUTF8(existingPath) : "";
      const foreign = attachmentHasOtherTemplateTag(candidate, templateTags);
      if (!matched || (exists && !(await unchanged(candidate, existing)))) {
        const choice = await resolveConflict(
          existing,
          isStoredMarkdownAttachment(candidate) &&
            !foreign &&
            sameName.length <= 1,
          params.protection || {},
        );
        matched = choice === "associate" ? candidate : null;
      }
      if (matched) {
        if (
          !isStoredMarkdownAttachment(matched) ||
          matched.parentID !== item.id ||
          attachmentHasOtherTemplateTag(matched, templateTags) ||
          (await matched.getFilePathAsync()) !== existingPath ||
          (await IOUtils.exists(existingPath)) !== exists ||
          (exists && (await IOUtils.readUTF8(existingPath)) !== existing)
        )
          conflict();
        const finalContent =
          action.writeMode === "append"
            ? mergeMarkdownContent(existing, markdown, "append")
            : markdown;
        const { parentDir } = splitParentAndFileName(existingPath);
        if (parentDir) {
          await IOUtils.makeDirectory(parentDir, {
            createAncestors: true,
            ignoreExisting: true,
          });
        }
        await IOUtils.writeUTF8(existingPath, finalContent);
        await ensureAttachmentTags(matched, targetTags, templateTags.slice(1));
        await recordRevision(matched, finalContent);
        return {
          destination: "attachment",
          mode: action.writeMode,
          targetPath: existingPath,
          fileName: getAttachmentFileName(matched) || baseFileName,
          attachmentId: matched.id,
        };
      }
    }
  }

  const finalFileName =
    action.writeMode === "createNew" ||
    existingAttachments.some(
      (att) =>
        getAttachmentFileName(att).toLowerCase() === baseFileName.toLowerCase(),
    )
      ? buildUniqueIndexedFileName(
          baseFileName,
          existingAttachments.map((att) => getAttachmentFileName(att)),
        )
      : baseFileName;

  const tempSubDir = PathUtils.join(
    PathUtils.tempDir,
    `zotero-aiuto-md-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await IOUtils.makeDirectory(tempSubDir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const tempFilePath = PathUtils.join(tempSubDir, finalFileName);

  try {
    await IOUtils.writeUTF8(tempFilePath, markdown);
    const imported = await Zotero.Attachments.importFromFile({
      file: tempFilePath,
      parentItemID: item.id,
      title: finalFileName,
      contentType: "text/markdown",
    });
    if (imported) {
      await ensureAttachmentTags(imported, targetTags);
      await recordRevision(imported, markdown);
    }
    const importedPath = (await imported?.getFilePathAsync?.()) || "";
    return {
      destination: "attachment",
      mode: action.writeMode,
      targetPath: importedPath,
      fileName: finalFileName,
      attachmentId: imported?.id,
    };
  } finally {
    try {
      await IOUtils.remove(tempSubDir, {
        recursive: true,
        ignoreAbsent: true,
      });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

/**
 * 执行 writeMarkdown 输出动作。
 */
export async function writeTemplateMarkdown(params: {
  item: Zotero.Item;
  templateId: string;
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
  allowTagFallback?: boolean;
  protection?: ArtifactWriteOptions;
}): Promise<WriteMarkdownResult> {
  if (params.action.destination === "attachment") {
    return writeAttachmentMarkdown(params);
  }
  return writeLocalMarkdown(params);
}

/**
 * 按执行顺序收集步骤和最终 Markdown 动作。
 */
export function getTemplateWriteMarkdownActions(
  template: Pick<ProcessingTemplate, "finalActions"> &
    Partial<Pick<ProcessingTemplate, "steps">>,
): WriteMarkdownAction[] {
  return [
    ...(template.steps || []).flatMap((step) => step.actions || []),
    ...(template.finalActions || []),
  ].filter(
    (action): action is WriteMarkdownAction => action.type === "writeMarkdown",
  );
}

function shouldAllowAttachmentTagFallback(
  template: Pick<ProcessingTemplate, "finalActions"> &
    Partial<Pick<ProcessingTemplate, "steps">>,
): boolean {
  const attachmentActions = getTemplateWriteMarkdownActions(template).filter(
    (action) => action.destination === "attachment",
  );
  return attachmentActions.length <= 1;
}

/**
 * 检查模板是否仅包含 attachment 类型的 writeMarkdown 动作。
 */
export function hasOnlyAttachmentWriteMarkdownActions(
  template: Pick<ProcessingTemplate, "finalActions"> &
    Partial<Pick<ProcessingTemplate, "steps">>,
): boolean {
  const actions = getTemplateWriteMarkdownActions(template);
  return (
    actions.length > 0 &&
    actions.every((action) => action.destination === "attachment")
  );
}

/**
 * 同步检查 Zotero 条目下是否已存在所有 attachment 类型 writeMarkdown 动作的产物。
 */
export function hasTemplateMarkdownAttachmentsSync(
  template: Pick<
    ProcessingTemplate,
    "id" | "identifier" | "identifierAliases" | "finalActions"
  > &
    Partial<Pick<ProcessingTemplate, "steps">>,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
): boolean {
  const actions = getTemplateWriteMarkdownActions(template);
  if (actions.length === 0) return false;
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const attachments = getItemMarkdownAttachmentsSync(item);
  const allowTagFallback = shouldAllowAttachmentTagFallback(template);

  return actions.every((action) => {
    if (action.destination !== "attachment") return false;
    const targetFileName = resolveMarkdownRelativePath(
      action.fileNameTemplate,
      outputContext(template, action, context),
      { allowSubdirectories: false },
    );
    return Boolean(
      findMatchingAttachment(
        attachments,
        templateTags,
        targetFileName,
        allowTagFallback,
      ),
    );
  });
}

async function checkNonEmptyFile(filePath: string): Promise<boolean> {
  if (!filePath) return false;
  try {
    if (!(await IOUtils.exists(filePath))) {
      return false;
    }
    const stat = await IOUtils.stat(filePath);
    return (
      stat?.type !== "directory" &&
      typeof stat?.size === "number" &&
      stat.size > 0
    );
  } catch {
    return false;
  }
}

/**
 * 异步检查模板中所有 writeMarkdown 动作的目标产物是否均已存在且非空。
 */
export async function checkTemplateMarkdownArtifactsExist(
  template: Pick<
    ProcessingTemplate,
    "id" | "identifier" | "identifierAliases" | "finalActions"
  > &
    Partial<Pick<ProcessingTemplate, "steps">>,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
): Promise<boolean> {
  const actions = getTemplateWriteMarkdownActions(template);
  const results = await checkMarkdownOutputs(template, item, context);
  return actions.length > 0 && results.every(Boolean);
}

/** 按步骤、最终动作的顺序返回各 Markdown 目标的实际文件状态。 */
export async function checkMarkdownOutputs(
  template: Pick<
    ProcessingTemplate,
    "id" | "identifier" | "identifierAliases" | "finalActions"
  > &
    Partial<Pick<ProcessingTemplate, "steps">>,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
): Promise<boolean[]> {
  const actions = getTemplateWriteMarkdownActions(template);
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const allowTagFallback = shouldAllowAttachmentTagFallback(template);
  let attachments: Zotero.Item[] | undefined;
  const results: boolean[] = [];
  for (const action of actions) {
    if (hasPendingOutputVariable(action.fileNameTemplate)) {
      results.push(false);
      continue;
    }
    let exists = false;
    const targetContext = outputContext(template, action, context);
    try {
      if (action.destination === "localFolder" && action.folderPath?.trim()) {
        exists = await checkNonEmptyFile(
          buildMarkdownTargetPath(
            action.folderPath,
            action.fileNameTemplate,
            targetContext,
          ),
        );
      } else if (action.destination === "attachment") {
        attachments ??= await getItemMarkdownAttachmentsAsync(item);
        const name = resolveMarkdownRelativePath(
          action.fileNameTemplate,
          targetContext,
          { allowSubdirectories: false },
        );
        const matched = findMatchingAttachment(
          attachments,
          templateTags,
          name,
          allowTagFallback,
        );
        const path = await matched?.getFilePathAsync?.();
        exists = Boolean(path && (await checkNonEmptyFile(path)));
      }
    } catch {
      // 路径不可读时只影响对应输出。
    }
    results.push(exists);
  }
  return results;
}
