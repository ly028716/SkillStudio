# 多工具规则发现基础实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 `superpowers:subagent-driven-development`（推荐）或 `superpowers:executing-plans` 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 将只识别 `SKILL.md` 的 M1 Skill 库演进为安全发现、阅读和检索 `SKILL.md`、`CLAUDE.md`、`AGENTS.md` 的个人规则库。

**架构：** Connector 仍是唯一文件系统边界。新增纯规则格式识别器与 `RuleRepository`，把每个磁盘规则文件表示为不可变的 `RuleDocument`；旧 Skill API 在本阶段保持可用，以便前端逐步迁移。Web 端改用规则库，但不在本计划写入或同步任何用户文件。

**技术栈：** npm workspaces、TypeScript、Node.js 标准库、React、`tsx --test`；不增加运行时依赖。

---

## 范围与阶段边界

- 本计划只交付发现、检索、阅读和工具适配状态的只读基础。
- `SKILL.md`、`CLAUDE.md`、`AGENTS.md` 是首发文件名；其他工具格式不以猜测的路径进入扫描。
- 根目录授权、真实路径检查、深度/数量/单文件大小限制和不跟随符号链接沿用现有安全约束。
- 本计划不创建、编辑、保存、转换或同步规则；这些分别由“规则编辑与安全写入”和“适配器同步”后续计划交付。
- Harness 执行、模型调用及对规则效果的评分均不在范围内。

## 文件清单与职责

- 修改 `packages/contracts/src/index.ts`：定义版本化的规则格式、规则根、规则摘要/详情及规则扫描 DTO。
- 创建 `apps/connector/src/rules/formats.ts`：纯函数识别文件格式、生成展示名称和提取非破坏性摘要。
- 创建 `apps/connector/src/rules/repository.ts`：受限目录扫描、稳定规则 ID、读取时实时边界复核和搜索。
- 修改 `apps/connector/src/http/server.ts`：提供只读 `/api/rules`、`/api/rules/:id` 与根扫描响应。
- 修改 `apps/connector/src/index.ts`：创建并注入 `RuleRepository`；不改变 Harness 启动策略。
- 修改 `apps/web/src/api/client.ts`：增加运行时结构校验的规则库客户端。
- 创建 `apps/web/src/features/rules/RulesLibraryPage.tsx`：规则格式筛选、列表和只读详情。
- 修改 `apps/web/src/App.tsx`、`apps/web/src/styles.css`：将主导航切换到“规则库”，保留 Harness 页面。
- 修改 `tests/contracts.test.ts`、`tests/connector-http.test.ts`、`tests/web-api-client.test.ts`：覆盖新 API 及错误协议。
- 创建 `tests/rule-formats.test.ts`、`tests/rule-repository.test.ts`：覆盖纯格式识别与真实临时目录扫描。
- 修改 `README.md`、`docs/development.md`：仅在全部验收后把当前能力改述为多格式只读发现。

## 实施任务

### 任务 1：冻结 RuleDocument 共享契约

**文件：** 修改 `packages/contracts/src/index.ts`；修改 `tests/contracts.test.ts`。

- [ ] **步骤 1：编写失败的契约用例**

  在 `tests/contracts.test.ts` 构造一个 `RuleDetail`，断言它必须包含以下字段：

  ```ts
  format: "skill" | "claude" | "agents";
  relativePath: string;
  fileName: "SKILL.md" | "CLAUDE.md" | "AGENTS.md";
  contentVersion: string;
  toolStatus: "known_path" | "generic" | "unknown";
  ```

  再断言 `RuleScanResult` 只返回摘要，详情 API 才返回 `content`。

- [ ] **步骤 2：运行用例确认失败**

  运行：`npx tsx --test tests/contracts.test.ts`

  预期：FAIL，因 `RuleDetail`、`RuleSummary` 和 `RuleScanResult` 尚未导出。

- [ ] **步骤 3：实现最小 DTO**

  在 `packages/contracts/src/index.ts` 添加：

  ```ts
  export type RuleFormat = "skill" | "claude" | "agents";
  export type RuleToolStatus = "known_path" | "generic" | "unknown";
  export interface RuleSummary { /* schemaVersion, id, rootId, relativePath,
    fileName, format, title, summary, contentVersion, toolStatus */ }
  export interface RuleDetail extends RuleSummary { content: string; }
  export interface RuleScanResult { /* root, rules, issues */ }
  ```

  保留现有 `Skill*` DTO 和 schema 版本，避免把未迁移的客户端变成破坏性变更。

- [ ] **步骤 4：运行契约用例确认通过**

  运行：`npx tsx --test tests/contracts.test.ts`

  预期：PASS；旧 Harness 和 Skill 契约断言仍通过。

- [ ] **步骤 5：提交契约变更**

  ```powershell
  git add packages/contracts/src/index.ts tests/contracts.test.ts
  git commit -m "feat(契约): 添加多工具规则发现模型"
  ```

