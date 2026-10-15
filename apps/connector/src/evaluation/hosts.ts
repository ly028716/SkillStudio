import { spawn } from "node:child_process";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { EvaluationHost } from "@skillstudio/contracts";

export interface HostCommand { executable: string; prefix: string[]; version: string; authentication: "ready" | "blocked" | "unknown" }

async function regularFile(candidate: string): Promise<boolean> {
  try { const stat = await lstat(candidate); return stat.isFile() && !stat.isSymbolicLink(); } catch { return false; }
}

function capture(executable: string, args: string[], timeoutMs = 5000): Promise<{ code: number | null; stdout: string; stderr: string }> {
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

export async function discoverHostCommand(host: EvaluationHost): Promise<HostCommand | null> {
  if (process.platform !== "win32") return null;
  const name = host === "codex" ? "codex" : "claude";
  let paths: string[];
  try {
    const found = await capture("where.exe", [name]);
    paths = found.code === 0 ? found.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
  } catch { return null; }
  const commands: Array<{ executable: string; prefix: string[] }> = [];
  for (const found of paths) {
    if (found.toLowerCase().endsWith(".exe")) commands.push({ executable: found, prefix: [] });
    if (!found.toLowerCase().endsWith(".cmd")) continue;
    const base = path.dirname(found);
    if (host === "codex") commands.push({ executable: process.execPath, prefix: [path.join(base, "node_modules", "@openai", "codex", "bin", "codex.js")] });
    else commands.push({ executable: path.join(base, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), prefix: [] });
  }
  for (const candidate of commands) {
    if (!await regularFile(candidate.executable) || candidate.prefix.some((item) => !path.isAbsolute(item))) continue;
    if (candidate.prefix.length && !await regularFile(candidate.prefix[0]!)) continue;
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
