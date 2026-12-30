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
import { spawnDetachedManagedService } from "./detached.js";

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

function resolveWindowsSystemBin(
  relativePath: string,
  fallback: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || "C:\\Windows";
  const candidate = `${systemRoot.replace(/[\\/]+$/, "")}\\${relativePath}`;
  return existsSync(candidate) ? candidate : fallback;
}

function defaultExecSchtasks(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return execManaged(resolveWindowsSystemBin("System32\\schtasks.exe", "schtasks.exe"), args, {
    platform: "win32",
    timeout: 15_000,
  });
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

export type WindowsTaskQueryState = "running" | "stopped" | "unknown";

const SCHTASKS_RUNNING_REGEX =
  /^(?:Status|状态|狀態|状態|Statut|Estado|상태|Состояние|Stato)\s*[:：]\s*(?:Running|正在运行|运行中|正在執行|執行中|実行中|Wird ausgeführt|En cours|En ejecución|In esecuzione|Em execução|실행 중|Выполняется)\s*$/im;

const SCHTASKS_STOPPED_REGEX =
  /^(?:Status|状态|狀態|状態|Statut|Estado|상태|Состояние|Stato)\s*[:：]\s*(?:Ready|Disabled|Could not start|就绪|准备就绪|已禁用|準備就緒|已停用|準備完了|無効|Bereit|Deaktiviert|Prêt|Désactivé|Listo|Deshabilitado|Pronto|Disabilitato|준비|사용 안 함|Готово|Отключено)\s*$/im;

/**
 * Parses `schtasks.exe /Query /FO LIST` or PowerShell `Get-ScheduledTask` state text
 * into a 3-state task status (`"running" | "stopped" | "unknown"`).
 */
export function parseWindowsTaskStateOutput(stdout: string): WindowsTaskQueryState {
  const trimmed = stdout.trim();
  if (!trimmed) return "unknown";
  if (/^Running$/i.test(trimmed) || SCHTASKS_RUNNING_REGEX.test(stdout)) {
    return "running";
  }
  if (/^(?:Ready|Disabled)$/i.test(trimmed) || SCHTASKS_STOPPED_REGEX.test(stdout)) {
    return "stopped";
  }
  return "unknown";
}

function resolveDefaultProcessQueryCommand(command: string): string {
  const lower = command.trim().toLowerCase();
  if (lower === "powershell.exe") {
    return resolveWindowsSystemBin("System32\\WindowsPowerShell\\v1.0\\powershell.exe", command);
  }
  if (lower === "tasklist.exe") {
    return resolveWindowsSystemBin("System32\\tasklist.exe", command);
  }
  return command;
}

function defaultExecProcessQuery(
  command: string,
  args: string[],
): Promise<{ stdout: string; stderr: string }> {
  return execManaged(resolveDefaultProcessQueryCommand(command), args, {
    platform: "win32",
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  });
}

async function queryWindowsTaskStateViaPowerShell(
  taskName: string,
  execQuery: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>,
): Promise<{ exists: boolean; running: boolean; state: WindowsTaskQueryState } | null> {
  const escapedName = taskName.replace(/'/g, "''");
  const psScript = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; (Get-ScheduledTask -TaskName '${escapedName}' -ErrorAction Stop).State.ToString()`;
  try {
    const { stdout } = await execQuery("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      psScript,
    ]);
    const state = parseWindowsTaskStateOutput(stdout);
    if (state === "unknown") return null;
    return { exists: true, running: state === "running", state };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/No MSFT_ScheduledTask objects found|cannot find/i.test(message)) {
      return { exists: false, running: false, state: "stopped" };
    }
    return null;
  }
}

async function queryWindowsTaskState(
  taskName: string,
  deps?: WindowsTaskDeps,
): Promise<{ exists: boolean; running: boolean; state: WindowsTaskQueryState }> {
  const execSchtasks = deps?.execSchtasks ?? defaultExecSchtasks;
  let schtasksExists = false;

  try {
    const { stdout } = await execSchtasks(["/Query", "/TN", taskName, "/FO", "LIST"]);
    schtasksExists = true;
    const state = parseWindowsTaskStateOutput(stdout);
    if (state !== "unknown") {
      return { exists: true, running: state === "running", state };
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    // When schtasks explicitly reports the task does not exist, treat as cleanly stopped.
    if (
      /cannot find the file specified|system cannot find|找不到指定的文件|找不到指定的檔案/i.test(
        message,
      )
    ) {
      return { exists: false, running: false, state: "stopped" };
    }
  }

  // Fallback to PowerShell `Get-ScheduledTask` (invariant English state enum) when `schtasks.exe`
  // failed (e.g. access denied / OEM encoding mismatch) or emitted an unrecognized localized status.
  // Skip real PowerShell when a unit test mocked `execSchtasks` without injecting `execProcessQuery`.
  if (!deps?.execSchtasks || deps.execProcessQuery) {
    const psResult = await queryWindowsTaskStateViaPowerShell(
      taskName,
      deps?.execProcessQuery ?? defaultExecProcessQuery,
    );
    if (psResult) {
      return psResult;
    }
  }

  return { exists: schtasksExists, running: false, state: "unknown" };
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
 * Strictly parses `ConvertTo-Json` output from PowerShell process queries (`Get-CimInstance`
 * or `[System.Diagnostics.Process]::GetProcesses()`).
 *
 * Returns `null` when the output is malformed JSON or does not match the expected object/array
 * schema so callers treat invalid/incomplete snapshots as unavailable rather than empty.
 * Skips PID 0 (Windows System Idle Process) without invalidating the snapshot.
 */
export function parseWindowsProcessListJsonStrict(stdout: string): WindowsProcessInfo[] | null {
  const trimmed = stdout.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object") {
    return null;
  }

  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const results: WindowsProcessInfo[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) {
      return null;
    }
    const rec = row as Record<string, unknown>;
    const rawPid = rec.ProcessId;
    if (
      typeof rawPid !== "number" &&
      !(typeof rawPid === "string" && /^\d+$/.test(rawPid.trim()))
    ) {
      return null;
    }
    const pid = typeof rawPid === "number" ? rawPid : Number(rawPid.trim());
    if (!Number.isInteger(pid) || pid < 0) {
      return null;
    }
    if (typeof rec.Name !== "string") {
      return null;
    }
    const name = rec.Name.trim();
    if (pid === 0) continue; // Ignore Windows System Idle Process
    if (!name) return null;
    const commandLine = typeof rec.CommandLine === "string" ? rec.CommandLine : null;
    results.push({ pid, name, commandLine });
  }
  return results;
}

/**
 * Parses `ConvertTo-Json` output from PowerShell `Get-CimInstance Win32_Process`.
 * PowerShell emits a single JSON object (not an array) when exactly one process matches.
 */
export function parseWindowsProcessListJson(stdout: string): WindowsProcessInfo[] {
  return parseWindowsProcessListJsonStrict(stdout) ?? [];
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

/**
 * Enumerates Windows processes using a 3-tier fallback chain designed for restricted environments:
 * 1. PowerShell `Get-CimInstance Win32_Process` (includes `CommandLine` for ownership matching)
 * 2. Native `tasklist.exe /FO CSV /NH` (process existence + image name, `commandLine: null`)
 * 3. PowerShell `.NET [System.Diagnostics.Process]::GetProcesses()` (process existence + image name, `commandLine: null`)
 *
 * Invalid, malformed, or unexpectedly empty unfiltered outputs are rejected and fall through
 * to the next tier; if all three tiers fail, `{ available: false, processes: [], source: "none" }`
 * is returned so callers preserve conservative behavior.
 */
export async function listWindowsProcesses(
  spec: ManagedServiceSpec,
  pidsOfInterest: readonly number[],
  deps?: Pick<WindowsTaskDeps, "execProcessQuery">,
): Promise<WindowsProcessSnapshot> {
  if ((spec.platform ?? process.platform) !== "win32") {
    return { available: false, processes: [], source: "none" };
  }
  const execQuery = deps?.execProcessQuery ?? defaultExecProcessQuery;

  const extraPidFilters = Array.from(
    new Set(pidsOfInterest.filter((pid) => Number.isInteger(pid) && pid > 0)),
  ).map((pid) => `ProcessId=${pid}`);
  const filter = ["Name='node.exe'", "Name='wscript.exe'", ...extraPidFilters].join(" OR ");
  const cimScript =
    `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ` +
    `$procs = try { @(Get-CimInstance Win32_Process -Filter "${filter}" -ErrorAction Stop | Select-Object ProcessId,Name,CommandLine) } ` +
    `catch { @(Get-WmiObject Win32_Process -Filter "${filter}" -ErrorAction Stop | Select-Object ProcessId,Name,CommandLine) }; ` +
    `$procs | ConvertTo-Json -Compress`;

  // Tier 1: CIM (full CommandLine visibility for strict ownership matching)
  try {
    const { stdout, stderr } = await execQuery("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      cimScript,
    ]);
    const trimmed = stdout.trim();
    if (trimmed || stderr.trim().length === 0) {
      const parsed = parseWindowsProcessListJsonStrict(stdout);
      if (parsed !== null) {
        return { available: true, processes: parsed, source: "cim" };
      }
    }
  } catch {
    // Fall through to native tasklist.exe
  }

  // Tier 2: Native tasklist.exe (existence + executable name only; unfiltered so empty output is invalid)
  try {
    const { stdout } = await execQuery("tasklist.exe", ["/FO", "CSV", "/NH"]);
    const parsed = parseWindowsTasklistCsv(stdout);
    if (parsed.length > 0) {
      return { available: true, processes: parsed, source: "tasklist" };
    }
  } catch {
    // Fall through to .NET System.Diagnostics.Process
  }

  // Tier 3: .NET System.Diagnostics.Process::GetProcesses() (works under restricted CIM/tasklist permissions;
  // establishes process existence + executable name only, never CommandLine ownership).
  const dotnetScript =
    "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; @([System.Diagnostics.Process]::GetProcesses() | ForEach-Object { $n = $_.ProcessName; [PSCustomObject]@{ ProcessId = $_.Id; Name = if ($n -and -not $n.EndsWith('.exe', [StringComparison]::OrdinalIgnoreCase)) { \"$n.exe\" } else { \"$n\" } } }) | ConvertTo-Json -Compress";
  try {
    const { stdout } = await execQuery("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      dotnetScript,
    ]);
    const parsed = parseWindowsProcessListJsonStrict(stdout);
    if (parsed !== null && parsed.length > 0) {
      return {
        available: true,
        processes: parsed.map((proc) => ({ pid: proc.pid, name: proc.name, commandLine: null })),
        source: "dotnet",
      };
    }
  } catch {
    // All enumeration methods failed
  }

  return { available: false, processes: [], source: "none" };
}

async function defaultProbeControlStatus(
  spec: ManagedServiceSpec,
): Promise<{ pid: number; appVersion?: string | null } | null> {
  const res = await sendLocalControlCommand(spec.kind, spec.dataDir, "status", {
    timeoutMs: 2_500,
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
  /** Live PID verified via `spec`'s own loopback HTTP `/health` endpoint when IPC was unavailable. */
  healthPid: number | null;
  /** Raw PID read from `<kind>.pid`, if any. */
  trackedPid: number | null;
  /** True when `<kind>.pid` exists but is confirmed dead, absent, or reused by another process. */
  staleTrackedPid: boolean;
  /**
   * Tracked PIDs confirmed to exist as a managed executable name (`node.exe` / `wscript.exe`),
   * but whose ownership could not be verified (no `CommandLine` and no Local Control IPC match).
   * Process name alone MUST NEVER authorize termination.
   */
  unverifiedExistingPids: number[];
  /** Tracked PIDs whose liveness returned `EPERM` and could not be verified because enumeration failed. */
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
      return { available: false, processes: [], source: "none" };
    }
  }
  if (deps?.findOrphanPids) {
    try {
      const orphanPids = await deps.findOrphanPids(spec);
      const resolvedDir = path.resolve(spec.dataDir);
      return {
        available: false,
        source: "none",
        processes: orphanPids
          .filter((pid) => Number.isInteger(pid) && pid > 0)
          .map((pid) => ({
            pid,
            name: "node.exe",
            commandLine: `node.exe --data-dir "${resolvedDir}"`,
          })),
      };
    } catch {
      return { available: false, processes: [], source: "none" };
    }
  }
  return await listWindowsProcesses(spec, pidsOfInterest, deps);
}

/**
 * Reconciles `<kind>.pid`, Local Control IPC status, and the Windows process table:
 * - Treats `EPERM` from `process.kill(pid, 0)` as inconclusive and verifies existence/identity
 *   against the Windows process table (CIM -> tasklist.exe -> .NET GetProcesses).
 * - Detects stale PID files (absent process) and PID reuse (PID owned by an unrelated process).
 * - Never authorizes termination from executable name alone when `CommandLine` and IPC are absent.
 * - Preserves conservative behavior when process enumeration is unavailable.
 */
async function reconcileManagedWindowsPids(
  spec: ManagedServiceSpec,
  deps?: WindowsTaskDeps,
): Promise<ReconciledWindowsPids> {
  const probeLiveness = resolveLivenessProbe(deps);
  const probeControl = deps?.probeControlStatus ?? defaultProbeControlStatus;

  const managedSet = new Set<number>();
  const unverifiedExistingSet = new Set<number>();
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

  let healthPid: number | null = null;
  if (ipcPid === null) {
    const probeHealth = deps?.probeHealthPid ?? spec.probeHealthPid;
    if (probeHealth) {
      try {
        const healthStatus = await probeHealth();
        if (
          healthStatus &&
          healthStatus.pid !== process.pid &&
          probeLiveness(healthStatus.pid) !== "dead" &&
          (healthStatus.strictIdentity === true ||
            (trackedPid !== null && healthStatus.pid === trackedPid))
        ) {
          healthPid = healthStatus.pid;
          managedSet.add(healthStatus.pid);
        }
      } catch {
        // Ignore HTTP health probe errors
      }
    }
  }

  const pidsOfInterest = [trackedPid, ipcPid, healthPid].filter(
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
        } else {
          // Process exists as node.exe/wscript.exe, but CommandLine is unavailable (tasklist / .NET
          // fallback) and Local Control IPC did not confirm ownership. Process name alone MUST NEVER
          // authorize termination -> preserve conservative behavior.
          unverifiedExistingSet.add(trackedPid);
        }
      } else if (liveness === "permission_denied") {
        // Conservative: EPERM with all process enumeration methods unavailable.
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
    healthPid,
    trackedPid,
    staleTrackedPid,
    unverifiedExistingPids: Array.from(unverifiedExistingSet),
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

  const probeLiveness = resolveLivenessProbe(deps);
  let initial = await reconcileManagedWindowsPids(spec, deps);
  let initialTaskState = await queryWindowsTaskState(taskName, deps);

  // If the tracked PID matches a managed executable name (node.exe / wscript.exe) or returned EPERM
  // while CIM/IPC/health verification was unavailable, check whether our own Windows Scheduled Task
  // is currently Running. Ending our named task via `schtasks /End` only terminates processes owned
  // by that task (never unrelated processes); if the tracked PID exits as a result, it was ours and
  // is now cleanly stopped.
  let endedUnverifiedTask = false;
  if (
    initial.managedPids.length === 0 &&
    (initial.unverifiedExistingPids.length > 0 ||
      initial.unverifiedPermissionDeniedPids.length > 0) &&
    initialTaskState.exists &&
    initialTaskState.running
  ) {
    try {
      await execSchtasks(["/End", "/TN", taskName]);
      endedUnverifiedTask = true;
      const unverifiedPids = [
        ...initial.unverifiedExistingPids,
        ...initial.unverifiedPermissionDeniedPids,
      ];
      const endDeadline = now() + 2_500;
      while (now() < endDeadline) {
        const postEndTask = await queryWindowsTaskState(taskName, deps);
        const allDead = unverifiedPids.every((pid) => probeLiveness(pid) === "dead");
        if (!postEndTask.running && allDead) break;
        await sleep(100);
      }
      initial = await reconcileManagedWindowsPids(spec, deps);
      initialTaskState = await queryWindowsTaskState(taskName, deps);
    } catch {
      // Failed to end task (e.g. access denied / elevated task) — fall through to conservative error
    }
  }

  if (initial.unverifiedExistingPids.length > 0 && initial.managedPids.length === 0) {
    const anyPermissionDenied = initial.unverifiedExistingPids.some(
      (pid) => probeLiveness(pid) === "permission_denied",
    );
    const remediation = anyPermissionDenied
      ? "Access was denied inspecting the process — it may be running with elevated (Administrator) privileges. Re-run from an elevated terminal (Run as Administrator) or stop the process manually and retry."
      : "Verify or stop the process manually and retry.";
    throw new Error(
      `Unable to verify ownership of existing ${spec.kind} process (pid=${initial.unverifiedExistingPids.join(", ")}): process exists with a matching executable name, but command-line inspection (CIM) and Local Control IPC verification are unavailable. ${remediation}`,
    );
  }
  if (initial.unverifiedPermissionDeniedPids.length > 0 && initial.managedPids.length === 0) {
    throw new Error(
      `Unable to verify whether existing ${spec.kind} process (pid=${initial.unverifiedPermissionDeniedPids.join(", ")}) is still running (received EPERM and process identity could not be confirmed because Windows process enumeration via CIM, tasklist.exe, and .NET System.Diagnostics.Process was unavailable). The process may be running with elevated (Administrator) privileges — re-run from an elevated terminal, verify the process manually, or remove the stale PID file and retry.`,
    );
  }

  const trackedPids = new Set<number>(initial.managedPids);
  let stopped = endedUnverifiedTask;

  // If the PID file was confirmed stale (absent or reused) and no managed process or task is live,
  // clean up the stale PID file immediately without attempting to kill unrelated PIDs.
  if (trackedPids.size === 0 && !initialTaskState.running) {
    if (stopped || initial.staleTrackedPid || initial.trackedPid !== null) {
      await spec.clearPid();
    }
    return stopped;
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
      `Unable to confirm termination of ${spec.kind} process (pid=${waitRes.unverifiedPermissionDenied.join(", ")}) due to EPERM without process-table verification (the process may be running with elevated Administrator privileges). Re-run from an elevated terminal or verify the process manually and retry.`,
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

    const startDetached =
      wdeps?.startDetachedFallback ??
      (async (targetSpec: ManagedServiceSpec) => ({
        pid: await spawnDetachedManagedService(targetSpec),
      }));

    await writeXml(effectiveAutostart);
    let taskCreated = false;
    try {
      await execSchtasks(["/Create", "/TN", taskName, "/XML", xmlPath, "/F"]);
      taskCreated = true;
    } catch {
      if (effectiveAutostart) {
        // On Windows 10/11 non-elevated shells, Task Scheduler blocks LogonTrigger creation
        // with "Access is denied" (often localized in OEM code page). Retry as an on-demand
        // scheduled task so the service still runs under Task Scheduler supervision.
        await writeXml(false);
        try {
          await execSchtasks(["/Create", "/TN", taskName, "/XML", xmlPath, "/F"]);
          taskCreated = true;
          effectiveAutostart = false;
          lingerWarning =
            "Windows Task Scheduler requires administrator privileges for logon auto-start; started without auto-start on logon (normal start/stop/restart/update work without elevation; only logon auto-start requires Run as Administrator).";
        } catch {
          taskCreated = false;
        }
      }
    }

    if (taskCreated) {
      try {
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
      } catch {
        // Fall through to detached hidden background process below
      }
    } else {
      // Task registration was denied (e.g. overwriting an existing admin-owned task or GPO
      // restriction). Because launcher.js was already updated on disk, try launching the
      // existing task first before falling back to an unprivileged detached process.
      try {
        await execSchtasks(["/Run", "/TN", taskName]);
        const pid =
          (await spec.readPid()) ??
          (await (wdeps?.probeControlStatus ?? defaultProbeControlStatus)(spec))?.pid ??
          null;
        return {
          pid,
          autostart: effectiveAutostart,
          serviceFilePath: xmlPath,
          lingerWarning:
            "Windows Task Scheduler denied updating the scheduled task without administrator privileges; launched the existing task with the updated launcher script.",
        };
      } catch {
        // Fall through to detached hidden background process below
      }
    }

    const detachedOutcome = await startDetached(spec);
    return {
      pid: detachedOutcome.pid,
      autostart: false,
      serviceFilePath: existsSync(xmlPath) ? xmlPath : null,
      lingerWarning:
        "Windows Task Scheduler denied access without administrator privileges; started as a hidden detached background process without auto-start on logon.",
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

    const unverifiedPid =
      reconciled.unverifiedExistingPids[0] ?? reconciled.unverifiedPermissionDeniedPids[0] ?? null;
    const livePid = reconciled.ipcPid ?? reconciled.healthPid ?? reconciled.managedPids[0] ?? null;
    const running = livePid !== null || query.running;
    const effectivePid = livePid ?? (query.running ? unverifiedPid : null);

    return {
      running,
      pid: effectivePid,
      serviceInstalled: fileExists || query.exists,
      serviceFilePath: fileExists ? xmlPath : null,
      autostart,
      lingerWarning: null,
      ownershipUnverified: livePid === null && unverifiedPid !== null,
      unverifiedPid,
      taskRunning: query.state === "running" ? true : query.state === "stopped" ? false : null,
    };
  },
};
