# Einzbern Experimental

[![Engine CI](https://github.com/tpmoonchefryan/einzbern-experimental/actions/workflows/ci.yml/badge.svg)](https://github.com/tpmoonchefryan/einzbern-experimental/actions/workflows/ci.yml)

Einzbern 的实验渠道。保留现有记忆库、治理和写入规则，测试本地模型召回、写前建议与常驻记忆服务。成熟能力可合并回[正式版](https://github.com/tpmoonchefryan/einzbern)。

**6.0.0-experimental.6 是未签名的本地开发候选。** 已公开的版本见 [GitHub Releases](https://github.com/tpmoonchefryan/einzbern-experimental/releases)。本地候选仅供核对独立摘要后在隔离设备离线验证。线上安装以签名发行记录为准。

[安装配套 Skill](https://github.com/tpmoonchefryan/mana-orchestrate-experimental) · [常驻服务与回切](docs/resident.md) · [隐私开关](docs/guard-privacy.md) · [双仓发行检查](docs/release.md) · [Apache-2.0](LICENSE)

## 快速开始

两个渠道共用一个 mana-orchestrate 入口，日常调用由 engine-list 的 current.version 决定。已有引擎管理的 Skill 时，请先按[迁移和回切说明](docs/resident.md)处理。首次安装且已确认分发提交后运行以下命令。它关闭第三方安装器的分发统计，安装后可以先请助手核查版本和安装计划。

```sh
DISABLE_TELEMETRY=1 npx skills add tpmoonchefryan/mana-orchestrate-experimental
```

匹配版本已签名发布后，从配套 Skill 目录运行 `node scripts/install.mjs --version 6.0.0-experimental.6` 会自动校验和安装模型。模型包 1.0.0 下载约 371 MiB，解压约 814 MiB。uv 准备 Python 3.11 与锁定的 CPU 依赖。只用规则可加 `--no-models`。安装 Skill 本身不触发下载或修改宿主。模型运行不需要教师模型或 GPU。

[模型卡](distribution/models/MODEL-CARD.md) · [模型许可及上游署名](distribution/models/MODEL-LICENSES.txt) · [模型清单](runtime/models.json) · [审查与打包](docs/models.md)

从源码运行独立样例需要 Node.js 24.16.0、Git 和 Corepack。下列命令从仓库根目录执行，不会安装宿主 Hook 或切换现用引擎。

```sh
npm run bootstrap
npm test
./emx demo
```

**English** · This is the experimental channel for Einzbern, paired with the unified Mana Orchestrate Skill. Source builds support rule-based replay. Resident inference needs a separate model bundle. Experimental telemetry is off by default. See the [Skill installation guide](https://github.com/tpmoonchefryan/mana-orchestrate-experimental/blob/main/skill/mana-orchestrate/references/experimental-install.md) before changing an active device.

## 召回实验

在 .6 的设备入口中，R 可检索同一个 Ether 库中的项目、跨项目记录及无项目关联的通用知识。在未登记目录发起只读查询时，设备须能唯一确定已连接的库。使用结果前核对当前正文、来源和适用条件。跨项目命中不会改变操作授权。

常驻 R 默认使用冻结 E5、双语词项和可见标题。W 对纪要和卡片分别给出建议，也可从明确提供的纠正和恢复记录中整理[待审经验](docs/experience.md)。T 可按任务的新证据做一次有界补查。详见[配置与验证](docs/resident.md)。以下独立回放模式和常驻策略分别配置。

## 埋点默认关闭

常驻服务和独立回放均默认关闭。升级保留以前的事件库，已有记录不会触发重新开启。设备上的所有宿主共用一个常驻服务开关，修改立即生效，重启后保持选择。查看设置用 `node "$HOME/.einzbern/engine/einzbern.mjs" emx-telemetry status`。同一命令最后一个参数改为 `on` 可主动开启，改为 `off` 即停止采集。没有自动上报。

关闭时不追加 E+M 实验事件，不保留按宿主统计或最近查询，`emx-event` 跳过影子推断。显式调用 `emx-event recheck` 可用本次输入只读补查，无需开启埋点。推理必需的本地向量索引、治理记录、拒绝和异常诊断继续使用。开关不控制各宿主自身的日志。

独立回放需要在具体命令上加 `--trace` 才会记录，`--no-trace` 可显式禁止。单独使用 `--diagnostic` 只向调用者显示本次诊断。详见[隐私与守卫复验](docs/guard-privacy.md)。

## 独立回放

以下路径均相对实验仓根目录。新工作树先看文末的初始化步骤。

```sh
./emx demo --no-trace
npm test
```

使用首轮 CPU 模型时，令环境变量 `EMX_RUN` 指向归档根下的 `antigravity-colab/20261223T222914Z`。也可用 `--run`。训练归档由维护者独立保管。公开模型包仅用于常驻推理，不包含这套离线回放材料。首轮约定的 [SHA256SUMS 摘要](runtime/antigravity.mjs) 锁定已审阅的实验脚本，首次装入每个包前核对依赖。新交付要独立核验。

```sh
./emx demo --mode lora --no-trace
./emx demo --fixtures R --mode hybrid --selection ranked --limit 2 --no-trace
./emx demo --fixtures T --mode shadow --no-trace
```

## 独立回放如何从真实项目读取

当前目录用于确定库和可选的项目关联，也可以用 `--cwd` 指定任务目录。使用匹配的 .6 引擎时，未登记目录的只读召回要求设备能确定唯一的库。首轮配置读取需启动多个正式引擎进程，首次编码全库可能要数分钟。首次使用或需要提前重建索引时单独运行 `prime`，之后可以复用。开关只影响当前进程。

```sh
./emx prime
./emx recall --view candidates --query DEMO-STORY-101 --limit 3 --mode lora --diagnostic
./emx recall --view candidates --query DEMO-STORY-101 --mode rules
```

`--diagnostic` 将追踪 ID、覆盖、回退与耗时送到标准错误。R 标准输出保留候选视图的 JSON 格式。跨项目治理、历史状态、agent 和 preview 视图直接走原引擎。显式指定的项目和库必须符合当前绑定。`--at` 关联本次读取，不会还原历史库。

| 位置 | 当前实现 | 硬性边界 |
|---|---|---|
| R | 对项目实体、现行决定、工单标题与摘要、可用卡片元数据做全池稠密评分。纯模型不经过 FTS5 淘汰、历史关键词、已关闭工单降权或词面融合。原版结果独立作对照 | 显式编号、当前后继、资格检查和 UTF-8 预算由代码保证。治理不完整则终止。库头或卡片变化时丢弃本次模型结果，返回刚读到的原版结果 |
| W | `./emx advise --kind minutes --mode lora` 或 `--kind card` 从标准输入读取草稿，独立在同类记录里推荐最多三条。纪要按决定号区分 | 未取得卡片时明确回退。无取代、撤回或写入指令。正式冲突判定、审批和写入仍走 E |
| T | 只处理给定事件特征。按会话与宿主维护因果统计，记录简单事件规则和 MLP 提议 | 只接受 rules 或 shadow。实际始终静默，无工具调用与自动提醒 |

### 模式与换版

| 模式 | 请求路径 |
|---|---|
| `rules` | R 返回原规则。W 无推荐，T 静默。无需 Python 或模型包 |
| `shadow` | 不改变对照输出。开启追踪时保留模型提议。默认与纯模型比较，可传 `--shadow-mode hybrid` 或 `--shadow-mode frozen` |
| `lora` | R 默认 `r1` 查询侧 LoRA 和冻结 E5 文档编码器，W 使用独立的双侧 DoRA。运行导出的学生编码器、任务头和弃权头，绕过词法筛选 |
| `hybrid` | R 默认 `r2` 混合 INT8，沿用该包关闭弃权的配置。默认取 0.10 置信集合，`--selection ranked` 可只按排名。W 使用 v1 FP16 的融合分数与弃权。两种策略均由 E 重新计算交付字节 |
| `frozen` | 冻结的 E5 向量余弦对照，不含词法加权和独立弃权头 |

R 可通过 `--version r1`、`--version r2` 配对回放或换回旧版本。两者只在文档编码器、分词器、模板、修订和内容一致时共享向量。每次请求在当前库的有效候选中检索，保留目标项目的配置和治理校验。超时、包校验不符、索引损坏和无效推理会显式回退。默认推理超时 60 秒，预热 20 分钟，`--timeout` 单位为毫秒。回到 `--mode rules` 或退出实验进程即可撤销策略切换。

### 独立的标准输入回放进程

```sh
./emx serve --live --r-mode lora --w-mode lora --t-mode shadow --limit 3
```

逐行输入 JSON。R 和 W 每行需要 `slot` 与 `input_text`，W 可加 `kind`。T 每行传 `session`、`slot` 和 `event_features`，字段见 [输入契约](runtime/contract.mjs)。标准输出逐行返回 `trace_id`、`response` 和 `fallback`，EOF 退出。会话只缓存本进程内的运行时与同一库头的可见记录。向量索引另存本机。真实请求不接受调用方伪造的候选和治理状态。

去掉 `--live` 后只回放 [隔离 JSONL](examples/recall.ndjson)，也可使用 `--input`。隔离样例须带 `guard.snapshot`、`guard.review = fixture-cleared` 和 `guard.mandatory`。它们只能说明样例前提，不能给真实库授予权限。标题缺失时标明用正文投影。初始版 `node hosts/replay.mjs` 仍保留原始冷启动对照。

## 证据与复盘

开启 `--trace` 后，独立回放向本机 `.local/` 写入 SQLite 追踪。可用 `--state` 隔离实验。追踪保留引用、修订、角色、分数、排名、链接、入选、实耗、发出和反馈证据。输入正文、草稿、工具输出、原始路径与自由反馈原文不存入事件表。向量与标识同样属于受限数据。当前默认保留到本地清理，不自动同步。大候选池会增加本地存储开销。

```sh
./emx review --days 7
```

- `inspect --trace-id ID --ref REF` 定位过时、未入池、置信过滤、预算淘汰或已发出。没有接收或采用回执就保留未知。
- `read --trace-id ID --ref REF` 只读取同项目、同库头已发出的引用，通过正式 recall-read 取得原文。仅当本次命令带 `--trace` 才追加读取回执。库头变化后重新召回。
- `feedback --trace --trace-id ID --ref REF --note TEXT` 记录人工纠正。也可提供 `--session`，若不能唯一确定请求则返回待确认。反馈不自动成为训练标签。
- `evidence --trace --trace-id ID --kind ack|read|action|write|outcome --receipt ID --ref REF` 只用于已有外部回执。回执标识保留摘要，不能把模型建议视作实际采用。
- 仅对已授权、脱敏的隔离样例，加 `--trace --capture --approved --task FAMILY` 在独立目录保留可重放请求。`compare --trace --trace-id ID --mode lora` 复核内容、候选和修订后生成新追踪。未留样时用 `--input` 提供相同原样例。经复核的对应反馈可用 `export --approved --trace-id ID --kind LABEL --ref REF` 输出到标准输出，按任务族稳定切分。没有自动训练或上传。真实读取与草稿不支持该留样开关。

## 新工作树初始化与验证

使用 Node 24.16.0、Corepack、Git、uv 和 Python 3.11。按 [upstream.json](upstream.json) 独立获取并验证两个源码提交，用 pnpm 11.3.0 和冻结锁文件构建 E。先完成构建再运行实验程序。当前 Python 启动路径适配 macOS。

```sh
npm run bootstrap
npm run verify
uv venv --python 3.11 .local/cpu
uv pip install --python .local/cpu/bin/python -r runtime/requirements.txt
npm test
node eval/observability.mjs
```

设置好 `EMX_RUN` 后，可分别运行 `npm run test:cpu`、`npm run eval:catalog` 和 `npm run eval:fixtures`。CPU 测试核对原始混合模型的排序、弃权及 T 动作。关系能力单独评分。原样例严格评分 `node eval/fixtures.mjs --strict` 在模型有错题时退出 1。上游源码副本、权重和事件均在 Git 外。
