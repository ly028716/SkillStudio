import type { ConversionWarning, RuleFormat, SkillMetadata } from "@skillstudio/contracts";

export interface ConversionResult {
  content: string;
  warnings: ConversionWarning[];
  canConfirm: boolean;
}

function blocking(message: string, field?: string): ConversionResult {
  return { content: "", warnings: [{ kind: "blocking", message, ...(field ? { field } : {}) }], canConfirm: false };
}

function hostWarning(): ConversionWarning {
  return { kind: "host_semantics", message: "目标宿主的规则发现与生效语义可能不同。" };
}

function parseScalar(raw: string): string | null {
  const value = raw.trim();
  if (!value || value === "|" || value === ">") return null;
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return typeof parsed === "string" && validMetadata(parsed) ? parsed : null;
    } catch { return null; }
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) return null;
    const parsed = value.slice(1, -1).replace(/''/g, "'");
    return validMetadata(parsed) ? parsed : null;
  }
  if (/^[#\[\]{},&*!|>'"%@`]/.test(value) || /:\s|\s#/.test(value) || /^(?:null|~|true|false|yes|no|on|off|[-+]?\d+(?:\.\d+)?)$/i.test(value)) return null;
  return value;
}

function validMetadata(value: string): boolean {
  return value.trim().length > 0 && !/[\r\n\u0085\u2028\u2029]/.test(value);
}

function serializeScalar(value: string): string {
  return /^[\p{L}\p{N}_][\p{L}\p{N}_ .-]*$/u.test(value) &&
    !/^(?:null|true|false|yes|no|on|off|[-+]?\d+(?:\.\d+)?)$/i.test(value)
    ? value : JSON.stringify(value);
}

function readSkill(content: string): { metadata: SkillMetadata; body: string; newline: string; warnings: ConversionWarning[] } | ConversionResult {
  const text = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const opening = text.match(/^---(\r?\n)/);
  if (!opening) return blocking("Skill 缺少可识别的 frontmatter。");
  const newline = opening[1];
  if (newline === undefined) return blocking("Skill frontmatter 换行无法可靠解析。");
  const afterOpening = text.slice(opening[0].length);
  const closing = /(?:^|\n)---\r?(?:\n|$)/.exec(afterOpening);
  if (!closing || closing.index === undefined) return blocking("Skill frontmatter 未闭合。");
  const frontmatter = afterOpening.slice(0, closing.index);
  const body = afterOpening.slice(closing.index + closing[0].length);
  const values = new Map<string, string>();
  const warnings: ConversionWarning[] = [];
  for (const rawLine of frontmatter.split(/\r?\n/)) {
    const line = rawLine.replace(/\r$/, "");
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (!match) return blocking("Skill frontmatter 包含无法可靠解析的字段。");
    const field = match[1];
    const raw = match[2];
    if (field === undefined || raw === undefined) return blocking("Skill frontmatter 包含无法可靠解析的字段。");
    if (field === "name" || field === "description") {
      if (values.has(field)) return blocking(`Skill ${field} 字段重复。`, field);
      const parsed = parseScalar(raw);
      if (parsed === null) return blocking(`Skill ${field} 不是受支持的单行标量。`, field);
      values.set(field, parsed);
    } else {
      warnings.push({ kind: "unmapped_field", field, message: `Skill 字段 ${field} 无法映射到目标格式。` });
    }
  }
  const name = values.get("name");
  const description = values.get("description");
  if (!name || !description) return blocking("Skill 缺少 name 或 description 单行标量。");
  return { metadata: { name, description }, body, newline, warnings };
}

/** Pure, conservative conversion; callers own path checks, size limits and writes. */
export function convertRule(sourceFormat: RuleFormat, sourceContent: string, targetFormat: RuleFormat, skillMetadata?: SkillMetadata): ConversionResult {
  if (sourceFormat === targetFormat) return { content: sourceContent, warnings: [], canConfirm: true };
  if (sourceFormat === "skill") {
    const parsed = readSkill(sourceContent);
    if ("canConfirm" in parsed) return parsed;
    const { name, description } = parsed.metadata;
    const separator = parsed.newline;
    return {
      content: `# ${name}${separator}${separator}${description}${separator}${separator}${parsed.body}`,
      warnings: [hostWarning(), ...parsed.warnings],
      canConfirm: true,
    };
  }
  if (targetFormat === "skill") {
    if (!skillMetadata || !validMetadata(skillMetadata.name) || !validMetadata(skillMetadata.description)) {
      return blocking("转换为 Skill 需要有效的单行 name 和 description。");
    }
    return {
      content: `---\nname: ${serializeScalar(skillMetadata.name)}\ndescription: ${serializeScalar(skillMetadata.description)}\n---\n${sourceContent}`,
      warnings: [hostWarning()], canConfirm: true,
    };
  }
  return { content: sourceContent, warnings: [hostWarning()], canConfirm: true };
}
