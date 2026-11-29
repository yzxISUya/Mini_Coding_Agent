# 项目开发约定

- 包管理器一律使用 `pnpm`，禁止使用 `npm` 或 `yarn`。
- 运行环境为 Node.js 24 原生 Type-Stripping（`erasableSyntaxOnly` + `verbatimModuleSyntax`），本地模块导入必须带 `.ts` 后缀，纯类型导入必须使用 `import type`。
- 严禁使用 TypeScript `enum`、命名空间或构造函数参数属性。
- 修改代码后必须运行 `pnpm typecheck` 确认 0 类型错误。