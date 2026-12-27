# 规则格式转换与确认同步实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** 为 `SKILL.md`、`CLAUDE.md` 和 `AGENTS.md` 实现保守转换预览、用户确认同步、版本保护和可核对的内存记录。

**Architecture:** 转换器是 Connector 内纯函数；`RuleRepository` 负责目标检查和唯一文件写入；`RuleSyncService` 管理绑定会话的一次性预览与同步记录；HTTP 层负责输入校验和每个根目录的授权；Web 端提供预览、差异、确认和结果状态。

**Tech Stack:** TypeScript、Node.js 标准库、React、Vite、npm workspaces、项目现有 `node:test`/`tsx` 测试栈。

**Spec:** `docs/superpowers/specs/2026-09-29-rule-conversion-and-confirmed-sync-design.md`

## Global Constraints

- 转换由本地 Connector 执行，不调用模型或网络。
- 文件操作仍只允许发生在当前配对会话明确授权的规则根目录内。
- 预览有效期为 5 分钟且只可确认一次。
- 输出 UTF-8 大小不超过现行规则上限。
- 同步记录仅保留每个配对会话最近 100 条，Connector 重启后丢失。
- 禁止强制覆盖；目标变化时拒绝写入并要求重新预览。
- 确认请求只接受 `previewId`，不接受客户端提交的任意目标正文或路径。
- 页面不得把“已写入目标文件”表达为“工具已加载”。

## Review Focus

- 不完整或不支持的 Skill frontmatter 必须阻断转换，而不是丢字段；由 Task 1 的转换用例验证。
- 检查预览不能创建目录或文件，确认才创建；由 Task 2 的缺失目录用例验证。
- 预览后目标被创建、删除或修改都必须冲突且不覆盖；由 Task 2/3 的目标版本用例验证。
- 预览必须限时、单次且绑定同一配对会话；由 Task 3 的过期、重放和跨会话用例验证。
- 越权根、路径穿越、符号链接、源目标同路径、超限输出或原子写入失败都不得改坏目标；由 Task 2/3/4 集成用例验证。

---

## 文件结构

- `packages/contracts/src/index.ts`：同步预览请求/响应、转换警告、同步记录和同步错误码。
- `apps/connector/src/rules/converters.ts`：三种规则格式的纯转换和 frontmatter 阻断/损失说明。
- `apps/connector/src/rules/repository.ts`：只读目标快照、安全目标创建/更新与索引维护。
- `apps/connector/src/sync/service.ts`：5 分钟一次性预览、会话绑定、确认编排和每会话最近 100 条记录。
- `apps/connector/src/auth/sessions.ts`：提供已验证会话身份，不暴露 bootstrap 凭据。
- `apps/connector/src/http/server.ts`：三个同步路由、输入校验、来源/目标根授权与错误映射。
- `apps/web/src/api/client.ts`：创建预览、确认同步、读取同步记录及响应校验。
- `apps/web/src/features/sync/SyncPreviewPanel.tsx`：目标选择、元数据输入、预览/差异/损失、确认和错误恢复。
- `apps/web/src/features/rules/RulesLibraryPage.tsx`：从规则详情打开同步面板并显示最近结果。
- `apps/web/src/styles.css`：差异、警告、冲突和响应式同步面板样式。
- `tests/rule-converters.test.ts`：纯转换边界。
- `tests/rule-repository.test.ts`：目标快照和安全写入边界。
- `tests/sync-service.test.ts`：预览状态机、会话绑定和记录。
- `tests/connector-http.test.ts`：认证、授权、请求校验和路由状态码。
- `tests/web-api-client.test.ts`、`tests/web-rules-library.test.ts`：客户端与页面状态。
- `README.md`、`docs/development.md`、`docs/README.md`：更新当前能力及限制。

## 任务

### Task 1：冻结转换契约并实现纯转换器

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Create: `apps/connector/src/rules/converters.ts`
- Create: `tests/rule-converters.test.ts`
- Modify: `tests/contracts.test.ts`

