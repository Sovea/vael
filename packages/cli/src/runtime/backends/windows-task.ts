import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  execManaged,
  type ProcessLivenessState,
  probeProcessLiveness,
  sendLocalControlCommand,
  terminateProcessTree,
} from "@vael/node";
import {
  type BackendRuntimeDeps,
  type BackendStartOutcome,
  type BackendStatusOutcome,
  defaultSleep,
  isUsingDefaultDataDir,
  type ManagedServiceSpec,
  resolveWindowsTaskName,
  type ServiceBackend,
  type WindowsProcessInfo,
  type WindowsProcessSnapshot,
  type WindowsTaskDeps,
} from "../types.js";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function quoteWinArg(arg: string): string {
  if (arg.length > 0 && /^[A-Za-z0-9_./:\\-]+$/.test(arg)) return arg;
  // Standard Win32 CommandLineToArgvW quoting: double backslashes before quotes and at string end.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

function toJScriptStringLiteral(value: string): string {
  return JSON.stringify(value).replace(/[^ -~]/g, (ch) => {
    return `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

export function windowsTaskXmlFilePath(spec: ManagedServiceSpec): string {
  return path.join(path.resolve(spec.dataDir), `${spec.kind}.task.xml`);
}

export function windowsTaskLauncherFilePath(spec: ManagedServiceSpec): string {
  return path.join(path.resolve(spec.dataDir), `${spec.kind}.launcher.js`);
}

export function resolveWscriptExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || "C:\\Windows";
  return `${systemRoot.replace(/[\\/]+$/, "")}\\System32\\wscript.exe`;
}

export function encodeWindowsTaskXml(xml: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
}

export function decodeWindowsTaskXml(buf: Buffer): string {
  if (buf.byteLength >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  return buf.toString("utf8");
}

export function resolveCurrentWindowsUserId(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const username = env.USERNAME?.trim();
  if (!username) return undefined;
  const domain = env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${username}` : username;
}

/**
 * Generates an ASCII-only WSH JScript launcher executed via `wscript.exe //B //NoLogo //E:JScript`.
 *
 * Why a `wscript.exe` JScript proxy instead of invoking `node.exe` directly from Task Scheduler:
 * - `node.exe` is a Console (`CUI`) subsystem binary; launching it directly under an `InteractiveToken`
 *   Task Scheduler session always spawns a visible console window (`<Hidden>true</Hidden>` only hides
 *   the task in the Task Scheduler UI).
 * - `wscript.exe` is a built-in, Microsoft-signed GUI (`IMAGE_SUBSYSTEM_WINDOWS_GUI`) host that calls
 *   `WshShell.Run(cmd, 0, true)` (`0 = SW_HIDE`, `true = wait synchronously`) and forwards the child's
 *   exact exit code via `WScript.Quit(exitCode)`, preserving `RestartOnFailure` and `Running` status
 *   with zero console window flash and without depending on deprecated VBScript.
 * - All string literals are encoded as pure ASCII (`\uXXXX` for non-ASCII paths) to remain immune to
 *   Windows OEM/ANSI code page differences.
 */
export function renderWindowsTaskLauncherScript(options: {
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath: string;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const resolvedLog = path.resolve(options.logPath);
  const commandLine = [
    quoteWinArg(options.nodeExecutable),
    quoteWinArg(options.entryScript),
    "--data-dir",
    quoteWinArg(resolvedDir),
    "--log-file",
    quoteWinArg(resolvedLog),
  ].join(" ");

  return [
    "// Auto-generated hidden service launcher for Windows Task Scheduler (WSH JScript).",
    'var shell = WScript.CreateObject("WScript.Shell");',
    "try {",
    `  shell.CurrentDirectory = ${toJScriptStringLiteral(resolvedDir)};`,
    `  var exitCode = shell.Run(${toJScriptStringLiteral(commandLine)}, 0, true);`,
    "  WScript.Quit(exitCode);",
    "} catch (err) {",
    "  WScript.Quit(1);",
    "}",
    "",
  ].join("\r\n");
}

/**
 * Generates a Windows Task Scheduler 1.2 XML definition for an unprivileged user-level
 * background service:
 * - UTF-16 declaration (written as UTF-16 LE with BOM, as required by `schtasks.exe /Create /XML`)
 * - No admin elevation required (InteractiveToken + LeastPrivilege, user-scoped LogonTrigger when `autostart` is true)
 * - Unlimited runtime (`ExecutionTimeLimit = PT0S`, overriding the 72h default)
 * - Automatic crash recovery (`RestartOnFailure` every 1 minute)
 * - Invokes `wscript.exe //B //NoLogo //E:JScript <launcherScript>` so `node.exe` starts completely hidden
 */
export function renderWindowsTaskXml(options: {
  description: string;
  launcherScript: string;
  dataDir: string;
  autostart: boolean;
  userId?: string;
  wscriptExecutable?: string;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const resolvedLauncher = path.resolve(options.launcherScript);
  const wscriptExe = options.wscriptExecutable ?? resolveWscriptExecutable();
  const args = `//B //NoLogo //E:JScript ${quoteWinArg(resolvedLauncher)}`;

  const userIdLine = options.userId ? `      <UserId>${escapeXml(options.userId)}</UserId>` : null;

  const triggersBlock = options.autostart
    ? [
        "  <Triggers>",
        "    <LogonTrigger>",
        "      <Enabled>true</Enabled>",
        ...(userIdLine ? [userIdLine] : []),
        "    </LogonTrigger>",
        "  </Triggers>",
      ].join("\r\n")
    : "  <Triggers />";

  const principalLines = [
    "  <Principals>",
    '    <Principal id="Author">',
    ...(userIdLine ? [userIdLine] : []),
    "      <LogonType>InteractiveToken</LogonType>",
    "      <RunLevel>LeastPrivilege</RunLevel>",
    "    </Principal>",
    "  </Principals>",
  ];

  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    "  <RegistrationInfo>",
    `    <Description>${escapeXml(options.description)}</Description>`,
    "  </RegistrationInfo>",
    triggersBlock,
    ...principalLines,
    "  <Settings>",
    "    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>",
    "    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>",
    "    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>",
    "    <AllowHardTerminate>true</AllowHardTerminate>",
    "    <StartWhenAvailable>true</StartWhenAvailable>",
    "    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>",
    "    <IdleSettings>",
    "      <StopOnIdleEnd>false</StopOnIdleEnd>",
    "      <RestartOnIdle>false</RestartOnIdle>",
    "    </IdleSettings>",
    "    <AllowStartOnDemand>true</AllowStartOnDemand>",
    "    <Enabled>true</Enabled>",
    "    <Hidden>true</Hidden>",
    "    <RunOnlyIfIdle>false</RunOnlyIfIdle>",
    "    <WakeToRun>false</WakeToRun>",
    "    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>",
    "    <Priority>7</Priority>",
    "    <RestartOnFailure>",
    "      <Interval>PT1M</Interval>",
    "      <Count>999</Count>",
    "    </RestartOnFailure>",
    "  </Settings>",
    '  <Actions Context="Author">',
    "    <Exec>",
    `      <Command>${escapeXml(wscriptExe)}</Command>`,
    `      <Arguments>${escapeXml(args)}</Arguments>`,
    `      <WorkingDirectory>${escapeXml(resolvedDir)}</WorkingDirectory>`,
    "    </Exec>",
    "  </Actions>",
    "</Task>",
    "",
  ].join("\r\n");
}

function defaultExecSchtasks(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execManaged("schtasks.exe", args, { platform: "win32", timeout: 15_000 });
}

async function readTaskXmlAutostart(xmlPath: string): Promise<boolean> {
  try {
    const raw = await readFile(xmlPath);
    const xml = decodeWindowsTaskXml(raw);
    return /<LogonTrigger>[\s\S]*?<Enabled>true<\/Enabled>[\s\S]*?<\/LogonTrigger>/.test(xml);
  } catch {
    return false;
  }
}

async function queryWindowsTaskState(
  taskName: string,
  deps?: WindowsTaskDeps,
): Promise<{ exists: boolean; running: boolean }> {
  const execSchtasks = deps?.execSchtasks ?? defaultExecSchtasks;
  try {
    const { stdout } = await execSchtasks(["/Query", "/TN", taskName, "/FO", "LIST"]);
    const running =
      /^(?:Status|状态|狀態|状態|Statut|Estado|상태|Состояние):\s*(?:Running|正在运行|正在執行|執行中|実行中|Wird ausgeführt|En cours|En ejecución|실행 중|Выполняется)$/im.test(
        stdout,
      );
    return { exists: true, running };
  } catch {
    return { exists: false, running: false };
  }
}

function normalizeWinPath(raw: string): string {
  const unquoted = raw.trim().replace(/^["']|["']$/g, "");
  return unquoted.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function splitWindowsCommandLine(commandLine: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inQuotes = false;
  let hasToken = false;

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (ch === undefined) break;

    if (ch === '"') {
      hasToken = true;
      if (inQuotes && commandLine[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
      continue;
    }

    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (hasToken) {
    tokens.push(current);
  }
  return tokens;
}

function extractDataDirArg(commandLine: string): string | null {
  const tokens = splitWindowsCommandLine(commandLine);
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok === "--data-dir") {
      const next = tokens[i + 1];
      return next ? next : null;
    }
    if (tok.startsWith("--data-dir=")) {
      const val = tok.slice("--data-dir=".length);
      return val ? val : null;
    }
  }
  return null;
}

/**
 * Parses `ConvertTo-Json` output from PowerShell `Get-CimInstance Win32_Process`.
 * PowerShell emits a single JSON object (not an array) when exactly one process matches.
 */
export function parseWindowsProcessListJson(stdout: string): WindowsProcessInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    const results: WindowsProcessInfo[] = [];
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const rec = row as Record<string, unknown>;
      const pid = typeof rec.ProcessId === "number" ? rec.ProcessId : Number(rec.ProcessId);
      const name = typeof rec.Name === "string" ? rec.Name : "";
      const commandLine = typeof rec.CommandLine === "string" ? rec.CommandLine : null;
      if (Number.isInteger(pid) && pid > 0 && name) {
        results.push({ pid, name, commandLine });
      }
    }
    return results;
  } catch {
    return [];
  }
}

/**
 * Parses `tasklist.exe /FO CSV /NH` output as a zero-PowerShell fallback for checking
 * whether a PID exists on Windows and what image name owns it.
 */
export function parseWindowsTasklistCsv(stdout: string): WindowsProcessInfo[] {
  const results: WindowsProcessInfo[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('"')) continue;
    const match = /^"([^"]+)","(\d+)"/.exec(line);
    if (!match) continue;
    const name = match[1]?.trim() ?? "";
    const pid = Number(match[2]);
    if (name && Number.isInteger(pid) && pid > 0) {
      results.push({ pid, name, commandLine: null });
    }
  }
  return results;
}

/**
 * Strictly identifies whether a Windows process belongs to `spec`:
 * - `wscript.exe` executing this service's generated `<kind>.launcher.js`, OR
 * - `node.exe` launched with `--data-dir` matching `path.resolve(spec.dataDir)`.
 *
 * Uses exact normalized path equality to avoid prefix collisions (e.g. `.vael` vs `.vael-node`)
 * and never touches unrelated `node.exe` processes.
 */
export function matchWindowsManagedProcess(
  proc: WindowsProcessInfo,
  spec: ManagedServiceSpec,
): boolean {
  if (!proc.commandLine || proc.pid === process.pid) return false;
  const lowerName = proc.name.trim().toLowerCase();

  if (lowerName === "wscript.exe") {
    const targetLauncher = normalizeWinPath(windowsTaskLauncherFilePath(spec));
    const tokens = splitWindowsCommandLine(proc.commandLine);
    return tokens.some((tok) => normalizeWinPath(tok) === targetLauncher);
  }

  if (lowerName === "node.exe") {
    const dataDirArg = extractDataDirArg(proc.commandLine);
    if (!dataDirArg) return false;
    return normalizeWinPath(dataDirArg) === normalizeWinPath(path.resolve(spec.dataDir));
  }

  return false;
}

function isManagedImageName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === "node.exe" || lower === "wscript.exe";
}

