# Skill 效果验证单一产品实现计划

> **面向 AI 代理的工作者：** 必需子技能：使用 superpowers:subagent-driven-development（推荐）或 superpowers:executing-plans 逐任务实现此计划。步骤使用复选框（`- [ ]`）语法来跟踪进度。

**目标：** 删除旧 Harness、规则同步与工具适配器工作台，将前端、Connector API、持久化和 Docker 文档收敛到 2026-10-14 Skill 效果验证 MVP。

**架构：** Web 只提供 Skill 选择、案例、预检、四组执行和结果证据；Windows 本机 Connector 提供同一流程并启动本机 CLI。将旧 RuleRepository 缩减为只读 Skill 发现与授权根服务，保留会话认证但移除规则编辑、格式转换和同步端点。Docker 只托管 Web，Connector 始终由 Windows 本机运行。

**技术栈：** React 19、TypeScript、Node.js 22、Vite、原生 HTTP、Docker Compose。

---

## 文件边界

- `packages/contracts/src/index.ts`：仅保留 API 信封、会话、Skill 发现与效果验证领域类型。
- `apps/connector/src/skills/*`：授权根、只读 Skill 扫描、内容指纹输入；不含编辑、转换或同步能力。
- `apps/connector/src/evaluation/*`：案例、预检、快照、串行运行、检查、评价和证据持久化。
- `apps/connector/src/http/server.ts`：仅暴露健康、会话、Skill 与 evaluation API。
- `apps/web/src/*`：单一效果验证应用和专用 API 客户端；不渲染旧导航或旧页面。
- `Dockerfile`、`compose.native.yaml`：Docker Web + 原生 Connector 的唯一部署方式。

### 任务 1：建立“旧功能已不可访问”的回归测试

**文件：**
- 修改：`tests/connector-http.test.ts`
- 创建：`tests/evaluation-only-surface.test.ts`

- [ ] **步骤 1：写出失败的 HTTP 表面测试**

```ts
for (const endpoint of ["/api/harnesses", "/api/adapters", "/api/rules", "/api/sync/records"]) {
  const response = await request(endpoint);
  assert.equal(response.status, 404);
}
assert.equal((await request("/api/skills")).status, 401);
assert.equal((await request("/api/evaluation/cases")).status, 401);
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npx tsx --test tests/evaluation-only-surface.test.ts`

预期：FAIL，因为旧端点仍然返回能力、规则或同步数据。

- [ ] **步骤 3：补充前端入口断言**

```ts
const app = await readFile("apps/web/src/App.tsx", "utf8");
assert.match(app, /<EvaluationPage/);
assert.doesNotMatch(app, /Harness 能力|规则库|工具适配器/);
```

- [ ] **步骤 4：Commit**

```bash
git add tests/evaluation-only-surface.test.ts tests/connector-http.test.ts
git commit -m "test: define evaluation-only product surface"
```

### 任务 2：以只读 Skill 服务替换旧规则工作台后端

**文件：**
- 创建：`apps/connector/src/skills/repository.ts`
- 创建：`apps/connector/src/skills/root-suggestions.ts`
- 修改：`apps/connector/src/auth/sessions.ts`
- 删除：`apps/connector/src/rules/converters.ts`
- 删除：`apps/connector/src/rules/formats.ts`
- 删除：`apps/connector/src/rules/repository.ts`
- 删除：`apps/connector/src/rules/root-suggestions.ts`
- 删除：`apps/connector/src/sync/service.ts`
- 删除：`apps/connector/src/adapters/registry.ts`
- 删除：`apps/connector/src/state/store.ts`

- [ ] **步骤 1：写出 Skill 扫描与授权根的失败测试**

```ts
const skills = await repository.scanAuthorizedRoot(root);
assert.deepEqual(skills.map((skill) => skill.name), ["review-pr"]);
assert.equal(skills[0]?.manifestPath, "review-pr/SKILL.md");
assert.match(skills[0]?.digest ?? "", /^[a-f0-9]{64}$/);
assert.throws(() => repository.readSkill("../outside"), /not authorized/i);
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npx tsx --test tests/skill-repository.test.ts`

预期：FAIL，因为只读 `SkillRepository` 尚不存在。

- [ ] **步骤 3：实现严格只读的 Skill 服务**

```ts
export interface SkillSummary {
  id: string;
  rootId: string;
  name: string;
  manifestPath: string;
  digest: string;
}

export class SkillRepository {
  async authorizeRoots(paths: string[]): Promise<SkillRoot[]> {
    const roots = await Promise.all(paths.map((candidate) => canonicalizeRoot(candidate)));
    assertNoOverlappingRoots(roots);
    return roots;
  }
  async list(): Promise<SkillSummary[]> {
    return (await Promise.all(this.roots.map((root) => scanSkillManifests(root)))).flat();
  }
  async get(id: string): Promise<SkillDetail> {
    const skill = this.byId.get(id);
    if (!skill || !isPathWithinAuthorizedRoot(skill.filePath, this.roots)) throw new Error("SKILL_NOT_FOUND");
    return { ...skill, content: await readFile(skill.filePath, "utf8") };
  }
}
```

