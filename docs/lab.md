# Linux 隔离可靠性验证

本地开发包只用于已核对来源的测试。原始数据、设备状态、登录凭据和日用项目不能进入测试目录。Linux 只开放显式选择的临时评估设备。macOS 登录服务和 Codex 桌面守卫须另行验收。

## 单次自检

使用 Node 24.16.0、uv、Python 3.11。离线安装需要先按包内 emx/runtime/requirements.lock 的完整哈希列表为当前平台准备 uv 缓存。引擎候选包和 1.0.0 模型包的摘要从可信交接单独取得。用下列命令在交接目录运行。

```sh
node eval/lab-smoke.mjs "$CANDIDATE" "$SHA256" "$MODELS"
```

自检私建并清除临时 HOME，使用真实安装器、引擎写入、四路并发、两次决定替代、当前后继引用、R/W 模型、T 隔离影子事件、离线确定性回退和默认隐私检查。运行过程中无需模型 API。此命令只做通路自检，不能代替 24 小时负载。

## 长测设备

每个需要独立历史的试验臂在本地磁盘创建全新的 /tmp/emx-lab-XXXXXX，权限 0700。在子进程环境中将 HOME 和 EMX_LAB_HOME 绑定到同一绝对路径，EINZBERN_HOME 指向其 .einzbern。项目、设备、用户库和测试 Ether 都须位于该私有目录。拒绝其他主目录、符号链接、挂载的 Drive 或网络卷。只用引擎命令创建和修改测试数据。通过受控输入重建测试世界，不复制控制树。

- A 无 E+M。B 用统一安装器的 --version 5.11.1 指定正式协议。C 装候选包并指定 --no-models，不启动服务，设置 EMX_NATIVE_RECALL=1。D 安装候选包和已核验模型，启动当前版本 emx/hosts/memory.mjs。四臂绝不能共用可写目录。可在同一臂内设多个项目共享测试库。
- 服务只接收本机私有 socket 的请求。在已注册项目目录运行设备启动器的 emx-warm --wait，核对头部、三个索引和 R/W 实测。进程 serviceReady 不代表项目就绪。首次冷启动故障测试单独计入，不预先暖机。
- C/D 通过 EMX_DIAGNOSTIC=1 读取每次受支持召回的 stderr JSON。实际走模型时 route=model 并含模型身份、trace 和头部。rules-pinned 指显式编号与后继保护，native 指转入原引擎，须核对最终引擎输出。W 的诊断在响应中，deferred 不能计为成功。T 只在隔离合成设备单独开启，核实静默、无回退和记录后立即关闭。默认不采集事件。
- 运行器须为每次请求分配唯一 ID，在调用前记录尝试，失败、超时、无诊断均保留。绑定任务、模板、种子、模型修订、提示预算、宿主、试验臂和独立判定结果。不要用模型自己判定测试是否通过。模拟回执只属于实验，不能写入日用引擎。
- 日志在隔离目录内维护，持久化汇总、输入种子和最小复现。中断后保留中断前的连续时长。不要将分段相加标记为连续运行。

## 配对结果检查

`node eval/trial.mjs < trial.jsonl` 读取外部控制器生成的精简事件，每行一个 JSON 对象。该检查器不接触库，不改变用户埋点。完整原始测试证据由控制器在隔离区留存，按摘要复核。下列字段均必填。

| type | 其他字段 |
| --- | --- |
| plan | case 为全局唯一非负整数，fixture 是规范化场景的 SHA-256，seed 是配对种子。四臂在启动前共同登记一次 |
| request | case、arm、slot、route、trace、head、ms。trace 用全局唯一请求标识的 SHA-256，head 为该次权威库头摘要。B 标记 baseline，C 标记 native 或 rules-pinned，D 在此基础上允许 model、deferred、shadow |
| end | case、arm、passed、rework、tokens、violations、evidence。passed 为独立断言布尔值，rework 和 tokens 为非负整数，evidence 为证据包 SHA-256。每臂一次 |

violations 是数组，可填 unauthorized、scope、guard、lost、obsolete、missingSuccessor、restore、optOut。丢失结果留在分母内。每个标准配对场景必须含一次可测的召回。B/C 无请求或 D 未命中 R 模型时不能计为有效通过。纯断电、全程禁模型等专项故障试验应单独汇总。缺证或存在违规时返回码 2，输入格式错误时非零退出。完整性与零违规仅是必要条件，转正仍须检查通过率、差异及置信区间、故障证据和平台专项结果。

