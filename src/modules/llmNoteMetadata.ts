import { getString } from "../utils/locale";
import type { LLMResponse } from "./llmproviders/types";
import type { LLMTask } from "./llmService";

export interface LLMNoteMetadata {
  schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK";
  version: 1;
  blockId: string;
  task: LLMTask | "chat";
  endpointId?: string;
  providerId: string;
  providerName: string;
  modelId?: string;
  generatedAt: string;
  completion?: LLMResponse["completion"];
  finishReason?: string;
  maxOutputTokens?: number;
}

const BEGIN_PREFIX = "ZOTERO_AIUTO_LLM_BLOCK_BEGIN::v1::";
const META_PREFIX = "ZOTERO_AIUTO_LLM_META_B64URL::v1::";
const END_PREFIX = "ZOTERO_AIUTO_LLM_BLOCK_END::v1::";

function randomToken(): string {
  return Math.random().toString(36).slice(2, 12);
}

function makeBlockId(task: string): string {
  return `llm-${task}-${Date.now().toString(36)}-${randomToken()}`;
}

function htmlComment(value: string): string {
  return `<!-- ${value} -->`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatGeneratedAt(value: string): string {
  const generated = new Date(value);
  return Number.isNaN(generated.getTime()) ? value : generated.toLocaleString();
}

function joinLocalizedLabelValue(label: string, value: string): string {
  return label.endsWith("：") ? `${label}${value}` : `${label} ${value}`;
}

function displayProviderName(value?: string): string {
  const trimmed = value?.trim();
  return !trimmed || trimmed === "Unknown provider"
    ? getString("llm-metadata-unknown-provider")
    : trimmed;
}

function displayModelId(value?: string): string {
  const trimmed = value?.trim();
  return !trimmed || trimmed === "(unknown)" || trimmed === "unknown"
    ? getString("llm-metadata-unknown-model")
    : trimmed;
}

function renderVisibleMetadata(
  metadata: LLMNoteMetadata,
  encodedMetadata: string,
): string {
  const providerName = escapeHtml(displayProviderName(metadata.providerName));
  const modelId = escapeHtml(displayModelId(metadata.modelId));
  const generatedAt = escapeHtml(formatGeneratedAt(metadata.generatedAt));
  const generatedAtRaw = escapeHtml(metadata.generatedAt);
  const blockId = escapeHtml(metadata.blockId);
  const encoded = escapeHtml(encodedMetadata);
  return [
    `<p data-zotero-aiuto-llm-source="v1" data-zotero-aiuto-llm-block-id="${blockId}" data-zotero-aiuto-llm-meta="${encoded}" style="margin: 0 0 12px 0; padding: 6px 8px; border-left: 3px solid #59c0bc; background: #f4fbfb; color: #3d5f5d; font-size: 12px; line-height: 1.45;">`,
    `<strong>${getString("llm-metadata-source-label")}</strong>`,
    joinLocalizedLabelValue(
      getString("llm-metadata-provider-label"),
      providerName,
    ),
    ` · ${joinLocalizedLabelValue(getString("llm-metadata-model-label"), modelId)}`,
    ` · ${joinLocalizedLabelValue(getString("llm-metadata-generated-at-label"), `<span title="${generatedAtRaw}">${generatedAt}</span>`)}`,
    `</p>`,
  ].join("");
}

function insertVisibleMetadataAfterTitle(
  html: string,
  visibleMetadata: string,
): string {
  const headingMatch = html.match(
    /^((?:\s|<!--[\s\S]*?-->)*<(h[1-6])\b[^>]*>[\s\S]*?<\/\2>\s*)/i,
  );
  if (!headingMatch) {
    return `${visibleMetadata}\n${html}`;
  }
  return `${headingMatch[1]}\n${visibleMetadata}\n${html.slice(
    headingMatch[1].length,
  )}`;
}

function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...Array.from(chunk));
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

function hashString(input: string): string {
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export class LLMNoteMetadataService {
  static fromResponse(
    task: LLMTask | "chat",
    response?: LLMResponse | null,
  ): LLMNoteMetadata {
    return {
      schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK",
      version: 1,
      blockId: makeBlockId(task),
      task,
      endpointId: response?.endpointId,
      providerId: response?.providerId || "unknown",
      providerName:
        response?.providerName || response?.providerId || "Unknown provider",
      modelId: response?.model,
      generatedAt: response?.generatedAt || new Date().toISOString(),
      completion: response?.completion,
      finishReason: response?.finishReason,
      maxOutputTokens: response?.maxOutputTokens,
    };
  }

  static wrapHtml(html: string, metadata: LLMNoteMetadata): string {
    const blockId = metadata.blockId || makeBlockId(metadata.task);
    const normalized: LLMNoteMetadata = {
      ...metadata,
      blockId,
      schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK",
      version: 1,
    };
    const encoded = utf8ToBase64Url(JSON.stringify(normalized));
    const nonce = randomToken();
    const visibleHtml = insertVisibleMetadataAfterTitle(
      html,
      renderVisibleMetadata(normalized, encoded),
    );
    const checksum = hashString(`${blockId}\n${encoded}\n${visibleHtml}`);
    return [
      htmlComment(`${BEGIN_PREFIX}${blockId}::${nonce}`),
      htmlComment(`${META_PREFIX}${encoded}`),
      visibleHtml,
      htmlComment(`${END_PREFIX}${blockId}::${checksum}`),
    ].join("\n");
  }
}

export default LLMNoteMetadataService;
