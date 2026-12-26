prefpane-caption = zotero-aiuto
prefpane-description = zotero-aiuto 为您提供基于多模板流水线的智能文献阅读、总结、标签与合集整理服务。所有设置均集中在专属主窗口中。
prefpane-open-dashboard =
    .label = 打开 zotero-aiuto 主窗口
prefpane-open-dashboard-help = 点击上方按钮打开插件主窗口，在左侧导航栏中管理任务队列、模型平台、模板与自动扫描配置。

endpoint-reasoning-none = none
endpoint-reasoning-minimal = minimal
endpoint-reasoning-low = low
endpoint-reasoning-medium = medium
endpoint-reasoning-high = high
endpoint-reasoning-xhigh = xhigh
endpoint-reasoning-max = max
endpoint-pdf-base64 = Base64 文件输入：发送原始 PDF 给多模态模型
endpoint-pdf-text = 文本提取：只发送 Zotero 提取的正文文本
endpoint-disabled = 未启用
endpoint-model-empty = 未填写模型
endpoint-enabled = 已启用
endpoint-unnamed-provider = 未命名供应商
endpoint-delete = 删除
endpoint-optional = 可留空
endpoint-toggle-key = 显示/隐藏密钥
endpoint-api-key-required-label = API 密钥 *
endpoint-custom-headers-label = 自定义请求头（JSON）
endpoint-custom-headers-placeholder = { "{\"User-Agent\": \"my-client/1.0\"}" }
endpoint-reasoning-label = 思考强度
endpoint-copy-details = 复制详情
endpoint-connection-test = 连接测试
endpoint-fetching-models = 正在获取模型列表...
endpoint-no-models = 未获取到模型列表
endpoint-add-provider-title = 添加提供商
endpoint-provider-name-placeholder = 例如 OpenAI
endpoint-provider-name = 供应商名称
endpoint-provider-type = 供应商类型
endpoint-cancel = 取消
endpoint-ok = 确定
endpoint-name-required = 请填写供应商名称
endpoint-name-unique = 供应商名称必须唯一
endpoint-connection-success = 连接成功
endpoint-copy-failed = 复制失败，可手动选择详情文本
endpoint-copy-success = 已复制测试详情

settings-data-progress-title = 数据管理
settings-data-close = 关闭
settings-data-import-title = 导入设置
settings-data-import-success = ✅ 导入成功
settings-data-import-parse-failed = ❌ 解析失败：{ $message }
settings-data-reset-title = 恢复默认
settings-data-reset-confirm = 将重置插件设置、停止正在运行的任务并清空任务队列（已保存的 Zotero 文献与笔记不会被删除）。继续吗？
settings-data-reset-done = ✅ 已恢复默认设置
settings-data-clear-empty-title = 清空空 { $label }
settings-data-clear-empty-confirm = 此操作将扫描库中所有论文，删除只有标题没有实际内容的空 { $label } 笔记。确定继续吗？
settings-data-clear-empty-done = ✅ 已扫描 { $scanned } 篇论文，删除 { $deleted } 个空 { $label }
settings-data-operation-failed = ❌ 操作失败：{ $message }

# About settings page
settings-about-title = ℹ️ 关于
settings-about-open-tutorial = 🎓 打开新手教程
settings-about-quote-line-1 = 文献下载一时爽，打开阅读火葬场。
settings-about-quote-line-2 = 天书难啃骨头硬，助手嚼碎再喂粮。
settings-about-intro-line-1 = 想着稍后阅读的论文，最后却变成了永不阅读？
settings-about-intro-line-2 = 长篇大论的学术论文，有翻译却也抓不住重点？
settings-about-intro-line-3-prefix = 别慌！您的文献助手
settings-about-intro-line-3-suffix = 已闪亮登场！
settings-about-intro-line-4 = TA 是您 7x24 小时待命、不知疲倦且绝对忠诚的研究助手。
settings-about-intro-line-5 = 您只管像往常一样把文献丢进 Zotero，剩下的体力活全交给 TA！
settings-about-intro-line-6 = 助手会自动帮您精读论文，将文章揉碎了总结为笔记，让您“十分钟完全了解”这篇论文！
settings-about-features-title = 核心功能
settings-about-feature-auto-scan-title = 自动扫描与流水线
settings-about-feature-auto-scan-desc = 后台监听新导入或归入目标合集的文献，按自定义顺序串联执行多份处理模板，无需手动逐篇操作。
settings-about-feature-deep-analysis-title = 统一多模板引擎
settings-about-feature-deep-analysis-desc = 内置论文总结、逐章精读（支持断点续跑）与自动标签/合集归类，并支持自定义多步骤提示词、字段写入与跳过规则。
settings-about-feature-context-menu-title = 随时待命（右键与批量扫描）
settings-about-feature-context-menu-desc = 既可在右键菜单对单篇/多篇文献一键运行指定模板或组合重跑，也可在批量扫描视图按合集树筛选全库文献统一入队。
settings-about-feature-lossless-reading-title = 多模型与三模式解析
settings-about-feature-lossless-reading-desc = 支持多平台模型路由与模板级独立模型绑定，灵活切换多模态 PDF Base64、本地文本提取或 MinerU 高精度公式/表格解析。
settings-about-slogan = 您只负责思考，zotero-aiuto 负责为您的阅读扫清障碍
settings-about-info-title = 项目信息
settings-about-info-name = 名称
settings-about-info-version = 版本
settings-about-info-author = 作者
settings-about-info-feedback = 问题反馈

