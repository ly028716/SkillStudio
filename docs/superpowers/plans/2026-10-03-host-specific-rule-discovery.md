# Claude Code 与 Codex 宿主规则发现实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use `superpowers:subagent-driven-development` or `superpowers:executing-plans` to implement this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在保持显式根目录授权的前提下，发现 Claude Code 与 Codex 标准用户目录，并读取、编辑 Claude 自定义 Rules Markdown。

**Architecture:** Connector 以 bootstrap token 返回标准目录候选；用户勾选后提交候选 ID，由 Connector 解析真实路径并将受限发现配置绑定到授权根。RuleRepository 根据授权根配置与相对路径识别 Claude Rules，并沿用现有安全读取和版本保护；Web 配对页保留手动项目根输入并展示默认未选中的候选项。

**Tech Stack:** Node.js 25、npm workspaces、TypeScript、React、Node.js 文件系统 API、`tsx --test`。

**Spec:** `docs/superpowers/specs/2026-10-03-host-specific-rule-discovery-design.md`

## Global Constraints

- 只扫描用户明确提交给 bootstrap 的授权根目录；路径建议本身不得授予读取权限。
- bootstrap token 有效期为 60 秒且只能成功使用一次；候选查询不得预留或消费 token。
- Claude Rules 只识别项目根 `.claude/rules/<name>.md` 与 Claude 用户配置根 `rules/<name>.md` 的直接子文件。
- Codex 用户配置根只发现根目录 `AGENTS.md`；Agent Skills 用户根只发现 `skills/**/SKILL.md`。
- 候选列表不得读取文件内容；最终注册时重新检查目录、真实路径和既有路径边界。
- 任意命名 Claude Rules 只增加源文件读取/编辑支持；创建与同步目标仍使用固定 `CLAUDE.md`、`AGENTS.md`、`SKILL.md`。
- 不新增运行时依赖，不启动或验证 Claude Code、Codex 宿主。

## Review Focus

- 候选根或文件在查询和 bootstrap 之间消失、变为链接或不可读；测试最终注册失败且没有部分授权。
- 用户错误、过期或已消费 bootstrap token 请求候选目录；测试拒绝请求且有效查询不消耗 token。
- 普通 Markdown、嵌套 rules Markdown 或其它 profile 下的路径看似受支持；测试只接受规定根类型与直接子路径。
- 自定义 Claude Rule 在扫描后移动或改名；测试详情和保存按旧 ID 失败关闭。
- 项目根与用户候选根重复或嵌套；测试精确重复只注册一次、嵌套根返回可理解错误且整体回滚。

---

## 文件清单与职责

- 修改 `packages/contracts/src/index.ts`：定义版本化的候选 DTO、候选 ID 和通用 `RuleSummary.fileName`。
- 创建 `apps/connector/src/rules/root-suggestions.ts`：纯路径候选生成与只检查目录可用性的服务。
- 修改 `apps/connector/src/rules/repository.ts`、`apps/connector/src/rules/formats.ts`：保存内部根发现配置，按配置和相对路径分类；自定义规则仍走现有读取与写入安全边界。
- 修改 `apps/connector/src/http/server.ts`：增加受 bootstrap token 保护的候选查询端点，并扩展原子根注册请求。
- 修改 `apps/web/src/api/client.ts`：验证候选响应、调用候选查询并提交勾选的候选 ID。
- 修改 `apps/web/src/features/rules/RulesLibraryPage.tsx`、`apps/web/src/styles.css`：展示未默认勾选的路径建议并保留手动项目根输入。
- 修改 `apps/connector/src/adapters/registry.ts`、`README.md`、`docs/development.md`、`docs/README.md`：同步已支持位置与授权边界。
- 修改现有规则、Connector 和 Web 测试；创建 `tests/root-suggestions.test.ts`。

### Task 1: 定义候选 DTO 并实现标准路径候选

**Files:**
- Modify: `packages/contracts/src/index.ts`
- Create: `apps/connector/src/rules/root-suggestions.ts`
- Create: `tests/root-suggestions.test.ts`
- Modify: `tests/contracts.test.ts`

