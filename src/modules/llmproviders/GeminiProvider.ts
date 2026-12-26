import {
  geminiGenerationConfig,
  resolveSystemPrompt,
} from "./shared/generationParams";
import { getString } from "../../utils/locale";
import modelDefaults from "../../utils/modelDefaults.json";
import { SYSTEM_ROLE_PROMPT } from "../../utils/prompts";
import { ILlmProvider } from "./ILlmProvider";
import {
  connectionTestTokenLimit,
  formatConnectionTestSuccess,
  getConnectionTestInput,
} from "./shared/connectionTest";
import {
  providerMissingApiKey,
  providerMissingApiUrl,
  providerRequestFailed,
} from "./shared/localizedErrors";
import {
  deriveGeminiModelsUrl,
  parseModelListResponse,
  requestModelListJson,
} from "./shared/modelList";
import {
  buildFirstUserBlocks,
  hasImageBlocks,
  hasPdfBlocks,
  joinFirstUserBlocksAsText,
  type FirstUserBlock,
} from "./shared/multimodal";
import { throwIfAborted } from "./shared/requestAbort";
import { mergeRequestHeaders } from "./shared/requestHeaders";
import { requestLLMText, TextResponseParser } from "./shared/textTransport";
import type { LLMProviderResult } from "./types";
import {
  ConversationMessage,
  LLMModelInfo,
  LLMOptions,
  LLMProviderCapabilities,
  ProgressCb,
} from "./types";

export class GeminiProvider implements ILlmProvider {
  readonly id = "google"; // 同步现有 provider 识别：google/gemini
  readonly capabilities: LLMProviderCapabilities = {
    supportsText: true,
    supportsStreaming: true,
    supportsPdfBase64: true,
    supportsVision: true,
    supportsSystemPrompt: true,
    supportedParams: [
      "temperature",
      "topP",
      "maxTokens",
      "stream",
      "responseFormat",
    ],
  };

  private encodeFirstUserParts(
    blocks: readonly FirstUserBlock[],
  ): Array<Record<string, unknown>> {
    if (!hasPdfBlocks(blocks) && !hasImageBlocks(blocks)) {
      return [{ text: joinFirstUserBlocksAsText(blocks) }];
    }
    return blocks.map((block) => {
      if (block.type === "pdf") {
        return {
          inlineData: { mimeType: "application/pdf", data: block.data },
        };
      }
      if (block.type === "image") {
        return {
          inlineData: { mimeType: block.mimeType, data: block.data },
        };
      }
      return { text: block.text };
    });
  }

  async generateSummary(
    content: string,
    isBase64: boolean,
    prompt: string | undefined,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    const baseUrl = (
      options.apiUrl || "https://generativelanguage.googleapis.com"
    ).replace(/\/$/, "");
    const apiKey = (options.apiKey || "").trim();
    const model = options.model?.trim() || modelDefaults.geminiModel;
    if (!baseUrl) throw new Error(providerMissingApiUrl("Gemini"));
    if (!apiKey) throw new Error(providerMissingApiKey("Gemini"));
    throwIfAborted(options.abortSignal);

    const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    const blocks = buildFirstUserBlocks({
      pdfContent: content,
      isBase64,
      documentParts: options.documentParts,
      staticPrefixBlocks: options.staticPrefixBlocks,
      postDocumentPrefix: options.postDocumentPrefix,
      firstUserPrompt: prompt || "",
      pdfFilename: "paper.pdf",
    });
    const parts = this.encodeFirstUserParts(blocks);
    const payload = {
      generationConfig: geminiGenerationConfig(model, options),
      contents: [{ role: "user", parts }],
      systemInstruction: {
        parts: [{ text: resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT) }],
      },
    };

    return requestLLMText({
      protocol: "gemini",
      provider: this.id,
      url: endpoint,
      headers: mergeRequestHeaders(
        { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        options.customHeaders,
      ),
      payload,
      options,
      onProgress,
    });
  }

  async chat(
    pdfContent: string,
    isBase64: boolean,
    conversation: ConversationMessage[],
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    const baseUrl = (
      options.apiUrl || "https://generativelanguage.googleapis.com"
    ).replace(/\/$/, "");
    const apiKey = (options.apiKey || "").trim();
    const model = options.model?.trim() || modelDefaults.geminiModel;

    if (!baseUrl) throw new Error(providerMissingApiUrl("Gemini"));
    if (!apiKey) throw new Error(providerMissingApiKey("Gemini"));
    throwIfAborted(options.abortSignal);

    const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;

    const contents: any[] = [];
    if (conversation && conversation.length > 0) {
      let firstUserHandled = false;
      for (const msg of conversation) {
        if (msg.role === "user" && !firstUserHandled) {
          firstUserHandled = true;
          const blocks = buildFirstUserBlocks({
            pdfContent,
            isBase64,
            documentParts: options.documentParts,
            staticPrefixBlocks: options.staticPrefixBlocks,
            postDocumentPrefix: options.postDocumentPrefix,
            firstUserPrompt: msg.content,
            pdfFilename: "paper.pdf",
          });
          contents.push({
            role: "user",
            parts: this.encodeFirstUserParts(blocks),
          });
        } else {
          contents.push({
            role: msg.role === "user" ? "user" : "model",
            parts: [{ text: msg.content }],
          });
        }
      }
    }

    const payload = {
      generationConfig: geminiGenerationConfig(model, options),
      contents,
      systemInstruction: {
        parts: [{ text: resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT) }],
      },
    };