# Prompt settings page
settings-prompts-title-summary = 📝 AI 总结提示词

settings-prompts-variable-notice = <strong>变量说明</strong>：<code>{ "{{chapter_index}}" }</code> 会替换为章节序号；<code>{ "{{chapter_title_zh}}" }</code> 会替换为 JSON 里的 <code>chapter_title_zh</code>；<code>{ "{{chapter_title_en}}" }</code> 会替换为 JSON 里的 <code>chapter_title_en</code>；<code>id</code> 仅用于内部章节标识。

# API settings option labels
settings-api-mineru-key-placeholder = 配置以启用高质量公式与表格识别...
settings-api-mineru-model-vlm = VLM（推荐，高质量解析）
settings-api-mineru-model-pipeline = Pipeline（轻量模型）
settings-api-mineru-filename-citation-title = Citation Key + 标题（推荐）
settings-api-mineru-filename-citation = 仅 Citation Key
settings-api-mineru-filename-title = 仅 Zotero 标题

# Setup preset labels
setup-preset-value-filled = 已填写
setup-preset-value-not-configured = 未配置
setup-preset-value-empty = 空
setup-preset-value-enabled = 已开启
setup-preset-value-disabled = 已关闭
setup-preset-value-enable = 开启
setup-preset-value-send = 发送
setup-preset-value-not-send = 不发送
setup-preset-provider-openai-compat = OpenAI 兼容接口
setup-preset-provider-volcanoark = 火山方舟
setup-preset-provider-ollama = Ollama 本地模型
setup-preset-change-ai-platform = AI 平台
setup-preset-deepseek-provider-after = DeepSeek（使用 OpenAI 兼容接口）
setup-preset-change-api-key = API Key
setup-preset-change-deepseek-api-url = DeepSeek API 地址
setup-preset-change-deepseek-model = DeepSeek 模型
setup-preset-local-key-replaced = 本地已有值会被替换
setup-preset-change-model-priority = 模型优先级
setup-preset-deepseek-priority-after = DeepSeek 排在第一位
setup-preset-change-auto-scan = 自动扫描
setup-preset-change-temperature = 随机性参数（Temperature）
setup-preset-change-max-tokens = 最大输出长度参数（Max Tokens）
setup-preset-change-top-p = 采样参数（Top P）

# MinerU settings labels
settings-api-mineru-model-version-label = MinerU 模型版本
settings-api-mineru-service-label = MinerU 服务
settings-api-mineru-service-official = 官方服务（mineru.net）
settings-api-mineru-service-custom = 自定义服务器
settings-api-mineru-server-url-label = 服务器地址 *
settings-api-mineru-format-label = 服务器接口格式
settings-api-mineru-format-file-parse = MinerU 2.x / 3.x（原生接口）
settings-api-mineru-format-v1 = MinerU 4.x（V1 API）
settings-api-mineru-format-v4 = 官方 API v4 兼容接口
settings-api-mineru-format-v417 = MinerU v4.1.7（Task API）
settings-api-mineru-custom-key-label = 自定义服务器 API Key（可选）
settings-api-mineru-custom-key-placeholder = 服务器无需鉴权时可留空
settings-api-mineru-key-label = 官方 MinerU API Key *
settings-api-mineru-save-markdown-label = 保存解析后的全文 Markdown
settings-api-mineru-save-attachment-label = 保存为 Zotero 子附件
settings-api-mineru-filename-mode-label = Markdown 文件命名
preferences-open-main-window-failed = 打开主窗口失败: { $message }

settings-output-language-placeholder = 例如：简体中文 / English / 日本語（留空＝不干预）
