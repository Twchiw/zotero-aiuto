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

## Git 提交与分支规范

- 小步提交：每完成一个独立小功能、修复或文档阶段就提交一次 commit，保持变更聚焦、可回溯。
- 合并到主分支：阶段开发与全量验证通过后，及时合并到 main 主分支并保持工作树干净。

## 发版与版本号规范

- **版本号格式**：采用「年(YY).月日(MDD).当日发布序号(R)」，月份不补零，日期固定两位。2027-01-01 当日两次发布为 `27.101.1`、`27.101.2`，对应 Git tag 为 `v27.101.1`、`v27.101.2`。
- **发版步骤**：同步更新 `package.json`、`package-lock.json`（根字段与 `packages[""].version`）和 `CITATION.cff` 的顶层 `version`（不改动 `preferred-citation.version`），提交后推送 `main` 与带注解的 `v<version>` tag，由 `.github/workflows/release.yml` 自动构建并发布。
