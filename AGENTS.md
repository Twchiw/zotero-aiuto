# zotero-aiuto

面向 Zotero 11（Gecko 153）的 TypeScript 文献处理插件，默认使用简体中文沟通。

## 阶段与边界

- **再开发阶段**：功能与配置改动无需考虑向后兼容或旧配置迁移。
- **笔记例外**：修改笔记格式时，仍需保持对既有 Zotero 用户笔记（含 `zab:slot` 骨架）的读取与识别（优先复用 `src/modules/aiNoteClassifier.ts` 的 `inspectZoteroAiutoNote`）。
- **UI 复用**：新增或修改设置页与弹窗控件时，优先复用 `src/modules/views/ui/components.ts`，避免手写散装控件。
- **宿主边界**：新增 Zotero API 调用前按 Zotero 11 核对；不引入 Zotero 6/7 兼容或降级分支。
- **调试安全**：端到端调试与测试仅使用独立 Zotero 测试配置和文献库。

## 常用命令

- 开发与打包：`npm start` 本地调试，`npm run build` 生产构建（自动运行 i18n、架构守卫与 `tsc --noEmit`，产物在 `.scaffold/build/zotero-aiuto.xpi`）。
- 检查与测试：`npm run lint:check` 格式与静态检查；按模块运行 `npm run test:guards`、`npm run test:templates`、`npm run test:task-queue`、`npm run test:notes`、`npm run test:ui`、`npm run test:llm-completion`。
