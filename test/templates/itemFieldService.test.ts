import { expect } from "chai";
import {
  mergeFieldValue,
  parseExtraEntries,
  parseExtraMap,
  readExtraKeyValue,
  readItemFieldValue,
  updateExtraKeyValue,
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
});
