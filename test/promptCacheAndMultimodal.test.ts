import { expect } from "chai";
import { config } from "../package.json";
import {
  LLMEndpointManager,
  type LLMEndpoint,
} from "../src/modules/llmEndpointManager";
import { LLMService } from "../src/modules/llmService";
import { AnthropicProvider } from "../src/modules/llmproviders/AnthropicProvider";
import { GeminiProvider } from "../src/modules/llmproviders/GeminiProvider";
import { OllamaProvider } from "../src/modules/llmproviders/OllamaProvider";
import { OpenAICompatProvider } from "../src/modules/llmproviders/OpenAICompatProvider";
import { OpenAIProvider } from "../src/modules/llmproviders/OpenAIProvider";
import { OpenRouterProvider } from "../src/modules/llmproviders/OpenRouterProvider";
import { VolcanoArkProvider } from "../src/modules/llmproviders/VolcanoArkProvider";
import {
  buildFirstUserBlocks,
  computeCacheHitRate,
  hasImageParts,
  isStructuredOutputUnsupportedError,
  isVisionUnsupportedError,
  mergeLlmUsage,
  stripMultimodalImagesToText,
} from "../src/modules/llmproviders/shared/multimodal";
import { TextResponseParser } from "../src/modules/llmproviders/shared/textTransport";
import type {
  LLMContentPart,
  LLMOptions,
} from "../src/modules/llmproviders/types";
import {
  mergeSystemPromptWithOutputLanguage,
  resolveOutputLanguageDirective,
} from "../src/utils/outputLanguage";
import {
  DEFAULT_SYSTEM_ROLE_PROMPT,
  SYSTEM_ROLE_PROMPT,
  buildUserMessage,
  getGlobalSystemPrompt,
} from "../src/utils/prompts";

const globals = globalThis as unknown as Record<string, unknown>;

const sampleParts: LLMContentPart[] = [
  { type: "text", text: "Section 1: Overview" },
  {
    type: "image",
    mimeType: "image/png",
    data: "iVBORw0KGgo=",
    label: "Fig. 1 Architecture",
  },
  { type: "text", text: "Figure 1 shows the architecture." },
];

function countCacheControl(node: unknown): number {
  if (!node || typeof node !== "object") return 0;
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countCacheControl(item), 0);
  }
  const obj = node as Record<string, unknown>;
  let total = obj.cache_control ? 1 : 0;
  for (const value of Object.values(obj)) {
    total += countCacheControl(value);
  }
  return total;
}