    return requestLLMText({
      protocol: "gemini",
      provider: this.id,
      url: endpoint,
      headers: mergeRequestHeaders(
        { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        options.customHeaders,
      ),
      payload,
      options,
      onProgress,
    });
  }

  async listModels(options: LLMOptions): Promise<LLMModelInfo[]> {
    const baseUrl = (
      options.apiUrl || "https://generativelanguage.googleapis.com"
    ).replace(/\/+$/, "");
    const apiKey = (options.apiKey || "").trim();
    if (!baseUrl) throw new Error(providerMissingApiUrl("Gemini"));
    if (!apiKey) throw new Error(providerMissingApiKey("Gemini"));

    const url = deriveGeminiModelsUrl(baseUrl);
    const data = await requestModelListJson(
      url,
      { "x-goog-api-key": apiKey },
      options.requestTimeoutMs ?? 30000,
      options.customHeaders,
    );
    return parseModelListResponse(data, { stripModelsPrefix: true });
  }

  async testConnection(options: LLMOptions): Promise<string> {
    const baseUrl = (
      options.apiUrl || "https://generativelanguage.googleapis.com"
    ).replace(/\/$/, "");
    const apiKey = (options.apiKey || "").trim();
    const model = options.model?.trim() || modelDefaults.geminiModel;
    if (!baseUrl) throw new Error(providerMissingApiUrl("Gemini"));
    if (!apiKey) throw new Error(providerMissingApiKey("Gemini"));

    const url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const testInput = getConnectionTestInput(options);
    const parts: any[] = [{ text: testInput.text }];
    if (testInput.isBase64) {
      parts.push({
        inlineData: {
          mimeType: "application/pdf",
          data: testInput.pdfBase64 || "",
        },
      });
    }
    const payload = {
      contents: [
        {
          role: "user",
          parts,
        },
      ],
      systemInstruction: { parts: [{ text: SYSTEM_ROLE_PROMPT }] },
      generationConfig: geminiGenerationConfig(model, {
        temperature: 0.1,
        topP: 1.0,
        maxTokens: options.maxTokens ?? connectionTestTokenLimit(model),
      }),
    };
    const payloadStr = JSON.stringify(payload, null, 2);

    let response: any;
    const responseHeaders: Record<string, string> = {};
    try {
      response = await Zotero.HTTP.request("POST", url, {
        headers: mergeRequestHeaders(
          {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          options.customHeaders,
        ),
        body: JSON.stringify(payload),
        errorDelayMax: 0,
        responseType: "text", // 使用 text 以获取原始响应
        timeout: 30000,
      });
      // 提取响应首部
      try {
        const headerStr = response.getAllResponseHeaders?.() || "";
        headerStr.split(/\r?\n/).forEach((line: string) => {
          const idx = line.indexOf(":");
          if (idx > 0) {
            responseHeaders[line.slice(0, idx).trim().toLowerCase()] = line
              .slice(idx + 1)
              .trim();
          }
        });
      } catch {
        /* ignore */
      }
    } catch (error: any) {
      // 提取响应首部
      try {
        const headerStr = error?.xmlhttp?.getAllResponseHeaders?.() || "";
        headerStr.split(/\r?\n/).forEach((line: string) => {
          const idx = line.indexOf(":");
          if (idx > 0) {
            responseHeaders[line.slice(0, idx).trim().toLowerCase()] = line
              .slice(idx + 1)
              .trim();
          }
        });
      } catch {
        /* ignore */
      }
      const status = error?.xmlhttp?.status;
      const responseBody =
        error?.xmlhttp?.response || error?.xmlhttp?.responseText || "";
      let errorMessage = error?.message || providerRequestFailed("Gemini");
      let errorName = "NetworkError";
      try {
        if (responseBody) {
          const parsed =
            typeof responseBody === "string"
              ? JSON.parse(responseBody)
              : responseBody;
          const err = parsed?.error || parsed;
          errorName = err?.code || err?.status || "APIError";
          errorMessage = err?.message || errorMessage;
        }
      } catch {
        /* ignore */
      }

      // 导入并抛出 APITestError
      const { APITestError } = await import("./types");
      throw new APITestError(errorMessage, {
        errorName,
        errorMessage,
        statusCode: status,
        requestUrl: url,
        requestBody: payloadStr,
        responseHeaders,
        responseBody:
          typeof responseBody === "string"
            ? responseBody
            : JSON.stringify(responseBody),
      });
    }

    const status = response.status;
    const rawResponse =
      typeof response.response === "string"
        ? response.response
        : JSON.stringify(response.response ?? {});
    const result =
      status === 200
        ? new TextResponseParser("gemini").finish(rawResponse)
        : undefined;
    if (result?.completion === "complete") {
      return formatConnectionTestSuccess({
        mode: testInput.mode,
        model,
        response: result.text,
        rawResponse,
      });
    }

    const errorMessage = result
      ? getString("provider-test-incomplete-response", {
          args: { reason: result.finishReason },
        })
      : `HTTP ${status}: ${response.statusText || providerRequestFailed("API")}`;
    const { APITestError } = await import("./types");
    throw new APITestError(errorMessage, {
      errorName: result?.finishReason ?? `HTTP_${status}`,
      errorMessage,
      statusCode: status,
      requestUrl: url,
      requestBody: payloadStr,
      responseHeaders,
      responseBody: rawResponse,
    });
  }
}

// 自注册
import { ProviderRegistry } from "./ProviderRegistry";
ProviderRegistry.register(new GeminiProvider());

export default GeminiProvider;
