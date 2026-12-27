import { expect } from "chai";
import { config } from "../package.json";
import {
  TextResponseParser,
  type TextProtocol,
} from "../src/modules/llmproviders/shared/textTransport";
import { resolveAnthropicMaxTokens } from "../src/modules/llmproviders/shared/outputTokens";
import { LLMIncompleteError } from "../src/modules/llmproviders/shared/completion";
import { LLMService } from "../src/modules/llmService";
import {
  LLMEndpointManager,
  type LLMEndpoint,
} from "../src/modules/llmEndpointManager";
import { ProviderRegistry } from "../src/modules/llmproviders/ProviderRegistry";
import type {
  LLMOptions,
  LLMProviderResult,
} from "../src/modules/llmproviders/types";

const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
function events(
  protocol: TextProtocol,
  text: string,
  reason: "complete" | "tokens" | "context" = "complete",
): string[] {
  if (protocol === "anthropic")
    return [
      sse({
        type: "message_start",
        message: { id: "request-1", usage: { input_tokens: 8 } },
      }),
      sse({ type: "content_block_delta", delta: { type: "text_delta", text } }),
      sse({
        type: "message_delta",
        delta: {
          stop_reason:
            reason === "complete"
              ? "end_turn"
              : reason === "tokens"
                ? "max_tokens"
                : "model_context_window_exceeded",
        },
        usage: { output_tokens: 5 },
      }),
      sse({ type: "message_stop" }),
    ];
  if (protocol === "responses")
    return [
      sse({ type: "response.output_text.delta", delta: text }),
      sse({
        type:
          reason === "complete" ? "response.completed" : "response.incomplete",
        response: {
          status: reason === "complete" ? "completed" : "incomplete",
          incomplete_details: {
            reason:
              reason === "tokens"
                ? "max_output_tokens"
                : "context_window_exceeded",
          },
          usage: { input_tokens: 8, output_tokens: 5 },
        },
      }),
    ];
  if (protocol === "gemini")
    return [
      sse({ candidates: [{ content: { parts: [{ text }] } }] }),
      sse({
        candidates: [
          {
            finishReason:
              reason === "complete"
                ? "STOP"
                : reason === "tokens"
                  ? "MAX_TOKENS"
                  : "context_window_exceeded",
          },
        ],
      }),
    ];
  if (protocol === "ollama")
    return [
      JSON.stringify({ message: { content: text }, done: false }) + "\n",
      JSON.stringify({
        done: true,
        done_reason:
          reason === "complete"
            ? "stop"
            : reason === "tokens"
              ? "length"
              : "context_window_exceeded",
      }) + "\n",
    ];
  return [
    sse({ choices: [{ delta: { content: text }, finish_reason: null }] }),
    sse({
      choices: [
        {
          delta: {},
          finish_reason:
            reason === "complete"
              ? "stop"
              : reason === "tokens"
                ? "length"
                : "context_window_exceeded",
        },
      ],
    }),
    "data: [DONE]\n\n",
  ];
}

const protocols: TextProtocol[] = [
  "anthropic",
  "responses",
  "chat",
  "gemini",
  "ollama",
];
const providerIds = LLMEndpointManager.providerTypes();

