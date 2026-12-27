/**
 * Zero-dependency subset YAML parser tailored for declarative evaluation configs.
 * Supports mappings, sequences (including sequences of mappings), inline arrays,
 * quoted/plain scalars, booleans, nulls, numbers, comments, and `|` / `>` block scalars.
 */

interface SourceLine {
  number: number;
  indent: number;
  text: string;
  raw: string;
}

function fail(lineNumber: number, message: string): never {
  throw new Error(`YAML 解析错误（第 ${lineNumber} 行）：${message}`);
}

function stripComment(line: string): string {
  let quote: "'" | '"' | null = null;
  let escaping = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaping) { escaping = false; continue; }
    if (ch === "\\" && quote === '"') { escaping = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]!))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function findMappingSeparator(text: string): number {
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let brackets = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (escaping) { escaping = false; continue; }
    if (ch === "\\" && quote === '"') { escaping = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "[" || ch === "{") { brackets += 1; continue; }
    if (ch === "]" || ch === "}") { brackets = Math.max(0, brackets - 1); continue; }
    if (brackets === 0 && ch === ":" && (i + 1 === text.length || /\s/.test(text[i + 1]!))) {
      return i;
    }
  }
  return -1;
}

function parseInlineArray(raw: string, lineNumber: number): unknown[] {
  if (!raw.endsWith("]")) fail(lineNumber, "内联数组未正确闭合 `]`。");
  const inner = raw.slice(1, -1).trim();
  if (inner === "") return [];
  const items: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let depth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]!;
    if (escaping) { current += ch; escaping = false; continue; }
    if (ch === "\\" && quote === '"') { current += ch; escaping = true; continue; }
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue; }
    if (ch === "[") { depth += 1; current += ch; continue; }
    if (ch === "]") { depth -= 1; current += ch; if (depth < 0) fail(lineNumber, "多余的 `]`。"); continue; }
    if (ch === "," && depth === 0) {
      items.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (quote !== null) fail(lineNumber, "内联数组中的引号未闭合。");
  if (depth !== 0) fail(lineNumber, "内联数组括号不匹配。");
  if (current.trim() !== "") items.push(current.trim());
  return items.map((item) => parseScalar(item, lineNumber));
}

function parseScalar(raw: string, lineNumber: number): unknown {
  const value = raw.trim();
  if (value === "") return "";
  if (value.startsWith("[")) return parseInlineArray(value, lineNumber);
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      fail(lineNumber, `双引号字符串语法无效：${value}`);
    }
  }
  if (value.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(value)) fail(lineNumber, `单引号字符串未闭合：${value}`);
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "null" || value === "~" || value === "Null" || value === "NULL") return null;
  if (value === "true" || value === "True" || value === "TRUE") return true;
  if (value === "false" || value === "False" || value === "FALSE") return false;
  if (/^-?(?:0|[1-9][0-9]*)$/.test(value)) return Number(value);
  if (/^-?(?:0|[1-9][0-9]*)\.[0-9]+$/.test(value)) return Number(value);
  return value;
}

function parseUnquotedKey(raw: string, lineNumber: number): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const parsed = parseScalar(trimmed, lineNumber);
    if (typeof parsed !== "string") fail(lineNumber, "对象键必须是字符串。");
    return parsed;
  }
  if (!trimmed) fail(lineNumber, "对象键不能为空。");
  return trimmed;
}

function prepareLines(source: string): SourceLine[] {
  const normalized = (source.startsWith("\uFEFF") ? source.slice(1) : source).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines: SourceLine[] = [];
  const rawLines = normalized.split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i]!;
    const number = i + 1;
    const indentMatch = /^([ \t]*)/.exec(raw);
    const leading = indentMatch?.[1] ?? "";
    if (leading.includes("\t")) fail(number, "缩进不支持 Tab，请使用空格。");
    const stripped = stripComment(raw);
    const text = stripped.slice(leading.length);
    if (text === "") continue;
    lines.push({ number, indent: leading.length, text, raw });
  }
  return lines;
}

class Parser {
  private index = 0;
  private readonly rawLines: string[];

  constructor(private readonly lines: SourceLine[], source: string) {
    this.rawLines = (source.startsWith("\uFEFF") ? source.slice(1) : source).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  }

  private peek(): SourceLine | undefined {
    return this.lines[this.index];
  }

  parseRoot(): unknown {
    const first = this.peek();
    if (!first) return {};
    const result = this.parseNode(first.indent);
    if (this.index < this.lines.length) {
      const extra = this.lines[this.index]!;
      fail(extra.number, "存在无法归属的缩进内容。");
    }
    return result;
  }

