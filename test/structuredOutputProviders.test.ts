import { expect } from "chai";
import { AnthropicProvider } from "../src/modules/llmproviders/AnthropicProvider";
import { GeminiProvider } from "../src/modules/llmproviders/GeminiProvider";
import { OllamaProvider } from "../src/modules/llmproviders/OllamaProvider";
import { OpenAICompatProvider } from "../src/modules/llmproviders/OpenAICompatProvider";
import { OpenAIProvider } from "../src/modules/llmproviders/OpenAIProvider";
import { OpenRouterProvider } from "../src/modules/llmproviders/OpenRouterProvider";
import { VolcanoArkProvider } from "../src/modules/llmproviders/VolcanoArkProvider";
import type {
  LLMOptions,
  LLMResponseFormat,
} from "../src/modules/llmproviders/types";
import { LLMService } from "../src/modules/llmService";
import { SYSTEM_ROLE_PROMPT } from "../src/utils/prompts";

const globals = globalThis as unknown as Record<string, unknown>;

const sampleSchemaFormat: LLMResponseFormat = {
  type: "json_schema",
  name: "chapter_plan",
  schema: {
    type: "object",
    properties: {
      chapters: { type: "array", items: { type: "string" } },
    },
    required: ["chapters"],
    additionalProperties: false,
  },
};

const sampleNonStrictSchemaFormat: LLMResponseFormat = {
  ...sampleSchemaFormat,
  strict: false,
};

const sampleJsonObjectFormat: LLMResponseFormat = { type: "json_object" };

