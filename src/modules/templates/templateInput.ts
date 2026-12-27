import { getString } from "../../utils/locale";
import { getPref } from "../../utils/prefs";
import {
  ContentExtractor,
  type AnalyzableTextSource,
  type ResolvedAnalyzableContent,
} from "../contentExtractor";
import type { LLMPdfProcessMode } from "../llmEndpointManager";
import { throwIfAborted } from "../llmproviders/shared/requestAbort";
import type { LLMAbortSignal } from "../llmproviders/types";
import type { LLMContentInput } from "../llmService";
import {
  buildMineruMultimodalParts,
  type MineruMultimodalBuildResult,
} from "../mineruImageProcessor";
import type { MineruMarkdownAsset } from "../mineruMarkdownSaver";
import { PDFExtractor } from "../pdfExtractor";

export interface LoadedAttachmentPayload {
  content: string;
  isBase64: boolean;
  textSource?: AnalyzableTextSource;
  assets?: MineruMarkdownAsset[];
  missingAssetPaths?: string[];
  pdfMode: LLMPdfProcessMode;
  includeImages: boolean;
  maxTextChars: number;
  maxImages: number;
  multimodalResult?: MineruMultimodalBuildResult;
  contentInput: LLMContentInput;
  warnings: string[];
}

export function isLoadedAttachmentPayload(
  value: unknown,
): value is LoadedAttachmentPayload {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<LoadedAttachmentPayload>;
  return (
    typeof candidate.content === "string" &&
    typeof candidate.isBase64 === "boolean" &&
    typeof candidate.pdfMode === "string" &&
    typeof candidate.includeImages === "boolean" &&
    Boolean(candidate.contentInput)
  );
}

export function isResolvedRawAttachment(
  value: unknown,
): value is ResolvedAnalyzableContent {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<ResolvedAnalyzableContent>;
  return (
    typeof candidate.content === "string" &&
    typeof candidate.isBase64 === "boolean" &&
    typeof candidate.kind === "string"
  );
}

export async function extractRawAttachmentContent(
  item: Zotero.Item,
  abortSignal?: LLMAbortSignal,
  pdfModeOverride?: LLMPdfProcessMode,
  onProgress?: import("../pdfExtractor").PdfExtractionProgressCallback,
): Promise<ResolvedAnalyzableContent> {
  throwIfAborted(abortSignal);
  const enableSizeLimit = getPref("enablePdfSizeLimit");
  if (enableSizeLimit && (await PDFExtractor.hasPDFAttachment(item))) {
    const maxPdfSizeMB = parseFloat(String(getPref("maxPdfSizeMB") || "50"));
    const fileSizeMB = await PDFExtractor.getPdfFileSize(item);
    if (fileSizeMB > maxPdfSizeMB) {
      throw new Error(
        getString("note-generator-error-pdf-too-large", {
          args: { size: fileSizeMB.toFixed(1), max: maxPdfSizeMB },
        }),
      );
    }
  }

  const pdfMode: LLMPdfProcessMode = pdfModeOverride || "mineru";
  const preferBase64 = pdfMode === "base64";
  return ContentExtractor.extractAnalyzableContentFromItem(
    item,
    preferBase64,
    pdfMode,
    onProgress,
    { abortSignal },
  );
}

export async function buildLoadedAttachmentPayload(
  extracted: ResolvedAnalyzableContent,
  pdfMode: LLMPdfProcessMode,
  includeImages: boolean,
  maxTextChars: number,
  maxImages: number,
): Promise<LoadedAttachmentPayload> {
  const warnings: string[] = [];
  let effectiveContent = extracted.content;
  let multimodalResult: MineruMultimodalBuildResult | undefined;
  let contentInput: LLMContentInput;

  if (extracted.textSource === "mineru-markdown" && !extracted.isBase64) {
    const cleanedMarkdown = PDFExtractor.cleanMarkdownText(extracted.content);
    const truncatedMeta = PDFExtractor.truncateTextWithMeta(
      cleanedMarkdown,
      maxTextChars,
    );
    effectiveContent = truncatedMeta.text;
    multimodalResult = await buildMineruMultimodalParts(
      effectiveContent,
      extracted.assets || [],
      { includeImages, maxTextChars: 0, maxImages },
    );
    const hasImages =
      includeImages &&
      multimodalResult.parts.some((part) => part.type === "image");
    contentInput = hasImages
      ? {
          kind: "multimodal",
          parts: multimodalResult.parts,
          fallbackText: multimodalResult.textOnlyFallback,
        }
      : {
          kind: "inline",
          content: multimodalResult.textOnlyFallback,
          isBase64: false,
          preserveFormatting: true,
        };
    if (truncatedMeta.truncated) {
      warnings.push(
        getString("llm-warning-text-truncated", {
          args: {
            original: truncatedMeta.originalLength,
            truncated: truncatedMeta.truncatedLength,
          },
        }),
      );
    }
    if (multimodalResult.stats.skippedOversized > 0) {
      warnings.push(
        getString("mineru-warning-oversized-images-skipped", {
          args: { count: multimodalResult.stats.skippedOversized },
        }),
      );
    }
  } else {
    contentInput = {
      kind: "inline",
      content: extracted.content,
      isBase64: extracted.isBase64,
    };
  }

  return {
    content: effectiveContent,
    isBase64: extracted.isBase64,
    textSource: extracted.textSource,
    assets: extracted.assets,
    missingAssetPaths: extracted.missingAssetPaths,
    pdfMode,
    includeImages,
    maxTextChars,
    maxImages,
    multimodalResult,
    contentInput,
    warnings,
  };
}

export function buildContentInput(
  attachment: LoadedAttachmentPayload | null,
): LLMContentInput {
  if (attachment) {
    return attachment.contentInput;
  }
  return {
    kind: "text",
    text: "",
  };
}
