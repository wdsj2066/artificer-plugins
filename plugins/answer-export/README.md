# 答案导出插件

在每条 AI 回答正文底部、会话分叉按钮旁添加「导出」按钮，点击后弹出导出窗口，可选择导出类型：

- **Markdown（.md）**：保留标题、列表、表格和代码块。
- **PRD 文档（.md）**：按产品需求文档结构整理，包含文档信息、背景与目标、用户与场景、需求范围、功能需求、非功能需求、验收标准、风险与依赖等章节。
- **Word 文档（.docx）**：在浏览器端生成标准 OOXML Word 文档，保留标题、列表、表格和代码块，可直接用 Word / WPS 打开编辑。

## 实现说明

- Web 入口 `web.js` 通过 `ctx.ui.registerRule({ op: 'insert', target: 'chat.messages.actions', ... })` 注册到消息操作区，仅对已完成且有正文的助手消息生效。
- 组件把导出按钮 Teleport 到同一消息底部的 `.msg-footer .msg-actions` 容器，紧跟在复制、重新生成、分叉按钮之后。
- 导出的内容来自当前消息的 `msg.content`，不额外请求会话接口；来源会话 ID 优先取 `scope.sessionId`。
- 弹窗、按钮和输入框使用原生 HTML 元素实现，不依赖宿主全局注册；宿主已改为始终转发 Vue 完整具名导出，其他插件可以正常使用 naive-ui 全局组件和 `<component :is>`，无需采用这种写法。
- 文件在浏览器端生成，通过 Blob + `<a download>` 触发保存，不依赖后端路由和第三方库。

## 目录

- `plugin.json`：插件清单
- `web.js`：界面注册入口
- `AnswerExportButton.vue`：消息操作区导出按钮与导出弹窗
- `lib/exporters.js`：消息过滤、Markdown 与 PRD 文档生成
- `lib/docx.js`：纯 JS 的 ZIP 与 OOXML `.docx` 生成器
