import { expect } from "chai";
import JSZip from "jszip";
import { MineruClient } from "../src/modules/mineruIntegration";
import { getMineruServiceConfig } from "../src/modules/mineruConfig";
import { PDFExtractor } from "../src/modules/pdfExtractor";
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
  let readCache: typeof MineruMarkdownSaver.readCachedMarkdown;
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
    readCache = MineruMarkdownSaver.readCachedMarkdown;
    enabled = MineruMarkdownSaver.isSaveEnabled;
    save = MineruMarkdownSaver.save;
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    MineruMarkdownSaver.readCachedMarkdown = async () => null;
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
    MineruMarkdownSaver.readCachedMarkdown = readCache;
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
    });
    expect(requests).to.have.length(2);
    expect(saveCount).to.equal(2);
    expect(savedAssets).to.deep.equal([
      { relativePath: "images/figure.png", data: imageBytes },
    ]);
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
    MineruMarkdownSaver.readCachedMarkdown = async () => markdown;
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
    const original = PDFExtractor.extractTextFromPDF;
    PDFExtractor.extractTextFromPDF = async () => "recovered text";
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
      PDFExtractor.extractTextFromPDF = original;
    }
  });

  it("applies the same retry and fallback policy to the official service", async function () {
    values.mineruServiceMode = "official";
    values.mineruRetryCount = 1;
    const original = PDFExtractor.extractTextFromPDF;
    PDFExtractor.extractTextFromPDF = async () => "official recovery";
    try {
      mockFetch(() => new Response("service unavailable", { status: 503 }));
      expect(await PDFExtractor.extractTextFromItem(paper, "mineru")).to.equal(
        "official recovery",
      );
      expect(requests).to.have.length(2);
    } finally {
      PDFExtractor.extractTextFromPDF = original;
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
    const original = PDFExtractor.extractTextFromPDF;
    PDFExtractor.extractTextFromPDF = async () => {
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
      PDFExtractor.extractTextFromPDF = original;
    }
  });

  it("accepts only marked cache for the selected unchanged PDF", async function () {
    MineruMarkdownSaver.readCachedMarkdown = readCache;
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
    values.mineruSyncExternal = false;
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
    values.mineruSyncExternal = false;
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
    values.mineruSyncExternal = false;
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
    expect(title).to.contain("MinerU Markdown");
    expect(tagged).to.equal(true);
  });

  it("reports missing external configuration and does not repeat a successful attachment", async function () {
    const { paths, pdf, item } = attachmentFixture();
    values.mineruSyncExternal = true;
    values.mineruExternalPath = "";
    const session = {};
    await rejects(
      MineruMarkdownSaver.save(item, "body", [], pdf, undefined, session),
      "mineru-error-external-path",
    );
    await rejects(
      MineruMarkdownSaver.save(item, "body", [], pdf, undefined, session),
      "mineru-error-external-path",
    );
    expect(paths).to.have.length(1);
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

  it("repairs a failed external target from the cached attachment and images without MinerU", async function () {
    const { files, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedMarkdown = readCache;
    values.mineruSyncExternal = true;
    values.mineruExternalPath = "";
    const io = globals.IOUtils as any;
    io.read = async (path: string) =>
      path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
    const zotero = globals.Zotero as any;
    let title = "";
    let tags: Array<{ tag: string }> = [];
    let imports = 0;
    const attachment = {
      id: 7,
      getField: () => title,
      getTags: () => tags,
      setField: (_: string, value: string) => {
        title = value;
      },
      addTag: (tag: string) => {
        tags = [{ tag }];
      },
      saveTx: async () => {},
      getFilePathAsync: async () => "/storage/result.md",
    };
    zotero.Attachments.importFromFile = async (options: any) => {
      imports++;
      title = options.title;
      files.set("/storage/result.md", files.get(options.file)!);
      files.delete(options.file);
      return attachment;
    };
    zotero.Items = {
      getAsync: async (id: number) => (id === 7 ? attachment : null),
    };
    const item = {
      id: 1,
      getField: () => "Paper",
      getAttachments: () => [7],
    } as unknown as Zotero.Item;
    const session = {};
    const assets = [
      { relativePath: "images/figure.png", data: new Uint8Array([7]) },
    ];
    await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "mineru-error-external-path",
    );
    await rejects(
      MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
      "mineru-error-external-path",
    );
    values.mineruExternalPath = "/out";
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    expect(await MineruClient.extractMarkdown(item)).to.equal("body");
    expect(requests).to.have.length(0);
    expect(imports).to.equal(1);
    expect(
      [...files.keys()].some(
        (path) =>
          path.startsWith("/out/") && path.endsWith("images/figure.png"),
      ),
    ).to.equal(true);
    expect(
      [...files.keys()].some(
        (path) => path.startsWith("/out/") && path.endsWith(".md"),
      ),
    ).to.equal(true);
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

  it("reports a saved attachment when external directory creation is cancelled", async function () {
    const { files, pdf, item, paths } = attachmentFixture();
    values.mineruSyncExternal = true;
    values.mineruExternalPath = "/out";
    const controller = new AbortController();
    const io = globals.IOUtils as any;
    const original = io.makeDirectory;
    io.makeDirectory = async (path: string, options: any) => {
      await original(path, options);
      if (path.startsWith("/out/")) controller.abort();
    };
    (globals.addon as any).data.locale = {
      current: {
        formatMessagesSync: (requests: any[]) =>
          requests.map(({ id, args }) => ({
            value: `${id}:${JSON.stringify(args || {})}`,
          })),
      },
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
      'mineru-cancel-attachment-saved:{"id":1}',
    );
    expect((error as any).mineruRecoveryDetail).to.contain(
      "mineru-cancel-external-incomplete",
    );
    expect((error as any).mineruRecoveryDetail).not.to.contain(
      "mineru-cancel-attachment-incomplete",
    );
    expect(paths).to.have.length(1);
    expect(files.has("/storage/1/result.md")).to.equal(true);
    expect(
      [...files.keys()].some(
        (path) => path.startsWith("/out/") && path.endsWith(".md"),
      ),
    ).to.equal(false);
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

  for (const kind of ["image", "markdown"]) {
    it(`preserves a partially written ${kind} stage in recovery when retry succeeds`, async function () {
      const { files, pdf, item } = attachmentFixture();
      values.mineruSaveAsAttachment = false;
      values.mineruSyncExternal = true;
      values.mineruExternalPath = "/out";
      const io = globals.IOUtils as any;
      const write = io.write;
      io.read = async (path: string) =>
        path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
      const oldPath = "/data/zotero-aiuto/mineru-recovery/existing.pending";
      files.set(oldPath, new Uint8Array([42]));
      let partialPath = "";
      io.write = async (path: string, data: Uint8Array, options: any) => {
        const matches =
          kind === "image"
            ? path.includes("figure.png.pending")
            : path.includes("Paper-Paper.md.pending");
        if (matches && !partialPath) {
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
      expect(files.get(partialPath)).to.deep.equal(
        new Uint8Array([kind === "image" ? 7 : 60]),
      );
      expect(files.get(oldPath)).to.deep.equal(new Uint8Array([42]));
      expect(
        [...files.keys()].filter(
          (path) => path.startsWith("/out/") && path.endsWith(".pending"),
        ),
      ).to.have.length(0);
    });
  }

  for (const failureStage of ["asset", "markdown"]) {
    it(`does not publish an external cache after ${failureStage} failure and retries only the failed destination`, async function () {
      const { files, paths, pdf, item } = attachmentFixture();
      values.mineruSyncExternal = true;
      values.mineruExternalPath = "/out";
      const io = globals.IOUtils as any;
      const originalWrite = io.write;
      io.read = async (path: string) =>
        path === "/paper.pdf" ? new Uint8Array([1]) : files.get(path);
      io.move = async (source: string, target: string) => {
        if (files.has(target)) throw new Error("file exists");
        files.set(target, files.get(source)!);
        files.delete(source);
      };
      let failed = false;
      io.write = async (path: string, data: Uint8Array, options: any) => {
        const isExternal =
          path.startsWith("/data/zotero-aiuto/mineru-recovery/") &&
          files.has("/storage/1/figure.png");
        const target =
          failureStage === "asset"
            ? path.includes("figure.png")
            : path.endsWith(".pending") && !path.includes("figure.png");
        if (isExternal && target && !failed) {
          failed = true;
          if (failureStage === "markdown") files.set(path, data.slice(0, 10));
          throw new Error("external disk error");
        }
        return originalWrite(path, data, options);
      };
      const session = {};
      const assets = [
        { relativePath: "figure.png", data: new Uint8Array([7]) },
      ];
      await rejects(
        MineruMarkdownSaver.save(item, "body", assets, pdf, undefined, session),
        "external disk error",
      );
      expect(
        [...files.keys()].filter(
          (path) => path.startsWith("/out/") && path.endsWith(".md"),
        ),
      ).to.have.length(0);
      const result = await MineruMarkdownSaver.save(
        item,
        "body",
        assets,
        pdf,
        undefined,
        session,
      );
      expect(result.externalPath).to.be.a("string");
      expect(paths).to.have.length(1);
    });
  }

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

  it("saves marked external cache without overwriting existing Markdown or images", async function () {
    MineruMarkdownSaver.save = save;
    MineruMarkdownSaver.readCachedMarkdown = readCache;
    values.mineruSyncExternal = true;
    values.mineruSaveAsAttachment = false;
    values.mineruExternalPath = "/out";
    const files = new Map<string, Uint8Array>();
    const pdf = {
      id: 2,
      libraryID: 1,
      key: "K",
      getFilePathAsync: async () => "/paper.pdf",
    } as Zotero.Item;
    const item = {
      id: 1,
      getField: (name: string) => (name === "title" ? "Paper" : ""),
      getAttachments: () => [],
    } as unknown as Zotero.Item;
    globals.PathUtils = {
      join: (...parts: string[]) => parts.join("/"),
      parent: (path: string) => path.slice(0, path.lastIndexOf("/")),
    };
    globals.IOUtils = {
      read: async () => new Uint8Array([1, 2]),
      exists: async (path: string) => files.has(path),
      makeDirectory: async () => {},
      write: async (path: string, data: Uint8Array) => {
        files.set(path, data);
      },
      move: async (source: string, target: string) => {
        if (files.has(target)) throw new Error("file exists");
        files.set(target, files.get(source)!);
        files.delete(source);
      },
    };
    globals.Zotero = {
      DataDirectory: { dir: "/data" },
      Prefs: {
        get: (key: string) => values[key.slice(key.lastIndexOf(".") + 1)],
      },
      Items: { getAsync: async () => null },
      File: {
        getContentsAsync: async (path: string) =>
          new TextDecoder().decode(files.get(path)),
      },
    };
    const result = await MineruMarkdownSaver.save(
      item,
      "body",
      [{ relativePath: "images/a.png", data: new Uint8Array([9]) }],
      pdf,
    );
    expect(result.externalPath).to.be.a("string");
    expect(await MineruMarkdownSaver.readCachedMarkdown(item, pdf)).to.equal(
      "body",
    );
    const otherPdf = { ...pdf, id: 3, key: "OTHER" } as Zotero.Item;
    const other = await MineruMarkdownSaver.save(
      item,
      "other body",
      [],
      otherPdf,
    );
    expect(other.externalPath).to.be.a("string");
    expect(other.externalPath).not.to.equal(result.externalPath);
    expect(
      await MineruMarkdownSaver.readCachedMarkdown(item, otherPdf),
    ).to.equal("other body");
    expect(await MineruMarkdownSaver.readCachedMarkdown(item, pdf)).to.equal(
      "body",
    );
    const original = new TextDecoder().decode(files.get(result.externalPath!));
    await rejects(
      MineruMarkdownSaver.save(item, "replacement", [], pdf),
      "mineru-error-file-exists",
    );
    expect(new TextDecoder().decode(files.get(result.externalPath!))).to.equal(
      original,
    );
    expect(
      [...files.keys()].some((key) => key.endsWith("images/a.png")),
    ).to.equal(true);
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

  it("reuses an existing attachment cache without reading missing images when external sync is disabled", async function () {
    const { files, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedMarkdown = readCache;
    values.mineruSaveAsAttachment = true;
    values.mineruSyncExternal = false;
    const digest = await MineruMarkdownSaver.digestBytes(new Uint8Array([1]));
    const manifest = encodeURIComponent(JSON.stringify(["images/missing.png"]));
    const marked = `<!-- zotero-aiuto:mineru:v3:0:2:${digest} -->\n<!-- zotero-aiuto:assets:${manifest} -->\nreused body`;
    files.set("/storage/7/result.md", new TextEncoder().encode(marked));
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
      throw new Error(`unexpected image read: ${path}`);
    };
    const zotero = globals.Zotero as any;
    zotero.Items = {
      getAsync: async (id: number) => (id === 7 ? attachment : null),
    };
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    expect(await MineruClient.extractMarkdown(item)).to.equal("reused body");
    expect(requests).to.have.length(0);
    expect(readCalls.every((path) => path === "/paper.pdf")).to.equal(true);
  });

  it("skips reading images and writing files when both attachment and external fingerprint caches already exist", async function () {
    const { files, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedMarkdown = readCache;
    values.mineruSaveAsAttachment = true;
    values.mineruSyncExternal = true;
    values.mineruExternalPath = "/out";
    const digest = await MineruMarkdownSaver.digestBytes(new Uint8Array([1]));
    const manifest = encodeURIComponent(JSON.stringify(["images/missing.png"]));
    const marked = `<!-- zotero-aiuto:mineru:v3:0:2:${digest} -->\n<!-- zotero-aiuto:assets:${manifest} -->\nreused body`;
    const fingerprintPath = `/out/Paper/zotero-aiuto-0-2-${digest}/Paper.md`;
    files.set("/storage/7/result.md", new TextEncoder().encode(marked));
    files.set(fingerprintPath, new TextEncoder().encode(marked));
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
    let writeCalls = 0;
    let importCalls = 0;
    const io = globals.IOUtils as any;
    io.read = async (path: string) => {
      readCalls.push(path);
      if (path === "/paper.pdf") return new Uint8Array([1]);
      throw new Error(`unexpected image read: ${path}`);
    };
    io.write = async () => {
      writeCalls++;
    };
    io.move = async () => {
      writeCalls++;
    };
    const zotero = globals.Zotero as any;
    zotero.Items = {
      getAsync: async (id: number) => (id === 7 ? attachment : null),
    };
    zotero.Attachments.importFromFile = async () => {
      importCalls++;
      throw new Error("unexpected import");
    };
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    expect(await MineruClient.extractMarkdown(item)).to.equal("reused body");
    expect(requests).to.have.length(0);
    expect(readCalls.every((path) => path === "/paper.pdf")).to.equal(true);
    expect(writeCalls).to.equal(0);
    expect(importCalls).to.equal(0);
  });

  it("reuses a cache from a candidate external path and completes the Zotero attachment and fingerprint target", async function () {
    const { files, paths, pdf } = attachmentFixture();
    MineruMarkdownSaver.readCachedMarkdown = readCache;
    values.mineruSaveAsAttachment = true;
    values.mineruSyncExternal = true;
    values.mineruExternalPath = "/out";
    const digest = await MineruMarkdownSaver.digestBytes(new Uint8Array([1]));
    const manifest = encodeURIComponent(JSON.stringify(["images/figure.png"]));
    const marked = `<!-- zotero-aiuto:mineru:v3:0:2:${digest} -->\n<!-- zotero-aiuto:assets:${manifest} -->\ncandidate body`;
    const candidatePath = "/out/Paper/Paper.md";
    const fingerprintPath = `/out/Paper/zotero-aiuto-0-2-${digest}/Paper.md`;
    files.set(candidatePath, new TextEncoder().encode(marked));
    files.set("/out/Paper/images/figure.png", imageBytes);
    const item = {
      id: 1,
      getField: (name: string) => (name === "title" ? "Paper" : ""),
      getAttachments: () => [],
    } as unknown as Zotero.Item;
    const io = globals.IOUtils as any;
    io.read = async (path: string) => {
      if (path === "/paper.pdf") return new Uint8Array([1]);
      if (!files.has(path)) throw new Error(`missing file: ${path}`);
      return files.get(path)!;
    };
    const zotero = globals.Zotero as any;
    zotero.Items = { getAsync: async () => null };
    PDFExtractor.getAllPdfAttachments = async () => [pdf];
    expect(await MineruClient.extractMarkdown(item)).to.equal("candidate body");
    expect(requests).to.have.length(0);
    expect(paths).to.have.length(1);
    expect(files.has("/storage/1/result.md")).to.equal(true);
    expect(files.has("/storage/1/images/figure.png")).to.equal(true);
    expect(files.has(fingerprintPath)).to.equal(true);
    expect(
      files.has(`/out/Paper/zotero-aiuto-0-2-${digest}/images/figure.png`),
    ).to.equal(true);
  });
});
