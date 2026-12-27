import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { EvaluationHost } from "@skillstudio/contracts";

export interface HostCommand { executable: string; prefix: string[]; version: string; authentication: "ready" | "blocked" | "unknown" }

export interface CaptureResult { code: number | null; stdout: string; stderr: string }

export interface DiscoverHostOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  capture?: (executable: string, args: string[], timeoutMs?: number) => Promise<CaptureResult>;
  resolveCandidates?: (host: EvaluationHost, platform: NodeJS.Platform, env: NodeJS.ProcessEnv) => Promise<Array<{ executable: string; prefix: string[] }>>;
}

async function regularExecutable(candidate: string, requireExecutableBit: boolean): Promise<string | null> {
  try {
    const resolved = await realpath(candidate);
    const info = await stat(resolved);
    if (!info.isFile()) return null;
    if (requireExecutableBit) await access(resolved, constants.X_OK);
    return resolved;
  } catch { return null; }
}

function defaultCapture(executable: string, args: string[], timeoutMs = 5000): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (data: Buffer) => { stdout = (stdout + data.toString("utf8")).slice(0, 65_536); });
    child.stderr.on("data", (data: Buffer) => { stderr = (stderr + data.toString("utf8")).slice(0, 65_536); });
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

async function resolveWindowsCandidates(host: EvaluationHost, capture: NonNullable<DiscoverHostOptions["capture"]>): Promise<Array<{ executable: string; prefix: string[] }>> {
  const name = host === "codex" ? "codex" : "claude";
  let paths: string[];
  try {
    const found = await capture("where.exe", [name]);
    paths = found.code === 0 ? found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  } catch { return []; }
  const commands: Array<{ executable: string; prefix: string[] }> = [];
  for (const found of paths) {
    if (found.toLowerCase().endsWith(".exe")) commands.push({ executable: found, prefix: [] });
    if (!found.toLowerCase().endsWith(".cmd")) continue;
    const base = path.dirname(found);
    if (host === "codex") commands.push({ executable: process.execPath, prefix: [path.join(base, "node_modules", "@openai", "codex", "bin", "codex.js")] });
    else commands.push({ executable: path.join(base, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), prefix: [] });
  }
  return commands;
}

async function resolvePosixCandidates(host: EvaluationHost, env: NodeJS.ProcessEnv): Promise<Array<{ executable: string; prefix: string[] }>> {
  const name = host === "codex" ? "codex" : "claude";
  const pathValue = env.PATH ?? "";
  const seen = new Set<string>();
  const commands: Array<{ executable: string; prefix: string[] }> = [];
  for (const directory of pathValue.split(path.delimiter)) {
    const trimmed = directory.trim();
    if (!trimmed) continue;
    const candidate = path.join(trimmed, name);
    const resolved = await regularExecutable(candidate, true);
    if (!resolved || seen.has(resolved)) continue;
    seen.add(resolved);
    commands.push({ executable: candidate, prefix: [] });
  }
  return commands;
}

export async function discoverHostCommand(host: EvaluationHost, options: DiscoverHostOptions = {}): Promise<HostCommand | null> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const capture = options.capture ?? defaultCapture;
  const isWindows = platform === "win32";
  const commands = options.resolveCandidates
    ? await options.resolveCandidates(host, platform, env)
    : isWindows
      ? await resolveWindowsCandidates(host, capture)
      : await resolvePosixCandidates(host, env);
  const seen = new Set<string>();
  for (const candidate of commands) {
    const resolvedExecutable = await regularExecutable(candidate.executable, !isWindows && options.resolveCandidates === undefined);
    if (!resolvedExecutable || candidate.prefix.some((item) => !path.isAbsolute(item))) continue;
    let validPrefix = true;
    for (const prefixItem of candidate.prefix) {
      if (!await regularExecutable(prefixItem, false)) { validPrefix = false; break; }
    }
    if (!validPrefix) continue;
    const dedupeKey = `${isWindows ? resolvedExecutable.toLowerCase() : resolvedExecutable}\0${candidate.prefix.join("\0")}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    try {
      const version = await capture(candidate.executable, [...candidate.prefix, "--version"]);
      const firstLine = version.stdout.trim().split(/\r?\n/)[0]?.trim();
      if (version.code !== 0 || !firstLine || firstLine.length > 200) continue;
      const help = await capture(candidate.executable, [...candidate.prefix, host === "codex" ? "exec" : "--help", ...(host === "codex" ? ["--help"] : [])]);
      const flags = host === "codex" ? ["--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check"]
        : ["--print", "--output-format", "--setting-sources", "--restricted", "--permission-prompts"];
      if (help.code === 0 && flags.every((flag) => help.stdout.includes(flag))) {
        let authentication: HostCommand["authentication"] = "unknown";
        try {
          const status = await capture(candidate.executable, [...candidate.prefix, ...(host === "codex" ? ["login", "status"] : ["auth", "status", "--json"])]);
          if (host === "codex") authentication = status.code === 0 ? "ready" : "blocked";
          else if (status.code !== 0) authentication = "blocked";
          else {
            const parsed = JSON.parse(status.stdout) as { loggedIn?: unknown };
            authentication = parsed.loggedIn === true ? "ready" : parsed.loggedIn === false ? "blocked" : "unknown";
          }
        } catch { authentication = "unknown"; }
        return { ...candidate, version: firstLine, authentication };
      }
    } catch { /* Try the next native executable. */ }
  }
  return null;
}
