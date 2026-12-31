# zotero-aiuto

A TypeScript AI literature-processing plugin for **Zotero 11**, refactored as an independent fork of [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) around **unified multi-template pipelines and automated orchestration**.

<p>
  <a href="https://github.com/Twchiw/zotero-aiuto/releases/latest"><img src="https://img.shields.io/github/v/release/Twchiw/zotero-aiuto" alt="Latest Release"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/releases"><img src="https://img.shields.io/endpoint?url=https%3A%2F%2Fraw.githubusercontent.com%2FTwchiw%2Fzotero-aiuto%2Fdownload-stats%2Fdownloads.json" alt="Downloads"></a>
  <a href="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square"><img src="https://img.shields.io/badge/Zotero-11%2B-cc2936?style=flat-square" alt="Zotero 11+"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-AGPL--3.0--or--later-blue?style=flat-square" alt="License"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/stargazers"><img src="https://img.shields.io/github/stars/Twchiw/zotero-aiuto?style=social" alt="Stars"></a>
  <a href="https://github.com/Twchiw/zotero-aiuto/network/members"><img src="https://img.shields.io/github/forks/Twchiw/zotero-aiuto?style=social" alt="Forks"></a>
</p>

**Language / 语言**: [简体中文](./README.md) | English

> **Privacy statement**: This plugin runs locally without any proxy service and never collects, stores, or uploads your library items, notes, or API keys. All requests go directly from your machine to the model and parsing providers you configure.

![zotero-aiuto main window and template editor](./assets/images/zotero-aiuto-main-window.png)

---

## Core Features

### 1. Unified Multi-Template Processing Engine

Single-round summaries, chapter-by-chapter deep reads, metadata extraction, auto-tagging, and collection assignment all run on one customizable `ProcessingTemplate` engine with 4 editable built-in templates (resettable to defaults):

| Built-in Template                        | Inputs                                                            | Default Output                                            | Highlights                                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Single-Round Paper Summary**           | Metadata, abstract, attachment full text                          | `[总结] {{title}}` Markdown note                          | Sends MinerU images by default and skips items with a complete summary                                                                                           |
| **Chapter-by-Chapter Deep Read**         | Metadata, abstract, attachment full text                          | `[精读] {{title}}` Markdown note                          | Plans chapters, reads each section, then runs follow-up prompts on core contribution and limitations; supports chapter confirmation dialog and `zab:slot` resume |
| **Auto Tagging & Collection Assignment** | Metadata, abstract, existing tags, library tag & collection trees | Reuse-first tags and collection assignments               | No PDF required; parses JSON output into item tags and collections                                                                                               |
| **Metadata & Method Extraction**         | Metadata, abstract, `shortTitle`                                  | `shortTitle` field plus `Summary` and `Method` in `Extra` | No PDF required; maps JSON output to standard fields and `Extra` keys                                                                                            |

Each template is configured in three stages:

