import type { RuleFormat, RuleToolStatus } from "@skillstudio/contracts";

export interface RuleContentSummary {
  title: string;
  summary: string;
}

export type RuleRootDiscoveryProfile = "project" | "claude-user" | "codex-user" | "agent-skills-user";

const FORMAT_BY_FILE_NAME: Readonly<Record<string, RuleFormat>> = {
  "SKILL.md": "skill",
  "CLAUDE.md": "claude",
  "AGENTS.md": "agents",
};

const TOOL_STATUS_BY_FORMAT: Readonly<Record<RuleFormat, RuleToolStatus>> = {
  skill: "generic",
  claude: "known_path",
  agents: "generic",
};

/** Classifies a disk basename in the supported locations of its authorized root. */
export function classifyRuleFile(fileName: string, relativePath: string, profile: RuleRootDiscoveryProfile): RuleFormat | null {
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..") || segments.at(-1) !== fileName) return null;
  const claudeRulesDirectory = profile === "project" ? ".claude/rules/" : profile === "claude-user" ? "rules/" : null;
  if (claudeRulesDirectory !== null && relativePath === `${claudeRulesDirectory}${fileName}` && /\.md$/i.test(fileName)) {
    return "claude";
  }
  if (profile === "project") return FORMAT_BY_FILE_NAME[fileName] ?? null;
  if (profile === "claude-user" && relativePath === "CLAUDE.md") return "claude";
  if (profile === "codex-user" && relativePath === "AGENTS.md") return "agents";
  if ((profile === "claude-user" || profile === "agent-skills-user") && segments[0] === "skills" && segments.length >= 2 && fileName === "SKILL.md") return "skill";
  return null;
}

/** Describes path association discovered on disk; it does not imply tool loading. */
export function getRuleToolStatus(format: RuleFormat): RuleToolStatus {
  return TOOL_STATUS_BY_FORMAT[format];
}

/**
 * Produces display metadata while leaving the supplied document text untouched.
 * Skill frontmatter is intentionally limited to one-line name and description keys.
 */
export function summarizeRuleContent(
  format: RuleFormat,
  content: string,
  directoryName: string,
): RuleContentSummary {
  const frontmatter = format === "skill" ? readSkillFrontmatter(content) : null;
  const fallback = firstNonEmptyLine(frontmatter?.body ?? content);

  return {
    title: frontmatter?.name ?? directoryName,
    summary: frontmatter?.description ?? fallback,
  };
}

function readSkillFrontmatter(content: string): {
  name: string | undefined;
  description: string | undefined;
  body: string;
} | null {
  const bomOffset = content.startsWith("\uFEFF") ? 1 : 0;
  const opening = content.slice(bomOffset).match(/^---\r?\n/);
  if (!opening) {
    return null;
  }

  const metadataStart = bomOffset + opening[0].length;
  const closing = content.slice(metadataStart).match(/(?:^|\n)---\r?(?:\n|$)/);
  if (!closing || closing.index === undefined) {
    return null;
  }

  const metadata = content.slice(metadataStart, metadataStart + closing.index);
  const bodyStart = metadataStart + closing.index + closing[0].length;

  return {
    name: readYamlScalar(metadata, "name"),
    description: readYamlScalar(metadata, "description"),
    body: content.slice(bodyStart),
  };
}

function readYamlScalar(metadata: string, key: "name" | "description"): string | undefined {
  const match = metadata.match(new RegExp(`^${key}:[ \\t]*([^\\r\\n]*?)[ \\t]*\\r?$`, "m"));
  if (!match) {
    return undefined;
  }

  const value = match[1];
  if (!value) {
    return undefined;
  }

  const quote = value[0];
  return quote === '"' || quote === "'"
    ? value.endsWith(quote) && value.length >= 2
      ? value.slice(1, -1)
      : value
    : value;
}

function firstNonEmptyLine(content: string): string {
  return content.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
}
