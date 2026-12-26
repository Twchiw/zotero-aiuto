import type { LLMContentPart, LLMUsage } from "../types";

export const MAX_CACHE_BREAKPOINTS = 4;

export type FirstUserBlock =
  | {
      type: "text";
      text: string;
      cacheBreakpoint?: boolean;
      cacheRole?: "staticPrefix" | "document" | "postDocument" | "prompt";
    }
  | {
      type: "pdf";
      data: string;
      filename: string;
      cacheBreakpoint?: boolean;
      cacheRole?: "document";
    }
  | {
      type: "image";
      mimeType: string;
      data: string;
      label?: string;
      cacheBreakpoint?: boolean;
      cacheRole?: "document";
    };

export interface BuildFirstUserBlocksInput {
  pdfContent?: string;
  isBase64?: boolean;
  documentParts?: readonly LLMContentPart[];
  staticPrefixBlocks?: readonly string[];
  postDocumentPrefix?: string;
  firstUserPrompt?: string;
  pdfFilename?: string;
}

const DATA_URL_PREFIX_RE = /^data:[^;,]+;base64,/i;

function stripDataUrlPrefix(value: string): string {
  return value.trim().replace(DATA_URL_PREFIX_RE, "");
}

/**
 * 构建首条 user 消息的有序内容块序列。
 *
 * 严格遵循前缀缓存友好顺序：
 * 1. staticPrefixBlocks（每块带 cacheBreakpoint: true）
 * 2. 文档块（PDF 文件 / 多模态 <Paper> 图文 / 纯文本 <Paper>，末块带 cacheBreakpoint: true）
 * 3. postDocumentPrefix（非空时带 cacheBreakpoint: true）
 * 4. firstUserPrompt（动态指令，置于最末，不打断点）
 */
export function buildFirstUserBlocks(
  input: BuildFirstUserBlocksInput,
): FirstUserBlock[] {
  const blocks: FirstUserBlock[] = [];

  if (Array.isArray(input.staticPrefixBlocks)) {
    for (const raw of input.staticPrefixBlocks) {
      const trimmed = typeof raw === "string" ? raw.trim() : "";
      if (!trimmed) continue;
      blocks.push({
        type: "text",
        text: trimmed,
        cacheBreakpoint: true,
        cacheRole: "staticPrefix",
      });
    }
  }

  const pdfContent = input.pdfContent ?? "";
  if (input.isBase64 && pdfContent.trim()) {
    blocks.push({
      type: "pdf",
      data: stripDataUrlPrefix(pdfContent),
      filename: input.pdfFilename?.trim() || "paper.pdf",
      cacheBreakpoint: true,
      cacheRole: "document",
    });
  } else if (
    Array.isArray(input.documentParts) &&
    input.documentParts.length > 0
  ) {
    const validParts: FirstUserBlock[] = [];
    for (const part of input.documentParts) {
      if (!part) continue;
      if (part.type === "text") {
        if (typeof part.text === "string" && part.text.length > 0) {
          validParts.push({
            type: "text",
            text: part.text,
            cacheRole: "document",
          });
        }
      } else if (part.type === "image") {
        const data =
          typeof part.data === "string" ? stripDataUrlPrefix(part.data) : "";
        if (!data) continue;
        validParts.push({
          type: "image",
          mimeType: part.mimeType?.trim() || "image/png",
          data,
          ...(part.label?.trim() ? { label: part.label.trim() } : {}),
          cacheRole: "document",
        });
      }
    }
    if (validParts.length > 0) {
      blocks.push({
        type: "text",
        text: "<Paper>\n",
        cacheRole: "document",
      });
      blocks.push(...validParts);
      blocks.push({
        type: "text",
        text: "\n</Paper>",
        cacheBreakpoint: true,
        cacheRole: "document",
      });
    } else if (pdfContent.trim()) {
      blocks.push({
        type: "text",
        text: `<Paper>\n${pdfContent}\n</Paper>`,
        cacheBreakpoint: true,
        cacheRole: "document",
      });
    }
  } else if (pdfContent.trim()) {
    blocks.push({
      type: "text",
      text: `<Paper>\n${pdfContent}\n</Paper>`,
      cacheBreakpoint: true,
      cacheRole: "document",
    });
  }

  const postDoc =
    typeof input.postDocumentPrefix === "string"
      ? input.postDocumentPrefix.trim()
      : "";
  if (postDoc) {
    blocks.push({
      type: "text",
      text: postDoc,
      cacheBreakpoint: true,
      cacheRole: "postDocument",
    });
  }

  const firstUserPrompt = input.firstUserPrompt ?? "";
  if (firstUserPrompt) {
    blocks.push({
      type: "text",
      text: firstUserPrompt,
      cacheRole: "prompt",
    });
  }

  return blocks;
}

