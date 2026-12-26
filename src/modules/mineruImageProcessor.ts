import { getPref } from "../utils/prefs";
import { PDFExtractor } from "./pdfExtractor";
import type { MineruMarkdownAsset } from "./mineruMarkdownSaver";

export type MineruContentPart =
  | { type: "text"; text: string }
  | { type: "image"; mimeType: string; data: string; label?: string };

export const MIN_IMAGE_DIMENSION_PX = 64;
export const MAX_IMAGE_LONG_EDGE_PX = 1536;
export const DEFAULT_MAX_MINERU_IMAGES = 20;
export const MAX_SINGLE_IMAGE_BYTES = 3.5 * 1024 * 1024;
export const DEFAULT_JPEG_QUALITY = 0.85;
export const SUPPORTED_LLM_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

export function getConfiguredMineruMaxImages(): number {
  try {
    const value = getPref("mineruMaxImages");
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? Math.floor(value)
      : DEFAULT_MAX_MINERU_IMAGES;
  } catch {
    return DEFAULT_MAX_MINERU_IMAGES;
  }
}

export function inspectImageMetadata(
  bytes: Uint8Array,
  relativePath = "",
): { mimeType: string; width?: number; height?: number } {
  const b = bytes;
  const u16be = (i: number) => (b[i] << 8) | b[i + 1];
  const u16le = (i: number) => b[i] | (b[i + 1] << 8);
  const u24le = (i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);
  const u32be = (i: number) =>
    b[i] * 0x1000000 + (b[i + 1] << 16) + (b[i + 2] << 8) + b[i + 3];
  const i32le = (i: number) =>
    b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24);
  const str = (i: number, n: number) =>
    String.fromCharCode(...b.slice(i, i + n));
  if (
    b.length >= 24 &&
    b[0] === 137 &&
    str(1, 3) === "PNG" &&
    str(12, 4) === "IHDR"
  )
    return { mimeType: "image/png", width: u32be(16), height: u32be(20) };
  if (b.length >= 10 && (str(0, 6) === "GIF87a" || str(0, 6) === "GIF89a"))
    return { mimeType: "image/gif", width: u16le(6), height: u16le(8) };
  if (b.length >= 26 && b[0] === 0x42 && b[1] === 0x4d)
    return {
      mimeType: "image/bmp",
      width: Math.abs(i32le(18)),
      height: Math.abs(i32le(22)),
    };
  if (b.length >= 12 && str(0, 4) === "RIFF" && str(8, 4) === "WEBP") {
    const kind = str(12, 4);
    if (kind === "VP8X" && b.length >= 30)
      return {
        mimeType: "image/webp",
        width: u24le(24) + 1,
        height: u24le(27) + 1,
      };
    if (kind === "VP8L" && b.length >= 25 && b[20] === 0x2f)
      return {
        mimeType: "image/webp",
        width: 1 + (u16le(21) & 0x3fff),
        height: 1 + ((b[22] >> 6) | (b[23] << 2) | ((b[24] & 0x0f) << 10)),
      };
    if (
      kind === "VP8 " &&
      b.length >= 30 &&
      b[23] === 0x9d &&
      b[24] === 1 &&
      b[25] === 0x2a
    )
      return {
        mimeType: "image/webp",
        width: u16le(26) & 0x3fff,
        height: u16le(28) & 0x3fff,
      };
    return { mimeType: "image/webp" };
  }
  if (b.length >= 2 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 3 < b.length) {
      if (b[i] !== 0xff) {
        i++;
        continue;
      }
      const marker = b[i + 1];
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      const length = u16be(i + 2);
      if (length < 2 || i + 2 + length > b.length) break;
      if ([0xc0, 0xc1, 0xc2].includes(marker) && length >= 7)
        return {
          mimeType: "image/jpeg",
          height: u16be(i + 5),
          width: u16be(i + 7),
        };
      i += 2 + length;
    }
    return { mimeType: "image/jpeg" };
  }
  const extension = relativePath.toLowerCase().split(".").pop();
  return {
    mimeType:
      (
        {
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          gif: "image/gif",
          webp: "image/webp",
          bmp: "image/bmp",
        } as Record<string, string>
      )[extension || ""] || "application/octet-stream",
  };
}

