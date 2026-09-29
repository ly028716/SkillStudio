# 规则编辑与安全写入实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在已授权规则根内创建和安全编辑三种规则文件，并以版本冲突保护用户文件不被静默覆盖。

**Architecture:** Connector 是唯一文件系统边界。`RuleRepository` 负责路径、创建、版本校验和原子写入；HTTP 层负责会话和协议；Web 端负责草稿、创建与冲突恢复。读取、编辑、同步保持分离。

**Tech Stack:** TypeScript、Node.js 标准库、React、Vite、`tsx --test`、npm workspaces。

**Spec:** `docs/superpowers/specs/2026-09-29-rule-editing-and-safe-write-design.md`

## Global Constraints

- 仅支持 `SKILL.md`、`CLAUDE.md`、`AGENTS.md`，不新增运行时依赖。
- 文件访问必须位于已授权根中，拒绝绝对路径、`..`、设备路径和符号链接。
- 内容为 UTF-8 文本，最大 1 MiB；不自动保存，不提供强制覆盖。
- 保存以 `baseVersion` 比对；不一致返回 `409 CONFLICT`，不覆盖磁盘文件。
- 写入采用同目录临时文件加原子替换，成功后安全重读。
- 日志和错误不得回显规则正文；「已写入」不得表述为「工具已加载」。

## Review Focus

- 保存前被替换为根外符号链接的文件必须拒绝写入（Task 2）。
- 空段、`..`、设备路径和绝对路径不能创建目录（Task 2）。
- 临时写入或替换失败时旧文件可读且临时文件被清理（Task 2）。
- 两个客户端同版本保存时，第二次必须得到可恢复的 `409`（Task 3）。
- 冲突、网络失败和重新载入不得伪报已保存或丢失草稿（Task 4）。

---

## 文件结构

- `packages/contracts/src/index.ts`：写入请求、冲突和错误 DTO。
- `apps/connector/src/rules/repository.ts`：安全路径、创建、原子写入和版本校验。
- `apps/connector/src/http/server.ts`：认证写入路由与错误映射。
- `apps/web/src/api/client.ts`：创建、保存和冲突客户端。
- `apps/web/src/features/rules/RulesLibraryPage.tsx`：草稿、新建表单和冲突恢复。
- `tests/rule-repository.test.ts`：文件系统写入安全。
- `tests/connector-http.test.ts`、`tests/web-api-client.test.ts`：写入协议。
- `tests/web-rules-library.test.ts`：页面状态。
- `README.md`、`docs/README.md`、`docs/development.md`：已验证能力说明。

## 任务

### Task 1：冻结规则写入共享契约

**Files:** Modify `packages/contracts/src/index.ts`, `tests/contracts.test.ts`.

**Interfaces:** 产出 `UpdateRuleRequest`、`CreateRuleRequest`、`RuleWriteConflict` 和扩展后的 `ApiError["code"]`。

- [ ] **Step 1: 写失败的契约测试**

在 `tests/contracts.test.ts` 构造创建、更新和冲突对象；断言创建含 `rootId`、`relativeDirectory`、`format`、`content`，更新含 `content`、`baseVersion`，冲突含当前 `contentVersion` 和 `content`。

- [ ] **Step 2: 验证测试为红**

运行：`npx tsx --test tests/contracts.test.ts`

预期：FAIL，因为 DTO 与错误码尚未导出。

- [ ] **Step 3: 实现最小 DTO**

在 `packages/contracts/src/index.ts` 导出 DTO；把 `CONFLICT`、`ALREADY_EXISTS`、`PATH_OUTSIDE_ROOT`、`LIMIT_EXCEEDED`、`READ_ONLY` 加入错误码联合类型；创建格式复用 `RuleFormat`。

- [ ] **Step 4: 验证测试为绿并提交**

运行：`npx tsx --test tests/contracts.test.ts`

预期：PASS，既有契约通过。

```powershell
git add packages/contracts/src/index.ts tests/contracts.test.ts
git commit -m "feat(契约): 定义规则安全写入模型"
```

### Task 2：实现受限创建与原子写入仓库

**Files:** Modify `apps/connector/src/rules/repository.ts`, `tests/rule-repository.test.ts`.

**Interfaces:** 消费 Task 1 的 DTO；产出 `createRule(request: CreateRuleRequest): Promise<RuleDetail>` 与 `updateRule(id: string, request: UpdateRuleRequest): Promise<RuleDetail>`。

- [ ] **Step 1: 写创建规则的失败测试**

在临时授权根验证每种格式可在 `.` 和嵌套普通目录创建固定文件名、返回可经 `getRule` 读取的详情；已有目标返回 `ALREADY_EXISTS`。

- [ ] **Step 2: 验证创建测试为红**

运行：`npx tsx --test tests/rule-repository.test.ts`

预期：FAIL，因为 `createRule` 不存在。

- [ ] **Step 3: 实现安全目录与排他创建**

新增相对目录验证和逐层目录创建辅助函数；只接受 `.` 或非空普通路径段。每层 `lstat`/`realpath` 确认不是链接且在根内；目标以排他方式创建，已存在不替换。

- [ ] **Step 4: 写保存与冲突的失败测试**

验证同一 `contentVersion` 的两次更新：首次获得新指纹，第二次抛出带磁盘最新文本的 `CONFLICT`；再验证超 1 MiB 内容不修改原文件。

- [ ] **Step 5: 验证保存测试为红**

运行：`npx tsx --test tests/rule-repository.test.ts`

预期：FAIL，因为 `updateRule` 不存在。

- [ ] **Step 6: 实现版本校验与原子替换**