**Interfaces:**
- `RootSuggestionId = "claude-config" | "codex-config" | "agent-skills"`。
- `RuleRootSuggestion` 包含 `schemaVersion`、`id`、`host: "claude-code" | "codex"`、`path`、`purpose`、`available: boolean`。
- `RuleRootSuggestionPath = Pick<RuleRootSuggestion, "id" | "host" | "path" | "purpose">`。
- `resolveRootSuggestionPaths(homeDirectory: string, claudeConfigDirectory?: string): Array<Omit<RuleRootSuggestion, "schemaVersion" | "available">>`。
- `inspectRootSuggestions(candidates: RuleRootSuggestionPath[], isDirectory?: (path: string) => Promise<boolean>): Promise<RuleRootSuggestion[]>`；默认以 `lstat` 检查候选根是目录且不是符号链接，测试可注入检查函数。

- [ ] **Step 1: 为路径映射与目录状态写失败测试**

添加 `test_resolves_default_and_override_host_roots`、`test_marks_only_real_directories_available`、`test_candidate_inspection_does_not_enumerate_roots`。断言默认 Claude 路径 `<home>/.claude`、`CLAUDE_CONFIG_DIR` 覆盖路径、Codex `.codex`、Skills `.agents` 的 ID、host 与用途准确；相对的非空 override 使用 `path.resolve` 相对 Connector 当前工作目录解析，`available` 反映目录状态，symlink 根不可用，注入检查器只收到三个候选根路径。

- [ ] **Step 2: 运行候选服务测试确认失败**

运行：`npx tsx --test tests/root-suggestions.test.ts`

预期：FAIL，因为 DTO 与候选函数尚未实现。

- [ ] **Step 3: 实现 DTO 与候选服务**

新增精确的三个候选 ID。`resolveRootSuggestionPaths` 使用 `node:path.join` 组合平台默认路径；空字符串或纯空白 `CLAUDE_CONFIG_DIR` 回退到 `<home>/.claude`，其它值先去首尾空格再用 `path.resolve` 转为绝对路径。`inspectRootSuggestions` 对每项只做根目录类型/链接检查，不读取或枚举其内容。

- [ ] **Step 4: 运行候选与契约测试**

运行：`npx tsx --test tests/root-suggestions.test.ts tests/contracts.test.ts`

预期：全部 PASS，DTO 只接受规定 ID、宿主和 available 字段。

- [ ] **Step 5: 提交候选模型**

```powershell
git add packages/contracts/src/index.ts apps/connector/src/rules/root-suggestions.ts tests/root-suggestions.test.ts tests/contracts.test.ts
git commit -m "feat(规则发现): 描述宿主用户目录候选"
```

### Task 2: 按授权根发现配置识别 Claude Rules

**Files:**
- Modify: `apps/connector/src/rules/formats.ts`
- Modify: `apps/connector/src/rules/repository.ts`
- Modify: `packages/contracts/src/index.ts`
- Modify: `apps/web/src/api/client.ts`
- Modify: `tests/rule-formats.test.ts`
- Modify: `tests/rule-repository.test.ts`
- Modify: `tests/web-api-client.test.ts`

**Interfaces:**
- `RuleRootDiscoveryProfile = "project" | "claude-user" | "codex-user" | "agent-skills-user"` 在 `formats.ts` 导出，由 repository 导入；不得加入公开 `RuleRoot` 响应。
- `RuleRepository.addRoot(inputPath: string, discoveryProfile?: RuleRootDiscoveryProfile)`；缺省为 `"project"`。
- `classifyRuleFile(fileName: string, relativePath: string, profile: RuleRootDiscoveryProfile): RuleFormat | null`。
- `RuleSummary.fileName` 与 `RuleDetail.fileName` 为 `string`，Web 客户端仍要求非空字符串。

- [ ] **Step 1: 增加受限路径分类测试**

