# Skill Evaluation MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver a local case and four-run evaluation workflow for one Skill in Codex and Claude Code, with honest comparability evidence.

**Implementation status (2026-10-15):** The case flow, native Windows CLI preflight and four-run scheduler, cancellation, evidence, checks, human review, within-host comparison, UI, and web-only Docker option are implemented. `npm run build` passes. Automated tests and a live four-run model evaluation have not been run; the latter requires the user's explicit launch from the confirmation page because it may incur model usage charges.

**Architecture:** Keep the existing rule repository and session authentication. Add an evaluation module with its own atomic data store, immutable snapshots and independent work copies. A Windows Connector starts CLI processes with argument arrays; the React client presents preparation, progress, evidence and within-host comparison.

**Tech Stack:** TypeScript, Node 22, React, Vite, Windows Codex CLI and Claude Code CLI.

**Spec:** `docs/superpowers/specs/2026-10-14-skill-evaluation-mvp-design.md`

## Global Constraints

- Every complete run group has four executions: Codex and Claude Code, each without and with the target Skill.
- An execution uses a fresh copy of the same fixed fixture and a new CLI conversation.
- Skill content and resources are snapshotted; results retain the exact content digest and case revision.
- Only a verified baseline isolation and target Skill load permit an effect claim. Otherwise show `invalid_comparison` or `insufficient_evidence`.
- The Connector is native on Windows; it does not copy authentication secrets or run in Docker.
- No shell string interpolation of task text. No direct work in the user's source project.
- A user confirms the four runs and potential provider charges before any CLI process starts.

## Review Focus

- A project fixture containing a link or junction outside the root is rejected before copying.
- A selected Skill whose global or project names collide is blocked in preflight.
- A CLI version change or project change between preflight and launch invalidates the prepared group.
- Connector restart marks active runs interrupted and never relaunches them.
- A canceled or timed-out child process retains partial evidence and cannot count as success.

---

### Task 1: Case and evidence contracts and local store

**Files:**
- Create: `apps/connector/src/evaluation/store.ts`, `apps/connector/src/evaluation/types.ts`
- Modify: `packages/contracts/src/index.ts`, `apps/connector/src/index.ts`
- Test: `tests/evaluation-store.test.ts`

**Interfaces:**
- `EvaluationStore.load(): Promise<void>`, `listCases()`, `saveCase(input)`, `getCase(id)`, `saveRunGroup(group)`, `getRunGroup(id)`, `saveReview(...)`.
- Public DTOs describe case revisions, checks, run groups, executions, and reviews.

- [ ] Add a meaningful store test for revision increment, atomic persistence, restart interruption and old evidence retention.
- [ ] Implement the data store with bounded JSON input and atomic rename in the Connector data directory.
- [ ] Run `npm run typecheck` and the focused store test.

### Task 2: Snapshot and preflight

**Files:**
- Create: `apps/connector/src/evaluation/snapshot.ts`, `apps/connector/src/evaluation/preflight.ts`
- Test: `tests/evaluation-preflight.test.ts`

**Interfaces:**
- `snapshotSkill(directory, destination)` and `snapshotFixture(directory, destination)` return SHA-256 manifests.
- `preflight(caseRevision, rule, hosts)` returns host readiness, exact CLI version, collision and isolation evidence.

- [ ] Add tests for links, collisions, missing CLIs, changed source and bounded snapshot size.
- [ ] Implement read-only source traversal and private snapshots; reject links and unbounded inputs.
- [ ] Probe both CLIs without invoking a model, and block when native loading cannot be established.
- [ ] Run focused tests and typecheck.

### Task 3: Serial CLI runner and evaluation

**Files:**
- Create: `apps/connector/src/evaluation/runner.ts`, `apps/connector/src/evaluation/checks.ts`, `apps/connector/src/evaluation/comparison.ts`
- Test: `tests/evaluation-runner.test.ts`, `tests/evaluation-comparison.test.ts`

**Interfaces:**
- `EvaluationRunner.start(preparedId)` schedules four executions and returns a persisted group.
- `cancel(groupId, executionId?)` and `retry(groupId, executionId)` preserve original evidence.
- `compareHostPair(group, host)` returns per-check improvement, regression, no improvement, insufficient evidence or invalid comparison.

- [ ] Add controlled child-process tests for argv safety, serial order, cancel, timeout and restart.
- [ ] Launch each host non-interactively, collect structured events, process status and file changes.
- [ ] Apply file/text/command checks and optional human review without conflating process exit with correctness.
- [ ] Run focused tests and typecheck.

### Task 4: Authenticated evaluation HTTP API

**Files:**
- Create: `apps/connector/src/evaluation/routes.ts`
- Modify: `apps/connector/src/http/server.ts`, `apps/connector/src/index.ts`
- Test: `tests/evaluation-http.test.ts`

**Interfaces:**
- `/api/evaluation/cases` GET/POST, `/api/evaluation/cases/:id` GET/PUT.
- `/api/evaluation/cases/:id/preflight` POST, `/api/evaluation/run-groups` GET/POST, `/api/evaluation/run-groups/:id` GET, `/api/evaluation/run-groups/:id/cancel` POST, `/api/evaluation/reviews` POST.

- [ ] Add tests for session and root authorization, validation, owner isolation and no launch before explicit confirmation.
- [ ] Route requests through the existing loopback/session/Origin checks.
- [ ] Run focused tests and typecheck.

### Task 5: React workflow and local deployment

**Files:**
- Create: `apps/web/src/features/evaluation/EvaluationPage.tsx`, `apps/web/src/features/evaluation/evaluation.css`, `apps/web/src/api/evaluation.ts`
- Modify: `apps/web/src/App.tsx`, `README.md`, `docs/deployment-docker.md` (preserve existing edits)

**Interfaces:**
- Client implements the API in Task 4 and uses the existing session lifecycle.
- Screens follow `docs/design/2026-10-14-skill-evaluation-ui-preview.html` with live data and clear blocked/unknown states.

- [ ] Build case creation, Skill selection, preflight and one-click explicit run confirmation.
- [ ] Build progress, cancellation, evidence, checks, human review and within-host comparison.
- [ ] Document native Connector and Docker web setup, supported CLI options and blocked cases.
- [ ] Run typecheck/build and inspect the running UI.

### Task 6: End-to-end acceptance and correction

**Files:**
- Modify only files implicated by acceptance failures.
- Test: `tests/evaluation-acceptance.test.ts`

- [ ] Exercise four runs with fake CLIs and two distinct fixture copies per host; assert evidence and comparison.
- [ ] Exercise unavailable/ambiguous native loading to confirm no false effect claim.
- [ ] Review the complete diff against the spec and record remaining host limitations.