export function hasImageBlocks(blocks: readonly FirstUserBlock[]): boolean {
  return blocks.some((block) => block.type === "image");
}

export function hasPdfBlocks(blocks: readonly FirstUserBlock[]): boolean {
  return blocks.some((block) => block.type === "pdf");
}

export function hasImageParts(parts?: readonly LLMContentPart[]): boolean {
  return (
    Array.isArray(parts) &&
    parts.some(
      (part) =>
        part?.type === "image" &&
        typeof part.data === "string" &&
        Boolean(part.data.trim()),
    )
  );
}

/**
 * 将纯文本 FirstUserBlock 列表合并为单个字符串。
 * 在 `<Paper>\n` 与 `\n</Paper>` 边界避免插入多余空行。
 */
export function joinFirstUserBlocksAsText(
  blocks: readonly FirstUserBlock[],
): string {
  let out = "";
  let prevWasPaperOpen = false;
  for (const block of blocks) {
    if (block.type !== "text") continue;
    const text = block.text;
    if (!text) continue;
    if (!out) {
      out = text;
    } else if (prevWasPaperOpen || text === "\n</Paper>") {
      out += text;
    } else if (out.endsWith("\n") && text.startsWith("\n")) {
      out += text;
    } else {
      out += `\n\n${text}`;
    }
    prevWasPaperOpen = text === "<Paper>\n";
  }
  return out;
}

export function stripMultimodalImagesToText(
  parts: readonly LLMContentPart[],
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (part.type === "text") {
      if (part.text) chunks.push(part.text);
    } else if (part.type === "image") {
      const label = part.label?.trim() || "image";
      chunks.push(`[图片未发送: ${label}]`);
    }
  }
  return chunks.join("\n\n");
}

function readErrorHttpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const err = error as Record<string, unknown>;
  const diag = err.requestDiagnostics as Record<string, unknown> | undefined;
  const orig = err.originalError as Record<string, unknown> | undefined;
  const origDiag = orig?.requestDiagnostics as
    Record<string, unknown> | undefined;
  const details = err.details as Record<string, unknown> | undefined;
  const xmlhttp =
    (err.xmlhttp as Record<string, unknown> | undefined) ??
    (orig?.xmlhttp as Record<string, unknown> | undefined);

  for (const candidate of [
    diag?.httpStatus,
    origDiag?.httpStatus,
    err.status,
    details?.statusCode,
    xmlhttp?.status,
  ]) {
    if (typeof candidate === "number" && Number.isFinite(candidate)) {
      return candidate;
    }
  }
  const message =
    typeof err.message === "string"
      ? err.message
      : typeof orig?.message === "string"
        ? orig.message
        : "";
  const match = /\bHTTP\s+(\d{3})\b/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

function readErrorText(error: unknown): string {
  if (!error) return "";
  if (typeof error === "string") return error;
  if (typeof error !== "object") return String(error);
  const err = error as Record<string, unknown>;
  const orig = err.originalError as Record<string, unknown> | undefined;
  const details = err.details as Record<string, unknown> | undefined;
  const xmlhttp =
    (err.xmlhttp as Record<string, unknown> | undefined) ??
    (orig?.xmlhttp as Record<string, unknown> | undefined);
  return [
    err.message,
    orig?.message,
    details?.errorMessage,
    details?.responseBody,
    xmlhttp?.response,
    xmlhttp?.responseText,
  ]
    .filter((value): value is string => typeof value === "string" && !!value)
    .join(" ");
}