**Interfaces:**
- Produces `CreateSyncPreviewRequest`：`sourceRuleId`、`sourceVersion`、`targetRootId`、`targetDirectory`、`targetFormat`，以及仅目标格式为 `skill` 时使用的 `skillMetadata?: { name: string; description: string }`。
- Produces `SyncPreview`：`schemaVersion`、`previewId`、`expiresAt`、`source`（id/rootId/path/format/version/title）、`target`（rootId/directory/relativePath/absolutePath/format/state/contentVersion/currentContent）、`content`、`warnings`、`canConfirm`。
- Produces `SyncRecord`：id/time、source 与 target 元数据、`status: "created" | "updated" | "unchanged" | "conflict" | "failed"`、可选错误码/原因。
- Produces `ConversionWarning`：`kind: "host_semantics" | "unmapped_field" | "blocking"`、`message`、可选字段名。
- Produces `convertRule(sourceFormat, sourceContent, targetFormat, skillMetadata?) -> ConversionResult`；结果含目标正文、警告及可确认状态。

- [ ] **Step 1: 写转换器失败用例**

覆盖：AGENTS 与 Claude 间正文逐字保留；Skill 的单行 `name`/`description` 转成标题/说明且正文保留；其他 frontmatter 字段成为警告；instruction 转 Skill 使用用户输入元数据；frontmatter 未闭合、name/description 无法可靠解析、同一元数据缺失时阻断。

- [ ] **Step 2: 运行测试确认失败**

运行：`npx tsx --test tests/rule-converters.test.ts tests/contracts.test.ts`

预期：因 DTO 与 `convertRule` 尚未实现而失败。

- [ ] **Step 3: 实现共享 DTO 和 `convertRule`**

只接受 spec 定义的单行标量边界；不添加 YAML 或转换运行时依赖。目标元数据采用稳定的 YAML 标量序列化。

- [ ] **Step 4: 重跑定向测试**

运行：`npx tsx --test tests/rule-converters.test.ts tests/contracts.test.ts`

预期：全部通过，转换正文不被隐式改写。

- [ ] **Step 5: 提交**

```bash
git add packages/contracts/src/index.ts apps/connector/src/rules/converters.ts tests/rule-converters.test.ts tests/contracts.test.ts
git commit -m "feat(规则转换): 添加保守格式转换器"
```

### Task 2：实现不写盘预览读取与版本保护目标写入

**Files:**
- Modify: `apps/connector/src/rules/repository.ts`
- Modify: `tests/rule-repository.test.ts`

**Interfaces:**
- Produces `inspectSyncTarget(rootId, relativeDirectory, format) -> Promise<SyncTargetSnapshot>`；快照含根内相对/绝对路径、当前正文和版本（不存在时为 `null`）。该方法不创建目录或文件。
- Produces `writeSyncTarget({ rootId, relativeDirectory, format, content, expectedVersion }) -> Promise<RuleDetail>`；`expectedVersion: null` 表示只能排他新建，字符串表示只能更新匹配版本的现有文件。

- [ ] **Step 1: 写目标仓库失败用例**

覆盖：检查缺失目录后磁盘仍不存在；快照能读出现有目标；版本为 `null` 时新建；匹配版本时更新并刷新规则索引；目标被外部改动/创建/删除时冲突；拒绝越界、无效段和符号链接；输出超 1 MiB 或替换失败时旧目标保持不变。

- [ ] **Step 2: 运行测试确认失败**

运行：`npx tsx --test tests/rule-repository.test.ts`

预期：因目标快照和同步写入方法尚不存在而失败。

- [ ] **Step 3: 实现 `inspectSyncTarget` 与 `writeSyncTarget`**

快照允许目标父目录尚不存在，但逐段检查所有已存在父目录并拒绝链接；仅在确认写入方法中创建缺失目录。新增和更新共用仓库已有安全重检、同目录临时文件、原子替换及写后复核边界。

- [ ] **Step 4: 重跑仓库测试**

运行：`npx tsx --test tests/rule-repository.test.ts`

预期：现有安全写入用例与新增目标用例全部通过。

- [ ] **Step 5: 提交**

```bash
git add apps/connector/src/rules/repository.ts tests/rule-repository.test.ts
git commit -m "feat(规则同步): 安全检查并写入目标文件"
```

### Task 3：实现会话绑定的一次性预览与同步记录