在 `tests/rule-formats.test.ts` 添加 `test_classifies_claude_rules_only_at_supported_profile_paths`、`test_standard_rule_filenames_keep_existing_classification`。断言 `.claude/rules/security.md`（项目根）、`rules/security.md`（Claude 用户根）、各 profile 对应的标准文件和 `.MD` 扩展名；`docs/security.md`、`.claude/other.md`、`rules/nested/security.md` 与其它 profile 路径返回 `null`。`.claude/rules` 内的路径语义优先于 `SKILL.md`/`AGENTS.md` basename；其它位置保留既有精确文件名分类。在 `tests/rule-repository.test.ts` 添加 `test_scans_only_paths_allowed_by_each_root_profile`、`test_custom_claude_rule_detail_and_update_revalidate_location`，断言无关子目录不遍历，移出 rules 目录的旧 ID 无法读取或保存。

- [ ] **Step 2: 运行格式测试确认失败**

运行：`npx tsx --test tests/rule-formats.test.ts`

预期：新增路径/profile 参数用例因分类器签名及逻辑尚未实现而失败。

- [ ] **Step 3: 保存根 profile 并筛选扫描位置**

在 `RootState` 保存 `discoveryProfile`。项目 profile 保持现有三个精确文件名扫描并额外识别 `.claude/rules/*.md`；Claude 用户 profile 只索引根 `CLAUDE.md`、`rules/*.md` 与 `skills/**/SKILL.md`；Codex profile 只索引根 `AGENTS.md`；Agent Skills profile 只索引 `skills/**/SKILL.md`。非目标目录不应被 profile walker 遍历。

- [ ] **Step 4: 让详情和编辑重读重新验证分类**

`getRule` 与 `updateRule` 必须用存储的根 profile、根相对路径和实际文件名再次分类；分类不再匹配时返回 `NOT_FOUND` 且不读/写文件。自定义 Claude 文件保留磁盘 basename，并继续使用已有 `baseVersion` 冲突逻辑。

- [ ] **Step 5: 放宽摘要文件名运行时校验**

更新 contracts 和 Web API 运行时验证，只将 `fileName` 从固定三项放宽为非空字符串；不更改 `RuleFormat`、创建表单格式枚举或同步目标命名逻辑。

- [ ] **Step 6: 验证 Repository 与 Web API**

运行：`npx tsx --test tests/rule-formats.test.ts tests/rule-repository.test.ts tests/web-api-client.test.ts`

预期：路径分类、任意文件名展示和现有三个规则格式契约全部 PASS。

- [ ] **Step 7: 提交扫描器支持**

```powershell
git add apps/connector/src/rules/formats.ts apps/connector/src/rules/repository.ts packages/contracts/src/index.ts apps/web/src/api/client.ts tests/rule-formats.test.ts tests/rule-repository.test.ts tests/web-api-client.test.ts
git commit -m "feat(规则发现): 索引 Claude 自定义 Rules"
```

### Task 3: 增加候选查询并将选中根原子加入授权

**Files:**
- Modify: `apps/connector/src/http/server.ts`
- Modify: `apps/connector/src/auth/sessions.ts`（仅在 token 查询 seam 不足时）
- Modify: `tests/connector-http.test.ts`

**Interfaces:**
- `POST /api/root-suggestions`：无请求体；要求 `Authorization: Bearer <bootstrapToken>`；返回 `ApiEnvelope<RuleRootSuggestion[]>`。
- `/api/bootstrap` 请求：`{ roots: string[]; suggestionIds?: RootSuggestionId[] }`。
- `addBootstrapRoots(rules, roots, suggestionIds, suggestions)`：验证候选 ID 后，将手动根以 `project` profile、候选根以绑定 profile 加入；任一失败都回滚本请求已添加根。先注册候选根，再注册手动根；按 realpath 规范化路径去重，使所选候选 profile 优先。

- [ ] **Step 1: 写 HTTP 候选鉴权与 bootstrap 测试**

