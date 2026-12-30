import { expect } from "chai";
import { getString } from "../../src/utils/locale";
import {
  clearLibraryExtraKeysCache,
  collectExtraKeysFromTexts,
  listLibraryExtraKeys,
  listStandardFieldOptions,
  mergeFieldValue,
  normalizeJsonFieldValue,
  parseExtraEntries,
  parseExtraMap,
  parseFieldsJsonObject,
  readExtraKeyValue,
  readItemFieldValue,
  STANDARD_FIELD_SHORT_VARIABLE_MAP,
  updateExtraKeyValue,
  writeItemFieldMappings,
  writeItemFieldValue,
} from "../../src/modules/templates/itemFieldService";

function createMockItem(options: {
  fields?: Record<string, string>;
  itemTypeID?: number;
  deleted?: boolean;
}) {
  const fields = { ...(options.fields || {}) };
  let saveCount = 0;
  const item = {
    id: 101,
    libraryID: 1,
    itemTypeID: options.itemTypeID ?? 1,
    deleted: options.deleted ?? false,
    getField(name: string) {
      return fields[name] ?? "";
    },
    setField(name: string, value: string) {
      fields[name] = value;
    },
    async saveTx() {
      saveCount++;
    },
  };
  return {
    item: item as unknown as Zotero.Item,
    fields,
    getSaveCount: () => saveCount,
  };
}

