# 双仓分发与首次发行检查

Einzbern Experimental 是唯一源码仓，Mana Orchestrate Experimental 是生成的分发仓。首次公开预发行版本为 `6.0.0-experimental.1`。这份文档记录准备和验证操作。公开提交不会创建标签、签名、GitHub Release 或更改用户设备。

## 生成与验证

在干净的引擎提交中执行。Node.js 24.16.0、Git、Corepack 及 pnpm 11.3.0 用于构建。首次启动按 [upstream.json](../upstream.json) 获取两个 5.11.1 来源并校验提交。已固定版本的 pnpm 可设 `EMX_PINNED_PNPM=1`。

```sh
npm run bootstrap
npm run verify
npm test
npm run release:preflight -- --out dist/candidate
npm run helper:render -- dist/helper
npm run helper:verify -- dist/helper
```

输出目录应为空。渲染从 Git 提交读取 Skill、许可、文档模板和 CI。分发仓的 `.github/engine-source.json` 写入引擎仓、40 位提交和精确版本。验证器比较完整文件集合、文件字节、脚本语法和 Skill JSON 归档摘要。更新时在空目录重新生成，将审核过的文件同步至分发工作树，提交前用同一引擎提交验证该工作树。不要手改生成文件。

预检从打好的引擎包逐项核对唯一受管 Skill 与独立 Skill 归档，并核对包内模型清单。结果见 `preflight.json` 的 `companion.files` 和 `companion.packagedModelManifestSha256`。随后在临时 HOME 内使用真实安装器，验证同输入两次打包一致、默认不记录事件、版本不符或签名无效时拒绝安装、已有常驻服务时拒绝覆盖、规则回放以及切回 5.11.1。离线演练仅使用本次从锁定源码构建的本地社区包及独立摘要。不得把验签失败的下载改名重试。候选归档和 `preflight.json` 在 Git 之外保存。

跨平台比对时，请同时核对 `preflight.json` 中的 `engine.sha256`、`engine.installTreeDigest` 和 `skill.sha256`。引擎沿用正式版的确定性 ustar 与 gzip 格式。打包器固定时间和系统标记，公开归档不编入本机动态库。固定上游提交的构建树和安装树摘要记录在 `upstream.json`。

## 发行边界

| 阶段 | 证据 |
|---|---|
| 双仓主分支 | 引擎 CI 和分发仓 Linux、Windows 校验通过。来源提交与引擎 HEAD 一致 |
| 版本 | 引擎与 Skill 使用同一预发行版本，分发材料固定同一对提交 |
| 标签 | 单独获准后在两仓分别创建相同版本的附注标签。受保护的版本标签禁止移动或删除 |
| 签名 | 仅从受保护的引擎 main 手动触发 official-signing。以冻结依赖重建，核对两个标签的对象、仓库 ID 和提交，签署八项输入，并检查来源证明 |
| 交付 | 仅在指定维护者审批及获得发布授权后，从签名结果准备两仓预发行草稿，核对完整资产表，再分别发布并验证不可变发行证明 |

手动工作流不发布 Release。签名、审批与发布各自有独立的判据。正式版仓库和实验版使用不同的仓库身份及下载来源。安装器只接受匹配版本，并对所有远端发行物检查签名。签名的发行记录绑定外部模型包摘要。模型清单、许可和模型卡也分别作为签名输入。发行前须完成[模型审查和完整安装演练](models.md)。

## 发布前排查

- 对公开提交和归档检查真实记忆引用、设备路径、私有配置、凭据、权重、事件、回执和恢复点。上游代码及第三方组件保留来源与许可证。
- 复核 [隐私开关](guard-privacy.md) 和 [回切步骤](resident.md)。用隔离设备复测签名发行包。未取得签名和真实回执时保留待验状态。
- 支持范围以实际验证结果为准。分发仓在 Windows 上通过生成校验，含义仅限于文件和脚本验证。常驻服务使用 macOS launchd。