**Files:**
- Create: `apps/connector/src/sync/service.ts`
- Modify: `apps/connector/src/auth/sessions.ts`
- Create: `tests/sync-service.test.ts`

**Interfaces:**
- Produces `RuleSyncService.createPreview(sessionId, request) -> Promise<SyncPreview>`。
- Produces `RuleSyncService.confirm(sessionId, previewId, isRootAuthorized) -> Promise<SyncRecord>`；`isRootAuthorized(rootId)` 同时覆盖预览源根和目标根。
- Produces `RuleSyncService.listRecords(sessionId) -> SyncRecord[]`。
- Session store produces `getSessionId(request) -> string | null`，仅对有效 Bearer 会话返回内部会话标识；不得返回 bootstrap token。

- [ ] **Step 1: 写预览服务状态机失败用例**

覆盖：5 分钟有效、过期拒绝、同一会话一次确认、重复确认拒绝、跨会话预览 ID 不可用、响应中不暴露内部会话 ID、任何一个根失去授权时确认失败、同一规范化路径被拒绝、只保留每会话最近 100 条元数据记录、记录正文中不含源/目标内容。

- [ ] **Step 2: 运行测试确认失败**

运行：`npx tsx --test tests/sync-service.test.ts`

预期：因服务和会话标识接口不存在而失败。

- [ ] **Step 3: 实现 `RuleSyncService`**

注入 `RuleRepository`、时钟和 preview ID 生成器；预览缓存绑定 sessionId 与两个 rootId，存储 5 分钟且单次消费。确认时重新读取源和目标，校验两个版本后调用 `writeSyncTarget`；冲突与失败也生成不含正文的记录。

- [ ] **Step 4: 实现并测试 `getSessionId`**

仅已授权 Bearer token 可解析到稳定但不可预测的会话 ID；无效或缺失会话返回 `null`。

- [ ] **Step 5: 重跑定向测试**

运行：`npx tsx --test tests/sync-service.test.ts`

预期：状态机、会话隔离和 100 条记录上限全部通过。

- [ ] **Step 6: 提交**

```bash
git add apps/connector/src/sync/service.ts apps/connector/src/auth/sessions.ts tests/sync-service.test.ts
git commit -m "feat(规则同步): 管理绑定会话的转换预览"
```

### Task 4：暴露同步 API 并落实根级授权

**Files:**
- Modify: `apps/connector/src/http/server.ts`
- Modify: `tests/connector-http.test.ts`

**Interfaces:**
- `POST /api/sync/previews` 接受 `CreateSyncPreviewRequest`，返回 `ApiEnvelope<SyncPreview>`。
- `POST /api/sync/previews/:id/confirm` 只接受 `{ previewId }`，返回 `ApiEnvelope<SyncRecord>`。
- `GET /api/sync/records` 返回当前会话的 `ApiEnvelope<SyncRecord[]>`。

- [ ] **Step 1: 写 HTTP 授权与协议失败用例**

覆盖：未配对会话 401；源根或目标根未授权 403；非法字段、错误格式和过大请求 400/413；同一预览跨会话确认失败；路径中的 preview ID 与请求体 ID 不一致时拒绝；确认请求附加客户端 `content` 或 `targetPath` 被拒绝；冲突返回 409 并不包含正文日志；已授权正常预览/确认/记录列表成功。

- [ ] **Step 2: 运行测试确认失败**

运行：`npx tsx --test tests/connector-http.test.ts`

预期：三个同步路由尚不存在而失败。

- [ ] **Step 3: 实现路由和请求解析**

在访问源正文前，通过 `listRules()` 定位 source root 并校验；预览时分别校验源/目标 root；确认时从服务端预览记录取得 root IDs 并重新授权。确认请求严格只允许 `previewId`。

- [ ] **Step 4: 映射冲突、过期、无效预览、授权和仓库错误**

为过期、重复/跨会话预览、转换阻断、冲突、越权路径和内部失败返回稳定错误码；错误消息和日志不得包含规则正文。

- [ ] **Step 5: 重跑 HTTP 测试**

运行：`npx tsx --test tests/connector-http.test.ts`

预期：新增认证与错误映射用例及既有 Connector 用例全部通过。

- [ ] **Step 6: 提交**

