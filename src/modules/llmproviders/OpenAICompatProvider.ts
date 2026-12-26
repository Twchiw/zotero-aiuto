import { SYSTEM_ROLE_PROMPT } from "../../utils/prompts";
import { ILlmProvider } from "./ILlmProvider";
import {
  formatConnectionTestSuccess,
  getConnectionTestInput,
} from "./shared/connectionTest";
import {
  providerMissingApiKey,
  providerMissingApiUrl,
  providerRequestFailed,
} from "./shared/localizedErrors";
import {
  deriveVersionedModelsUrl,
  parseModelListResponse,
  requestModelListJson,
} from "./shared/modelList";
import {
  compatibleChatParams,
  defaultCompatibleModel,
  formatChatResponseFormat,
  resolveSystemPrompt,
} from "./shared/generationParams";
import {
  buildFirstUserBlocks,
  hasImageBlocks,
  hasPdfBlocks,
  joinFirstUserBlocksAsText,
  type FirstUserBlock,
} from "./shared/multimodal";
import { getString } from "../../utils/locale";
import { throwIfAborted } from "./shared/requestAbort";
import { mergeRequestHeaders } from "./shared/requestHeaders";
import { requestLLMText } from "./shared/textTransport";
import type { LLMProviderResult } from "./types";
import {
  ConversationMessage,
  LLMModelInfo,
  LLMOptions,
  LLMProviderCapabilities,
  ProgressCb,
} from "./types";

/**
 * OpenAI 旧接口兼容 Provider（Chat Completions 格式）
 *
 * 使用 /v1/chat/completions 接口，适配第三方 API 服务商（例如 SiliconFlow 等）
 * 注意：如果使用 OpenAI 官方 API，请不要选择本接口，请改用 “OpenAI” 提供商（/v1/responses）。
 *
 * URL 要求：必须是完整的端点地址，例如：
 *   https://api.openai.com/v1/chat/completions
 * 不会在代码中自动追加路径。
 */
