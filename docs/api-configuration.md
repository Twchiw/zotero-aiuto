# API 与解析配置

本指南详细介绍如何在 **「设置」→「模型与服务」** 中配置 7 类大模型端点、自定义请求头、PDF 三模式解析以及 MinerU 服务。

## 支持的平台

zotero-aiuto 支持以下 7 类模型接口，可同时添加多个端点并设置 **按优先级** 或 **轮询** 路由策略：

| 平台                 | 接口类型                                     | 适用场景                                     |
| -------------------- | -------------------------------------------- | -------------------------------------------- |
| **Google Gemini**    | 原生 Gemini API                              | 多模态能力强，支持直接读取 PDF Base64        |
| **OpenAI**           | OpenAI Responses API (`/v1/responses`)       | GPT / o 系列模型，原生支持 PDF 与推理深度    |
| **Anthropic Claude** | 原生 Claude Messages API                     | Claude 系列模型，原生支持 PDF 与缓存         |
| **OpenAI 兼容**      | Chat Completions (`/v1/chat/completions`)    | 第三方中转或国内平台（DeepSeek、硅基流动等） |
| **OpenRouter**       | 统一 LLM 接口                                | 一个 API Key 访问多家厂商模型                |
| **火山方舟**         | 火山引擎 Responses API (`/api/v3/responses`) | 豆包系列模型                                 |
| **Ollama**           | 本地 Ollama `/api/chat`                      | 本机或局域网开源模型，通常无需 API 密钥      |

---

## 添加与配置端点

1. 打开 **zotero-aiuto 主窗口** → 左侧 **「设置」→「模型与服务」**。
2. 在 **大模型端点** 区域点击 **「添加服务」**（或使用 **「快速配置」** 一键填入预设）。
3. 填写 **API 地址**、**API 密钥**（本地 Ollama 可留空）和 **默认模型**。
4. 点击 **「测试连接」** 确认连通；展开端点卡片还可调整 **思维链长度（Reasoning Effort）**、**PDF 处理方式** 与 **自定义请求头**。

### Google Gemini

