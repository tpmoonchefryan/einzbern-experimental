# SPDX-License-Identifier: Apache-2.0
"""Shared data contract for the isolated training and measurement jobs."""
import hashlib
import json
import os

TRACKS = ('R', 'W-minutes', 'W-card')
SPLITS = ('train', 'dev', 'test')
FIELDS = ('turn_idx', 'turns_since_last_recall', 'prev_tool_error', 'error_streak',
          'already_shown_count', 'has_recall_output', 'new_min_ids_in_output')
ACTIONS = ('now', 'later', 'silent')
BASE = 'intfloat/multilingual-e5-small'
REV = '614241f622f53c4eeff9890bdc4f31cfecc418b3'


def check(condition, message):
    if not condition:
        raise ValueError(message)


def canonical(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def file_sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    check(not path.exists(), 'output already exists ' + path.name)
    # Jobs own distinct directories. Interruptions leave a non-authoritative temporary file.
    tmp = path.with_name('.' + path.name + '.partial')
    with tmp.open('w', encoding='utf-8') as f:
        f.write(canonical(data) + '\n')
        f.flush()
        os.fsync(f.fileno())
    tmp.replace(path)


def load(path):
    return json.loads(path.read_text(encoding='utf-8'))


WORDS = """修改 更新 调整 同步 清理 创建 合并 修复 整理 归档 发布 安装 部署 上线 升级 回滚 预览 版本
移除 删除 新增 支持 统一 替换 取消 冻结 保留 迁移 复核 核对 确认 允许 禁止 授权 审批 治理 主体 规则
任务 工单 记录 纪要 决定 取代 证据 策略 经验 召回 上下文 项目 范围 边界 会话 宿主 模型 实验 仓库
配置 目录 路径 入口 文件 文档 说明 设计 结构 模块 组件 样式 字体 间距 颜色 对齐 布局 列表 表格 表单
字段 按钮 菜单 图标 提示 文案 标题 交互 桌面 移动 页面 界面 展示 隐藏 导航 主题 搜索 筛选 排序
详情 编辑 导出 导入 写入 读取 存储 数据 快照 索引 缓存 向量 本地 云端 远端 命令 脚本 服务 接口 依赖
默认 强制 独立 隔离 触发 条件 运行 自动 手动 前端 后端 开发 生产 正式 稳定 测试 验收 性能 质量
用户 角色 权限 登录 认证 账户 密码 状态 功能 流程 完成 失败 成功 错误 异常 阻断 反馈 操作 处理
构建 打包 分发 下载 上传 签名 检查 验证 校验 回归 变更 交付 报告 资源 权重 训练 评估 分支 标签
对照 兼容 内存 并发 代理 协作 通知 告警 监控 日志 历史 分析 问题 修正 排查 方案 管理 信息 结果
恢复 重试 重建 快速 请求 响应 连接 匹配 计划 当前 之前 之后 阶段 输出 输入 只读 可见 要求 内容
api cli ci json yaml css ui ux git node python sqlite http linux windows macos android ios docker build
test fix update release install server client config cache auth design review merge docs deploy version
status model memory error index query data run script check validation user workflow project file""".split()