实现限制：只接受有效 `SKILL.md`，不暴露创建、编辑、格式转换或写入方法；扫描与摘要不执行 Skill 内容。

- [ ] **步骤 4：迁移会话持久化语义**

保留 bootstrap token、HttpOnly SameSite=Strict Cookie 和根目录身份校验；状态文件仅保存会话、已授权 Skill 根和必要历史，不再保存规则同步记录或预览。

- [ ] **步骤 5：运行后端相关测试**

运行：`npx tsx --test tests/skill-repository.test.ts tests/evaluation-only-surface.test.ts tests/connector-state.test.ts`

预期：PASS。

- [ ] **步骤 6：Commit**

```bash
git add apps/connector/src/skills apps/connector/src/auth/sessions.ts tests/skill-repository.test.ts tests/connector-state.test.ts
git rm apps/connector/src/rules/converters.ts apps/connector/src/rules/formats.ts apps/connector/src/rules/repository.ts apps/connector/src/rules/root-suggestions.ts apps/connector/src/sync/service.ts apps/connector/src/adapters/registry.ts apps/connector/src/state/store.ts
git commit -m "refactor: replace rule workbench with read-only skills"
```

### 任务 3：收敛契约、Connector 组装与 HTTP API

**文件：**
- 修改：`packages/contracts/src/index.ts`
- 修改：`apps/connector/src/index.ts`
- 修改：`apps/connector/src/http/server.ts`
- 修改：`apps/connector/src/evaluation/service.ts`
- 修改：`apps/connector/src/evaluation/preflight.ts`
- 删除：`apps/connector/src/harnesses/service.ts`
- 删除：`packages/harness-core/*`
- 修改：`package.json`、`tsconfig.json`、`Dockerfile`

- [ ] **步骤 1：将 evaluation 输入改为 Skill ID**

```ts
export interface EvaluationSkill {
  id: string;
  name: string;
  rootId: string;
  manifestPath: string;
  digest: string;
}

export interface EvaluationCaseInput {
  skillId: string;
  // 保留 name、task、projectPath、模型、检查项、超时和 writePolicy
}
```

删除 `Harness*`、`Rule*`、`ToolAdapter*`、同步和转换契约；将 `EvaluationService` 和预检依赖改为 `SkillRepository.get(skillId)`。

- [ ] **步骤 2：将服务器路由缩小为唯一产品 API**

```text
GET  /api/health
GET  /api/session
POST /api/bootstrap
GET  /api/skill-root-suggestions
GET  /api/skills
GET/POST/PUT /api/evaluation/cases[/id]
POST /api/evaluation/cases/:id/preflight
GET/POST /api/evaluation/run-groups
GET  /api/evaluation/run-groups/:id
POST /api/evaluation/run-groups/:id/cancel
POST /api/evaluation/run-groups/:id/executions/:executionId/cancel
POST /api/evaluation/reviews
GET  /api/evaluation/run-groups/:id/executions/:executionId/log
```

所有其他 `/api/*` 路径返回 404；保持 loopback/明确 Web Origin、Host 和会话检查。

- [ ] **步骤 3：删除 Harness 工作区与 Docker Connector target**

删除 `@skillstudio/harness-core` 的工作区引用、项目引用和 Docker copy/build 步骤；Dockerfile 只保留静态站点 target。

- [ ] **步骤 4：运行类型检查**

运行：`npm run typecheck`

预期：PASS，且没有对 `harness-core`、rules、sync 或 adapters 的引用。

- [ ] **步骤 5：Commit**

```bash
git add packages/contracts apps/connector/src/index.ts apps/connector/src/http/server.ts apps/connector/src/evaluation package.json tsconfig.json Dockerfile tests
git rm -r apps/connector/src/harnesses packages/harness-core
git commit -m "feat: expose evaluation-only connector API"
```

### 任务 4：将 Web 收敛为单一效果验证工作台

**文件：**
- 修改：`apps/web/src/App.tsx`
- 修改：`apps/web/src/api/evaluation.ts`
- 创建：`apps/web/src/api/session.ts`
- 修改：`apps/web/src/features/evaluation/EvaluationPage.tsx`
- 修改：`apps/web/src/features/evaluation/evaluation.css`
- 修改：`apps/web/src/styles.css`
- 删除：`apps/web/src/api/client.ts`
- 删除：`apps/web/src/features/adapters/*`
- 删除：`apps/web/src/features/rules/*`
- 删除：`apps/web/src/features/sync/*`

- [ ] **步骤 1：写出失败的单页入口测试**

```ts
const html = renderToStaticMarkup(<App />);
assert.match(html, /Skill 效果验证/);
assert.doesNotMatch(html, /Harness 能力|规则库|工具适配器|M0 边界/);
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npx tsx --test tests/web-evaluation-shell.test.ts`

预期：FAIL，因为旧导航和旧状态请求仍在 `App.tsx` 中。

- [ ] **步骤 3：实现单一应用壳和会话引导**

```tsx
export function App() {
  return <main className="evaluation-shell"><EvaluationPage /></main>;
}
```