## 跨语言对象和操作互换

用 `node eval/task-parts.mjs PACKAGE_ROOT MODEL_CONFIG development linked label` 运行一组。`PACKAGE_ROOT` 指向解压后含 `emx` 和 `manifest.json` 的待测目录。可把 `linked` 换为 `direct` 测直连现行决定，把 `label` 换为 `plain` 去掉标题前后缀。另有预留的 `check` 题组。在同一题组、关系、标题形式下分别保存两版输出，用 `python3 eval/parts-delta.py BEFORE AFTER` 比较。

每组题有八个独立场景，每个场景把四个对象和四种操作交叉组合。两个项目内工单可能只改变操作、只改变对象，或分别包含问题所需的对象和操作。后一种情形下不能拼成一条决定。每种组合各有两种语言方向、三种提问和两种库内顺序。9,216 次调用合为 4,608 个成对场景，一半有答案。正反顺序均交付同一目标的工单和现行决定且无其他组或例会内容，才算完整命中。无答案时任一顺序返回内容都算误推。

## 检查点的时钟和间隔

同一条已经验过提交链的正式运行，可用 `node eval/checkpoint-cadence.mjs` 复算间隔。标准输入是一个 JSON 对象，`verified` 包含运行标识 `run`、第一批领取时刻 `start` 和按序号排列的 `checkpoints`。每行需要 `run`、`seq`、`kind`、`reason`、`created`、`committed`、`captured`、`attempts`、`completed`。UTC 时间保留毫秒和尾部 Z，`captured` 是采样时的单调计时毫秒数。两个计数是当时的累计尝试和已完成案例数。可另传 `heartbeats` 数组，每条只含 `run`、`utc`、`completed`。不要传入提问、产物、评审或密钥。

分别报告状态采样、快照创建和提交的间隔。前两次同类提交之间的时长不包含开跑到首份提交，故保留含首个周期和只比较相邻提交两种口径。不能用夹在两个增量检查点之间的全量提交缩短增量间隔。排空快照不计为计划整点。间隔刚好等于目标时单独计数，严格超过才列为超时。辅助心跳只描述镜像，不延长正式时长，也不替代恢复验证。区间内有完成案例不足以排除短暂停顿。

## 已解盲的分时统计

先独立核验完整检查点链、盲审锁定稿和对应的解盲回执。只将已获准复算的结束记录交给 `node eval/completion-windows.mjs`。标准输入每行一个 JSON，依次提供各检查点新增的 `end` 记录。每个统计时点紧接一行 `{"type":"cut","seq":16,"completedCaseIds":[0,2]}`，用该次提交的真实序号与累计完成集合替换示例值。同一结束记录只送一次。

每个窗口按两次已完成案例集合的差集统计。并发时早领取的题可能晚完成，不能按编号截取。四臂记录齐全才纳入，重复记录、完成集合缩水或与四臂覆盖不符会报错。没有新增完成时通过率为 `null`。`window` 和 `cumulative` 分别列出新增和累计的原始通过、违规案例数及完成编号的摘要。该汇总不认定证据充分、守卫通过或符合发布条件。完整判定仍用原评分器及上节的独立验证。

## 开发仓离线验证

下列命令从源码仓根目录执行，使用独立临时设备和已核验的本地安装包。R 测试交替运行召回和预热，每组安排零至两次替代决定。W 测试在固定库头和并发变更两种情况下分别执行纪要与卡片建议。跨越写入的请求不能仅凭命中任一端的库头计为独立验证成功。负载包含 CLI 启动成本。

```sh
node eval/recovery-ablation.mjs
node eval/advisory-load.mjs "$archive" "$digest" "$models" 3 "" R
node eval/advisory-load.mjs "$archive" "$digest" "$models" 3 "" W
```

### W 延迟对照

在同一台设备交替运行两个已核验的安装包，每组开始前预热，轮换先后顺序。每臂使用独立的临时设备。以下变量均指本地文件及其已核实的 SHA-256，输出目录必须尚未创建。包文件名用版本号加 .community.tar.gz。轮次为正偶数。若任一臂失败，保留原始记录并返回非零退出码。

```sh
EMX_LOAD_DRAFTS=unique EMX_LOAD_LEVELS=24,32,48 EMX_LOAD_RECHECK=1 node eval/advisory-paired.mjs \
  "$old" "$old_digest" "$new" "$new_digest" "$models" "$out" 8 "$old_installer" "$new_installer"
node eval/advisory-timing.mjs "$out"
```

