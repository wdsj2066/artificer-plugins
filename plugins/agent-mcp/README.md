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
| `artificer_create_workspace` | 创建持久化工作区，需要名称与已存在的绝对文件夹路径 |

### 创建工作区

`artificer_create_workspace` 通过宿主 `POST /api/workspaces` 登记工作区，创建后会出现在 Artificer 的工作区列表中：

```json
{
  "name": "支付服务",
  "folders": ["C:\\work\\payments"],
  "description": "支付团队主仓库"
}
```

返回宿主的工作区记录（含 `id` 与规范化后的 `folders`）：

```json
{
  "id": "ws_1a2b3c4d5e6f7890",
  "name": "支付服务",
  "type": "workspace",
  "description": "支付团队主仓库",
  "createdAt": 1730000000000,
  "updatedAt": 1730000000000,
  "folders": [{ "path": "C:\\work\\payments", "name": "payments" }]
}
```

约束：

- `name` 不能为空，首尾空白会被去掉。
- `folders` 至少一项，必须是已存在的绝对目录路径。插件只校验，不会创建物理目录。
- 重复文件夹路径等业务校验由宿主完成，失败时直接把宿主错误返回给调用方。
- `description` 可省略，省略时按宿主约定传 `null`。

拿到返回记录中的 `folders[].path` 后，可在新建任务时作为 `workspace_path` 传入，让该任务的会话以这个目录作为工作目录：

```json
{
  "task": "修复支付回调的幂等性问题并补充测试",
  "workspace_path": "C:\\work\\payments"
}
```

`workspace_path` 只对新建会话生效（不要同时传 `session_id`），宿主会再次校验目录是否存在。工作区记录持久保存在工作区列表中，`workspace_path` 指定的是本次任务实际读写的工作目录。

## 鉴权与安全

插件同时支持两种认证方式：

- **标准 OAuth 2.1**：供要求标准 OAuth 的 MCP 客户端使用。插件自动暴露受保护资源元数据与授权服务器元数据，支持动态客户端注册、授权码 + S256 PKCE、refresh token 轮换与撤销。客户端访问 `/mcp` 收到 401 后会按 `WWW-Authenticate` 的 `resource_metadata` 指引完成授权，浏览器打开本机同意页，核对客户端后点「批准」即可。
- **静态令牌**：Claude Code、Codex、Cursor 等客户端使用 `Authorization: Bearer <token>`、`X-Artificer-MCP-Token` 或 `?token=`。令牌由插件首次启动生成，可在插件页面查看、复制与轮换。

OAuth 端点：

| 端点 | 用途 |
|---|---|
| `/.well-known/oauth-protected-resource` | 资源元数据（含 `/mcp` 子路径） |
| `/.well-known/oauth-authorization-server` | 授权服务器元数据（兼容 OpenID 发现路径） |
| `POST /oauth/register` | 动态客户端注册 |
| `GET /oauth/authorize` | 授权码 + PKCE 同意页 |
| `POST /oauth/token` | 换取与刷新令牌 |
| `POST /oauth/revoke` | 撤销令牌 |

OAuth access token 默认 1 小时有效，refresh token 30 天有效且每次刷新轮换；插件重启后仍可继续使用（只保存令牌摘要）。页面上的「全部断开」会立即撤销所有 OAuth 令牌，不影响静态令牌。
- 默认只监听 `127.0.0.1`，管理接口额外校验本机来源与 Origin。
- 「自动执行需要确认的工具」默认关闭：遇到确认级操作会返回 `needs_input`，由调用方用 `artificer_reply` 明确批准；`block` 级安全策略始终生效。
- 令牌等同于 Agent 控制权，请勿提交到仓库或暴露到公网。

## 客户端配置

### Claude Code

```powershell
claude mcp add --transport http artificer http://127.0.0.1:8092/mcp --header "Authorization: Bearer <token>"
```

### 标准 OAuth 客户端

要求标准 OAuth 的 MCP 客户端直接填写 MCP 地址（本机 `http://127.0.0.1:8092/mcp`，或 `publicUrl` 对应的公网地址）。访问 `/mcp` 收到 401 后，客户端会按 `WWW-Authenticate` 的 `resource_metadata` 自动发现授权服务器，完成动态注册与授权；浏览器打开本机同意页，核对客户端名称与回调地址后点「批准」。

通过反向代理或 HTTPS 隧道暴露到公网时：`host` 改为 `0.0.0.0`，把公网 HTTPS 地址填入 `publicUrl` 并重启插件。客户端访问的地址必须与 `publicUrl` 一致，否则授权元数据中的 `resource` 会校验失败。公网环境下动态注册是开放的，真正的安全边界是授权页上的批准动作；不认识客户端时请拒绝。

部分客户端不支持动态注册，要求预先填写客户端 ID 与密钥：在插件页面的「标准 OAuth 认证」中填写客户端名称和该客户端给出的重定向 URI，点击「创建」，再把生成的客户端 ID 与密钥填回客户端。密钥只显示一次，丢失后删除客户端重建。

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
| `allowOAuth` | `true` | 是否启用标准 OAuth；关闭后仅接受静态令牌 |
| `publicUrl` | 空 | OAuth 对外的 HTTPS 地址；留空时按请求 Host 推导，适合本机客户端 |
| `taskTimeoutSec` | `0` | 单任务最长运行时间（秒）；`0` 表示不限制，正整数时超时自动中止 |

修改地址或端口后点击页面「重启服务」，或在插件管理中重新加载插件。

## 开发与测试

```powershell
npm test -- test/agent-mcp
```

打包：

```powershell
pwsh -NoProfile -File scripts/package-plugin.ps1 -PluginId agent-mcp
```
