import {
  resolveSystemPrompt,
  shouldOmitAnthropicTemperature,
} from "./shared/generationParams";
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
  deriveAnthropicModelsUrl,
  parseModelListResponse,
  requestModelListJson,
} from "./shared/modelList";
import {
  applyEphemeralCacheBreakpoints,
  buildFirstUserBlocks,
  type FirstUserBlock,
} from "./shared/multimodal";
import { getAnthropicMaxTokens } from "./shared/outputTokens";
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

export { shouldOmitAnthropicTemperature } from "./shared/generationParams";

export {
  DEFAULT_ANTHROPIC_MAX_TOKENS,
  resolveAnthropicMaxTokens,
} from "./shared/outputTokens";

function buildAnthropicTemperatureParam(
  model: string,
  options: LLMOptions,
): { temperature?: number } {
  if (options.temperature === undefined) return {};
  if (shouldOmitAnthropicTemperature(model)) return {};
  return { temperature: options.temperature };
}

export class AnthropicProvider implements ILlmProvider {
  readonly id = "anthropic";
  readonly capabilities: LLMProviderCapabilities = {
    supportsText: true,
    supportsStreaming: true,
    supportsPdfBase64: true,
    supportsVision: true,
    supportsSystemPrompt: true,
    supportedParams: ["temperature", "maxTokens", "stream"],
  };

  async generateSummary(
    content: string,
    isBase64: boolean,
    prompt: string | undefined,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    return this.chat(
      content,
      isBase64,
      [{ role: "user", content: prompt || "" }],
      options,
      onProgress,
    );
  }