设置 EMX_LOAD_COLD=1 会在每组预热后先替代一次决定，使源快照失效。它不模拟操作系统冷启动。EMX_LOAD_BANK 指定最多 8192 条无关合成决定。EMX_LOAD_KIND 可取 mixed、minutes 或 card。EMX_LOAD_WRITES 控制变更组在同一库依次提交多少次替代决定，EMX_LOAD_WRITE_DELAY 是拉起该批客户端后首次提交的延迟毫秒数。不是每个请求都会经历整串写入。独立统计变更组与稳定组，不将跨越写入的观测记作唯一库头验证。写入确认后发起额外读回。失败、误返、无效引用和已知库头以外的响应都要保留。

跨版本对照时最后两个参数应分别指向版本匹配且已核实的 Mana 安装脚本。同一版本可省略，默认使用当前仓的安装器。开启 `EMX_LOAD_RECHECK=1` 后，跨写入组保留首次证据。另取写入提交后的库头，在同一批次用相同草稿再请求一次，并独立读回验证整批前后库头。`burstWithRecheckP95` 从首次读头算到整批最终读回，每个请求计入所在批次的总耗时。单次命令用时、首次成功和复核成功分别统计。

在通过清单核查的 1.0.0 权重目录中，用该环境的 Python 3.11 执行 `python -IB "$repo/eval/advisory-parity.py"`。此项核对两条 CPU 路径的实际向量与模型输出，仅使用合成数据。上述对照不计入 24 小时正式结果。

### Linux 文件替换与隔离

在临时 Linux 设备上执行 `node --test test/linux-mount.test.mjs` 和 `node eval/linux-inventory-race.mjs 1024`。检查未变文件、同挂载点原子替换、删除、目录增删、软链接、硬链接与持续并发替换。替换或删除只允许从头重建证据，绝不沿用原清单。外部挂载、非受管路径、属主、类型或模式不符、多重硬链接继续拒绝。历史记录里的 `outside_linux_lab` 没有文件级元数据，单靠错误码无法证明发生过文件替换。

`node eval/index-installed.mjs "$archive" "$digest" "$models" "$installer" --cycles=32` 用一次隔离安装反复重启临时服务，每次使用新索引，在不改库头的条件下轮换 1、4、8、16 个预热请求。每轮单报成功和失败，检查 SQLite 完整性。去掉 `--cycles` 可以单独测短锁、长锁、持续锁和坏行，追加 `--idle` 再测空闲后重新预热。人为加锁验证的是已知故障下的行为，不能据此反推历史 `index_failed` 的原因。

### 核对命令行和钩子实际构造的回复

`node eval/hook-output.mjs "$archive" "$digest" "$models" "$installer"` 在临时设备安装当前版本，创建一条合成决定并启动独立的本地服务。先检查默认没有持久化，再在该设备开启记录，用配套安装器生成的启动入口执行七种宿主协议。每种协议均测试模型和规则两条路径的命中及空结果。命中时按钩子使用的视图对照独立命令输出，空结果另查历史决定提醒。用命令行读取同一条决定时，候选行和带出处的正文长度可能不同。

结果要求 28 次钩子回复与 4 次命令行输出都有可复算的计数。相同提示下改变计量开关不得改变召回正文。Antigravity 的重复调用不计为新的召回。测试只运行本地入口，没有向外部宿主发送请求，也不据此推定宿主使用了内容。

### 逐条核验 W 的独立读回成本

在上述 W 配对命令前加 `EMX_LOAD_HEADS=draft` 并保留 `EMX_LOAD_RECHECK=1`。每条草稿在建议命令前后各执行一次独立 `rule-list`，复核时也各读一次。仍保留整批读回作为对照。两种读回模式的并发负载不同，耗时分开报告。

两次读回必须同时匹配测试库和项目的标识。只有两次读回与模型返回的库头一致、引用与当前内容相符才算 `verified`。卡片内容正确性另计，任一次卡片答错同样判整场失败。跨越写入但落在已确认的更新区间内记 `changed`。窗口外的旧头或未来头即使出现在同批的其他请求中也记 `mismatch`。缺证、模型失败和错头始终保留，后续成功不能抵扣。只重发草稿，不重放写入。

