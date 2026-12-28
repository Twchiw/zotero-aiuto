import { expect } from "chai";
import JSZip from "jszip";
import { PDFDocument } from "@cantoo/pdf-lib";
import { mergeMineruChunkDocuments } from "../src/modules/mineruPdfSplitter";
import { MineruClient } from "../src/modules/mineruIntegration";
import { getMineruServiceConfig } from "../src/modules/mineruConfig";
import { PDFExtractor } from "../src/modules/pdfExtractor";
import { buildMineruMultimodalParts } from "../src/modules/mineruImageProcessor";
import {
  MineruMarkdownSaver,
  type MineruMarkdownAsset,
} from "../src/modules/mineruMarkdownSaver";

describe("MinerU service selection and extraction", function () {
  const globals = globalThis as unknown as Record<string, unknown>;
  const markdown = "# OCR evidence\n![Figure](images/figure.png)";
  const pdfBytes = new Uint8Array([37, 80, 68, 70]);
  const imageBytes = new Uint8Array([137, 80, 78, 71]);
  let previous: Record<string, unknown>;
  let values: Record<string, unknown>;
  let requests: Array<{ url: string; options: RequestInit }>;
  let archive: Uint8Array;
  let paper: Zotero.Item;
  let getPdfs: typeof PDFExtractor.getAllPdfAttachments;
  let readCache: typeof MineruMarkdownSaver.readCachedDocument;
  let enabled: typeof MineruMarkdownSaver.isSaveEnabled;
  let save: typeof MineruMarkdownSaver.save;
  let saveCount: number;
  let savedAssets: MineruMarkdownAsset[];

  beforeEach(async function () {
    previous = Object.fromEntries(
      [
        "Zotero",
        "IOUtils",
        "addon",
        "fetch",
        "ztoolkit",
        "setImmediate",
        "setTimeout",
        "FormData",
        "Blob",
        "PathUtils",
        "Services",
        "Ci",
      ].map((key) => [key, globals[key]]),
    );
    globals.setImmediate = (callback: () => void) => setTimeout(callback, 0);
    values = {
      mineruServiceMode: "custom",
      mineruCustomApiUrl: "http://127.0.0.1:8000/proxy/",
      mineruCustomApiFormat: "file-parse",
      mineruApiKey: "fixture-official-key",
    };
    requests = [];
    saveCount = 0;
    savedAssets = [];
    const pdf = {
      id: 2,
      dateAdded: "2026-01-01T00:00:00Z",
      attachmentContentType: "application/pdf",
      getField: () => "Fixture PDF",
      getFilePathAsync: async () => "/fixture/paper.pdf",
    } as unknown as Zotero.Item;
    paper = { id: 1, getAttachments: () => [2] } as Zotero.Item;
    globals.Zotero = {
      Prefs: {
        get: (key: string) => values[key.slice(key.lastIndexOf(".") + 1)],
      },
      Items: { getAsync: async () => pdf },
    };
    globals.addon = { data: {} };
    globals.ztoolkit = { log: () => {} };
    globals.IOUtils = { read: async () => pdfBytes };
    getPdfs = PDFExtractor.getAllPdfAttachments;
    readCache = MineruMarkdownSaver.readCachedDocument;
    enabled = MineruMarkdownSaver.isSaveEnabled;
    save = MineruMarkdownSaver.save;
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    MineruMarkdownSaver.readCachedDocument = async () => null;
    MineruMarkdownSaver.isSaveEnabled = () => true;
    MineruMarkdownSaver.save = async (_item, _markdown, assets) => {
      saveCount++;
      savedAssets = assets || [];
      return {};
    };
    const zip = new JSZip();
    zip.file("document/auto/document.md", markdown);
    zip.file("document/auto/images/figure.png", imageBytes);
    archive = await zip.generateAsync({ type: "uint8array" });
    mockFetch(() => {
      throw new Error("Unexpected network request");
    });
  });

  afterEach(function () {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globals[key];
      else globals[key] = value;
    }
    PDFExtractor.getAllPdfAttachments = getPdfs;
    MineruMarkdownSaver.readCachedDocument = readCache;
    MineruMarkdownSaver.isSaveEnabled = enabled;
    MineruMarkdownSaver.save = save;
  });

  function mockFetch(
    handler: (
      url: string,
      options: RequestInit,
    ) => Response | Promise<Response>,
  ) {
    globals.fetch = async (url: string, options: RequestInit = {}) => {
      requests.push({ url, options });
      expect(options.signal).to.be.instanceOf(AbortSignal);
      return await handler(url, options);
    };
  }

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json" },
    });
  }

  function zipResponse(): Response {
    return new Response(new Uint8Array(archive), {
      headers: { "Content-Type": "application/zip" },
    });
  }

  async function rejects(promise: Promise<unknown>, message: string) {
    let error: unknown;
    try {
      await promise;
    } catch (caught) {
      error = caught;
    }
    expect(error).to.be.instanceOf(Error);
    expect((error as Error).message).to.contain(message);
    return error as Error;
  }

  it("keeps the official service as the default and requires its key", function () {
    delete values.mineruServiceMode;
    values.mineruCustomApiKey = "fixture-custom-key";
    expect(getMineruServiceConfig()).to.deep.equal({
      apiUrl: "https://mineru.net/api/v4",
      apiFormat: "v4",
      apiKey: "fixture-official-key",
    });
    values.mineruApiKey = "  ";
    expect(getMineruServiceConfig).to.throw("mineru-error-api-key-missing");
  });

  for (const [format, address, expected] of [
    [
      "file-parse",
      " http://127.0.0.1:8000/proxy/file_parse/ ",
      "http://127.0.0.1:8000/proxy",
    ],
    ["v1", "http://127.0.0.1:8000/proxy/", "http://127.0.0.1:8000/proxy/v1"],
    ["v1", "http://127.0.0.1:8000/proxy/v1/", "http://127.0.0.1:8000/proxy/v1"],
    [
      "v4",
      "https://example.invalid/proxy/",
      "https://example.invalid/proxy/api/v4",
    ],
    [
      "v4",
      "https://example.invalid/proxy/api/v4/",
      "https://example.invalid/proxy/api/v4",
    ],
    [
      "v4.1.7",
      "http://127.0.0.1:8000/proxy/",
      "http://127.0.0.1:8000/proxy/v1",
    ],
    [
      "v4.1.7",
      "http://127.0.0.1:8000/proxy/v1/",
      "http://127.0.0.1:8000/proxy/v1",
    ],
  ]) {
    it(`accepts the ${format} address ${address} without duplicating paths`, function () {
      values.mineruCustomApiFormat = format;
      values.mineruCustomApiUrl = address;
      expect(getMineruServiceConfig().apiUrl).to.equal(expected);
    });
  }

  for (const address of [
    "",
    "localhost:8000",
    "ftp://example.invalid",
    "https://user:password@example.invalid",
    "http://localhost:8000?key=secret",
    "http://localhost:8000#parse",
  ]) {
    it(`rejects the invalid custom address ${address || "(empty)"} before any network request`, async function () {
      values.mineruCustomApiUrl = address;
      await rejects(
        MineruClient.extractMarkdown(paper),
        "mineru-error-server-url-",
      );
      expect(requests).to.have.length(0);
      expect(saveCount).to.equal(0);
    });
  }

  it("routes a custom server with no key through PDF extraction and preserves Markdown images", async function () {
    delete values.mineruApiKey;
    mockFetch(async (url, options) => {
      expect(url).to.equal("http://127.0.0.1:8000/proxy/file_parse");
      expect(options.method).to.equal("POST");
      const headers = new Headers(options.headers);
      expect(headers.has("Authorization")).to.equal(false);
      expect(headers.has("Content-Type")).to.equal(false);
      const body = options.body as FormData;
      expect(body).to.be.instanceOf(FormData);
      expect(body.get("return_md")).to.equal("true");
      expect(body.get("return_images")).to.equal("true");
      expect(body.get("response_format_zip")).to.equal("true");
      expect(body.has("backend")).to.equal(false);
      const file = body.get("files") as File;
      expect(file.name).to.equal("document.pdf");
      expect(file.type).to.equal("application/pdf");
      expect(new Uint8Array(await file.arrayBuffer())).to.deep.equal(pdfBytes);
      return zipResponse();
    });
    expect(await PDFExtractor.extractTextFromItem(paper, "mineru")).to.equal(
      markdown,
    );
    expect(
      await PDFExtractor.extractTextWithMetaFromItem(paper, "mineru"),
    ).to.deep.equal({
      content: markdown,
      source: "mineru-markdown",
      assets: [{ relativePath: "images/figure.png", data: imageBytes }],
      missingAssetPaths: undefined,
    });
    expect(requests).to.have.length(2);
    expect(saveCount).to.equal(2);
    expect(savedAssets).to.deep.equal([
      { relativePath: "images/figure.png", data: imageBytes },
    ]);
  });

  it("retains in-memory images when saving is disabled", async function () {
    MineruMarkdownSaver.isSaveEnabled = () => false;
    mockFetch(() => zipResponse());
    expect(await MineruClient.extractDocument(paper)).to.deep.equal({
      markdown,
      assets: [{ relativePath: "images/figure.png", data: imageBytes }],
    });
    expect(saveCount).to.equal(0);
  });

  it("retries saving in memory without another MinerU request", async function () {
    mockFetch(() => zipResponse());
    let calls = 0;
    MineruMarkdownSaver.save = async (_item, content) => {
      expect(content).to.equal(markdown);
      if (++calls === 1) throw new Error("disk unavailable");
      return {};
    };
    expect(await PDFExtractor.extractTextFromItem(paper, "mineru")).to.equal(
      markdown,
    );
    expect(calls).to.equal(2);
    expect(requests).to.have.length(1);
  });

  it("does not retry a save after cancellation", async function () {
    mockFetch(() => zipResponse());
    const controller = new AbortController();
    let calls = 0;
    MineruMarkdownSaver.save = async () => {
      calls++;
      controller.abort();
      throw new Error("save interrupted");
    };
    let failure: any;
    try {
      await MineruClient.extractMarkdown(paper, undefined, {
        abortSignal: controller.signal,
      });
    } catch (error) {
      failure = error;
    }
    expect(failure?.name).to.equal("LLMRequestAbortError");
    expect(calls).to.equal(1);
    expect(requests).to.have.length(1);
  });

  it("reports a persistent save failure without retrying MinerU or falling back", async function () {
    mockFetch(() => zipResponse());
    let calls = 0;
    (globals.addon as any).data.locale = {
      current: {
        formatMessagesSync: (requests: any[]) =>
          requests.map(({ id, args }) => ({
            value: `${id}:${JSON.stringify(args || {})}`,
          })),
      },
    };
    MineruMarkdownSaver.save = async () => {
      calls++;
      throw new Error(
        calls === 1 ? "first disk error" : "retry permission denied",
      );
    };
    let failure: any;
    try {
      await PDFExtractor.extractTextFromItem(paper, "mineru");
    } catch (error) {
      failure = error;
    }
    expect(failure?.message).to.contain("mineru-error-save-markdown");
    expect(failure?.message).to.contain("first disk error");
    expect(failure?.message).to.contain("retry permission denied");
    expect(failure?.suppressTaskRetry).to.equal(true);
    expect(calls).to.equal(2);
    expect(requests).to.have.length(1);
  });

  it("uses only the custom key for a native server and honors read-only extraction", async function () {
    values.mineruCustomApiKey = " fixture-custom-key ";
    mockFetch((_url, options) => {
      expect(new Headers(options.headers).get("Authorization")).to.equal(
        "Bearer fixture-custom-key",
      );
      return zipResponse();
    });
    expect(
      await MineruClient.extractMarkdown(paper, undefined, { persist: false }),
    ).to.equal(markdown);
    expect(saveCount).to.equal(0);
  });

  it("uses Zotero window FormData when it is missing from the sandbox", async function () {
    const FormDataCtor = FormData;
    delete globals.FormData;
    globals.ztoolkit = {
      log: () => {},
      getGlobal: (key: string) => {
        expect(key).to.equal("FormData");
        return FormDataCtor;
      },
    };
    mockFetch((_url, options) => {
      expect(options.body).to.be.instanceOf(FormDataCtor);
      return zipResponse();
    });
    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
  });

  it("reuses saved Markdown on a custom server without making network requests", async function () {
    MineruMarkdownSaver.readCachedDocument = async () => ({
      markdown,
      assets: [],
    });
    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
    expect(requests).to.have.length(0);
    expect(saveCount).to.equal(0);
  });

  it("retries custom failures and stops without queue retries when configured", async function () {
    values.mineruRetryCount = 2;
    values.mineruFailureFallback = "stop";
    mockFetch(() => new Response("service unavailable", { status: 503 }));
    const error = await rejects(
      PDFExtractor.extractTextFromItem(paper, "mineru"),
      "mineru-error-parse-failed",
    );
    expect(
      (error as Error & { suppressTaskRetry?: boolean }).suppressTaskRetry,
    ).to.equal(true);
    expect(requests).to.have.length(3);
  });

  it("retries and reports fallback to extracted text", async function () {
    values.mineruRetryCount = 1;
    const pdfExtractor = PDFExtractor as unknown as {
      extractTextFromPDF: () => Promise<string>;
    };
    const original = pdfExtractor.extractTextFromPDF;
    pdfExtractor.extractTextFromPDF = async () => "recovered text";
    const progress: string[] = [];
    try {
      mockFetch(() => new Response("service unavailable", { status: 503 }));
      const result = await PDFExtractor.extractTextFromItem(
        paper,
        "mineru",
        (message) => progress.push(message),
      );
      expect(result).to.equal("recovered text");
      expect(requests).to.have.length(2);
      expect(
        progress.some(
          (message) =>
            message.includes("mineru-error-parse-failed") &&
            message.includes("1/1"),
        ),
      ).to.equal(true);
      const metaResult = await PDFExtractor.extractTextWithMetaFromItem(
        paper,
        "mineru",
      );
      expect(metaResult).to.deep.equal({
        content: "recovered text",
        source: "zotero-pdf-text",
      });
      const directResult = await PDFExtractor.extractTextWithMetaFromItem(
        paper,
        "text",
      );
      expect(directResult).to.deep.equal({
        content: "recovered text",
        source: "zotero-pdf-text",
      });
    } finally {
      pdfExtractor.extractTextFromPDF = original;
    }
  });

  it("applies the same retry and fallback policy to the official service", async function () {
    values.mineruServiceMode = "official";
    values.mineruRetryCount = 1;
    const pdfExtractor = PDFExtractor as unknown as {
      extractTextFromPDF: () => Promise<string>;
    };
    const original = pdfExtractor.extractTextFromPDF;
    pdfExtractor.extractTextFromPDF = async () => "official recovery";
    try {
      mockFetch(() => new Response("service unavailable", { status: 503 }));
      expect(await PDFExtractor.extractTextFromItem(paper, "mineru")).to.equal(
        "official recovery",
      );
      expect(requests).to.have.length(2);
    } finally {
      pdfExtractor.extractTextFromPDF = original;
    }
  });

  it("does not retry invalid configuration or retry a cancelled request", async function () {
    values.mineruFailureFallback = "stop";
    values.mineruCustomApiUrl = "bad-url";
    await rejects(
      PDFExtractor.extractTextFromItem(paper, "mineru"),
      "mineru-error-server-url-invalid",
    );
    expect(requests).to.have.length(0);
    const controller = new AbortController();
    controller.abort();
    await rejects(
      PDFExtractor.extractTextFromItem(paper, "mineru", undefined, {
        abortSignal: controller.signal,
      }),
      "aborted",
    );
    expect(requests).to.have.length(0);
  });

  it("preserves both failures when fallback extraction fails", async function () {
    values.mineruRetryCount = 0;
    const pdfExtractor = PDFExtractor as unknown as {
      extractTextFromPDF: () => Promise<string>;
    };
    const original = pdfExtractor.extractTextFromPDF;
    pdfExtractor.extractTextFromPDF = async () => {
      throw new Error("index failure");
    };
    try {
      mockFetch(() => new Response("service unavailable", { status: 503 }));
      const error = await rejects(
        PDFExtractor.extractTextFromItem(paper, "mineru"),
        "index failure",
      );
      expect(error.message).to.contain("mineru-error-parse-failed");
    } finally {
      pdfExtractor.extractTextFromPDF = original;
    }
  });

  it("accepts only marked cache for the selected unchanged PDF", async function () {
    MineruMarkdownSaver.readCachedDocument = readCache;
    let bytes = new Uint8Array([1, 2, 3]);
    const digest = await MineruMarkdownSaver.digestBytes(bytes);
    const files: Record<string, string> = {
      "/cache.md": `<!-- zotero-aiuto:mineru:v3:1:PDFKEY:${digest} -->\n<!-- zotero-aiuto:assets:%5B%5D -->\nreused`,
      "/old.md": "old legacy result",
    };
    const pdf = {
      id: 2,
      libraryID: 1,
      key: "PDFKEY",
      attachmentContentType: "application/pdf",
      getField: () => "PDF",
      getFilePathAsync: async () => "/paper.pdf",
    } as unknown as Zotero.Item;
    const marked = {
      id: 3,
      getField: () => "[zotero-aiuto] MinerU Markdown",
      getTags: () => [],
      getFilePathAsync: async () => "/cache.md",
    };
    const legacy = {
      id: 4,
      getField: () => "[zotero-aiuto] MinerU Markdown",
      getTags: () => [],
      getFilePathAsync: async () => "/old.md",
    };
    paper = { id: 1, getAttachments: () => [2, 4, 3] } as Zotero.Item;
    globals.Zotero = {
      Prefs: { get: () => false },
      Items: {
        getAsync: async (id: number) =>
          (({ 2: pdf, 3: marked, 4: legacy }) as Record<number, unknown>)[id],
      },
      File: { getContentsAsync: async (path: string) => files[path] },
    };
    globals.IOUtils = {
      read: async () => bytes,
      exists: async (path: string) => path in files,
    };
    expect(await MineruMarkdownSaver.readCachedMarkdown(paper, pdf)).to.equal(
      "reused",
    );
    files["/cache.md"] =
      `<!-- zotero-aiuto:mineru:v3:1:PDFKEY:${digest} -->\n<!-- zotero-aiuto:assets:%5B%5D -->\n# MinerU Markdown\n\noriginal heading`;
    expect(await MineruMarkdownSaver.readCachedMarkdown(paper, pdf)).to.equal(
      "# MinerU Markdown\n\noriginal heading",
    );
    bytes = new Uint8Array([1, 2, 4]);
    expect(await MineruMarkdownSaver.readCachedMarkdown(paper, pdf)).to.equal(
      null,
    );
    bytes = new Uint8Array([1, 2, 3]);
    const differentPdf = { ...pdf, id: 5, key: "OTHER" } as Zotero.Item;
    expect(
      await MineruMarkdownSaver.readCachedMarkdown(paper, differentPdf),
    ).to.equal(null);
  });

  it("trusts new fixed title and legacy title prefix while ignoring saving attachments", async function () {
    MineruMarkdownSaver.readCachedDocument = readCache;
    const bytes = new Uint8Array([1, 2, 3]);
    const digest = await MineruMarkdownSaver.digestBytes(bytes);
    const files: Record<string, string> = {
      "/cache.md": `<!-- zotero-aiuto:mineru:v3:1:PDFKEY:${digest} -->\n<!-- zotero-aiuto:assets:%5B%5D -->\nreused`,
    };
    const pdf = {
      id: 2,
      libraryID: 1,
      key: "PDFKEY",
      attachmentContentType: "application/pdf",
      getField: () => "PDF",
      getFilePathAsync: async () => "/paper.pdf",
    } as unknown as Zotero.Item;
    const createAttachment = (id: number, title: string) => ({
      id,
      getField: () => title,
      getTags: () => [],
      getFilePathAsync: async () => "/cache.md",
    });
    const attachments: Record<number, unknown> = {
      2: pdf,
      10: createAttachment(10, "MinerU Markdown"),
      11: createAttachment(11, "[zotero-aiuto] MinerU Markdown: Paper.md"),
      12: createAttachment(12, "[zotero-aiuto] MinerU saving: Paper.md"),
    };
    globals.Zotero = {
      Prefs: { get: () => false },
      Items: { getAsync: async (id: number) => attachments[id] },
      File: { getContentsAsync: async (path: string) => files[path] },
    };
    globals.IOUtils = {
      read: async () => bytes,
      exists: async (path: string) => path in files,
    };

    const withNewTitle = {
      id: 1,
      getAttachments: () => [2, 10],
    } as Zotero.Item;
    expect(
      await MineruMarkdownSaver.readCachedMarkdown(withNewTitle, pdf),
    ).to.equal("reused");

    const withLegacyTitle = {
      id: 1,
      getAttachments: () => [2, 11],
    } as Zotero.Item;
    expect(
      await MineruMarkdownSaver.readCachedMarkdown(withLegacyTitle, pdf),
    ).to.equal("reused");

    const withSavingTitle = {
      id: 1,
      getAttachments: () => [2, 12],
    } as Zotero.Item;
    expect(
      await MineruMarkdownSaver.readCachedMarkdown(withSavingTitle, pdf),
    ).to.equal(null);
  });

  it("does not save a cache if the PDF changed during parsing", async function () {
    MineruMarkdownSaver.save = save;
    const pdf = {
      id: 2,
      getFilePathAsync: async () => "/paper.pdf",
    } as Zotero.Item;
    globals.IOUtils = { read: async () => new Uint8Array([4, 5]) };
    const oldDigest = await MineruMarkdownSaver.digestBytes(
      new Uint8Array([1, 2]),
    );
    expect(
      await MineruMarkdownSaver.save(paper, "result", [], pdf, oldDigest),
    ).to.deep.equal({});
  });

  it("moves a unique Markdown file into Zotero and verifies it before saving assets", async function () {
    MineruMarkdownSaver.save = save;
    values.mineruSaveAsAttachment = true;
    const pdf = {
      id: 2,
      getFilePathAsync: async () => "/paper.pdf",
    } as Zotero.Item;
    const writes = new Map<string, Uint8Array>();
    const importedOptions: any[] = [];
    let assetWrites = 0;
    const attachment = {
      id: 42,
      getFilePathAsync: async () => "/storage/42/result.md",
      addTag: () => {},
      setField: () => {},
      saveTx: async () => {},
    };
    globals.PathUtils = {
      join: (...parts: string[]) => parts.join("/"),
      parent: (path: string) => path.slice(0, path.lastIndexOf("/")),
    };
    globals.Services = { dirsvc: { get: () => ({ path: "/tmp" }) } };
    globals.Ci = { nsIFile: {} };
    globals.IOUtils = {
      read: async () => new Uint8Array([1]),
      exists: async (path: string) =>
        path === "/storage/42/result.md" || writes.has(path),
      makeDirectory: async () => {},
      move: async (source: string, target: string) => {
        writes.set(target, writes.get(source)!);
        writes.delete(source);
      },
      write: async (path: string, data: Uint8Array) => {
        writes.set(path, data);
        if (path.includes("figure.png")) assetWrites++;
      },
    };
    globals.Zotero = {
      DataDirectory: { dir: "/data" },
      Prefs: {
        get: (key: string) => values[key.slice(key.lastIndexOf(".") + 1)],
      },
      Attachments: {
        importFromFile: async (options: any) => {
          importedOptions.push(options);
          writes.set("/storage/42/result.md", writes.get(options.file)!);
          writes.delete(options.file);
          return attachment;
        },
      },
      File: {
        getContentsAsync: async (path: string) =>
          new TextDecoder().decode(writes.get(path)!),
      },
    };
    const result = await MineruMarkdownSaver.save(
      { id: 1, getField: () => "Paper" } as unknown as Zotero.Item,
      "marked markdown",
      [{ relativePath: "figure.png", data: new Uint8Array([7]) }],
      pdf,
    );
    expect(importedOptions).to.have.length(1);
    expect(importedOptions[0].moveFile).to.equal(true);
    expect(writes.has(importedOptions[0].file)).to.equal(false);
    expect(result.attachmentId).to.equal(42);
    expect(assetWrites).to.equal(1);
  });

  it("reports attachment verification failure without writing assets", async function () {
    MineruMarkdownSaver.save = save;
    values.mineruSaveAsAttachment = true;
    const pdf = {
      id: 2,
      getFilePathAsync: async () => "/paper.pdf",
    } as Zotero.Item;
    let assetWrites = 0;
    globals.PathUtils = {
      join: (...parts: string[]) => parts.join("/"),
      parent: (path: string) => path.slice(0, path.lastIndexOf("/")),
    };
    globals.Services = { dirsvc: { get: () => ({ path: "/tmp" }) } };
    globals.Ci = { nsIFile: {} };
    globals.IOUtils = {
      read: async () => new Uint8Array([1]),
      exists: async () => true,
      makeDirectory: async () => {},
      write: async (path: string) => {
        if (path.includes("figure.png")) assetWrites++;
      },
    };
    globals.Zotero = {
      DataDirectory: { dir: "/data" },
      Prefs: {
        get: (key: string) => values[key.slice(key.lastIndexOf(".") + 1)],
      },
      Attachments: {
        importFromFile: async () => ({
          id: 43,
          getFilePathAsync: async () => "/storage/43/result.md",
          addTag: () => {},
          saveTx: async () => {},
        }),
      },
      File: { getContentsAsync: async () => "different content" },
    };
    let failure: unknown;
    try {
      await MineruMarkdownSaver.save(
        { id: 1, getField: () => "Paper" } as unknown as Zotero.Item,
        "marked markdown",
        [{ relativePath: "figure.png", data: new Uint8Array([7]) }],
        pdf,
      );
    } catch (error) {
      failure = error;
    }
    expect(String(failure)).to.contain("mineru-error-attachment-verification");
    expect(assetWrites).to.equal(0);
  });

  function attachmentFixture() {
    MineruMarkdownSaver.save = save;
    values.mineruSaveAsAttachment = true;
    const files = new Map<string, Uint8Array>();
    const paths: string[] = [];
    const pdf = {
      id: 2,
      getFilePathAsync: async () => "/paper.pdf",
    } as Zotero.Item;
    const item = { id: 1, getField: () => "Paper" } as unknown as Zotero.Item;
    globals.PathUtils = {
      join: (...parts: string[]) => parts.join("/"),
      parent: (p: string) => p.slice(0, p.lastIndexOf("/")),
    };
    globals.Services = { dirsvc: { get: () => ({ path: "/tmp" }) } };
    globals.Ci = { nsIFile: {} };
    globals.IOUtils = {
      read: async () => new Uint8Array([1]),
      exists: async (path: string) => files.has(path),
      makeDirectory: async () => {},
      move: async (source: string, target: string) => {
        if (files.has(target)) throw new Error("file exists");
        files.set(target, files.get(source)!);
        files.delete(source);
      },
      write: async (path: string, data: Uint8Array, options: any) => {
        expect(options?.mode).to.equal("create");
        if (files.has(path)) throw new Error("file exists");
        files.set(path, data);
      },
    };
    globals.Zotero = {
      DataDirectory: { dir: "/data" },
      Prefs: {
        get: (key: string) => values[key.slice(key.lastIndexOf(".") + 1)],
      },
      Attachments: {
        importFromFile: async ({ file, moveFile }: any) => {
          expect(moveFile).to.equal(true);
          paths.push(file);
          const dest = `/storage/${paths.length}/result.md`;
          files.set(dest, files.get(file)!);
          files.delete(file);
          return {
            id: paths.length,
            getFilePathAsync: async () => dest,
            addTag: () => {},
            setField: () => {},
            saveTx: async () => {},
          };
        },
      },
      File: {
        getContentsAsync: async (path: string) =>
          new TextDecoder().decode(files.get(path)!),
      },
    };
    return { files, paths, pdf, item };
  }

  it("creates distinct files for concurrent imports and moves each result", async function () {
    const { files, paths, pdf, item } = attachmentFixture();
    const contents = ["first", "second", "third"];
    const results = await Promise.all(
      contents.map((content) =>
        MineruMarkdownSaver.save(item, content, [], pdf),
      ),
    );
    expect(new Set(paths).size).to.equal(3);
    expect(results.map((result) => result.attachmentId)).to.have.members([
      1, 2, 3,
    ]);
    for (const path of paths) expect(files.has(path)).to.equal(false);
    for (const [index, result] of results.entries()) {
      const saved = files.get(`/storage/${result.attachmentId}/result.md`);
      expect(saved).to.not.equal(undefined);
      expect(new TextDecoder().decode(saved!).split("\n").pop()).to.equal(
        contents[index],
      );
    }
  });

  it("refuses a colliding temporary path without overwriting or importing", async function () {
    const { files, paths, pdf, item } = attachmentFixture();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")!;
    const originalCrypto = crypto;
    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: { subtle: originalCrypto.subtle, randomUUID: () => "collision" },
    });
    try {
      const path =
        "/data/zotero-aiuto/mineru-recovery/collision-Paper-Paper.md";
      const old = new TextEncoder().encode("existing user file");
      files.set(path, old);
      let failure: unknown;
      try {
        await MineruMarkdownSaver.save(item, "new", [], pdf);
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).to.contain("file exists");
      expect(files.get(path)).to.equal(old);
      expect(paths).to.have.length(0);
    } finally {
      Object.defineProperty(globalThis, "crypto", descriptor);
    }
  });

  for (const stage of ["before move", "after move"] as const) {
    it(`preserves files and propagates import failure ${stage}`, async function () {
      const { files, paths, pdf, item } = attachmentFixture();
      (globals.Zotero as any).Attachments.importFromFile = async ({
        file,
      }: any) => {
        paths.push(file);
        if (stage === "after move") {
          files.set("/storage/result.md", files.get(file)!);
          files.delete(file);
        }
        throw new Error(`import failed ${stage}`);
      };
      let failure: unknown;
      try {
        await MineruMarkdownSaver.save(item, "content", [], pdf);
      } catch (error) {
        failure = error;
      }
      expect(String(failure)).to.contain(`import failed ${stage}`);
      expect(files.has(paths[0])).to.equal(stage === "before move");
      expect(files.has("/storage/result.md")).to.equal(stage === "after move");
    });
  }

  for (const moved of [false, true]) {
    it(`retries the same save after an import failure ${moved ? "after" : "before"} move`, async function () {
      const { files, paths, pdf, item } = attachmentFixture();
      const original = (globals.Zotero as any).Attachments.importFromFile;
      let attempts = 0;
      (globals.Zotero as any).Attachments.importFromFile = async (
        options: any,
      ) => {
        if (++attempts === 1) {
          paths.push(options.file);
          if (moved) {
            files.set("/storage/orphan.md", files.get(options.file)!);
            files.delete(options.file);
          }
          throw new Error("import interrupted");
        }
        return original(options);
      };
      const session = {};
      await rejects(
        MineruMarkdownSaver.save(item, "body", [], pdf, undefined, session),
        "import interrupted",
      );
      const result = await MineruMarkdownSaver.save(
        item,
        "body",
        [],
        pdf,
        undefined,
        session,
      );
      expect(result.attachmentId).to.be.a("number");
      expect(paths[0] === paths[1]).to.equal(!moved);
    });
  }

  it("does not publish an attachment until its assets succeed and retries without another import", async function () {
    const { files, pdf, item } = attachmentFixture();
    let imports = 0;
    let importedFile = "";
    let title = "";
    let tagged = false;
    let failed = false;
    const io = globals.IOUtils as any;
    const originalWrite = io.write;
    io.write = async (path: string, data: Uint8Array, options: any) => {
      if (path.includes("figure.png") && !failed) {
        failed = true;
        throw new Error("image failed");
      }
      return originalWrite(path, data, options);
    };
    (globals.Zotero as any).Attachments.importFromFile = async (
      options: any,
    ) => {
      imports++;
      importedFile = options.file;
      title = options.title;
      files.set("/storage/result.md", files.get(options.file)!);
      files.delete(options.file);
      return {
        id: 7,
        getFilePathAsync: async () => "/storage/result.md",
        setField: (_: string, value: string) => {
          title = value;
        },
        addTag: () => {
          tagged = true;
        },
        saveTx: async () => {},
      };
    };
    const session = {};
    const assets = [{ relativePath: "figure.png", data: new Uint8Array([7]) }];
    await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "image failed",
    );
    expect(title).to.not.equal("MinerU Markdown");
    expect(title).not.to.contain("MinerU Markdown");
    expect(tagged).to.equal(false);
    const result = await MineruMarkdownSaver.save(
      item,
      "body",
      assets,
      pdf,
      undefined,
      session,
    );
    expect(imports).to.equal(1);
    expect(result.attachmentId).to.equal(7);
    expect(title).to.equal("MinerU Markdown");
    expect(importedFile).to.match(/-Paper-Paper\.md$/);
    expect(importedFile).not.to.contain("MinerU Markdown");
    expect(tagged).to.equal(true);
  });

  it("stops before importing when cancellation occurs during temporary writing", async function () {
    const { paths, pdf, item } = attachmentFixture();
    const io = globals.IOUtils as any;
    const originalWrite = io.write;
    const controller = new AbortController();
    io.write = async (...args: any[]) => {
      await originalWrite(...args);
      controller.abort();
    };
    const error = await rejects(
      MineruMarkdownSaver.save(
        item,
        "body",
        [],
        pdf,
        undefined,
        {},
        controller.signal,
      ),
      "aborted",
    );
    expect(error.name).to.equal("LLMRequestAbortError");
    expect(error.message).to.contain("/data/zotero-aiuto/mineru-recovery/");
    expect(paths).to.have.length(0);
  });

  it("moves the failed import staging file to a unique recovery path", async function () {
    const { files, pdf, item } = attachmentFixture();
    const zotero = globals.Zotero as any;
    zotero.DataDirectory = { dir: "/data" };
    zotero.Attachments.importFromFile = async () => {
      throw new Error("disk error");
    };
    (globals.IOUtils as any).move = async (source: string, target: string) => {
      files.set(target, files.get(source)!);
      files.delete(source);
    };
    const session: { tempPath?: string } = {};
    await rejects(
      MineruMarkdownSaver.save(item, "body", [], pdf, undefined, session),
      "disk error",
    );
    const oldPath = session.tempPath!;
    const recovery = await MineruMarkdownSaver.recoverFailedSave(
      item,
      "body",
      session,
    );
    expect(recovery).to.contain("/data/zotero-aiuto/mineru-recovery/");
    expect(recovery).to.equal(oldPath);
    expect(new TextDecoder().decode(files.get(recovery)!)).to.contain("body");
  });

  it("retries a real attachment import without invoking MinerU twice", async function () {
    const { paths, pdf, item } = attachmentFixture();
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    let calls = 0;
    const original = (globals.Zotero as any).Attachments.importFromFile;
    (globals.Zotero as any).Attachments.importFromFile = async (
      options: any,
    ) => {
      if (++calls === 1) throw new Error("temporary disk error");
      return original(options);
    };
    mockFetch(() => zipResponse());
    expect(await MineruClient.extractMarkdown(item)).to.equal(markdown);
    expect(calls).to.equal(2);
    expect(paths).to.have.length(1);
    expect(requests).to.have.length(1);
  });

  it("stops before writing a second asset when cancelled", async function () {
    const { files, pdf, item } = attachmentFixture();
    const controller = new AbortController();
    const io = globals.IOUtils as any;
    const originalWrite = io.write;
    io.write = async (path: string, data: Uint8Array, options: any) => {
      await originalWrite(path, data, options);
      if (path.includes("first.png")) controller.abort();
    };
    const assets = ["first.png", "second.png"].map((relativePath) => ({
      relativePath,
      data: new Uint8Array([1]),
    }));
    const error = await rejects(
      MineruMarkdownSaver.save(
        item,
        "body",
        assets,
        pdf,
        undefined,
        {},
        controller.signal,
      ),
      "aborted",
    );
    expect(error.name).to.equal("LLMRequestAbortError");
    expect(
      [...files.keys()].some((path) => path.endsWith("second.png")),
    ).to.equal(false);
  });

  it("reports a partial temporary Markdown file without retrying import", async function () {
    const { files, pdf, item } = attachmentFixture();
    const io = globals.IOUtils as any;
    const write = io.write;
    let partial = "";
    io.write = async (path: string, data: Uint8Array, opts: any) => {
      if (path.endsWith(".md")) {
        partial = path;
        files.set(path, data.slice(0, 3));
        throw new Error("partial markdown");
      }
      return write(path, data, opts);
    };
    const session: { tempPath?: string } = {};
    const error = await rejects(
      MineruMarkdownSaver.save(item, "body", [], pdf, undefined, session),
      "partial markdown",
    );
    expect(session.tempPath).to.equal(partial);
    expect(error.message).to.contain(partial);
    expect((error as any).preservedPending).to.equal(true);
  });

  it("retains the incomplete attachment identity when cancelled after import", async function () {
    const { files, pdf, item } = attachmentFixture();
    const controller = new AbortController();
    const attachments = (globals.Zotero as any).Attachments;
    const original = attachments.importFromFile;
    attachments.importFromFile = async (opts: any) => {
      const attachment = await original(opts);
      controller.abort();
      return attachment;
    };
    const error = await rejects(
      MineruMarkdownSaver.save(
        item,
        "body",
        [],
        pdf,
        undefined,
        {},
        controller.signal,
      ),
      "aborted",
    );
    expect(error.name).to.equal("LLMRequestAbortError");
    expect((error as any).mineruRecoveryDetail).to.contain(
      "mineru-cancel-attachment-incomplete",
    );
    expect(files.has("/storage/1/result.md")).to.equal(true);
  });

  it("reports the retained stage when move creates the target before failing", async function () {
    (globals.addon as any).data.locale = {
      current: {
        formatMessagesSync: (requests: any[]) =>
          requests.map(({ id, args }) => ({
            value: `${id}:${JSON.stringify(args || {})}`,
          })),
      },
    };
    const { files, pdf, item } = attachmentFixture();
    const io = globals.IOUtils as any;
    const move = io.move;
    io.read = async (path: string) =>
      path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
    let source = "";
    io.move = async (from: string, to: string) => {
      if (to.endsWith("image.png")) {
        source = from;
        files.set(to, files.get(from)!);
        throw new Error("move interrupted");
      }
      return move(from, to);
    };
    const session = {};
    const assets = [{ relativePath: "image.png", data: new Uint8Array([1]) }];
    await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "move interrupted",
    );
    const error = await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      source,
    );
    expect((error as any).preservedPending).to.equal(true);
    expect(files.has(source)).to.equal(true);
  });

  it("reuses the same pending asset after a move failure", async function () {
    const { files, pdf, item } = attachmentFixture();
    const io = globals.IOUtils as any;
    const move = io.move;
    const attempts: string[] = [];
    io.move = async (source: string, target: string) => {
      if (target.endsWith("image.png")) {
        attempts.push(source);
        if (attempts.length === 1) throw new Error("move failed");
      }
      return move(source, target);
    };
    const session = {};
    const assets = [{ relativePath: "image.png", data: new Uint8Array([5]) }];
    await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "move failed",
    );
    await MineruMarkdownSaver.save(
      item,
      "body",
      assets,
      pdf,
      undefined,
      session,
    );
    expect(attempts).to.have.length(2);
    expect(attempts[0]).to.equal(attempts[1]);
    expect(files.has(attempts[0])).to.equal(false);
  });

  it("reports a partially written recovery file without hiding it behind a successful retry", async function () {
    const { files, pdf, item } = attachmentFixture();
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    const io = globals.IOUtils as any;
    io.read = async (path: string) =>
      path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
    const write = io.write;
    let partialPath = "";
    io.write = async (path: string, data: Uint8Array, options: any) => {
      if (path.endsWith("figure.png.pending")) {
        partialPath = path;
        files.set(path, data.slice(0, 1));
        throw new Error("partial image write");
      }
      return write(path, data, options);
    };
    mockFetch(() => zipResponse());
    const error = await rejects(
      MineruClient.extractMarkdown(item),
      "partial image write",
    );
    expect(error.message).to.contain(partialPath);
    expect(partialPath).to.contain("/data/zotero-aiuto/mineru-recovery/");
    expect(files.has(partialPath)).to.equal(true);
    expect(requests).to.have.length(1);
    expect((error as any).suppressTaskRetry).to.equal(true);
  });

  it("preserves a partially written image stage in recovery when retry succeeds", async function () {
    const { files, pdf, item } = attachmentFixture();
    const io = globals.IOUtils as any;
    const write = io.write;
    io.read = async (path: string) =>
      path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
    const oldPath = "/data/zotero-aiuto/mineru-recovery/existing.pending";
    files.set(oldPath, new Uint8Array([42]));
    let partialPath = "";
    io.write = async (path: string, data: Uint8Array, options: any) => {
      if (path.includes("figure.png.pending") && !partialPath) {
        partialPath = path;
        files.set(path, data.slice(0, 1));
        throw new Error("partial write");
      }
      return write(path, data, options);
    };
    const session = {};
    const assets = [
      { relativePath: "figure.png", data: new Uint8Array([7, 8]) },
    ];
    const error = await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "partial write",
    );
    expect(error.message).to.contain(partialPath);
    expect(partialPath).to.contain("/data/zotero-aiuto/mineru-recovery/");
    await MineruMarkdownSaver.save(
      item,
      "body",
      assets,
      pdf,
      undefined,
      session,
    );
    expect(files.get(partialPath)).to.deep.equal(new Uint8Array([7]));
    expect(files.get(oldPath)).to.deep.equal(new Uint8Array([42]));
    expect(
      [...files.keys()].filter(
        (path) => path.startsWith("/storage/") && path.endsWith(".pending"),
      ),
    ).to.have.length(0);
  });

  it("creates recovery from memory when the staging file was already moved", async function () {
    const { files, pdf, item } = attachmentFixture();
    (globals.Zotero as any).DataDirectory = { dir: "/data" };
    const path = await MineruMarkdownSaver.recoverFailedSave(
      item,
      "in-memory Markdown",
      {},
    );
    expect(new TextDecoder().decode(files.get(path)!)).to.equal(
      "in-memory Markdown",
    );
  });

  function mockV4(uploadUrl: string, zipUrl: string) {
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch"))
        return json({
          data: { batch_id: "batch/fixture", file_urls: [uploadUrl] },
        });
      if (url.includes("/extract-results/batch/"))
        return json({
          data: { extract_result: [{ state: "done", full_zip_url: zipUrl }] },
        });
      if (url.endsWith("result.zip")) return zipResponse();
      return new Response(null);
    });
  }

  it("keeps official v4 upload, polling and signed download behavior", async function () {
    values.mineruServiceMode = "official";
    values.mineruCustomApiKey = "fixture-custom-key";
    mockV4(
      "https://storage.example.invalid/upload?signature=fixture",
      "https://storage.example.invalid/result.zip",
    );
    expect(
      await MineruClient.extractMarkdown(paper, undefined, { persist: false }),
    ).to.equal(markdown);
    expect(requests.map(({ url }) => url)).to.deep.equal([
      "https://mineru.net/api/v4/file-urls/batch",
      "https://storage.example.invalid/upload?signature=fixture",
      "https://mineru.net/api/v4/extract-results/batch/batch%2Ffixture",
      "https://storage.example.invalid/result.zip",
    ]);
    expect(
      new Headers(requests[0].options.headers).get("Authorization"),
    ).to.equal("Bearer fixture-official-key");
    expect(
      new Headers(requests[2].options.headers).get("Authorization"),
    ).to.equal("Bearer fixture-official-key");
    expect(
      new Headers(requests[1].options.headers).has("Authorization"),
    ).to.equal(false);
    expect(
      new Headers(requests[3].options.headers).has("Authorization"),
    ).to.equal(false);
  });

  it("uses a custom v4 base throughout a parse, including relative authenticated storage URLs", async function () {
    values.mineruCustomApiFormat = "v4";
    values.mineruCustomApiUrl = "http://127.0.0.1:8000/proxy/api/v4/";
    values.mineruCustomApiKey = "fixture-custom-key";
    values.mineruModelVersion = "pipeline";
    mockV4("/proxy/upload", "/proxy/result.zip");
    const result = await MineruClient.extractMarkdown(paper, () => {
      // Switching settings while parsing must not move the remaining requests.
      values.mineruCustomApiUrl = "https://other.example.invalid";
      values.mineruServiceMode = "official";
    });
    expect(result).to.equal(markdown);
    expect(requests.map(({ url }) => url)).to.deep.equal([
      "http://127.0.0.1:8000/proxy/api/v4/file-urls/batch",
      "http://127.0.0.1:8000/proxy/upload",
      "http://127.0.0.1:8000/proxy/api/v4/extract-results/batch/batch%2Ffixture",
      "http://127.0.0.1:8000/proxy/result.zip",
    ]);
    for (const request of requests)
      expect(
        new Headers(request.options.headers).get("Authorization"),
      ).to.equal("Bearer fixture-custom-key");
    expect(JSON.parse(String(requests[0].options.body)).model_version).to.equal(
      "pipeline",
    );
  });

  it("creates a 4.1.7 task, uploads the file and downloads its result zip", async function () {
    values.mineruCustomApiFormat = "v4.1.7";
    values.mineruCustomApiKey = "fixture-custom-key";
    mockFetch((url) => {
      if (url.endsWith("/proxy/v1/tasks"))
        return json({
          task_id: "job/fixture",
          status: "waiting-file",
          files: [
            {
              file_id: "file-fixture",
              file_name: "document.pdf",
              status: "waiting-file",
              upload: {
                url: "/proxy/v1/tasks/job%2Ffixture/uploads/file-fixture",
                headers: { "Content-Type": "application/octet-stream" },
              },
            },
          ],
        });
      if (url.endsWith("/uploads/file-fixture")) return new Response(null);
      if (url.endsWith("/tasks/job%2Ffixture"))
        return json({
          task_id: "job/fixture",
          status: "completed",
          progress: { completed: 1, failed: 0, total: 1 },
          files: [
            {
              file_id: "file-fixture",
              file_name: "document.pdf",
              status: "completed",
              result_url: "/proxy/v1/files/file-fixture/content",
            },
          ],
        });
      if (url.endsWith("/files/file-fixture/content")) return zipResponse();
      throw new Error(`Unexpected URL ${url}`);
    });

    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
    expect(requests.map(({ url }) => url)).to.deep.equal([
      "http://127.0.0.1:8000/proxy/v1/tasks",
      "http://127.0.0.1:8000/proxy/v1/tasks/job%2Ffixture/uploads/file-fixture",
      "http://127.0.0.1:8000/proxy/v1/tasks/job%2Ffixture",
      "http://127.0.0.1:8000/proxy/v1/files/file-fixture/content",
    ]);
    expect(JSON.parse(String(requests[0].options.body))).to.deep.equal({
      output_formats: ["default"],
      files: [{ file_name: "document.pdf", bytes: pdfBytes.byteLength }],
    });
    expect(
      new Headers(requests[1].options.headers).get("Authorization"),
    ).to.equal("Bearer fixture-custom-key");
    expect(
      new Headers(requests[1].options.headers).get("Content-Type"),
    ).to.equal("application/octet-stream");
    expect(saveCount).to.equal(1);
  });

  it("reports a failed 4.1.7 task without downloading a result", async function () {
    values.mineruCustomApiFormat = "v4.1.7";
    mockFetch((url) => {
      if (url.endsWith("/proxy/v1/tasks"))
        return json({
          task_id: "job-fixture",
          status: "waiting-file",
          files: [
            { file_id: "file-fixture", upload: { url: "/proxy/upload" } },
          ],
        });
      if (url.endsWith("/proxy/upload")) return new Response(null);
      if (url.endsWith("/tasks/job-fixture"))
        return json({
          task_id: "job-fixture",
          status: "failed",
          files: [
            {
              file_id: "file-fixture",
              status: "failed",
              error: { code: "parse_failed", message: "fixture failure" },
            },
          ],
        });
      throw new Error(`Unexpected URL ${url}`);
    });
    await rejects(
      MineruClient.extractMarkdown(paper),
      "mineru-error-task-failed",
    );
    expect(saveCount).to.equal(0);
  });

  function mockV1(
    storageUrl = "/proxy/v1/uploads/upload-fixture/content",
    status = "completed",
    uploadAuthorization?: string,
  ) {
    mockFetch((url) => {
      if (url.endsWith("/v1/uploads"))
        return json({
          id: "upload-fixture",
          status: "pending",
          upload_url: storageUrl,
          upload_method: "PUT",
          upload_headers: {
            "Content-Type": "application/pdf",
            "X-Upload-Token": "fixture-upload-token",
            ...(uploadAuthorization
              ? { authorization: uploadAuthorization }
              : {}),
          },
        });
      if (url === new URL(storageUrl, "http://127.0.0.1:8000").href)
        return new Response(null);
      if (url.endsWith("/complete"))
        return json({ status: "completed", file: { id: "file-fixture" } });
      if (url.endsWith("/parse/jobs"))
        return json({ job_id: "job/fixture", status: "queued" });
      if (url.includes("/parse/jobs/"))
        return json({
          status,
          files: [
            { status, output_files: { zip: { file_id: "zip/fixture" } } },
          ],
        });
      if (url.endsWith("/content")) return zipResponse();
      throw new Error(`Unexpected URL ${url}`);
    });
  }

  it("uploads, completes, polls and downloads a V1 job with custom authentication", async function () {
    values.mineruCustomApiFormat = "v1";
    values.mineruCustomApiKey = "fixture-custom-key";
    mockV1();
    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
    expect(requests.map(({ url }) => url)).to.deep.equal([
      "http://127.0.0.1:8000/proxy/v1/uploads",
      "http://127.0.0.1:8000/proxy/v1/uploads/upload-fixture/content",
      "http://127.0.0.1:8000/proxy/v1/uploads/upload-fixture/complete",
      "http://127.0.0.1:8000/proxy/v1/parse/jobs",
      "http://127.0.0.1:8000/proxy/v1/parse/jobs/job%2Ffixture",
      "http://127.0.0.1:8000/proxy/v1/files/zip%2Ffixture/content",
    ]);
    for (const request of requests)
      expect(
        new Headers(request.options.headers).get("Authorization"),
      ).to.equal("Bearer fixture-custom-key");
    expect(
      new Headers(requests[1].options.headers).get("X-Upload-Token"),
    ).to.equal("fixture-upload-token");
    expect(JSON.parse(String(requests[3].options.body))).to.deep.equal({
      files: [{ source: { type: "file_id", file_id: "file-fixture" } }],
      output_formats: ["markdown", "zip"],
    });
    expect(saveCount).to.equal(1);
  });

  it("preserves V1 signed upload headers without forwarding the server key to another origin", async function () {
    values.mineruCustomApiFormat = "v1";
    values.mineruCustomApiKey = "fixture-custom-key";
    mockV1("https://storage.example.invalid/upload?signature=fixture");
    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
    expect(
      new Headers(requests[1].options.headers).has("Authorization"),
    ).to.equal(false);
    expect(
      new Headers(requests[1].options.headers).get("X-Upload-Token"),
    ).to.equal("fixture-upload-token");
  });

  it("rejects a failed V1 job without downloading or saving results", async function () {
    values.mineruCustomApiFormat = "v1";
    mockV1(undefined, "failed");
    await rejects(
      MineruClient.extractMarkdown(paper),
      "mineru-error-task-failed",
    );
    expect(requests).to.have.length(5);
    expect(saveCount).to.equal(0);
  });

  it("preserves explicit V1 upload authorization supplied by the server", async function () {
    values.mineruCustomApiFormat = "v1";
    values.mineruCustomApiKey = "fixture-custom-key";
    mockV1(undefined, undefined, "Bearer fixture-upload-token");
    expect(await MineruClient.extractMarkdown(paper)).to.equal(markdown);
    expect(
      new Headers(requests[1].options.headers).get("Authorization"),
    ).to.equal("Bearer fixture-upload-token");
  });

  it("rejects malformed V1 upload responses before any file upload", async function () {
    values.mineruCustomApiFormat = "v1";
    mockFetch(() => json({ status: "pending" }));
    await rejects(
      MineruClient.extractMarkdown(paper),
      "mineru-error-invalid-response",
    );
    expect(requests).to.have.length(1);
    expect(saveCount).to.equal(0);
  });

  it("cancels a native request without reading or saving its result", async function () {
    const controller = new AbortController();
    mockFetch(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(new Error("HTTP aborted")),
            { once: true },
          );
          controller.abort(new Error("fixture cancelled"));
        }),
    );
    const error = await rejects(
      MineruClient.extractMarkdown(paper, undefined, {
        abortSignal: controller.signal,
      }),
      "aborted",
    );
    expect(error.name).to.equal("LLMRequestAbortError");
    expect(requests).to.have.length(1);
    expect(saveCount).to.equal(0);
  });

  it("bounds a native request by the configured timeout", async function () {
    MineruMarkdownSaver.isSaveEnabled = () => false;
    values.requestTimeout = "30000";
    const originalTimeout = setTimeout;
    globals.setTimeout = (callback: () => void, delay: number) =>
      originalTimeout(callback, delay === 30000 ? 0 : delay);
    mockFetch(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(new Error("HTTP aborted")),
            { once: true },
          );
        }),
    );
    await rejects(
      MineruClient.extractMarkdown(paper),
      "mineru-error-task-timeout",
    );
    expect(requests).to.have.length(1);
    expect(saveCount).to.equal(0);
  });

  it("fails immediately without calling MinerU when cache fingerprinting fails and saving is enabled", async function () {
    const originalDigest = MineruMarkdownSaver.digestBytes;
    MineruMarkdownSaver.digestBytes = async () => {
      throw new ReferenceError("crypto is not defined");
    };
    try {
      const error = await rejects(
        MineruClient.extractMarkdown(paper),
        "crypto is not defined",
      );
      expect(
        (error as Error & { mineruSaveFailure?: boolean }).mineruSaveFailure,
      ).to.equal(true);
      expect(
        (error as Error & { suppressTaskRetry?: boolean }).suppressTaskRetry,
      ).to.equal(true);
      expect(requests).to.have.length(0);
      expect(saveCount).to.equal(0);
    } finally {
      MineruMarkdownSaver.digestBytes = originalDigest;
    }
  });

  it("reuses cached images and reports missing files", async function () {
    const { files, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedDocument = readCache;
    values.mineruSaveAsAttachment = true;
    const digest = await MineruMarkdownSaver.digestBytes(new Uint8Array([1]));
    const manifest = encodeURIComponent(
      JSON.stringify(["images/present.png", "images/missing.png"]),
    );
    const marked = `<!-- zotero-aiuto:mineru:v3:0:2:${digest} -->\n<!-- zotero-aiuto:assets:${manifest} -->\nreused body`;
    files.set("/storage/7/result.md", new TextEncoder().encode(marked));
    files.set("/storage/7/images/present.png", imageBytes);
    const attachment = {
      id: 7,
      getField: () => "[zotero-aiuto] MinerU Markdown: Paper.md",
      getTags: () => [{ tag: "AI-MinerU-Markdown" }],
      getFilePathAsync: async () => "/storage/7/result.md",
    };
    const item = {
      id: 1,
      getField: (name: string) => (name === "title" ? "Paper" : ""),
      getAttachments: () => [7],
    } as unknown as Zotero.Item;
    const readCalls: string[] = [];
    const io = globals.IOUtils as any;
    io.read = async (path: string) => {
      readCalls.push(path);
      if (path === "/paper.pdf") return new Uint8Array([1]);
      if (path === "/storage/7/images/present.png") return imageBytes;
      throw new Error(`unexpected image read: ${path}`);
    };
    const zotero = globals.Zotero as any;
    zotero.Items = {
      getAsync: async (id: number) => (id === 7 ? attachment : null),
    };
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    expect(await MineruClient.extractDocument(item)).to.deep.equal({
      markdown: "reused body",
      assets: [{ relativePath: "images/present.png", data: imageBytes }],
      missingAssetPaths: ["images/missing.png"],
    });
    expect(requests).to.have.length(0);
    expect(readCalls).to.include("/storage/7/images/present.png");
    expect(readCalls).not.to.include("/storage/7/images/missing.png");
  });

  it("loads encoded hash and question mark image paths from zip and local cache", async function () {
    for (const unsafe of [
      "../x.png",
      "images/../x.png",
      "/x.png",
      "C:\\x.png",
    ]) {
      expect(
        (MineruMarkdownSaver as any).sanitizeRelativeAssetPath(unsafe),
      ).to.equal(null);
    }
    const md = "![f](images/fig%231.png) and ![g](images/fig%3F1.png?v=2)";
    const names = ["images/fig#1.png", "images/fig?1.png"];
    const validPng = new Uint8Array(24);
    validPng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13], 0);
    validPng.set([73, 72, 68, 82], 12);
    new DataView(validPng.buffer).setUint32(16, 100);
    new DataView(validPng.buffer).setUint32(20, 100);
    const zip = new JSZip();
    for (const name of names) zip.file(`document/auto/${name}`, validPng);
    const zipped = await (MineruClient as any).extractMarkdownAssets(zip, md);
    expect(
      zipped.map((asset: MineruMarkdownAsset) => asset.relativePath),
    ).to.deep.equal(names);
    const { files, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedDocument = readCache;
    const digest = await MineruMarkdownSaver.digestBytes(new Uint8Array([1]));
    const marked = `<!-- zotero-aiuto:mineru:v3:0:2:${digest} -->\n<!-- zotero-aiuto:assets:%5B%5D -->\n${md}`;
    files.set("/storage/7/result.md", new TextEncoder().encode(marked));
    for (const name of names) files.set(`/storage/7/${name}`, validPng);
    (globals.IOUtils as any).read = async (path: string) =>
      path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
    const attachment = {
      id: 7,
      getField: () => "[zotero-aiuto] MinerU Markdown: Paper.md",
      getTags: () => [{ tag: "AI-MinerU-Markdown" }],
      getFilePathAsync: async () => "/storage/7/result.md",
    };
    (globals.Zotero as any).Items = { getAsync: async () => attachment };
    const item = {
      id: 1,
      getField: () => "Paper",
      getAttachments: () => [7],
    } as unknown as Zotero.Item;
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    const cached = await MineruMarkdownSaver.readCachedDocument(item, pdf);
    expect(cached?.assets.map((asset) => asset.relativePath)).to.deep.equal(
      names,
    );
    for (const assets of [zipped, cached!.assets]) {
      const result = await buildMineruMultimodalParts(md, assets);
      expect(result.stats).to.include({ includedImages: 2, skippedMissing: 0 });
      expect(result.parts.map((part) => part.type)).to.deep.equal([
        "image",
        "text",
        "image",
      ]);
    }
  });

  it("submits split PDFs together and merges results in file order", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    let saved = "";
    MineruMarkdownSaver.save = async (_item, content, assets) => {
      saved = content;
      savedAssets = assets || [];
      return {};
    };
    const zip = async (name: string) => {
      const z = new JSZip();
      z.file("result.md", `${name} ![a](images/a.png)`);
      z.file("images/a.png", imageBytes);
      return await z.generateAsync({ type: "uint8array" });
    };
    mockFetch(async (url, options) => {
      if (url.endsWith("/file-urls/batch")) {
        expect(JSON.parse(String(options.body)).files).to.deep.equal([
          { name: "part-001.pdf" },
          { name: "part-002.pdf" },
        ]);
        return json({
          data: { batch_id: "batch", file_urls: ["/put1", "/put2"] },
        });
      }
      if (url.endsWith("/put1") || url.endsWith("/put2"))
        return new Response("ok");
      if (url.endsWith("/extract-results/batch/batch"))
        return json({
          data: {
            extract_result: [
              {
                file_name: "part-002.pdf",
                state: "done",
                full_zip_url: "/zip2",
              },
              {
                file_name: "part-001.pdf",
                state: "done",
                full_zip_url: "/zip1",
              },
            ],
          },
        });
      if (url.endsWith("/zip1")) return new Response(await zip("one"));
      if (url.endsWith("/zip2")) return new Response(await zip("two"));
      throw new Error(url);
    });
    const result = await MineruClient.extractDocument(paper);
    expect(result.markdown).to.equal(
      "one ![a](part-1/images/a.png)\n\ntwo ![a](part-2/images/a.png)",
    );
    expect(saved).to.equal(result.markdown);
    expect(savedAssets.map((asset) => asset.relativePath)).to.deep.equal([
      "part-1/images/a.png",
      "part-2/images/a.png",
    ]);
    MineruMarkdownSaver.readCachedDocument = async () => result;
    const n = requests.length;
    expect(await MineruClient.extractDocument(paper)).to.equal(result);
    expect(requests.length).to.equal(n);
  });

  it("reports the server error for a failed split", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch"))
        return json({ data: { batch_id: "b", file_urls: ["/p1", "/p2"] } });
      if (url.endsWith("/p1") || url.endsWith("/p2")) return new Response("ok");
      return json({
        data: {
          extract_result: [
            {
              file_name: "part-001.pdf",
              state: "failed",
              err_msg: "page limit",
            },
          ],
        },
      });
    });
    try {
      await MineruClient.extractDocument(paper);
      expect.fail("expected failure");
    } catch (error) {
      expect(String(error))
        .to.contain("part-001.pdf")
        .and.contain("page limit");
    }
  });

  it("falls back to serial uploads when a proxy returns one URL", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    let batchCount = 0;
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch")) {
        batchCount++;
        return json({
          data: { batch_id: `b${batchCount}`, file_urls: ["/put"] },
        });
      }
      if (url.endsWith("/put")) return new Response("ok");
      if (url.includes("/extract-results/batch/"))
        return json({
          data: { extract_result: [{ state: "done", full_zip_url: "/zip" }] },
        });
      if (url.endsWith("/zip")) return new Response(archive);
      throw new Error(url);
    });
    const result = await MineruClient.extractDocument(paper);
    expect(batchCount).to.equal(3);
    expect(result.assets.map((asset) => asset.relativePath)).to.deep.equal([
      "part-1/images/figure.png",
      "part-2/images/figure.png",
    ]);
  });

  it("stops uploading split PDFs when cancelled", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    const controller = new AbortController();
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch"))
        return json({ data: { batch_id: "b", file_urls: ["/p1", "/p2"] } });
      if (url.endsWith("/p1")) {
        controller.abort();
        return new Response("ok");
      }
      throw new Error(`unexpected ${url}`);
    });
    try {
      await MineruClient.extractDocument(paper, undefined, {
        abortSignal: controller.signal,
      });
      expect.fail("expected cancellation");
    } catch (error) {
      expect((error as Error).name).to.equal("LLMRequestAbortError");
    }
    expect(requests.some((request) => request.url.endsWith("/p2"))).to.equal(
      false,
    );
  });
  for (const [description, payload] of [
    [
      "object file_urls",
      { file_urls: { "part-001.pdf": "/p1", "part-002.pdf": "/p2" } },
    ],
    ["empty file_urls and urls", { file_urls: [], urls: ["/p1", "/p2"] }],
    [
      "empty file_urls and items",
      { file_urls: {}, items: [{ url: "/p1" }, { url: "/p2" }] },
    ],
  ] as const) {
    it(`accepts ${description} for split uploads`, async function () {
      values.mineruCustomApiFormat = "v4";
      const pdf = await PDFDocument.create();
      for (let i = 0; i < 201; i++) pdf.addPage();
      (globals.IOUtils as any).read = async () => await pdf.save();
      mockFetch((url) => {
        if (url.endsWith("/file-urls/batch"))
          return json({ data: { batch_id: "b", ...payload } });
        if (url.endsWith("/p1") || url.endsWith("/p2"))
          return new Response("ok");
        if (url.includes("/extract-results/"))
          return json({
            data: {
              extract_result: [
                { state: "done", full_zip_url: "/zip" },
                { state: "done", full_zip_url: "/zip" },
              ],
            },
          });
        if (url.endsWith("/zip")) return new Response(archive);
        throw new Error(url);
      });
      expect((await MineruClient.extractDocument(paper)).assets).to.have.length(
        2,
      );
    });
  }

  for (const [description, results, expected] of [
    [
      "unmatched failure",
      [
        {
          file_name: "unknown.pdf",
          state: "failed",
          err_msg: "bad pages",
          err_code: "E42",
        },
      ],
      ["unknown.pdf", "bad pages", "E42"],
    ],
    [
      "missing zip URL",
      [
        { file_name: "part-001.pdf", state: "done" },
        { file_name: "part-002.pdf", state: "done", full_zip_url: "/zip" },
      ],
      ["part-001.pdf", "mineru-error-missing-result-url"],
    ],
  ] as const) {
    it(`reports ${description} immediately`, async function () {
      values.mineruCustomApiFormat = "v4";
      const pdf = await PDFDocument.create();
      for (let i = 0; i < 201; i++) pdf.addPage();
      (globals.IOUtils as any).read = async () => await pdf.save();
      mockFetch((url) => {
        if (url.endsWith("/file-urls/batch"))
          return json({ data: { batch_id: "b", file_urls: ["/p1", "/p2"] } });
        if (url.endsWith("/p1") || url.endsWith("/p2"))
          return new Response("ok");
        return json({ data: { extract_result: results } });
      });
      let caught = "";
      try {
        await MineruClient.extractDocument(paper);
      } catch (error) {
        caught = String(error);
      }
      for (const text of expected) expect(caught).to.contain(text);
    });
  }

  it("rejects incomplete split URL lists without serial retry", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    mockFetch(() => json({ data: { batch_id: "b", file_urls: ["/p1", ""] } }));
    let caught = "";
    try {
      await MineruClient.extractDocument(paper);
    } catch (error) {
      caught = String(error);
    }
    expect(caught).to.contain("mineru-error-invalid-response");
    expect(requests).to.have.length(1);
  });

  it("cancels split polling", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    const controller = new AbortController();
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch"))
        return json({ data: { batch_id: "b", file_urls: ["/p1", "/p2"] } });
      if (url.endsWith("/p1") || url.endsWith("/p2")) return new Response("ok");
      controller.abort();
      return json({ data: { extract_result: [] } });
    });
    let caught: unknown;
    try {
      await MineruClient.extractDocument(paper, undefined, {
        abortSignal: controller.signal,
      });
    } catch (error) {
      caught = error;
    }
    expect((caught as Error).name).to.equal("LLMRequestAbortError");
  });

  it("round trips merged image paths through real save, cache and multimodal processing", async function () {
    const { files, pdf, item } = attachmentFixture();
    MineruMarkdownSaver.readCachedDocument = readCache;
    const png = new Uint8Array(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    png.set([73, 72, 68, 82], 12);
    png.set([0, 0, 1, 0, 0, 0, 1, 0], 16);
    const doc = {
      markdown:
        '![a](images/a%20b.png "title")\n![b](<images/c.png> "title")\n```\n![x](images/missing.png)\n```',
      assets: [
        { relativePath: "images/a b.png", data: png },
        { relativePath: "images/c.png", data: png },
      ],
    };
    const merged = mergeMineruChunkDocuments([doc, doc]);
    const saved = await MineruMarkdownSaver.save(
      item,
      merged.markdown,
      merged.assets,
      pdf,
    );
    const savedMarkdown = new TextDecoder().decode(
      files.get(`/storage/${saved.attachmentId}/result.md`),
    );
    const savedLines = savedMarkdown.split("\n");
    expect(savedLines[0]).to.match(/^<!-- zotero-aiuto:mineru:v3:/);
    expect(savedLines[1]).to.match(/^<!-- zotero-aiuto:assets:/);
    expect(savedLines[2]).to.equal("# MinerU Markdown");
    expect(savedMarkdown).to.contain(merged.markdown);
    const attachment = {
      getField: () => "MinerU Markdown",
      getTags: () => [],
      getFilePathAsync: async () => `/storage/${saved.attachmentId}/result.md`,
    };
    (item as any).getAttachments = () => [saved.attachmentId];
    (globals.Zotero as any).Items = { getAsync: async () => attachment };
    const read = (globals.IOUtils as any).read;
    (globals.IOUtils as any).read = async (path: string) =>
      path === "/paper.pdf"
        ? new Uint8Array([1])
        : (files.get(path) ?? read(path));
    const cached = await MineruMarkdownSaver.readCachedDocument(item, pdf);
    expect(cached?.markdown).to.equal(merged.markdown);
    expect(cached?.missingAssetPaths).to.deep.equal([]);
    expect(cached?.assets.map((a) => a.relativePath)).to.have.members(
      merged.assets.map((a) => a.relativePath),
    );
    const parts = await buildMineruMultimodalParts(
      cached!.markdown,
      cached!.assets,
    );
    expect(parts.stats).to.include({
      totalReferenced: 4,
      includedImages: 4,
      skippedMissing: 0,
    });
  });

  it("maps explicit upload_url serial progress monotonically and identifies a failed part", async function () {
    values.mineruCustomApiFormat = "v4";
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    let batches = 0;
    const progress: number[] = [];
    mockFetch((url) => {
      if (url.endsWith("/file-urls/batch")) {
        batches++;
        return json({ data: { batch_id: `b${batches}`, upload_url: "/put" } });
      }
      if (url.endsWith("/put")) return new Response("ok");
      if (url.endsWith("/extract-results/batch/b2"))
        return json({
          data: { extract_result: [{ state: "done", full_zip_url: "/zip" }] },
        });
      if (url.endsWith("/extract-results/batch/b3"))
        return json({
          data: { extract_result: [{ state: "failed", err_msg: "broken" }] },
        });
      if (url.endsWith("/zip")) return new Response(archive);
      throw new Error(url);
    });
    const error = await rejects(
      MineruClient.extractDocument(paper, (_message, percent) =>
        progress.push(percent),
      ),
      "broken",
    );
    expect(error.message).to.contain("part-002.pdf");
    expect(
      progress.every((value, i) => i === 0 || value >= progress[i - 1]),
    ).to.equal(true);
  });

  it("reports the expanded timeout budget for split PDFs", async function () {
    values.mineruCustomApiFormat = "v4";
    values.requestTimeout = "30000";
    MineruMarkdownSaver.isSaveEnabled = () => false;
    const pdf = await PDFDocument.create();
    for (let i = 0; i < 201; i++) pdf.addPage();
    (globals.IOUtils as any).read = async () => await pdf.save();
    (globals.addon as any).data.locale = {
      current: {
        formatMessagesSync: (messages: any[]) =>
          messages.map(({ id, args }: any) => ({
            value: `${id} ${args?.timeoutMs ?? ""}`,
          })),
      },
    };
    const originalTimeout = setTimeout;
    globals.setTimeout = (callback: () => void, delay: number) =>
      originalTimeout(callback, delay > 30000 ? 0 : delay);
    mockFetch(
      (_url, options) =>
        new Promise((_resolve, reject) => {
          options.signal?.addEventListener(
            "abort",
            () => reject(new Error("aborted")),
            { once: true },
          );
        }),
    );
    const error = await rejects(MineruClient.extractDocument(paper), "60000");
    expect(error.message).to.contain("mineru-error-task-timeout");
  });
});
