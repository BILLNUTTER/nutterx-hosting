import { spawn, exec, execSync, type ChildProcess } from "child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, rm, rmSync } from "fs";
import net from "net";
import path from "path";
import os from "os";
import { EventEmitter } from "events";
import { randomUUID } from "crypto";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { connectMongo as connectDb, db, apps, logs, eq, or, pruneOldLogs } from "@workspace/mongo";
import type { IApp as App } from "@workspace/mongo";
import { decrypt } from "../lib/crypto.js";

export interface LogEvent {
  line: string;
  stream: "stdout" | "stderr" | "system";
  timestamp: Date;
}

const logBus = new EventEmitter();
logBus.setMaxListeners(200);

export function subscribeToLogs(appId: string, cb: (ev: LogEvent) => void): () => void {
  logBus.on(appId, cb);
  return () => logBus.off(appId, cb);
}

const APPS_DIR = process.env.APPS_DIR ?? path.join(os.homedir(), ".nutterx-apps");
const NPM_CACHE_DIR = path.join(os.tmpdir(), "nutterx-npm-cache");
const PNPM_STORE_DIR = path.join(os.tmpdir(), "nutterx-pnpm-store");

let _pythonPath: string | null = null;
function getPythonPath(): Promise<string> {
  if (_pythonPath !== null) return Promise.resolve(_pythonPath);
  return new Promise((resolve) => {
    exec("which python3 || which python", (err, stdout) => {
      _pythonPath = err ? "" : stdout.trim();
      resolve(_pythonPath);
    });
  });
}

interface RunningProcess {
  process: ChildProcess;
  appId: string;
  restartCount: number;
  stopped: boolean;
}

const processes = new Map<string, RunningProcess>();
const buildProcs = new Map<string, ChildProcess>();
const stopRequested = new Set<string>();
const installingApps = new Set<string>();

const NPM_GLOBAL_BIN = (() => {
  try {
    return execSync("npm root -g", { encoding: "utf8" }).trim().replace(/node_modules$/, "bin");
  } catch {
    return "";
  }
})();

function getAppDir(slug: string): string {
  if (!existsSync(APPS_DIR)) mkdirSync(APPS_DIR, { recursive: true });
  return path.join(APPS_DIR, slug);
}

function removeDir(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    rm(dir, { recursive: true, force: true }, (err) => err ? reject(err) : resolve());
  });
}

export async function removeAppFiles(slug: string): Promise<void> {
  const appsRoot = path.resolve(APPS_DIR);
  const appDir = path.resolve(appsRoot, slug);
  if (path.dirname(appDir) !== appsRoot) {
    throw new Error("Invalid app directory");
  }
  await removeDir(appDir);
}

function terminateChildProcess(proc: ChildProcess, graceMs = 5_000): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve();

  return new Promise((resolve) => {
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      if (graceTimer) clearTimeout(graceTimer);
      if (forceTimer) clearTimeout(forceTimer);
      proc.off("close", finish);
      resolve();
    };

    proc.once("close", finish);
    killProcessTree(proc, "SIGTERM");
    graceTimer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        killProcessTree(proc, "SIGKILL");
        forceTimer = setTimeout(finish, 1_000);
      } else {
        finish();
      }
    }, graceMs);
  });
}