### 任务 2：实现不改写内容的格式识别

**文件：** 创建 `apps/connector/src/rules/formats.ts`；创建 `tests/rule-formats.test.ts`。

- [ ] **步骤 1：编写失败的格式测试**

  测试 `classifyRuleFile` 和 `summarizeRuleContent`：

  ```ts
  assert.equal(classifyRuleFile("SKILL.md"), "skill");
  assert.equal(classifyRuleFile("CLAUDE.md"), "claude");
  assert.equal(classifyRuleFile("AGENTS.md"), "agents");
  assert.equal(classifyRuleFile("rules.md"), null);
  ```

  同时覆盖 UTF-8 BOM、Skill YAML 的 `name`/`description`、无 frontmatter 的
  `CLAUDE.md` 与 `AGENTS.md`，并断言摘要生成不修改原文本。

- [ ] **步骤 2：运行测试确认失败**

  运行：`npx tsx --test tests/rule-formats.test.ts`

  预期：FAIL，模块不存在。

- [ ] **步骤 3：实现纯格式模块**

  `formats.ts` 仅根据精确文件名返回 `RuleFormat | null`；`SKILL.md` 可以读取
  已有的简单 frontmatter 标题，其他格式回退为所在目录名和正文第一条非空行。
  `toolStatus` 固定映射为 `skill → generic`、`claude → known_path`、
  `agents → generic`，不将此状态表述为“已加载”。

- [ ] **步骤 4：运行格式测试确认通过**

  运行：`npx tsx --test tests/rule-formats.test.ts`

  预期：PASS；未支持文件名不会进入规则集合。

- [ ] **步骤 5：提交格式模块**

  ```powershell
  git add apps/connector/src/rules/formats.ts tests/rule-formats.test.ts
  git commit -m "feat(规则库): 识别首批规则文件格式"
  ```

### 任务 3：以稳定 ID 扫描并安全读取规则

**文件：** 创建 `apps/connector/src/rules/repository.ts`；创建 `tests/rule-repository.test.ts`。

- [ ] **步骤 1：编写失败的仓库测试**

  在临时根创建：

  ```text
  project-a/AGENTS.md
  project-a/CLAUDE.md
  skills/example/SKILL.md
  .agents/skills/hidden/SKILL.md
  .git/private/AGENTS.md
  ```

  断言前四个被发现、`.git` 内文件不被发现；再覆盖同名文件、中文路径、符号链接、
  根外替换、文件读取后外部修改和搜索按 title/summary/relativePath 过滤。

- [ ] **步骤 2：运行仓库测试确认失败**

  运行：`npx tsx --test tests/rule-repository.test.ts`

  预期：FAIL，`RuleRepository` 尚不存在。

- [ ] **步骤 3：实现 RuleRepository**

  复制现有 `SkillRepository` 的安全边界，而不是复用其仅限 `SKILL.md` 的存储模型。
  对每个合格文件以 `canonicalRoot + relativeFilePath` 的 SHA-256 生成稳定 ID；读取
  详情时重新 `realpath`、`lstat` 和检查 `isWithinRoot`。扫描继续跳过
  `.git`、`node_modules`、链接和超过 1 MiB 的文件，但允许 `.agents` 等隐藏目录。

- [ ] **步骤 4：运行仓库测试确认通过**

  运行：`npx tsx --test tests/rule-repository.test.ts`

  预期：PASS；根外替换或链接不会借旧 ID 暴露内容。

- [ ] **步骤 5：提交只读规则仓库**

  ```powershell
  git add apps/connector/src/rules/repository.ts tests/rule-repository.test.ts
  git commit -m "feat(规则库): 安全扫描多格式规则"
  ```

### 任务 4：暴露类型化的只读规则 API

**文件：** 修改 `apps/connector/src/http/server.ts`、`apps/connector/src/index.ts`、`apps/web/src/api/client.ts`；修改 `tests/connector-http.test.ts`、`tests/web-api-client.test.ts`。

- [ ] **步骤 1：编写失败的 Connector 与客户端测试**

  覆盖以下请求和响应：

  ```text
  GET /api/rules?q=review&format=agents → RuleSummary[]
  GET /api/rules/:id                 → RuleDetail
  GET /api/rules/:id（未知 ID）      → 404 NOT_FOUND
  GET /api/rules（未配对会话）       → 401 UNAUTHORIZED
  ```

  客户端测试同时断言未知 `format`、损坏 envelope 和 401 都不会被当作可用结果。

- [ ] **步骤 2：运行 API 测试确认失败**

  运行：`npx tsx --test tests/connector-http.test.ts tests/web-api-client.test.ts`

  预期：FAIL，路由和客户端函数不存在。