const DATA_URI_RE = /\bdata:image\/[a-z0-9.+-]+(?:;[^,\s"'`)]+)*,[^\s"'`)]*/gi;

const CONTEXT_LENGTH_ERROR_RE =
  /context[\s_-]?length|maximum\s+context|too\s+many\s+tokens|exceeds?\s+(?:the\s+)?(?:available\s+)?context|context[\s_-]?window/i;

const IMAGE_PAYLOAD_ERROR_RE =
  /\b(?:invalid\s+base64|base64\s+decode|corrupt(?:ed)?|malformed|cannot\s+decode|failed\s+to\s+decode|decode\s+(?:error|failed)|too\s+large|size\s+limit|file\s+size|payload\s+too\s+large|exceeds?\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:image|file|size|limit|pixel|dimension|resolution)|dimensions?\s+too\s+large)\b/i;

const IMAGE_FORMAT_ERROR_RE =
  /(?:\b(?:unsupported|invalid|not\s+supported|disallowed|unacceptable)\b[^\n.]{0,40}\b(?:image\s+)?(?:format|mime(?:\s+type)?|media\s+type|file\s+type|(?:file\s+)?extension)\b|\b(?:image\s+)?(?:format|mime(?:\s+type)?|media\s+type|file\s+type|(?:file\s+)?extension)\b[^\n.]{0,50}\b(?:is\s+)?(?:not\s+supported|unsupported|not\s+accepted|not\s+allowed|invalid)\b|\bunsupported\s+image\s+type\b|\bimage\s+type\b[^\n.]{0,50}\b(?:is\s+)?(?:not\s+supported|unsupported|not\s+accepted|not\s+allowed|invalid)\b|(?<!data:)\bimage\/[a-z0-9.+-]+\b|(?:^|[\s(:,'"`/])\.(?:jpe?g|png|webp|gif|bmp|tiff?|svg|heic|heif|avif|ico|jxl)\b|\b(?:jpe?g|png|webp|gif|bmp|tiff?|svg|heic|heif|avif|ico|jxl)\b|\binvalid\s+image\s+(?:format|type|data|url)\b|(?:不支持|不受支持|无效的?)\s*(?:的)?\s*(?:图片|图像)\s*(?:文件)?\s*(?:格式|类型|扩展名|后缀)|(?:图片|图像)\s*(?:文件)?\s*(?:格式|类型|扩展名|后缀)\s*(?:不支持|不受支持|无效))/i;

const VISION_UNSUPPORTED_PATTERNS: RegExp[] = [
  /\b(?:image_url|input_image|image|images|vision|multimodal)\b[^\n.]{0,60}\b(?:not\s+supported|unsupported|does\s+not\s+support|is\s+not\s+allowed|not\s+accepted|disabled|unavailable)\b/i,
  /\b(?:not\s+supported|unsupported|does\s+not\s+support|cannot\s+(?:read|process|accept|handle)|unrecognized|invalid\s+(?:content\s+)?type|unknown\s+variant)\b[^\n.]{0,60}\b(?:image_url|input_image|image|images|vision|multimodal)\b/i,
  /\b(?:not\s+(?:a\s+)?multimodal|text[\s-]*only\s+model)\b/i,
  /\bcontent\s+must\s+be\s+a\s+string\b/i,
  /\bexpected\s+(?:a\s+)?string\b.*\bcontent\b/i,
  /\bcontent\b.*\bexpected\s+(?:a\s+)?string\b/i,
  /\bno\s+endpoints?\s+found\s+that\s+support\s+image/i,
  /不支持\s*(?:图片|图像|视觉|多模态)/,
];

/**
 * 识别模型/网关返回的不支持图片/多模态输入错误。
 * AbortError、鉴权(401/403)、限流(429)、上下文超限、图片格式/MIME 限制、图片损坏或体积超限错误一律返回 false。
 */
export function isVisionUnsupportedError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object") {
    const name = (error as { name?: unknown }).name;
    const origName = (error as { originalError?: { name?: unknown } })
      .originalError?.name;
    if (
      name === "AbortError" ||
      name === "LLMRequestAbortError" ||
      origName === "AbortError" ||
      origName === "LLMRequestAbortError"
    ) {
      return false;
    }
  }

  const status = readErrorHttpStatus(error);
  if (
    status !== undefined &&
    status !== 400 &&
    status !== 404 &&
    status !== 422
  ) {
    return false;
  }

  const text = readErrorText(error);
  if (!text) return false;
  const textWithoutDataUris = text.replace(DATA_URI_RE, " [data-uri] ");
  if (
    CONTEXT_LENGTH_ERROR_RE.test(text) ||
    IMAGE_PAYLOAD_ERROR_RE.test(text) ||
    IMAGE_FORMAT_ERROR_RE.test(textWithoutDataUris)
  ) {
    return false;
  }

  return VISION_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(text));
}

export function computeCacheHitRate(usage?: LLMUsage): number | undefined {
  if (!usage) return undefined;
  const input = usage.inputTokens;
  const cached = usage.cachedInputTokens;
  if (
    typeof input !== "number" ||
    !Number.isFinite(input) ||
    input <= 0 ||
    typeof cached !== "number" ||
    !Number.isFinite(cached) ||
    cached < 0
  ) {
    return undefined;
  }
  const bounded = Math.min(cached, input);
  return Math.round((bounded / input) * 1000) / 10;
}

function sumOptionalMetric(a?: number, b?: number): number | undefined {
  const hasA = typeof a === "number" && Number.isFinite(a);
  const hasB = typeof b === "number" && Number.isFinite(b);
  if (!hasA && !hasB) return undefined;
  return (hasA ? a : 0) + (hasB ? b : 0);
}

export function mergeLlmUsage(
  a?: LLMUsage,
  b?: LLMUsage,
): LLMUsage | undefined {
  if (!a && !b) return undefined;
  const merged: LLMUsage = {};
  const inputTokens = sumOptionalMetric(a?.inputTokens, b?.inputTokens);
  const outputTokens = sumOptionalMetric(a?.outputTokens, b?.outputTokens);
  const totalTokens = sumOptionalMetric(a?.totalTokens, b?.totalTokens);
  const cachedInputTokens = sumOptionalMetric(
    a?.cachedInputTokens,
    b?.cachedInputTokens,
  );
  const cacheCreationInputTokens = sumOptionalMetric(
    a?.cacheCreationInputTokens,
    b?.cacheCreationInputTokens,
  );
  if (inputTokens !== undefined) merged.inputTokens = inputTokens;
  if (outputTokens !== undefined) merged.outputTokens = outputTokens;
  if (totalTokens !== undefined) merged.totalTokens = totalTokens;
  if (cachedInputTokens !== undefined)
    merged.cachedInputTokens = cachedInputTokens;
  if (cacheCreationInputTokens !== undefined)
    merged.cacheCreationInputTokens = cacheCreationInputTokens;
  return merged;
}

/**
 * 为 Anthropic / OpenRouter(Claude & Gemini) 规范化并注入最多 4 个 ephemeral 缓存断点。
 *
 * 优先级（从高到低）：
 * 1. 文档末块（无文档时为最后一个静态前缀块）
 * 2. 最后一条 assistant 消息
 * 3. postDocumentPrefix
 * 4. system
 * 5. 其余静态前缀块（从后向前填补剩余额度）
 */
export function applyEphemeralCacheBreakpoints(args: {
  systemBlock?: Record<string, unknown>;
  firstUserContent: Array<Record<string, unknown>>;
  firstUserBlocks: readonly FirstUserBlock[];
  messages: Array<{ role: string; content: unknown }>;
  maxBreakpoints?: number;
}): void {
  const limit = args.maxBreakpoints ?? MAX_CACHE_BREAKPOINTS;
  if (limit <= 0) return;

  const docBreakpoints: Array<Record<string, unknown>> = [];
  const staticPrefixBreakpoints: Array<Record<string, unknown>> = [];
  const postDocBreakpoints: Array<Record<string, unknown>> = [];

  for (let i = 0; i < args.firstUserBlocks.length; i++) {
    const block = args.firstUserBlocks[i];
    const encoded = args.firstUserContent[i];
    if (!block?.cacheBreakpoint || !encoded) continue;
    if (block.cacheRole === "document") {
      docBreakpoints.push(encoded);
    } else if (block.cacheRole === "staticPrefix") {
      staticPrefixBreakpoints.push(encoded);
    } else if (block.cacheRole === "postDocument") {
      postDocBreakpoints.push(encoded);
    }
  }

  let primaryTarget: Record<string, unknown> | undefined;
  const remainingStatic: Array<Record<string, unknown>> = [];
  if (docBreakpoints.length > 0) {
    primaryTarget = docBreakpoints[docBreakpoints.length - 1];
    remainingStatic.push(...staticPrefixBreakpoints.reverse());
  } else if (staticPrefixBreakpoints.length > 0) {
    primaryTarget = staticPrefixBreakpoints[staticPrefixBreakpoints.length - 1];
    remainingStatic.push(...staticPrefixBreakpoints.slice(0, -1).reverse());
  }

  let lastAssistantMessage: { role: string; content: unknown } | undefined;
  for (let i = args.messages.length - 1; i > 0; i--) {
    if (args.messages[i]?.role === "assistant") {
      lastAssistantMessage = args.messages[i];
      break;
    }
  }

  const orderedTargets: Array<() => void> = [];
  const addBlockTarget = (target: Record<string, unknown> | undefined) => {
    if (!target) return;
    orderedTargets.push(() => {
      target.cache_control = { type: "ephemeral" };
    });
  };

  addBlockTarget(primaryTarget);
  if (lastAssistantMessage) {
    orderedTargets.push(() => {
      if (typeof lastAssistantMessage!.content === "string") {
        lastAssistantMessage!.content = [
          { type: "text", text: lastAssistantMessage!.content },
        ];
      }
      if (
        Array.isArray(lastAssistantMessage!.content) &&
        lastAssistantMessage!.content.length > 0
      ) {
        const last =
          lastAssistantMessage!.content[
            lastAssistantMessage!.content.length - 1
          ];
        if (last && typeof last === "object") {
          (last as Record<string, unknown>).cache_control = {
            type: "ephemeral",
          };
        }
      }
    });
  }
  addBlockTarget(postDocBreakpoints[postDocBreakpoints.length - 1]);
  addBlockTarget(args.systemBlock);
  for (const staticTarget of remainingStatic) {
    addBlockTarget(staticTarget);
  }

  const count = Math.min(limit, orderedTargets.length);
  for (let i = 0; i < count; i++) {
    orderedTargets[i]();
  }
}

/**
 * 判断错误是否为端点不支持 structured output（response_format / json_schema / text.format / responseJsonSchema）。
 * 递归解包 cause / originalError / lastError，覆盖 LLMApiExhaustedError -> LLMApiCallError -> 底层错误链。
 * 中止错误始终返回 false。
 */
export function isStructuredOutputUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;

  const visited = new Set<unknown>();
  const queue: unknown[] = [error];
  const messages: string[] = [];
  let has400Or422 = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== "object" || visited.has(current)) {
      continue;
    }
    visited.add(current);

    const err = current as {
      name?: string;
      message?: string;
      status?: number;
      statusCode?: number;
      requestDiagnostics?: { httpStatus?: number };
      cause?: unknown;
      originalError?: unknown;
      lastError?: unknown;
    };

    if (err.name === "AbortError" || err.name === "LLMRequestAbortError") {
      return false;
    }
    if (typeof err.message === "string" && err.message) {
      messages.push(err.message);
    }

    const status =
      err.status ?? err.statusCode ?? err.requestDiagnostics?.httpStatus;
    if (status === 400 || status === 422) {
      has400Or422 = true;
    }

    if (err.cause && typeof err.cause === "object") queue.push(err.cause);
    if (err.originalError && typeof err.originalError === "object") {
      queue.push(err.originalError);
    }
    if (err.lastError && typeof err.lastError === "object") {
      queue.push(err.lastError);
    }
  }

  const message = messages.join(" ").toLowerCase();
  if (
    message.includes("aborted") ||
    message.includes("abort error") ||
    message.includes("cancelled")
  ) {
    return false;
  }

  if (/\b(?:400|422)\b/.test(message)) {
    has400Or422 = true;
  }

  const mentionsStructuredOutput =
    message.includes("response_format") ||
    message.includes("response format") ||
    message.includes("json_schema") ||
    message.includes("json schema") ||
    message.includes("responsejsonschema") ||
    message.includes("response_json_schema") ||
    message.includes("text.format") ||
    message.includes("structured output") ||
    message.includes("structured_output") ||
    message.includes("invalid schema for") ||
    (/\bformat\b/.test(message) && /\bschema\b/.test(message));

  if (mentionsStructuredOutput) {
    return true;
  }

  if (has400Or422) {
    if (/\bstructured\b/.test(message)) {
      return true;
    }
    const isGenericRequestValidation =
      /\brequest\s+schema\b/.test(message) ||
      /\bmessages\s*\[/.test(message) ||
      /\bmust\s+be\s+a\s+string\b/.test(message);
    return !isGenericRequestValidation && /\bschema\b/.test(message);
  }

  return false;
}

export const OPENROUTER_CACHE_CONTROL_MODEL_RE =
  /(?:^|\/)(?:anthropic|claude|google\/gemini)/i;