type ImageResult = { bytes: Uint8Array; mimeType: string; resized?: boolean };
type CompressionResult = {
  bytes: Uint8Array;
  mimeType: string;
  resized: boolean;
  withinLimits: boolean;
  reason?: string;
};
type ResizeImage = (
  bytes: Uint8Array,
  mimeType: string,
  options: { maxLongEdgePx: number; quality: number; maxBytes: number },
) => Promise<ImageResult>;
export async function compressImageForLlm(
  bytes: Uint8Array,
  mimeType: string,
  options: { maxLongEdgePx?: number; resizeImage?: ResizeImage } = {},
): Promise<CompressionResult> {
  const maxLongEdgePx = options.maxLongEdgePx ?? MAX_IMAGE_LONG_EDGE_PX;
  const metadata = inspectImageMetadata(bytes);
  if (
    SUPPORTED_LLM_IMAGE_MIMES.has(mimeType) &&
    metadata.mimeType === mimeType &&
    metadata.width !== undefined &&
    metadata.height !== undefined &&
    metadata.width > 0 &&
    metadata.height > 0 &&
    Math.max(metadata.width, metadata.height) <= maxLongEdgePx &&
    bytes.length <= MAX_SINGLE_IMAGE_BYTES
  )
    return { bytes, mimeType, resized: false, withinLimits: true };
  const failed = (reason: string): CompressionResult => ({
    bytes,
    mimeType,
    resized: false,
    withinLimits: false,
    reason,
  });
  const validate = (result: ImageResult): CompressionResult => {
    const actual = inspectImageMetadata(result.bytes);
    const withinLimits =
      SUPPORTED_LLM_IMAGE_MIMES.has(result.mimeType) &&
      actual.mimeType === result.mimeType &&
      actual.width !== undefined &&
      actual.height !== undefined &&
      actual.width > 0 &&
      actual.height > 0 &&
      result.bytes.length <= MAX_SINGLE_IMAGE_BYTES &&
      Math.max(actual.width, actual.height) <= maxLongEdgePx;
    return {
      ...result,
      resized: result.resized ?? true,
      withinLimits,
      ...(withinLimits ? {} : { reason: "compressed image exceeds limits" }),
    };
  };
  try {
    if (options.resizeImage)
      return validate(
        await options.resizeImage(bytes, mimeType, {
          maxLongEdgePx,
          quality: DEFAULT_JPEG_QUALITY,
          maxBytes: MAX_SINGLE_IMAGE_BYTES,
        }),
      );
    const hostWindow =
      typeof Zotero !== "undefined" ? Zotero.getMainWindow?.() : undefined;
    const bitmapFactory =
      (
        globalThis as unknown as {
          createImageBitmap?: (blob: Blob) => Promise<ImageBitmap>;
        }
      ).createImageBitmap || hostWindow?.createImageBitmap?.bind(hostWindow);
    if (!bitmapFactory) return failed("image decoder unavailable");
    const bitmap = await bitmapFactory(
      new Blob([new Uint8Array(bytes)], { type: mimeType }),
    );
    try {
      const scale = Math.min(
        1,
        maxLongEdgePx / Math.max(bitmap.width, bitmap.height),
      );
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      let canvas: OffscreenCanvas | HTMLCanvasElement;
      if (typeof OffscreenCanvas !== "undefined")
        canvas = new OffscreenCanvas(width, height);
      else if (hostWindow?.document) {
        canvas = hostWindow.document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
      } else return failed("canvas unavailable");
      const context = canvas.getContext("2d") as
        OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
      if (!context) return failed("canvas context unavailable");
      context.drawImage(bitmap, 0, 0, width, height);
      let blob: Blob | null = null;
      for (let quality = DEFAULT_JPEG_QUALITY; quality >= 0.2; quality -= 0.1) {
        blob =
          typeof OffscreenCanvas !== "undefined" &&
          canvas instanceof OffscreenCanvas
            ? await canvas.convertToBlob({ type: "image/jpeg", quality })
            : await new Promise<Blob | null>((resolve) =>
                (canvas as HTMLCanvasElement).toBlob(
                  resolve,
                  "image/jpeg",
                  quality,
                ),
              );
        if (blob && blob.size <= MAX_SINGLE_IMAGE_BYTES) break;
      }
      if (!blob) return failed("image encoding failed");
      return validate({
        bytes: new Uint8Array(await blob.arrayBuffer()),
        mimeType: "image/jpeg",
        resized: true,
      });
    } finally {
      bitmap.close();
    }
  } catch {
    return failed("image compression failed");
  }
}