describe("LLM completion", function () {
  describe("LLM completion parsing", function () {
    for (const protocol of protocols) {
      it(`${protocol}: arbitrary chunk boundaries, including CRLF, preserve text and completion`, function () {
        const parser = new TextResponseParser(protocol);
        for (const char of events(protocol, "中文\nparagraph")
          .join("")
          .replace(/\n/g, "\r\n"))
          parser.feed(char);
        expect(parser.finish()).to.include({
          text: "中文\nparagraph",
          completion: "complete",
          recovery: "none",
        });
      });
      it(`${protocol}: token limits and context exhaustion remain distinct`, function () {
        for (const reason of ["tokens", "context"] as const) {
          const parser = new TextResponseParser(protocol);
          parser.feed(events(protocol, "partial", reason).join(""));
          expect(parser.finish()).to.include({
            completion: "partial",
            recovery: reason === "tokens" ? "continue" : "none",
          });
        }
      });
      it(`${protocol}: missing terminal and timeout never become success`, function () {
        const parser = new TextResponseParser(protocol);
        const chunks = events(protocol, "partial");
        parser.feed(chunks.slice(0, protocol === "anthropic" ? 2 : 1).join(""));
        expect(parser.finish()).to.include({
          completion: "partial",
          finishReason: "missing_terminal",
        });
        expect(parser.finish(undefined, "timeout")).to.include({
          text: "partial",
          completion: "partial",
          finishReason: "transport_error",
        });
      });
      it(`${protocol}: in-band errors and malformed frames remain failures even after text`, function () {
        const parser = new TextResponseParser(protocol);
        parser.feed(
          events(protocol, "partial")
            .slice(0, protocol === "anthropic" ? 2 : 1)
            .join(""),
        );
        parser.feed(
          protocol === "ollama"
            ? JSON.stringify({ error: "overloaded" }) + "\n"
            : sse({ type: "error", error: { message: "overloaded" } }),
        );
        expect(parser.finish()).to.include({
          completion: "partial",
          finishReason: "provider_error",
        });
      });
      it(`${protocol}: a terminal event cannot hide malformed subsequent data`, function () {
        const parser = new TextResponseParser(protocol);
        parser.feed(events(protocol, "answer").join(""));
        parser.feed(
          protocol === "ollama" ? "{broken}\n" : "data: {broken}\n\n",
        );
        expect(parser.finish()).to.include({
          completion: "partial",
          finishReason: "invalid_stream",
        });
      });

      it(`${protocol}: a later normal terminal cannot erase a token-limit stop`, function () {
        const parser = new TextResponseParser(protocol);
        parser.feed(events(protocol, "partial", "tokens").join(""));
        parser.feed(events(protocol, "", "complete").join(""));
        expect(parser.finish()).to.include({
          completion: "partial",
          recovery: "continue",
        });
      });
    }

    for (const reason of ["STOP", "MAX_TOKENS"]) {
      it(
        "keeps a Gemini tool preamble partial on " + reason + " (#474)",
        function () {
          const text = { text: "I will check the paper." };
          const call = { functionCall: { name: "read_paper", args: {} } };
          const stream = new TextResponseParser("gemini");
          for (const part of [text, call]) {
            stream.feed(sse({ candidates: [{ content: { parts: [part] } }] }));
          }
          stream.feed(sse({ candidates: [{ finishReason: reason }] }));
          const json = new TextResponseParser("gemini").finish(
            JSON.stringify({
              candidates: [
                { content: { parts: [text, call] }, finishReason: reason },
              ],
            }),
          );
          for (const result of [stream.finish(), json]) {
            expect(result).to.include({
              text: text.text,
              completion: "partial",
              recovery: "none",
              finishReason: "UNEXPECTED_TOOL_CALL",
              providerFinishReason: reason,
            });
          }
        },
      );
    }

    it("accepts a short Gemini reply with a thought signature and no tool call", function () {
      const parts = [
        { thought: true, text: "Checking." },
        { text: "OK", thoughtSignature: "signed" },
      ];
      const result = new TextResponseParser("gemini").finish(
        JSON.stringify({
          candidates: [{ content: { parts }, finishReason: "STOP" }],
        }),
      );
      expect(result).to.include({ text: "OK", completion: "complete" });
    });

    it("does not infer a token limit from an unexplained incomplete Responses status", function () {
      const parser = new TextResponseParser("responses");
      const result = parser.finish(
        JSON.stringify({ status: "incomplete", output_text: "partial" }),
      );
      expect(result).to.include({
        completion: "partial",
        finishReason: "unknown_incomplete",
        recovery: "none",
      });
    });

    it("requires a reason even when a gateway sends DONE", function () {
      const parser = new TextResponseParser("chat");
      parser.feed(events("chat", "partial")[0] + "data: [DONE]\n\n");
      expect(parser.finish().completion).to.equal("partial");
    });

    it("requires Chat Completions DONE even when the last choice reports a normal stop", function () {
      const parser = new TextResponseParser("chat");
      parser.feed(events("chat", "answer").slice(0, 2).join(""));
      expect(parser.finish()).to.include({
        completion: "partial",
        finishReason: "missing_terminal",
      });
    });

    it("recognizes an SSE error event even without a type in its JSON data", function () {
      const parser = new TextResponseParser("chat");
      parser.feed(events("chat", "partial")[0]);
      parser.feed('event: error\ndata: {"message":"overloaded"}\n\n');
      expect(parser.finish()).to.include({
        completion: "partial",
        finishReason: "provider_error",
        error: "overloaded",
      });
    });

    it("does not discard a final unterminated SSE frame silently", function () {
      const parser = new TextResponseParser("anthropic");
      parser.feed(events("anthropic", "partial", "tokens").join("").trimEnd());
      expect(parser.finish()).to.include({
        completion: "partial",
        finishReason: "unfinished_frame",
      });
    });

    it("never treats malformed JSON or blocked output as complete", function () {
      for (const raw of [
        "{",
        JSON.stringify({
          choices: [
            {
              message: { content: "partial" },
              finish_reason: "content_filter",
            },
          ],
        }),
        JSON.stringify({
          choices: [{ message: { content: "" }, finish_reason: "stop" }],
        }),
      ]) {
        expect(new TextResponseParser("chat").finish(raw).completion).to.equal(
          "partial",
        );
      }
    });

    it("uses model-reported output limits and validates overrides", function () {
      expect(resolveAnthropicMaxTokens({}, 64000)).to.equal(64000);
      expect(resolveAnthropicMaxTokens({ maxTokens: 2000 }, 64000)).to.equal(
        2000,
      );
      for (const maxTokens of [0, -1, 1.5, Infinity, 65000])
        expect(() =>
          resolveAnthropicMaxTokens({ maxTokens }, 64000),
        ).to.throw();
    });
  });

  type MockRequest = {
    body?: string;
    requestObserver?: (xhr: XMLHttpRequest) => void;
    headers: Record<string, string>;
  };
  const globals = globalThis as unknown as Record<string, unknown>;

  describe("Provider and LLMService completion contract", function () {
    const originals = new Map<string, unknown>();
    let requests: Array<{ url: string; body: Record<string, unknown> }>;
    let respond: (
      protocol: TextProtocol,
      index: number,
      stream: boolean,
    ) => { raw: string; fail?: boolean; progress?: boolean };
    let prefs: Map<string, unknown>;
    const protocolFor = (id: string): TextProtocol =>
      id === "anthropic"
        ? "anthropic"
        : id === "google"
          ? "gemini"
          : id === "ollama"
            ? "ollama"
            : id === "openai" || id === "volcanoark"
              ? "responses"
              : "chat";
    let currentProvider = "anthropic";

    beforeEach(function () {
      for (const key of ["Zotero", "addon", "ztoolkit"])
        originals.set(key, globals[key]);
      requests = [];
      prefs = new Map();
      globals.addon = { data: {} };
      globals.ztoolkit = { log() {} };
      respond = (protocol) => ({ raw: events(protocol, "answer").join("") });
      globals.Zotero = {
        locale: "en-US",
        Prefs: {
          get: (k: string) => prefs.get(k),
          set: (k: string, v: unknown) => prefs.set(k, v),
          clear: (k: string) => prefs.delete(k),
        },
        HTTP: {
          request: async (
            method: string,
            url: string,
            options: MockRequest,
          ) => {
            if (method === "GET")
              return {
                status: 200,
                response: JSON.stringify({ max_tokens: 64000 }),
              };
            const body = JSON.parse(options.body || "{}");
            requests.push({ url, body });
            const stream =
              body.stream === true || url.includes(":streamGenerateContent");
            const reply = respond(
              protocolFor(currentProvider),
              requests.length - 1,
              stream,
            );
            const xhr = {
              status: 200,
              response: reply.raw,
              responseText: reply.raw,
              onprogress: undefined as (() => void) | undefined,
              abort() {},
            };
            options.requestObserver?.(xhr as unknown as XMLHttpRequest);
            if (reply.progress !== false) xhr.onprogress?.();
            if (reply.fail) throw new Error("simulated timeout");
            return xhr;
          },
        },
      };
    });

    afterEach(function () {
      for (const [key, value] of originals) globals[key] = value;
      originals.clear();
    });
    const optionsFor = (id: (typeof providerIds)[number]): LLMOptions => ({
      apiUrl: LLMEndpointManager.providerDefaults(id).apiUrl.replace(
        /^https?:\/\/[^/]+/,
        "https://completion.invalid",
      ),
      apiKey: "mock-key",
      model: "fixture",
      stream: true,
    });
    async function service(rounds = 2) {
      prefs.set(`${config.prefsPrefix}.autoContinuationRounds`, String(rounds));
      const endpoint: LLMEndpoint = {
        id: "completion-test",
        name: "Fixture",
        providerType: "anthropic",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://completion.invalid",
        apiKey: "mock-key",
        model: "fixture",
      };
      LLMEndpointManager.saveEndpoints([endpoint]);
      return LLMService.generateWithEndpoint(endpoint.id, {
        task: "summary",
        prompt: "explain every section",
        content: { kind: "text", text: "paper" },
        transport: { retry: false },
        onProgress: () => undefined,
      });
    }
    for (const id of providerIds) {
      for (const mode of ["summary", "chat"] as const) {
        const call = (options: LLMOptions): Promise<LLMProviderResult> => {
          const provider = ProviderRegistry.get(id)!;
          return mode === "summary"
            ? provider.generateSummary("paper", false, "task", options)
            : provider.chat(
                "paper",
                false,
                [{ role: "user", content: "task" }],
                options,
              );
        };
        it(`${id} ${mode}: validates streams and reads final bytes even without progress`, async function () {
          currentProvider = id;
          respond = (protocol) => ({
            raw: events(protocol, "answer").join(""),
            progress: false,
          });
          expect(await call(optionsFor(id))).to.include({
            text: "answer",
            completion: "complete",
          });
        });
        it(`${id} ${mode}: preserves partial output without reporting success on timeout`, async function () {
          currentProvider = id;
          respond = (protocol) => ({
            raw: events(protocol, "partial")
              .slice(0, protocol === "anthropic" ? 2 : 1)
              .join(""),
            fail: true,
          });
          expect(await call(optionsFor(id))).to.include({
            text: "partial",
            completion: "partial",
            finishReason: "transport_error",
          });
        });
        it(`${id} ${mode}: honors non-streaming and explicit output budgets`, async function () {
          currentProvider = id;
          respond = (protocol, _index, stream) => {
            expect(stream).to.equal(false);
            const data =
              protocol === "anthropic"
                ? {
                    content: [{ type: "text", text: "answer" }],
                    stop_reason: "end_turn",
                  }
                : protocol === "responses"
                  ? { status: "completed", output_text: "answer" }
                  : protocol === "gemini"
                    ? {
                        candidates: [
                          {
                            content: { parts: [{ text: "answer" }] },
                            finishReason: "STOP",
                          },
                        ],
                      }
                    : protocol === "ollama"
                      ? {
                          message: { content: "answer" },
                          done: true,
                          done_reason: "stop",
                        }
                      : {
                          choices: [
                            {
                              message: { content: "answer" },
                              finish_reason: "stop",
                            },
                          ],
                        };
            return { raw: JSON.stringify(data) };
          };
          expect(
            await call({ ...optionsFor(id), stream: false, maxTokens: 1234 }),
          ).to.include({
            completion: "complete",
            text: "answer",
            maxOutputTokens: 1234,
          });
        });
      }
    }

    it("continues valid token truncation, retains the complete previous answer and publishes its final reason", async function () {
      currentProvider = "anthropic";
      const first =
        "start of answer\n" + "x".repeat(13000) + "\nlast paragraph";
      respond = (protocol, index) => ({
        raw: events(
          protocol,
          index === 0 ? first : "\nremaining sections",
          index === 0 ? "tokens" : "complete",
        ).join(""),
      });
      const response = await service();
      expect(response).to.include({
        completion: "complete",
        finishReason: "end_turn",
        text: first + "\nremaining sections",
        maxOutputTokens: 64000,
      });
      expect(JSON.stringify(requests[1].body)).to.include("start of answer");
      expect(requests).to.have.length(2);
    });
    for (const scenario of [
      "disabled",
      "exhausted",
      "context",
      "timeout",
      "empty",
      "repeat",
    ] as const) {
      it(`does not expose a successful service response for ${scenario}`, async function () {
        currentProvider = "anthropic";
        respond = (protocol, index) => ({
          raw: events(
            protocol,
            index === 0
              ? "partial original answer"
              : scenario === "empty"
                ? ""
                : scenario === "repeat"
                  ? "partial original answer"
                  : ` more ${index}`,
            scenario === "context"
              ? "context"
              : index > 0 && (scenario === "empty" || scenario === "repeat")
                ? "complete"
                : "tokens",
          ).join(""),
          fail: scenario === "timeout",
        });
        let error: unknown;
        try {
          await service(scenario === "disabled" ? 0 : 2);
        } catch (caught) {
          error = caught;
        }
        expect(error).to.be.instanceOf(LLMIncompleteError);
        expect((error as LLMIncompleteError).response.completion).to.equal(
          "partial",
        );
        expect((error as LLMIncompleteError).response.text).to.include(
          "partial original answer",
        );
        expect(requests.length).to.be.at.most(3);
        if (scenario === "context")
          expect((error as LLMIncompleteError).response.finishReason).to.equal(
            "model_context_window_exceeded",
          );
      });
    }

    it("user cancellation is never converted to a partial success", async function () {
      const controller = new AbortController();
      respond = (protocol) => {
        controller.abort();
        return { raw: events(protocol, "partial").join("") };
      };
      let error: unknown;
      try {
        await ProviderRegistry.get("anthropic")!.generateSummary(
          "paper",
          false,
          "task",
          { ...optionsFor("anthropic"), abortSignal: controller.signal },
        );
      } catch (caught) {
        error = caught;
      }
      expect(error)
        .to.be.instanceOf(Error)
        .and.have.property("name", "LLMRequestAbortError");
    });

    it("derives the OpenAI PDF endpoint without duplicating the version path", async function () {
      currentProvider = "openai";
      for (const suffix of [
        "",
        "/v1",
        "/v1/",
        "/v1/chat/completions",
        "/v1/responses",
      ]) {
        await ProviderRegistry.get("openai")!.generateSummary(
          "YQ==",
          true,
          "task",
          {
            ...optionsFor("openai"),
            apiUrl: `https://completion.invalid${suffix}`,
          },
        );
        expect(requests[requests.length - 1].url).to.equal(
          "https://completion.invalid/v1/responses",
        );
      }
    });

    it("retains HTTP status and provider details for ordinary retry routing", async function () {
      Zotero.HTTP.request = async () => {
        throw Object.assign(new Error("request failed"), {
          xmlhttp: {
            status: 429,
            response: JSON.stringify({
              error: { message: "rate limit exceeded" },
            }),
          },
        });
      };
      let caught: unknown;
      try {
        await ProviderRegistry.get("openai")!.generateSummary(
          "paper",
          false,
          "task",
          optionsFor("openai"),
        );
      } catch (error) {
        caught = error;
      }
      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message)
        .to.include("429")
        .and.include("rate limit exceeded");
    });

    it("fails over generateWithPreferredEndpoint and chatWithPreferredEndpoint A(401) -> B(200) while keeping generateWithEndpoint fixed (P1-1)", async function () {
      const epA: LLMEndpoint = {
        id: "ep-a",
        name: "A",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://a.invalid/v1/chat/completions",
        apiKey: "ka",
        model: "ma",
      };
      const epB: LLMEndpoint = {
        id: "ep-b",
        name: "B",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://b.invalid/v1/chat/completions",
        apiKey: "kb",
        model: "mb",
      };
      LLMEndpointManager.saveEndpoints([epA, epB]);
      LLMEndpointManager.setRoutingStrategy("priority");
      Zotero.Prefs.set("extensions.zotero.zotero-aiuto.maxApiSwitchCount", "2");

      const called: string[] = [];
      Zotero.HTTP.request = async (_method, url) => {
        called.push(url);
        if (url.includes("a.invalid")) {
          throw Object.assign(new Error("HTTP 401: bad key"), {
            status: 401,
            xmlhttp: {
              status: 401,
              response: JSON.stringify({ error: { message: "bad key" } }),
            },
          });
        }
        return {
          status: 200,
          response: events("chat", "from-b", "complete").join(""),
        } as unknown as XMLHttpRequest;
      };

      const genRes = await LLMService.generateWithPreferredEndpoint(epA.id, {
        task: "summary",
        prompt: "hi",
        content: { kind: "text", text: "doc" },
      });
      expect(genRes.endpointId).to.equal(epB.id);
      expect(genRes.text).to.equal("from-b");
      expect(called).to.deep.equal([epA.apiUrl, epB.apiUrl]);

      called.length = 0;
      const chatRes = await LLMService.chatWithPreferredEndpoint(epA.id, {
        content: { kind: "text", text: "doc" },
        conversation: [{ role: "user", content: "hi" }],
      });
      expect(chatRes.endpointId).to.equal(epB.id);
      expect(called).to.deep.equal([epA.apiUrl, epB.apiUrl]);

      // Template-bound endpoint must NOT fail over to epB
      called.length = 0;
      let fixedFailed = false;
      try {
        await LLMService.generateWithEndpoint(epA.id, {
          task: "summary",
          prompt: "hi",
          content: { kind: "text", text: "doc" },
        });
      } catch {
        fixedFailed = true;
      }
      expect(fixedFailed).to.equal(true);
      expect(called).to.deep.equal([epA.apiUrl, epA.apiUrl]);
    });

    it("rethrows structured output unsupported error immediately without retrying or failing over (P1-1)", async function () {
      const epA: LLMEndpoint = {
        id: "ep-a",
        name: "A",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://a.invalid/v1/chat/completions",
        apiKey: "ka",
        model: "ma",
      };
      const epB: LLMEndpoint = {
        id: "ep-b",
        name: "B",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://b.invalid/v1/chat/completions",
        apiKey: "kb",
        model: "mb",
      };
      LLMEndpointManager.saveEndpoints([epA, epB]);
      LLMEndpointManager.setRoutingStrategy("priority");
      Zotero.Prefs.set("extensions.zotero.zotero-aiuto.maxApiSwitchCount", "3");

      const called: string[] = [];
      Zotero.HTTP.request = async (_method, url) => {
        called.push(url);
        throw Object.assign(new Error("HTTP 400: json_schema not supported"), {
          status: 400,
          xmlhttp: {
            status: 400,
            response: JSON.stringify({
              error: {
                message: "response_format json_schema is not supported",
              },
            }),
          },
        });
      };

      let caught: unknown;
      try {
        await LLMService.chatWithPreferredEndpoint(epA.id, {
          content: { kind: "text", text: "doc" },
          conversation: [{ role: "user", content: "plan" }],
          generation: {
            responseFormat: {
              type: "json_schema",
              name: "chapter_plan",
              schema: { type: "object" },
              strict: true,
            },
          },
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).to.be.instanceOf(Error);
      expect((caught as Error).message).to.include("json_schema");
      expect(called).to.deep.equal([epA.apiUrl]);
    });

    it("fails over ordinary requests without responseFormat even when error mentions Invalid request schema (P1-1)", async function () {
      const epA: LLMEndpoint = {
        id: "ep-a",
        name: "A",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://a.invalid/v1/chat/completions",
        apiKey: "ka",
        model: "ma",
      };
      const epB: LLMEndpoint = {
        id: "ep-b",
        name: "B",
        providerType: "openai-compat",
        enabled: true,
        createdAt: "",
        updatedAt: "",
        apiUrl: "https://b.invalid/v1/chat/completions",
        apiKey: "kb",
        model: "mb",
      };
      LLMEndpointManager.saveEndpoints([epA, epB]);
      LLMEndpointManager.setRoutingStrategy("priority");
      Zotero.Prefs.set("extensions.zotero.zotero-aiuto.maxApiSwitchCount", "3");

      const called: string[] = [];
      Zotero.HTTP.request = async (_method, url) => {
        called.push(url);
        if (url === epA.apiUrl) {
          throw Object.assign(
            new Error(
              "HTTP 400: Invalid request schema: messages[0].content must be a string",
            ),
            {
              status: 400,
              xmlhttp: {
                status: 400,
                response: JSON.stringify({
                  error: {
                    message:
                      "Invalid request schema: messages[0].content must be a string",
                  },
                }),
              },
            },
          );
        }
        return {
          status: 200,
          response: JSON.stringify({
            choices: [
              { message: { content: "ok-from-b" }, finish_reason: "stop" },
            ],
          }),
        } as unknown as XMLHttpRequest;
      };

      const res = await LLMService.generate({
        task: "summary",
        prompt: "Summarize",
        content: { kind: "text", text: "doc" },
        transport: { stream: false },
      });

      expect(res.text).to.equal("ok-from-b");
      expect(res.endpointId).to.equal(epB.id);
      expect(called).to.deep.equal([epA.apiUrl, epB.apiUrl]);
    });
  });
});
