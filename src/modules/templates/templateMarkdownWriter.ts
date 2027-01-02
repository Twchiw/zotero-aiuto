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
import { needsRuntimeContext, renderTemplateString } from "./templateRenderer";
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
  created: boolean;
  targetPath: string;
  fileName: string;
  attachmentId?: number;
  content?: string;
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
    parentDir: /^[A-Za-z]:$/.test(fullPath.slice(0, lastSlash))
      ? fullPath.slice(0, lastSlash + 1)
      : fullPath.slice(0, lastSlash) || sep,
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

export interface MarkdownAttachmentCandidate {
  id: number;
  fileName: string;
  contentType: string;
  tags: Array<{ tag: string }>;
}

export interface MarkdownOutputCheckOptions {
  attachments?: MarkdownAttachmentCandidate[];
  attachmentExistsCache?: Map<number, boolean>;
  localFileExistsCache?: Map<string, boolean>;
  resolveAttachmentFilePath?: (attachmentId: number) => Promise<string>;
}

/**
 * 与 Zotero 11 `item.attachmentFilename` getter 保持一致，从 `itemAttachments.path` 提取文件名，
 * 必要时回退到附件标题。
 */
export function extractAttachmentFileNameFromPath(
  path: string,
  title = "",
): string {
  const rawPath = String(path ?? "");
  if (rawPath) {
    const prefixed = rawPath.match(/^(?:attachments|storage):(.*)$/s);
    const target = prefixed ? prefixed[1] : rawPath;
    const name = (target.split(/[/\\]/).pop() || "").trim();
    if (name) return name;
  }
  return String(title ?? "").trim();
}

export function isMarkdownAttachmentFile(
  fileName: string,
  contentType: string,
): boolean {
  return (
    /\.md$/i.test(fileName) ||
    String(contentType ?? "").toLowerCase() === "text/markdown"
  );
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
  return isMarkdownAttachmentFile(fileName, contentType);
}

function tagsIncludeTarget(
  tags: ReadonlyArray<{ tag?: string }>,
  targetTag: string,
): boolean {
  return tags.some((entry) =>
    artifactTagKey(targetTag)
      ? artifactTagBelongsTo(String(entry?.tag || ""), [targetTag])
      : String(entry?.tag || "").trim() === targetTag,
  );
}