- API 文档：[Google Gemini Models](https://ai.google.dev/gemini-api/docs/models) / [AI Studio](https://aistudio.google.com/)
- 默认地址：`https://generativelanguage.googleapis.com`
- 示例模型：`gemini-3.8-flash`（确保 AI Studio 配额层级不是「不可用」）

![AI Studio 配额层级](images/api-config-gemini-quota.png)

![Gemini API 配置](images/quick-start-google-gemini-api-config.png)

![Gemini API 测试连接](images/quick-start-google-gemini-api-test.png)

免费层级速率限制可在 [AI Studio 用量页面](https://aistudio.google.com/usage) → **「速率限制」** → **「所有模型」** 中查看：

![AI Studio 免费层级模型列表](images/api-config-gemini-rate-limits.png)

### OpenAI

- 官方文档：[API Reference](https://platform.openai.com/docs/api-reference) / [Models](https://platform.openai.com/docs/models) / [Pricing](https://openai.com/api/pricing/)
- 默认地址：`https://api.openai.com/v1/responses`
- 示例模型：`gpt-6.2-sol`（官方端点默认推理深度为 `medium`，可在端点或单模板中覆盖）

![OpenAI 模型名获取](images/api-config-openai-models.png)

### Anthropic Claude

- 官方文档：[API Reference](https://docs.anthropic.com/en/api/getting-started) / [Models](https://platform.claude.com/docs/en/about-claude/models/overview)
- 默认地址：`https://api.anthropic.com`
- 示例模型：`claude-sonnet-5-5`

### OpenAI 兼容（第三方平台）

默认地址为 `https://api.openai.com/v1/chat/completions`（默认模型 `gpt-6-luna`）。接入第三方平台时，请按平台文档修改 Base URL 与模型 ID：

| 平台         | API 文档                                                                                           | Base URL                                                |
| ------------ | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| **DeepSeek** | [DeepSeek API](https://api-docs.deepseek.com/)                                                     | `https://api.deepseek.com/v1/chat/completions`          |
| **硅基流动** | [SiliconFlow Docs](https://docs.siliconflow.cn/cn/api-reference/chat-completions/chat-completions) | `https://api.siliconflow.cn/v1/chat/completions`        |
| **智谱 AI**  | [GLM API](https://open.bigmodel.cn/dev/api)                                                        | `https://open.bigmodel.cn/api/paas/v4/chat/completions` |
| **Moonshot** | [Kimi API](https://platform.moonshot.cn/docs/api/chat)                                             | `https://api.moonshot.cn/v1/chat/completions`           |

> 使用「快速配置 → DeepSeek」时默认配置 `deepseek-flash`，可直接用于快速总结与分类任务。

### OpenRouter

- 官方文档：[OpenRouter Docs](https://openrouter.ai/docs) / [Models](https://openrouter.ai/models)
- 默认地址：`https://openrouter.ai/api/v1/chat/completions`
- 示例模型：`google/gemma-3-27b-it`

### 火山方舟（豆包大模型）

- 官方文档：[Responses API](https://www.volcengine.com/docs/82379/1902647) / [模型列表](https://www.volcengine.com/docs/82379/1330310) / [控制台](https://console.volcengine.com/ark)
- 默认地址：`https://ark.cn-beijing.volces.com/api/v3/responses`
- 示例模型：`doubao-seed-2-0-lite-260428`

### Ollama（本地模型）

- 默认地址：`http://localhost:11434`（支持从 `/api/tags` 拉取本地模型列表）
- 示例模型：`llama3.2`、`qwen2.5:7b`
- Ollama 原生接口不支持直接上传 PDF Base64，请为该端点或对应模板将 PDF 处理方式设为 **文本提取** 或 **MinerU**。

---

## 自定义请求头

若代理或中转 API 需要额外请求头，在 **「模型与服务」** 展开对应端点的高级选项，填写 JSON 对象：

```json
{
  "User-Agent": "my-client/1.0",
  "X-Client-Name": "my-client"
}
```

- 仅对当前端点生效，覆盖模板执行、连接测试与模型列表请求。
- 请求头值必须为不含换行的字符串；同名请求头不区分大小写，自定义值会覆盖默认值。留空或填 `{}` 即可恢复默认。

---

## PDF 处理模式与 MinerU 配置

插件提供三种 PDF 读取方式，支持 **全局默认值 → 端点级覆盖 → 模板级覆盖** 三层配置（新建模板默认采用 **「模型与服务」→「文档解析」** 中设置的默认读取方式）：

| 模式                | 说明                                   | 适用场景                                               |
| ------------------- | -------------------------------------- | ------------------------------------------------------ |
| **多模态 (Base64)** | 将 PDF 编码后直接发送给模型            | 支持原生 PDF 多模态的模型（如 Gemini、OpenAI、Claude） |
| **文本提取**        | 使用 Zotero 11 原生接口提取 PDF 纯文本 | 纯文本模型或本地 Ollama                                |
| **MinerU**          | 调用 MinerU 将 PDF 转为高质量 Markdown | 公式、表格与多栏复杂排版论文                           |

> 若用户明确选择 **Base64**，插件会按对应 Provider 的 Base64 结构直接发送，不静默降级为文本；若模型或中转不支持 PDF 输入，错误会原样呈现。

### MinerU 服务配置

在 **「设置」→「模型与服务」** 的 **MinerU 解析** 区域中配置：

- **官方服务**：使用 `mineru.net`，填写官方 API Key，可选 **VLM**（高质量）或 **Pipeline**（轻量）模型版本。
- **自定义服务器**：填写本机、局域网或远程 HTTP/HTTPS 地址（可带反向代理前缀）与接口格式；无鉴权时 API Key 可留空。

| 接口格式                         | 适用服务                                         | 地址示例                                                              |
| -------------------------------- | ------------------------------------------------ | --------------------------------------------------------------------- |
| **MinerU 2.x / 3.x（原生接口）** | `mineru-api` 提供的 `/file_parse` 接口           | `http://127.0.0.1:8000` 或 `http://127.0.0.1:8000/file_parse`         |
| **MinerU 4.x（V1 API）**         | `mineru-kit api-server` 提供的上传和解析任务接口 | `http://127.0.0.1:8000` 或 `http://127.0.0.1:8000/v1`                 |
| **官方 API v4 兼容接口**         | 实现官方批量上传、任务轮询协议的服务器           | `https://your-server.example` 或 `https://your-server.example/api/v4` |

其他可选项：

- **失败重试与回退**：可设置 MinerU 重试次数，以及失败后是回退为 **文本提取** 还是直接中止任务。
- **解析缓存保存与外部同步**：可开启将解析出的 Markdown 与图片保存为 Zotero 附件和/或同步到本地外部目录，同一 PDF 再次运行时自动按 SHA-256 指纹命中缓存。

### 多 PDF 附件模式

在 **全局默认参数** 中可设置条目存在多个 PDF 时的策略：

- **仅默认 PDF**：使用最早添加的 PDF 附件。
- **全部 PDF**：当所选 Provider 支持多文件上传时一并发送，否则给出明确提示。

---

## 全局默认参数

在 **「设置」→「模型与服务」** 底部折叠栏可配置全局默认参数（对未覆盖的端点和模板生效）：

- **输出语言**：设置全局输出语言（详见 [输出语言](output-language.md)）。
- **高级连接选项**：流式输出、上下文缓存优化、单次请求超时时间、截断自动续写轮数、失败切换次数上限。
- **生成参数**：Temperature、Top P、Max Tokens、全局默认思维链长度。

## 下一步

- 编排多步骤处理模板与自动扫描：[模板与自动编排](templates.md)
- 遇到报错与限流：[常见问题 FAQ](faq.md) / [故障排除](troubleshooting.md)