describe("Prompt caching, system prompts, output language prefix, and multimodal", function () {
  const originals = new Map<string, unknown>();
  let prefs: Map<string, unknown>;
  let requests: Array<{ url: string; payload: Record<string, unknown> }>;
  let mockHandler: (
    url: string,
    payload: Record<string, unknown>,
    index: number,
  ) => Promise<{
    status: number;
    response: string;
    getAllResponseHeaders?: () => string;
  }>;

  beforeEach(function () {
    for (const key of ["Zotero", "addon", "ztoolkit"]) {
      originals.set(key, globals[key]);
    }
    prefs = new Map();
    requests = [];
    LLMService.clearVisionFallbackCache();
    globals.addon = { data: {} };
    globals.ztoolkit = { log() {} };
    mockHandler = async (url, payload) => {
      if (url.includes(":streamGenerateContent")) {
        return {
          status: 200,
          response: `data: ${JSON.stringify({
            candidates: [
              { finishReason: "STOP", content: { parts: [{ text: "ok" }] } },
            ],
          })}\n\n`,
        };
      }
      if (url.includes("/v1/messages")) {
        return {
          status: 200,
          response: [
            `data: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_1",
                usage: { input_tokens: 100, cache_read_input_tokens: 50 },
              },
            })}`,
            `data: ${JSON.stringify({
              type: "content_block_delta",
              delta: { type: "text_delta", text: "ok" },
            })}`,
            `data: ${JSON.stringify({
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 10 },
            })}`,
            `data: ${JSON.stringify({ type: "message_stop" })}`,
            "",
          ].join("\n\n"),
        };
      }
      if (url.includes("/responses")) {
        return {
          status: 200,
          response: payload.stream
            ? [
                `data: ${JSON.stringify({ type: "response.output_text.delta", delta: "ok" })}`,
                `data: ${JSON.stringify({
                  type: "response.completed",
                  response: { status: "completed" },
                })}`,
                "",
              ].join("\n\n")
            : JSON.stringify({
                status: "completed",
                output: [
                  {
                    type: "message",
                    content: [{ type: "output_text", text: "ok" }],
                  },
                ],
              }),
        };
      }
      if (url.includes("/api/chat")) {
        return {
          status: 200,
          response: JSON.stringify({
            message: { content: "ok" },
            done: true,
            done_reason: "stop",
          }),
        };
      }
      return {
        status: 200,
        response: payload.stream
          ? `data: ${JSON.stringify({
              choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
            })}\n\ndata: [DONE]\n\n`
          : JSON.stringify({
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            }),
      };
    };

    globals.Zotero = {
      locale: "zh-CN",
      Prefs: {
        get: (k: string) => prefs.get(k),
        set: (k: string, v: unknown) => prefs.set(k, v),
        clear: (k: string) => prefs.delete(k),
      },
      HTTP: {
        request: async (
          _method: string,
          url: string,
          req: { body?: string },
        ) => {
          const payload = JSON.parse(req.body || "{}") as Record<
            string,
            unknown
          >;
          requests.push({ url, payload });
          const res = await mockHandler(url, payload, requests.length - 1);
          return {
            getAllResponseHeaders: () => "content-type: application/json",
            ...res,
          };
        },
      },
    };
  });

  afterEach(function () {
    LLMService.clearVisionFallbackCache();
    for (const [key, value] of originals) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
    originals.clear();
  });

  describe("prompts & output language helpers", function () {
    it("places <Paper> before prompt in buildUserMessage", function () {
      expect(buildUserMessage("Summarize now", "Paper body")).to.equal(
        "<Paper>\nPaper body\n</Paper>\n\nSummarize now",
      );
      expect(buildUserMessage("", "Paper body")).to.equal(
        "<Paper>\nPaper body\n</Paper>",
      );
      expect(buildUserMessage("Only task", "   ")).to.equal("Only task");
    });

    it("returns custom globalSystemPrompt or falls back to default", function () {
      expect(SYSTEM_ROLE_PROMPT).to.equal(DEFAULT_SYSTEM_ROLE_PROMPT);
      expect(DEFAULT_SYSTEM_ROLE_PROMPT).to.include("忠实原文");
      expect(DEFAULT_SYSTEM_ROLE_PROMPT).to.include("图文联合解读");
      expect(DEFAULT_SYSTEM_ROLE_PROMPT).to.include("$...$");
      expect(getGlobalSystemPrompt()).to.equal(DEFAULT_SYSTEM_ROLE_PROMPT);
      prefs.set(
        `${config.prefsPrefix}.globalSystemPrompt`,
        "  自定义系统提示词  ",
      );
      expect(getGlobalSystemPrompt()).to.equal("自定义系统提示词");
      prefs.set(`${config.prefsPrefix}.globalSystemPrompt`, "   ");
      expect(getGlobalSystemPrompt()).to.equal(DEFAULT_SYSTEM_ROLE_PROMPT);
    });

    it("merges output language into system prompt idempotently and respects skip", function () {
      expect(resolveOutputLanguageDirective({ language: "" })).to.equal("");
      expect(
        resolveOutputLanguageDirective({
          language: "English",
          skipOutputLanguage: true,
        }),
      ).to.equal("");
      const once = mergeSystemPromptWithOutputLanguage("Base system", {
        language: "English",
      });
      expect(once).to.include("Base system");
      expect(once).to.include("<output-language>");
      expect(
        mergeSystemPromptWithOutputLanguage(once, { language: "English" }),
      ).to.equal(once);
      expect(
        mergeSystemPromptWithOutputLanguage("Base system", {
          language: "English",
          skipOutputLanguage: true,
        }),
      ).to.equal("Base system");
    });
  });

  describe("shared multimodal helpers", function () {
    it("orders staticPrefix -> document -> postDocumentPrefix -> prompt with breakpoints", function () {
      const blocks = buildFirstUserBlocks({
        staticPrefixBlocks: ["TAXONOMY", "  ", "METADATA"],
        documentParts: sampleParts,
        postDocumentPrefix: "POST_LANG",
        firstUserPrompt: "TASK_STEP",
      });
      expect(
        blocks.map((b) => (b.type === "text" ? b.text : b.type)),
      ).to.deep.equal([
        "TAXONOMY",
        "METADATA",
        "<Paper>\n",
        "Section 1: Overview",
        "image",
        "Figure 1 shows the architecture.",
        "\n</Paper>",
        "POST_LANG",
        "TASK_STEP",
      ]);
      expect(blocks[0].cacheBreakpoint).to.equal(true);
      expect(blocks[1].cacheBreakpoint).to.equal(true);
      expect(blocks[6].cacheBreakpoint).to.equal(true);
      expect(blocks[7].cacheBreakpoint).to.equal(true);
      expect(blocks[8].cacheBreakpoint).to.equal(undefined);
    });

    it("strips images to readable placeholders and detects vision errors safely", function () {
      expect(hasImageParts(sampleParts)).to.equal(true);
      expect(hasImageParts([{ type: "text", text: "only text" }])).to.equal(
        false,
      );
      expect(stripMultimodalImagesToText(sampleParts)).to.equal(
        "Section 1: Overview\n\n[图片未发送: Fig. 1 Architecture]\n\nFigure 1 shows the architecture.",
      );

      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: image_url is not supported"),
        ),
      ).to.equal(true);
      expect(
        isVisionUnsupportedError(
          new Error(
            "HTTP 422: unknown variant `input_image`, expected `input_text`",
          ),
        ),
      ).to.equal(true);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: content must be a string"),
        ),
      ).to.equal(true);
      expect(
        isVisionUnsupportedError(
          Object.assign(new Error("image_url"), { name: "AbortError" }),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(new Error("HTTP 401: invalid api key")),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(new Error("HTTP 403: forbidden vision model")),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(new Error("HTTP 429: rate limit exceeded")),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: image_url exceeds maximum context length"),
        ),
      ).to.equal(false);
      // P1-6: tightened classification for payload errors and 404 image-input errors
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: invalid base64 image_url"),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error(
            "HTTP 400: image_url image too large (exceeds 5MB size limit)",
          ),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: corrupt input_image data, failed to decode"),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 404: No endpoints found that support image input"),
        ),
      ).to.equal(true);
      expect(
        isVisionUnsupportedError(new Error("HTTP 404: model not found")),
      ).to.equal(false);
      // P1-6 residual: image format/MIME restrictions must NOT be cached as text-only model
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: Unsupported image format: image/gif"),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error(
            "HTTP 400: Unsupported image type. Only JPEG or PNG accepted",
          ),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: Unsupported media type: image/tiff"),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: invalid image url format"),
        ),
      ).to.equal(false);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: model does not support images"),
        ),
      ).to.equal(true);
      expect(
        isVisionUnsupportedError(
          new Error("HTTP 400: unsupported content type: image_url"),
        ),
      ).to.equal(true);
    });

    it("computes cache hit rate and merges usage safely", function () {
      expect(
        computeCacheHitRate({ inputTokens: 200, cachedInputTokens: 150 }),
      ).to.equal(75);
      expect(
        computeCacheHitRate({ inputTokens: 0, cachedInputTokens: 0 }),
      ).to.equal(undefined);
      expect(computeCacheHitRate({ inputTokens: 100 })).to.equal(undefined);
      expect(
        mergeLlmUsage(
          { inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 },
          {
            inputTokens: 120,
            outputTokens: 30,
            totalTokens: 150,
            cachedInputTokens: 90,
            cacheCreationInputTokens: 10,
          },
        ),
      ).to.deep.equal({
        inputTokens: 220,
        outputTokens: 50,
        totalTokens: 150,
        cachedInputTokens: 170,
        cacheCreationInputTokens: 10,
      });
    });
  });

  describe("all 7 providers multimodal ordering & cache protocols", function () {
    it("declares supportsVision on all 7 providers", function () {
      for (const provider of [
        new OpenAIProvider(),
        new OpenAICompatProvider(),
        new AnthropicProvider(),
        new GeminiProvider(),
        new VolcanoArkProvider(),
        new OpenRouterProvider(),
        new OllamaProvider(),
      ]) {
        expect(provider.capabilities.supportsVision).to.equal(true);
      }
    });

    it("Anthropic encodes images and applies <= 4 cache_control breakpoints in generateSummary and chat", async function () {
      const provider = new AnthropicProvider();
      const baseOpts: LLMOptions = {
        apiUrl: "https://anthropic.example",
        apiKey: "k",
        model: "claude-sonnet-4-6",
        maxTokens: 1024,
        enablePromptCache: true,
        staticPrefixBlocks: ["STATIC_A", "STATIC_B"],
        postDocumentPrefix: "LANG_PREFIX",
        documentParts: sampleParts,
      };

      await provider.generateSummary("", false, "SUMMARY_TASK", baseOpts);
      const genPayload = requests.at(-1)!.payload;
      expect(genPayload.system).to.be.an("array");
      expect(countCacheControl(genPayload)).to.equal(4);
      const genContent = (
        genPayload.messages as Array<{
          content: Array<Record<string, unknown>>;
        }>
      )[0].content;
      const genImageIndex = genContent.findIndex((p) => p.type === "image");
      const genTaskIndex = genContent.findIndex(
        (p) => p.text === "SUMMARY_TASK",
      );
      expect(genImageIndex).to.be.greaterThan(-1);
      expect(genImageIndex).to.be.lessThan(genTaskIndex);
      expect(genContent[genImageIndex]).to.deep.include({
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: "iVBORw0KGgo=",
        },
      });
      // Doc end, postDoc, system, and STATIC_B win over STATIC_A
      expect(genContent[0]).to.not.have.property("cache_control");
      expect(genContent[1]).to.have.property("cache_control");

      await provider.chat(
        "",
        false,
        [
          { role: "user", content: "TURN_1" },
          { role: "assistant", content: "ANS_1" },
          { role: "user", content: "TURN_2" },
        ],
        baseOpts,
      );
      const chatPayload = requests.at(-1)!.payload;
      expect(countCacheControl(chatPayload)).to.equal(4);
      const chatMessages = chatPayload.messages as Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
      const assistantBlock = chatMessages[1].content[0];
      expect(assistantBlock.cache_control).to.deep.equal({ type: "ephemeral" });

      await provider.generateSummary("body", false, "OFF", {
        ...baseOpts,
        enablePromptCache: false,
        documentParts: undefined,
      });
      const offPayload = requests.at(-1)!.payload;
      expect(offPayload.system).to.be.a("string");
      expect(countCacheControl(offPayload)).to.equal(0);
    });

    it("OpenAI encodes input_image / image_url, doc-before-prompt, and prompt_cache_key", async function () {
      const provider = new OpenAIProvider();
      await provider.generateSummary("", false, "TASK", {
        apiUrl: "https://openai.example/v1/responses",
        apiKey: "k",
        model: "gpt-6.1-sol",
        stream: false,
        enablePromptCache: true,
        promptCacheKey: "paper-key-1",
        documentParts: sampleParts,
      });
      const resp = requests.at(-1)!.payload;
      expect(resp.prompt_cache_key).to.equal("paper-key-1");
      const respContent = (
        resp.input as Array<{ content: Array<Record<string, unknown>> }>
      )[1].content;
      expect(
        respContent.findIndex((p) => p.type === "input_image"),
      ).to.be.lessThan(respContent.findIndex((p) => p.text === "TASK"));

      await provider.chat("", false, [{ role: "user", content: "TASK_CHAT" }], {
        apiUrl: "https://openai.example/v1/chat/completions",
        apiKey: "k",
        model: "gpt-4o",
        stream: false,
        enablePromptCache: false,
        promptCacheKey: "should-omit",
        documentParts: sampleParts,
      });
      const chat = requests.at(-1)!.payload;
      expect(chat).to.not.have.property("prompt_cache_key");
      const chatContent = (
        chat.messages as Array<{ content: Array<Record<string, unknown>> }>
      )[1].content;
      expect(
        chatContent.findIndex((p) => p.type === "image_url"),
      ).to.be.lessThan(chatContent.findIndex((p) => p.text === "TASK_CHAT"));

      await provider.chat(
        "plain body",
        false,
        [{ role: "user", content: "TASK_PLAIN" }],
        {
          apiUrl: "https://openai.example/v1/chat/completions",
          apiKey: "k",
          model: "gpt-4o",
          stream: false,
        },
      );
      const plainContent = (
        requests.at(-1)!.payload.messages as Array<{ content: unknown }>
      )[1].content;
      expect(plainContent).to.equal(
        "<Paper>\nplain body\n</Paper>\n\nTASK_PLAIN",
      );
    });

    it("OpenAICompat keeps string for text-only and uses image_url array for multimodal", async function () {
      const provider = new OpenAICompatProvider();
      await provider.generateSummary("body text", false, "TASK", {
        apiUrl: "https://compat.example/v1/chat/completions",
        apiKey: "k",
        model: "deepseek-chat",
        stream: false,
      });
      expect(
        (requests.at(-1)!.payload.messages as Array<{ content: unknown }>)[1]
          .content,
      ).to.equal("<Paper>\nbody text\n</Paper>\n\nTASK");

      await provider.generateSummary("", false, "TASK_IMG", {
        apiUrl: "https://compat.example/v1/chat/completions",
        apiKey: "k",
        model: "gpt-4o-compat",
        stream: false,
        documentParts: sampleParts,
      });
      const imgContent = (
        requests.at(-1)!.payload.messages as Array<{
          content: Array<Record<string, unknown>>;
        }>
      )[1].content;
      expect(imgContent).to.be.an("array");
      expect(
        imgContent.findIndex((p) => p.type === "image_url"),
      ).to.be.lessThan(imgContent.findIndex((p) => p.text === "TASK_IMG"));
    });

    it("Gemini places inlineData images and PDF before dynamic prompt", async function () {
      const provider = new GeminiProvider();
      await provider.generateSummary("", false, "GEM_TASK", {
        apiUrl: "https://gemini.example",
        apiKey: "k",
        model: "gemini-2.5-pro",
        documentParts: sampleParts,
      });
      const parts = (
        requests.at(-1)!.payload.contents as Array<{
          parts: Array<Record<string, unknown>>;
        }>
      )[0].parts;
      expect(parts.findIndex((p) => Boolean(p.inlineData))).to.be.lessThan(
        parts.findIndex((p) => p.text === "GEM_TASK"),
      );

      await provider.chat(
        "PDFDATA",
        true,
        [{ role: "user", content: "PDF_TASK" }],
        {
          apiUrl: "https://gemini.example",
          apiKey: "k",
          model: "gemini-2.5-pro",
        },
      );
      const pdfParts = (
        requests.at(-1)!.payload.contents as Array<{
          parts: Array<Record<string, unknown>>;
        }>
      )[0].parts;
      expect(pdfParts[0]).to.deep.equal({
        inlineData: { mimeType: "application/pdf", data: "PDFDATA" },
      });
      expect(pdfParts[1]).to.deep.equal({ text: "PDF_TASK" });
    });

    it("VolcanoArk places input_image / input_file before input_text prompt", async function () {
      const provider = new VolcanoArkProvider();
      await provider.generateSummary("", false, "ARK_TASK", {
        apiUrl: "https://ark.example/api/v3/responses",
        apiKey: "k",
        model: "doubao-vision",
        documentParts: sampleParts,
      });
      const content = (
        requests.at(-1)!.payload.input as Array<{
          content: Array<Record<string, unknown>>;
        }>
      )[1].content;
      expect(content.findIndex((p) => p.type === "input_image")).to.be.lessThan(
        content.findIndex((p) => p.text === "ARK_TASK"),
      );

      await provider.chat(
        "plain",
        false,
        [{ role: "user", content: "ARK_PLAIN" }],
        {
          apiUrl: "https://ark.example/api/v3/responses",
          apiKey: "k",
          model: "doubao-text",
        },
      );
      expect(
        (requests.at(-1)!.payload.input as Array<{ content: unknown }>)[1]
          .content,
      ).to.equal("<Paper>\nplain\n</Paper>\n\nARK_PLAIN");
    });

    it("OpenRouter injects <= 4 cache_control breakpoints only for Claude and Gemini models", async function () {
      const provider = new OpenRouterProvider();
      for (const model of [
        "anthropic/claude-sonnet-4",
        "google/gemini-2.5-pro",
      ]) {
        await provider.chat(
          "",
          false,
          [
            { role: "user", content: "OR_TURN_1" },
            { role: "assistant", content: "OR_ANS_1" },
            { role: "user", content: "OR_TURN_2" },
          ],
          {
            apiUrl: "https://openrouter.example/api/v1/chat/completions",
            apiKey: "k",
            model,
            enablePromptCache: true,
            staticPrefixBlocks: ["S1"],
            postDocumentPrefix: "POST",
            documentParts: sampleParts,
          },
        );
        const payload = requests.at(-1)!.payload;
        expect(countCacheControl(payload)).to.equal(4);
      }

      await provider.generateSummary("body", false, "OTHER_TASK", {
        apiUrl: "https://openrouter.example/api/v1/chat/completions",
        apiKey: "k",
        model: "openai/gpt-4o",
        stream: false,
        enablePromptCache: true,
        documentParts: undefined,
      });
      const other = requests.at(-1)!.payload;
      expect(countCacheControl(other)).to.equal(0);
      expect(
        (other.messages as Array<{ content: unknown }>)[1].content,
      ).to.equal("<Paper>\nbody\n</Paper>\n\nOTHER_TASK");
    });

    it("Ollama attaches images array, inline markers, and default keep_alive when cache is on", async function () {
      const provider = new OllamaProvider();
      await provider.generateSummary("", false, "OLLAMA_TASK", {
        apiUrl: "http://127.0.0.1:11434",
        model: "qwen2.5vl",
        stream: false,
        enablePromptCache: true,
        documentParts: sampleParts,
      });
      const payload = requests.at(-1)!.payload;
      expect(payload.keep_alive).to.equal("10m");
      const userMsg = (
        payload.messages as Array<{ content: string; images?: string[] }>
      )[1];
      expect(userMsg.images).to.deep.equal(["iVBORw0KGgo="]);
      expect(userMsg.content).to.include("[Image 1: Fig. 1 Architecture]");
      expect(userMsg.content.indexOf("<Paper>")).to.be.lessThan(
        userMsg.content.indexOf("OLLAMA_TASK"),
      );

      await provider.generateSummary("body", false, "KEEP", {
        apiUrl: "http://127.0.0.1:11434",
        model: "qwen3",
        stream: false,
        enablePromptCache: true,
        vendorOptions: { keepAlive: "30m" },
      });
      expect(requests.at(-1)!.payload.keep_alive).to.equal("30m");
    });
  });

  describe("TextResponseParser cached tokens parsing", function () {
    it("parses OpenAI Chat, Responses, DeepSeek, Gemini cached tokens", function () {
      const chatRes = new TextResponseParser("chat").finish(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 50,
            total_tokens: 1050,
            prompt_tokens_details: { cached_tokens: 800 },
          },
        }),
      );
      expect(chatRes.usage).to.deep.equal({
        inputTokens: 1000,
        outputTokens: 50,
        totalTokens: 1050,
        cachedInputTokens: 800,
      });

      const respRes = new TextResponseParser("responses").finish(
        JSON.stringify({
          status: "completed",
          output_text: "ok",
          usage: {
            input_tokens: 500,
            output_tokens: 20,
            input_tokens_details: { cached_tokens: 400 },
          },
        }),
      );
      expect(respRes.usage).to.deep.equal({
        inputTokens: 500,
        outputTokens: 20,
        cachedInputTokens: 400,
      });

      const deepseekRes = new TextResponseParser("chat").finish(
        JSON.stringify({
          choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 600,
            completion_tokens: 30,
            prompt_cache_hit_tokens: 450,
          },
        }),
      );
      expect(deepseekRes.usage?.cachedInputTokens).to.equal(450);

      const geminiRes = new TextResponseParser("gemini").finish(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ text: "ok" }] }, finishReason: "STOP" },
          ],
          usageMetadata: {
            promptTokenCount: 900,
            candidatesTokenCount: 40,
            totalTokenCount: 940,
            cachedContentTokenCount: 700,
          },
        }),
      );
      expect(geminiRes.usage).to.deep.equal({
        inputTokens: 900,
        outputTokens: 40,
        totalTokens: 940,
        cachedInputTokens: 700,
      });
    });

    it("normalizes Anthropic streaming message_start + message_delta without clobbering cache fields", function () {
      const parser = new TextResponseParser("anthropic");
      parser.feed(
        [
          `data: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_1",
              usage: {
                input_tokens: 100,
                cache_read_input_tokens: 800,
                cache_creation_input_tokens: 200,
                output_tokens: 1,
              },
            },
          })}`,
          `data: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "hello" },
          })}`,
          `data: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { output_tokens: 64 },
          })}`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
          "",
        ].join("\n\n"),
      );
      const result = parser.finish();
      expect(result.completion).to.equal("complete");
      expect(result.usage).to.deep.equal({
        inputTokens: 1100,
        outputTokens: 64,
        cachedInputTokens: 800,
        cacheCreationInputTokens: 200,
      });

      // P2-3: message_delta repeats tiny input_tokens: 2
      const parserSmallInput = new TextResponseParser("anthropic");
      parserSmallInput.feed(
        [
          `data: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_2",
              usage: {
                input_tokens: 100,
                cache_read_input_tokens: 800,
                cache_creation_input_tokens: 200,
                output_tokens: 1,
              },
            },
          })}`,
          `data: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "hi" },
          })}`,
          `data: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: { input_tokens: 2, output_tokens: 55 },
          })}`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
          "",
        ].join("\n\n"),
      );
      expect(parserSmallInput.finish().usage).to.deep.equal({
        inputTokens: 1100,
        outputTokens: 55,
        cachedInputTokens: 800,
        cacheCreationInputTokens: 200,
      });

      // P2-3: message_delta reports all zeros
      const parserZeros = new TextResponseParser("anthropic");
      parserZeros.feed(
        [
          `data: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_3",
              usage: {
                input_tokens: 100,
                cache_read_input_tokens: 800,
                cache_creation_input_tokens: 200,
                output_tokens: 1,
              },
            },
          })}`,
          `data: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "hi" },
          })}`,
          `data: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "end_turn" },
            usage: {
              input_tokens: 0,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              output_tokens: 77,
            },
          })}`,
          `data: ${JSON.stringify({ type: "message_stop" })}`,
          "",
        ].join("\n\n"),
      );
      expect(parserZeros.finish().usage).to.deep.equal({
        inputTokens: 1100,
        outputTokens: 77,
        cachedInputTokens: 800,
        cacheCreationInputTokens: 200,
      });

      // P2-4: parses cache_write_tokens from OpenAI details
      const parserChat = new TextResponseParser("chat");
      parserChat.feed(
        `data: ${JSON.stringify({
          choices: [{ delta: { content: "ok" }, finish_reason: "stop" }],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 20,
            prompt_tokens_details: {
              cached_tokens: 300,
              cache_write_tokens: 150,
            },
          },
        })}\n\ndata: [DONE]\n\n`,
      );
      expect(parserChat.finish().usage).to.deep.equal({
        inputTokens: 500,
        outputTokens: 20,
        cachedInputTokens: 300,
        cacheCreationInputTokens: 150,
      });
    });

    it("OpenAIProvider sets stream_options.include_usage only for streaming Chat Completions (P2-4)", async function () {
      const provider = new OpenAIProvider();
      const baseOpts: LLMOptions = {
        apiUrl: "https://api.openai.com/v1/chat/completions",
        apiKey: "k",
        model: "gpt-4o",
      };

      await provider.generateSummary("", false, "hi", {
        ...baseOpts,
        stream: true,
      });
      expect(requests.at(-1)!.payload.stream_options).to.deep.equal({
        include_usage: true,
      });

      await provider.generateSummary("", false, "hi", {
        ...baseOpts,
        stream: false,
      });
      expect(requests.at(-1)!.payload.stream_options).to.equal(undefined);
    });
  });

  describe("LLMService vision fallback, output language placement, and usage accumulation", function () {
    const endpoint: LLMEndpoint = {
      id: "ep-vision",
      name: "Compat Vision",
      providerType: "openai-compat",
      enabled: true,
      createdAt: "",
      updatedAt: "",
      apiUrl: "https://compat.example/v1/chat/completions",
      apiKey: "k",
      model: "text-only-model",
    };

    beforeEach(function () {
      LLMEndpointManager.saveEndpoints([endpoint]);
    });

    it("places output language in postDocumentPrefix with doc and in system without doc", async function () {
      await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        outputLanguage: "English",
        prompt: "SUM_PROMPT",
        content: { kind: "text", text: "PAPER_TEXT" },
        transport: { stream: false, retry: false },
      });
      const withDoc = requests.at(-1)!.payload;
      const sysWithDoc = (withDoc.messages as Array<{ content: string }>)[0]
        .content;
      const userWithDoc = (withDoc.messages as Array<{ content: string }>)[1]
        .content;
      expect(sysWithDoc).to.not.include("<output-language>");
      expect(userWithDoc.indexOf("<Paper>")).to.be.lessThan(
        userWithDoc.indexOf("<output-language>"),
      );
      expect(userWithDoc.indexOf("<output-language>")).to.be.lessThan(
        userWithDoc.indexOf("SUM_PROMPT"),
      );

      await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        outputLanguage: "English",
        prompt: "NO_DOC_PROMPT",
        content: { kind: "text", text: "" },
        transport: { stream: false, retry: false },
      });
      const withoutDoc = requests.at(-1)!.payload;
      const sysWithoutDoc = (
        withoutDoc.messages as Array<{ content: string }>
      )[0].content;
      const userWithoutDoc = (
        withoutDoc.messages as Array<{ content: string }>
      )[1].content;
      expect(sysWithoutDoc).to.include("<output-language>");
      expect(userWithoutDoc).to.equal("NO_DOC_PROMPT");
    });

    it("retries immediately on same endpoint on vision error and remembers text-only model", async function () {
      let callCount = 0;
      mockHandler = async (_url, payload) => {
        callCount++;
        const userContent = (payload.messages as Array<{ content: unknown }>)[1]
          .content;
        if (Array.isArray(userContent)) {
          const msg = "HTTP 400: model does not support image_url input";
          throw Object.assign(new Error(msg), {
            xmlhttp: {
              status: 400,
              response: JSON.stringify({ error: { message: msg } }),
            },
          });
        }
        return {
          status: 200,
          response: JSON.stringify({
            choices: [
              { message: { content: "fallback-ok" }, finish_reason: "stop" },
            ],
          }),
        };
      };

      const first = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "ANALYZE",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(first.text).to.equal("fallback-ok");
      expect(first.warnings?.length).to.equal(1);
      expect(callCount).to.equal(2);
      expect(
        (requests[1].payload.messages as Array<{ content: string }>)[1].content,
      ).to.include("[图片未发送: Fig. 1 Architecture]");

      // Second request should skip vision straight away (only 1 HTTP call)
      callCount = 0;
      const second = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "ANALYZE_AGAIN",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(second.text).to.equal("fallback-ok");
      expect(second.warnings?.length).to.equal(1);
      expect(callCount).to.equal(1);
    });

    it("accumulates cachedInputTokens across auto-continuation rounds", async function () {
      prefs.set(`${config.prefsPrefix}.autoContinuationRounds`, "2");
      let round = 0;
      mockHandler = async (_url, payload) => {
        round++;
        if (round === 1) {
          return {
            status: 200,
            response: JSON.stringify({
              choices: [
                { message: { content: "part-1 " }, finish_reason: "length" },
              ],
              usage: {
                prompt_tokens: 1000,
                completion_tokens: 100,
                prompt_tokens_details: { cached_tokens: 700 },
              },
            }),
          };
        }
        return {
          status: 200,
          response: payload.stream
            ? `data: ${JSON.stringify({
                choices: [
                  { delta: { content: "part-2" }, finish_reason: "stop" },
                ],
                usage: {
                  prompt_tokens: 1100,
                  completion_tokens: 40,
                  prompt_tokens_details: { cached_tokens: 1000 },
                },
              })}\n\ndata: [DONE]\n\n`
            : JSON.stringify({
                choices: [
                  { message: { content: "part-2" }, finish_reason: "stop" },
                ],
                usage: {
                  prompt_tokens: 1100,
                  completion_tokens: 40,
                  prompt_tokens_details: { cached_tokens: 1000 },
                },
              }),
        };
      };

      const res = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "LONG_TASK",
        content: {
          kind: "inline",
          content: "line1\nline2",
          isBase64: false,
          preserveFormatting: true,
        },
        transport: { stream: false, retry: false },
      });
      expect(res.text).to.equal("part-1 part-2");
      expect(res.usage).to.deep.equal({
        inputTokens: 2100,
        outputTokens: 140,
        cachedInputTokens: 1700,
      });
      // preserveFormatting kept the newline in <Paper>
      expect(
        (requests[0].payload.messages as Array<{ content: string }>)[1].content,
      ).to.include("line1\nline2");
    });

    it("does not pollute vision fallback cache when text retry fails and invalidates cache when endpoint URL changes (P1-6)", async function () {
      let attempt = 0;
      mockHandler = async (_url, payload) => {
        attempt++;
        const userContent = (payload.messages as Array<{ content: unknown }>)[1]
          .content;
        if (attempt === 1 && Array.isArray(userContent)) {
          throw Object.assign(
            new Error("HTTP 400: image_url is not supported"),
            {
              xmlhttp: {
                status: 400,
                response: JSON.stringify({
                  error: { message: "image_url is not supported" },
                }),
              },
            },
          );
        }
        if (attempt === 2) {
          throw Object.assign(new Error("HTTP 500: server down"), {
            xmlhttp: {
              status: 500,
              response: JSON.stringify({ error: { message: "server down" } }),
            },
          });
        }
        return {
          status: 200,
          response: JSON.stringify({
            choices: [
              {
                message: {
                  content: Array.isArray(userContent) ? "vision-ok" : "text-ok",
                },
                finish_reason: "stop",
              },
            ],
          }),
        };
      };

      // First call fails on both vision and text retry -> must NOT remember text-only
      let failed = false;
      try {
        await LLMService.generateWithEndpoint(endpoint.id, {
          task: "summary",
          prompt: "FAIL_RETRY",
          content: { kind: "multimodal", parts: sampleParts },
          transport: { stream: false, retry: false },
        });
      } catch {
        failed = true;
      }
      expect(failed).to.equal(true);

      // Next call should still attempt vision first (not cached!)
      const recovered = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "TRY_VISION_AGAIN",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(recovered.text).to.equal("vision-ok");

      // Now simulate successful fallback on old URL, then change URL -> cache must miss
      mockHandler = async (_url, payload) => {
        const userContent = (payload.messages as Array<{ content: unknown }>)[1]
          .content;
        if (Array.isArray(userContent) && _url.includes("compat.example")) {
          throw Object.assign(
            new Error("HTTP 400: image_url is not supported"),
            {
              xmlhttp: {
                status: 400,
                response: JSON.stringify({
                  error: { message: "image_url is not supported" },
                }),
              },
            },
          );
        }
        return {
          status: 200,
          response: JSON.stringify({
            choices: [
              {
                message: {
                  content: Array.isArray(userContent)
                    ? "new-url-vision"
                    : "old-url-text",
                },
                finish_reason: "stop",
              },
            ],
          }),
        };
      };

      const oldRes = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "OLD_URL",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(oldRes.text).to.equal("old-url-text");

      LLMEndpointManager.saveEndpoints([
        { ...endpoint, apiUrl: "https://upgraded.example/v1/chat/completions" },
      ]);
      const newRes = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "NEW_URL",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(newRes.text).to.equal("new-url-vision");
    });

    it("does not leak apiUrl query parameters into vision fallback logs (P2)", async function () {
      const secretEp: LLMEndpoint = {
        ...endpoint,
        id: "ep-secret-url",
        apiUrl: "https://compat.example/v1/chat/completions?api_key=secret",
      };
      LLMEndpointManager.saveEndpoints([secretEp]);
      const logs: string[] = [];
      const globals = globalThis as unknown as {
        ztoolkit: { log: (...args: unknown[]) => void };
      };
      const origLog = globals.ztoolkit.log;
      globals.ztoolkit.log = (...args: unknown[]) => {
        logs.push(args.map((a) => String(a)).join(" "));
      };
      try {
        mockHandler = async (_url, payload) => {
          const userContent = (
            payload.messages as Array<{ content: unknown }>
          )[1].content;
          if (Array.isArray(userContent)) {
            throw Object.assign(
              new Error("HTTP 400: image_url is not supported"),
              {
                xmlhttp: {
                  status: 400,
                  response: JSON.stringify({
                    error: { message: "image_url is not supported" },
                  }),
                },
              },
            );
          }
          return {
            status: 200,
            response: JSON.stringify({
              choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
            }),
          };
        };

        await LLMService.generateWithEndpoint(secretEp.id, {
          task: "summary",
          prompt: "LOG_CHECK",
          content: { kind: "multimodal", parts: sampleParts },
          transport: { stream: false, retry: false },
        });
        const joinedLogs = logs.join("\n");
        expect(joinedLogs).to.include(
          `Vision fallback for ${secretEp.id}::${secretEp.providerType}::${secretEp.model}`,
        );
        expect(joinedLogs).to.not.include("api_key=secret");
        expect(joinedLogs).to.not.include("?api_key");
      } finally {
        globals.ztoolkit.log = origLog;
      }
    });

    it("does not misclassify MIME/format rejections as vision unsupported or pollute vision cache (P1-6, P1-1)", async function () {
      const mimeErrors = [
        "MIME type image/gif is not supported",
        "image format is not supported",
        "Unsupported content type: image/webp",
        "不支持图片格式 GIF",
        "The image type is not supported",
        "Unsupported content type: image/x-png",
        "Unsupported image file extension: .gif",
        "GIF images are not supported",
        "Unsupported image: only .png and .jpg are accepted",
        "不支持图片文件格式 GIF",
      ];
      for (const msg of mimeErrors) {
        expect(
          isVisionUnsupportedError({
            status: 400,
            message: `HTTP 400: ${msg}`,
          }),
          msg,
        ).to.equal(false);
      }
      // Genuine content-block rejection must still match
      expect(
        isVisionUnsupportedError({
          status: 400,
          message: "HTTP 400: Invalid content type: image_url",
        }),
      ).to.equal(true);
      // Generic request validation mentioning "request schema" must not match structured-output unsupported
      expect(
        isStructuredOutputUnsupportedError({
          status: 400,
          message:
            "HTTP 400: Invalid request schema: messages[0].content must be a string",
        }),
      ).to.equal(false);

      // End-to-end: each format rejection must NOT downgrade or poison subsequent multimodal request
      for (const formatErr of [
        "MIME type image/gif is not supported",
        "GIF images are not supported",
        "Unsupported image: only .png and .jpg are accepted",
        "不支持图片文件格式 GIF",
      ]) {
        LLMService.clearVisionFallbackCache();
        let call = 0;
        const sawArray: boolean[] = [];
        mockHandler = async (_url, payload) => {
          call += 1;
          const userContent = (
            payload.messages as Array<{ content: unknown }>
          )[1].content;
          sawArray.push(Array.isArray(userContent));
          if (call === 1) {
            throw Object.assign(new Error(`HTTP 400: ${formatErr}`), {
              xmlhttp: {
                status: 400,
                response: JSON.stringify({
                  error: { message: formatErr },
                }),
              },
            });
          }
          return {
            status: 200,
            response: JSON.stringify({
              choices: [
                { message: { content: "vision-ok" }, finish_reason: "stop" },
              ],
            }),
          };
        };

        let err: unknown;
        try {
          await LLMService.generateWithEndpoint(endpoint.id, {
            task: "summary",
            prompt: "BAD_MIME",
            content: { kind: "multimodal", parts: sampleParts },
            transport: { stream: false, retry: false },
          });
        } catch (e) {
          err = e;
        }
        expect(err, formatErr).to.be.instanceOf(Error);

        const second = await LLMService.generateWithEndpoint(endpoint.id, {
          task: "summary",
          prompt: "NEXT_PNG",
          content: { kind: "multimodal", parts: sampleParts },
          transport: { stream: false, retry: false },
        });
        expect(second.text, formatErr).to.equal("vision-ok");
        expect((second.warnings || []).join("\n"), formatErr).to.not.include(
          "llm-warning-vision-fallback",
        );
        // Both calls carried multimodal arrays (no fallback retry on call 1, no cached text-only on call 2)
        expect(sawArray, formatErr).to.deep.equal([true, true]);
      }

      // Wave 11 P1-1: genuine vision-unsupported error echoing data:image/png URI must still fall back to text
      const dataUriErr =
        "HTTP 400: model does not support image_url input: data:image/png;base64,AAAA";
      expect(
        isVisionUnsupportedError({ status: 400, message: dataUriErr }),
      ).to.equal(true);
      LLMService.clearVisionFallbackCache();
      let dataUriCalls = 0;
      const dataUriSawArray: boolean[] = [];
      mockHandler = async (_url, payload) => {
        dataUriCalls += 1;
        const userContent = (payload.messages as Array<{ content: unknown }>)[1]
          .content;
        dataUriSawArray.push(Array.isArray(userContent));
        if (dataUriCalls === 1) {
          throw Object.assign(new Error(dataUriErr), {
            xmlhttp: {
              status: 400,
              response: JSON.stringify({ error: { message: dataUriErr } }),
            },
          });
        }
        return {
          status: 200,
          response: JSON.stringify({
            choices: [
              {
                message: { content: "fallback-text-ok" },
                finish_reason: "stop",
              },
            ],
          }),
        };
      };
      const downgraded = await LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "DATA_URI_ECHO",
        content: { kind: "multimodal", parts: sampleParts },
        transport: { stream: false, retry: false },
      });
      expect(downgraded.text).to.equal("fallback-text-ok");
      expect(dataUriSawArray).to.deep.equal([true, false]);
    });
  });
});