describe("Structured output responseFormat and custom systemPrompt", function () {
  const originals = new Map<string, unknown>();
  let requests: Array<{ url: string; payload: Record<string, unknown> }>;

  beforeEach(function () {
    for (const key of ["Zotero", "addon", "ztoolkit"]) {
      originals.set(key, globals[key]);
    }
    requests = [];
    globals.addon = { data: {} };
    globals.ztoolkit = { log() {} };
    globals.Zotero = {
      locale: "en-US",
      Prefs: { get: () => undefined },
      HTTP: {
        request: async (
          _method: string,
          url: string,
          request: { body: string },
        ) => {
          const payload = JSON.parse(request.body) as Record<string, unknown>;
          requests.push({ url, payload });
          if (url.includes(":streamGenerateContent")) {
            return {
              status: 200,
              response: `data: ${JSON.stringify({
                candidates: [
                  {
                    finishReason: "STOP",
                    content: { parts: [{ text: "{}" }] },
                  },
                ],
              })}\n\n`,
              getAllResponseHeaders: () => "content-type: text/event-stream",
            };
          }
          if (url.includes("/v1/messages")) {
            return {
              status: 200,
              response: [
                `data: ${JSON.stringify({
                  type: "content_block_delta",
                  delta: { type: "text_delta", text: "{}" },
                })}`,
                `data: ${JSON.stringify({
                  type: "message_delta",
                  delta: { stop_reason: "end_turn" },
                })}`,
                "",
              ].join("\n\n"),
              getAllResponseHeaders: () => "content-type: text/event-stream",
            };
          }
          if (url.includes("/responses")) {
            return {
              status: 200,
              response: payload.stream
                ? [
                    `data: ${JSON.stringify({
                      type: "response.output_text.delta",
                      delta: "{}",
                    })}`,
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
                        content: [{ type: "output_text", text: "{}" }],
                      },
                    ],
                  }),
              getAllResponseHeaders: () => "content-type: application/json",
            };
          }
          if (url.includes("/api/chat")) {
            return {
              status: 200,
              response: JSON.stringify({
                message: { content: "{}" },
                done: true,
                done_reason: "stop",
              }),
              getAllResponseHeaders: () => "content-type: application/json",
            };
          }
          return {
            status: 200,
            response: payload.stream
              ? `data: ${JSON.stringify({
                  choices: [
                    { delta: { content: "{}" }, finish_reason: "stop" },
                  ],
                })}\n\ndata: [DONE]\n\n`
              : JSON.stringify({
                  choices: [
                    { message: { content: "{}" }, finish_reason: "stop" },
                  ],
                }),
            getAllResponseHeaders: () => "content-type: application/json",
          };
        },
      },
    };
  });

  afterEach(function () {
    for (const [key, value] of originals) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
    originals.clear();
  });

  it("LLMService.buildOptions forwards systemPrompt and responseFormat", function () {
    const endpoint = {
      id: "ep1",
      name: "OpenAI",
      providerType: "openai" as const,
      enabled: true,
      createdAt: "",
      updatedAt: "",
      apiUrl: "https://api.openai.com/v1/responses",
      apiKey: "sk-test",
      model: "gpt-6-luna",
    };
    const built = LLMService.buildOptions(endpoint, {
      systemPrompt: "  You are a planner.  ",
      responseFormat: sampleSchemaFormat,
    });
    expect(built.systemPrompt).to.equal("You are a planner.");
    expect(built.responseFormat).to.deep.equal(sampleSchemaFormat);

    const empty = LLMService.buildOptions(endpoint, { systemPrompt: "   " });
    expect(empty.systemPrompt).to.equal(SYSTEM_ROLE_PROMPT);
    expect(empty.responseFormat).to.equal(undefined);
  });

  it("declares responseFormat capability on all supported providers except Anthropic", function () {
    expect(new OpenAIProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new OpenAICompatProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new OpenRouterProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new GeminiProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new VolcanoArkProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new OllamaProvider().capabilities.supportedParams).to.include(
      "responseFormat",
    );
    expect(new AnthropicProvider().capabilities.supportedParams).to.not.include(
      "responseFormat",
    );
  });

  it("OpenAI Responses and Chat Completions map systemPrompt and responseFormat", async function () {
    const provider = new OpenAIProvider();
    const responsesOpts: LLMOptions = {
      apiUrl: "https://example.invalid/v1/responses",
      apiKey: "k",
      model: "gpt-6.1-sol",
      stream: false,
      systemPrompt: "Custom planner prompt",
      responseFormat: sampleSchemaFormat,
    };
    await provider.generateSummary(
      "paper text",
      false,
      "Plan it",
      responsesOpts,
    );
    const respPayload = requests.at(-1)!.payload;
    expect(
      (respPayload.input as Array<Record<string, unknown>>)[0],
    ).to.deep.equal({
      role: "developer",
      content: "Custom planner prompt",
    });
    expect(
      (respPayload.input as Array<Record<string, unknown>>)[1].content,
    ).to.contain("paper text");
    expect(respPayload.text).to.deep.equal({
      format: {
        type: "json_schema",
        name: "chapter_plan",
        schema: sampleSchemaFormat.schema,
        strict: true,
      },
    });

    await provider.chat(
      "paper text",
      false,
      [{ role: "user", content: "Plan" }],
      {
        ...responsesOpts,
        responseFormat: sampleJsonObjectFormat,
      },
    );
    expect(requests.at(-1)!.payload.text).to.deep.equal({
      format: { type: "json_object" },
    });

    const chatOpts: LLMOptions = {
      apiUrl: "https://example.invalid/v1/chat/completions",
      apiKey: "k",
      model: "gpt-4o",
      stream: false,
      systemPrompt: "   ",
      responseFormat: sampleNonStrictSchemaFormat,
    };
    await provider.chat(
      "paper text",
      false,
      [{ role: "user", content: "Plan" }],
      chatOpts,
    );
    const chatPayload = requests.at(-1)!.payload;
    expect(
      (chatPayload.messages as Array<Record<string, unknown>>)[0],
    ).to.deep.equal({
      role: "developer",
      content: SYSTEM_ROLE_PROMPT,
    });
    expect(chatPayload.response_format).to.deep.equal({
      type: "json_schema",
      json_schema: {
        name: "chapter_plan",
        schema: sampleSchemaFormat.schema,
        strict: false,
      },
    });

    await provider.generateSummary("paper text", false, "Plan", {
      ...chatOpts,
      responseFormat: sampleJsonObjectFormat,
    });
    expect(requests.at(-1)!.payload.response_format).to.deep.equal({
      type: "json_object",
    });
  });

  it("OpenAICompat and OpenRouter map systemPrompt and response_format in generateSummary and chat", async function () {
    for (const [provider, apiUrl] of [
      [
        new OpenAICompatProvider(),
        "https://example.invalid/v1/chat/completions",
      ],
      [
        new OpenRouterProvider(),
        "https://openrouter.example/api/v1/chat/completions",
      ],
    ] as const) {
      const baseOpts: LLMOptions = {
        apiUrl,
        apiKey: "k",
        model: "custom-model",
        stream: false,
        systemPrompt: "Strict JSON planner",
        responseFormat: sampleSchemaFormat,
      };
      await provider.generateSummary("body text", false, "Go", baseOpts);
      const genPayload = requests.at(-1)!.payload;
      expect(
        (genPayload.messages as Array<Record<string, unknown>>)[0],
      ).to.deep.equal({
        role: "system",
        content: "Strict JSON planner",
      });
      expect(
        (genPayload.messages as Array<Record<string, unknown>>)[1].content,
      ).to.contain("body text");
      expect(genPayload.response_format).to.deep.equal({
        type: "json_schema",
        json_schema: {
          name: "chapter_plan",
          schema: sampleSchemaFormat.schema,
          strict: true,
        },
      });

      await provider.chat(
        "body text",
        false,
        [{ role: "user", content: "Go" }],
        {
          ...baseOpts,
          systemPrompt: "",
          responseFormat: sampleJsonObjectFormat,
        },
      );
      const chatPayload = requests.at(-1)!.payload;
      expect(
        (chatPayload.messages as Array<Record<string, unknown>>)[0],
      ).to.deep.equal({
        role: "system",
        content: SYSTEM_ROLE_PROMPT,
      });
      expect(chatPayload.response_format).to.deep.equal({
        type: "json_object",
      });
    }
  });

  it("Gemini sets systemInstruction and generationConfig responseMimeType/responseJsonSchema", async function () {
    const provider = new GeminiProvider();
    const baseOpts: LLMOptions = {
      apiUrl: "https://gemini.example",
      apiKey: "k",
      model: "my-gemini-model",
      systemPrompt: "Gemini custom system",
      responseFormat: sampleSchemaFormat,
    };

    await provider.generateSummary("body text", false, "Go", baseOpts);
    const genPayload = requests.at(-1)!.payload;
    expect(genPayload.systemInstruction).to.deep.equal({
      parts: [{ text: "Gemini custom system" }],
    });
    expect(genPayload.generationConfig).to.deep.equal({
      responseMimeType: "application/json",
      responseJsonSchema: sampleSchemaFormat.schema,
    });

    await provider.chat("body text", false, [{ role: "user", content: "Go" }], {
      ...baseOpts,
      systemPrompt: undefined,
      responseFormat: sampleJsonObjectFormat,
    });
    const chatPayload = requests.at(-1)!.payload;
    expect(chatPayload.systemInstruction).to.deep.equal({
      parts: [{ text: SYSTEM_ROLE_PROMPT }],
    });
    expect(chatPayload.generationConfig).to.deep.equal({
      responseMimeType: "application/json",
    });
  });

  it("VolcanoArk sets system message and Responses text.format", async function () {
    const provider = new VolcanoArkProvider();
    const baseOpts: LLMOptions = {
      apiUrl: "https://ark.example/api/v3/responses",
      apiKey: "k",
      model: "doubao-test",
      systemPrompt: "Ark planner",
      responseFormat: sampleSchemaFormat,
    };

    await provider.generateSummary("body text", false, "Go", baseOpts);
    const genPayload = requests.at(-1)!.payload;
    expect(
      (genPayload.input as Array<Record<string, unknown>>)[0],
    ).to.deep.equal({
      role: "system",
      content: "Ark planner",
    });
    expect(genPayload.text).to.deep.equal({
      format: {
        type: "json_schema",
        name: "chapter_plan",
        schema: sampleSchemaFormat.schema,
        strict: true,
      },
    });

    await provider.chat("body text", false, [{ role: "user", content: "Go" }], {
      ...baseOpts,
      responseFormat: sampleJsonObjectFormat,
    });
    expect(requests.at(-1)!.payload.text).to.deep.equal({
      format: { type: "json_object" },
    });
  });

  it("Ollama sets system message and format field", async function () {
    const provider = new OllamaProvider();
    const baseOpts: LLMOptions = {
      apiUrl: "http://127.0.0.1:11434",
      model: "qwen3",
      stream: false,
      systemPrompt: "Ollama planner",
      responseFormat: sampleSchemaFormat,
    };

    await provider.generateSummary("body text", false, "Go", baseOpts);
    const genPayload = requests.at(-1)!.payload;
    expect(
      (genPayload.messages as Array<Record<string, unknown>>)[0],
    ).to.deep.equal({
      role: "system",
      content: "Ollama planner",
    });
    expect(genPayload.format).to.deep.equal(sampleSchemaFormat.schema);

    await provider.chat("body text", false, [{ role: "user", content: "Go" }], {
      ...baseOpts,
      systemPrompt: " ",
      responseFormat: sampleJsonObjectFormat,
    });
    const chatPayload = requests.at(-1)!.payload;
    expect(
      (chatPayload.messages as Array<Record<string, unknown>>)[0],
    ).to.deep.equal({
      role: "system",
      content: SYSTEM_ROLE_PROMPT,
    });
    expect(chatPayload.format).to.equal("json");
  });

  it("Anthropic applies custom systemPrompt and does not send response_format", async function () {
    const provider = new AnthropicProvider();
    const baseOpts: LLMOptions = {
      apiUrl: "https://anthropic.example",
      apiKey: "k",
      model: "claude-sonnet-4-6-20260601",
      maxTokens: 1024,
      systemPrompt: "Anthropic planner",
      responseFormat: sampleSchemaFormat,
    };

    await provider.generateSummary("body text", false, "Go", baseOpts);
    const genPayload = requests.at(-1)!.payload;
    expect(genPayload.system).to.equal("Anthropic planner");
    expect(genPayload).to.not.have.property("response_format");
    expect(genPayload).to.not.have.property("text");

    await provider.chat(
      "body text",
      false,
      [{ role: "user", content: "Go" }],
      baseOpts,
    );
    const chatPayload = requests.at(-1)!.payload;
    expect(chatPayload.system).to.equal("Anthropic planner");
    expect(chatPayload).to.not.have.property("response_format");
    expect(chatPayload).to.not.have.property("text");
  });
});