async function downloadGithubArchive(app: App, branch: string, appDir: string): Promise<void> {
  let repoUrl: URL;
  try {
    repoUrl = new URL(app.repoUrl);
  } catch {
    throw new Error("Automatic source downloads require an HTTPS GitHub repository URL.");
  }
  if (repoUrl.protocol !== "https:" || repoUrl.hostname.toLowerCase() !== "github.com") {
    throw new Error("Automatic source downloads require an HTTPS GitHub repository URL.");
  }

  const [owner, rawRepo] = repoUrl.pathname.split("/").filter(Boolean);
  const repo = rawRepo?.replace(/\.git$/i, "");
  if (!owner || !repo) throw new Error("The GitHub repository URL is invalid.");

  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const archiveUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodedBranch}`;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "NutterxHosting",
  };
  if (app.pat) headers.Authorization = `Bearer ${app.pat}`;

  const response = await fetch(archiveUrl, { headers, redirect: "follow" });
  if (!response.ok) {
    throw new Error(`GitHub could not provide this repository archive (HTTP ${response.status}). Check the repository, branch, and private-repository access.`);
  }
  if (!response.body) throw new Error("GitHub returned an empty repository archive.");

  const archivePath = path.join(os.tmpdir(), `nutterx-${randomUUID()}.tar.gz`);
  try {
    await pipeline(
      Readable.fromWeb(response.body as import("stream/web").ReadableStream),
      createWriteStream(archivePath),
    );
    mkdirSync(appDir, { recursive: true });
    await runCommand(
      "tar",
      ["-xzf", archivePath, "--strip-components=1", "--no-same-owner", "--no-same-permissions", "-C", appDir],
      os.homedir(),
      app.id,
    );
  } finally {
    rmSync(archivePath, { force: true });
  }
}

const PORT_RANGE_START = 4000;
const PORT_RANGE_END   = 5999;
const COMMAND_TIMEOUT_MS = 15 * 60 * 1000;
const PLATFORM_ENV_KEYS = new Set([
  "PATH", "HOME", "USER", "TMPDIR", "TEMP", "TMP", "LANG", "LC_ALL",
]);
const reservedPorts = new Set<number>();

function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once("error", () => resolve(false));
    s.once("listening", () => { s.close(() => resolve(true)); });
    s.listen(port, "0.0.0.0");
  });
}

async function findFreePort(): Promise<number> {
  for (let p = PORT_RANGE_START; p <= PORT_RANGE_END; p++) {
    if (!reservedPorts.has(p) && await isPortFree(p)) {
      reservedPorts.add(p);
      return p;
    }
  }
  throw new Error(`No free port found in range ${PORT_RANGE_START}–${PORT_RANGE_END}`);
}

function splitCommand(command: string): string[] {
  const tokens: string[] = [];
  const tokenPattern = /"([^"]*)"|'([^']*)'|([^\s]+)/g;
  for (const match of command.matchAll(tokenPattern)) {
    tokens.push(match[1] ?? match[2] ?? match[3]);
  }
  return tokens;
}

function killProcessTree(proc: ChildProcess, signal: NodeJS.Signals): void {
  if (proc.pid && process.platform !== "win32") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {}
  }
  try { proc.kill(signal); } catch {}
}

async function writeLog(appId: string, line: string, stream: "stdout" | "stderr" | "system") {
  const timestamp = new Date();
  logBus.emit(appId, { line, stream, timestamp } satisfies LogEvent);
  try {
    await connectDb();
    await db.insert(logs).values({ appId, line, stream, timestamp });
    // Trim old logs: keep at most 500 per app (fire-and-forget)
    void pruneOldLogs(appId, 500).catch((error) => {
      console.warn("[logs] Failed to prune old MongoDB log rows", error);
    });
  } catch (error) {
    console.warn("[logs] Failed to persist MongoDB log row", error);
  }
}

export type AppStatus = "idle" | "installing" | "running" | "stopped" | "crashed" | "error";

async function setStatus(appId: string, status: AppStatus, errorMessage?: string) {
  await connectDb();
  const update: Record<string, unknown> = { status, updatedAt: new Date() };
  if (errorMessage !== undefined) update.errorMessage = errorMessage;
  if (status === "running") update.lastDeployedAt = new Date();
  await db.update(apps).set(update as any).where(eq(apps.id, appId));
}

function detectPackageManager(appDir: string): string {
  if (existsSync(path.join(appDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(path.join(appDir, "yarn.lock"))) return "yarn";
  const packageJsonPath = path.join(appDir, "package.json");
  if (existsSync(packageJsonPath)) {
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8")) as {
        packageManager?: unknown;
      };
      if (typeof packageJson.packageManager === "string") {
        const manager = packageJson.packageManager.split("@")[0];
        if (manager === "npm" || manager === "pnpm" || manager === "yarn") return manager;
      }
    } catch {
      // Fall back to npm if package.json cannot be parsed.
    }
  }
  return "npm";
}

function emitLines(appId: string, chunk: Buffer, stream: "stdout" | "stderr" | "system") {
  const lines = chunk.toString().split(/\r?\n|\r/).filter((l) => l.trim());
  for (const line of lines) writeLog(appId, line, stream).catch(() => {});
}

async function runCommand(cmd: string, args: string[], cwd: string, appId: string, env?: Record<string, string>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stopRequested.has(appId)) { reject(new Error("Build cancelled by user")); return; }
    const proc = spawn(cmd, args, {
      cwd,
      env: env ?? process.env,
      shell: true,
      detached: process.platform !== "win32",
    });
    let stderrTail = "";
    buildProcs.set(appId, proc);
    proc.stdout?.on("data", (d: Buffer) => emitLines(appId, d, "system"));
    proc.stderr?.on("data", (d: Buffer) => {
      stderrTail = `${stderrTail}${d.toString()}`.slice(-8_000);
      emitLines(appId, d, "stderr");
    });
    proc.on("close", (code) => {
      buildProcs.delete(appId);
      if (code === 0) resolve();
      else if (code === null && stopRequested.has(appId)) reject(new Error("Build cancelled by user"));
      else if (/Blocked by Security Policy|package-firewall\.replit\.internal|Socket Security Policy/i.test(stderrTail)) {
        reject(new Error("Dependency installation was blocked by Replit's package security policy. Review the denied package in Console Logs, update it in the repository, then retry."));
      }
      else if (code === 127) {
        const missingCommand = stderrTail.match(/(?:^|\n)(?:\/bin\/sh|sh):\s*\d+:\s*([^:\s]+):\s*(?:not found|command not found)/i)?.[1];
        reject(new Error(
          missingCommand
            ? `Command "${missingCommand}" is not installed on the host. Install it in the server runtime, then retry.`
            : "A required deployment command was not found (exit code 127). Check that Git and the repository's package manager are installed on the host.",
        ));
      }
      else reject(new Error(`Process exited with code ${code}`));
    });
    proc.on("error", (err) => { buildProcs.delete(appId); reject(err); });
  });
}

function checkAbort(appId: string): boolean {
  return stopRequested.has(appId);
}

/** Write status to DB with exponential back-off. Never throws — logs on total failure. */
async function setStatusRetrying(appId: string, status: AppStatus, errorMessage?: string): Promise<void> {
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      await setStatus(appId, status, errorMessage);
      return;
    } catch {
      if (attempt < 7) {
        await new Promise<void>((r) => setTimeout(r, Math.min(500 * 2 ** attempt, 20000)));
      }
    }
  }
  console.error(`[status] Gave up setting ${appId} → ${status} after 8 attempts`);
}

/** Shared helper: assign port, build env, spawn process, watch for crashes. */
async function spawnProcess(app: App, appDir: string, pm: string): Promise<void> {
  const appId = app.id;

  // Assign / reuse port
  let assignedPort = app.port ?? 0;
  if (!assignedPort) {
    assignedPort = await findFreePort();
    await db.update(apps).set({ port: assignedPort, updatedAt: new Date() }).where(eq(apps.id, appId));
  }
  await writeLog(appId, `Assigned port: ${assignedPort}`, "system");

  // Build runtime env — restore production NODE_ENV for the running app
  const extraPaths = [NPM_GLOBAL_BIN, "/usr/local/bin", "/usr/bin"].filter(Boolean).join(":");
  const envVars: Record<string, string> = { ...process.env } as Record<string, string>;
  envVars["PATH"] = `${extraPaths}:${envVars["PATH"] ?? ""}`;
  for (const envVar of (app.envVars ?? [])) {
    try { envVars[envVar.key] = decrypt(envVar.value); }
    catch { envVars[envVar.key] = envVar.value; }
  }
  // PORT always wins — overrides anything in app env vars or process.env
  envVars["PORT"] = String(assignedPort);

  // Resolve start command
  let startCmd = app.startCommand;
  if (!startCmd) {
    startCmd = existsSync(path.join(appDir, "package.json")) ? `${pm} start` : "node index.js";
  }
  const pm2Match = startCmd.trim().match(/^pm2\s+start\s+([\w./\\-]+(?:\.[cm]?js)?)\s*(.*)/i);
  if (pm2Match) {
    const script = pm2Match[1];
    if (!script.includes("config.js") && !script.includes("ecosystem")) {
      const oldCmd = startCmd;
      startCmd = `node ${script}`;
      await writeLog(appId, `Converted "${oldCmd}" → "${startCmd}" for proper process control`, "system");
    }
  }

  const [startBin, ...startArgs] = startCmd.split(" ");
  await writeLog(appId, `Starting app with: ${startCmd}`, "system");

  // Spawn first — never let a DB write block the process from starting
  installingApps.delete(appId);
  const proc = spawn(startBin, startArgs, {
    cwd: appDir,
    env: envVars,
    shell: true,
    detached: process.platform !== "win32",
  });
  const entry: RunningProcess = { process: proc, appId, restartCount: 0, stopped: false };
  processes.set(appId, entry);

  // Update DB status in background with retries (500ms → 1s → 2s → … → 20s)
  setStatusRetrying(appId, "running").catch(() => {});

  proc.stdout?.on("data", (d: Buffer) => { writeLog(appId, d.toString().trimEnd(), "stdout").catch(() => {}); });
  proc.stderr?.on("data", (d: Buffer) => { writeLog(appId, d.toString().trimEnd(), "stderr").catch(() => {}); });

  proc.on("close", async (code) => {
    const current = processes.get(appId);
    if (!current || current.stopped) {
      processes.delete(appId);
      setStatusRetrying(appId, "stopped").catch(() => {});
      await writeLog(appId, `App stopped (exit code: ${code})`, "system");
      return;
    }
    await writeLog(appId, `App crashed (exit code: ${code})`, "system");
    const [freshApp] = await db.select({ autoRestart: apps.autoRestart }).from(apps).where(eq(apps.id, appId)).limit(1);
    if (freshApp?.autoRestart && current.restartCount < 5) {
      current.restartCount++;
      await writeLog(appId, `Auto-restarting (attempt ${current.restartCount}/5)...`, "system");
      processes.delete(appId);
      setTimeout(() => {
        startApp(appId).catch(async (e: Error) => {
          await writeLog(appId, `Auto-restart failed: ${e.message}`, "system");
          setStatusRetrying(appId, "crashed").catch(() => {});
        });
      }, 2000 * current.restartCount);
    } else {
      processes.delete(appId);
      setStatusRetrying(appId, "crashed").catch(() => {});
    }
  });

  proc.on("error", async (err) => {
    await writeLog(appId, `Process error: ${err.message}`, "system");
    processes.delete(appId);
    setStatusRetrying(appId, "error", err.message).catch(() => {});
  });
}

/**
 * Quick-start: re-spawn an already-deployed app without re-cloning or re-installing.
 * Falls back to a full startApp() if the app directory is missing or incomplete.
 */
async function quickStartApp(app: App): Promise<void> {
  const appId = app.id;
  const appDir = getAppDir(app.slug);

  // Determine if the app is already on disk and installed
  const hasPackageJson = existsSync(path.join(appDir, "package.json"));
  const hasNodeModules = existsSync(path.join(appDir, "node_modules"));
  const isReady = existsSync(appDir) && (!hasPackageJson || hasNodeModules);

  if (!isReady) {
    // Files missing — fall back to full deploy
    await writeLog(appId, "App files not found — running full install...", "system");
    return startApp(appId);
  }

  if (processes.has(appId) || installingApps.has(appId)) return;
  stopRequested.delete(appId);

  const pm = detectPackageManager(appDir);
  await writeLog(appId, `Resuming app from existing deployment...`, "system");
  await spawnProcess(app, appDir, pm);
}

export async function startApp(appId: string): Promise<void> {
  await connectDb();
  const [app] = await db.select().from(apps).where(eq(apps.id, appId)).limit(1);
  if (!app) throw new Error("App not found");

  if (processes.has(appId)) throw new Error("App is already running");
  if (installingApps.has(appId)) throw new Error("App is already installing");

  stopRequested.delete(appId);
  installingApps.add(appId);
  await setStatus(appId, "installing");
  await writeLog(appId, `Starting deployment for ${app.name}...`, "system");

  const appDir = getAppDir(app.slug);
  await removeDir(appDir);

  try {
    if (checkAbort(appId)) throw new Error("Build cancelled by user");

    const cloneUrl = app.pat
      ? app.repoUrl.replace("https://", `https://${app.pat}@`)
      : app.repoUrl;
    const branch = app.branch || "main";
    await writeLog(appId, `Cloning repository: ${app.repoUrl} (branch: ${branch})`, "system");
    try {
      await runCommand("git", ["clone", "--depth", "1", "--branch", branch, "--single-branch", cloneUrl, appDir], os.homedir(), appId);
    } catch (err) {
      if (!(err instanceof Error) || !err.message.startsWith('Command "git" is not installed')) throw err;
      await writeLog(appId, "Git is unavailable; downloading the selected GitHub branch automatically.", "system");
      await downloadGithubArchive(app, branch, appDir);
    }

    if (checkAbort(appId)) throw new Error("Build cancelled by user");

    const pm = detectPackageManager(appDir);
    const hasPackageLock = existsSync(path.join(appDir, "package-lock.json"));
    const hasPnpmLock    = existsSync(path.join(appDir, "pnpm-lock.yaml"));
    const hasYarnLock    = existsSync(path.join(appDir, "yarn.lock"));

    // Default: use ci/frozen-lockfile variant when lockfile is present (much faster)
    let installCmd = app.installCommand || (
      pm === "pnpm" ? "pnpm install" :
      pm === "yarn" ? "yarn install"  :
      hasPackageLock ? "npm ci" : "npm install"
    );

    if (/^\s*npm\s+ci(\s|$)/.test(installCmd)) {
      if (!/--ignore-scripts/.test(installCmd))  installCmd += " --ignore-scripts";
      if (!/--no-audit/.test(installCmd))        installCmd += " --no-audit";
      if (!/--no-fund/.test(installCmd))         installCmd += " --no-fund";
      if (!/--cache/.test(installCmd))           installCmd += ` --cache ${NPM_CACHE_DIR}`;
    } else if (/^\s*npm(\s|$)/.test(installCmd)) {
      if (!/--ignore-platform/.test(installCmd)) installCmd += " --ignore-platform";
      if (!/--no-audit/.test(installCmd))        installCmd += " --no-audit";
      if (!/--no-fund/.test(installCmd))         installCmd += " --no-fund";
      if (!/--prefer-offline/.test(installCmd))  installCmd += " --prefer-offline";
      if (!/--cache/.test(installCmd))           installCmd += ` --cache ${NPM_CACHE_DIR}`;
    } else if (/^\s*pnpm(\s|$)/.test(installCmd)) {
      if (!/--ignore-platform/.test(installCmd))  installCmd += " --ignore-platform";
      if (!/--store-dir/.test(installCmd))        installCmd += ` --store-dir ${PNPM_STORE_DIR}`;
      if (hasPnpmLock && !/--frozen-lockfile/.test(installCmd)) installCmd += " --frozen-lockfile";
      if (!hasPnpmLock && !/--prefer-offline/.test(installCmd)) installCmd += " --prefer-offline";
    } else if (/^\s*yarn(\s|$)/.test(installCmd)) {
      if (hasYarnLock && !/--frozen-lockfile/.test(installCmd)) installCmd += " --frozen-lockfile";
      if (!hasYarnLock && !/--prefer-offline/.test(installCmd)) installCmd += " --prefer-offline";
    }

    const pythonPath = await getPythonPath();
    // Augment PATH with common node/npm bin locations so install works on all hosts
    const extraPaths = [
      NPM_GLOBAL_BIN,
      "/usr/local/bin", "/usr/bin", "/usr/local/lib/node_modules/.bin",
    ].filter(Boolean).join(":");
    const installEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      // Force development so npm/pnpm/yarn install devDependencies even on Render
      NODE_ENV: "development",
      npm_config_ignore_platform: "true",
      PNPM_IGNORE_PLATFORM: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_prefer_offline: "true",
      PATH: `${extraPaths}:${process.env.PATH ?? ""}`,
      ...(pythonPath ? { npm_config_python: pythonPath, PYTHON: pythonPath } : {}),
    };

    const [installBin, ...installArgs] = installCmd.split(" ");
    await writeLog(appId, `Installing dependencies with: ${installCmd}`, "system");
    try {
      await runCommand(installBin, installArgs, appDir, appId, installEnv);
    } catch (installErr) {
      const errMsg = installErr instanceof Error ? installErr.message : String(installErr);
      await writeLog(appId, `Dependency install failed: ${errMsg}`, "stderr");
      if (/blocked by replit's package security policy/i.test(errMsg)) {
        await writeLog(appId, "Skipping the fallback install because the package security policy denied a dependency.", "system");
        throw installErr;
      }
      await writeLog(appId, `Retrying without native module compilation (--ignore-scripts)...`, "system");
      const fallbackArgs = [...installArgs, "--ignore-scripts"];
      await runCommand(installBin, fallbackArgs, appDir, appId, installEnv);
      await writeLog(appId, `Dependencies installed without native modules. Some features may use JS fallbacks.`, "system");
    }

    if (checkAbort(appId)) throw new Error("Build cancelled by user");

    await spawnProcess(app, appDir, pm);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const isCancelled = message === "Build cancelled by user";
    stopRequested.delete(appId);
    installingApps.delete(appId);
    buildProcs.delete(appId);
    if (isCancelled) {
      await writeLog(appId, "Deployment cancelled by user.", "system");
      setStatusRetrying(appId, "stopped").catch(() => {});
    } else {
      await writeLog(appId, `Deployment failed: ${message}`, "system");
      setStatusRetrying(appId, "error", message).catch(() => {});
      throw err;
    }
  }
}