export class OpenAICompatProvider implements ILlmProvider {
  readonly id = "openai-compat"; // 供偏好使用的唯一标识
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
      "reasoningEffort",
      "responseFormat",
    ],
  };

  private ensureUrlAndKey(options: LLMOptions) {
    const rawApiUrl = (
      options.apiUrl || "https://api.openai.com/v1/chat/completions"
    ).trim();
    const apiUrl = this.normalizeChatCompletionsUrl(rawApiUrl);
    const apiKey = (options.apiKey || "").trim();
    if (!apiUrl) throw new Error(providerMissingApiUrl());
    if (!apiKey) throw new Error(providerMissingApiKey());
    return { apiUrl, apiKey };
  }

  private resolveModel(options: LLMOptions, apiUrl: string): string {
    const model = options.model?.trim() || defaultCompatibleModel(apiUrl);
    if (!model) throw new Error(getString("endpoint-model-empty"));
    return model;
  }

  private normalizeChatCompletionsUrl(apiUrl: string): string {
    const raw = apiUrl.trim().replace(/\/+$/, "");
    if (!raw) return raw;
    if (/\/(?:v\d+(?:beta)?\/)?chat\/completions$/i.test(raw)) return raw;
    if (/\/v\d+(?:beta)?$/i.test(raw)) return `${raw}/chat/completions`;
    if (/\/v\d+(?:beta)?\/.+$/i.test(raw)) {
      return raw.replace(/(\/v\d+(?:beta)?)(?:\/.*)?$/i, "$1/chat/completions");
    }
    return `${raw}/v1/chat/completions`;
  }

  private buildHeaders(apiKey: string, customHeaders?: Record<string, string>) {
    return mergeRequestHeaders(
      {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      customHeaders,
    );
  }

  private buildPdfFilePart(base64Content: string, filename = "document.pdf") {
    const normalized = base64Content
      .trim()
      .replace(/^data:application\/pdf;base64,/i, "");
    const safeFilename = filename.trim() || "document.pdf";

    return {
      type: "file",
      file: {
        filename: /\.pdf$/i.test(safeFilename)
          ? safeFilename
          : `${safeFilename}.pdf`,
        file_data: `data:application/pdf;base64,${normalized}`,
      },
    };
  }

  private encodeFirstUserContent(
    blocks: readonly FirstUserBlock[],
  ): string | Array<Record<string, unknown>> {
    if (!hasPdfBlocks(blocks) && !hasImageBlocks(blocks)) {
      return joinFirstUserBlocksAsText(blocks);
    }
    return blocks.map((block) => {
      if (block.type === "pdf") {
        return this.buildPdfFilePart(block.data, block.filename);
      }
      if (block.type === "image") {
        return {
          type: "image_url",
          image_url: {
            url: `data:${block.mimeType};base64,${block.data}`,
          },
        };
      }
      return { type: "text", text: block.text };
    });
  }

  async generateSummary(
    content: string,
    isBase64: boolean,
    prompt: string | undefined,
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    const { apiUrl, apiKey } = this.ensureUrlAndKey(options);
    const model = this.resolveModel(options, apiUrl);
    throwIfAborted(options.abortSignal);

    const blocks = buildFirstUserBlocks({
      pdfContent: content,
      isBase64,
      documentParts: options.documentParts,
      staticPrefixBlocks: options.staticPrefixBlocks,
      postDocumentPrefix: options.postDocumentPrefix,
      firstUserPrompt: isBase64 ? prompt || "请分析这个文档。" : prompt || "",
      pdfFilename: "paper.pdf",
    });

    // Chat Completions 的消息结构
    const messages: Array<{
      role: "system" | "user" | "assistant";
      content: any;
    }> = [
      {
        role: "system",
        content: resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT),
      },
      {
        role: "user",
        content: this.encodeFirstUserContent(blocks),
      },
    ];

    const basePayload: any = {
      model,
      messages,
      ...compatibleChatParams(model, options),
    };
    if (options.responseFormat) {
      basePayload.response_format = formatChatResponseFormat(
        options.responseFormat,
      );
    }

    return requestLLMText({
      protocol: "chat",
      provider: this.id,
      url: apiUrl,
      headers: this.buildHeaders(apiKey, options.customHeaders),
      payload: basePayload,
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
    const { apiUrl, apiKey } = this.ensureUrlAndKey(options);
    const model = this.resolveModel(options, apiUrl);

    const messages: Array<{
      role: "system" | "user" | "assistant";
      content: any;
    }> = [
      {
        role: "system",
        content: resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT),
      },
    ];

    if (conversation && conversation.length > 0) {
      let firstUserHandled = false;
      for (const msg of conversation) {
        let role: "system" | "user" | "assistant" = msg.role as any;
        if (role !== "system" && role !== "user" && role !== "assistant") {
          role = "user";
        }
        if (role === "user" && !firstUserHandled) {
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
          messages.push({
            role: "user",
            content: this.encodeFirstUserContent(blocks),
          });
        } else {
          messages.push({ role, content: msg.content });
        }
      }
    }

    const payload = {
      model,
      messages,
      stream: true,
      ...compatibleChatParams(model, options),
    } as any;
    if (options.responseFormat) {
      payload.response_format = formatChatResponseFormat(
        options.responseFormat,
      );
    }

    return requestLLMText({
      protocol: "chat",
      provider: this.id,
      url: apiUrl,
      headers: this.buildHeaders(apiKey, options.customHeaders),
      payload: payload,
      options,
      onProgress,
    });
  }

  async listModels(options: LLMOptions): Promise<LLMModelInfo[]> {
    const { apiUrl, apiKey } = this.ensureUrlAndKey(options);
    const url = deriveVersionedModelsUrl(
      apiUrl,
      "https://api.openai.com/v1/chat/completions",
    );
    const data = await requestModelListJson(
      url,
      this.buildHeaders(apiKey, options.customHeaders),
      options.requestTimeoutMs ?? 30000,
    );
    return parseModelListResponse(data);
  }

  async testConnection(options: LLMOptions): Promise<string> {
    const { apiUrl, apiKey } = this.ensureUrlAndKey(options);
    const model = this.resolveModel(options, apiUrl);
    const testInput = getConnectionTestInput(options);
    const userContent = testInput.isBase64
      ? [
          { type: "text", text: testInput.text },
          this.buildPdfFilePart(
            testInput.pdfBase64 || "",
            "connection-test.pdf",
          ),
        ]
      : testInput.text;

    const payload = {
      model,
      stream: false,
      messages: [
        { role: "system", content: SYSTEM_ROLE_PROMPT },
        {
          role: "user",
          content: userContent,
        },
      ],
      ...compatibleChatParams(model, options),
    } as any;
    const payloadStr = JSON.stringify(payload, null, 2);

    let response: any;
    const responseHeaders: Record<string, string> = {};
    try {
      response = await Zotero.HTTP.request("POST", apiUrl, {
        headers: this.buildHeaders(apiKey, options.customHeaders),
        body: JSON.stringify(payload),
        errorDelayMax: 0,
        responseType: "text", // 使用 text 以获取原始响应
        timeout: options.requestTimeoutMs ?? 30000,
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
      let errorMessage =
        error?.message || providerRequestFailed("OpenAI Compatible");
      let errorName = "NetworkError";
      try {
        if (responseBody) {
          const parsed =
            typeof responseBody === "string"
              ? JSON.parse(responseBody)
              : responseBody;
          const err = parsed?.error || parsed;
          errorName = err?.code || err?.type || "APIError";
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
        requestUrl: apiUrl,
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
      const content = json?.choices?.[0]?.message?.content || "";
      return formatConnectionTestSuccess({
        mode: testInput.mode,
        model,
        response: content,
        rawResponse,
      });
    }

    const { APITestError } = await import("./types");
    throw new APITestError(`HTTP ${status}`, {
      errorName: `HTTP_${status}`,
      errorMessage: `HTTP ${status}: ${response.statusText || providerRequestFailed("API")}`,
      statusCode: status,
      requestUrl: apiUrl,
      requestBody: payloadStr,
      responseHeaders,
      responseBody: rawResponse,
    });
  }
}

// 自注册
import { ProviderRegistry } from "./ProviderRegistry";
ProviderRegistry.register(new OpenAICompatProvider());

export default OpenAICompatProvider;
