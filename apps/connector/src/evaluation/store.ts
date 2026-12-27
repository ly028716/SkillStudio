import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { EvaluationCaseInput, EvaluationCaseRevision, EvaluationRunGroup, EvaluationHumanReview } from "@skillstudio/contracts";

interface Image { version: 1; cases: EvaluationCaseRevision[]; groups: EvaluationRunGroup[] }
const empty = (): Image => ({ version: 1, cases: [], groups: [] });

export class EvaluationStore {
  readonly filePath: string;
  private image: Image | null = null;
  private tail: Promise<void> = Promise.resolve();

  constructor(readonly directory: string) { this.filePath = path.join(directory, "evaluation-state.json"); }

  async load(): Promise<void> {
    if (this.image) return;
    let raw: string;
    try {
      const stat = await lstat(this.filePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 20 * 1024 * 1024) throw new Error("Evaluation state is not a bounded regular file.");
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.image = empty(); return; }
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Evaluation state is invalid.");
    const candidate = parsed as Partial<Image>;
    if (candidate.version !== 1 || !Array.isArray(candidate.cases) || !Array.isArray(candidate.groups)) throw new Error("Evaluation state version is unsupported.");
    this.image = candidate as Image;
    let changed = false;
    for (const group of this.image.groups) {
      if (group.status !== "running" && group.status !== "queued") continue;
      group.status = "interrupted";
      group.completedAt = new Date().toISOString();
      for (const execution of group.executions) {
        if (execution.status !== "running" && execution.status !== "queued") continue;
        execution.status = "interrupted";
        execution.finishedAt = group.completedAt;
        execution.error = "Connector 重启，无法确认原进程终态。";
      }
      changed = true;
    }
    if (changed) await this.persist(this.image);
  }

  listCases(ownerSessionId: string): EvaluationCaseRevision[] {
    return structuredClone(this.current().cases.filter((item) => item.ownerSessionId === ownerSessionId)
      .reduce<EvaluationCaseRevision[]>((latest, item) => {
        const index = latest.findIndex((found) => found.id === item.id);
        if (index < 0) latest.push(item);
        else if (latest[index]!.revision < item.revision) latest[index] = item;
        return latest;
      }, []));
  }

  getCase(ownerSessionId: string, id: string, revision?: number): EvaluationCaseRevision | null {
    const versions = this.current().cases.filter((item) => item.ownerSessionId === ownerSessionId && item.id === id);
    const value = revision === undefined ? versions.at(-1) : versions.find((item) => item.revision === revision);
    return value ? structuredClone(value) : null;
  }

  async saveCase(ownerSessionId: string, input: EvaluationCaseInput, id?: string): Promise<EvaluationCaseRevision> {
    return this.change((image) => {
      const previous = id ? image.cases.filter((item) => item.id === id && item.ownerSessionId === ownerSessionId).at(-1) : undefined;
      if (id && !previous) throw new Error("CASE_NOT_FOUND");
      const now = new Date().toISOString();
      const record: EvaluationCaseRevision = { ...structuredClone(input), id: id ?? randomUUID(), revision: (previous?.revision ?? 0) + 1,
        ownerSessionId, createdAt: previous?.createdAt ?? now, updatedAt: now };
      image.cases.push(record);
      return record;
    });
  }

  listRunGroups(ownerSessionId: string): EvaluationRunGroup[] {
    return structuredClone(this.current().groups.filter((item) => item.ownerSessionId === ownerSessionId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
  }

  getRunGroup(ownerSessionId: string, id: string): EvaluationRunGroup | null {
    const value = this.current().groups.find((item) => item.ownerSessionId === ownerSessionId && item.id === id);
    return value ? structuredClone(value) : null;
  }

  async saveRunGroup(group: EvaluationRunGroup): Promise<void> {
    await this.change((image) => {
      const index = image.groups.findIndex((item) => item.id === group.id);
      if (index < 0) image.groups.push(structuredClone(group));
      else image.groups[index] = structuredClone(group);
    });
  }

  async saveReview(ownerSessionId: string, groupId: string, review: EvaluationHumanReview): Promise<EvaluationRunGroup> {
    return this.change((image) => {
      const group = image.groups.find((item) => item.ownerSessionId === ownerSessionId && item.id === groupId);
      if (!group) throw new Error("RUN_GROUP_NOT_FOUND");
      if (!group.caseSnapshot.humanChecks[review.checkIndex]) throw new Error("REVIEW_CHECK_NOT_FOUND");
      const targetTrial = review.trialIndex ?? 1;
      group.reviews = group.reviews.filter((item) =>
        item.host !== review.host || item.skillEnabled !== review.skillEnabled || (item.trialIndex ?? 1) !== targetTrial || item.checkIndex !== review.checkIndex);
      group.reviews.push(structuredClone(review));
      return group;
    });
  }

  async deleteRunGroup(ownerSessionId: string, groupId: string): Promise<EvaluationRunGroup | null> {
    return this.change((image) => {
      const index = image.groups.findIndex((item) => item.ownerSessionId === ownerSessionId && item.id === groupId);
      if (index < 0) return null;
      const group = image.groups[index]!;
      if (group.status === "queued" || group.status === "running") throw new Error("RUN_GROUP_ACTIVE");
      image.groups.splice(index, 1);
      return group;
    });
  }

  private current(): Image { if (!this.image) throw new Error("Evaluation store has not loaded."); return this.image; }

  private async change<T>(change: (image: Image) => T): Promise<T> {
    const prior = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await prior;
    try {
      const next = structuredClone(this.current());
      const result = change(next);
      await this.persist(next);
      this.image = next;
      return structuredClone(result);
    } finally { release(); }
  }

  private async persist(image: Image): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${randomUUID()}.tmp`;
    try {
      const handle = await open(temporary, "wx", 0o600);
      try { await handle.writeFile(JSON.stringify(image)); await handle.sync(); } finally { await handle.close(); }
      await rename(temporary, this.filePath);
      if (process.platform !== "win32") await chmod(this.filePath, 0o600);
    } finally { await unlink(temporary).catch(() => undefined); }
  }
}
