# fastsh 终端

把 [fastsh](https://github.com/QwinkleTee/fastsh) 注册为 Artificer 的可选命令执行终端。

## 要求

- Artificer `>=1.4.0-beta.3`（宿主提供 `ctx.registerShellAdapter`）
- 本机已安装 fastsh，默认检测以下位置：
  - 插件设置中的 `fastshPath`
  - 环境变量 `FASTSH_PATH`
  - `%LOCALAPPDATA%\fastsh\fastsh.exe`
  - `%ProgramFiles%\fastsh\fastsh.exe`
  - PATH 中名为 `fastsh.exe` / `fastsh.cmd` 的命令

## 使用

启用插件后在「设置 → 默认终端」选择 `fastsh`。插件禁用、卸载或热重载时会自动反注册，并回退到其他可用终端。
