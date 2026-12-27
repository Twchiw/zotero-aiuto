import { expect } from "chai";
import { PDFDocument } from "@cantoo/pdf-lib";
import {
  mergeMineruChunkDocuments,
  planPdfPageRanges,
  splitPdfForMineru,
} from "../src/modules/mineruPdfSplitter";
import { scanMineruImages } from "../src/modules/mineruMarkdownImages";

describe("MinerU PDF splitting", function () {
  it("plans balanced page ranges and size limits", function () {
    for (const [pages, counts] of [
      [1, [1]],
      [200, [200]],
      [201, [101, 100]],
      [205, [103, 102]],
      [393, [131, 131, 131]],
      [607, [152, 152, 152, 151]],
    ] as Array<[number, number[]]>) {
      expect(
        planPdfPageRanges(pages, 100).map(
          (range) => range.endPage - range.startPage + 1,
        ),
      ).to.deep.equal(counts);
    }
    expect(planPdfPageRanges(100, 181 * 1024 * 1024)).to.deep.equal([
      { startPage: 1, endPage: 50 },
      { startPage: 51, endPage: 100 },
    ]);
  });

  it("splits a real PDF and keeps an invalid PDF intact", async function () {
    const globals = globalThis as any;
    const previous = globals.ztoolkit;
    globals.ztoolkit = { log() {} };
    try {
      const pdf = await PDFDocument.create();
      for (let i = 0; i < 205; i++) pdf.addPage([200 + i, 300]);
      const data = await pdf.save();
      const split = await splitPdfForMineru(data);
      expect(split.wasSplit).to.equal(true);
      const first = await PDFDocument.load(split.chunks[0].data);
      const second = await PDFDocument.load(split.chunks[1].data);
      expect([first.getPageCount(), second.getPageCount()]).to.deep.equal([
        103, 102,
      ]);
      expect(second.getPage(0).getWidth()).to.equal(303);
      const stub = new Uint8Array([37, 80, 68, 70]);
      expect((await splitPdfForMineru(stub)).chunks[0].data).to.equal(stub);
    } finally {
      globals.ztoolkit = previous;
    }
  });

  it("prefixes local images while preserving code and external references", function () {
    const md =
      '![x](images/fig%201.png?v=1#top "title")\n![x](<images/a.jpg> "t")\n![x](https://example.org/a)\n```\n![x](images/a.jpg)\n```';
    const doc = {
      markdown: md,
      assets: [{ relativePath: "images/a.jpg", data: new Uint8Array([1]) }],
      missingAssetPaths: ["images/missing.jpg"],
    };
    expect(mergeMineruChunkDocuments([doc])).to.equal(doc);
    const merged = mergeMineruChunkDocuments([doc, doc]);
    expect(merged.assets.map((asset) => asset.relativePath)).to.deep.equal([
      "part-1/images/a.jpg",
      "part-2/images/a.jpg",
    ]);
    expect(merged.missingAssetPaths).to.deep.equal([
      "part-1/images/missing.jpg",
      "part-2/images/missing.jpg",
    ]);
    expect(merged.markdown).to.contain(
      '![x](part-1/images/fig%201.png?v=1#top "title")',
    );
    expect(merged.markdown).to.contain('![x](<part-2/images/a.jpg> "t")');
    expect(merged.markdown).to.contain("```\n![x](images/a.jpg)\n```");
    expect(merged.markdown).to.contain("![x](https://example.org/a)");
  });

  it("handles empty ranges, CRLF, empty documents and invalid fence openers", function () {
    expect(planPdfPageRanges(0, 0)).to.deep.equal([
      { startPage: 1, endPage: 0 },
    ]);
    expect(planPdfPageRanges(1, 181 * 1024 * 1024)).to.deep.equal([
      { startPage: 1, endPage: 1 },
    ]);
    expect(mergeMineruChunkDocuments([])).to.deep.equal({
      markdown: "",
      assets: [],
    });
    const merged = mergeMineruChunkDocuments([
      { markdown: "", assets: [] },
      { markdown: "```code``` ![fig](images/a.png)\r\n![x](<>)", assets: [] },
      { markdown: "", assets: [] },
    ]);
    expect(merged.markdown).to.equal(
      "```code``` ![fig](part-2/images/a.png)\n![x](<>)",
    );
    const crlf = "line1\r\n![a](images/a.png)\r\n![b](images/b.png)\r\n";
    const refs = scanMineruImages(crlf);
    expect(refs).to.have.length(2);
    expect(crlf.slice(refs[0].start, refs[0].end)).to.equal(
      "![a](images/a.png)",
    );
    expect(crlf.slice(refs[1].start, refs[1].end)).to.equal(
      "![b](images/b.png)",
    );
  });

  it("splits empty-password encrypted PDFs and preserves password-protected originals", async function () {
    const globals = globalThis as any;
    const previous = globals.ztoolkit;
    globals.ztoolkit = { log() {} };
    try {
      for (const password of ["", "secret"]) {
        const pdf = await PDFDocument.create();
        for (let i = 0; i < 201; i++) pdf.addPage();
        pdf.encrypt({ userPassword: password, ownerPassword: "owner" });
        const bytes = await pdf.save();
        const result = await splitPdfForMineru(bytes);
        expect(result.wasSplit).to.equal(!password);
        if (password) expect(result.chunks[0].data).to.equal(bytes);
        else
          for (const chunk of result.chunks)
            expect(
              (await PDFDocument.load(chunk.data)).getPageCount(),
            ).to.be.greaterThan(0);
      }
    } finally {
      globals.ztoolkit = previous;
    }
  });

  it("aborts when cancellation occurs while copying pages", async function () {
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    const bytes = await pdf.save();
    const controller = new AbortController();
    const original = PDFDocument.prototype.copyPages;
    PDFDocument.prototype.copyPages = async function (...args) {
      const result = await original.apply(this, args);
      controller.abort();
      return result;
    };
    try {
      let error: unknown;
      try {
        await splitPdfForMineru(bytes, controller.signal);
      } catch (caught) {
        error = caught;
      }
      expect((error as Error).name).to.equal("LLMRequestAbortError");
    } finally {
      PDFDocument.prototype.copyPages = original;
    }
  });
});
