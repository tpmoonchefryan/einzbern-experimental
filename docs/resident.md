# 常驻服务与回切

Einzbern Experimental 可直接用规则召回。常驻模型是可选组件。本轮公开源码包括推理代码、测试和校验契约，不包含训练交付物、模型权重、个人库或索引。通过配套 Mana 安装时默认下载和校验独立模型包。没有匹配模型包时请使用规则路径，不启动服务。

## 检查设备

```sh
device="${EINZBERN_HOME:-$HOME/.einzbern}"
engine="$device/engine/einzbern.mjs"
node "$engine" engine-list
node "$engine" emx-telemetry status
node "$engine" doctor --project "$PWD"
```

项目已登记且已配置宿主时，常规提示提交和受支持的候选召回走原启动器。服务离线、视图不支持或校验失败时，召回回到原引擎。单次强制使用规则可在命令前设 `EMX_NATIVE_RECALL=1`。模型没有写入接口。原始证据、项目授权、治理与写入仍由引擎负责。详见[守卫和隐私](guard-privacy.md)。

## 召回策略

常驻进程在启动时读取一次 `EMX_RECALL_POLICY`，省略时 R 使用 `fusion`。用 `emx-status` 核对 `response.readPolicy` 和 `response.writePolicies`。请求不能改策略。

| 路径 | 排序和拒绝条件 |
| --- | --- |
| R 默认 `fusion` | 冻结 E5 与双语词项按名次相加，再计入符号重合。前三名里至少有一条达到词项支持才返回可选项。R1 的排序与弃权头都不参与。 |
| R 对照 `lora` | 直接用 R1 和旧弃权头。 |
| R 对照 `assisted` | 在融合排序中额外加入 R1 的半权名次和旧弃权。无双字或完整英文词重合时弃权。无显式引用且工具词对唯一时，允许在旧头弃权后用原词对复查一次。只有同一张卡进入前三且通过复查才返回。 |
| W 纪要 | `lora` 策略沿用双侧 DoRA，只在同类有效纪要中给出至多三条建议。 |
| W 卡片 | `fusion` 只从同类有效卡片前三名中给出逐条满足词项条件的建议。不给出取代关系或执行写入。 |
| T | 按会话和宿主隔离。埋点默认关闭，开启时也只做影子判断。 |

`fusion` 以去重的双字词、长度至少二的英文或数字词项计算支持，排除常见英语功能词。一个词时要求命中该词，二至七个词时至少两个，八个及以上至少三个，须在同一候选中出现。短查询、跨语言和长篇多主题任务仍可能误判。独立训练实验里的置信度阈值没有装入常驻服务。

长查询可能只与一张经验卡共享两个工具词。`fusion` 因词项不足而拒绝时，若原问题没有显式引用且工具词对唯一，可单独用这对原词再查一次。须在同一投影中取得同一张卡、进入前三并通过词项检查。W 不重试。

两种融合策略都只查当前可见标题。唯一全标题可排到可选项首位，唯一标识符对可补入一张经验卡。重名和多重匹配保留原排序。显式引用和现行后继优先，无法满足条数或字节预算时保留原有回退。标题只是线索，先在权限内读取正文，再核对交接命令和实际验证结果。对照设置只用于独立测试设备。

## 可选的 macOS 服务

以下仅适用于默认设备目录和已安装的匹配版本。模型由 Mana 随引擎获取，推理代码由已校验的引擎提供。使用专门的测试设备时不应接管日用的登录启动项。

```sh
runtime="$HOME/.einzbern/engine/6.0.0-experimental.3/emx"
node "$runtime/scripts/models.mjs" status
node "$runtime/scripts/models.mjs" verify
```

状态应包含 `installed: true` 和当前模型版本。核验会加载模型，使用合成输入检查 R、W、T。常驻服务与登录启动需要单独授权。执行 `node "$runtime/scripts/service.mjs" attach` 会注册当前用户的登录启动项并检查受支持的宿主。服务使用私有 Unix socket。在安装 OpenCode 插件或调整 DSH 超时之前，先核对用户选择。DSH 默认检查 web，其他已选配置可以通过 `EMX_DSH_PROFILES` 传入逗号分隔的配置名。不会覆盖已有用户设置。

