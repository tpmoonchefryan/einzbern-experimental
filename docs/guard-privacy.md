# Codex 派工守卫与埋点

安装和回切步骤见[部署与恢复](resident.md)。以下命令从已注册的实验仓根目录运行。

## Codex 只读查询

从 .5 起，宿主决定可见范围和访问权限。`list_threads`、`read_thread`、`wait_threads` 和原生代理名单可重复查询。进行中、终态、未知结果和旧查询记录均不影响下一次只读请求。旧设置 `execution.codexAllowNonCoordinatorPolling` 仅为回切保留。

子代登记、批次推进、角色恢复、派工、发信、设置意图、回执和治理写入仍各自核验。更换引擎后，已加载的进程需按宿主机制重新加载才使用新代码。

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
| `emx-event recheck` | 按新线索补查，不保存事件或会话 | 同样判断，触发的召回沿用 R 的埋点选择 |
| `emx-event` 影子事件 | 直接返回静默，跳过模型和记录 | 运行影子模型，记录结果，仍不发提醒 |
| 服务状态 | 保留进程、可用性和缓存信息 | 增加分宿主计数及最近一次请求的诊断 |
| 向量索引、治理、守卫拒绝与异常诊断 | 保留 | 保留 |

服务没有自动上传功能。宿主本身的日志由宿主控制。独立回放工具 `./emx` 的追踪只由本次命令的 `--trace` 开启。`--no-trace` 显式关闭，两者同时使用报错。`--diagnostic` 只向调用者显示本次诊断。旧事件库、索引、真实回执、模型交付物和本机恢复点都应留在公开发行物之外。

## 按新线索补查

宿主明确提供当前任务的简短主题和新证据，T 决定是否调用 R。无需开启埋点。只通过标准输入传入选定的线索，省去原始工具输出、凭据和无关对话。

```sh
node "$engine" emx-event recheck <<'JSON'
{
  "session": "optics-demo",
  "events": [
    {"type":"topic","text":"光谱仪标定"},
    {"type":"followup","text":"为什么？","evidence":{"type":"error","text":"参考表缺少波长列"}}
  ]
}
JSON
```

- 每次调用仅处理一个宿主、同一库内一个会话的当前窗口。输入总计不超过 64 KiB，`events` 最多 64 项，每段文字最多 4096 个 UTF-16 码元。可传 `host` 和单调递增的正整数 `turn`，默认使用 `cli` 和输入次序。
- 只为最后一项的新工具结果 `result`、错误 `error` 或明确纠正 `correction` 补查。已验证的结果也可标为 `success` 或 `verified`。简短追问 `followup` 可附带 `evidence`，没有新证据时保持静默。换题用新的 `topic` 或不同的 `task` 标识，历史线索随之清空。
- CLI 不把事件留给下次调用。宿主继续同一任务时传入先前相关事件，把返回的 `deliveryKey` 原样附在对应的历史事件上。同一主题窗口最多补查四次，重复线索、标为 `source: "recheck"` 的回流和同一库头已全部展示过的候选保持静默。单次补查沿用 R 的 6500 毫秒预算。
- `response.action` 为 `recall` 时，`response.recall` 提供候选和库头。按普通召回核对治理要求、正文、时效和当前任务的适用范围。历史负责人不能自动作为当前负责人。补查不会自动写入记录或执行操作。返回 `silent` 时，`attempted` 和 `reason` 区分未触发、无结果、重复、超时和检索失败。

## 召回交付量

候选、完整及 agent 视图的 CLI 在输出函数返回后计量。提示钩子在生成最终回复后计量其中的召回部分，排除导航文字和额外提醒。预览、拒绝和执行失败不作为零命中。默认关闭持久化，单次设置 `EMX_DIAGNOSTIC=1` 可在标准错误中读取本次诊断。CLI 返回的 JSON 和宿主注入格式保持不变。