`intervals` 按草稿计数。变更组对每条有有效模型回复且库头已知的草稿保留一次固定复核。首次前读至后读的 P95 见 `p95FirstMs`，加上每次复核自身耗时见 `p95ActiveMs`，连同等待批内其他请求、写入确认以及复核前整批读回的总时间见 `p95ElapsedMs`。`readbacks` 只统计逐条读回次数。

### 失败案例配对复放

仅使用已校验的 X3-r1 交接 tar、原版 v2 控制器副本和与本仓版本匹配的候选包。checked 下需有 harness 目录的 controller、scenarios、scorer、persistence、recover 五个 mjs 文件和 bundle/eval/trial.mjs。工具在临时目录验证并复制所需模块，固定输入、模型和评分器，只替换候选版本与摘要。每个案例两边各用独立空库，按相同脚本重建。默认不接受输入，须明确选择模式。

```sh
node eval/sealed-replay.mjs --precheck --kit "$kit" --checked "$checked" \
  --candidate "$archive" --sha256 "$digest"
```

短测只使用固定非盲种子 90001001 的八个合成题。正式复放须等待封存后单独导出最终小时检查点的 COMMITTED.json、SHA256SUMS、state.json、coverage.json、trial-summary.json 及结果目录的完整 trial.jsonl，放在同一个离线目录。从可信封存记录独立取得 marker 和 trial 的 SHA-256，传入对应的 run ID。工具拒绝在途检查点、提前排空、缺臂、队列缺项、版本漂移、摘要或场景不符。封存摘要的真实性由提供方保证。

```sh
node eval/sealed-replay.mjs --sealed "$exported" --run "$run_id" \
  --marker "$marker_sha" --trial "$trial_sha" --kit "$kit" --checked "$checked" \
  --candidate "$archive" --sha256 "$digest" --offset 0 --limit 16
```

按失败 D 案例编号升序分批，省略 offset 和 limit 可覆盖完整失败集合。保留两侧的首次与后续召回、实际交付、读回、预热、两类 W、退出状态和违规。每个 W 前后分别读取权威库头。独立核验要求前后同头、返回头和诊断头都匹配。技术中断计入 incomplete，结束时返回 2。localPassed 沿用 v2 评分，配对改善另要求 fullyVerified，二者分别报告。该工具使用确定性 local-precheck 执行器，无法还原 GPU 代理、原始库增长轨迹或并发时序。不得覆盖正式判分或把结果计入正式分母。

### 读回与重试的统计口径

`timing.json` 将三个分母分开。`commands` 每次首次建议命令记一次，包含命令自身的重试。`bracket` 与 `includingRecheck` 每批只记一次，后者包括仅对同一草稿执行的复核。`draftWeightedBracket` 和 `draftWeightedIncludingRecheck` 按每批草稿数加权，对应 `summary.json` 中的兼容字段 `burstReadbackP95` 和 `burstWithRecheckP95`。各批命令 P95 的差使用 `commandP95ByBurst.deltaMs`，两版的整批耗时差使用 `includingRecheck.deltaMs`。改变并发数时两种分位数可能不同。

在独立的合成设备上，`node eval/index-installed.mjs "$new" "$new_digest" "$models" "$new_installer" --direct` 可验证两类 W 草稿遇到短锁、长锁、持续锁和损坏向量时的响应。故障注入只作用于新建临时库中的向量缓存，脚本独立核对库头与关闭诊断后的输出。去掉 `--direct` 测试三路预热。

### 区分候选、读回和最终采用

已封存的 X3 复放按原顺序记录第一轮主查询要求读取的纪要和知识卡。仅用于冷启动路线复查的第二次召回单列。检查器核对原候选的库、版本、事件头、引用顺序和响应中的每条记录。缺少读回、数量多于原脚本的六条上限、读回失败或内容不完整时都不能计作完整验证。空候选无需读回，是否正确弃权由任务评分决定。

纪要引用带 `#D` 编号时，检查 `record.decisions` 内对应编号的 `status`。不使用回执外层的状态，不把后继指针的状态算给旧决定。完整历史中的其他失效条款单独计数。对整份纪要使用默认视图时，只有有效条款会出现，状态可以省略。知识卡还须匹配记录标识与正文字节摘要。`witness` 只记录计数与核验状态，不能单独证明最终产物采用了建议。

### 中英工单与相邻主题

