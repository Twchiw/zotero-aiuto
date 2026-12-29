import {
  artifactTagBelongsTo,
  artifactTagKey,
  getArtifactTags,
} from "./templateIdentity";
/**
 * 模板 Markdown 文件与 Zotero 条目 .md 附件写入及产物检查工具。
 */

import { getString } from "../../utils/locale";
import { renderTemplateString } from "./templateRenderer";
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
  try {
    const linkMode = (att as { attachmentLinkMode?: number })
      .attachmentLinkMode;
    const linkedUrlMode = Zotero?.Attachments?.LINK_MODE_LINKED_URL;
    if (typeof linkedUrlMode === "number" && linkMode === linkedUrlMode) {
      return false;
    }
  } catch {
    // ignore
  }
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
): Promise<Zotero.Item[]> {
  const ids = (item.getAttachments?.() || [])
    .map((id) => Number(id))
    .filter((id) => Number.isInteger(id) && id > 0);
  const result: Zotero.Item[] = [];
  for (const id of ids) {
    try {
      const att = await Zotero.Items.getAsync(id);
      if (att && isStoredMarkdownAttachment(att)) {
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
      if (att && isStoredMarkdownAttachment(att)) {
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
  requireTemplateTag = false,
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
  if (requireTemplateTag) return null;
  const byNameWithoutOtherTemplateTag = attachments.find(
    (att) =>
      getAttachmentFileName(att).toLowerCase() === lowerName &&
      !attachmentHasOtherTemplateTag(att, templateTags),
  );
  if (byNameWithoutOtherTemplateTag) return byNameWithoutOtherTemplateTag;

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
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
}): Promise<WriteMarkdownResult> {
  const { action, context, markdown } = params;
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

  if (action.writeMode === "createNew") {
    const resolved = await resolveUniqueLocalPath(targetPath);
    finalPath = resolved.finalPath;
    finalFileName = resolved.fileName;
  } else if (action.writeMode === "append") {
    if (await IOUtils.exists(finalPath)) {
      const existing = await IOUtils.readUTF8(finalPath);
      contentToWrite = mergeMarkdownContent(existing, markdown, "append");
    }
  }

  await IOUtils.writeUTF8(finalPath, contentToWrite);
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

  const existingAttachments = await getItemMarkdownAttachmentsAsync(item);

  if (action.writeMode !== "createNew") {
    const matched = findMatchingAttachment(
      existingAttachments,
      templateTags,
      baseFileName,
      allowTagFallback,
    );
    if (matched) {
      const existingPath = await matched.getFilePathAsync?.();
      if (existingPath) {
        let finalContent = markdown;
        if (
          action.writeMode === "append" &&
          (await IOUtils.exists(existingPath))
        ) {
          const existing = await IOUtils.readUTF8(existingPath);
          finalContent = mergeMarkdownContent(existing, markdown, "append");
        }
        const { parentDir } = splitParentAndFileName(existingPath);
        if (parentDir) {
          await IOUtils.makeDirectory(parentDir, {
            createAncestors: true,
            ignoreExisting: true,
          });
        }
        await IOUtils.writeUTF8(existingPath, finalContent);
        await ensureAttachmentTags(matched, targetTags, templateTags.slice(1));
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
    action.writeMode === "createNew"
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
}): Promise<WriteMarkdownResult> {
  if (params.action.destination === "attachment") {
    return writeAttachmentMarkdown(params);
  }
  return writeLocalMarkdown(params);
}

/**
 * 收集模板中配置的所有 writeMarkdown 输出动作（仅 finalActions）。
 */
export function getTemplateWriteMarkdownActions(
  template: Pick<ProcessingTemplate, "finalActions">,
): WriteMarkdownAction[] {
  return (template.finalActions || []).filter(
    (action): action is WriteMarkdownAction => action.type === "writeMarkdown",
  );
}

function shouldAllowAttachmentTagFallback(
  template: Pick<ProcessingTemplate, "finalActions">,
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
  template: Pick<ProcessingTemplate, "finalActions">,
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
  >,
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
      context,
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

async function checkNonEmptyFile(
  filePath: string,
  onUnreadable?: () => void,
): Promise<boolean> {
  if (!filePath) return false;
  try {
    if (!(await IOUtils.exists(filePath))) {
      return false;
    }
    const stat = await IOUtils.stat(filePath);
    return typeof stat?.size === "number" ? stat.size > 0 : false;
  } catch {
    onUnreadable?.();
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
  >,
  item: Zotero.Item,
  context: TemplateContextSnapshot,
  options: {
    allowTagFallback?: boolean;
    onUnreadable?: () => void;
    requireTemplateTag?: boolean;
  } = {},
): Promise<boolean> {
  const actions = getTemplateWriteMarkdownActions(template);
  if (actions.length === 0) return false;

  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const allowTagFallback =
    options.allowTagFallback ?? shouldAllowAttachmentTagFallback(template);
  let cachedAttachments: Zotero.Item[] | null = null;

  for (const action of actions) {
    if (action.destination === "localFolder") {
      const folderPath = String(action.folderPath || "").trim();
      if (!folderPath) return false;
      let targetPath: string;
      try {
        targetPath = buildMarkdownTargetPath(
          folderPath,
          action.fileNameTemplate,
          context,
        );
      } catch {
        return false;
      }
      if (!(await checkNonEmptyFile(targetPath, options.onUnreadable))) {
        return false;
      }
      continue;
    }

    if (cachedAttachments === null) {
      cachedAttachments = await getItemMarkdownAttachmentsAsync(item);
    }
    const targetFileName = resolveMarkdownRelativePath(
      action.fileNameTemplate,
      context,
      { allowSubdirectories: false },
    );
    const matched = findMatchingAttachment(
      cachedAttachments,
      templateTags,
      targetFileName,
      allowTagFallback,
      options.requireTemplateTag,
    );
    if (!matched) {
      return false;
    }
    let filePath: string | false | undefined;
    try {
      filePath = await matched.getFilePathAsync?.();
    } catch {
      options.onUnreadable?.();
      return false;
    }
    if (!filePath || typeof IOUtils === "undefined") {
      options.onUnreadable?.();
      return false;
    }
    if (!(await checkNonEmptyFile(filePath, options.onUnreadable)))
      return false;
  }

  return true;
}

/** Check a specifically named or tagged Markdown attachment of this item. */
export async function checkMarkdownAttachmentCondition(
  item: Zotero.Item,
  mode: "filename" | "template",
  value: string,
  onUnreadable?: () => void,
): Promise<boolean> {
  const target = value.trim().toLowerCase();
  if (!target) return false;
  const attachments = await getItemMarkdownAttachmentsAsync(item);
  for (const attachment of attachments) {
    const matches =
      mode === "filename"
        ? getAttachmentFileName(attachment).toLowerCase() === target
        : attachmentHasTag(attachment, getTemplateNoteTag(value));
    if (!matches) continue;
    let path: string | false | undefined;
    try {
      path = await attachment.getFilePathAsync?.();
    } catch {
      onUnreadable?.();
      continue;
    }
    if (!path || typeof IOUtils === "undefined") {
      onUnreadable?.();
      continue;
    }
    if (await checkNonEmptyFile(path, onUnreadable)) return true;
  }
  return false;
}
