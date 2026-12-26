import {
  formatChatResponseFormat,
  formatResponsesTextFormat,
  openAISamplingParams,
  resolveSystemPrompt,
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
  deriveVersionedModelsUrl,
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
import { parseOpenAIResponsesText } from "./shared/openaiResponses";
import { buildChatCompletionTokenLimit } from "./shared/outputTokens";
import { resolveOpenAIReasoningEffort } from "./shared/reasoning";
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

function getResponsesUrl(apiUrl: string): string {
  const base = apiUrl.replace(/\/+$/, "");
  if (/\/responses$/i.test(base)) return base;
  if (/\/v1(?:\/.*)?$/i.test(base))
    return base.replace(/\/v1(?:\/.*)?$/i, "/v1/responses");
  return `${base}/v1/responses`;
}

export class OpenAIProvider implements ILlmProvider {
  readonly id = "openai";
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

  async chat(
    pdfContent: string,
    isBase64: boolean,
    conversation: ConversationMessage[],
    options: LLMOptions,
    onProgress?: ProgressCb,
  ): Promise<LLMProviderResult> {
    const apiKey = (options.apiKey || "").trim();
    const apiUrl = (options.apiUrl || "").trim();
    const model = options.model?.trim() || modelDefaults.openaiApiModel;
    if (!apiUrl) throw new Error(providerMissingApiUrl());
    if (!apiKey) throw new Error(providerMissingApiKey());
    const responses = isBase64 || /\/responses\/?$/i.test(apiUrl);
    const messages: Array<Record<string, unknown>> = [
      {
        role: "developer",
        content: resolveSystemPrompt(options, SYSTEM_ROLE_PROMPT),
      },
    ];
    let firstUserHandled = false;
    conversation.forEach((message) => {
      if (message.role === "user" && !firstUserHandled) {
        firstUserHandled = true;
        const blocks = buildFirstUserBlocks({
          pdfContent,
          isBase64,
          documentParts: options.documentParts,
          staticPrefixBlocks: options.staticPrefixBlocks,
          postDocumentPrefix: options.postDocumentPrefix,
          firstUserPrompt: message.content,
          pdfFilename: "paper.pdf",
        });
        messages.push({
          role: "user",
          content: this.encodeFirstUserContent(blocks, responses),
        });
      } else {
        messages.push({ role: message.role, content: message.content });
      }
    });
    const payload: Record<string, unknown> = responses
      ? { model, input: messages }
      : { model, messages };
    if (!responses && options.stream !== false) {
      payload.stream_options = { include_usage: true };
    }
    if (options.enablePromptCache && options.promptCacheKey?.trim()) {
      payload.prompt_cache_key = options.promptCacheKey.trim();
    }
    Object.assign(payload, openAISamplingParams(model, options));
    if (options.maxTokens !== undefined) {
      if (responses) payload.max_output_tokens = options.maxTokens;
      else
        Object.assign(
          payload,
          buildChatCompletionTokenLimit(model, options.maxTokens),
        );
    }
    if (responses) this.applyResponsesReasoning(payload, model, options);
    else this.applyChatReasoning(payload, model, options);
    if (options.responseFormat) {
      if (responses) {
        payload.text = {
          format: formatResponsesTextFormat(options.responseFormat),
        };
      } else {
        payload.response_format = formatChatResponseFormat(
          options.responseFormat,
        );
      }
    }
    return requestLLMText({
      protocol: responses ? "responses" : "chat",
      provider: this.id,
      url: responses ? getResponsesUrl(apiUrl) : apiUrl,
      headers: mergeRequestHeaders(
        {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        options.customHeaders,
      ),
      payload,
      options,
      onProgress,
    });
  }

  async listModels(options: LLMOptions): Promise<LLMModelInfo[]> {
    const apiKey = (options.apiKey || "").trim();
    const apiUrl = (options.apiUrl || "https://api.openai.com/v1/responses")
      .trim()
      .replace(/\/+$/, "");
    if (!apiUrl) throw new Error(providerMissingApiUrl());
    if (!apiKey) throw new Error(providerMissingApiKey());

    const url = deriveVersionedModelsUrl(
      apiUrl,
      "https://api.openai.com/v1/responses",
    );
    const data = await requestModelListJson(
      url,
      { Authorization: `Bearer ${apiKey}` },
      options.requestTimeoutMs ?? 30000,
      options.customHeaders,
    );
    return parseModelListResponse(data);
  }

  async testConnection(options: LLMOptions): Promise<string> {
    const apiKey = (options.apiKey || "").trim();
    const apiUrl = (options.apiUrl || "").trim();
    const model = options.model?.trim() || modelDefaults.openaiApiModel;
    if (!apiUrl) throw new Error(providerMissingApiUrl());
    if (!apiKey) throw new Error(providerMissingApiKey());

    const responsesUrl = getResponsesUrl(apiUrl);
    const testInput = getConnectionTestInput(options);
    const userContent = testInput.isBase64
      ? [
          {
            type: "input_text",
            text: testInput.text,
          },
          {
            type: "input_file",
            filename: "connection-test.pdf",
            file_data: `data:application/pdf;base64,${testInput.pdfBase64 || ""}`,
          },
        ]
      : [
          {
            type: "input_text",
            text: testInput.text,
          },
        ];

    const payload = {
      model,
      input: [
        {
          role: "user",
          content: userContent,
        },
      ],
      max_output_tokens: options.maxTokens ?? connectionTestTokenLimit(model),
      stream: false,
    } as any;
    this.applyResponsesReasoning(payload, model, options);
    const payloadStr = JSON.stringify(payload, null, 2);

    let response: any;
    const responseHeaders: Record<string, string> = {};
    try {
      response = await Zotero.HTTP.request("POST", responsesUrl, {
        headers: mergeRequestHeaders(
          {
            "Content-Type": "application/json",
            Authorization: `Bearer ${apiKey}`,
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
      let errorMessage = error?.message || providerRequestFailed("OpenAI");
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
        requestUrl: responsesUrl,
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
      const content = parseOpenAIResponsesText(json);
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
      requestUrl: responsesUrl,
      requestBody: payloadStr,
      responseHeaders,
      responseBody: rawResponse,
    });
  }

  private encodeFirstUserContent(
    blocks: readonly FirstUserBlock[],
    responses: boolean,
  ): string | Array<Record<string, unknown>> {
    if (!hasPdfBlocks(blocks) && !hasImageBlocks(blocks)) {
      return joinFirstUserBlocksAsText(blocks);
    }
    if (responses) {
      return blocks.map((block) => {
        if (block.type === "pdf") {
          return {
            type: "input_file",
            filename: block.filename,
            file_data: `data:application/pdf;base64,${block.data}`,
          };
        }
        if (block.type === "image") {
          return {
            type: "input_image",
            image_url: `data:${block.mimeType};base64,${block.data}`,
          };
        }
        return { type: "input_text", text: block.text };
      });
    }
    return blocks.map((block) => {
      if (block.type === "pdf") {
        return {
          type: "file",
          file: {
            filename: block.filename,
            file_data: `data:application/pdf;base64,${block.data}`,
          },
        };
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

  private applyResponsesReasoning(
    payload: Record<string, unknown>,
    model: string,
    options: LLMOptions,
  ): void {
    const effort = resolveOpenAIReasoningEffort(model, options.reasoningEffort);
    if (effort) {
      payload.reasoning = { effort };
    }
  }

  private applyChatReasoning(
    payload: Record<string, unknown>,
    model: string,
    options: LLMOptions,
  ): void {
    const effort = resolveOpenAIReasoningEffort(model, options.reasoningEffort);
    if (effort) {
      payload.reasoning_effort = effort;
    }
  }
}

// 自注册
import { ProviderRegistry } from "./ProviderRegistry";
ProviderRegistry.register(new OpenAIProvider());

export default OpenAIProvider;