开发者如需复核真实宿主，可在本地指定 `EMX_TEST_QUERY`、`EMX_TEST_WORK` 和 `EMX_TEST_SUCCESSOR`，分别传入注册项目中的测试查询、工单引用和有效后继引用，再从该项目运行源码仓的 `eval/hosts-installed.mjs`。该脚本需要对应宿主已安装，不会自动安装宿主。只需测量热查询时可用 `eval/hot.mjs`。请勿将真实值写入源码。

```sh
node "$engine" emx-status
node "$engine" emx-telemetry status
```

服务应返回 `ready` 和 `enabled`，新设备的 `telemetry` 应为 false。网络驱动器上的记忆由已授权的前台引擎读取并复核。后台进程不会主动扫描用户的云端盘。诊断输出可能包含设备信息，请勿公开。

## 单一 Skill、索引和回退

安装源和标签仍按分发仓分别校验。新版 Mana 只安装 mana-orchestrate。先读 engine-list，正式版使用 5.11.1 流程，实验版使用 Experimental 功能。统一安装器默认拒绝跨渠道变更，明确切换时附加 --switch-from 和核实过的完整旧版本。已连接常驻服务时两个方向都拒绝安装，须先按原版部署说明撤销接入。旧版独立安装器不具备此保护。

旧设备切到新版引擎后，在注册项目中用 Node 执行已安装的 emx/scripts/skills.mjs plan，再执行 migrate。它核对引擎登记的副本，备份原目录，迁移匹配首版摘要的旧实验入口，保留用户改动。保存返回的 backup。回切时先撤销当前服务，再在当前引擎内执行 skills.mjs restore BACKUP，最后按需执行 engine-rollback。全新设备通过引擎的 setup 流程配置宿主。

从已注册项目执行 attach 会由前台尝试预热。serviceReady 表示进程可接收请求。每个项目只对报告中的 head 和 epoch 给出 indexes 与 indexReady。使用启动器的 emx-warm --wait 校验当前绑定并等待 R、纪要建议、卡片建议全部就绪。库头改变时重新执行。长时间建库时 R 会优先按显式编号和现行后继提供受预算限制的结果，W 可返回 index_building 和空建议。EMX_DIAGNOSTIC=1 能区分 model、rules-pinned、native 和 deferred。诊断只供调用进程读取，不打开实验事件收集。

## 独立切换模型

先卸载当前登录服务，再执行 `node "$runtime/scripts/models.mjs" rollback`。第一版没有历史公开模型，回切至规则模式。执行 `node "$runtime/scripts/models.mjs" use 1.0.0` 可在核验后重新启用缓存。只有当前发行引擎列出的兼容版本可以切换。切回规则模式不删除旧模型或向量索引。需要常驻服务时重新执行已授权的 attach。

## 回切

1. 先记录 `engine-list` 的当前版和前一版。已启用登录自启时，从对应的部署目录执行 `node "$runtime/scripts/service.mjs" rollback`。它会验证配置摘要、卸载服务并恢复本次修改过的宿主设置。
2. 对于 `attach`，上述命令只撤销服务接入。对于开发者从源码执行的 `install`，该命令还会调用引擎回切。再次读取 `engine-list`。确认仍需切换并且确有可用前一版时，才执行 `node "$engine" engine-rollback --at "$(date -u +%FT%TZ)"`。
3. 从已注册项目再跑 doctor 和一条已知引用的召回。核对当前引擎版本、守卫和埋点开关。软件回切不会自动覆盖数据或删除旧事件。

## 记忆恢复验证

从已注册项目运行源码仓的 `node scripts/snapshot.mjs backup`。保管结果中的私有 `directory`。用 `node scripts/snapshot.mjs rehearse "$directory"` 在独立副本检查清单、文件摘要和事件链。真实恢复前确认当前写入方已停止、另存当前现场，再按安装版的恢复指南操作。云端同步状态需要另外确认。切勿将个人数据或恢复点加入发布归档。
