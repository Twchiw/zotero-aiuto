import { scanMineruImages } from "./mineruMarkdownImages";
import type { MineruExtractedDocument } from "./mineruIntegration";
import { getString } from "../utils/locale";
import { getPref } from "../utils/prefs";
import type { LLMAbortSignal } from "./llmproviders/types";
import {
  isAbortError,
  normalizeAbortError,
  throwIfAborted,
} from "./llmproviders/shared/requestAbort";

function stripControlChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) continue;
    out += ch;
  }
  return out;
}

function sanitizePathSegment(
  value: string,
  fallback: string = "untitled",
  maxLength: number = 120,
): string {
  const cleaned = stripControlChars(String(value || ""))
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();

  if (!cleaned) return fallback;
  return cleaned.length > maxLength
    ? cleaned
        .slice(0, maxLength)
        .replace(/[. ]+$/g, "")
        .trim() || fallback
    : cleaned;
}

const ATTACHMENT_TITLE = "MinerU Markdown";
const LEGACY_ATTACHMENT_TITLE_PREFIX = "[zotero-aiuto] MinerU Markdown";
const ATTACHMENT_TAG = "AI-MinerU-Markdown";
const GENERATED_HEADING = `# ${ATTACHMENT_TITLE}\n<!-- zotero-aiuto:generated-heading -->\n\n`;

type MineruMarkdownFileNameMode = "title" | "citationKey" | "citationKey-title";

export interface MineruMarkdownAsset {
  relativePath: string;
  data: Uint8Array;
}

export interface MineruMarkdownSaveResult {
  attachmentId?: number;
  assetCount?: number;
}

export interface MineruSaveSession {
  tempPath?: string;
  attachment?: Zotero.Item;
  attachmentId?: number;
  pending?: Record<string, string>;
}

export class MineruMarkdownSaver {
  public static isSaveEnabled(): boolean {
    return Boolean(getPref("mineruSaveMarkdown"));
  }

  private static async fingerprint(pdf: Zotero.Item): Promise<string> {
    const path = await pdf.getFilePathAsync();
    if (!path) throw new Error(getString("mineru-error-pdf-path-not-found"));
    const data = await IOUtils.read(path);
    return this.digestBytes(data);
  }