`deliveryDetail` 按可观察到的步骤分列命令行输出 `cliWrite` 和钩子回复 `hookResult`。早期记录缺少这项凭据时计入 `unknown`。因 agent 视图超出预算而未输出正文的记录同时计入 `withheld` 和原有的空交付数。钩子格式化出错不计成功。启动器是否把回复完整写入管道、宿主是否接收、使用了哪些条目，都不能仅凭这些计数判断。

| 字段 | 含义 |
|---|---|
| `indexedCount` | 本次模型参与排序的记录数。保留旧模型诊断的 `count` 供旧工具读取 |
| `selectedCount`、`pinnedCount` | 策略选择的记录和强制引用数。后继及去重可能改变输出条数 |
| `packedCount`、`packedBytes` | 服务端或规则路径按预算组装的结果 |
| `deliveredCount`、`deliveredBytes` | 客户端交付的召回条目数，以及用单个换行连接这些条目的 UTF-8 字节数 |
| `empty`、`overBudget` | 最终交付为空、agent 输出因整包超限被扣留。无法取得的上游计数记为未知 |
| `modelReason`、`selection`、`outputReason` | 初次排序原因、最终选择路径和输出结果。初次缺少词项支持仍可能复核成功 |

主动开启后，本地事件库用独立的 `delivery` 事件保存宿主、路径类别、计数及可用的随机追踪号。该事件没有查询、候选内容或目录。服务端的 `emit` 只说明已向本地连接发送结果。客户端交付也无法证明上层模型读过或采用了这些条目。关闭或重新开启都会使上一次授权期间尚未提交的交付事件失效。在安装版引擎的 `emx` 目录运行 `node emx review --days 7` 查看已有本机事件的 `delivered` 汇总。埋点写入失败不会阻断召回。

## 正文读回量

普通 `recall-read` 在 CLI 输出 JSON 后统计读回量。默认不落盘，单次设置 `EMX_DIAGNOSTIC=1` 时标准错误会单列 `slot=readback`。显式开启埋点后，`node emx review --days 7` 的 `references` 汇总独立的本地 `reference` 事件。命令失败和带治理范围的读取不计入。停用、切换设备或撤销授权后不会提交原请求的读回事件。

| 字段 | 计量范围 |
|---|---|
| `responses`、`bytes` | 返回次数和 CLI 输出的 UTF-8 字节数，包含规范 JSON 自带的行尾换行 |
| `requested`、`received` | 请求和实际返回的引用位置数，保留重复项和失败行 |
| `cards`、`work` | 正文摘要相符的卡片数和标识相符的工单数 |
| `current`、`obsolete` | 读到的有效和失效决定条数。指定编号时只计对应决定，整份纪要计返回的所有决定 |
| `siblingHistory` | 指定编号并读取全文时一并返回的其他失效决定条数 |
| `unavailable`、`malformed` | 未取得目标的引用数和内容结构异常的引用数，两项可能重合 |

事件仅保存数值、时间和独立随机追踪号，不含查询、正文、引用、路径或库标识。计数无法关联此前的某次召回，也不能证明模型看过或采纳了内容。手动读取旧决定是允许的，单凭旧决定条数无法判定违规。

## 守卫判据

在 Codex 桌面端启动的 shell 中运行以下命令。

```sh
node "$engine" doctor --project "$PWD"
node "$engine" emx-telemetry status
```

`doctor` 根据当前进程的上级链识别桌面端自带的 Codex，在同一目录用该程序的临时 App Server 读取 `hooks/list`。引擎核对作用范围、时间、命令、配置和信任状态。观察覆盖 PreToolUse、PostToolUse、UserPromptSubmit 和 SubagentStart。无法辨认桌面程序或观察失效时不会自动证明守卫就绪。单独检查原始观察可用 `emx-codex-admission`，输出含本机路径和配置细节，请留在本机。

历史桌面回执的兼容读取只适用于已登记角色。新登记沿用原有的权限和身份验证。真实守卫测试需在获准的 Codex 会话执行。
