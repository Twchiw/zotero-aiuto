import { expect } from "chai";
import { TemplateStore } from "../../src/modules/templates/templateStore";
import { createBlankProcessingTemplate } from "../../src/modules/templates/builtinTemplates";
import { getString } from "../../src/utils/locale";
import { setPref } from "../../src/utils/prefs";
import { findMarkdownCollisions } from "../../src/modules/views/MarkdownBatchPreflight";
import {
  buildMarkdownTargetPath,
  buildUniqueIndexedFileName,
  checkTemplateMarkdownArtifactsExist,
  checkMarkdownOutputs,
  extractAttachmentFileNameFromPath,
  hasTemplateMarkdownAttachmentsSync,
  isMarkdownAttachmentFile,
  mergeMarkdownContent,
  resolveMarkdownRelativePath,
  writeTemplateMarkdown,
} from "../../src/modules/templates/templateMarkdownWriter";
import { buildEmptyContextSnapshot } from "../../src/modules/templates/templateRenderer";
import type {
  ProcessingTemplate,
  WriteMarkdownAction,
} from "../../src/modules/templates/types";

describe("templateMarkdownWriter", function () {
  function makeContext(overrides: Record<string, string> = {}) {
    return {
      ...buildEmptyContextSnapshot("tpl-md", "Markdown 导出", "2026-12-27"),
      title: "Deep Learning for Design",
      shortTitle: "DL Design",
      citationKey: "duan2026deep",
      firstAuthor: "Qingyu Duan",
      year: "2026",
      ...overrides,
    };
  }

  describe("resolveMarkdownRelativePath & buildMarkdownTargetPath", function () {
    it("supports relative subdirectories in localFolder mode and appends .md once", function () {
      const ctx = makeContext();
      expect(
        resolveMarkdownRelativePath(
          "{{year}}/{{citationKey}} - {{title}}.md",
          ctx,
          {
            allowSubdirectories: true,
          },
        ),
      ).to.equal("2026/duan2026deep - Deep Learning for Design.md");

      expect(
        resolveMarkdownRelativePath(
          "{{year}}/{{citationKey}} - {{title}}",
          ctx,
          {
            allowSubdirectories: true,
          },
        ),
      ).to.equal("2026/duan2026deep - Deep Learning for Design.md");
    });

    it("prevents path traversal and sanitizes illegal characters", function () {
      const ctx = makeContext({ title: "a:b*c?d<e>f|g" });
      const rel = resolveMarkdownRelativePath(
        "../../evil/C:\\\\secret/{{title}}",
        ctx,
        { allowSubdirectories: true },
      );
      expect(rel).to.equal("evil/secret/a_b_c_d_e_f_g.md");
      expect(rel).to.not.include("..");

      const target = buildMarkdownTargetPath(
        "/Users/test/notes",
        "../../evil/{{citationKey}}",
        ctx,
      );
      expect(target).to.equal("/Users/test/notes/evil/duan2026deep.md");
    });

    it("flattens slashes in attachment mode and handles missing citationKey and empty fallback", function () {
      const ctxMissingKey = makeContext({ citationKey: "" });
      expect(
        resolveMarkdownRelativePath(
          "{{year}}/{{citationKey}} - {{title}}",
          ctxMissingKey,
          { allowSubdirectories: false },
        ),
      ).to.equal("2026_ - Deep Learning for Design.md");

      const ctxEmpty = makeContext({ title: "   ", citationKey: "" });
      expect(
        resolveMarkdownRelativePath("../..", ctxEmpty, {
          allowSubdirectories: true,
        }),
      ).to.equal("untitled.md");
    });

    it("truncates overly long segments to at most 120 characters including .md", function () {
      const longTitle = "A".repeat(160);
      const ctx = makeContext({ title: longTitle });
      const rel = resolveMarkdownRelativePath("{{title}}", ctx, {
        allowSubdirectories: false,
      });
      expect(rel.length).to.be.at.most(120);
      expect(rel.endsWith(".md")).to.equal(true);
    });

    it("sanitizes slashes inside expanded variable values without creating subdirectories", function () {
      const ctx = makeContext({
        citationKey: "duan2026",
        title: "A/B Testing: CNN/Transformer",
        year: "2026",
      });
      expect(
        resolveMarkdownRelativePath(
          "{{year}}/{{citationKey}} - {{title}}.md",
          ctx,
          { allowSubdirectories: true },
        ),
      ).to.equal("2026/duan2026 - A_B Testing_ CNN_Transformer.md");
    });

    it("preserves Windows UNC leading double backslash and enforces containment", function () {
      const ctx = makeContext({
        citationKey: "duan2026deep",
        year: "2026",
      });
      expect(
        buildMarkdownTargetPath(
          "\\\\NAS\\Vault\\Notes",
          "{{year}}/{{citationKey}}.md",
          ctx,
        ),
      ).to.equal("\\\\NAS\\Vault\\Notes\\2026\\duan2026deep.md");

      expect(
        buildMarkdownTargetPath(
          "\\\\NAS\\Vault\\Notes",
          "../../evil/{{citationKey}}",
          ctx,
        ),
      ).to.equal("\\\\NAS\\Vault\\Notes\\evil\\duan2026deep.md");
    });
  });

  describe("mergeMarkdownContent & buildUniqueIndexedFileName", function () {
    it("writes pure markdown without frontmatter and formats append separator", function () {
      expect(mergeMarkdownContent("Old", "# New", "overwrite")).to.equal(
        "# New",
      );
      expect(mergeMarkdownContent("Old", "# New", "createNew")).to.equal(
        "# New",
      );
      expect(mergeMarkdownContent("   ", "# New", "append")).to.equal("# New");
      expect(mergeMarkdownContent("Old\n\n", "\n# New", "append")).to.equal(
        "Old\n\n---\n\n# New",
      );
    });

    it("increments createNew filenames case-insensitively", function () {
      expect(
        buildUniqueIndexedFileName("Paper.md", ["paper.md", "PAPER (2).MD"]),
      ).to.equal("Paper (3).md");
    });
  });

  describe("writeTemplateMarkdown & checkTemplateMarkdownArtifactsExist", function () {
    let originalIOUtils: unknown;
    let originalPathUtils: unknown;
    let originalZotero: typeof Zotero;

    let files = new Map<string, string>();
    let beforeWrite: (path: string, options: WriteOptions) => Promise<void>;
    let beforeMove: (path: string) => Promise<void>;
    let madeDirs: string[] = [];
    let attachments: Array<{
      id: number;
      deleted: boolean;
      tags: Array<{ tag: string }>;
      title: string;
      filePath: string;
      attachmentLinkMode: number;
      attachmentContentType: string;
      isAttachment: () => boolean;
      getTags: () => Array<{ tag: string }>;
      addTag: (tag: string) => void;
      saveTx: () => Promise<void>;
      getFilePathAsync: () => Promise<string>;
      getField: (name: string) => string;
    }> = [];
    let nextAttId = 100;

    beforeEach(function () {
      originalIOUtils = (globalThis as Record<string, unknown>).IOUtils;
      originalPathUtils = (globalThis as Record<string, unknown>).PathUtils;
      originalZotero = globalThis.Zotero;
      files = new Map<string, string>();
      beforeWrite = async () => {};
      beforeMove = async () => {};
      madeDirs = [];
      attachments = [];
      nextAttId = 100;

      (globalThis as Record<string, unknown>).PathUtils = {
        tempDir: "/tmp",
        normalize: (path: string) => path.replace(/\/\.(?=\/|$)/g, ""),
        join: (...parts: string[]) => parts.join("/").replace(/\/+/g, "/"),
      };
      (globalThis as Record<string, unknown>).IOUtils = {
        makeDirectory: async (dir: string) => {
          madeDirs.push(dir);
        },
        exists: async (p: string) => files.has(p),
        getChildren: async (dir: string) =>
          [...files.keys()].filter((path) => path.startsWith(dir + "/")),
        stat: async (p: string) => ({
          size: new TextEncoder().encode(files.get(p) || "").byteLength,
        }),
        readUTF8: async (p: string) => files.get(p) || "",
        writeUTF8: async (
          p: string,
          content: string,
          options: WriteOptions = {},
        ) => {
          await beforeWrite(p, options);
          if (options.mode === "create" && files.has(p)) {
            throw new DOMException(
              "already exists",
              "NoModificationAllowedError",
            );
          }
          files.set(p, content);
        },
        move: async (source: string, target: string, options: MoveOptions) => {
          await beforeMove(target);
          if (options.noOverwrite && files.has(target)) {
            throw new DOMException(
              "already exists",
              "NoModificationAllowedError",
            );
          }
          files.set(target, files.get(source)!);
          files.delete(source);
        },
        remove: async (p: string) => {
          for (const key of Array.from(files.keys())) {
            if (key === p || key.startsWith(`${p}/`)) {
              files.delete(key);
            }
          }
        },
      };
      globalThis.Zotero = {
        ...originalZotero,
        Items: {
          getAsync: async (id: number) =>
            attachments.find((a) => a.id === id) || null,
          get: (id: number) => attachments.find((a) => a.id === id) || null,
        },
        Attachments: {
          LINK_MODE_LINKED_URL: 3,
          LINK_MODE_IMPORTED_FILE: 0,
          LINK_MODE_LINKED_FILE: 2,
          importFromFile: async (opts: {
            file: string;
            parentItemID: number;
            title: string;
            contentType: string;
          }) => {
            const id = nextAttId++;
            const storedPath = `/zotero/storage/${id}/${opts.title}`;
            files.set(storedPath, files.get(opts.file) || "");
            const att = {
              id,
              deleted: false,
              tags: [] as Array<{ tag: string }>,
              title: opts.title,
              attachmentFilename: opts.title,
              filePath: storedPath,
              attachmentLinkMode: 0,
              parentID: opts.parentItemID,
              attachmentContentType: opts.contentType,
              isAttachment: () => true,
              getTags: () => att.tags,
              addTag: (tag: string) => {
                if (!att.tags.some((t) => t.tag === tag)) {
                  att.tags.push({ tag });
                }
              },
              removeTag: (tag: string) => {
                att.tags = att.tags.filter((entry) => entry.tag !== tag);
              },
              saveTx: async () => undefined,
              getFilePathAsync: async () => att.filePath,
              getField: (name: string) => (name === "title" ? att.title : ""),
            };
            attachments.push(att);
            return att;
          },
        },
      } as unknown as typeof Zotero;
    });

    afterEach(function () {
      (globalThis as Record<string, unknown>).IOUtils = originalIOUtils;
      (globalThis as Record<string, unknown>).PathUtils = originalPathUtils;
      globalThis.Zotero = originalZotero;
    });

    function writeLocal(
      markdown: string,
      writeMode: WriteMarkdownAction["writeMode"],
      folderPath = "/vault",
      fileNameTemplate = "same.md",
      id = 1,
      libraryID = 1,
    ) {
      return writeTemplateMarkdown({
        item: { id, libraryID, key: "ITEM" + id } as Zotero.Item,
        templateId: "concurrent-md",
        action: {
          type: "writeMarkdown",
          destination: "localFolder",
          folderPath,
          fileNameTemplate,
          writeMode,
          contentSource: "merged",
        },
        context: makeContext(),
        markdown,
        protection: { automatic: true },
      });
    }

    it("keeps all 20 concurrent creates after simultaneous negative existence checks", async function () {
      const exists = IOUtils.exists;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let checks = 0;
      IOUtils.exists = async (path) => {
        const found = await exists(path);
        if (path === "/vault/same.md" && ++checks <= 2) {
          if (checks === 2) release();
          await barrier;
        }
        return found;
      };
      const markers = Array.from({ length: 20 }, (_, i) => "create-" + i);
      const results = await Promise.all(
        markers.map((marker) => writeLocal(marker, "createNew")),
      );
      expect(checks).to.be.at.least(2);
      expect(new Set(results.map((result) => result.targetPath)).size).to.equal(
        20,
      );
      expect(
        results.map((result) => files.get(result.targetPath)),
      ).to.deep.equal(markers);
    });

    it("retries an occupied numbered path and preserves a concurrent foreign owner", async function () {
      files.set("/vault/same.md", "original");
      beforeMove = async (path) => {
        if (path === "/vault/same (2).md") files.set(path, "external");
      };
      const result = await writeLocal("own", "createNew");
      expect(result.fileName).to.equal("same (3).md");
      expect(files.get("/vault/same (2).md")).to.equal("external");
      expect(files.size).to.equal(3);
      const writes = await Promise.allSettled([
        writeLocal("first", "append", "/vault", "shared", 1),
        writeLocal("second", "append", "/vault", "shared", 2),
      ]);
      expect(writes.map((write) => write.status)).to.deep.equal([
        "fulfilled",
        "rejected",
      ]);
      expect(files.get("/vault/shared.md")).to.equal("first");
    });

    it("groups cleaned and truncated local targets across steps without guessing runtime filenames", function () {
      const template = createBlankProcessingTemplate("batch-md");
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault/.",
        fileNameTemplate: "{{stepName}}/{{title}}",
        writeMode: "createNew",
        contentSource: "merged",
      };
      template.steps[0].name = "Summary";
      template.steps[0].actions = [action];
      template.finalActions = [
        { ...action, fileNameTemplate: "{{mergedOutput}}" },
        { ...action, fileNameTemplate: "{{allTags}}" },
        { ...action, destination: "attachment" },
      ];
      const titles = [
        "A:B",
        "A?B",
        "x".repeat(120) + "a",
        "x".repeat(120) + "b",
        "unique",
      ];
      const items = titles.map(
        (title, id) =>
          ({
            id,
            getField: (name: string) => (name === "title" ? title : ""),
          }) as unknown as Zotero.Item,
      );
      const groups = findMarkdownCollisions(items, [template]);
      expect(groups.map((group) => group.path)).to.deep.equal([
        "/vault/Summary/A_B.md",
        "/vault/Summary/" + "x".repeat(117) + ".md",
      ]);
      expect(groups.map((group) => group.sources.length)).to.deep.equal([2, 2]);
    });

    it("serializes 20 appends through normalized aliases and preserves the original", async function () {
      await writeLocal("OLD", "overwrite");
      const markers = Array.from({ length: 20 }, (_, i) => "append-" + i);
      await Promise.all(
        markers.map((marker, i) =>
          writeLocal(marker, "append", i % 2 ? "/vault/." : "/vault"),
        ),
      );
      const parts = files.get("/vault/same.md")!.split("\n\n---\n\n");
      expect(parts.shift()).to.equal("OLD");
      expect(parts).to.have.members(markers);
      expect(parts).to.have.lengthOf(20);
    });

    it("uses the actual filename for ownership checks and distinguishes libraries", async function () {
      await writeLocal("OLD", "overwrite", "/vault", "Same.md");
      const exists = IOUtils.exists;
      IOUtils.exists = (path) =>
        exists(path === "/vault/same.md" ? "/vault/Same.md" : path);
      await writeLocal("A", "append");
      const path = "/vault/Same.md";
      expect(files.get(path)).to.equal("OLD\n\n---\n\nA");
      await writeLocal("B", "overwrite", "/vault", "Same.md", 1, 2).then(
        () => expect.fail(),
        (error) =>
          expect(error.message).to.equal(getString("artifact-conflict")),
      );
      files.set(path, "edited");
      for (const mode of ["append", "overwrite"] as const) {
        await writeLocal("B", mode).then(
          () => expect.fail(),
          (error) =>
            expect(error.message).to.equal(getString("artifact-conflict")),
        );
      }
      expect(files.get(path)).to.equal("edited");
    });

    it("keeps a file created during staging and retries the next name", async function () {
      beforeWrite = async () => {
        files.set("/vault/same.md", "edited");
      };
      const result = await writeLocal("A", "createNew");
      expect(result.fileName).to.equal("same (2).md");
      expect(files.get("/vault/same.md")).to.equal("edited");
      expect(files.get(result.targetPath)).to.equal("A");
      expect(files.size).to.equal(2);
    });

    it("removes a failed staging file and permits an automatic retry", async function () {
      beforeWrite = async (path, options) => {
        files.set(options.tmpPath || path, "partial");
        throw new Error("disk full");
      };
      await writeLocal("A", "overwrite").then(
        () => expect.fail(),
        (error) => expect(error.message).to.equal("disk full"),
      );
      expect(files.size).to.equal(0);
      beforeWrite = async () => {};
      await writeLocal("A", "overwrite");
      expect(files.get("/vault/same.md")).to.equal("A");
    });

    it("preserves the previous file on replacement failure and releases the path for retry", async function () {
      await writeLocal("OLD", "overwrite");
      beforeWrite = async (path, options) => {
        files.set(options.tmpPath || path, "partial");
        throw new Error("replace failed");
      };
      await writeLocal("A", "append").then(
        () => expect.fail(),
        (error) => expect(error.message).to.equal("replace failed"),
      );
      expect(files.get("/vault/same.md")).to.equal("OLD");
      expect(files.size).to.equal(1);
      beforeWrite = async () => {};
      await writeLocal("A", "append");
      expect(files.get("/vault/same.md")).to.equal("OLD\n\n---\n\nA");
    });

    it("allows another path to finish while the first write is blocked", async function () {
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started!: () => void;
      const writing = new Promise<void>((resolve) => {
        started = resolve;
      });
      beforeMove = async (path) => {
        if (path === "/vault/same.md") {
          started();
          await barrier;
        }
      };
      const first = writeLocal("A", "overwrite");
      await writing;
      await writeLocal("B", "overwrite", "/vault", "other.md");
      release();
      await first;
      expect(files.get("/vault/other.md")).to.equal("B");
    });

    it("does not treat fallback files or tagged attachments as generated output paths", async function () {
      const item = {
        id: 1,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const context = makeContext();
      const template = createBlankProcessingTemplate("tpl-md");
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{title}}",
        contentSource: "merged",
        writeMode: "overwrite",
      };
      template.finalActions = [
        action,
        { ...action, destination: "localFolder", folderPath: "/vault" },
      ];
      await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context,
        markdown: "data",
      });
      files.set("/vault/Deep Learning for Design.md", "data");
      expect(await checkMarkdownOutputs(template, item, context)).to.deep.equal(
        [true, true],
      );
      for (const variable of [
        "previousOutput",
        "mergedOutput",
        "steps.step-1.output",
      ]) {
        for (const target of template.finalActions) {
          if (target.type === "writeMarkdown")
            target.fileNameTemplate = "{{ " + variable + " }}";
        }
        expect(
          await checkMarkdownOutputs(template, item, context),
        ).to.deep.equal([false, false]);
      }
    });

    it("checks step attachments separately from final local files", async function () {
      const item = {
        id: 1,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const context = makeContext();
      const template = createBlankProcessingTemplate("tpl-md");
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{stepName}}.md",
        contentSource: "step",
        writeMode: "overwrite",
      };
      template.steps[0].name = "Step";
      template.steps[0].actions = [action];
      template.finalActions = [
        {
          ...action,
          destination: "localFolder",
          folderPath: "/vault",
          fileNameTemplate: "final.md",
        },
      ];
      await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context: { ...context, stepName: "Step" },
        markdown: "data",
      });
      expect(await checkMarkdownOutputs(template, item, context)).to.deep.equal(
        [true, false],
      );
      files.set("/vault/final.md", "final");
      expect(
        await checkTemplateMarkdownArtifactsExist(template, item, context),
      ).to.equal(true);
      files.set(attachments[0].filePath, "");
      expect(await checkMarkdownOutputs(template, item, context)).to.deep.equal(
        [false, true],
      );
    });

    it("uses preloaded markdown candidates and caches file checks without calling getAttachments", async function () {
      const item = {
        id: 1,
        getAttachments: () => {
          throw new Error("should not call getAttachments when preloaded");
        },
      } as unknown as Zotero.Item;
      const context = makeContext();
      const template = createBlankProcessingTemplate("tpl-md");
      const attAction: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "cached.md",
        contentSource: "merged",
        writeMode: "overwrite",
      };
      const localAction: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault",
        fileNameTemplate: "cached-local.md",
        contentSource: "merged",
        writeMode: "overwrite",
      };
      template.steps[0].actions = [attAction];
      template.finalActions = [localAction];
      files.set("/vault/cached-local.md", "ok");

      let resolveCalls = 0;
      const attachmentExistsCache = new Map<number, boolean>();
      const localFileExistsCache = new Map<string, boolean>();
      const options = {
        attachments: [
          {
            id: 777,
            fileName: "cached.md",
            contentType: "text/markdown",
            tags: [{ tag: "AI-Template:tpl-md" }],
          },
        ],
        attachmentExistsCache,
        localFileExistsCache,
        resolveAttachmentFilePath: async (id: number) => {
          resolveCalls++;
          expect(id).to.equal(777);
          files.set("/storage/777/cached.md", "content");
          return "/storage/777/cached.md";
        },
      };

      expect(
        await checkMarkdownOutputs(template, item, context, options),
      ).to.deep.equal([true, true]);
      expect(resolveCalls).to.equal(1);
      // Second check hits both caches
      expect(
        await checkMarkdownOutputs(template, item, context, options),
      ).to.deep.equal([true, true]);
      expect(resolveCalls).to.equal(1);
      // Preloaded empty list short-circuits without touching getAttachments
      expect(
        await checkMarkdownOutputs(template, item, context, {
          ...options,
          attachments: [],
        }),
      ).to.deep.equal([false, true]);
      expect(
        extractAttachmentFileNameFromPath("storage:dir/note.md", "Fallback"),
      ).to.equal("note.md");
      expect(
        extractAttachmentFileNameFromPath("attachments:my.md", "Fallback"),
      ).to.equal("my.md");
      expect(
        extractAttachmentFileNameFromPath("dir\\sub\\rel.md", "Fallback"),
      ).to.equal("rel.md");
      expect(
        extractAttachmentFileNameFromPath("dir/sub/rel.md", "Fallback"),
      ).to.equal("rel.md");
      expect(extractAttachmentFileNameFromPath("", "Fallback.md")).to.equal(
        "Fallback.md",
      );
      expect(isMarkdownAttachmentFile("a.MD", "")).to.equal(true);
      expect(isMarkdownAttachmentFile("a.pdf", "text/markdown")).to.equal(true);
      expect(isMarkdownAttachmentFile("a.pdf", "application/pdf")).to.equal(
        false,
      );
    });

    it("writes localFolder files in overwrite, append, and createNew modes and checks existence", async function () {
      const ctx = makeContext();
      const item = {
        id: 1,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;

      const baseAction: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "localFolder",
        folderPath: "/vault/papers",
        fileNameTemplate: "{{year}}/{{citationKey}} - {{title}}.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };

      const tpl: Pick<ProcessingTemplate, "id" | "finalActions"> = {
        id: "tpl-md",
        finalActions: [baseAction],
      };

      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(false);

      const res1 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: baseAction,
        context: ctx,
        markdown: "# 中文 First",
      });
      expect(res1.targetPath).to.equal(
        "/vault/papers/2026/duan2026deep - Deep Learning for Design.md",
      );
      expect(files.get(res1.targetPath)).to.equal("# 中文 First");
      expect((await IOUtils.stat(res1.targetPath)).size).to.equal(14);
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(true);

      await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: { ...baseAction, writeMode: "append" },
        context: ctx,
        markdown: "# Second",
      });
      expect(files.get(res1.targetPath)).to.equal(
        "# 中文 First\n\n---\n\n# Second",
      );

      const res3 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: { ...baseAction, writeMode: "createNew" },
        context: ctx,
        markdown: "# Third",
      });
      expect(res3.targetPath).to.equal(
        "/vault/papers/2026/duan2026deep - Deep Learning for Design (2).md",
      );

      // 删除原文件或置为 0 字节后，checkTemplateMarkdownArtifactsExist 返回 false
      files.set(res1.targetPath, "");
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(false);
    });

    it("reuses a renamed template attachment, replaces only its old tag and isolates other templates", async function () {
      setPref("processingTemplates", "[]");
      setPref("deletedBuiltinTemplateIds", "[]");
      const template = createBlankProcessingTemplate("stable-md-test");
      template.identifier = "report_reverse";
      TemplateStore.saveTemplate(template);
      const ctx = makeContext();
      const item = {
        id: 2,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "report.md",
        attachmentTags: ["AI-Template:wrong", "ordinary"],
        writeMode: "overwrite",
        contentSource: "merged",
      };
      await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context: ctx,
        markdown: "first",
      });
      expect(attachments[0].tags.map((t) => t.tag)).to.deep.equal([
        "AI-Template:report_reverse",
        "ordinary",
      ]);
      template.identifier = "renamed_report";
      const renamed = TemplateStore.saveTemplate(template);
      renamed.finalActions = [action];
      expect(hasTemplateMarkdownAttachmentsSync(renamed, item, ctx)).to.equal(
        true,
      );
      expect(
        await checkTemplateMarkdownArtifactsExist(renamed, item, ctx),
      ).to.equal(true);
      await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context: ctx,
        markdown: "second",
      });
      expect(attachments).to.have.lengthOf(1);
      expect(attachments[0].tags.map((t) => t.tag)).to.have.members([
        "AI-Template:renamed_report",
        "ordinary",
      ]);
      const other = createBlankProcessingTemplate("other-md-test");
      other.identifier = "other_report";
      TemplateStore.saveTemplate(other);
      await writeTemplateMarkdown({
        item,
        templateId: other.id,
        action: { ...action, writeMode: "createNew" },
        context: ctx,
        markdown: "other",
      });
      expect(attachments).to.have.lengthOf(2);
      expect(files.get(attachments[0].filePath)).to.equal("second");
    });

    it("normalizes spaced current tags while reusing the historical attachment", async function () {
      setPref("processingTemplates", "[]");
      setPref("deletedBuiltinTemplateIds", "[]");
      const template = createBlankProcessingTemplate("custom-1798289824649");
      TemplateStore.saveTemplate(template);
      const item = {
        id: 2,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "old.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };
      const context = makeContext();
      const first = await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context,
        markdown: "old",
      });
      attachments[0].tags.push(
        { tag: "AI-Template: report_reverse" },
        { tag: "ordinary" },
      );
      template.identifier = "report_reverse";
      const renamed = TemplateStore.saveTemplate(template);
      renamed.finalActions = [action];
      expect(
        hasTemplateMarkdownAttachmentsSync(renamed, item, context),
      ).to.equal(true);
      expect(
        await checkTemplateMarkdownArtifactsExist(renamed, item, context),
      ).to.equal(true);
      const result = await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context,
        markdown: "new",
      });
      expect(result.attachmentId).to.equal(first.attachmentId);
      expect(attachments[0].tags.map((tag) => tag.tag)).to.have.members([
        "AI-Template:report_reverse",
        "ordinary",
      ]);
      expect(attachments[0].tags).to.have.lengthOf(2);
    });

    it("prefers an owned attachment over an untagged matching filename", async function () {
      setPref("processingTemplates", "[]");
      setPref("deletedBuiltinTemplateIds", "[]");
      const template = createBlankProcessingTemplate("owned-md");
      TemplateStore.saveTemplate(template);
      const item = {
        id: 2,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "old.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };
      const context = makeContext();
      const first = await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action,
        context,
        markdown: "owned",
      });
      const other = await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action: {
          ...action,
          fileNameTemplate: "new.md",
          writeMode: "createNew",
        },
        context,
        markdown: "ordinary",
      });
      attachments[1].tags = [];
      template.identifier = "renamed-md";
      TemplateStore.saveTemplate(template);
      const result = await writeTemplateMarkdown({
        item,
        templateId: template.id,
        action: { ...action, fileNameTemplate: "new.md" },
        context,
        markdown: "updated",
      });
      expect(result.attachmentId).to.equal(first.attachmentId);
      expect(files.get(other.targetPath)).to.equal("ordinary");
    });

    it("imports and updates attachment markdown with AI-Template tag", async function () {
      const ctx = makeContext();
      const item = {
        id: 2,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;

      const attAction: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{citationKey}} - {{title}}.md",
        attachmentTags: ["AI-Template:tpl-md", "Markdown"],
        writeMode: "overwrite",
        contentSource: "merged",
      };

      const tpl: Pick<ProcessingTemplate, "id" | "finalActions"> = {
        id: "tpl-md",
        finalActions: [attAction],
      };

      const res1 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: attAction,
        context: ctx,
        markdown: "# Summary",
      });
      expect(attachments).to.have.lengthOf(1);
      expect(attachments[0].tags.map((t) => t.tag)).to.deep.equal([
        "AI-Template:tpl-md",
        "Markdown",
      ]);
      expect(files.get(res1.targetPath)).to.equal("# Summary");
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(true);

      await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: { ...attAction, writeMode: "append" },
        context: ctx,
        markdown: "# More",
      });
      expect(attachments).to.have.lengthOf(1);
      expect(files.get(res1.targetPath)).to.equal("# Summary\n\n---\n\n# More");

      await writeTemplateMarkdown({
        item,
        templateId: "tpl-md",
        action: { ...attAction, writeMode: "createNew" },
        context: ctx,
        markdown: "# Copy",
      });
      expect(attachments).to.have.lengthOf(2);
      expect(attachments[1].title).to.equal(
        "duan2026deep - Deep Learning for Design (2).md",
      );

      // 删除所有附件后判定未完成
      attachments.forEach((a) => {
        a.deleted = true;
      });
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(false);
    });

    it("keeps multiple attachment actions distinct without overwriting and requires all to exist", async function () {
      const ctx = makeContext();
      const item = {
        id: 3,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;

      const actSummary: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{citationKey}} - Summary.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };
      const actNotes: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{citationKey}} - Notes.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };
      const tpl: Pick<ProcessingTemplate, "id" | "finalActions"> = {
        id: "tpl-multi-att",
        finalActions: [actSummary, actNotes],
      };

      const res1 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-multi-att",
        action: actSummary,
        context: ctx,
        markdown: "# Summary",
        allowTagFallback: false,
      });
      expect(attachments).to.have.lengthOf(1);
      expect(res1.fileName).to.equal("duan2026deep - Summary.md");
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(false);
      expect(hasTemplateMarkdownAttachmentsSync(tpl, item, ctx)).to.equal(
        false,
      );

      const res2 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-multi-att",
        action: actNotes,
        context: ctx,
        markdown: "# Notes",
        allowTagFallback: false,
      });
      expect(attachments).to.have.lengthOf(2);
      expect(res2.fileName).to.equal("duan2026deep - Notes.md");
      expect(files.get(res1.targetPath)).to.equal("# Summary");
      expect(files.get(res2.targetPath)).to.equal("# Notes");
      expect(
        await checkTemplateMarkdownArtifactsExist(tpl, item, ctx),
      ).to.equal(true);
      expect(hasTemplateMarkdownAttachmentsSync(tpl, item, ctx)).to.equal(true);
    });

    it("never writes linked files and rejects unowned or edited stored files", async function () {
      const item = {
        id: 2,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;
      const action: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "Report.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };
      const write = () =>
        writeTemplateMarkdown({
          item,
          templateId: "safe-md",
          action,
          context: makeContext(),
          markdown: "new",
          protection: { automatic: true },
        });
      const first = await write();
      files.set(first.targetPath, "original");
      await write().then(
        () => expect.fail(),
        (error) =>
          expect(error.message).to.equal(getString("artifact-conflict")),
      );
      attachments[0].tags = [];
      await write().then(
        () => expect.fail(),
        (error) =>
          expect(error.message).to.equal(getString("artifact-conflict")),
      );
      attachments[0].attachmentLinkMode = 2;
      await write().then(
        () => expect.fail(),
        (error) =>
          expect(error.message).to.equal(getString("artifact-conflict")),
      );
      const copy = await writeTemplateMarkdown({
        item,
        templateId: "safe-md",
        action: { ...action, writeMode: "createNew" },
        context: makeContext(),
        markdown: "new",
      });
      expect(copy.targetPath).not.to.equal(first.targetPath);
      expect(files.get(first.targetPath)).to.equal("original");
      expect(attachments[0].tags).to.deep.equal([]);
    });

    it("ensures parent directory exists before overwriting an existing attachment", async function () {
      const ctx = makeContext();
      const item = {
        id: 4,
        getAttachments: () => attachments.map((a) => a.id),
      } as unknown as Zotero.Item;

      const attAction: WriteMarkdownAction = {
        type: "writeMarkdown",
        destination: "attachment",
        fileNameTemplate: "{{citationKey}}.md",
        writeMode: "overwrite",
        contentSource: "merged",
      };

      const res1 = await writeTemplateMarkdown({
        item,
        templateId: "tpl-dir",
        action: attAction,
        context: ctx,
        markdown: "# Initial",
      });
      madeDirs = [];
      files.delete(res1.targetPath);

      await writeTemplateMarkdown({
        item,
        templateId: "tpl-dir",
        action: attAction,
        context: ctx,
        markdown: "# Rewritten",
      });
      expect(madeDirs).to.include("/zotero/storage/100");
      expect(files.get(res1.targetPath)).to.equal("# Rewritten");
    });
  });
});
