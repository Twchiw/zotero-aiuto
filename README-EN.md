# Zotero Plugin: **zotero-aiuto**

An independent, streamlined fork of [Zotero AI Butler by Steven Jianhao Li](https://github.com/steven-jianhao-li/zotero-AI-Butler), rebuilt for **Zotero 11** around **unified multi-template AI literature processing and pipeline orchestration**. The DOI and citation below belong to the upstream project.

<!-- Badges -->
<p>
    <a href="https://github.com/Twchiw/zotero-aiuto/releases/latest"><img src="https://img.shields.io/github/v/release/Twchiw/zotero-aiuto" alt="Latest Release"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTwchiw%2Fzotero-aiuto%2Fdownload-stats%2Fdownloads.json" alt="Downloads"></a>
    <a href="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square"><img src="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square" alt="Zotero 11+"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/stargazers"><img src="https://img.shields.io/github/stars/Twchiw/zotero-aiuto?style=social" alt="Stars"></a>
    <a href="https://github.com/Twchiw/zotero-aiuto/network/members"><img src="https://img.shields.io/github/forks/Twchiw/zotero-aiuto?style=social" alt="Forks"></a>
    <a href="https://doi.org/10.5281/zenodo.20457937"><img src="https://img.shields.io/badge/DOI-10.5281%2Fzenodo.20457937-blue" alt="DOI"></a>
</p>

**Language / 语言**: [简体中文](./README.md) | English

> Privacy statement: This is a local, open-source third-party Zotero plugin with no proxy service. You configure your own LLM API keys; the plugin never collects, stores, or uploads your personal data, library items, or keys. All requests go directly from your machine to the providers you configure.

## 📖 [Open the Documentation Wiki (Chinese)](./docs/README.md)

- [🚀 Quick Start](./docs/quick-start.md)
- [🧩 Templates & Automation](./docs/templates.md)
- [🔑 API & Parsing Setup](./docs/api-configuration.md)
- [🌐 Output Language](./docs/output-language.md)
- [❓ FAQ](./docs/faq.md) · [🔧 Troubleshooting](./docs/troubleshooting.md)

---

## Core Capabilities

### 1. Unified Multi-Template Processing Pipelines

Single-round summaries, chapter-by-chapter deep reads, field extraction, auto-tagging, and collection assignment all share one customizable **ProcessingTemplate** engine:

- **4 editable built-in templates** (with one-click reset to defaults):
  - **Single-Round Paper Summary**: Generates a structured Markdown note from the paper attachment and metadata.
  - **Chapter-by-Chapter Deep Read**: Plans paper sections and analyzes each chapter sequentially, with incremental `zab:slot` checkpoint resume after interruption.
  - **Auto Tagging & Collection Assignment**: Runs purely on metadata, abstract, existing tags, and library tag/collection trees without requiring a PDF attachment.
  - **Metadata & Method Extraction**: Runs on metadata and abstract only, mapping JSON output back to standard Zotero fields and `Extra` keys.
- **Composable context inputs & template variables**: Mix metadata/abstracts, standard Zotero item fields, `Extra` key-value pairs, filtered existing child notes (to consume earlier templates' outputs), item tags, full library tags, full collection hierarchy trees, and attachment full text.
- **Rich output actions**: Write notes (custom title templates, overwrite / append / create new), write standard fields or `Extra` keys, add structured tags (reuse-first with optional creation), and assign collections (multi-collection, bounded subcollection creation under chosen roots, optional removal from inbox/source collections).
- **4 skip condition types & force rerun**: Combine field/`Extra` non-empty, note title template/regex match, non-empty tags, and target collection membership with `OR` or `AND` logic. Unfinished `zab:slot` deep-read notes automatically resume instead of being skipped; right-click **Run Custom / Force…** bypasses skip rules on demand.
- **JSON import/export**: Share or back up single templates or your entire template set.

### 2. Ordered Multi-Template Chains & Automation

- **Event-driven auto-scan & orchestration**: Automatically processes newly added items with collection whitelist/blacklist filtering and an ordered auto-run template chain. Templates for the same item execute strictly sequentially so downstream templates read notes, fields, tags, and collections just written upstream.
- **Strict predecessor dependencies**: A `SKIPPED` upstream template does not block downstream templates; a `FAILED` upstream template blocks only downstream templates that explicitly depend on it (`BLOCKED`).
- **Attachment-aware scheduling**: Metadata-only templates start immediately on import; attachment-dependent templates wait with backoff and optionally download missing cloud PDFs.
- **Three ways to run**: Right-click menu (**Run Auto Template Pipeline**, **Run Custom / Force…**, or single-template shortcuts), **Batch Runner** (scan and backfill by collection tree), and background **Auto-Scan**.
- **Dynamic library status columns**: One fixed overall status column plus optional per-template dynamic columns registered directly in the Zotero item tree.

### 3. Multimodal Parsing & Multi-Provider Endpoint Routing

- **7 provider integrations**: Native support for **Google Gemini**, **OpenAI Responses**, **Anthropic Claude**, **OpenAI-Compatible**, **OpenRouter**, **Volcano Ark**, and local **Ollama**, with **Priority** / **Round Robin** routing, custom JSON request headers, prompt-cache optimization, and automatic continuation on truncation.
- **Layered overrides**: Configure defaults globally under **Models & Services** and override per template (endpoint binding, PDF processing mode, output language, reasoning effort, and generation parameters), plus per-endpoint reasoning effort and custom request headers.
- **3 PDF modes + native EPUB & snapshots**: Choose **PDF Base64**, **Zotero 11 text extraction**, or **MinerU OCR** (official v4 or self-hosted `file-parse` / `v1` / `v4` servers with SHA-256 cached Markdown attachments), alongside native Zotero 11 EPUB and web snapshot extraction.

![Generated note in Zotero](./assets/images/Zotero中由AI管家生成的笔记.png)

---

## 🚀 Installation & Quick Start

### Requirements

- **Zotero 11** (`11.0-beta.14` or newer `11.*`)

### Install

1. Download the latest `.xpi` from [GitHub Releases](https://github.com/Twchiw/zotero-aiuto/releases).
2. Open Zotero → **Tools → Add-ons**.
3. Drag and drop the `.xpi` file into the Add-ons Manager.

### Setup

1. Click the **zotero-aiuto** toolbar button (or go to **Edit → Settings → zotero-aiuto**) to open the main window.
2. Go to **Settings → Models & Services**, add an endpoint, and click **Test**.
3. Right-click items in your library to run a template or open **Run Custom / Force…**, or enable **Automation & Scheduling** for hands-free processing.

---

## 🛠️ Development & Build

```bash
npm install
npm run build        # Runs i18n checks, repo guards, esbuild bundle, and tsc --noEmit -> .scaffold/build/zotero-aiuto.xpi
npm run test:guards  # Repository architecture and preference parity guards
npm run test:templates && npm run test:task-queue && npm run test:notes && npm run test:ui
```

---

## Contributors & Acknowledgments

Built upon the upstream [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) project and its contributors, as well as [Zotero Plugin Template](https://github.com/zotero/zotero-plugin-template) and [zotero-ainote](https://github.com/BlueBlueKitty/zotero-ainote).

<a href="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler">
  <img src="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler" />
</a>

## Citation (Upstream Project)

```bibtex
@software{li_zotero_ai_butler,
  author    = {Li, Jianhao},
  title     = {{Zotero-AI-Butler: An AI-Powered Zotero Plugin for Automated Paper Reading and Summarization}},
  year      = {2026},
  publisher = {Zenodo},
  doi       = {10.5281/zenodo.20457937},
  url       = {https://doi.org/10.5281/zenodo.20457937}
}
```

## License

Licensed under [AGPL-3.0-or-later](./LICENSE).

[![Star History Chart](https://api.star-history.com/svg?repos=Twchiw/zotero-aiuto&type=Date)](https://star-history.com/#Twchiw/zotero-aiuto&Date)