  private readBlockScalar(parentIndent: number, startLineNumber: number, style: "|" | ">"): string {
    const collected: string[] = [];
    let blockIndent: number | null = null;
    let rawIndex = startLineNumber; // 0-indexed next line after startLineNumber (1-indexed)
    while (rawIndex < this.rawLines.length) {
      const line = this.rawLines[rawIndex]!;
      const indentMatch = /^([ \t]*)/.exec(line);
      const leading = indentMatch?.[1] ?? "";
      const content = line.slice(leading.length);
      if (content.trim() === "") {
        collected.push("");
        rawIndex += 1;
        continue;
      }
      if (leading.includes("\t")) fail(rawIndex + 1, "多行文本块不支持 Tab 缩进。");
      if (leading.length <= parentIndent) break;
      if (blockIndent === null) blockIndent = leading.length;
      if (leading.length < blockIndent) break;
      collected.push(line.slice(blockIndent));
      rawIndex += 1;
    }
    while (collected.length > 0 && collected.at(-1) === "") collected.pop();
    // Advance token cursor past all lines consumed by this block scalar.
    while (this.index < this.lines.length && this.lines[this.index]!.number <= rawIndex) {
      this.index += 1;
    }
    if (style === "|") return collected.join("\n");
    const paragraphs: string[] = [];
    let current: string[] = [];
    for (const item of collected) {
      if (item === "") {
        if (current.length > 0) { paragraphs.push(current.join(" ")); current = []; }
        paragraphs.push("");
      } else {
        current.push(item.trim());
      }
    }
    if (current.length > 0) paragraphs.push(current.join(" "));
    return paragraphs.join("\n");
  }

  private parseNode(expectedIndent: number): unknown {
    const line = this.peek();
    if (!line) return null;
    if (line.text === "-" || line.text.startsWith("- ")) {
      return this.parseSequence(expectedIndent);
    }
    return this.parseMapping(expectedIndent);
  }

  private parseValueAfterKey(rawValue: string, keyIndent: number, lineNumber: number): unknown {
    const trimmed = rawValue.trim();
    if (trimmed === "|" || trimmed === "|-") return this.readBlockScalar(keyIndent, lineNumber, "|");
    if (trimmed === ">" || trimmed === ">-") return this.readBlockScalar(keyIndent, lineNumber, ">");
    if (trimmed === "") {
      const next = this.peek();
      if (next && next.indent > keyIndent) return this.parseNode(next.indent);
      if (next && next.indent === keyIndent && (next.text === "-" || next.text.startsWith("- "))) {
        return this.parseSequence(keyIndent);
      }
      return null;
    }
    return parseScalar(trimmed, lineNumber);
  }

  private parseMapping(indent: number, seed?: Record<string, unknown>): Record<string, unknown> {
    const obj: Record<string, unknown> = seed ?? {};
    while (this.index < this.lines.length) {
      const line = this.lines[this.index]!;
      if (line.indent < indent) break;
      if (line.indent > indent) fail(line.number, "缩进层级不一致。");
      if (line.text === "-" || line.text.startsWith("- ")) break;
      const sep = findMappingSeparator(line.text);
      if (sep < 0) fail(line.number, `无法识别的映射项：${line.text}`);
      const key = parseUnquotedKey(line.text.slice(0, sep), line.number);
      const rawValue = line.text.slice(sep + 1);
      this.index += 1;
      obj[key] = this.parseValueAfterKey(rawValue, indent, line.number);
    }
    return obj;
  }

  private parseSequence(indent: number): unknown[] {
    const items: unknown[] = [];
    while (this.index < this.lines.length) {
      const line = this.lines[this.index]!;
      if (line.indent < indent) break;
      if (line.indent > indent) fail(line.number, "列表项缩进不一致。");
      if (!(line.text === "-" || line.text.startsWith("- "))) break;
      const afterDash = line.text.slice(1);
      const leadingSpaces = /^(\s*)/.exec(afterDash)?.[1]?.length ?? 0;
      const rest = afterDash.slice(leadingSpaces);
      const itemIndent = indent + 1 + Math.max(1, leadingSpaces);
      this.index += 1;

      if (rest === "") {
        const next = this.peek();
        if (next && next.indent > indent) items.push(this.parseNode(next.indent));
        else items.push(null);
        continue;
      }

      if (rest === "|" || rest === "|-") {
        items.push(this.readBlockScalar(indent, line.number, "|"));
        continue;
      }
      if (rest === ">" || rest === ">-") {
        items.push(this.readBlockScalar(indent, line.number, ">"));
        continue;
      }

      const sep = findMappingSeparator(rest);
      if (sep >= 0) {
        const firstKey = parseUnquotedKey(rest.slice(0, sep), line.number);
        const rawValue = rest.slice(sep + 1);
        const obj: Record<string, unknown> = {};
        obj[firstKey] = this.parseValueAfterKey(rawValue, itemIndent, line.number);
        const next = this.peek();
        if (next && next.indent === itemIndent && !(next.text === "-" || next.text.startsWith("- "))) {
          this.parseMapping(itemIndent, obj);
        }
        items.push(obj);
      } else {
        items.push(parseScalar(rest, line.number));
      }
    }
    return items;
  }
}

export function parseYaml(source: string): unknown {
  const lines = prepareLines(source);
  return new Parser(lines, source).parseRoot();
}