```bash
git add apps/connector/src/http/server.ts tests/connector-http.test.ts
git commit -m "feat(规则同步): 增加预览确认 API"
```

### Task 5：实现同步预览、行级差异与确认界面

**Files:**
- Modify: `apps/web/src/api/client.ts`
- Create: `apps/web/src/features/sync/SyncPreviewPanel.tsx`
- Modify: `apps/web/src/features/rules/RulesLibraryPage.tsx`
- Modify: `apps/web/src/styles.css`
- Modify: `tests/web-api-client.test.ts`
- Modify: `tests/web-rules-library.test.ts`

**Interfaces:**
- `ConnectorSessionClient.createSyncPreview(request) -> Promise<SyncPreview>`。
- `ConnectorSessionClient.confirmSync(previewId) -> Promise<SyncRecord>`。
- `ConnectorSessionClient.getSyncRecords() -> Promise<SyncRecord[]>`。
- `SyncPreviewPanel` consumes `api`、selected source `RuleDetail`、authorized roots and `onComplete(record)`。

- [ ] **Step 1: 写 Web API 客户端失败用例**

断言请求字段、Bearer token、响应契约校验；确认 API 只发送 `previewId`，冲突/过期/授权错误保留为可区分错误。

- [ ] **Step 2: 运行客户端测试确认失败**

运行：`npx tsx --test tests/web-api-client.test.ts`

预期：同步 client methods 和错误类型尚不存在而失败。

- [ ] **Step 3: 实现同步 API client**

将请求与响应校验保持在 `client.ts`；不把 preview body 或 target path 附加到确认请求。

- [ ] **Step 4: 写页面状态失败用例**

覆盖源/目标选择、Skill 元数据必填、预览只读且不触发确认、阻断项禁用确认、取消无写入、确认后显示 created/updated/unchanged、冲突要求重新预览、错误时保留表单和当前预览信息。

- [ ] **Step 5: 实现 `SyncPreviewPanel` 和详情入口**

按 spec 展示目标绝对路径、源/目标版本、新建/更新状态、映射警告、目标内容与行级差异；差异只在前端基于预览双方内容计算。确认前提供单独按钮和显式文案；成功提示限定为目标文件已写入。

- [ ] **Step 6: 重跑 Web 定向测试并构建**

运行：`npx tsx --test tests/web-api-client.test.ts tests/web-rules-library.test.ts`，再运行 `npm run build`。

预期：两组测试通过，TypeScript 与 Vite 构建成功。

- [ ] **Step 7: 提交**

```bash
git add apps/web/src/api/client.ts apps/web/src/features/sync/SyncPreviewPanel.tsx apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/styles.css tests/web-api-client.test.ts tests/web-rules-library.test.ts
git commit -m "feat(规则同步): 展示预览差异并确认写入"
```

### Task 6：展示同步记录并更新产品文档

**Files:**
- Modify: `apps/web/src/features/rules/RulesLibraryPage.tsx`
- Modify: `apps/web/src/features/sync/SyncPreviewPanel.tsx`
- Modify: `README.md`
- Modify: `docs/development.md`
- Modify: `docs/README.md`
- Modify: `tests/web-rules-library.test.ts`

- [ ] **Step 1: 写同步记录展示用例**

断言按时间显示当前会话记录中的源/目标、格式、状态和错误原因，且无规则正文；没有记录时显示空状态。

- [ ] **Step 2: 实现最近同步记录**

预览面板完成确认后刷新记录；重新进入页面时通过 `getSyncRecords()` 恢复本次 Connector 进程内的记录。展示上限由服务端 100 条决定。

- [ ] **Step 3: 更新能力和安全边界文档**

说明三格式转换、显式预览与确认、目标版本保护、会话内存记录、无强制覆盖、无宿主加载验证。

- [ ] **Step 4: 运行完整验证**

运行：`npm test`、`npm run build`、`git diff --check`。

预期：全部测试通过，构建成功，diff 无空白错误；安全用例覆盖本计划 Review Focus。

- [ ] **Step 5: 提交**

```bash
git add apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/features/sync/SyncPreviewPanel.tsx README.md docs/development.md docs/README.md tests/web-rules-library.test.ts
git commit -m "feat(规则同步): 展示同步记录并更新说明"
```