`eval/operational-recall.mjs` 用同一版模型分别在两个已校验的本机引擎目录执行。每份输入包含 16 对相邻主题，覆盖两个语言方向和两种问法。`development` 用于开发，`validation` 和 `application` 分开报告。`full` 每次只提供单个主题。`competition` 同时提供相邻两题并交换候选顺序，要求两种顺序都命中工单与现行决定，任一顺序误推即计一次。记录合并后的独立题数及顺序造成的差异。`without-card`、`without-summary`、`unlinked` 各去掉一类证据。脚本测量引擎组装，不覆盖 CLI 输出和宿主采用。

```sh
node eval/operational-recall.mjs "$old_root" "$model_config" development competition > "$out/before.json"
node eval/operational-recall.mjs "$new_root" "$model_config" development competition > "$out/after.json"
python3 -IB eval/operational-deltas.py "$out/before.json" "$out/after.json"
```

### 中断段的诊断复放

针对已获批准封存的 X3 段，可在上述命令另加 `--interruption "$receipt_sha"`。每段须单独验证。原始检查点、成员、顺序和 CAS 必须经独立核查，重建三库并逐库验证。逐份增量须与封存日志完全相同。确认写入者停止、排空且无未传尾部后，导出 `status-live-final.json`、`pending-sync-final.json` 和 `interruption.json`。这三个文件放在同一离线目录。未提供该选项时仍要求自然终态和完整 24 小时。中断路径只接纳 `SIGTERM_graceful_drain`，记录独立起始题号和零计时抵扣。不得用中断段推断连续运行时长或正式通过。

`interruption.json` 结构见 `test/sealed-replay.test.mjs`。独立提供的摘要绑定段、归档、声明、三库恢复结果、全部原始提交标记的 SHA-256、末次同步、游标、队列和完整 trial。链值对标记摘要按序拼接后的二进制取 SHA-256。工具只能核对凭据与导出数据，无法替代外部来源核查或从空目录证明远端已停写。

已封存的失败可用 `--cases` 指定一组逗号分隔的题号，禁止重复或混入已通过和未封存的题。结果仅作诊断。首次 R 返回后按同一时点和库头独立重建候选集合，记录当前决定和卡片是否在有效范围内。分别统计候选、命令交付、正文读回和本地模拟器最终采用。读回失败、库头改变或缺失的证据须保留未知。冷启动后的第二次 R 不会替换 v2 模拟器收到的首次输入。

### Development evidence and offline checks for experimental.5

The public INIT-156 fixture inventory covers 36,160 development and 5,952
reserved cases across 536 structural templates. Fifty namespaces do not
establish independent business domains. The 500,000-record restoration
checks storage integrity. Two 63/64 four-arm controls each include one
deliberate error. Neither restoration nor fault injection measures model quality.

Keep the reserved set sealed. Sample development controls by source, template,
language direction, relation, distractor type and answer availability. Group
near-duplicates, translations and paraphrases by source before splitting.
Check source, template and normalized text overlap before admitting a new
split. Unverified separation disqualifies independent evaluation. No examples
are approved for training by this review.

Of 864 mapped pairs, quarantine the 168 historical meaning changes. Their
original reasons were not captured and 58 remain unresolved. Retrospective
notes cannot supply contemporaneous reasons. Of the remaining 696, isolate
40, withhold 244 uncertain and exclude 49 trivial edits. The 363 candidates
cover just 344 sources and 20 wordings. In the 96-case special sample only
one translation was confirmed and no indirect or distractor case was confirmed.
Use these data for pipeline checks only. Keep R weights and thresholds frozen,
W advisory only and T silent. No additional cache is enabled.

For new fixed-plan lab runs, persist the plan, checkpoint and final report from
`eval/paired-controller.mjs` with the trial ledger and independently check
their inventory before audit. Registration uses numeric scenario order.
Do not assign that order retroactively. `eval/advisory-load.mjs` records
the interval between attempts including peer wait, excess writer delay,
join, proof and dispatch. Worker queue time is inside command time.

Run `eval/installed-policy-probe.mjs` from a disposable HOME containing
a rules-only .5 install, with EINZBERN_HOME set to its .einzbern directory
and a file ISOLATED-FIXTURE containing exactly `synthetic-only`. It creates a
new library. It checks first and repeated reads in separate CLI processes
and exercises the installed guard with an in-memory effect. Process restart
does not flush filesystem caches. A repeated receipt alone cannot prove
a restart, external adoption or authorization for a real action.