在 `tests/connector-http.test.ts` 添加 `test_root_suggestions_require_unused_bootstrap_token`、`test_root_suggestion_lookup_does_not_consume_token`、`test_bootstrap_registers_only_selected_suggestion_ids`、`test_bootstrap_rejects_unknown_or_duplicate_suggestion_ids_atomically`、`test_bootstrap_rolls_back_when_suggestion_root_disappears`。断言错误/过期/已用 token 返回 401；有效查询后仍可 bootstrap；选中 ID 只注册其服务器路径与 profile；非法 ID 或候选根失效不留下任何部分授权。

- [ ] **Step 2: 运行 HTTP 测试确认新行为失败**

运行：`npx tsx --test tests/connector-http.test.ts`

预期：新路由与候选 bootstrap 字段相关用例失败；现有 bootstrap 用例继续保留。

- [ ] **Step 3: 实现受 bootstrap token 保护的查询路由**

在 server 创建时解析一次候选路径；`POST /api/root-suggestions` 先调用 `sessions.canBootstrap(request)`，失败返回 401，通过后只检查候选根状态并返回版本化 DTO。此路由不调用 `reserveBootstrap`。

- [ ] **Step 4: 扩展 bootstrap 请求解析与原子注册**

严格校验 `roots` 和可选 `suggestionIds`，禁止未知字段；两者合计为空时拒绝配对。Connector 只按候选 ID 映射服务器持有的标准路径/profile；在添加目录前校验 ID，按 realpath 去重；重复路径只注册一次，候选 profile 优先。沿用已有 rollback 逻辑处理不可用、重复/嵌套根。

- [ ] **Step 5: 返回可显示的根重叠错误**

当 `RuleRepository` 因根路径相同或包含关系拒绝注册时，bootstrap 返回稳定 `INVALID_REQUEST` 与中文说明“授权目录重复或相互包含，请选择父目录或子目录中的一个”；响应不得回显 token 或文件内容。其它失败维持通用配对错误。

- [ ] **Step 6: 运行 Connector HTTP 测试**

运行：`npx tsx --test tests/connector-http.test.ts tests/root-suggestions.test.ts`

预期：候选鉴权、token 非消耗性、显式授权和部分失败回滚用例 PASS。

- [ ] **Step 7: 提交 Connector 协议**

```powershell
git add apps/connector/src/http/server.ts apps/connector/src/auth/sessions.ts tests/connector-http.test.ts
git commit -m "feat(连接器): 让用户授权标准宿主目录"
```

### Task 4: 在 Web 配对流程显示并提交路径建议

**Files:**
- Modify: `apps/web/src/api/client.ts`
- Modify: `apps/web/src/features/rules/RulesLibraryPage.tsx`
- Modify: `apps/web/src/styles.css`
- Modify: `tests/web-api-client.test.ts`
- Modify: `tests/web-rules-library.test.ts`

**Interfaces:**
- `ConnectorSessionClient.getRootSuggestions(bootstrapToken: string): Promise<RuleRootSuggestion[]>`。
- `ConnectorSessionClient.bootstrap(bootstrapToken: string, roots: string[], suggestionIds?: RootSuggestionId[]): Promise<RuleRoot[]>`。
- `pairAndLoadRules(api, bootstrapToken, roots, suggestionIds?)`；候选 ID 只包含用户勾选项。

- [ ] **Step 1: 写客户端 payload 与配对面板测试**

在 `tests/web-api-client.test.ts` 添加 `test_root_suggestions_send_bootstrap_token_and_validate_response`、`test_bootstrap_sends_selected_suggestion_ids`，断言候选查询只用 Bearer token、响应 DTO 校验以及 bootstrap 将 `roots` 和 `suggestionIds` 原样提交。在 `tests/web-rules-library.test.ts` 添加 `test_pairing_root_suggestions_start_unselected`、`test_pairing_registers_only_selected_roots`、`test_pairing_surfaces_overlapping_root_error`，断言三个候选默认未勾选、缺失项不可选、只有勾选项进入请求、手动 roots 仍合并传入、仅勾选候选可配对且路径重叠错误可见。

- [ ] **Step 2: 运行 Web 测试确认失败**

