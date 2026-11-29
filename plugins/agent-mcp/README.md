# Agent MCP

把本机 Artificer Agent 暴露为标准 MCP 服务，让 Claude Code、Codex、Cursor、Claude Desktop 等外部 Agent 直接调用本机 Agent 的工具、技能与工作区能力。

插件不修改主项目源码，不导入宿主内部模块，只通过本机 REST API 使用 Agent。外部 Agent 得到的是「一个可以读写工作区、执行命令、运行技能的 Artificer Agent」，而不是另一套工具实现。

## 工作方式

- 插件在宿主进程内启动独立监听，默认 `http://127.0.0.1:8092/mcp`（Streamable HTTP）。
- 同时提供 `stdio.js` 桥接脚本，供只支持 stdio 的客户端使用。
- 每次 MCP 工具调用创建或复用 Artificer 会话，真实的事件流、工具授权、安全策略都由宿主决定。
- 任务在插件进程内后台消费对话流：MCP 调用超时不会中断任务，可继续轮询。

## 工具

| 工具 | 作用 |
|---|---|
| `artificer_run_task` | 发起任务，可指定工作目录、智能体与模型；默认等待 60 秒，超时返回 running |
| `artificer_get_task` | 查询任务状态、输出、工具调用与待回复交互 |
| `artificer_reply` | 回答问题、批准/拒绝操作确认或计划 |
| `artificer_cancel_task` | 取消正在执行的任务 |
| `artificer_list_tasks` | 查看本插件跟踪的最近任务 |
| `artificer_list_agents` | 列出可用智能体 |
| `artificer_list_sessions` | 列出最近会话 |
| `artificer_get_session` | 读取会话最近消息 |
| `artificer_capabilities` | 查看宿主已启用的工具与知识库 |

## 鉴权与安全

- 所有 MCP 请求必须携带令牌：`Authorization: Bearer <token>`、`X-Artificer-MCP-Token` 或 `?token=`。
- 令牌由插件首次启动生成，可在插件页面查看、复制与轮换。
- 默认只监听 `127.0.0.1`，管理接口额外校验本机来源与 Origin。
- 「自动执行需要确认的工具」默认关闭：遇到确认级操作会返回 `needs_input`，由调用方用 `artificer_reply` 明确批准；`block` 级安全策略始终生效。
- 令牌等同于 Agent 控制权，请勿提交到仓库或暴露到公网。

## 客户端配置

### Claude Code

```powershell
claude mcp add --transport http artificer http://127.0.0.1:8092/mcp --header "Authorization: Bearer <token>"
```

### Codex

写入 `~/.codex/config.toml`（Windows: `%USERPROFILE%\.codex\config.toml`）：

```toml
[mcp_servers.artificer]
command = "node"
args = ["C:\\Users\\<用户>\\AppData\\Roaming\\Artificer\\plugins\\agent-mcp\\stdio.js"]
env = { ARTIFICER_MCP_URL = "http://127.0.0.1:8092/mcp", ARTIFICER_MCP_TOKEN = "<token>" }
```

### 通用 mcpServers JSON

```json
{
  "mcpServers": {
    "artificer": {
      "command": "node",
      "args": ["<插件目录>/stdio.js"],
      "env": {
        "ARTIFICER_MCP_URL": "http://127.0.0.1:8092/mcp",
        "ARTIFICER_MCP_TOKEN": "<token>"
      }
    }
  }
}
```

插件页面会根据当前安装目录与令牌自动生成以上配置，直接复制即可。

## 设置

| 键 | 默认值 | 说明 |
|---|---|---|
| `host` | `127.0.0.1` | 监听地址；改为 `0.0.0.0` 会暴露到局域网 |
| `port` | `8092` | 监听端口；被其他实例或程序占用时自动顺延到下一个可用端口，页面会显示实际端口 |
| `upstream` | 空 | 本机 Artificer API；留空自动探测 API_PORT / 45873 / 45874 |
| `gatewayToken` | 空 | 宿主启用 API 网关鉴权时填写 |
| `autoApprove` | `false` | 是否跳过确认级工具审批 |
| `taskTimeoutSec` | `1800` | 单任务最长运行时间，超时自动中止 |

修改地址或端口后点击页面「重启服务」，或在插件管理中重新加载插件。

## 开发与测试

```powershell
npm test -- test/agent-mcp
```

打包：

```powershell
pwsh -NoProfile -File scripts/package-plugin.ps1 -PluginId agent-mcp
```
