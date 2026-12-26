import { expect } from "chai";
import {
  decodeMathHtmlEntities,
  markdownToZoteroNoteHtml,
  requiresDisplayMath,
  stripMathDelimiters,
} from "../src/modules/noteMarkdown";

describe("note Markdown rendering", function () {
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
    expect(requiresDisplayMath(formula)).to.equal(true);
    expect(noteHtml).to.contain(`<pre class="math"`);
    expect(noteHtml).to.contain(`$$${formula}$$`);
    expect(noteHtml).not.to.contain(`<p><pre`);
    expect(noteHtml).not.to.contain(`<span class="math">$${formula}$</span>`);
    expect(noteHtml).not.to.contain("\\displaystyle");
  });

  it("strips accidental triple-dollar delimiters in display math", function () {
    const formula = String.raw`\text{最小流量} = 2900 \ \frac{\text{包}}{\text{秒}} \approx 180 \ \text{Gbps}`;
    const noteHtml = markdownToZoteroNoteHtml(`$$$${formula}$$$`);
    expect(stripMathDelimiters(`$${formula}$`)).to.equal(formula);
    expect(noteHtml).to.contain(`$$${formula}$$`);
    expect(noteHtml).not.to.contain(`$$$${formula}$$$`);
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

  it("decodes escaped prime entities for template processing", function () {
    expect(decodeMathHtmlEntities("X&#39;_t + Y&#x27;_t + Z&apos;_t")).to.equal(
      "X'_t + Y'_t + Z'_t",
    );
  });
});