- [ ] **步骤 3：实现端点和客户端**

  在 Connector 注入 `RuleRepository`；实现 `GET /api/rules` 和
  `GET /api/rules/:id`，查询参数只接受长度不超过 200 的 `q` 和三个枚举值之一的
  `format`。在 `api/client.ts` 添加 `getRules` 与 `getRule`，先校验
  `schemaVersion` 和枚举字段再返回数据。

- [ ] **步骤 4：运行 API 测试确认通过**

  运行：`npx tsx --test tests/connector-http.test.ts tests/web-api-client.test.ts`

  预期：PASS；既有 `/api/skills` 端点仍可用。

- [ ] **步骤 5：提交 API 阶段**

  ```powershell
  git add apps/connector/src/http/server.ts apps/connector/src/index.ts `
    apps/web/src/api/client.ts tests/connector-http.test.ts tests/web-api-client.test.ts
  git commit -m "feat(连接器): 提供多工具规则只读 API"
  ```

### 任务 5：交付规则库阅读界面

**文件：** 创建 `apps/web/src/features/rules/RulesLibraryPage.tsx`；修改 `apps/web/src/App.tsx`、`apps/web/src/styles.css`；创建 `tests/web-rules-library.test.ts`。

- [ ] **步骤 1：编写失败的页面状态测试**

  将格式过滤和详情选择提取到导出的纯函数，覆盖：

  ```ts
  assert.deepEqual(filterRules(rules, { format: "agents", query: "" }), [agentsRule]);
  assert.equal(ruleStatusLabel("known_path"), "已知规则位置");
  assert.equal(ruleStatusLabel("unknown"), "位置待确认");
  ```

  断言页面状态不会把 `known_path` 渲染为“已加载”或“已运行”。

- [ ] **步骤 2：运行页面测试确认失败**

  运行：`npx tsx --test tests/web-rules-library.test.ts`

  预期：FAIL，规则库页面与状态函数不存在。

- [ ] **步骤 3：实现最小界面**

  新页面显示规则格式、相对路径、标题、摘要、内容指纹前缀和工具状态；提供关键词、
  根目录与格式筛选。详情面板只读显示原文，不添加编辑或同步主按钮。将当前主导航
  文案从“Skill 库”改为“规则库”，Harness 页面保留为独立诊断入口。

- [ ] **步骤 4：运行页面测试与构建**

  运行：`npx tsx --test tests/web-rules-library.test.ts`; `npm run build`

  预期：两条命令均为 0；手动检查键盘能打开/关闭详情且筛选状态可见。

- [ ] **步骤 5：提交前端阶段**

  ```powershell
  git add apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/App.tsx `
    apps/web/src/styles.css tests/web-rules-library.test.ts
  git commit -m "feat(Web): 添加多工具规则库阅读界面"
  ```

### 任务 6：完成发布前验证与文档收敛

**文件：** 修改 `README.md`、`docs/development.md`、`docs/README.md`。

- [ ] **步骤 1：运行完整质量门**

  运行：`npm run test`; `npm run typecheck`; `npm run build`; `git diff --check`

  预期：每项退出码均为 0。任何失败都必须先修复，不能仅修改文档掩盖。

- [ ] **步骤 2：执行人工安全检查**

  用包含中文、空格和隐藏 `.agents` 目录的临时根扫描；确认支持文件可见，`.git`、
  `node_modules`、符号链接和根外替换不可读。确认未产生新文件或改写源规则。

- [ ] **步骤 3：更新已验证的产品描述**

  README 和开发说明只声明“三种规则格式的只读发现、搜索与阅读”；明确编辑、
  转换、同步和真实加载验证仍未实现。文档索引把
  `2026-09-28-multitool-personal-rules-workbench.md` 标为当前产品规格。

- [ ] **步骤 4：提交阶段成果**

  ```powershell
  git add README.md docs/README.md docs/development.md
  git commit -m "docs(产品): 记录多工具规则发现能力"
  ```

## 后续计划依赖

完成本计划后，按顺序创建两个独立计划：

1. **规则编辑与安全写入：** 为 `RuleDocument` 增加 `baseVersion`、草稿状态、
   冲突恢复与显式保存；不能复用仅面向 `SKILL.md` 的假设。
2. **适配器同步预览：** 定义 `ToolAdapter`、`SyncPreview` 和 `SyncRecord`，先支持
   一个可验证目标位置；任何写入必须先显示字段损失和文本差异，再取得用户确认。

## 规格覆盖自检

- 覆盖规格第 1、2、3.1 的发现/阅读部分以及第 4 的 `RuleDocument` 基础。
- 覆盖第 5 的“读取与同步分开表达”前半部分，并通过只读界面避免虚假同步承诺。
- 复用第 6 的根边界、链接和真实路径检查；本阶段不写入用户文件。
- 商业边界、编辑保存和同步记录被明确延后，避免在没有安全写入契约时提前实现。