export async function stopApp(appId: string): Promise<void> {
  stopRequested.add(appId);
  installingApps.delete(appId);

  const buildProc = buildProcs.get(appId);
  if (buildProc) {
    await terminateChildProcess(buildProc);
    buildProcs.delete(appId);
    await setStatus(appId, "stopped");
    return;
  }

  const entry = processes.get(appId);
  if (!entry) {
    await setStatus(appId, "stopped");
    return;
  }

  entry.stopped = true;
  await terminateChildProcess(entry.process);
  processes.delete(appId);
  await setStatus(appId, "stopped");
  await writeLog(appId, "App stopped by user", "system");
}

export async function deleteAppRuntime(app: Pick<App, "id" | "slug" | "port">): Promise<void> {
  await stopApp(app.id);
  await removeAppFiles(app.slug);
  if (app.port) reservedPorts.delete(app.port);
  stopRequested.delete(app.id);
  installingApps.delete(app.id);
  processes.delete(app.id);
  buildProcs.delete(app.id);
}

export async function restartApp(appId: string): Promise<void> {
  if (processes.has(appId) || buildProcs.has(appId)) {
    await stopApp(appId);
    await new Promise<void>((r) => setTimeout(r, 500));
  }
  await startApp(appId);
}

export function getProcessStatus(appId: string): boolean {
  return processes.has(appId);
}

export async function recoverApps(): Promise<void> {
  try {
    await connectDb();
    const staleApps = await db.select().from(apps).where(or(eq(apps.status, "running"), eq(apps.status, "installing")));
    if (staleApps.length === 0) return;

    await db.update(apps)
      .set({ status: "stopped", updatedAt: new Date() })
      .where(or(eq(apps.status, "running"), eq(apps.status, "installing")));

    console.info(`[recovery] Restarting ${staleApps.length} app(s) from previous session…`);

    for (let i = 0; i < staleApps.length; i++) {
      const app = staleApps[i];
      const delay = i * 3000;
      setTimeout(() => {
        // quickStartApp re-spawns from existing files (no clone/install) → status
        // goes directly to "running" without ever showing "installing"
        quickStartApp(app).catch((err: Error) => {
          console.error(`[recovery] Failed to restart ${app.slug}: ${err.message}`);
        });
      }, delay);
    }
  } catch (err) {
    console.error("[recovery] Error during app recovery:", err);
  }
}
