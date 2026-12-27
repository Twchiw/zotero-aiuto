import { rewriteMineruImages } from "./mineruMarkdownImages";
import { PDFDocument } from "@cantoo/pdf-lib";
import type { MineruExtractedDocument } from "./mineruIntegration";
import { throwIfAborted } from "./llmproviders/shared/requestAbort";

export const MINERU_V4_MAX_PAGES_PER_FILE = 200;
export const MINERU_V4_SPLIT_TARGET_PAGES = 180;
export const MINERU_V4_MAX_BYTES_PER_FILE = 180 * 1024 * 1024;
export const MINERU_V4_SPLIT_TARGET_BYTES = 150 * 1024 * 1024;

export function planPdfPageRanges(pageCount: number, byteLength: number) {
  if (
    pageCount <= 1 ||
    (pageCount <= MINERU_V4_MAX_PAGES_PER_FILE &&
      byteLength <= MINERU_V4_MAX_BYTES_PER_FILE)
  ) {
    return [{ startPage: 1, endPage: pageCount }];
  }
  const count = Math.min(
    pageCount,
    Math.max(
      Math.ceil(pageCount / MINERU_V4_SPLIT_TARGET_PAGES),
      Math.ceil(byteLength / MINERU_V4_SPLIT_TARGET_BYTES),
    ),
  );
  const size = Math.floor(pageCount / count);
  const remainder = pageCount % count;
  let startPage = 1;
  return Array.from({ length: count }, (_, index) => {
    const endPage = startPage + size + (index < remainder ? 1 : 0) - 1;
    const range = { startPage, endPage };
    startPage = endPage + 1;
    return range;
  });
}

export async function splitPdfForMineru(
  fileData: Uint8Array,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);
  let pdf: PDFDocument;
  try {
    pdf = await PDFDocument.load(fileData, {
      password: "",
      updateMetadata: false,
    });
  } catch (error) {
    throwIfAborted(signal);
    ztoolkit.log(
      "[MineruIntegration] PDF inspection failed; uploading original",
      error,
    );
    return {
      chunks: [
        {
          index: 0,
          startPage: 1,
          endPage: 0,
          fileName: "document.pdf",
          data: fileData,
        },
      ],
      totalPages: 0,
      wasSplit: false,
    };
  }
  throwIfAborted(signal);
  const totalPages = pdf.getPageCount();
  const ranges = planPdfPageRanges(totalPages, fileData.byteLength);
  if (ranges.length === 1)
    return {
      chunks: [
        { index: 0, ...ranges[0], fileName: "document.pdf", data: fileData },
      ],
      totalPages,
      wasSplit: false,
    };
  const chunks = [];
  for (const [index, range] of ranges.entries()) {
    throwIfAborted(signal);
    try {
      const part = await PDFDocument.create();
      const pages = await part.copyPages(
        pdf,
        Array.from(
          { length: range.endPage - range.startPage + 1 },
          (_, i) => range.startPage - 1 + i,
        ),
      );
      pages.forEach((page) => part.addPage(page));
      const data = await part.save();
      throwIfAborted(signal);
      chunks.push({
        index,
        ...range,
        fileName: `part-${String(index + 1).padStart(3, "0")}.pdf`,
        data,
      });
    } catch (error) {
      throwIfAborted(signal);
      ztoolkit.log(
        `[MineruIntegration] PDF split failed for part ${index + 1}`,
        error,
      );
      throw Object.assign(
        error instanceof Error ? error : new Error(String(error)),
        { suppressMineruRetry: true },
      );
    }
  }
  return { chunks, totalPages, wasSplit: true };
}

function prefixPath(path: string, prefix: string) {
  return prefix + path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
}

export function mergeMineruChunkDocuments(
  docs: MineruExtractedDocument[],
): MineruExtractedDocument {
  if (docs.length === 1) return docs[0];
  const assets: MineruExtractedDocument["assets"] = [];
  const missingAssetPaths: string[] = [];
  const seen = new Set<string>();
  const markdown = docs
    .map((doc, index) => {
      const prefix = `part-${index + 1}/`;
      for (const asset of doc.assets) {
        const relativePath = prefixPath(asset.relativePath, prefix);
        if (!seen.has(relativePath)) {
          seen.add(relativePath);
          assets.push({ ...asset, relativePath });
        }
      }
      missingAssetPaths.push(
        ...(doc.missingAssetPaths ?? []).map((path) =>
          prefixPath(path, prefix),
        ),
      );
      return rewriteMineruImages(doc.markdown, (ref) => {
        const prefixed = prefixPath(ref.rawPath, prefix);
        return ref.angle ? `<${prefixed}>` : prefixed;
      }).trim();
    })
    .filter(Boolean)
    .join("\n\n");
  return {
    markdown,
    assets,
    ...(missingAssetPaths.length ? { missingAssetPaths } : {}),
  };
}
