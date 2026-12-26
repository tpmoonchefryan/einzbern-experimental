# Codex 派工守卫与埋点

安装和回切步骤见[部署与恢复](resident.md)。以下命令从已注册的实验仓根目录运行。

## 设备埋点

```sh
engine="$HOME/.einzbern/engine/einzbern.mjs"
node "$engine" emx-telemetry status
```

新设备、从旧版升级且没有明确选择的设备，默认都关闭。关闭状态下应读回 `{"enabled":false,"resident":false,"default":false}`。`enabled` 是设备设置，`resident` 是当前服务读回的值，服务不可用时为 `null`。

将命令最后的 `status` 改为 `on` 或 `off`，所有接入本机常驻服务的宿主共用这个选择。无需重启。设置保存在用户私有目录下的 `telemetry.json`。缺失、损坏、权限过宽或链接文件均按关闭处理。每次开启分配新的标识，撤销后丢弃旧标识下待写的事件。关闭时保留以前的本机数据。

| 项目 | 关闭时 | 明确开启后 |
|---|---|---|
| 召回和写前建议 | 正常工作 | 追加本地实验记录，包括候选引用、排序、耗时和交付状态 |
| 显式会话事件 | 直接返回静默，跳过模型和记录 | 运行影子模型，记录结果，仍不发提醒 |
| 服务状态 | 保留进程、可用性和缓存信息 | 增加分宿主计数及最近一次请求的诊断 |
| 向量索引、治理、守卫拒绝与异常诊断 | 保留 | 保留 |

服务没有自动上传功能。宿主本身的日志由宿主控制。独立回放工具 `./emx` 的追踪只由本次命令的 `--trace` 开启。`--no-trace` 显式关闭，两者同时使用报错。`--diagnostic` 只向调用者显示本次诊断。旧事件库、索引、真实回执、模型交付物和本机恢复点都应留在公开发行物之外。

## 守卫判据

在 Codex 桌面端启动的 shell 中运行以下命令。

```sh
node "$engine" doctor --project "$PWD"
node "$engine" emx-telemetry status
```

`doctor` 根据当前进程的上级链识别桌面端自带的 Codex，在同一目录用该程序的临时 App Server 读取 `hooks/list`。引擎核对作用范围、时间、命令、配置和信任状态。观察覆盖 PreToolUse、PostToolUse、UserPromptSubmit 和 SubagentStart。无法辨认桌面程序或观察失效时不会自动证明守卫就绪。单独检查原始观察可用 `emx-codex-admission`，输出含本机路径和配置细节，请留在本机。

历史桌面回执的兼容读取只适用于已登记角色。新登记沿用原有的权限和身份验证。真实守卫测试需在获准的 Codex 会话执行。