describe("itemFieldService", function () {
  it("parses and reads Extra key-values case-insensitively while ignoring non-kv lines", function () {
    const extra = [
      "Citation Key: vaswani2017attention",
      "A free-form note without colon",
      "",
      "AI-Score: 9.5",
      "Summary: First line",
      "  Second line",
    ].join("\n");

    const entries = parseExtraEntries(extra);
    expect(entries).to.have.lengthOf(5);
    expect(readExtraKeyValue(extra, "citation key")).to.equal(
      "vaswani2017attention",
    );
    expect(readExtraKeyValue(extra, "AI-SCORE")).to.equal("9.5");
    expect(readExtraKeyValue(extra, "summary")).to.equal(
      "First line\nSecond line",
    );
    expect(readExtraKeyValue(extra, "missing")).to.equal("");

    const map = parseExtraMap(extra);
    expect(map["Citation Key"]).to.equal("vaswani2017attention");
    expect(map["AI-Score"]).to.equal("9.5");
  });

  it("overwrites an existing Extra key in place and preserves unrelated lines and trailing blanks", function () {
    const extra = [
      "Citation Key: smith2024",
      "Free text line",
      "",
      "AI-Tag: old",
      "  old continuation",
      "Tex.Archive: arxiv",
      "",
    ].join("\n");

    const updated = updateExtraKeyValue(
      extra,
      "ai-tag",
      "new-value",
      "overwrite",
    );
    expect(updated).to.equal(
      [
        "Citation Key: smith2024",
        "Free text line",
        "",
        "AI-Tag: new-value",
        "Tex.Archive: arxiv",
        "",
      ].join("\n"),
    );
  });

  it("appends to an existing Extra key or creates a new key at the end before trailing blank lines", function () {
    const extra = "Citation Key: doe2023\nAI-Note: line1\n\n";
    const appended = updateExtraKeyValue(extra, "ai-note", "line2", "append");
    expect(appended).to.equal(
      "Citation Key: doe2023\nAI-Note: line1\n  line2\n\n",
    );

    const added = updateExtraKeyValue(appended, "AI-Status", "done", "append");
    expect(added).to.equal(
      "Citation Key: doe2023\nAI-Note: line1\n  line2\nAI-Status: done\n\n",
    );
  });

  it("merges field values for overwrite and append modes", function () {
    expect(mergeFieldValue("old", "new", "overwrite")).to.equal("new");
    expect(mergeFieldValue("old", "new", "append")).to.equal("old\nnew");
    expect(mergeFieldValue("", "new", "append")).to.equal("new");
    expect(mergeFieldValue("old", "", "append")).to.equal("old");
  });

  it("reads and writes standard fields and Extra keys via Zotero adapter and validates field legality", async function () {
    const prevZotero = globalThis.Zotero;
    globalThis.Zotero = {
      ...prevZotero,
      ItemFields: {
        getID: (name: string) =>
          ({ title: 1, shortTitle: 2, extra: 3, archive: 4 })[name] || 0,
        isValidForType: (fieldID: number) => fieldID !== 4,
      },
    } as unknown as typeof Zotero;

    try {
      const mock = createMockItem({
        fields: { title: "Paper", shortTitle: "Short", extra: "Foo: bar" },
      });

      expect(readItemFieldValue(mock.item, "standardField", "title")).to.equal(
        "Paper",
      );
      expect(readItemFieldValue(mock.item, "extraKey", "foo")).to.equal("bar");

      const stdRes = await writeItemFieldValue(
        mock.item,
        "standardField",
        "shortTitle",
        "Updated",
        "append",
      );
      expect(stdRes.changed).to.equal(true);
      expect(mock.fields.shortTitle).to.equal("Short\nUpdated");
      expect(mock.getSaveCount()).to.equal(1);

      const extraRes = await writeItemFieldValue(
        mock.item,
        "extraKey",
        "FOO",
        "baz",
        "overwrite",
      );
      expect(extraRes.changed).to.equal(true);
      expect(mock.fields.extra).to.equal("Foo: baz");
      expect(mock.getSaveCount()).to.equal(2);

      let invalidThrown = false;
      try {
        await writeItemFieldValue(
          mock.item,
          "standardField",
          "archive",
          "x",
          "overwrite",
        );
      } catch {
        invalidThrown = true;
      }
      expect(invalidThrown).to.equal(true);
      expect(mock.getSaveCount()).to.equal(2);
    } finally {
      globalThis.Zotero = prevZotero;
    }
  });

  it("does not misparse bare URL lines as Extra key-value pairs", function () {
    const extra = [
      "https://arxiv.org/abs/1706.03762",
      "Citation Key: vaswani2017",
      "URL: https://example.com/paper",
    ].join("\n");

    const entries = parseExtraEntries(extra);
    expect(entries[0].kind).to.equal("raw");
    expect(readExtraKeyValue(extra, "https")).to.equal("");
    expect(readExtraKeyValue(extra, "URL")).to.equal(
      "https://example.com/paper",
    );

    const updated = updateExtraKeyValue(extra, "AI-Note", "ok", "overwrite");
    expect(updated).to.include("https://arxiv.org/abs/1706.03762");
    expect(updated).to.include("AI-Note: ok");
  });

  it("supports base-mapped Zotero standard fields via getFieldIDFromTypeAndBase", async function () {
    const prevZotero = globalThis.Zotero;
    globalThis.Zotero = {
      ...prevZotero,
      ItemFields: {
        getID: (name: string) =>
          ({ publicationTitle: 10, proceedingsTitle: 11 })[name] || 0,
        getName: (id: number) =>
          ({ 10: "publicationTitle", 11: "proceedingsTitle" })[id] || false,
        isValidForType: (fieldID: number, itemTypeID: number) =>
          itemTypeID === 2 ? fieldID === 11 : fieldID === 10,
        getFieldIDFromTypeAndBase: (itemTypeID: number, baseFieldID: number) =>
          itemTypeID === 2 && baseFieldID === 10 ? 11 : false,
      },
    } as unknown as typeof Zotero;

    try {
      const mock = createMockItem({
        itemTypeID: 2,
        fields: { proceedingsTitle: "NeurIPS" },
      });
      const res = await writeItemFieldValue(
        mock.item,
        "standardField",
        "publicationTitle",
        "ICML",
        "overwrite",
      );
      expect(res.changed).to.equal(true);
      expect(res.previousValue).to.equal("NeurIPS");
      expect(mock.fields.proceedingsTitle).to.equal("ICML");
      expect(mock.getSaveCount()).to.equal(1);
    } finally {
      globalThis.Zotero = prevZotero;
    }
  });

  it("lists standard field options using Zotero 11 single-arg getLocalizedString and excludes internal fields", function () {
    expect(STANDARD_FIELD_SHORT_VARIABLE_MAP).to.deep.equal({
      title: "title",
      shortTitle: "shortTitle",
      publicationTitle: "publicationTitle",
      abstractNote: "abstract",
      DOI: "doi",
    });

    const prevZotero = globalThis.Zotero;
    const localizedArgCounts: number[] = [];
    globalThis.Zotero = {
      ...prevZotero,
      ItemFields: {
        getAll: () => [
          { id: 1, name: "title" },
          { id: 2, name: "shortTitle" },
          { id: 3, name: "abstractNote" },
          { id: 4, name: "extra" },
          { id: 5, name: "dateAdded" },
          { id: 6, name: "dateModified" },
          { id: 7, name: "itemType" },
          { id: 8, name: "charset" },
          { id: 9, name: "mimeType" },
          { id: 10, name: "contentType" },
          { id: 11, name: "note" },
          { id: 12, name: "DOI" },
        ],
        getLocalizedString(...args: unknown[]) {
          localizedArgCounts.push(args.length);
          const labels: Record<string, string> = {
            title: "标题",
            shortTitle: "短标题",
            abstractNote: "摘要",
            DOI: "DOI",
          };
          return labels[String(args[0])] || String(args[0]);
        },
        isBaseField: (id: number) => id === 1 || id === 2,
      },
    } as unknown as typeof Zotero;

    try {
      const options = listStandardFieldOptions();
      expect(options.map((o) => o.name)).to.deep.equal([
        "title",
        "shortTitle",
        "abstractNote",
        "DOI",
      ]);
      expect(localizedArgCounts).to.deep.equal([1, 1, 1, 1]);
      expect(options[0]).to.deep.equal({
        name: "title",
        label: "标题",
        isBaseField: true,
        shortVariable: "title",
      });
      expect(options[2]).to.deep.equal({
        name: "abstractNote",
        label: "摘要",
        isBaseField: false,
        shortVariable: "abstract",
      });
      expect(options[3].shortVariable).to.equal("doi");
    } finally {
      globalThis.Zotero = prevZotero;
    }

    // Fallback list when Zotero.ItemFields.getAll is absent
    globalThis.Zotero = { ...prevZotero } as unknown as typeof Zotero;
    try {
      const fallback = listStandardFieldOptions();
      expect(fallback.length).to.be.greaterThan(10);
      expect(fallback.some((o) => o.name === "shortTitle")).to.equal(true);
      expect(fallback.some((o) => o.name === "extra")).to.equal(false);
    } finally {
      globalThis.Zotero = prevZotero;
    }
  });

  it("collects and caches library Extra keys keeping tex.* and Citation Key", async function () {
    const collected = collectExtraKeysFromTexts([
      "Citation Key: a2024\ntex.archive: arXiv\nsummary: one\nSummary: dup-in-same-item",
      "citation key: b2024\nSummary: two",
      "Citation Key: c2024\nSummary: three\nMethod: qualitative",
      "method: quantitative",
    ]);
    expect(collected).to.deep.equal([
      { key: "Citation Key", count: 3 },
      { key: "Summary", count: 3 },
      { key: "Method", count: 2 },
      { key: "tex.archive", count: 1 },
    ]);

    const prevZotero = globalThis.Zotero;
    let getAllCalls = 0;
    const mockItems = [
      {
        deleted: false,
        isRegularItem: () => true,
        getField: (name: string) =>
          name === "extra" ? "Citation Key: k1\nSummary: s1" : "",
      },
      {
        deleted: false,
        isRegularItem: () => false, // attachment/note ignored
        getField: (name: string) => (name === "extra" ? "Ignored: x" : ""),
      },
      {
        deleted: true, // deleted ignored
        isRegularItem: () => true,
        getField: (name: string) => (name === "extra" ? "DeletedKey: y" : ""),
      },
    ];
    globalThis.Zotero = {
      ...prevZotero,
      Items: {
        getAll: async (
          _libId?: number,
          onlyTopLevel?: boolean,
          includeDeleted?: boolean,
          asIDs?: boolean,
        ) => {
          expect(onlyTopLevel).to.equal(true);
          expect(includeDeleted).to.equal(false);
          expect(asIDs).to.equal(false);
          getAllCalls++;
          return mockItems;
        },
      },
    } as unknown as typeof Zotero;

    try {
      clearLibraryExtraKeysCache();
      const first = await listLibraryExtraKeys(1);
      const second = await listLibraryExtraKeys(1);
      expect(getAllCalls).to.equal(1);
      expect(first).to.deep.equal([
        { key: "Citation Key", count: 1 },
        { key: "Summary", count: 1 },
      ]);
      expect(second).to.deep.equal(first);

      const refreshed = await listLibraryExtraKeys(1, { forceRefresh: true });
      expect(getAllCalls).to.equal(2);
      expect(refreshed).to.deep.equal(first);

      clearLibraryExtraKeysCache(1);
      await listLibraryExtraKeys(1);
      expect(getAllCalls).to.equal(3);

      // Defensive: synchronous Zotero.Item[] return scans properly and ignores bare ID numbers
      clearLibraryExtraKeysCache(2);
      globalThis.Zotero = {
        ...prevZotero,
        Items: {
          getAll: (
            _libId?: number,
            onlyTopLevel?: boolean,
            includeDeleted?: boolean,
            asIDs?: boolean,
          ) => {
            expect(onlyTopLevel).to.equal(true);
            expect(includeDeleted).to.equal(false);
            expect(asIDs).to.equal(false);
            return [
              12345 as unknown as Zotero.Item,
              {
                deleted: false,
                isRegularItem: () => true,
                getField: (name: string) =>
                  name === "extra" ? "SyncKey: ok" : "",
              } as unknown as Zotero.Item,
            ];
          },
        },
      } as unknown as typeof Zotero;
      const syncScanned = await listLibraryExtraKeys(2);
      expect(syncScanned).to.deep.equal([{ key: "SyncKey", count: 1 }]);
    } finally {
      clearLibraryExtraKeysCache();
      globalThis.Zotero = prevZotero;
    }
  });

  it("handles multi-paragraph Extra values with blank lines without truncation or orphan lines on overwrite", function () {
    const base = "Citation Key: k1\nSummary: old\nNext: keep";
    const written = updateExtraKeyValue(
      base,
      "Summary",
      "第一段\n\n第二段",
      "overwrite",
    );
    expect(written).to.equal(
      "Citation Key: k1\nSummary: 第一段\n  第二段\nNext: keep",
    );
    expect(readExtraKeyValue(written, "Summary")).to.equal("第一段\n第二段");

    const overwritten = updateExtraKeyValue(
      written,
      "Summary",
      "已更新",
      "overwrite",
    );
    expect(overwritten).to.equal(
      "Citation Key: k1\nSummary: 已更新\nNext: keep",
    );

    const writtenWhitespaceBlank = updateExtraKeyValue(
      overwritten,
      "Summary",
      "段落A\n   \n\n段落B",
      "overwrite",
    );
    expect(writtenWhitespaceBlank).to.equal(
      "Citation Key: k1\nSummary: 段落A\n  段落B\nNext: keep",
    );
    expect(readExtraKeyValue(writtenWhitespaceBlank, "Summary")).to.equal(
      "段落A\n段落B",
    );
  });

  it("normalizes JSON field values and parses plain JSON objects strictly", function () {
    expect(normalizeJsonFieldValue(null)).to.equal(null);
    expect(normalizeJsonFieldValue(undefined)).to.equal(null);
    expect(normalizeJsonFieldValue("   ")).to.equal(null);
    expect(normalizeJsonFieldValue("  hello  ")).to.equal("hello");
    expect(normalizeJsonFieldValue(42)).to.equal("42");
    expect(normalizeJsonFieldValue(false)).to.equal("false");
    expect(normalizeJsonFieldValue([" a ", "", null, 2, true, {}])).to.equal(
      "a, 2, true",
    );
    expect(normalizeJsonFieldValue(["", null, {}])).to.equal(null);
    expect(normalizeJsonFieldValue({ nested: true })).to.equal(null);

    const parsed = parseFieldsJsonObject(
      'Result:\n```json\n{"shortTitle": "Attention", "Summary": "Line1"}\n```',
    );
    expect(parsed).to.deep.equal({
      shortTitle: "Attention",
      Summary: "Line1",
    });

    let arrayErr: Error | null = null;
    try {
      parseFieldsJsonObject('["not", "an", "object"]');
    } catch (error) {
      arrayErr = error as Error;
    }
    expect(arrayErr).to.not.equal(null);
    expect(arrayErr?.name).to.equal("FieldOutputParseError");
    expect(arrayErr?.message).to.include(
      getString("template-error-invalid-fields-json", {
        args: { reason: "JSON root must be an object" },
      }),
    );
  });

  it("fills only empty fields and preserves formatted Extra values across mappings", async function () {
    const original = "Summary:  keep me\n  second line";
    const mock = createMockItem({
      fields: { title: "  existing  ", extra: original },
      itemTypeID: globalThis.Zotero?.ItemTypes?.getID("journalArticle") || 1,
    });
    const direct = await writeItemFieldValue(
      mock.item,
      "extraKey",
      "Summary",
      "new",
      "fillEmpty",
    );
    expect(direct.changed).to.equal(false);
    expect(mock.item.getField("extra")).to.equal(original);
    const result = await writeItemFieldMappings(
      mock.item,
      [
        {
          jsonKey: "title",
          targetType: "standardField",
          fieldName: "title",
          writeMode: "fillEmpty",
        },
        {
          jsonKey: "summary",
          targetType: "extraKey",
          fieldName: "Summary",
          writeMode: "fillEmpty",
        },
        {
          jsonKey: "method",
          targetType: "extraKey",
          fieldName: "Method",
          writeMode: "fillEmpty",
        },
      ],
      { title: "new", summary: "new", method: "case study" },
    );
    expect(result.unchanged).to.have.lengthOf(2);
    expect(result.written).to.have.lengthOf(1);
    expect(mock.item.getField("title")).to.equal("  existing  ");
    expect(mock.item.getField("extra")).to.equal(
      original + "\nMethod: case study",
    );
  });

  it("batch-writes field mappings in a single saveTx and records skipped/unchanged entries accurately", async function () {
    const prevZotero = globalThis.Zotero;
    globalThis.Zotero = {
      ...prevZotero,
      ItemFields: {
        getID: (name: string) =>
          ({ title: 1, shortTitle: 2, archive: 4 })[name] || 0,
        isValidForType: (fieldID: number) => fieldID !== 4,
      },
      Libraries: {
        isEditable: () => true,
      },
    } as unknown as typeof Zotero;

    try {
      const mock = createMockItem({
        fields: {
          title: "Original",
          shortTitle: "Same",
          extra: "Citation Key: k1\nSummary: old",
        },
      });

      const result = await writeItemFieldMappings(
        mock.item,
        [
          {
            jsonKey: "shortTitle",
            targetType: "standardField",
            fieldName: "shortTitle",
            writeMode: "overwrite",
          },
          {
            jsonKey: "summary",
            targetType: "extraKey",
            fieldName: "Summary",
            writeMode: "overwrite",
          },
          {
            jsonKey: "Method",
            targetType: "extraKey",
            fieldName: "Method",
            writeMode: "overwrite",
          },
          {
            jsonKey: "Archive",
            targetType: "standardField",
            fieldName: "archive",
            writeMode: "overwrite",
          },
          {
            jsonKey: "EmptyVal",
            targetType: "extraKey",
            fieldName: "EmptyVal",
            writeMode: "overwrite",
          },
          {
            jsonKey: "",
            targetType: "extraKey",
            fieldName: "NoKey",
            writeMode: "overwrite",
          },
        ],
        {
          shortTitle: "Same",
          Summary: "Line 1\nLine 2",
          Method: ["Survey", "Interview"],
          Archive: "arXiv",
          EmptyVal: "   ",
        },
      );

      expect(result.changed).to.equal(true);
      expect(mock.getSaveCount()).to.equal(1);
      expect(result.written.map((w) => w.fieldName)).to.deep.equal([
        "Summary",
        "Method",
      ]);
      expect(result.unchanged.map((u) => u.fieldName)).to.deep.equal([
        "shortTitle",
      ]);
      expect(result.skipped).to.deep.equal([
        {
          jsonKey: "Archive",
          targetType: "standardField",
          fieldName: "archive",
          reason: "invalid-field-for-type",
        },
        {
          jsonKey: "EmptyVal",
          targetType: "extraKey",
          fieldName: "EmptyVal",
          reason: "missing-or-empty",
        },
        {
          jsonKey: "",
          targetType: "extraKey",
          fieldName: "NoKey",
          reason: "empty-mapping-config",
        },
      ]);
      expect(mock.fields.extra).to.equal(
        "Citation Key: k1\nSummary: Line 1\n  Line 2\nMethod: Survey, Interview",
      );

      // Read-only library throws explicitly
      globalThis.Zotero = {
        ...globalThis.Zotero,
        Libraries: {
          isEditable: () => false,
        },
      } as unknown as typeof Zotero;
      let readOnlyThrown = false;
      try {
        await writeItemFieldMappings(mock.item, [], {});
      } catch (error) {
        readOnlyThrown = (error as Error).message.includes(
          getString("taxonomy-error-library-read-only", {
            args: { libraryId: mock.item.libraryID },
          }),
        );
      }
      expect(readOnlyThrown).to.equal(true);
    } finally {
      globalThis.Zotero = prevZotero;
    }
  });
});
