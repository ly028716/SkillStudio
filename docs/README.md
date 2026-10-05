# SkillStudio 文档索引

更新日期：2026-10-05。

## 当前产品规格

1. [多工具个人规则工作台](superpowers/specs/2026-09-28-multitool-personal-rules-workbench.md)：当前 MVP 的目标用户、核心任务、工具适配器、转换与同步范围。
2. [规则编辑与安全写入设计](superpowers/specs/2026-09-29-rule-editing-and-safe-write-design.md)：创建、显式保存、冲突恢复和文件系统边界。
3. [规则安全写入实施计划](superpowers/plans/2026-09-29-rule-editing-and-safe-write.md)：契约、仓库、API、Web 与文档任务。
4. [规则格式转换与确认同步设计](superpowers/specs/2026-09-29-rule-conversion-and-confirmed-sync-design.md)：已实现的三格式转换、一次性预览、版本保护、跨 Connector 重启恢复的会话同步历史，以及可移植 Node 文件系统 API 的残余竞态与硬链接限制。
5. [规则转换与确认同步实施计划](superpowers/plans/2026-09-29-rule-conversion-and-confirmed-sync.md)：转换器、目标仓库、预览服务、HTTP 与 Web 任务。
6. [Claude Code 与 Codex 宿主规则发现设计](superpowers/specs/2026-10-03-host-specific-rule-discovery-design.md)：标准用户目录候选、显式授权及 Claude 自定义规则发现。
7. [宿主规则发现实施计划](superpowers/plans/2026-10-03-host-specific-rule-discovery.md)：候选查询、授权根范围、Claude Rules、配对界面、适配器证据与发布验证。
8. [开发说明](development.md)：Node/npm 安装、单命令本地启动、构建预览、默认未选中的用户目录候选、配对授权与规则写入边界。
9. [Docker 部署说明](deployment-docker.md)：Windows 一键初始化、Docker Desktop 部署、GHCR 镜像和本地构建回退、数据卷与重启恢复。

## 历史规格与背景

- [项目现状与关键决策](analysis.md)：早期需求分析及风险记录；产品方向已由 2026-09-28 规格更新。
- [多 Harness 产品设计](superpowers/specs/2026-09-05-skillstudio-multi-harness-design.md)：历史方向，曾以 Skill 验证和 Harness 运行为主，不是当前 MVP 规格。
- [M0 Harness 能力基线](decisions/0001-harness-capability-baseline.md)：只读环境探测的证据边界，不证明规则已加载。
- [旧路线图与 UI 规格](superpowers/plans/2026-09-05-skillstudio-roadmap.md)、[产品规格](superpowers/specs/2026-09-05-skillstudio-product.md)、[UI 规格](superpowers/specs/2026-09-05-skillstudio-ui.md)：历史参考。

## 设计素材

早期视觉概念图为历史探索，不是当前产品截图或最终视觉规范。原始设计提示词见 [prompts.md](design/prompts.md)。
