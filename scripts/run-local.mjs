import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const shouldOpen = args.includes("--open");
const mode = args.find((arg) => !arg.startsWith("-")) ?? "development";
if (mode !== "development" && mode !== "production") {
  process.stderr.write("Usage: npm run dev [-- --open] | npm start [-- --open]\n");
  process.exit(2);
}

const productionFiles = ["apps/connector/dist/index.js", "apps/web/dist/index.html"];
if (mode === "production" && productionFiles.some((file) => !existsSync(path.join(repositoryRoot, file)))) {
  process.stderr.write("Production build is missing. Run `npm run build` first.\n");
  process.exit(1);
}

const environment = { ...process.env };
if (!environment.SKILLSTUDIO_BOOTSTRAP_TOKEN?.trim()) {
  environment.SKILLSTUDIO_BOOTSTRAP_TOKEN = randomBytes(32).toString("base64url");
}

const webUrl = mode === "development" ? "http://127.0.0.1:5173" : "http://127.0.0.1:4173";
const quickPairUrl = `${webUrl}/#bootstrap=${environment.SKILLSTUDIO_BOOTSTRAP_TOKEN}`;
process.stdout.write(`SkillStudio ${mode} mode\n`);
process.stdout.write(`Web: ${webUrl}\n`);
process.stdout.write("Connector: http://127.0.0.1:4317\n");
process.stdout.write(`Bootstrap token: ${environment.SKILLSTUDIO_BOOTSTRAP_TOKEN}\n`);
process.stdout.write(`Quick pair URL: ${quickPairUrl}\n`);
process.stdout.write("Stop both services with Ctrl+C.\n\n");

function openBrowser(targetUrl) {
  const opener = process.platform === "win32"
    ? { command: "cmd.exe", args: ["/c", "start", "", targetUrl] }
    : process.platform === "darwin"
      ? { command: "open", args: [targetUrl] }
      : { command: "xdg-open", args: [targetUrl] };
  const child = spawn(opener.command, opener.args, { detached: true, stdio: "ignore", windowsHide: true });
  child.once("error", () => {
    process.stderr.write(`Could not open browser automatically. Open: ${targetUrl}\n`);
  });
  child.unref();
}

const commands = mode === "development"
  ? [["dev:connector"], ["dev:web"]]
  : [["start:connector"], ["preview:web"]];
const npmCli = process.env.npm_execpath;
const children = new Set();
let stopping = false;
let exitCode = 0;
let openTimer = null;

function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  if (openTimer) clearTimeout(openTimer);
  for (const child of children) child.kill(signal);
  const forceStop = setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 5_000);
  forceStop.unref();
  if (children.size === 0) process.exitCode = exitCode;
}

process.once("SIGINT", () => { exitCode = 0; shutdown("SIGINT"); });
process.once("SIGTERM", () => { exitCode = 143; shutdown("SIGTERM"); });

for (const [script] of commands) {
  const executable = npmCli ? process.execPath : (process.platform === "win32" ? "npm.cmd" : "npm");
  const arguments_ = npmCli ? [npmCli, "run", script] : ["run", script];
  const child = spawn(executable, arguments_, {
    cwd: repositoryRoot,
    env: environment,
    stdio: "inherit",
    shell: !npmCli && process.platform === "win32",
  });
  children.add(child);
  child.once("error", (error) => {
    process.stderr.write(`Could not start ${script}: ${error.message}\n`);
    exitCode = 1;
    shutdown("SIGTERM");
  });
  child.once("exit", (code, signal) => {
    children.delete(child);
    if (!stopping) {
      exitCode = code ?? (signal ? 1 : 0);
      shutdown("SIGTERM");
    }
    if (stopping && children.size === 0) process.exitCode = exitCode;
  });
}

if (shouldOpen) {
  openTimer = setTimeout(() => {
    if (!stopping) openBrowser(quickPairUrl);
  }, 1500);
  openTimer.unref();
}