export type MineruMultimodalBuildResult = {
  parts: MineruContentPart[];
  textOnlyFallback: string;
  truncated: boolean;
  stats: {
    totalReferenced: number;
    includedImages: number;
    skippedTiny: number;
    skippedMissing: number;
    skippedOverLimit: number;
    skippedOversized: number;
    resizedImages: number;
  };
};
type BuildOptions = {
  includeImages?: boolean;
  maxImages?: number;
  minDimensionPx?: number;
  maxLongEdgePx?: number;
  maxTextChars?: number;
  compressImage?: (
    bytes: Uint8Array,
    mimeType: string,
    options: { maxLongEdgePx?: number },
  ) => Promise<CompressionResult>;
};
function normalizeAssetPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "");
}
function normalizeUrlPath(value: string): string {
  let path = value
    .trim()
    .replace(/^<|>$/g, "")
    .split(/[?#]/)[0]
    .replace(/\\/g, "/");
  try {
    path = decodeURIComponent(path);
  } catch {
    /* Keep malformed escapes literal. */
  }
  return normalizeAssetPath(path);
}
function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export function stripMineruImagesToText(
  parts: readonly MineruContentPart[],
): string {
  return parts
    .map((part) =>
      part.type === "text"
        ? part.text
        : `[图片未发送: ${part.label || "图片"}]`,
    )
    .join("");
}
export async function buildMineruMultimodalParts(
  markdown: string,
  assets: MineruMarkdownAsset[],
  options: BuildOptions = {},
): Promise<MineruMultimodalBuildResult> {
  const truncated = PDFExtractor.truncateTextWithMeta(
    PDFExtractor.cleanMarkdownText(markdown),
    options.maxTextChars,
  );
  const text = truncated.text;
  const stats = {
    totalReferenced: 0,
    includedImages: 0,
    skippedTiny: 0,
    skippedMissing: 0,
    skippedOverLimit: 0,
    skippedOversized: 0,
    resizedImages: 0,
  };
  if (options.includeImages === false)
    return {
      parts: [{ type: "text", text }],
      textOnlyFallback: text,
      truncated: truncated.truncated,
      stats,
    };
  const assetMap = new Map(
    assets.map((asset) => [normalizeAssetPath(asset.relativePath), asset]),
  );
  type Ref = {
    start: number;
    end: number;
    label: string;
    asset?: MineruMarkdownAsset;
    tiny?: boolean;
  };
  const refs: Ref[] = [];
  let offset = 0;
  let fence: string | undefined;
  for (const line of text.split(/(?<=\n)/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (
        marker[1][0] === fence[0] &&
        marker[1].length >= fence.length &&
        /^\s*$/.test(line.slice(marker[0].length))
      )
        fence = undefined;
      offset += line.length;
      continue;
    }
    if (!fence)
      for (const match of line.matchAll(/!\[([^\]]*)\]\(([^)]+)\)/g)) {
        const raw = match[2].trim().replace(/^<|>$/g, "");
        if (/^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(raw)) continue;
        const asset = assetMap.get(normalizeUrlPath(raw));
        const meta =
          asset && inspectImageMetadata(asset.data, asset.relativePath);
        const minimum = options.minDimensionPx ?? MIN_IMAGE_DIMENSION_PX;
        refs.push({
          start: offset + (match.index || 0),
          end: offset + (match.index || 0) + match[0].length,
          label: match[1] || raw,
          asset,
          tiny:
            !!meta &&
            ((meta.width !== undefined && meta.width < minimum) ||
              (meta.height !== undefined && meta.height < minimum)),
        });
      }
    offset += line.length;
  }
  stats.totalReferenced = refs.length;
  const candidates = refs.filter((ref) => ref.asset && !ref.tiny);
  const max = options.maxImages ?? getConfiguredMineruMaxImages();
  const selected = new Set<Ref>();
  if (max <= 0 || candidates.length <= max)
    candidates.forEach((ref) => selected.add(ref));
  else if (max === 1) selected.add(candidates[0]);
  else
    for (let i = 0; i < Math.floor(max); i++)
      selected.add(
        candidates[
          Math.round((i * (candidates.length - 1)) / (Math.floor(max) - 1))
        ],
      );
  const parts: MineruContentPart[] = [];
  const addText = (value: string) => {
    if (!value) return;
    const last = parts[parts.length - 1];
    if (last?.type === "text") last.text += value;
    else parts.push({ type: "text", text: value });
  };
  let cursor = 0;
  for (const ref of refs) {
    addText(text.slice(cursor, ref.start));
    cursor = ref.end;
    if (!ref.asset) {
      stats.skippedMissing++;
      addText(`[图片缺失: ${ref.label}]`);
    } else if (ref.tiny) {
      stats.skippedTiny++;
      addText(`[已忽略小图: ${ref.label}]`);
    } else if (!selected.has(ref)) {
      stats.skippedOverLimit++;
      addText(`[图片超出上限未发送: ${ref.label}]`);
    } else {
      const mimeType = inspectImageMetadata(
        ref.asset.data,
        ref.asset.relativePath,
      ).mimeType;
      const result = await (options.compressImage || compressImageForLlm)(
        ref.asset.data,
        mimeType,
        { maxLongEdgePx: options.maxLongEdgePx },
      );
      if (!result.withinLimits) {
        stats.skippedOversized++;
        addText(`[图片过大或压缩失败未发送: ${ref.label}]`);
        continue;
      }
      parts.push({
        type: "image",
        mimeType: result.mimeType,
        data: base64(result.bytes),
        label: ref.label,
      });
      stats.includedImages++;
      if (result.resized) stats.resizedImages++;
    }
  }
  addText(text.slice(cursor));
  return {
    parts,
    textOnlyFallback: stripMineruImagesToText(parts),
    truncated: truncated.truncated,
    stats,
  };
}