首次未配对时展示 bootstrap token 与授权 Skill 根的引导；配对后调用专用 `listSkills`，在同一页面完成 Skill 选择、案例与预检。不得保留用于切换旧页面的 hash、state 或导航链接。

- [ ] **步骤 4：替换旧 API 客户端**

将 `createConnectorSessionClient` 替换为只含 session、Skill 列表和 evaluation 调用的客户端；所有请求维持 `credentials: include` 并将错误码展示为可行动中文提示。

- [ ] **步骤 5：运行前端测试与构建**

运行：`npx tsx --test tests/web-evaluation-shell.test.ts tests/web-evaluation-api.test.ts && npm run build --workspace=@skillstudio/web`

预期：PASS，Vite 产物不包含旧页面名称或旧 API 路径。

- [ ] **步骤 6：Commit**

```bash
git add apps/web/src tests/web-evaluation-shell.test.ts tests/web-evaluation-api.test.ts
git rm apps/web/src/api/client.ts apps/web/src/features/adapters/AdaptersPage.tsx apps/web/src/features/adapters/evidence-labels.ts apps/web/src/features/rules/RulesLibraryPage.tsx apps/web/src/features/rules/rule-draft-validation.ts apps/web/src/features/rules/scan-progress.ts apps/web/src/features/sync/SyncPreviewPanel.tsx
git commit -m "feat: make evaluation the only web workflow"
```

### 任务 5：删除旧测试与过时部署路径，验证原生 Connector 架构

**文件：**
- 删除：`compose.yaml`
- 删除：`deploy/install.ps1`
- 修改：`compose.native.yaml`
- 修改：`README.md`
- 修改：`docs/deployment-docker.md`
- 修改：`docs/skill-evaluation-local-mvp.md`
- 删除：旧 Harness、适配器、规则转换、同步与规则库的测试文件。

- [ ] **步骤 1：写出部署边界测试**

```ts
const compose = await readFile("compose.native.yaml", "utf8");
assert.match(compose, /services:\s+web:/);
assert.doesNotMatch(compose, /connector:/);
const dockerfile = await readFile("Dockerfile", "utf8");
assert.doesNotMatch(dockerfile, /AS connector/);
```

- [ ] **步骤 2：运行测试验证失败**

运行：`npx tsx --test tests/deployment-boundary.test.ts`

预期：FAIL，直到 Dockerfile 与旧 Compose 安装路径完全移除。

- [ ] **步骤 3：更新唯一部署说明**

README 和本机运行文档必须明确：先在 Windows 主机设置 token 并执行 `npm run start:connector`，再以 `docker compose -f compose.native.yaml up -d --build` 启动 Web；容器 Connector 不具备本机宿主执行能力，不能称为完整部署。

- [ ] **步骤 4：删除旧测试和旧部署文件**

用 `git rm` 删除旧测试、旧 `compose.yaml` 和旧安装脚本；不得删除 `docs/superpowers/specs/2026-10-14-skill-evaluation-mvp-design.md` 或 evaluation 相关测试。

- [ ] **步骤 5：执行完整验证**

运行：`npm test && npm run typecheck && npm run build && docker compose -f compose.native.yaml build`

预期：所有测试、类型检查与生产 Web 镜像构建通过。

- [ ] **步骤 6：Commit**

```bash
git add README.md docs/skill-evaluation-local-mvp.md docs/deployment-docker.md compose.native.yaml Dockerfile tests/deployment-boundary.test.ts
git rm compose.yaml deploy/install.ps1
git commit -m "docs: document native connector evaluation deployment"
```

### 任务 6：发布前安全与产品回归

**文件：**
- 修改：`tests/connector-http.test.ts`
- 修改：`tests/evaluation-only-surface.test.ts`
- 修改：`tests/deployment-boundary.test.ts`

- [ ] **步骤 1：添加运行安全边界回归测试**

```ts
assert.equal(preflight.ready, false);
assert.match(preflight.hosts[0].facts.map((fact) => fact.message).join("\n"), /CLI|同名|登录/);
assert.throws(() => parseCaseInput({ projectPath: "relative" }), /absolute/i);
assert.equal(await server.request("/api/rules"), 404);
```

- [ ] **步骤 2：运行目标测试**

运行：`npx tsx --test tests/evaluation-*.test.ts tests/connector-http.test.ts tests/evaluation-only-surface.test.ts tests/deployment-boundary.test.ts`

预期：PASS；阻塞条件不会启动运行，旧 API 不能重新出现。

- [ ] **步骤 3：运行全套验证**

运行：`npm test && npm run typecheck && npm run build`

预期：全部通过。

- [ ] **步骤 4：人工验收**

在 Windows 主机启动 Connector 与 Docker Web，访问 `http://127.0.0.1:8080`；确认唯一入口为效果验证、未配对时只能授权 Skill 根、预检会展示两宿主四组运行、旧 `/api/harnesses` 返回 404。

- [ ] **步骤 5：Commit**

```bash
git add tests
git commit -m "test: lock evaluation-only product boundary"
```