  public static async digestBytes(data: Uint8Array): Promise<string> {
    const hash = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
    return Array.from(new Uint8Array(hash), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  }

  private static marker(pdf: Zotero.Item, digest: string): string {
    return `<!-- zotero-aiuto:mineru:v3:${pdf.libraryID || 0}:${pdf.key || pdf.id}:${digest} -->`;
  }

  private static async matchesCache(
    path: string,
    marker: string,
  ): Promise<string | null> {
    if (!(await IOUtils.exists(path))) return null;
    const content = await Zotero.File.getContentsAsync(path, "utf-8");
    if (typeof content !== "string" || !content.trim()) return null;
    if (content.startsWith(marker + "\n")) {
      const rest = content.slice(marker.length + 1);
      const match = rest.match(/^<!-- zotero-aiuto:assets:([^\n]*) -->\n/);
      if (!match) return null;
      const markdown = rest.slice(match[0].length);
      return markdown.startsWith(GENERATED_HEADING)
        ? markdown.slice(GENERATED_HEADING.length)
        : markdown;
    }
    // Legacy files have no source fingerprint, so they cannot establish that
    // the current PDF has not changed. Keep them intact and parse again.
    return null;
  }

  public static async readCachedMarkdown(
    item: Zotero.Item,
    pdf: Zotero.Item,
  ): Promise<string | null> {
    return (await this.readCachedDocument(item, pdf))?.markdown ?? null;
  }

  public static async readCachedDocument(
    item: Zotero.Item,
    pdf: Zotero.Item,
  ): Promise<MineruExtractedDocument | null> {
    try {
      const digest = await this.fingerprint(pdf);
      const marker = this.marker(pdf, digest);
      for (const id of item.getAttachments()) {
        const attachment = await Zotero.Items.getAsync(id);
        if (!attachment) continue;
        const title = String(attachment.getField("title") || "");
        const tags = (attachment.getTags?.() || []).map((tag: any) => tag.tag);
        const trusted =
          title === ATTACHMENT_TITLE ||
          title.startsWith(LEGACY_ATTACHMENT_TITLE_PREFIX) ||
          tags.includes(ATTACHMENT_TAG);
        if (!trusted) continue;
        const path = await attachment.getFilePathAsync();
        if (!path) continue;
        const content = await this.matchesCache(path, marker);
        if (content) {
          const raw = await Zotero.File.getContentsAsync(path, "utf-8");
          const manifest = String(raw).match(
            /<!-- zotero-aiuto:assets:([^\n]*) -->/,
          );
          const paths = new Set<string>();
          try {
            const decoded: unknown = JSON.parse(
              decodeURIComponent(manifest?.[1] || ""),
            );
            if (Array.isArray(decoded))
              for (const value of decoded)
                if (typeof value === "string") paths.add(value);
          } catch {
            /* Older or malformed manifests can still use Markdown references. */
          }
          for (const ref of scanMineruImages(content.split(/\r?\n/).join("\n")))
            paths.add(ref.path);
          const assets: MineruMarkdownAsset[] = [];
          const missingAssetPaths: string[] = [];
          const baseDir = paths.size ? PathUtils.parent(path) : undefined;
          for (const relativePath of paths) {
            const safe = this.sanitizeRelativeAssetPath(relativePath);
            if (
              !safe ||
              !baseDir ||
              /^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(relativePath)
            ) {
              missingAssetPaths.push(relativePath);
              continue;
            }
            try {
              const original = relativePath
                .replace(/\\/g, "/")
                .split("/")
                .filter((part) => part && part !== ".")
                .join("/");
              const originalPath = PathUtils.join(
                baseDir,
                ...original.split("/"),
              );
              const safePath = PathUtils.join(baseDir, ...safe.split("/"));
              let assetPath = originalPath;
              let exists = false;
              try {
                exists = await IOUtils.exists(assetPath);
              } catch {
                /* Try the portable saved name. */
              }
              if (!exists && safePath !== originalPath) {
                assetPath = safePath;
                exists = await IOUtils.exists(assetPath);
              }
              if (!exists) {
                missingAssetPaths.push(relativePath);
                continue;
              }
              assets.push({
                relativePath,
                data: await IOUtils.read(assetPath),
              });
            } catch {
              missingAssetPaths.push(relativePath);
            }
          }
          return { markdown: content, assets, missingAssetPaths };
        }
      }
    } catch (error) {
      ztoolkit.log("[zotero-aiuto][MinerU] 读取缓存失败:", error);
    }
    return null;
  }

  public static async save(
    item: Zotero.Item,
    markdown: string,
    assets: MineruMarkdownAsset[] = [],
    pdf: Zotero.Item,
    sourceDigest?: string,
    session: MineruSaveSession = {},
    signal?: LLMAbortSignal,
  ): Promise<MineruMarkdownSaveResult> {
    const result: MineruMarkdownSaveResult = {};
    try {
      if (!markdown.trim()) return result;
      throwIfAborted(signal);
      const digest = await this.fingerprint(pdf);
      throwIfAborted(signal);
      if (sourceDigest && digest !== sourceDigest) return result;
      const manifest = encodeURIComponent(
        JSON.stringify(assets.map((asset) => asset.relativePath)),
      );
      const marked = `${this.marker(pdf, digest)}\n<!-- zotero-aiuto:assets:${manifest} -->\n${GENERATED_HEADING}${markdown}`;
      if (getPref("mineruSaveAsAttachment") && !session.attachmentId) {
        const attachment = await this.saveAsZoteroAttachment(
          item,
          marked,
          assets,
          session,
          signal,
        );
        if (attachment) session.attachmentId = attachment.id;
      }
      throwIfAborted(signal);
      result.attachmentId = session.attachmentId;
      result.assetCount = assets.length;
      return result;
    } catch (error) {
      if (isAbortError(error, signal)) {
        const abortError = normalizeAbortError(error, signal);
        const details: string[] = [];
        if (
          session.tempPath &&
          (await IOUtils.exists(session.tempPath).catch(() => false))
        )
          details.push(session.tempPath);
        if (session.attachmentId) {
          details.push(
            getString("mineru-cancel-attachment-saved", {
              args: { id: session.attachmentId },
            }),
          );
        } else if (session.attachment) {
          details.push(
            getString("mineru-cancel-attachment-incomplete", {
              args: { id: session.attachment.id },
            }),
          );
        }
        for (const path of Object.values(session.pending || {})) {
          if (await IOUtils.exists(path).catch(() => false)) details.push(path);
        }
        if (details.length)
          Object.assign(abortError, {
            mineruRecoveryDetail: details.join(", "),
          });
        throw abortError;
      }
      throw error;
    }
  }

  public static async recoverFailedSave(
    item: Zotero.Item,
    markdown: string,
    session: MineruSaveSession,
  ): Promise<string> {
    const root = PathUtils.join(
      Zotero.DataDirectory.dir,
      "zotero-aiuto",
      "mineru-recovery",
    );
    await IOUtils.makeDirectory(root, {
      ignoreExisting: true,
      createAncestors: true,
    });
    const path = PathUtils.join(
      root,
      `${crypto.randomUUID()}-${this.buildMarkdownFilename(item)}`,
    );
    if (session.tempPath && (await IOUtils.exists(session.tempPath))) {
      if (PathUtils.parent(session.tempPath) === root) return session.tempPath;
      try {
        await IOUtils.move(session.tempPath, path, { noOverwrite: true });
        session.tempPath = undefined;
      } catch {
        await IOUtils.write(path, new TextEncoder().encode(markdown), {
          mode: "create",
        });
      }
    } else {
      await IOUtils.write(path, new TextEncoder().encode(markdown), {
        mode: "create",
      });
    }
    return path;
  }

  private static async saveAsZoteroAttachment(
    item: Zotero.Item,
    markdown: string,
    assets: MineruMarkdownAsset[],
    session: MineruSaveSession,
    signal?: LLMAbortSignal,
  ): Promise<Zotero.Item> {
    const filename = this.buildMarkdownFilename(item);
    if (!session.attachment) {
      if (!session.tempPath || !(await IOUtils.exists(session.tempPath))) {
        await this.writeTempMarkdownFile(filename, markdown, session);
      }
      try {
        throwIfAborted(signal);
      } catch (error) {
        if (error instanceof Error)
          error.message += ` (recovery: ${session.tempPath})`;
        throw error;
      }
      session.attachment = await Zotero.Attachments.importFromFile({
        file: session.tempPath,
        parentItemID: item.id,
        moveFile: true,
        title: `[zotero-aiuto] MinerU saving: ${filename}`,
        contentType: "text/markdown",
        charset: "utf-8",
      } as any);
    }
    throwIfAborted(signal);
    const attachment = session.attachment;
    const attachmentPath = await attachment.getFilePathAsync();
    throwIfAborted(signal);
    if (!attachmentPath || !(await IOUtils.exists(attachmentPath))) {
      throw new Error(getString("mineru-error-attachment-missing"));
    }
    const savedMarkdown = await Zotero.File.getContentsAsync(
      attachmentPath,
      "utf-8",
    );
    throwIfAborted(signal);
    if (savedMarkdown !== markdown) {
      throw new Error(getString("mineru-error-attachment-verification"));
    }
    await this.writeAssetsNextToMarkdown(
      attachmentPath,
      assets,
      session,
      signal,
    );
    throwIfAborted(signal);
    attachment.setField("title", ATTACHMENT_TITLE);
    attachment.addTag(ATTACHMENT_TAG);
    await attachment.saveTx();
    throwIfAborted(signal);
    return attachment;
  }

  private static async writeAssetsNextToMarkdown(
    markdownPath: string,
    assets: MineruMarkdownAsset[],
    session: MineruSaveSession,
    signal?: LLMAbortSignal,
  ): Promise<void> {
    if (assets.length === 0) return;

    const baseDir = PathUtils.parent(markdownPath);
    if (!baseDir) throw new Error(getString("mineru-error-invalid-path"));

    for (const asset of assets) {
      throwIfAborted(signal);
      const safeRelativePath = this.sanitizeRelativeAssetPath(
        asset.relativePath,
      );
      if (!safeRelativePath)
        throw new Error(
          getString("mineru-error-invalid-asset", {
            args: { path: asset.relativePath },
          }),
        );

      const segments = safeRelativePath.split("/").filter(Boolean);
      const targetPath = PathUtils.join(baseDir, ...segments);
      const targetDir = PathUtils.parent(targetPath);
      if (!targetDir)
        throw new Error(
          getString("mineru-error-invalid-asset", {
            args: { path: asset.relativePath },
          }),
        );
      await IOUtils.makeDirectory(targetDir, {
        ignoreExisting: true,
        createAncestors: true,
      } as any);
      throwIfAborted(signal);
      if (await IOUtils.exists(targetPath)) {
        await this.ensureNoPendingSource(targetPath, session);
        const existing = await IOUtils.read(targetPath);
        if (
          existing.length !== asset.data.length ||
          existing.some((byte, i) => byte !== asset.data[i])
        ) {
          throw new Error(
            getString("mineru-error-file-exists", {
              args: { path: targetPath },
            }),
          );
        }
      } else {
        await this.publishFile(targetPath, asset.data, session, signal);
      }
      throwIfAborted(signal);
    }
  }

  private static async ensureNoPendingSource(
    target: string,
    session: MineruSaveSession,
  ): Promise<void> {
    const source = session.pending?.[target];
    if (source && (await IOUtils.exists(source))) {
      throw Object.assign(
        new Error(
          getString("mineru-recovery-saved", { args: { path: source } }),
        ),
        {
          preservedPending: true,
        },
      );
    }
  }

  private static async publishFile(
    target: string,
    data: Uint8Array,
    session: MineruSaveSession,
    signal?: LLMAbortSignal,
  ): Promise<void> {
    const pending = (session.pending ||= {});
    let stage = pending[target];
    if (!stage) {
      const recoveryDir = PathUtils.join(
        Zotero.DataDirectory.dir,
        "zotero-aiuto",
        "mineru-recovery",
      );
      await IOUtils.makeDirectory(recoveryDir, {
        ignoreExisting: true,
        createAncestors: true,
      });
      const name = target.split(/[\\/]/).pop() || "asset";
      stage = PathUtils.join(
        recoveryDir,
        `${crypto.randomUUID()}-${name}.pending`,
      );
      pending[target] = stage;
      try {
        await IOUtils.write(stage, data, { mode: "create" });
      } catch (error) {
        delete pending[target];
        const preservedPending = await IOUtils.exists(stage).catch(() => true);
        throw Object.assign(new Error(`${String(error)} (pending: ${stage})`), {
          cause: error,
          preservedPending,
        });
      }
    }
    try {
      throwIfAborted(signal);
    } catch (error) {
      if (error instanceof Error) error.message += ` (pending: ${stage})`;
      throw error;
    }
    try {
      await IOUtils.move(stage, target, { noOverwrite: true });
      delete pending[target];
    } catch (error) {
      throw Object.assign(new Error(`${String(error)} (pending: ${stage})`), {
        cause: error,
      });
    }
  }

  private static sanitizeRelativeAssetPath(path: string): string | null {
    if (/^(?:[a-z][a-z0-9+.-]*:|[\\/])/i.test(path)) return null;
    const normalized = path.replace(/\\/g, "/");
    const parts = normalized.split("/").filter((part) => part && part !== ".");
    if (parts.length === 0 || parts.some((part) => part === "..")) return null;
    return parts
      .map((part, index) =>
        index === parts.length - 1
          ? sanitizePathSegment(part, "asset", 160)
          : sanitizePathSegment(part, "assets", 80),
      )
      .join("/");
  }

  private static async writeTempMarkdownFile(
    filename: string,
    markdown: string,
    session: MineruSaveSession,
  ): Promise<string> {
    const dir = PathUtils.join(
      Zotero.DataDirectory.dir,
      "zotero-aiuto",
      "mineru-recovery",
    );
    await IOUtils.makeDirectory(dir, {
      ignoreExisting: true,
      createAncestors: true,
    } as any);
    const uniquePrefix = crypto.randomUUID();
    const tempPath = PathUtils.join(dir, `${uniquePrefix}-${filename}`);
    session.tempPath = tempPath;
    try {
      await IOUtils.write(tempPath, new TextEncoder().encode(markdown), {
        mode: "create",
      });
    } catch (error) {
      const preservedPending = await IOUtils.exists(tempPath).catch(() => true);
      if (!preservedPending) session.tempPath = undefined;
      throw Object.assign(
        new Error(`${String(error)} (recovery: ${tempPath})`),
        { cause: error, preservedPending },
      );
    }
    return tempPath;
  }

  private static buildMarkdownFilename(item: Zotero.Item): string {
    const mode = this.getFilenameMode();
    const title = this.getItemTitle(item);
    const citationKey = this.getCitationKey(item);

    let base = title;
    if (mode === "citationKey" && citationKey) {
      base = citationKey;
    } else if (mode === "citationKey-title" && citationKey) {
      base = `${citationKey}-${title}`;
    }

    return `${sanitizePathSegment(base, `item-${item.id}`, 120)}.md`;
  }

  private static getFilenameMode(): MineruMarkdownFileNameMode {
    const raw = String(getPref("mineruFileNameMode") || "citationKey-title");
    if (raw === "title" || raw === "citationKey") return raw;
    return "citationKey-title";
  }

  private static getItemTitle(item: Zotero.Item): string {
    try {
      return (
        ((item as any).getDisplayTitle?.() as string | undefined) ||
        (item.getField("title") as string | undefined) ||
        `item-${item.id}`
      ).trim();
    } catch {
      return `item-${item.id}`;
    }
  }

  private static getCitationKey(item: Zotero.Item): string {
    try {
      const fieldValue = String(
        (item.getField("citationKey" as any) as string) || "",
      ).trim();
      if (fieldValue) return fieldValue;
    } catch {
      // citationKey 可能由字段、属性或 Extra 提供，按当前 Zotero 数据模型依次读取
    }

    const directValue = String(
      ((item as any).citationKey as string) || "",
    ).trim();
    if (directValue) return directValue;

    let extra: string;
    try {
      extra = String((item.getField("extra" as any) as string) || "");
    } catch {
      return "";
    }
    const match = extra.match(/^Citation Key:\s*(.+)$/im);
    return match ? match[1].trim() : "";
  }
}