  private encodeFirstUserBlocks(
    blocks: readonly FirstUserBlock[],
  ): Array<Record<string, unknown>> {
    return blocks.map((block) => {
      if (block.type === "pdf") {
        return {
          type: "document",
          source: {
            type: "base64",
            media_type: "application/pdf",
            data: block.data,
          },
        };
      }
      if (block.type === "image") {
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: block.mimeType,
            data: block.data,
          },
        };
      }
      return { type: "text", text: block.text };
    });
  }

  async chat(
    pdfContent: string,
    isBase64: boolean,
    conversation: ConversationMessage[],
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    const baseUrl = (options.apiUrl || "https://api.anthropic.com").replace(
      /\/$/,
      "",
    );
    const apiKey = (options.apiKey || "").trim();
    const model = options.model?.trim() || modelDefaults.anthropicModel;
    const maxTokens = await getAnthropicMaxTokens(options);

    if (!baseUrl) throw new Error(providerMissingApiUrl("Anthropic"));
    if (!apiKey) throw new Error(providerMissingApiKey("Anthropic"));
    throwIfAborted(options.abortSignal);

    const endpoint = `${baseUrl}/v1/messages`;
    const systemPrompt = resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT);

    const messages: Array<{ role: "user" | "assistant"; content: any }> = [];
    let firstUserBlocks: FirstUserBlock[] = [];
    let firstUserContent: Array<Record<string, unknown>> = [];
    let firstUserHandled = false;

    if (conversation && conversation.length > 0) {
      for (const msg of conversation) {
        if (msg.role === "user" && !firstUserHandled) {
          firstUserHandled = true;
          firstUserBlocks = buildFirstUserBlocks({
            pdfContent,
            isBase64,
            documentParts: options.documentParts,
            staticPrefixBlocks: options.staticPrefixBlocks,
            postDocumentPrefix: options.postDocumentPrefix,
            firstUserPrompt: msg.content,
            pdfFilename: "paper.pdf",
          });
          firstUserContent = this.encodeFirstUserBlocks(firstUserBlocks);
          messages.push({
            role: "user",
            content: firstUserContent,
          });
        } else {
          messages.push({
            role: msg.role === "user" ? "user" : "assistant",
            content: msg.content,
          });
        }
      }
    }

    let systemField: string | Array<Record<string, unknown>> = systemPrompt;
    if (options.enablePromptCache) {
      const systemBlock: Record<string, unknown> = {
        type: "text",
        text: systemPrompt,
      };
      systemField = [systemBlock];
      applyEphemeralCacheBreakpoints({
        systemBlock,
        firstUserContent,
        firstUserBlocks,
        messages,
      });
    }

    const payload: Record<string, unknown> = {
      model,
      max_tokens: maxTokens,
      ...buildAnthropicTemperatureParam(model, options),
      system: systemField,
      messages,
      stream: true,
    };

    return requestLLMText({
      protocol: "anthropic",
      provider: this.id,
      url: endpoint,
      headers: mergeRequestHeaders(
        {
          "Content-Type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        options.customHeaders,
      ),
      payload: payload,
      options,
      onProgress,
    });
  }

  async listModels(options: LLMOptions): Promise<LLMModelInfo[]> {
    const baseUrl = (options.apiUrl || "https://api.anthropic.com").replace(
      /\/+$/,
      "",
    );
    const apiKey = (options.apiKey || "").trim();
    if (!baseUrl) throw new Error(providerMissingApiUrl("Anthropic"));
    if (!apiKey) throw new Error(providerMissingApiKey("Anthropic"));

    const url = deriveAnthropicModelsUrl(baseUrl);
    const data = await requestModelListJson(
      url,
      {
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      options.requestTimeoutMs ?? 30000,
      options.customHeaders,
    );
    return parseModelListResponse(data);
  }

  async testConnection(options: LLMOptions): Promise<string> {
    const baseUrl = (options.apiUrl || "https://api.anthropic.com").replace(
      /\/$/,
      "",
    );
    const apiKey = (options.apiKey || "").trim();
    const model = options.model?.trim() || modelDefaults.anthropicModel;
    if (!baseUrl) throw new Error(providerMissingApiUrl("Anthropic"));
    if (!apiKey) throw new Error(providerMissingApiKey("Anthropic"));

    const url = `${baseUrl}/v1/messages`;
    const testInput = getConnectionTestInput(options);
    const userContent = testInput.isBase64
      ? [
          { type: "text", text: testInput.text },
          {
            type: "document",
            source: {
              type: "base64",
              media_type: "application/pdf",
              data: testInput.pdfBase64 || "",
            },
          },
        ]
      : testInput.text;
    const payload = {
      model,
      max_tokens: options.maxTokens ?? connectionTestTokenLimit(model),
      system: SYSTEM_ROLE_PROMPT,
      messages: [
        {
          role: "user",
          content: userContent,
        },
      ],
    } as any;
    const payloadStr = JSON.stringify(payload, null, 2);

    let response: any;
    const responseHeaders: Record<string, string> = {};
    try {
      response = await Zotero.HTTP.request("POST", url, {
        headers: mergeRequestHeaders(
          {
            "Content-Type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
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
      let errorMessage = error?.message || providerRequestFailed("Anthropic");
      let errorName = "NetworkError";
      try {
        if (responseBody) {
          const parsed =
            typeof responseBody === "string"
              ? JSON.parse(responseBody)
              : responseBody;
          const err = parsed?.error || parsed;
          errorName = err?.type || err?.code || "APIError";
          errorMessage = err?.message || errorMessage;
        }
      } catch {
        /* ignore */
      }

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
    const rawResponse = response.response || "";

    if (status === 200) {
      const json =
        typeof rawResponse === "string" ? JSON.parse(rawResponse) : rawResponse;
      const { text } = new TextResponseParser("anthropic").finish(
        JSON.stringify(json),
      );
      return formatConnectionTestSuccess({
        mode: testInput.mode,
        model,
        response: text,
        rawResponse,
      });
    }

    const { APITestError } = await import("./types");
    throw new APITestError(`HTTP ${status}`, {
      errorName: `HTTP_${status}`,
      errorMessage: `HTTP ${status}: ${response.statusText || providerRequestFailed("API")}`,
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
ProviderRegistry.register(new AnthropicProvider());

export default AnthropicProvider;