async function defaultListWindowsProcesses(
  spec: ManagedServiceSpec,
  pidsOfInterest: readonly number[],
): Promise<WindowsProcessSnapshot> {
  if ((spec.platform ?? process.platform) !== "win32") {
    return { available: false, processes: [] };
  }
  const extraPidFilters = Array.from(
    new Set(pidsOfInterest.filter((pid) => Number.isInteger(pid) && pid > 0)),
  ).map((pid) => `ProcessId=${pid}`);
  const filter = ["Name='node.exe'", "Name='wscript.exe'", ...extraPidFilters].join(" OR ");
  const psScript = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`;

  try {
    const { stdout } = await execManaged(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      { platform: "win32", timeout: 5_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const trimmed = stdout.trim();
    if (trimmed) {
      // Ensure stdout is valid JSON before trusting PowerShell output; otherwise fall through to tasklist
      JSON.parse(trimmed);
    }
    return { available: true, processes: parseWindowsProcessListJson(stdout) };
  } catch {
    // Fallback to native tasklist.exe when PowerShell is unavailable or restricted
    try {
      const { stdout } = await execManaged("tasklist.exe", ["/FO", "CSV", "/NH"], {
        platform: "win32",
        timeout: 5_000,
        maxBuffer: 2 * 1024 * 1024,
      });
      return { available: true, processes: parseWindowsTasklistCsv(stdout) };
    } catch {
      return { available: false, processes: [] };
    }
  }
}

async function defaultProbeControlStatus(
  spec: ManagedServiceSpec,
): Promise<{ pid: number; appVersion?: string | null } | null> {
  const res = await sendLocalControlCommand(spec.kind, spec.dataDir, "status", {
    timeoutMs: 1_500,
    platform: spec.platform ?? process.platform,
  });
  if (!res.reachable || !res.response.ok || !res.response.data) return null;
  const pid = res.response.data.pid;
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
  const appVersion =
    typeof res.response.data.appVersion === "string" ? res.response.data.appVersion : null;
  return { pid, appVersion };
}

function resolveLivenessProbe(deps?: WindowsTaskDeps): (pid: number) => ProcessLivenessState {
  if (deps?.probeLiveness) return deps.probeLiveness;
  if (deps?.isAlive) {
    const isAliveFn = deps.isAlive;
    return (pid) => (isAliveFn(pid) ? "alive" : "dead");
  }
  return probeProcessLiveness;
}

interface ReconciledWindowsPids {
  /** Confirmed alive processes owned by `spec` (`node.exe` listed ahead of `wscript.exe`). */
  managedPids: number[];
  /** Live PID reported directly by `spec`'s own Local Control IPC pipe. */
  ipcPid: number | null;
  /** Raw PID read from `<kind>.pid`, if any. */
  trackedPid: number | null;
  /** True when `<kind>.pid` exists but is confirmed dead, absent, or reused by another process. */
  staleTrackedPid: boolean;
  /** Tracked PIDs whose liveness returned `EPERM` and could not be verified via process table. */
  unverifiedPermissionDeniedPids: number[];
}

async function fetchProcessSnapshot(
  spec: ManagedServiceSpec,
  pidsOfInterest: readonly number[],
  deps?: WindowsTaskDeps,
): Promise<WindowsProcessSnapshot> {
  if (deps?.listProcesses) {
    try {
      return await deps.listProcesses(spec, pidsOfInterest);
    } catch {
      return { available: false, processes: [] };
    }
  }
  if (deps?.findOrphanPids) {
    try {
      const orphanPids = await deps.findOrphanPids(spec);
      const resolvedDir = path.resolve(spec.dataDir);
      return {
        available: false,
        processes: orphanPids
          .filter((pid) => Number.isInteger(pid) && pid > 0)
          .map((pid) => ({
            pid,
            name: "node.exe",
            commandLine: `node.exe --data-dir "${resolvedDir}"`,
          })),
      };
    } catch {
      return { available: false, processes: [] };
    }
  }
  return await defaultListWindowsProcesses(spec, pidsOfInterest);
}

/**
 * Reconciles `<kind>.pid`, Local Control IPC status, and the Windows process table:
 * - Treats `EPERM` from `process.kill(pid, 0)` as inconclusive and verifies existence/identity
 *   against the Windows process table.
 * - Detects stale PID files (absent process) and PID reuse (PID owned by an unrelated process).
 * - Preserves conservative behavior when process enumeration is unavailable.
 */
async function reconcileManagedWindowsPids(
  spec: ManagedServiceSpec,
  deps?: WindowsTaskDeps,
): Promise<ReconciledWindowsPids> {
  const probeLiveness = resolveLivenessProbe(deps);
  const probeControl = deps?.probeControlStatus ?? defaultProbeControlStatus;

  const managedSet = new Set<number>();
  const unverifiedPermissionDeniedSet = new Set<number>();
  const trackedPid = await spec.readPid();

  let ipcPid: number | null = null;
  try {
    const ipcStatus = await probeControl(spec);
    if (ipcStatus && ipcStatus.pid !== process.pid && probeLiveness(ipcStatus.pid) !== "dead") {
      ipcPid = ipcStatus.pid;
      managedSet.add(ipcStatus.pid);
    }
  } catch {
    // Ignore IPC probe errors
  }

  const pidsOfInterest = [trackedPid, ipcPid].filter(
    (pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0,
  );
  const snapshot = await fetchProcessSnapshot(spec, pidsOfInterest, deps);
  const procByPid = new Map<number, WindowsProcessInfo>();
  const matchedNodePids: number[] = [];
  const matchedWscriptPids: number[] = [];
  for (const proc of snapshot.processes) {
    procByPid.set(proc.pid, proc);
    if (
      proc.pid !== process.pid &&
      matchWindowsManagedProcess(proc, spec) &&
      probeLiveness(proc.pid) !== "dead"
    ) {
      if (proc.name.trim().toLowerCase() === "wscript.exe") {
        matchedWscriptPids.push(proc.pid);
      } else {
        matchedNodePids.push(proc.pid);
      }
    }
  }
  for (const pid of matchedNodePids) managedSet.add(pid);
  for (const pid of matchedWscriptPids) managedSet.add(pid);

  let staleTrackedPid = false;
  if (trackedPid !== null && trackedPid !== process.pid) {
    if (managedSet.has(trackedPid)) {
      // Confirmed ours via IPC or exact command-line match in process snapshot
      staleTrackedPid = false;
    } else {
      const liveness = probeLiveness(trackedPid);
      if (liveness === "dead") {
        staleTrackedPid = true;
      } else if (snapshot.available) {
        const proc = procByPid.get(trackedPid);
        if (!proc) {
          // Independent process enumeration confirms the PID does not exist (EPERM false positive).
          staleTrackedPid = true;
        } else if (!isManagedImageName(proc.name)) {
          // PID was reused by a completely different program/service (e.g. svchost.exe).
          staleTrackedPid = true;
        } else if (proc.commandLine !== null) {
          // Process is node.exe/wscript.exe with inspectable CommandLine that does NOT match spec.
          staleTrackedPid = true;
        } else if (liveness === "permission_denied") {
          // tasklist fallback saw node.exe/wscript.exe without CommandLine and kill(0) hit EPERM.
          unverifiedPermissionDeniedSet.add(trackedPid);
        } else {
          // tasklist fallback saw an accessible node.exe/wscript.exe without CommandLine;
          // treat conservatively as managed only if not proven unrelated.
          managedSet.add(trackedPid);
        }
      } else if (liveness === "permission_denied") {
        // Conservative: EPERM with no available process-table verification.
        unverifiedPermissionDeniedSet.add(trackedPid);
      } else {
        // Legacy fallback when process enumeration is unavailable and kill(0) succeeded.
        managedSet.add(trackedPid);
      }
    }
  }

  return {
    managedPids: Array.from(managedSet),
    ipcPid,
    trackedPid,
    staleTrackedPid,
    unverifiedPermissionDeniedPids: Array.from(unverifiedPermissionDeniedSet),
  };
}

async function filterSurvivingManagedPids(
  spec: ManagedServiceSpec,
  pids: readonly number[],
  deps?: WindowsTaskDeps,
): Promise<{ confirmedAlive: number[]; unverifiedPermissionDenied: number[] }> {
  if (pids.length === 0) {
    return { confirmedAlive: [], unverifiedPermissionDenied: [] };
  }
  const probeLiveness = resolveLivenessProbe(deps);
  const directAlive: number[] = [];
  const needsVerification: number[] = [];

  for (const pid of pids) {
    const state = probeLiveness(pid);
    if (state === "alive") {
      directAlive.push(pid);
    } else if (state === "permission_denied") {
      needsVerification.push(pid);
    }
  }

  if (needsVerification.length === 0) {
    return { confirmedAlive: directAlive, unverifiedPermissionDenied: [] };
  }

  // Verify any EPERM PIDs against the Windows process table so exited zombie handles
  // or reused elevated PIDs never trigger false-positive termination failures.
  const snapshot = await fetchProcessSnapshot(spec, needsVerification, deps);
  if (!snapshot.available) {
    return {
      confirmedAlive: directAlive,
      unverifiedPermissionDenied: needsVerification,
    };
  }

  const procByPid = new Map<number, WindowsProcessInfo>();
  for (const proc of snapshot.processes) {
    procByPid.set(proc.pid, proc);
  }

  const confirmedAlive = [...directAlive];
  const unverifiedPermissionDenied: number[] = [];
  for (const pid of needsVerification) {
    const proc = procByPid.get(pid);
    if (!proc) continue; // Confirmed absent -> exited
    if (!isManagedImageName(proc.name)) continue; // PID reused by another image -> exited
    if (proc.commandLine !== null) {
      if (matchWindowsManagedProcess(proc, spec)) {
        confirmedAlive.push(pid);
      }
      continue;
    }
    unverifiedPermissionDenied.push(pid);
  }

  return { confirmedAlive, unverifiedPermissionDenied };
}

async function waitForManagedPidsExit(
  spec: ManagedServiceSpec,
  pids: readonly number[],
  timeoutMs: number,
  deps?: WindowsTaskDeps,
): Promise<{ confirmedAlive: number[]; unverifiedPermissionDenied: number[] }> {
  if (pids.length === 0) {
    return { confirmedAlive: [], unverifiedPermissionDenied: [] };
  }
  const sleep = deps?.sleep ?? defaultSleep;
  const now = deps?.now ?? Date.now;
  const deadline = now() + timeoutMs;

  let check = await filterSurvivingManagedPids(spec, pids, deps);
  while (
    (check.confirmedAlive.length > 0 || check.unverifiedPermissionDenied.length > 0) &&
    now() < deadline
  ) {
    await sleep(100);
    const remainingPids = [...check.confirmedAlive, ...check.unverifiedPermissionDenied];
    check = await filterSurvivingManagedPids(spec, remainingPids, deps);
  }
  return check;
}

async function stopWindowsTaskProcess(
  spec: ManagedServiceSpec,
  deps?: WindowsTaskDeps,
): Promise<boolean> {
  const taskName = resolveWindowsTaskName(spec);
  const execSchtasks = deps?.execSchtasks ?? defaultExecSchtasks;
  const sleep = deps?.sleep ?? defaultSleep;
  const now = deps?.now ?? Date.now;
  const terminatePid =
    deps?.terminatePid ??
    ((pid: number, timeoutMs: number) =>
      terminateProcessTree(pid, timeoutMs, {
        platform: spec.platform ?? process.platform,
        sleep,
        now,
      }));

  const initial = await reconcileManagedWindowsPids(spec, deps);
  if (initial.unverifiedPermissionDeniedPids.length > 0 && initial.managedPids.length === 0) {
    throw new Error(
      `Unable to verify whether existing ${spec.kind} process (pid=${initial.unverifiedPermissionDeniedPids.join(", ")}) is still running (received EPERM and process identity could not be confirmed). Verify the process manually or remove the stale PID file and retry.`,
    );
  }

  const trackedPids = new Set<number>(initial.managedPids);
  let stopped = false;

  // If the PID file was confirmed stale (absent or reused) and no managed process or task is live,
  // clean up the stale PID file immediately without attempting to kill unrelated PIDs.
  const initialTaskState = await queryWindowsTaskState(taskName, deps);
  if (trackedPids.size === 0 && !initialTaskState.running) {
    if (initial.staleTrackedPid || initial.trackedPid !== null) {
      await spec.clearPid();
    }
    return false;
  }

  // 1. Prefer graceful shutdown over Local Control IPC so the process exits cleanly with code 0
  //    (avoiding Task Scheduler's RestartOnFailure trigger).
  if (deps?.stopGracefully) {
    stopped = await deps.stopGracefully(spec);
  } else {
    const ipc = await sendLocalControlCommand(spec.kind, spec.dataDir, "shutdown", {
      timeoutMs: 2_000,
      platform: spec.platform ?? process.platform,
    });
    if (ipc.reachable && ipc.response.ok) {
      stopped = true;
    }
  }

  let waitRes = await waitForManagedPidsExit(spec, Array.from(trackedPids), 5_000, deps);

  // 2. Ensure Task Scheduler marks the task ended if it's still running (or if any managed
  //    process is still alive on a non-English locale where `schtasks /Query` output is localized).
  const state = await queryWindowsTaskState(taskName, deps);
  if (state.exists && (state.running || waitRes.confirmedAlive.length > 0)) {
    try {
      await execSchtasks(["/End", "/TN", taskName]);
      stopped = true;
      // Wait briefly for Task Scheduler to transition out of Running so a subsequent
      // `schtasks /Run` is not silently dropped by MultipleInstancesPolicy=IgnoreNew.
      const endDeadline = now() + 1_500;
      while (now() < endDeadline) {
        const postEnd = await queryWindowsTaskState(taskName, deps);
        if (!postEnd.running) break;
        await sleep(100);
      }
    } catch {
      // Already ended
    }
  }

  // 3. Re-scan for any orphaned child processes (e.g. `node.exe` left alive after `schtasks /End`
  //    killed `wscript.exe`, or when `node.pid` was missing/stale) and force-terminate confirmed
  //    managed survivors only (never terminating reused/unverified PIDs).
  const afterEnd = await reconcileManagedWindowsPids(spec, deps);
  for (const pid of afterEnd.managedPids) {
    trackedPids.add(pid);
  }
  const toTerminate = await filterSurvivingManagedPids(spec, Array.from(trackedPids), deps);
  for (const pid of toTerminate.confirmedAlive) {
    await terminatePid(pid, 3_000);
    stopped = true;
  }

  // 4. Verify all confirmed managed processes have actually exited before returning.
  waitRes = await waitForManagedPidsExit(spec, Array.from(trackedPids), 2_000, deps);
  if (waitRes.confirmedAlive.length > 0) {
    throw new Error(
      `Failed to terminate existing ${spec.kind} process (pid=${waitRes.confirmedAlive.join(", ")}) before restarting. Stop the process manually and retry.`,
    );
  }
  if (waitRes.unverifiedPermissionDenied.length > 0) {
    throw new Error(
      `Unable to confirm termination of ${spec.kind} process (pid=${waitRes.unverifiedPermissionDenied.join(", ")}) due to EPERM without process-table verification. Verify the process manually and retry.`,
    );
  }

  if (stopped || initial.staleTrackedPid || initial.trackedPid !== null) {
    await spec.clearPid();
  }
  return stopped;
}

export const windowsTaskBackend: ServiceBackend = {
  name: "windows-task",

  async isAvailable(spec: ManagedServiceSpec): Promise<boolean> {
    if (!isUsingDefaultDataDir(spec)) return false;
    return (spec.platform ?? process.platform) === "win32";
  },

  isInstalled(spec: ManagedServiceSpec): { installed: boolean; filePath: string | null } {
    if (!isUsingDefaultDataDir(spec)) return { installed: false, filePath: null };
    if ((spec.platform ?? process.platform) !== "win32") {
      return { installed: false, filePath: null };
    }
    const xmlPath = windowsTaskXmlFilePath(spec);
    return existsSync(xmlPath)
      ? { installed: true, filePath: xmlPath }
      : { installed: false, filePath: null };
  },

  async start(
    spec: ManagedServiceSpec,
    options: { autostart: boolean; deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const wdeps = options.deps?.windowsTaskDeps;
    const execSchtasks = wdeps?.execSchtasks ?? defaultExecSchtasks;
    const taskName = resolveWindowsTaskName(spec);
    const resolvedDir = path.resolve(spec.dataDir);
    await mkdir(resolvedDir, { recursive: true });

    // Gracefully stop and verify termination of any running/orphaned instance before launching.
    await stopWindowsTaskProcess(spec, wdeps);

    const xmlPath = windowsTaskXmlFilePath(spec);
    const launcherPath = windowsTaskLauncherFilePath(spec);
    const userId = resolveCurrentWindowsUserId();
    let effectiveAutostart = options.autostart;
    let lingerWarning: string | null = null;

    await writeFile(
      launcherPath,
      renderWindowsTaskLauncherScript({
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
      }),
      "utf8",
    );

    const writeXml = async (autostart: boolean) => {
      const xmlContent = renderWindowsTaskXml({
        description: spec.description,
        launcherScript: launcherPath,
        dataDir: resolvedDir,
        autostart,
        userId,
      });
      await writeFile(xmlPath, encodeWindowsTaskXml(xmlContent));
    };

    await writeXml(effectiveAutostart);
    try {
      await execSchtasks(["/Create", "/TN", taskName, "/XML", xmlPath, "/F"]);
    } catch (firstErr) {
      if (!effectiveAutostart) {
        throw firstErr;
      }
      // On some Windows 10/11 non-elevated shells, Task Scheduler blocks LogonTrigger
      // creation with "Access is denied" (often localized in OEM code page). Retry as an
      // on-demand scheduled task so the service still runs under Task Scheduler supervision.
      await writeXml(false);
      try {
        await execSchtasks(["/Create", "/TN", taskName, "/XML", xmlPath, "/F"]);
        effectiveAutostart = false;
        lingerWarning =
          "Windows Task Scheduler denied creating a logon trigger without administrator privileges; started without auto-start on logon. Re-run from an elevated terminal (Run as Administrator) to enable auto-start.";
      } catch {
        throw firstErr;
      }
    }

    await execSchtasks(["/Run", "/TN", taskName]);

    const pid =
      (await spec.readPid()) ??
      (await (wdeps?.probeControlStatus ?? defaultProbeControlStatus)(spec))?.pid ??
      null;
    return {
      pid,
      autostart: effectiveAutostart,
      serviceFilePath: xmlPath,
      lingerWarning,
    };
  },

  async stop(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean }> {
    const stopped = await stopWindowsTaskProcess(spec, options?.deps?.windowsTaskDeps);
    return { stopped };
  },

  async restart(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStartOutcome> {
    const xmlPath = windowsTaskXmlFilePath(spec);
    const autostart = existsSync(xmlPath) ? await readTaskXmlAutostart(xmlPath) : true;
    return await this.start(spec, { autostart, deps: options?.deps });
  },

  async cleanup(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<{ stopped: boolean; removedServiceFile: string | null }> {
    const wdeps = options?.deps?.windowsTaskDeps;
    const execSchtasks = wdeps?.execSchtasks ?? defaultExecSchtasks;
    const taskName = resolveWindowsTaskName(spec);
    const stopped = await stopWindowsTaskProcess(spec, wdeps);

    try {
      await execSchtasks(["/Delete", "/TN", taskName, "/F"]);
    } catch {
      // Task may already be deleted
    }

    const xmlPath = windowsTaskXmlFilePath(spec);
    const launcherPath = windowsTaskLauncherFilePath(spec);
    let removedServiceFile: string | null = null;
    if (existsSync(xmlPath)) {
      await rm(xmlPath, { force: true });
      removedServiceFile = xmlPath;
    }
    if (existsSync(launcherPath)) {
      await rm(launcherPath, { force: true });
    }
    return { stopped, removedServiceFile };
  },

  async status(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStatusOutcome> {
    const wdeps = options?.deps?.windowsTaskDeps;
    const xmlPath = windowsTaskXmlFilePath(spec);
    const reconciled = await reconcileManagedWindowsPids(spec, wdeps);
    const query = await queryWindowsTaskState(resolveWindowsTaskName(spec), wdeps);
    const fileExists = existsSync(xmlPath);
    const autostart = fileExists ? await readTaskXmlAutostart(xmlPath) : false;

    if (reconciled.staleTrackedPid && reconciled.managedPids.length === 0 && !query.running) {
      await spec.clearPid();
    }

    const livePid = reconciled.ipcPid ?? reconciled.managedPids[0] ?? null;
    const running = livePid !== null || query.running;

    return {
      running,
      pid: livePid,
      serviceInstalled: fileExists || query.exists,
      serviceFilePath: fileExists ? xmlPath : null,
      autostart,
      lingerWarning: null,
    };
  },
};
