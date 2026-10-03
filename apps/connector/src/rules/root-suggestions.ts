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
    { id: "trae-user-rules", host: "trae", path: path.join(homeDirectory, ".trae-cn", "user_rules"), purpose: "Trae user rules" },
    { id: "workbuddy-config", host: "workbuddy", path: path.join(homeDirectory, ".codebuddy"), purpose: "WorkBuddy user rules, skills, and instructions" },
    { id: "deepseek-harness-config", host: "deepseek-harness", path: path.join(homeDirectory, ".dsh"), purpose: "DeepSeek Harness user AGENTS.md rules and skills" },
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
