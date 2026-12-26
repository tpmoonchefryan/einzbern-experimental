# 模型审查与首次发行

模型版本 `1.0.0` 绑定首发引擎 `5.11.2-experimental.10`。发行包为 `emx-models-v1.0.0.tar.zst`，共 388,350,770 字节。解压后 852,704,672 字节。唯一有效的文件列表和 SHA-256 见[模型清单](../runtime/models.json)。

## 权利与隐私

| 范围 | 查验结果与处理 |
|---|---|
| 冻结基座、合并后的编码器、分词器 | 使用 [E5 固定版本](https://huggingface.co/intfloat/multilingual-e5-small/raw/614241f622f53c4eeff9890bdc4f31cfecc418b3/README.md)。保留 [MIT](https://opensource.org/license/mit) 及来源，列明 ONNX 转换和适配器合并 |
| 自有训练贡献 | 权利人允许公开分发相应权重。自有的增量参数、任务头、时机模型和校准部分按 [Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) 授权。上游权利与声明继续适用 |
| 训练数据与教师 | 已确认脱敏项目历史和行为统计可用于分发训练所得权重。两位教师只提供离线监督。原始文本、教师权重和输出、实验清单及逐样本结果不进入模型包 |
| 图与数组 | 3 张 ONNX 图各含 1,304 个标准域节点和 197 个初始化张量。检查结构、明文标识、外部数据、张量类型与元数据。仅重写运行所需的数值数组。移除两组未启用的关系分类参数，拒绝 pickle |
| 词表和时机 | 250,002 项词表与冻结导出一致。R、W 使用同一分词器。T 只保留统计先验和数值权重，宿主维度屏蔽，默认跳过 |
| 残余风险 | 原训练导出的脱敏检查通过。审查不证明零记忆或差分隐私。持有权重者仍可能推断训练集成员。后续训练要重新查验数据来源、用途、可识别信息和输出行为 |

[模型卡](../distribution/models/MODEL-CARD.md)和[许可全文](../distribution/models/MODEL-LICENSES.txt)随压缩包一同交付，也以独立附件提供。权重和私有输入不进 Git 或公共 CI。

## 维护者离线验证

只使用获准的本地训练导出。先准备 Node.js 24.16.0、Python 3.11、uv、审核用 ONNX 1.24.0 与已缓存的 CPU 依赖。下面的 `EMX_RUN` 是保密的训练归档根目录。输出目录必须全新。原始研究回放另需 README 中的开发 CPU 环境。

```sh
uv run --offline --no-project --python 3.11 --with onnx==1.24.0 python -I scripts/model-audit.py "$EMX_RUN" dist/checked
node scripts/pack-models.mjs dist/checked dist/models
node eval/model-release.mjs dist/models
EMX_PREFLIGHT_MODELS="$PWD/dist/models/emx-models-v1.0.0.tar.zst" npm run release:preflight -- --out dist/prepared
```

审核脚本核验训练清单和来源，生成八个运行时文件。打包器添加两个法律和说明文件，固定 tar 顺序、时间、权限和 Zstandard 参数，再使用实际解压器逐文件复核。首次生成新候选时 `--candidate` 仅供评审新清单，不能用于发行验证。更换权重、模型卡或许可时，生成新版本、重新审查并复测两个独立输出能否逐字节重现。

离线流式演练使用本机文件响应固定的下载地址。它对照原归档的 R、W、T 输出并排查合成标识回显。完整预检还会测试真实安装器、失败不切换、模型复用、模型回切、常驻服务预热、默认关闭事件和引擎回切。日常 CI 只使用小型合成包，不能替代完整预检。

## 双仓交付

1. 依据[发行检查](release.md)验证两仓提交与授权。签名工作流的八项输入是发行记录、引擎、Skill、依赖清单、依赖包、模型清单、模型卡和许可。发行记录同时固定模型包 SHA-256。GitHub 工作流不接触私有训练导出，也不声称在 CI 中训练模型。
2. 审批通过后，下载同一运行的 `signed-inputs`。仅在首发版本的本地签名目录补入已核实的 `.tar.zst`。另存本地预检文件。保持签名工作流产生的其他文件原样。首发前分别准备引擎草稿及配套 Skill 草稿。前者初始只含签名流程构建的引擎包及其校验文件，后者为空。
3. 获准后，维护者使用 `node scripts/signing/release.mjs stage "$SIGNED_DIR" "$RUN_ID"`。程序先核对两仓全部本地文件、审批和标签。模型附件只传引擎仓。两仓草稿均须准确匹配预期清单。发布另需明确授权，使用同脚本的 `publish` 模式，发行后验证两个不可变证明。
4. 新引擎若继续使用原模型，保留清单中的首发版本。安装器直接复用已验证的本地缓存或从该固定 Release 下载。切换模型时只接受随引擎验证的清单。兼容的旧版清单放入 `runtime/compatible-models.json`。向量键包含对应文档编码器和分词器的摘要、输入模板及内容版本。更改无关模型头不会强制重算旧向量。

安装与独立回切见[常驻服务](resident.md)。
