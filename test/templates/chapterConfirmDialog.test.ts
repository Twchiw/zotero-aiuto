import { expect } from "chai";
import {
  createChapterConfirmRows,
  deselectSuggestedSkipRows,
  finalizeConfirmedChapters,
  hasValidChapterTitle,
  isLikelyNonBodyChapter,
  mergeChapterRowWithPrevious,
  moveChapterRow,
  setAllChapterRowsSelection,
  toggleChapterRowSelection,
  updateChapterRowTitle,
  type ConfirmableChapterItem,
} from "../../src/modules/views/ChapterConfirmDialog";

const SAMPLE_CHAPTERS: ConfirmableChapterItem[] = [
  {
    id: "raw-1",
    chapter_title_zh: "引言",
    chapter_title_en: "1. Introduction",
    charCount: 1200,
    preview: "Background and motivation...",
  },
  {
    id: "raw-2",
    chapter_title_zh: "方法",
    chapter_title_en: "2. Method",
    charCount: 3400,
    preview: "Our proposed framework...",
  },
  {
    id: "raw-3",
    chapter_title_zh: "致谢",
    chapter_title_en: "Acknowledgments",
    charCount: 300,
  },
  {
    id: "raw-4",
    chapter_title_zh: "参考文献",
    chapter_title_en: "7. References",
    charCount: 2100,
  },
];