运行：`npx tsx --test tests/web-api-client.test.ts tests/web-rules-library.test.ts`

预期：候选客户端方法与面板行为用例失败，原配对行为测试仍保留。

- [ ] **Step 3: 实现客户端候选 DTO 校验**

添加 `getRootSuggestions`，带 `Authorization` header；只接受契约版本正确、候选 ID/host/status 合法且字段类型正确的响应。`bootstrap` 保留旧的两参数用法并支持第三个可选候选 ID 数组。

- [ ] **Step 4: 实现默认未选中的建议 UI**

保留现有手动目录文本框；增加查询按钮、宿主名称、标准路径、用途、目录不可用状态和 checkbox。查询前必须有非空 bootstrap token；查询失败显示可重试错误。勾选项和手动目录分开管理，提交时交由 Connector 按 canonical path 去重。

- [ ] **Step 5: 处理仅候选配对与根重叠错误**

只要手动路径或候选选择至少一项且 token 非空即可提交。空集合时禁用提交。将 Connector 返回的重叠错误展示在配对面板，不丢失用户已经勾选的候选或手动输入。

- [ ] **Step 6: 运行 Web API 和页面测试**

运行：`npx tsx --test tests/web-api-client.test.ts tests/web-rules-library.test.ts`

预期：候选查询、默认授权空态、手动输入兼容和错误恢复用例 PASS。

- [ ] **Step 7: 提交配对界面**

```powershell
git add apps/web/src/api/client.ts apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/styles.css tests/web-api-client.test.ts tests/web-rules-library.test.ts
git commit -m "feat(Web): 展示宿主规则目录建议"
```

### Task 5: 更新适配器证据与产品说明并完成发布验证

**Files:**
- Modify: `apps/connector/src/adapters/registry.ts`
- Create: `tests/adapters.test.ts`
- Modify: `README.md`
- Modify: `docs/development.md`
- Modify: `docs/README.md`

- [ ] **Step 1: 更新适配器发现状态与证据**

Claude Code 与 Codex 条目的 `discovery` capability 更新为 `supported`，明确覆盖候选/授权根及相应文件模式；两个工具的总 `status` 保持 `partial`，且 `loadVerification` 保持 `unsupported`，避免暗示宿主已加载。Claude 条目声明项目 `.claude/rules/*.md` 与用户配置 `rules/*.md`、自定义文件名限制。Codex 条目声明候选 `.codex/AGENTS.md` 与 `.agents/skills/**/SKILL.md`。Agent Skills 条目说明用户级标准目录现可通过候选授权加入。删除已过期的“任意 Claude rules 尚未索引”描述。

在 `tests/adapters.test.ts` 添加 `test_claude_and_codex_discovery_capabilities_match_supported_paths`，断言以上路径、证据和状态，以及 Claude/Codex `loadVerification` 仍为 `unsupported`。

- [ ] **Step 2: 更新配对和安全文档**

在 README 与开发说明中记录三个默认未选中的候选、`CLAUDE_CONFIG_DIR` 覆盖、手动项目根兼容、自定义 Rules 只允许列明路径，以及路径建议不自动授权。同步更新文档索引日期和链接，并断言适配器证据已移除 Claude Rules 未索引的旧说明且 Codex 加载验证仍为 `unsupported`。

- [ ] **Step 3: 运行完整测试、类型检查与构建**

运行：`npm run test`、`npm run typecheck`、`npm run build`、`git diff --check`。

预期：全部退出码为 0。

- [ ] **Step 4: 完成手工验收**

在 Windows 环境使用包含中文和空格的项目路径；分别验证 Claude/Codex 候选可用/缺失状态、默认未勾选、不选时不扫描、选中后规则可见；验证任意名 Claude Rule 可读写和冲突保护；确认未知/重叠路径不会留下部分授权。

- [ ] **Step 5: 提交适配器与文档**

```powershell
git add apps/connector/src/adapters/registry.ts tests/adapters.test.ts README.md docs/development.md docs/README.md
git commit -m "docs(规则发现): 记录宿主专属扫描范围"
```
