import { lstat } from "node:fs/promises";
import path from "node:path";

import { CONTRACT_SCHEMA_VERSION, type RuleRootSuggestion, type RuleRootSuggestionPath } from "@skillstudio/contracts";

export type RootSuggestionCandidate = Omit<RuleRootSuggestion, "schemaVersion" | "available">;

export function resolveRootSuggestionPaths(
  homeDirectory: string,
  claudeConfigDirectory?: string,
): RootSuggestionCandidate[] {
  const override = claudeConfigDirectory?.trim();
  const claudePath = override ? path.resolve(override) : path.join(homeDirectory, ".claude");

  return [
    { id: "claude-config", host: "claude-code", path: claudePath, purpose: "Claude Code user rules, rules, and skills" },
    { id: "codex-config", host: "codex", path: path.join(homeDirectory, ".codex"), purpose: "Codex user AGENTS.md rules" },
    { id: "agent-skills", host: "codex", path: path.join(homeDirectory, ".agents"), purpose: "Codex-discovered agent skills" },
  ];
}

async function isRealDirectory(candidatePath: string): Promise<boolean> {
  try {
    const details = await lstat(candidatePath);
    return details.isDirectory() && !details.isSymbolicLink();
  } catch {
    return false;
  }
}

export async function inspectRootSuggestions(
  candidates: RuleRootSuggestionPath[],
  isDirectory: (path: string) => Promise<boolean> = isRealDirectory,
): Promise<RuleRootSuggestion[]> {
  return Promise.all(candidates.map(async (candidate) => ({
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id: candidate.id,
    host: candidate.host,
    path: candidate.path,
    purpose: candidate.purpose,
    available: await isDirectory(candidate.path),
  })));
}
