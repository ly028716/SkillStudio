import { MAX_RULE_BYTES, type RuleFormat } from "@skillstudio/contracts";

export interface RuleDraftValidation {
  byteLength: number;
  lineCount: number;
  error: string | null;
  warning: string | null;
}

export function validateRuleDraft(format: RuleFormat, content: string): RuleDraftValidation {
  const byteLength = new TextEncoder().encode(content).byteLength;
  const lineCount = content === "" ? 1 : content.split(/\r\n|\r|\n/).length;
  const error = byteLength > MAX_RULE_BYTES ? "正文超过 1 MiB，无法保存。" : null;
  let warning: string | null = null;
  if (format === "skill") {
    const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
    const opening = /^---\r?\n/.exec(text);
    const closing = opening === null ? null : /(?:^|\n)---\r?(?:\n|$)/.exec(text.slice(opening[0].length));
    const frontmatter = opening === null || closing === null
      ? ""
      : text.slice(opening[0].length, opening[0].length + closing.index);
    const hasName = /^name:\s*\S.*$/m.test(frontmatter);
    const hasDescription = /^description:\s*\S.*$/m.test(frontmatter);
    if (!hasName || !hasDescription) warning = "Skill 转换需要闭合的 --- frontmatter，以及非空 name 和 description；此提示不阻止保存。";
  }
  return { byteLength, lineCount, error, warning };
}
