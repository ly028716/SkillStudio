import { readFile } from "node:fs/promises";
import path from "node:path";
import type { EvaluationCaseInput, EvaluationCaseRevision, EvaluationHumanReview, EvaluationPreflight, EvaluationRunGroup } from "@skillstudio/contracts";
import type { RuleRepository } from "../rules/repository.js";
import { compareHostPair } from "./comparison.js";
import { prepareEvaluation, type PreparedEvaluation } from "./preflight.js";
import { EvaluationRunner } from "./runner.js";
import { EvaluationStore } from "./store.js";

export class EvaluationService {
  readonly store: EvaluationStore;
  readonly runner: EvaluationRunner;
  private readonly prepared = new Map<string, { owner: string; value: PreparedEvaluation }>();

  constructor(private readonly rules: RuleRepository, dataDirectory: string) {
    this.store = new EvaluationStore(dataDirectory);
    this.runner = new EvaluationRunner(this.store, dataDirectory);
  }

  load(): Promise<void> { return this.store.load(); }
  listCases(owner: string): EvaluationCaseRevision[] { return this.store.listCases(owner); }
  getCase(owner: string, id: string): EvaluationCaseRevision | null { return this.store.getCase(owner, id); }
  saveCase(owner: string, input: EvaluationCaseInput, id?: string): Promise<EvaluationCaseRevision> { return this.store.saveCase(owner, input, id); }
  listGroups(owner: string): EvaluationRunGroup[] { return this.store.listRunGroups(owner); }
  getGroup(owner: string, id: string): (EvaluationRunGroup & { comparisons: ReturnType<typeof compareHostPair>[] }) | null {
    const group = this.store.getRunGroup(owner, id);
    return group && { ...group, comparisons: [compareHostPair(group, "codex"), compareHostPair(group, "claude-code")] };
  }

  async preflight(owner: string, caseId: string): Promise<EvaluationPreflight> {
    const value = this.store.getCase(owner, caseId);
    if (!value) throw new Error("CASE_NOT_FOUND");
    const rule = await this.rules.getRule(value.skillRuleId);
    const root = this.rules.listRoots().find((candidate) => candidate.id === rule.rootId);
    if (!root) throw new Error("RULE_ROOT_NOT_FOUND");
    const prepared = await prepareEvaluation(value, rule, root.path, this.store.directory);
    this.prepared.set(prepared.id, { owner, value: prepared });
    return prepared.public;
  }

  async start(owner: string, preparedId: string): Promise<EvaluationRunGroup> {
    const entry = this.prepared.get(preparedId);
    if (!entry || entry.owner !== owner) throw new Error("PREPARED_NOT_FOUND");
    const prepared = entry.value;
    if (!prepared.public.ready) throw new Error("PREFLIGHT_BLOCKED");
    const latest = this.store.getCase(owner, prepared.caseSnapshot.id);
    if (!latest || latest.revision !== prepared.caseSnapshot.revision) throw new Error("CASE_CHANGED");
    const rule = await this.rules.getRule(latest.skillRuleId);
    const root = this.rules.listRoots().find((candidate) => candidate.id === rule.rootId);
    if (!root) throw new Error("RULE_ROOT_NOT_FOUND");
    const checked = await prepareEvaluation(latest, rule, root.path, this.store.directory);
    const same = checked.public.skillDigest === prepared.public.skillDigest && checked.public.fixtureDigest === prepared.public.fixtureDigest
      && checked.public.ready && checked.public.hosts.every((host) => host.version === prepared.public.hosts.find((item) => item.host === host.host)?.version);
    if (!same) throw new Error("PREFLIGHT_CHANGED");
    this.prepared.delete(preparedId);
    return this.runner.start(checked, owner);
  }

  cancel(owner: string, id: string): Promise<boolean> { return this.runner.cancel(owner, id); }
  cancelExecution(owner: string, groupId: string, executionId: string): Promise<boolean> { return this.runner.cancelExecution(owner, groupId, executionId); }

  async review(owner: string, groupId: string, review: Omit<EvaluationHumanReview, "updatedAt">): Promise<EvaluationRunGroup> {
    return this.store.saveReview(owner, groupId, { ...review, updatedAt: new Date().toISOString() });
  }

  async readLog(owner: string, groupId: string, executionId: string, kind: "stdout" | "stderr"): Promise<string> {
    const group = this.store.getRunGroup(owner, groupId);
    const execution = group?.executions.find((item) => item.id === executionId);
    if (!execution) throw new Error("EXECUTION_NOT_FOUND");
    const filePath = kind === "stdout" ? execution.stdoutPath : execution.stderrPath;
    const safeDirectory = path.join(this.store.directory, "evaluation", "runs", groupId);
    if (path.dirname(filePath) !== safeDirectory) throw new Error("LOG_PATH_INVALID");
    const contents = await readFile(filePath, "utf8");
    return contents.slice(0, 200_000);
  }
}