重新安全读取并比较 `baseVersion`；在目标同目录随机临时文件中写入后原子替换。写入/替换失败时清理临时文件并保留原文件；成功后安全重读返回详情。

- [ ] **Step 7: 增加安全回归并验证**

加入根外路径、无效路径段、符号链接、写前链接替换、模拟写入失败测试。运行：`npx tsx --test tests/rule-repository.test.ts`。预期：PASS。

- [ ] **Step 8: 提交仓库任务**

```powershell
git add apps/connector/src/rules/repository.ts tests/rule-repository.test.ts
git commit -m "feat(规则库): 安全创建并保存规则"
```

### Task 3：暴露认证写入 API 与客户端

**Files:** Modify `apps/connector/src/http/server.ts`, `apps/web/src/api/client.ts`, `tests/connector-http.test.ts`, `tests/web-api-client.test.ts`.

**Interfaces:** 消费 Task 2；产出 `ConnectorSessionClient.createRule(request)`、`updateRule(id, request)` 与 `RuleWriteConflictError`。

- [ ] **Step 1: 写失败的 HTTP 测试**

覆盖认证后 `POST /api/rules` 返回 `201`、认证后 `PUT /api/rules/:id/content` 返回详情、未授权 `401`、旧版本 `409`、错误 JSON 或未知字段 `400`。

- [ ] **Step 2: 验证 HTTP 测试为红**

运行：`npx tsx --test tests/connector-http.test.ts`

预期：FAIL，因为写入路由不存在。

- [ ] **Step 3: 实现请求校验与错误映射**

读取受限 JSON，拒绝未知字段和错误类型，复用规则会话认证；映射仓库错误为 `400`、`403`、`404`、`409` 或 `413`，错误不含正文。

- [ ] **Step 4: 写失败的客户端测试并验证**

测试编码 `POST`/`PUT`、Bearer token、`RuleDetail` 校验，以及将 `409` 映射为 `RuleWriteConflictError`。运行：`npx tsx --test tests/web-api-client.test.ts`。预期：FAIL。

- [ ] **Step 5: 实现写入客户端并验证**

实现 `RuleWriteConflictError`、`createRule`、`updateRule`。成功响应必须通过详情校验；仅 `409` 解析为冲突。

运行：`npx tsx --test tests/connector-http.test.ts tests/web-api-client.test.ts`

预期：PASS，既有只读 API 通过。

- [ ] **Step 6: 提交 API 任务**

```powershell
git add apps/connector/src/http/server.ts apps/web/src/api/client.ts tests/connector-http.test.ts tests/web-api-client.test.ts
git commit -m "feat(连接器): 提供规则安全写入 API"
```

### Task 4：交付创建与编辑界面

**Files:** Modify `apps/web/src/features/rules/RulesLibraryPage.tsx`, `apps/web/src/styles.css`, `tests/web-rules-library.test.ts`.

**Interfaces:** 消费 Task 3 的 `createRule`、`updateRule`、`RuleWriteConflictError`；产出可验证的编辑、新建和冲突恢复状态。

- [ ] **Step 1: 写失败的页面状态测试**

覆盖：无变更不可保存；保存成功替换草稿与指纹；冲突保留草稿并装载磁盘版本；重新载入替换草稿；新建请求由根、目录、格式和正文构成。

- [ ] **Step 2: 验证页面测试为红**

运行：`npx tsx --test tests/web-rules-library.test.ts`

预期：FAIL，因为编辑/创建状态辅助函数不存在。

- [ ] **Step 3: 实现草稿与冲突状态**

在详情添加「编辑」「保存」「取消编辑」和 textarea。进入编辑记录 `contentVersion`；成功后更新列表与详情；冲突、网络失败、重新载入均按规格处理草稿。

- [ ] **Step 4: 实现新建表单与预览**

添加根、相对目录、格式和初始正文表单；提交前显示固定文件名构成的目标路径。提供三格式最小模板，确认后调用 `createRule` 并选中新规则。

- [ ] **Step 5: 验证页面测试并提交**

运行：`npx tsx --test tests/web-rules-library.test.ts`

预期：PASS，文案不称保存结果为工具已加载。

```powershell
git add apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/styles.css tests/web-rules-library.test.ts
git commit -m "feat(Web): 创建并安全编辑规则"
```

### Task 5：完成验证与产品文档收敛

**Files:** Modify `README.md`, `docs/README.md`, `docs/development.md`.

**Interfaces:** 消费 Task 1–4 的已验证行为；产出当前能力、认证与安全边界说明。

- [ ] **Step 1: 运行质量门**

运行：`npm test`; `npm run typecheck`; `npm run build`; `git diff --check`。预期：全部为 `0`；失败先修复。

- [ ] **Step 2: 执行人工安全探针**

在含中文、空格和嵌套目录的临时根创建规则；外部编辑后用旧版本保存，确认冲突且文件不被覆盖；确认未授权路径和符号链接无法写入。

- [ ] **Step 3: 更新文档并提交**

README、文档索引和开发说明只声明三格式发现、阅读、创建、显式保存和冲突保护；明确同步、转换、加载验证和云端能力尚未实现，并提供 bootstrap token 启动说明。

```powershell
git add README.md docs/README.md docs/development.md
git commit -m "docs(产品): 记录规则安全编辑能力"
```

## 自检结果

- 规格中的 DTO、创建、冲突、路径边界、原子替换、Web 草稿与验收均映射到 Task 1–5。
- 创建和保存共用仓库安全边界；同步与自动保存不在范围内。
- Review Focus 的五类风险分别由 Task 2、3、4 的测试覆盖。
- 任务按契约、文件系统、HTTP、UI、发布验证顺序依赖，每项可独立测试和审查。