- **Inputs**: Combine metadata and abstract, specific standard fields, `Extra` keys, filtered existing child notes (to consume earlier templates' results), item tags, full library tags, full collection hierarchy trees, and attachment full text.
- **Steps & Prompts**: Chain **Single** and **Chapter Loop** steps. Chapter loops support planning preferences, chapter title templates, max chapters (1–24), context policies (full history or independent concurrent chapters), and an optional pre-run confirmation dialog (toggle, edit, merge, reorder). Prompts support variable interpolation (e.g., `{{title}}`, `{{abstract}}`, `{{previousOutput}}`, `{{steps.<id>.output}}`, `{{chapter_title_zh}}`) and per-template system prompt modes (inherit / append / override).
- **Outputs**: Write notes (overwrite / append / create new, optional `zab:slot` resume), write standard fields or `Extra` keys (plain text or JSON mapping, with overwrite, append, or fill empty only), add tags (reuse-first with optional creation), and assign collections (multi-collection, bounded subcollection creation, optional removal from source collections).
- **Run policy**. New templates skip an item when all step and final outputs exist. Notes are matched by template identifier first, with title matching for older notes. Markdown files and attachments must be non-empty. Each standard field, Extra key and JSON mapping is checked separately. Tag and collection actions require a recorded success and the corresponding tags or memberships. Missing outputs trigger the entire template. Select **Fill empty only** to preserve existing field values.
- **Custom rules**. Choose **Always run** or combine conditions using any or all matches. Check all outputs, any output, a specific output, fields, notes, tags or collections. Select one item and choose **Check selected item** to see the decision and individual checks. The status column and batch list count complete outputs separately from skipped runs.
- **Rerun and resume**. Force rerun starts from scratch. Otherwise, eligible unfinished deep-reading notes resume before the run policy is applied.
- **Import / Export**: Back up or share single templates or your entire template collection as JSON.

### 2. Auto-Scan, Pipeline Orchestration & Task Queue

- **Auto-Scan & Scope**: Watches newly added items across the entire library or selected collections, with configurable excluded collections.
- **Ordered Auto-Run Pipeline**: Executes enabled templates strictly sequentially per item so downstream steps read notes, fields, tags, and collections just written upstream. With **Strict Dependencies** enabled, `SKIPPED` upstream steps do not block downstream ones; `FAILED` steps block only downstream steps that explicitly depend on them (`BLOCKED`).
- **Scheduling & Queue Controls**: Configure batch size, batch interval, and auto-retry count. Metadata-only templates start immediately; attachment-dependent templates wait until attachments are ready and can auto-download missing cloud PDFs. The Task Queue view supports filtering, searching, aborting active tasks, copying error details, double-clicking to locate items, and **Prompt Cache hit statistics**.
- **Entry Points & Collection Cleanup**:
  - **Item context menu**: **Run Auto Template Pipeline**, **Run Custom / Force…**, and shortcuts for each enabled template.
  - **Collection context menu**: **Scan & Run Templates…** and **Clear zotero-aiuto Notes in Collection** (all templates or selected templates, with optional re-queueing).
  - **Batch Run view**: Filter and search items by collection tree, switch between the auto-run pipeline and a custom template selection, monitor completion progress, and force rerun.
  - **Library status columns**: One fixed overall status column plus optional per-template dynamic columns registered in the Zotero item tree.

### 3. Multi-Provider Routing & Three-Mode Document Parsing

- **7 Provider Integrations**: Native support for **OpenAI-Compatible (Chat Completions)**, **OpenAI (Responses)**, **Google Gemini**, **Anthropic Claude**, **OpenRouter**, **Volcano Ark**, and local **Ollama**.
- **Endpoint Routing & Resilience**: **Priority / Round Robin** routing across multiple endpoints, failover retries, custom JSON request headers, streaming, prompt-cache optimization, auto-continuation on truncation, model listing, connection testing, and per-endpoint `reasoningEffort`.
- **Layered Overrides**: Set global defaults under **Models & Services**, then override per template for endpoint binding, output language, PDF parsing mode, MinerU image sending, system prompt, sampling parameters, and reasoning effort.
- **Document Parsing (3 PDF Modes + Native EPUB & Snapshots)**:
  - **MinerU** (default for new templates): Supports the official v4 cloud API and self-hosted servers (`file-parse` / `v1` / `v4` / `v4.1.7`). Saves parsed output as a Zotero attachment titled `MinerU Markdown` with source verification for safe reuse, sends extracted images alongside text (default cap: 20 per item), and supports configurable retries with fallback to text extraction or task stop.
  - **Direct PDF (Base64)**: Sends the raw PDF directly to multimodal models.
  - **Plain Text Extraction**: Uses Zotero 11's native extractor. When no PDF is attached, falls back to **EPUB → web snapshot** text extraction.

### 4. Main Window & Maintenance

- Single-level sidebar organizing **Task Queue**, **Batch Run**, **Templates**, **Models & Services**, **Automation & Scheduling**, **General**, and **About**.
- Supports appearance themes (Auto / Light / Dark), Chinese and English UI (`zh-CN` / `en-US`), optional panel opening on enqueue, cleaning empty AI notes, config export/import, and resetting to defaults.

---

## Installation & Quick Start

### Requirements

- **Zotero 11** (`11.0-beta.14` or newer `11.*`)

### Install

1. Download the latest `.xpi` from [GitHub Releases](https://github.com/Twchiw/zotero-aiuto/releases).
2. Open Zotero → **Tools → Add-ons**.
3. Drag and drop the `.xpi` file into the Add-ons Manager.

### Setup

1. Click the **zotero-aiuto** toolbar button (or go to **Edit → Settings → zotero-aiuto → Open zotero-aiuto Main Window**).
2. Open **Models & Services**, then use **Add Service** to configure an endpoint and click **Test**.
3. To parse PDFs with MinerU, configure an official API key or self-hosted server URL under **Models & Services → Document Parsing**.
4. Right-click items in your library to run a template or open **Run Custom / Force…**, or enable **Auto-Scan** and edit your pipeline under **Automation & Scheduling**.

---

## Development & Build

```bash
npm ci                   # Install locked dependencies with Node.js 22
npm start                # Start local live-reload debugging
npm run build            # Run i18n checks, repo guards, esbuild bundle, and tsc --noEmit -> .scaffold/build/zotero-aiuto.xpi
npm run lint:check       # Prettier and ESLint checks
npm run test:node        # Test type checks, i18n checks and all Node tests
npm test                 # Run Zotero 11 tests with an isolated profile and library
```

For local host tests, set `ZOTERO_PLUGIN_ZOTERO_BIN_PATH` in `.env` to the Zotero 11 executable. To run individual suites, use commands such as `npm run test:templates`, `npm run test:task-queue` or `npm run test:notes`.

### Repository Layout

- `src/`: Plugin source code (template engine in `src/modules/templates/`, providers in `src/modules/llmproviders/`, parsing & MinerU integration, task queue & auto-scan, main window & settings views in `src/modules/views/`).
- `addon/`: Extension manifest (`manifest.json`), default preferences (`prefs.js`), Fluent locales (`locale/`), and styles.
- `scripts/`: i18n checks, repo guards, and standalone Node test runners.
- `test/`: Unit tests, guard tests, and Zotero host tests.

---

## Contributors & Acknowledgments

Built upon the upstream [Zotero AI Butler](https://github.com/steven-jianhao-li/zotero-AI-Butler) project and its contributors, as well as [Zotero Plugin Template](https://github.com/zotero/zotero-plugin-template) and [zotero-ainote](https://github.com/BlueBlueKitty/zotero-ainote).

<a href="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler">
  <img src="https://contrib.rocks/image?repo=steven-jianhao-li/zotero-AI-Butler" alt="Upstream Contributors" />
</a>

## Citation (Upstream Project)

The citation below belongs to the upstream **Zotero AI Butler** project:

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
