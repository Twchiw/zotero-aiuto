import { expect } from "chai";
import {
  formatHeadingTreeForPlanning,
  parseMarkdownHeadingTree,
} from "../../src/modules/templates/markdownHeadingTree";

describe("markdownHeadingTree", function () {
  it("parses multi-level ATX headings with exact offsets and cleaned titles", function () {
    const markdown = [
      "# **Paper Title** #",
      "",
      "## 1. Introduction",
      "This paper introduces a new method for structured reading of scholarly PDFs.",
      "",
      "### 1.1 *Motivation*",
      "Prior systems flatten document hierarchy into plain text chunks.",
      "",
      "## 2. C# & `LLM` Methods",
      "We parse headings locally before invoking any language model.",
    ].join("\n");

    const tree = parseMarkdownHeadingTree(markdown);
    expect(tree.usable).to.equal(true);
    expect(tree.totalChars).to.equal(markdown.length);
    expect(tree.nodes).to.have.length(4);

    expect(tree.nodes.map((n) => [n.id, n.level, n.title])).to.deep.equal([
      ["h1", 1, "Paper Title"],
      ["h2", 2, "1. Introduction"],
      ["h3", 3, "1.1 Motivation"],
      ["h4", 2, "2. C# & LLM Methods"],
    ]);

    for (const node of tree.nodes) {
      expect(node.charStart).to.be.at.least(0);
      expect(node.charEnd).to.be.greaterThan(node.charStart);
      expect(node.charEnd).to.be.at.most(markdown.length);
      const slice = markdown.slice(node.charStart, node.charEnd);
      expect(slice.startsWith("#")).to.equal(true);
    }

    expect(tree.nodes[0].lineStart).to.equal(0);
    expect(tree.nodes[0].lineEnd).to.equal(1);
    expect(tree.nodes[0].charCount).to.equal(0);
    expect(tree.nodes[0].preview).to.equal("");

    expect(tree.nodes[1].lineStart).to.equal(2);
    expect(tree.nodes[1].lineEnd).to.equal(4);
    expect(tree.nodes[1].charCount).to.equal(
      "This paper introduces a new method for structured reading of scholarly PDFs."
        .length,
    );
    expect(tree.nodes[1].preview).to.contain("structured reading");

    expect(tree.nodes[3].lineEnd).to.equal(9);
  });

  it("ignores MinerU asset comments and multiline HTML comments containing #", function () {
    const markdown = [
      "<!-- zotero-aiuto:mineru:v3:1:KEY123:abcdef -->",
      "<!-- zotero-aiuto:assets:%5B%22images%2Ffig1.png%22%5D -->",
      "<!--",
      "# Fake Comment Heading",
      "## Another Comment Heading",
      "-->",
      "# Real Title",
      "## 1. Abstract",
      "<!-- inline comment -->",
      "This abstract explains the core hypothesis clearly and concisely.",
      "## 2. Results",
      "Results confirm substantial latency reduction across all benchmarks.",
    ].join("\n");

    const tree = parseMarkdownHeadingTree(markdown);
    expect(tree.usable).to.equal(true);
    expect(tree.nodes.map((n) => n.title)).to.deep.equal([
      "Real Title",
      "1. Abstract",
      "2. Results",
    ]);
    expect(tree.nodes[1].charCount).to.equal(
      "This abstract explains the core hypothesis clearly and concisely."
        .length,
    );
    expect(tree.nodes[1].preview).to.not.contain("inline comment");
  });

  it("ignores # lines inside backtick and tilde fenced code blocks", function () {
    const markdown = [
      "# Paper",
      "## Setup",
      "Install dependencies:",
      "```bash",
      "# Not a heading",
      "~~~",
      "echo ok",
      "```",
      "More setup guidance for reproducing the benchmark environment.",
      "## Analysis",
      "Run the script:",
      "~~~python",
      "## Also not a heading",
      "print('hi')",
      "~~~",
      "Summary of the analysis script output and validation metrics.",
    ].join("\n");

    const tree = parseMarkdownHeadingTree(markdown);
    expect(tree.usable).to.equal(true);
    expect(tree.nodes.map((n) => n.title)).to.deep.equal([
      "Paper",
      "Setup",
      "Analysis",
    ]);
  });

  it("marks empty, headingless, single-heading, single-root+1-section, and empty-body docs unusable", function () {
    expect(parseMarkdownHeadingTree("").usable).to.equal(false);
    expect(parseMarkdownHeadingTree("   \n\t  ").usable).to.equal(false);
    expect(
      parseMarkdownHeadingTree(
        "Plain paragraph with lots of content but zero headings at all.",
      ).usable,
    ).to.equal(false);
    expect(
      parseMarkdownHeadingTree(
        "# Single Title\nThis document has plenty of body text under one single heading.",
      ).usable,
    ).to.equal(false);
    expect(
      parseMarkdownHeadingTree(
        "# Root Title\n## Only Subsection\nLots of body text but still only one section beneath the root title.",
      ).usable,
    ).to.equal(false);
    expect(
      parseMarkdownHeadingTree("# Root\n## A\n## B\n## C\n").usable,
    ).to.equal(false);
    expect(
      parseMarkdownHeadingTree("# Root\n## A\nhi\n## B\nok\n").usable,
    ).to.equal(false);
  });

  it("marks documents with two top-level sections and enough body text as usable", function () {
    const markdown = [
      "# Introduction",
      "Background context and motivation for the proposed architecture.",
      "# Conclusion",
      "Summary of contributions, findings, and directions for future work.",
    ].join("\n");
    const tree = parseMarkdownHeadingTree(markdown);
    expect(tree.usable).to.equal(true);
    expect(tree.nodes).to.have.length(2);
  });

  it("preserves exact character offsets with CRLF line endings", function () {
    const markdown =
      "# Title\r\n## One\r\nFirst section body text here.\r\n## Two\r\nSecond section body text here.\r\n";
    const tree = parseMarkdownHeadingTree(markdown);
    expect(tree.usable).to.equal(true);
    expect(
      markdown.slice(tree.nodes[1].charStart, tree.nodes[1].charEnd),
    ).to.equal("## One\r\nFirst section body text here.\r\n");
    expect(
      markdown.slice(tree.nodes[2].charStart, tree.nodes[2].charEnd),
    ).to.equal("## Two\r\nSecond section body text here.\r\n");
  });

  it("truncates previews to at most 120 plain-text chars and strips markdown noise", function () {
    const longBody =
      "See [Figure 1](https://example.com/fig1.png) and ![chart](images/chart.png) for **detailed** empirical evidence. " +
      "A".repeat(160);
    const markdown = `# Title\n## Results\n${longBody}\n## End\nFinal remarks for completeness.`;
    const tree = parseMarkdownHeadingTree(markdown);
    const preview = tree.nodes[1].preview;
    expect(preview.length).to.be.at.most(120);
    expect(preview.endsWith("…")).to.equal(true);
    expect(preview).to.contain("Figure 1");
    expect(preview).to.not.contain("https://example.com");
    expect(preview).to.not.contain("**");
  });

  it("formats heading tree compactly and truncates by maxNodes and maxChars", function () {
    const markdown = [
      "# Paper Title",
      "## Section 1",
      "Overview of section one with distinguishing benchmark terminology.",
      "## Section 2",
      "Overview of section two covering ablation experiments and error analysis.",
      "## Section 3",
      "Overview of section three discussing limitations and future work.",
      "### Section 3.1",
      "Detailed subsection text discussing reproducibility details.",
    ].join("\n");

    const tree = parseMarkdownHeadingTree(markdown);
    const full = formatHeadingTreeForPlanning(tree);
    expect(full).to.contain("[h1] H1 (0 chars) Paper Title");
    expect(full).to.contain("  [h2] H2");
    expect(full).to.contain("    [h5] H3");
    expect(full).to.contain("Section 2");

    const nodeCapped = formatHeadingTreeForPlanning(tree, { maxNodes: 2 });
    expect(nodeCapped).to.contain("[h1]");
    expect(nodeCapped).to.contain("[h2]");
    expect(nodeCapped).to.not.contain("[h3]");
    expect(nodeCapped).to.contain("... (3 headings omitted)");

    const charCapped = formatHeadingTreeForPlanning(tree, { maxChars: 130 });
    expect(charCapped.length).to.be.at.most(130);
    expect(charCapped).to.contain("headings omitted)");

    expect(
      formatHeadingTreeForPlanning({ nodes: [], usable: false, totalChars: 0 }),
    ).to.equal("");
  });
});