function attachmentHasTag(att: Zotero.Item, targetTag: string): boolean {
  const tags = ((att.getTags?.() || []) as Array<{ tag?: string }>) || [];
  return tagsIncludeTarget(tags, targetTag);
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

function tagsHaveOtherTemplateTag(
  tags: ReadonlyArray<{ tag?: string }>,
  templateTags: string[],
): boolean {
  return tags.some((entry) => {
    const tag = String(entry?.tag || "").trim();
    return (
      artifactTagKey(tag) !== null && !artifactTagBelongsTo(tag, templateTags)
    );
  });
}

function attachmentHasOtherTemplateTag(
  att: Zotero.Item,
  templateTags: string[],
): boolean {
  const tags = ((att.getTags?.() || []) as Array<{ tag?: string }>) || [];
  return tagsHaveOtherTemplateTag(tags, templateTags);
}

function findMatchingMarkdownCandidate(
  candidates: MarkdownAttachmentCandidate[],
  templateTags: string[],
  targetFileName: string,
  allowTagFallback = true,
): MarkdownAttachmentCandidate | null {
  const lowerName = targetFileName.toLowerCase();
  const byTagAndName = candidates.find(
    (cand) =>
      templateTags.some((tag) => tagsIncludeTarget(cand.tags, tag)) &&
      !tagsHaveOtherTemplateTag(cand.tags, templateTags) &&
      cand.fileName.toLowerCase() === lowerName,
  );
  if (byTagAndName) return byTagAndName;

  if (allowTagFallback) {
    const byTag = candidates.find(
      (cand) =>
        templateTags.some((tag) => tagsIncludeTarget(cand.tags, tag)) &&
        !tagsHaveOtherTemplateTag(cand.tags, templateTags),
    );
    if (byTag) return byTag;
  }
  return null;
}

function findMatchingAttachment(
  attachments: Zotero.Item[],
  templateTags: string[],
  targetFileName: string,
  allowTagFallback = true,
): Zotero.Item | null {
  const candidates: MarkdownAttachmentCandidate[] = attachments.map((att) => ({
    id: att.id,
    fileName: getAttachmentFileName(att),
    contentType: String(
      (att as { attachmentContentType?: unknown }).attachmentContentType ?? "",
    ),
    tags: ((att.getTags?.() || []) as Array<{ tag?: string }>).map((entry) => ({
      tag: String(entry?.tag || ""),
    })),
  }));
  const matched = findMatchingMarkdownCandidate(
    candidates,
    templateTags,
    targetFileName,
    allowTagFallback,
  );
  return matched
    ? attachments.find((att) => att.id === matched.id) || null
    : null;
}

const localWrites = new Map<string, Promise<void>>();

/** 目标文件可能尚未创建。只解析已存在的父目录，保留用户指定的文件名。 */
export function normalizeMarkdownTarget(path: string): string {
  const { parentDir, fileName } = splitParentAndFileName(path);
  return PathUtils.join(PathUtils.normalize(parentDir), fileName);
}

export function markdownPathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

async function withLocalWrite<T>(
  path: string,
  write: () => Promise<T>,
): Promise<T> {
  const key = markdownPathKey(path);
  const previous = localWrites.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  localWrites.set(key, current);
  await previous;
  try {
    return await write();
  } finally {
    release();
    if (localWrites.get(key) === current) localWrites.delete(key);
  }
}

async function publishMarkdown(
  path: string,
  markdown: string,
  create: boolean,
): Promise<boolean> {
  const { parentDir } = splitParentAndFileName(path);
  const tmpPath = PathUtils.join(
    parentDir,
    `.aiuto-${crypto.randomUUID()}.tmp`,
  );
  let published = false;
  try {
    if (create) {
      // tmpPath 会无条件替换目标。新建时先排他写入临时文件，再禁止覆盖地发布。
      await IOUtils.writeUTF8(tmpPath, markdown, { mode: "create" });
      // Gecko 会将文件移入同名目录，因此发布前也要排除目录占用。
      if (await IOUtils.exists(path)) return false;
      try {
        await IOUtils.move(tmpPath, path, { noOverwrite: true });
      } catch (error) {
        if ((error as Error).name === "NoModificationAllowedError")
          return false;
        throw error;
      }
    } else {
      await IOUtils.writeUTF8(path, markdown, { tmpPath });
    }
    published = true;
    return true;
  } finally {
    if (!published) {
      await IOUtils.remove(tmpPath, { ignoreAbsent: true }).catch(() => {});
    }
  }
}

/** 文件系统可能保留原始大小写，也可能允许同目录存在大小写不同的文件。 */
async function existingMarkdownPath(path: string): Promise<string> {
  const entries = await IOUtils.getChildren(
    splitParentAndFileName(path).parentDir,
  );
  if (entries.includes(path)) return path;
  const key = markdownPathKey(path);
  const matches = entries.filter((entry) => markdownPathKey(entry) === key);
  if (matches.length !== 1) conflict();
  return matches[0];
}

async function writeLocalMarkdown(params: {
  item: Zotero.Item;
  templateId: string;
  protection?: ArtifactWriteOptions;
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
  targetPathOverride?: string;
}): Promise<WriteMarkdownResult> {
  const { action, context, markdown, item, templateId } = params;
  const requestedPath =
    params.targetPathOverride?.trim() ||
    buildMarkdownTargetPath(
      action.folderPath || "",
      action.fileNameTemplate,
      context,
    );
  const { parentDir, fileName } = splitParentAndFileName(requestedPath);
  await IOUtils.makeDirectory(parentDir, {
    createAncestors: true,
    ignoreExisting: true,
  });
  const targetPath = normalizeMarkdownTarget(requestedPath);
  const directory = splitParentAndFileName(targetPath).parentDir;
  const owner = JSON.stringify([
    templateId,
    item.libraryID,
    item.key || item.id,
  ]);
  const finish = async (
    path: string,
    content: string,
    created = true,
  ): Promise<WriteMarkdownResult> => {
    await recordRevision(item, content, path, owner);
    return {
      destination: "localFolder",
      mode: action.writeMode,
      created,
      targetPath: path,
      fileName: splitParentAndFileName(path).fileName,
      content,
    };
  };

  if (
    action.writeMode === "createNew" &&
    params.protection?.bypassConflictCheck &&
    params.targetPathOverride?.trim()
  ) {
    return withLocalWrite(targetPath, async () => {
      const existed = await IOUtils.exists(targetPath);
      await publishMarkdown(targetPath, markdown, false);
      return finish(targetPath, markdown, !existed);
    });
  }

  if (action.writeMode !== "createNew") {
    const result = await withLocalWrite(targetPath, async () => {
      if (!(await IOUtils.exists(targetPath))) {
        if (await publishMarkdown(targetPath, markdown, true))
          return finish(targetPath, markdown);
        // 检查后有其他写入者创建了文件，重新按已有产物检查归属。
      }
      const path = await existingMarkdownPath(targetPath);
      const existing = await IOUtils.readUTF8(path);
      if (
        !params.protection?.bypassConflictCheck &&
        !(await unchanged(item, existing, path, owner))
      ) {
        const choice = await resolveConflict(
          existing,
          true,
          params.protection || {},
        );
        if (choice === "copy") return null;
      }
      if ((await IOUtils.readUTF8(path)) !== existing) conflict();
      const content = mergeMarkdownContent(
        existing,
        markdown,
        action.writeMode,
      );
      await publishMarkdown(path, content, false);
      return finish(path, content, false);
    });
    if (result) return result;
  }

  // 存在性检查仅用于快速跳过已占用的编号，最终由排他创建决定。
  const stem = fileName.replace(/\.md$/i, "");
  for (let index = 1; index <= 10000; index++) {
    const candidate =
      index === 1
        ? targetPath
        : PathUtils.join(
            directory,
            `${stem} (${index === 10000 ? Date.now() : index}).md`,
          );
    if (await IOUtils.exists(candidate)) continue;
    const result = await withLocalWrite(candidate, async () => {
      if (await publishMarkdown(candidate, markdown, true))
        return finish(candidate, markdown);
      return null;
    });
    if (result) return result;
  }
  conflict();
}

async function writeAttachmentMarkdown(params: {
  item: Zotero.Item;
  templateId: string;
  action: WriteMarkdownAction;
  context: TemplateContextSnapshot;
  markdown: string;
  allowTagFallback?: boolean;
  protection?: ArtifactWriteOptions;
  existingAttachmentIdOverride?: number;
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

  const explicitTargetAttachment =
    params.protection?.bypassConflictCheck &&
    params.existingAttachmentIdOverride
      ? existingAttachments.find(
          (att) =>
            att.id === params.existingAttachmentIdOverride &&
            isStoredMarkdownAttachment(att),
        ) || null
      : null;

  if (action.writeMode !== "createNew" || explicitTargetAttachment) {
    let matched =
      explicitTargetAttachment ||
      findMatchingAttachment(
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
      if (
        !params.protection?.bypassConflictCheck &&
        (!matched || (exists && !(await unchanged(candidate, existing))))
      ) {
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
          created: false,
          targetPath: existingPath,
          fileName: getAttachmentFileName(matched) || baseFileName,
          attachmentId: matched.id,
          content: finalContent,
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
      created: true,
      targetPath: importedPath,
      fileName: finalFileName,
      attachmentId: imported?.id,
      content: markdown,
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
  targetPathOverride?: string;
  existingAttachmentIdOverride?: number;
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
    if (
      action.destination !== "attachment" ||
      needsRuntimeContext(action.fileNameTemplate, context)
    )
      return false;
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
  options?: MarkdownOutputCheckOptions,
): Promise<boolean[]> {
  const actions = getTemplateWriteMarkdownActions(template);
  const templateTags = getTemplateIdentifiers(template).map(getTemplateNoteTag);
  const allowTagFallback = shouldAllowAttachmentTagFallback(template);
  let attachments: MarkdownAttachmentCandidate[] | undefined =
    options?.attachments;
  let loadedAttachments: Zotero.Item[] | undefined;
  const attachmentExistsCache = options?.attachmentExistsCache;
  const localFileExistsCache = options?.localFileExistsCache;
  const checkLocalPath = async (targetPath: string): Promise<boolean> => {
    const cached = localFileExistsCache?.get(targetPath);
    if (cached !== undefined) return cached;
    const exists = await checkNonEmptyFile(targetPath);
    localFileExistsCache?.set(targetPath, exists);
    return exists;
  };
  const results: boolean[] = [];
  for (const action of actions) {
    if (needsRuntimeContext(action.fileNameTemplate, context)) {
      results.push(false);
      continue;
    }
    let exists = false;
    const targetContext = outputContext(template, action, context);
    try {
      if (action.destination === "localFolder" && action.folderPath?.trim()) {
        exists = await checkLocalPath(
          buildMarkdownTargetPath(
            action.folderPath,
            action.fileNameTemplate,
            targetContext,
          ),
        );
      } else if (action.destination === "attachment") {
        if (!attachments) {
          loadedAttachments = await getItemMarkdownAttachmentsAsync(item);
          attachments = loadedAttachments.map((att) => ({
            id: att.id,
            fileName: getAttachmentFileName(att),
            contentType: String(
              (att as { attachmentContentType?: unknown })
                .attachmentContentType ?? "",
            ),
            tags: ((att.getTags?.() || []) as Array<{ tag?: string }>).map(
              (entry) => ({ tag: String(entry?.tag || "") }),
            ),
          }));
        }
        const name = resolveMarkdownRelativePath(
          action.fileNameTemplate,
          targetContext,
          { allowSubdirectories: false },
        );
        const matched = findMatchingMarkdownCandidate(
          attachments,
          templateTags,
          name,
          allowTagFallback,
        );
        if (matched) {
          const cached = attachmentExistsCache?.get(matched.id);
          if (cached !== undefined) {
            exists = cached;
          } else {
            let path = "";
            if (options?.resolveAttachmentFilePath) {
              path = await options.resolveAttachmentFilePath(matched.id);
            } else {
              const attItem =
                loadedAttachments?.find((att) => att.id === matched.id) ||
                (await Zotero.Items.getAsync(matched.id));
              path =
                attItem && !attItem.deleted
                  ? (await attItem.getFilePathAsync?.()) || ""
                  : "";
            }
            exists = Boolean(path && (await checkNonEmptyFile(path)));
            attachmentExistsCache?.set(matched.id, exists);
          }
        }
      }
    } catch {
      // 路径不可读时只影响对应输出。
    }
    results.push(exists);
  }
  return results;
}
