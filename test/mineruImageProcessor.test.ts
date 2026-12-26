import { expect } from "chai";
import {
  PDFExtractor,
  DEFAULT_MAX_TEXT_CHARS,
} from "../src/modules/pdfExtractor";
import {
  buildMineruMultimodalParts,
  compressImageForLlm,
  inspectImageMetadata,
  stripMineruImagesToText,
} from "../src/modules/mineruImageProcessor";

function png(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(24);
  bytes.set([137, 80, 78, 71], 0);
  bytes.set([73, 72, 68, 82], 12);
  new DataView(bytes.buffer).setUint32(16, width);
  new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}

describe("MinerU markdown and image processing", function () {
  it("preserves line structure and markdown indentation", function () {
    expect(PDFExtractor.cleanText("a  b\r\nc\td\r\n\r\n\r\ne")).to.equal(
      "a b\nc d\n\ne",
    );
    const md = "# Head\n\n  - item\n\n| a | b |\n|---|---|\n\n$$\nx + y\n$$";
    expect(PDFExtractor.cleanMarkdownText(md)).to.equal(md);
  });

  it("respects configured limits, boundaries, and unclosed blocks", function () {
    expect(PDFExtractor.truncateTextWithMeta("abc", 0).truncated).to.equal(
      false,
    );
    const content = "x".repeat(85) + "\n\n" + "y".repeat(40);
    expect(PDFExtractor.truncateTextWithMeta(content, 100).text).to.equal(
      "x".repeat(85) + "\n\n...",
    );
    const title = "x".repeat(82) + "\n# Heading\n" + "y".repeat(40);
    expect(PDFExtractor.truncateTextWithMeta(title, 100).text).to.equal(
      "x".repeat(82) + "\n\n...",
    );
    for (const delimiter of ["```", "$$"]) {
      const block =
        "x".repeat(80) +
        "\n" +
        delimiter +
        "\n" +
        "z".repeat(50) +
        "\n" +
        delimiter;
      expect(PDFExtractor.truncateTextWithMeta(block, 100).text).to.equal(
        "x".repeat(80) + "\n\n...",
      );
    }
    expect(
      PDFExtractor.truncateTextWithMeta("a".repeat(DEFAULT_MAX_TEXT_CHARS + 1))
        .truncated,
    ).to.equal(true);
  });

  it("reads PNG, GIF, JPEG and all WebP headers", function () {
    expect(inspectImageMetadata(png(321, 123))).to.deep.equal({
      mimeType: "image/png",
      width: 321,
      height: 123,
    });
    expect(
      inspectImageMetadata(
        new Uint8Array([71, 73, 70, 56, 57, 97, 64, 0, 128, 0]),
      ),
    ).to.deep.equal({ mimeType: "image/gif", width: 64, height: 128 });
    expect(
      inspectImageMetadata(
        new Uint8Array([255, 216, 255, 192, 0, 7, 8, 0, 64, 0, 128]),
      ),
    ).to.deep.equal({ mimeType: "image/jpeg", width: 128, height: 64 });
    const webp = new Uint8Array(30);
    webp.set(new TextEncoder().encode("RIFF"), 0);
    webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
    webp[24] = 99;
    webp[27] = 199;
    expect(inspectImageMetadata(webp)).to.deep.equal({
      mimeType: "image/webp",
      width: 100,
      height: 200,
    });
    webp.set(new TextEncoder().encode("VP8L"), 12);
    webp[20] = 47;
    webp[21] = 63;
    webp[22] = 192;
    webp[23] = 31;
    webp[24] = 0;
    expect(inspectImageMetadata(webp)).to.deep.equal({
      mimeType: "image/webp",
      width: 64,
      height: 128,
    });
    webp.set(new TextEncoder().encode("VP8 "), 12);
    webp.set([0x9d, 1, 0x2a, 64, 0, 128, 0], 23);
    expect(inspectImageMetadata(webp)).to.deep.equal({
      mimeType: "image/webp",
      width: 64,
      height: 128,
    });
  });

  it("interleaves images, records placeholders, and ignores fenced references", async function () {
    const md =
      "start ![one](images/a%20b.png) middle ![tiny](tiny.png) ![gone](gone.png) end\n```\n![code](none.png)\n```";
    const result = await buildMineruMultimodalParts(md, [
      { relativePath: "images/a b.png", data: png(100, 100) },
      { relativePath: "tiny.png", data: png(63, 100) },
    ]);
    expect(result.stats).to.include({
      totalReferenced: 3,
      includedImages: 1,
      skippedTiny: 1,
      skippedMissing: 1,
    });
    expect(result.parts.map((p) => p.type)).to.deep.equal([
      "text",
      "image",
      "text",
    ]);
    expect(result.textOnlyFallback)
      .to.contain("[图片未发送: one]")
      .and.contain("[已忽略小图: tiny]")
      .and.contain("[图片缺失: gone]")
      .and.contain("![code](none.png)");
    expect(stripMineruImagesToText(result.parts)).to.equal(
      result.textOnlyFallback,
    );
    expect(
      (await buildMineruMultimodalParts(md, [], { includeImages: false }))
        .parts,
    ).to.deep.equal([{ type: "text", text: md }]);
  });

  it("uniformly samples images deterministically and invokes compression", async function () {
    const assets = Array.from({ length: 25 }, (_, i) => ({
      relativePath: `${i}.png`,
      data: png(100, 100),
    }));
    const md = assets.map((_, i) => `![${i}](${i}.png)`).join("\n");
    let calls = 0;
    const opts = {
      compressImage: async (bytes: Uint8Array, mimeType: string) => {
        calls++;
        return { bytes, mimeType, resized: true };
      },
    };
    const a = await buildMineruMultimodalParts(md, assets, opts);
    const b = await buildMineruMultimodalParts(md, assets, opts);
    expect(a).to.deep.equal(b);
    expect(a.stats).to.include({
      includedImages: 20,
      skippedOverLimit: 5,
      resizedImages: 20,
    });
    expect(calls).to.equal(40);
    const labels = a.parts
      .filter((p) => p.type === "image")
      .map((p) => p.label);
    expect(labels[0]).to.equal("0");
    expect(labels[19]).to.equal("24");
    let resized = false;
    await compressImageForLlm(png(2000, 1000), "image/png", {
      resizeImage: async (bytes, mimeType) => {
        resized = true;
        return { bytes, mimeType, resized: true };
      },
    });
    expect(resized).to.equal(true);
  });
});
