import { expect } from "chai";
import {
  decodeMathHtmlEntities,
  markdownToDisplayHtml,
  markdownToZoteroNoteHtml,
  normalizeLatexForKatex,
  requiresDisplayMath,
  stripMathDelimiters,
} from "../src/modules/noteMarkdown";

describe("note Markdown rendering", function () {
  const chatMetadata = (blockId: string): LLMNoteMetadata => ({
    schema: "ZOTERO_AIUTO_LLM_NOTE_BLOCK",
    version: 1,
    blockId,
    task: "chat",
    providerId: "openai-compat",
    providerName: "OpenAI-compatible",
    modelId: "test-model",
    generatedAt: "2026-07-20T00:00:00.000Z",
  });

  it("renders saved follow-up headings and formulas (#307, #264)", function () {
    const html = markdownToZoteroNoteHtml(
      "## Follow-up answer\n\nMass energy: $E=mc^2$.\n\n$$\na_b = c^2\n$$",
    );

    expect(html).to.contain("<h2>Follow-up answer</h2>");
    expect(html).to.contain('<span class="math">$E=mc^2$</span>');
    expect(html).to.contain(`<pre class="math"`);
    expect(html).to.contain(`$$a_b = c^2$$`);
    expect(html).not.to.contain("## Follow-up answer");
  });

  it("escapes formula contents before writing Zotero note HTML", function () {
    const html = markdownToZoteroNoteHtml("Compare $a < b & c$ safely.");

    expect(html).to.contain('<span class="math">$a &lt; b &amp; c$</span>');
  });

  it("keeps tagged equations in display math mode (#346)", function () {
    const formula = String.raw`\mathbf{z}_{NAN} = \mathbf{z}_{1} \cdot \mathbf{z}_{0}^{-1}, \tag{1}`;
    const noteHtml = markdownToZoteroNoteHtml(`$${formula}$`);
    const displayHtml = markdownToDisplayHtml(`$${formula}$`);

    expect(requiresDisplayMath(formula)).to.equal(true);
    expect(noteHtml).to.contain(`<pre class="math"`);
    expect(noteHtml).to.contain(`$$${formula}$$`);
    expect(noteHtml).not.to.contain(`<p><pre`);
    expect(noteHtml).not.to.contain(`<span class="math">$${formula}$</span>`);
    expect(noteHtml).not.to.contain("\\displaystyle");
    expect(displayHtml).to.contain('class="katex-display"');
    expect(displayHtml).not.to.contain("katex-error");
  });

  it("normalizes escaped angle brackets before KaTeX rendering", function () {
    const formula = String.raw`\text {pairflow} := &lt; C _ {I P}, S _ {I P}, t &gt;`;
    const normalized = normalizeLatexForKatex(formula);
    const html = markdownToDisplayHtml(`$${formula}$`);

    expect(normalized).to.contain("\\langle");
    expect(normalized).to.contain("\\rangle");
    expect(html).to.contain('class="katex-inline"');
    expect(html).to.contain("pairflow");
    expect(html).to.contain("C");
    expect(html).not.to.contain("math-fallback");
  });

  it("strips accidental triple-dollar delimiters in display math", function () {
    const formula = String.raw`\text{最小流量} = 2900 \ \frac{\text{包}}{\text{秒}} \approx 180 \ \text{Gbps}`;
    const noteHtml = markdownToZoteroNoteHtml(`$$$${formula}$$$`);
    const displayHtml = markdownToDisplayHtml(`$$$${formula}$$$`);

    expect(stripMathDelimiters(`$${formula}$`)).to.equal(formula);
    expect(noteHtml).to.contain(`$$${formula}$$`);
    expect(noteHtml).not.to.contain(`$$$${formula}$$$`);
    expect(displayHtml).to.contain('class="katex-display"');
    expect(displayHtml).not.to.contain("math-fallback");
  });

  it("keeps text after headings and block formulas as paragraphs", function () {
    const html = markdownToZoteroNoteHtml(
      [
        "#### 论文中的作用",
        "该公式从网络交互（I/O）角度定量评估了解析器的部分负载。",
        "",
        "公式为：",
        "$$QSentCost(n) = RR\\_Sent(n) \\cdot 2$$",
        "该公式通过对网络通信行为和处理器底层行为进行桥接。",
      ].join("\n"),
    );

    expect(html).to.contain("<h4>论文中的作用</h4>");
    expect(html).to.contain(
      "<p>该公式从网络交互（I/O）角度定量评估了解析器的部分负载。</p>",
    );
    expect(html).to.contain(
      "<p>该公式通过对网络通信行为和处理器底层行为进行桥接。</p>",
    );
    expect(html).not.to.contain("<h2>该公式从网络交互");
    expect(html).not.to.contain("<p>公式为：<br><p");
  });

  it("decodes escaped prime entities before KaTeX rendering", function () {
    expect(decodeMathHtmlEntities("X&#39;_t + Y&#x27;_t + Z&apos;_t")).to.equal(
      "X'_t + Y'_t + Z'_t",
    );

    const html = markdownToDisplayHtml("Prime formula: $X&#39;_t = A$");

    expect(html).to.contain('class="katex-inline"');
    expect(html).not.to.contain("katex-error");
    expect(html).not.to.contain("&#39;");
  });

  it("renders follow-up display Markdown formulas with KaTeX (#320)", function () {
    const html = markdownToDisplayHtml(
      [
        "Mass energy: $E=mc^2$.",
        "",
        "$$a_b = c^2$$",
        "",
        "Inline alt: \\(x_i\\)",
        "",
        "\\[\\sum_i x_i\\]",
      ].join("\n"),
    );

    expect(html).to.contain('class="katex-inline"');
    expect(html).to.contain('class="katex-display"');
    expect(html).to.contain("katex-html");
    expect(html).not.to.contain('<span class="math">');
  });

  it("wraps display KaTeX in a scroll container for narrow UI panes", function () {
    const html = markdownToDisplayHtml(
      String.raw`$$\boxed{\begin{aligned}\text{PAF}_{\rm TsuKing}&=\frac{1}{P_{\rm in}}\mathbf{N}^{\!\top}\mathbf{A}\\&\approx 6.7\times10^{9}\end{aligned}}$$`,
    );

    expect(html).to.contain('class="katex-scroll-container"');
    expect(html).to.contain('class="katex-display"');
    expect(html).not.to.contain("math-fallback");
    expect(html).not.to.contain("katex-error");
  });

  it("keeps dollars inside code fences literal while rendering real math", function () {
    const html = markdownToDisplayHtml(
      "```\n$not math$\n```\n\nReal $E=mc^2$.",
    );

    expect(html).to.contain("$not math$");
    expect(html).to.contain('class="katex-inline"');
    expect(html.match(/katex-inline/g)).to.have.length(1);
    expect(html).not.to.contain("katex-error");
  });

  it("renders multiline inline delimiters and ams environments", function () {
    const inline = markdownToDisplayHtml("Before\n\\(\na_b = c^2\n\\)\nAfter");
    const environment = markdownToDisplayHtml(
      String.raw`\begin{align}a&=b\end{align}`,
    );

    expect(inline).to.contain('class="katex-inline"');
    expect(inline).to.contain("After");
    expect(inline).not.to.contain("katex-error");
    expect(environment).to.contain('class="katex-display"');
    expect(environment).not.to.contain("katex-error");
  });

  it("normalizes double-escaped math delimiters and commands", function () {
    const delimited = markdownToDisplayHtml(String.raw`\\(a+b\\)`);
    const command = markdownToDisplayHtml(String.raw`$$\\frac{1}{2}$$`);

    expect(delimited).to.contain('class="katex-inline"');
    expect(delimited).not.to.contain("katex-error");
    expect(command).to.contain('class="katex-display"');
    expect(command).not.to.contain("katex-error");
  });

  it("strips XML-invalid clipboard controls before rendering (#347)", function () {
    const pastedText = ["·ccc", "\u000Bddd", "正常保留换行\t和制表符"].join(
      "\n",
    );

    const displayHtml = markdownToDisplayHtml(pastedText);
    const noteHtml = markdownToZoteroNoteHtml(pastedText);

    expect(displayHtml).to.contain("·ccc");
    expect(displayHtml).to.contain("ddd");
    expect(displayHtml).not.to.contain("\u000B");
    expect(noteHtml).to.contain("·ccc");
    expect(noteHtml).to.contain("ddd");
    expect(noteHtml).not.to.contain("\u000B");
  });
});
