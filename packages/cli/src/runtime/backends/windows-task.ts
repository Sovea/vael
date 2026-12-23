import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  execManaged,
  isProcessAlive,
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
  if (/^[A-Za-z0-9_./:\\-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

export function windowsTaskXmlFilePath(spec: ManagedServiceSpec): string {
  return path.join(path.resolve(spec.dataDir), `${spec.kind}.task.xml`);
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
 * Generates a Windows Task Scheduler 1.2 XML definition for an unprivileged user-level
 * background service:
 * - UTF-16 declaration (written as UTF-16 LE with BOM, as required by `schtasks.exe /Create /XML`)
 * - No admin elevation required (InteractiveToken + LeastPrivilege, user-scoped LogonTrigger when `autostart` is true)
 * - Unlimited runtime (`ExecutionTimeLimit = PT0S`, overriding the 72h default)
 * - Automatic crash recovery (`RestartOnFailure` every 1 minute)
 * - Runs `node.exe` directly with `--data-dir` and `--log-file` (`Hidden = true`, no console window)
 */
export function renderWindowsTaskXml(options: {
  description: string;
  nodeExecutable: string;
  entryScript: string;
  dataDir: string;
  logPath: string;
  autostart: boolean;
  userId?: string;
}): string {
  const resolvedDir = path.resolve(options.dataDir);
  const resolvedLog = path.resolve(options.logPath);
  const args = [
    quoteWinArg(options.entryScript),
    "--data-dir",
    quoteWinArg(resolvedDir),
    "--log-file",
    quoteWinArg(resolvedLog),
  ].join(" ");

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
    `      <Command>${escapeXml(options.nodeExecutable)}</Command>`,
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
    const running = /^(?:Status|状态|狀態|状態):\s*(?:Running|正在运行|執行中|実行中)$/im.test(
      stdout,
    );
    return { exists: true, running };
  } catch {
    return { exists: false, running: false };
  }
}

async function stopWindowsTaskProcess(
  spec: ManagedServiceSpec,
  deps?: WindowsTaskDeps,
): Promise<boolean> {
  const taskName = resolveWindowsTaskName(spec);
  const execSchtasks = deps?.execSchtasks ?? defaultExecSchtasks;
  const isAlive = deps?.isAlive ?? isProcessAlive;
  const sleep = deps?.sleep ?? defaultSleep;
  const now = deps?.now ?? Date.now;

  const pidBefore = await spec.readPid();
  let stopped = false;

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

  if (pidBefore && isAlive(pidBefore)) {
    const deadline = now() + 5_000;
    while (now() < deadline && isAlive(pidBefore)) {
      await sleep(100);
    }
  }

  // 2. Ensure Task Scheduler marks the task ended if it's still running.
  const state = await queryWindowsTaskState(taskName, deps);
  if (state.running) {
    try {
      await execSchtasks(["/End", "/TN", taskName]);
      stopped = true;
    } catch {
      // Already ended
    }
  }

  // 3. Final fallback: terminate remaining process tree if PID is still alive.
  if (pidBefore && isAlive(pidBefore)) {
    await terminateProcessTree(pidBefore, 2_000, {
      platform: spec.platform ?? process.platform,
      sleep,
      now,
    });
    stopped = true;
  }

  if (stopped) {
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

    // Gracefully stop any running instance before updating & running the scheduled task.
    await stopWindowsTaskProcess(spec, wdeps);

    const xmlPath = windowsTaskXmlFilePath(spec);
    const userId = resolveCurrentWindowsUserId();
    let effectiveAutostart = options.autostart;
    let lingerWarning: string | null = null;

    const writeXml = async (autostart: boolean) => {
      const xmlContent = renderWindowsTaskXml({
        description: spec.description,
        nodeExecutable: process.execPath,
        entryScript: spec.entryScript,
        dataDir: resolvedDir,
        logPath: spec.logPath,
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

    return {
      pid: await spec.readPid(),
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
    let removedServiceFile: string | null = null;
    if (existsSync(xmlPath)) {
      await rm(xmlPath, { force: true });
      removedServiceFile = xmlPath;
    }
    return { stopped, removedServiceFile };
  },

  async status(
    spec: ManagedServiceSpec,
    options?: { deps?: BackendRuntimeDeps },
  ): Promise<BackendStatusOutcome> {
    const wdeps = options?.deps?.windowsTaskDeps;
    const isAlive = wdeps?.isAlive ?? isProcessAlive;
    const xmlPath = windowsTaskXmlFilePath(spec);
    const taskName = resolveWindowsTaskName(spec);
    const trackedPid = await spec.readPid();
    const pidAlive = trackedPid ? isAlive(trackedPid) : false;
    const query = await queryWindowsTaskState(taskName, wdeps);
    const fileExists = existsSync(xmlPath);
    const autostart = fileExists ? await readTaskXmlAutostart(xmlPath) : false;

    return {
      running: pidAlive || query.running,
      pid: pidAlive ? trackedPid : null,
      serviceInstalled: fileExists || query.exists,
      serviceFilePath: fileExists ? xmlPath : null,
      autostart,
      lingerWarning: null,
    };
  },
};