describe("ChapterConfirmDialog pure state helpers", function () {
  describe("isLikelyNonBodyChapter", function () {
    it("recognizes common non-body sections in Chinese and English with numbering", function () {
      const positives: Array<[string, string]> = [
        ["参考文献", ""],
        ["7. 参考文献", "References"],
        ["", "7.1 References"],
        ["", "Bibliography"],
        ["致谢", ""],
        ["", "Acknowledgments"],
        ["", "Acknowledgements"],
        ["附录", ""],
        ["附录 A：补充证明", "Appendix A: Proofs"],
        ["", "Appendix B"],
        ["", "Funding"],
        ["", "Conflict of Interest"],
        ["", "Conflicts of Interest"],
        ["", "Author Contributions"],
        ["", "CRediT Authorship Contribution Statement"],
        ["利益冲突声明", ""],
        ["作者贡献", ""],
        ["资助信息", ""],
        ["数据可用性声明", "Data Availability Statement"],
        ["补充材料", "Supplementary Material"],
        ["", "A. Appendix"],
        ["", "## References"],
      ];

      for (const [zh, en] of positives) {
        expect(
          isLikelyNonBodyChapter(zh, en),
          `expected true for zh="${zh}" en="${en}"`,
        ).to.equal(true);
      }
    });

    it("does not misclassify normal body sections or empty strings", function () {
      const negatives: Array<[string, string]> = [
        ["", ""],
        ["   ", "   "],
        ["引言", "1. Introduction"],
        ["相关工作", "2. Related Work"],
        ["研究方法", "3. Methodology"],
        ["参考架构设计", "4.1 Reference Architecture"],
        ["实验结果与分析", "5. Experiments and Results"],
        ["结论", "6. Conclusion"],
        ["附录讨论", "Appendix Discussion"],
      ];

      for (const [zh, en] of negatives) {
        expect(
          isLikelyNonBodyChapter(zh, en),
          `expected false for zh="${zh}" en="${en}"`,
        ).to.equal(false);
      }
    });
  });

  describe("row creation and selection", function () {
    it("creates rows selected by default, marks suggestedSkip, and deduplicates keys", function () {
      const rows = createChapterConfirmRows([
        ...SAMPLE_CHAPTERS,
        { id: "raw-1", chapter_title_zh: "补充", chapter_title_en: "Extra" },
      ]);

      expect(rows).to.have.lengthOf(5);
      expect(rows.every((row) => row.selected)).to.equal(true);
      expect(rows.map((row) => row.suggestedSkip)).to.deep.equal([
        false,
        false,
        true,
        true,
        false,
      ]);
      expect(new Set(rows.map((row) => row.key)).size).to.equal(5);
      expect(rows[0].charCount).to.equal(1200);
      expect(rows[0].preview).to.equal("Background and motivation...");
    });

    it("toggles individual rows and handles out-of-range indices", function () {
      const rows = createChapterConfirmRows(SAMPLE_CHAPTERS);

      const toggled = toggleChapterRowSelection(rows, 1);
      expect(toggled[1].selected).to.equal(false);
      expect(rows[1].selected).to.equal(true);

      const forced = toggleChapterRowSelection(toggled, 1, true);
      expect(forced[1].selected).to.equal(true);

      expect(toggleChapterRowSelection(rows, -1)).to.equal(rows);
      expect(toggleChapterRowSelection(rows, 99)).to.equal(rows);
    });

    it("sets all rows selected or deselected", function () {
      const rows = createChapterConfirmRows(SAMPLE_CHAPTERS);

      const none = setAllChapterRowsSelection(rows, false);
      expect(none.every((row) => !row.selected)).to.equal(true);

      const all = setAllChapterRowsSelection(none, true);
      expect(all.every((row) => row.selected)).to.equal(true);
    });

    it("deselects suggestedSkip rows while preserving rows if all are suggestedSkip", function () {
      const mixed = createChapterConfirmRows(SAMPLE_CHAPTERS);
      const skipped = deselectSuggestedSkipRows(mixed);
      expect(skipped.map((row) => row.selected)).to.deep.equal([
        true,
        true,
        false,
        false,
      ]);

      const allNonBody = createChapterConfirmRows([
        {
          id: "a",
          chapter_title_zh: "致谢",
          chapter_title_en: "Acknowledgments",
        },
        {
          id: "b",
          chapter_title_zh: "参考文献",
          chapter_title_en: "References",
        },
      ]);
      const preserved = deselectSuggestedSkipRows(allNonBody);
      expect(preserved.map((row) => row.selected)).to.deep.equal([true, true]);

      const bodyOnly = createChapterConfirmRows(SAMPLE_CHAPTERS.slice(0, 2));
      const untouched = deselectSuggestedSkipRows(bodyOnly);
      expect(untouched.map((row) => row.selected)).to.deep.equal([true, true]);
    });
  });

  describe("editing, moving, and merging", function () {
    it("updates titles in place and refreshes suggestedSkip", function () {
      const rows = createChapterConfirmRows(SAMPLE_CHAPTERS);
      const renamedBody = updateChapterRowTitle(rows, 3, {
        chapter_title_zh: "病例研究",
        chapter_title_en: "Case Study",
      });
      expect(renamedBody[3].chapter_title_zh).to.equal("病例研究");
      expect(renamedBody[3].chapter_title_en).to.equal("Case Study");
      expect(renamedBody[3].suggestedSkip).to.equal(false);

      const renamedSkip = updateChapterRowTitle(rows, 0, {
        chapter_title_zh: "附录",
      });
      expect(renamedSkip[0].suggestedSkip).to.equal(true);
      expect(renamedSkip[0].chapter_title_en).to.equal("1. Introduction");

      expect(
        updateChapterRowTitle(rows, -1, { chapter_title_zh: "x" }),
      ).to.equal(rows);
    });

    it("moves rows up and down and respects boundaries", function () {
      const rows = createChapterConfirmRows(SAMPLE_CHAPTERS);

      expect(moveChapterRow(rows, 0, -1)).to.equal(rows);
      expect(moveChapterRow(rows, rows.length - 1, 1)).to.equal(rows);

      const movedUp = moveChapterRow(rows, 1, -1);
      expect(movedUp.map((row) => row.key)).to.deep.equal([
        "raw-2",
        "raw-1",
        "raw-3",
        "raw-4",
      ]);

      const movedDown = moveChapterRow(movedUp, 0, 1);
      expect(movedDown.map((row) => row.key)).to.deep.equal([
        "raw-1",
        "raw-2",
        "raw-3",
        "raw-4",
      ]);
    });

    it("merges a row with the previous row with deduplication, charCount sum, and OR selection", function () {
      const rows = createChapterConfirmRows([
        {
          id: "c1",
          chapter_title_zh: "方法",
          chapter_title_en: "Method",
          charCount: 1000,
          preview: "First preview",
        },
        {
          id: "c2",
          chapter_title_zh: "实验",
          chapter_title_en: "method",
          charCount: 2500,
          preview: "Second preview",
        },
        {
          id: "c3",
          chapter_title_zh: "",
          chapter_title_en: "Ablation",
        },
      ]);

      expect(mergeChapterRowWithPrevious(rows, 0)).to.equal(rows);
      expect(mergeChapterRowWithPrevious(rows, 5)).to.equal(rows);

      const withPrevUnselected = toggleChapterRowSelection(rows, 0, false);
      const merged = mergeChapterRowWithPrevious(withPrevUnselected, 1);
      expect(merged).to.have.lengthOf(2);
      expect(merged[0].key).to.equal("c1");
      expect(merged[0].chapter_title_zh).to.equal("方法 / 实验");
      expect(merged[0].chapter_title_en).to.equal("Method");
      expect(merged[0].charCount).to.equal(3500);
      expect(merged[0].selected).to.equal(true);
      expect(merged[0].preview).to.equal("First preview");

      const mergedPartialCount = mergeChapterRowWithPrevious(merged, 1);
      expect(mergedPartialCount).to.have.lengthOf(1);
      expect(mergedPartialCount[0].chapter_title_zh).to.equal("方法 / 实验");
      expect(mergedPartialCount[0].chapter_title_en).to.equal(
        "Method / Ablation",
      );
      expect(mergedPartialCount[0].charCount).to.equal(3500);
    });
  });

  describe("finalizeConfirmedChapters", function () {
    it("filters unselected and blank-title rows, falls back zh to en, reassigns sequential ids, and applies maxChapters", function () {
      const rows = createChapterConfirmRows([
        {
          id: "x1",
          chapter_title_zh: "  引言  ",
          chapter_title_en: "  Introduction ",
          charCount: 500,
          preview: "Intro preview",
        },
        {
          id: "x2",
          chapter_title_zh: "   ",
          chapter_title_en: "  Related Work  ",
        },
        {
          id: "x3",
          chapter_title_zh: "  ",
          chapter_title_en: "  ",
        },
        {
          id: "x4",
          chapter_title_zh: "未选中",
          chapter_title_en: "Unselected",
        },
        {
          id: "x5",
          chapter_title_zh: "结论",
          chapter_title_en: "Conclusion",
        },
      ]);

      const prepared = toggleChapterRowSelection(rows, 3, false);
      const finalized = finalizeConfirmedChapters(prepared);
      expect(finalized).to.deep.equal([
        {
          id: "ch1",
          chapter_title_zh: "引言",
          chapter_title_en: "Introduction",
          charCount: 500,
          preview: "Intro preview",
        },
        {
          id: "ch2",
          chapter_title_zh: "Related Work",
          chapter_title_en: "Related Work",
        },
        {
          id: "ch3",
          chapter_title_zh: "结论",
          chapter_title_en: "Conclusion",
        },
      ]);

      const truncated = finalizeConfirmedChapters(prepared, 2);
      expect(truncated).to.have.lengthOf(2);
      expect(truncated.map((item) => item.id)).to.deep.equal(["ch1", "ch2"]);
    });

    it("preserves, normalizes, and deduplicates sourceHeadingIds through create, merge, and finalize", function () {
      const rows = createChapterConfirmRows([
        {
          id: "c1",
          chapter_title_zh: "引言",
          chapter_title_en: "Introduction",
          sourceHeadingIds: [" h2 ", "h3", "h2", ""],
        },
        {
          id: "c2",
          chapter_title_zh: "方法",
          chapter_title_en: "Method",
          sourceHeadingIds: ["h3", "h4"],
        },
        {
          id: "c3",
          chapter_title_zh: " ",
          chapter_title_en: " ",
        },
      ]);

      expect(rows[0].sourceHeadingIds).to.deep.equal(["h2", "h3"]);
      expect(rows[1].sourceHeadingIds).to.deep.equal(["h3", "h4"]);
      expect(rows[2].sourceHeadingIds).to.equal(undefined);
      expect(hasValidChapterTitle(rows[0])).to.equal(true);
      expect(hasValidChapterTitle(rows[2])).to.equal(false);

      const merged = mergeChapterRowWithPrevious(rows, 1);
      expect(merged[0].sourceHeadingIds).to.deep.equal(["h2", "h3", "h4"]);

      const finalized = finalizeConfirmedChapters(merged);
      expect(finalized).to.have.lengthOf(1);
      expect(finalized[0].sourceHeadingIds).to.deep.equal(["h2", "h3", "h4"]);
    });
  });
});
