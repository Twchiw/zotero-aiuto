prefpane-caption = zotero-aiuto
prefpane-description = zotero-aiuto automates literature summaries, chapter-by-chapter deep reading, tagging, and collection organization through unified template pipelines. All settings are managed in the main window.
prefpane-open-dashboard =
    .label = Open zotero-aiuto Main Window
prefpane-open-dashboard-help = Click the button above to open the plugin window, then use the sidebar to manage the task queue, model platforms, templates, and auto-scan settings.

endpoint-reasoning-none = none
endpoint-reasoning-minimal = minimal
endpoint-reasoning-low = low
endpoint-reasoning-medium = medium
endpoint-reasoning-high = high
endpoint-reasoning-xhigh = xhigh
endpoint-reasoning-max = max
endpoint-pdf-base64 = Base64 file input: send the raw PDF to a multimodal model
endpoint-pdf-text = Text extraction: send only the body text extracted by Zotero
endpoint-disabled = Disabled
endpoint-model-empty = No model specified
endpoint-enabled = Enabled
endpoint-unnamed-provider = Unnamed provider
endpoint-delete = Delete
endpoint-optional = Optional
endpoint-toggle-key = Show/hide key
endpoint-api-key-required-label = API Key *
endpoint-custom-headers-label = Custom Request Headers (JSON)
endpoint-custom-headers-placeholder = { "{\"User-Agent\": \"my-client/1.0\"}" }
endpoint-reasoning-label = Reasoning Effort
endpoint-copy-details = Copy Details
endpoint-connection-test = Connection Test
endpoint-fetching-models = Fetching model list...
endpoint-no-models = No model list was returned
endpoint-add-provider-title = Add Provider
endpoint-provider-name-placeholder = For example, OpenAI
endpoint-provider-name = Provider Name
endpoint-provider-type = Provider Type
endpoint-cancel = Cancel
endpoint-ok = OK
endpoint-name-required = Enter a provider name
endpoint-name-unique = Provider name must be unique
endpoint-connection-success = Connection successful
endpoint-copy-failed = Copy failed. Select the details text manually.
endpoint-copy-success = Test details copied

settings-data-progress-title = Data Management
settings-data-close = Close
settings-data-import-title = Import Settings
settings-data-import-success = ✅ Import succeeded
settings-data-import-parse-failed = ❌ Parse failed: { $message }
settings-data-reset-title = Restore Defaults
settings-data-reset-confirm = Reset plugin settings to defaults, stop active tasks, and clear the task queue? Your Zotero items and notes will not be deleted. Continue?
settings-data-reset-done = ✅ Defaults restored
settings-data-clear-empty-title = Clear Empty { $label }
settings-data-clear-empty-confirm = This will scan all papers in your library and delete empty { $label } notes that contain only a title and no actual content. Continue?
settings-data-clear-empty-done = ✅ Scanned { $scanned } papers and deleted { $deleted } empty { $label } notes
settings-data-operation-failed = ❌ Operation failed: { $message }

# About settings page

# Prompt settings page
settings-prompts-title-summary = 📝 AI Summary Prompt

settings-prompts-variable-notice = <strong>Variables</strong>: <code>{ "{{chapter_index}}" }</code> is replaced with the chapter number; <code>{ "{{chapter_title_zh}}" }</code> is replaced with <code>chapter_title_zh</code> from JSON; <code>{ "{{chapter_title_en}}" }</code> is replaced with <code>chapter_title_en</code> from JSON; <code>id</code> is only used as an internal chapter identifier.

# API settings option labels
settings-api-mineru-key-placeholder = Configure to enable high-quality formula and table recognition...
settings-api-mineru-model-vlm = VLM (recommended, high-quality parsing)
settings-api-mineru-model-pipeline = Pipeline (lightweight model)
settings-api-mineru-filename-citation-title = Citation Key + Title (recommended)
settings-api-mineru-filename-citation = Citation Key only
settings-api-mineru-filename-title = Zotero title only

# Setup preset labels
setup-preset-value-filled = Filled
setup-preset-value-not-configured = Not configured
setup-preset-value-empty = Empty
setup-preset-value-enabled = Enabled
setup-preset-value-disabled = Disabled
setup-preset-value-enable = Enable
setup-preset-value-send = Send
setup-preset-value-not-send = Do not send
setup-preset-provider-openai-compat = OpenAI-compatible API
setup-preset-provider-volcanoark = Volcano Ark
setup-preset-provider-ollama = Local Ollama model
setup-preset-change-ai-platform = AI Platform
setup-preset-deepseek-provider-after = DeepSeek (using OpenAI-compatible API)
setup-preset-change-api-key = API Key
setup-preset-change-deepseek-api-url = DeepSeek API URL
setup-preset-change-deepseek-model = DeepSeek Model
setup-preset-local-key-replaced = Existing local value will be replaced
setup-preset-change-model-priority = Model Priority
setup-preset-deepseek-priority-after = DeepSeek is first in priority
setup-preset-change-auto-scan = Auto Scan
setup-preset-change-temperature = Randomness Parameter (Temperature)
setup-preset-change-max-tokens = Maximum Output Length (Max Tokens)
setup-preset-change-top-p = Sampling Parameter (Top P)

# MinerU settings labels
settings-api-mineru-model-version-label = MinerU model version
settings-api-mineru-service-label = MinerU service
settings-api-mineru-service-official = Official service (mineru.net)
settings-api-mineru-service-custom = Custom server
settings-api-mineru-server-url-label = Server address *
settings-api-mineru-format-label = Server API format
settings-api-mineru-format-file-parse = MinerU 2.x / 3.x (native API)
settings-api-mineru-format-v1 = MinerU 4.x (V1 API)
settings-api-mineru-format-v4 = Official API v4 compatible
settings-api-mineru-format-v417 = MinerU v4.1.7 (task API)
settings-api-mineru-custom-key-label = Custom server API Key (optional)
settings-api-mineru-custom-key-placeholder = Leave empty if your server does not require authentication
settings-api-mineru-key-label = Official MinerU API Key *
settings-api-mineru-save-markdown-label = Save parsed full-text Markdown
settings-api-mineru-save-attachment-label = Save as Zotero child attachment
settings-api-mineru-filename-mode-label = Markdown file naming
preferences-open-main-window-failed = Failed to open main window: { $message }

settings-output-language-placeholder = e.g. English / Simplified Chinese / Japanese (empty = no rule)
