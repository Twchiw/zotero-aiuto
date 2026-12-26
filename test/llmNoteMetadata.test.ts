import { expect } from "chai";
import {
  LLMNoteMetadataService,
  type LLMNoteMetadata,
} from "../src/modules/llmNoteMetadata";

function metadata(blockId: string): LLMNoteMetadata {
  return {
    schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK",
    version: 1,
    blockId,
    task: "summary",
    endpointId: "endpoint-a",
    providerId: "openai",
    providerName: "OpenAI Primary",
    modelId: "gpt-5",
    generatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function decodeBase64UrlJson(encoded: string): Record<string, unknown> {
  const padded = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padLength = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + "=".repeat(padLength));
  const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
}

describe("LLMNoteMetadataService", function () {
  it("builds normalized metadata from an LLM response", function () {
    const built = LLMNoteMetadataService.fromResponse("custom", {
      text: "Hello",
      endpointId: "ep-1",
      providerId: "openai",
      providerName: "OpenAI Primary",
      model: "gpt-5",
      generatedAt: "2026-02-03T04:05:06.000Z",
      warnings: [],
      finishReason: "stop",
      maxOutputTokens: 4096,
    });

    expect(built).to.include({
      schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK",
      version: 1,
      task: "custom",
      endpointId: "ep-1",
      providerId: "openai",
      providerName: "OpenAI Primary",
      modelId: "gpt-5",
      generatedAt: "2026-02-03T04:05:06.000Z",
      finishReason: "stop",
      maxOutputTokens: 4096,
    });
    expect(built.blockId).to.match(/^llm-custom-/);

    const fallback = LLMNoteMetadataService.fromResponse("summary", null);
    expect(fallback.providerId).to.equal("unknown");
    expect(fallback.providerName).to.equal("Unknown provider");
    expect(fallback.modelId).to.equal(undefined);
  });

  it("wraps HTML with comment markers and visible source block after heading", function () {
    const html = "<h2>AI 总结</h2><div>Visible content</div>";
    const wrapped = LLMNoteMetadataService.wrapHtml(html, metadata("block-a"));

    expect(wrapped).to.contain(
      "<!-- ZOTERO_AIUTO_LLM_BLOCK_BEGIN::v1::block-a::",
    );
    expect(wrapped).to.contain(
      "<!-- ZOTERO_AIUTO_LLM_BLOCK_END::v1::block-a::",
    );

    const metaMatch = wrapped.match(
      /<!-- ZOTERO_AIUTO_LLM_META_B64URL::v1::([A-Za-z0-9_-]+) -->/,
    );
    expect(metaMatch?.[1]).to.be.a("string");
    expect(decodeBase64UrlJson(metaMatch![1])).to.include({
      blockId: "block-a",
      endpointId: "endpoint-a",
      providerId: "openai",
      providerName: "OpenAI Primary",
      modelId: "gpt-5",
    });

    expect(wrapped).to.contain('data-zotero-aiuto-llm-source="v1"');
    expect(wrapped).to.contain("AI 来源：");
    expect(wrapped).to.contain("供应商：OpenAI Primary");
    expect(wrapped).to.contain("· 模型：gpt-5");

    const titleIndex = wrapped.indexOf("<h2>AI 总结</h2>");
    const sourceIndex = wrapped.indexOf('data-zotero-aiuto-llm-source="v1"');
    const bodyIndex = wrapped.indexOf("<div>Visible content</div>");
    expect(titleIndex).to.be.greaterThan(-1);
    expect(titleIndex).to.be.lessThan(sourceIndex);
    expect(sourceIndex).to.be.lessThan(bodyIndex);
  });

  it("inserts visible metadata after heading even with leading HTML comments", function () {
    const planComment = '<!-- zab:template-plan:{"templateId":"deep-read"} -->';
    const otherComment = "<!-- leading comment -->";
    const html = [
      planComment,
      otherComment,
      "<h1>[精读] Paper</h1>",
      "<!-- zab:slot:ch1:done --><h2>1. 引言</h2><p>Body</p><!-- zab:slot:ch1:end -->",
    ].join("\n");

    const wrapped = LLMNoteMetadataService.wrapHtml(html, metadata("block-c"));
    const planIndex = wrapped.indexOf(planComment);
    const otherCommentIndex = wrapped.indexOf(otherComment);
    const titleIndex = wrapped.indexOf("<h1>[精读] Paper</h1>");
    const sourceIndex = wrapped.indexOf('data-zotero-aiuto-llm-source="v1"');
    const slotIndex = wrapped.indexOf("<!-- zab:slot:ch1:done -->");

    expect(planIndex).to.be.greaterThan(-1);
    expect(planIndex).to.be.lessThan(otherCommentIndex);
    expect(otherCommentIndex).to.be.lessThan(titleIndex);
    expect(titleIndex).to.be.lessThan(sourceIndex);
    expect(sourceIndex).to.be.lessThan(slotIndex);

    const withLeadingBody = "<p>Intro</p>\n<h2>Later Heading</h2>";
    const fallbackWrapped = LLMNoteMetadataService.wrapHtml(
      withLeadingBody,
      metadata("block-d"),
    );
    expect(
      fallbackWrapped.indexOf('data-zotero-aiuto-llm-source="v1"'),
    ).to.be.lessThan(fallbackWrapped.indexOf("<p>Intro</p>"));
  });
});
