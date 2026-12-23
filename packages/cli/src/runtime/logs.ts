import { spawn } from "node:child_process";
import { existsSync, unwatchFile, watchFile } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { systemdUserBackend } from "./backends/systemd-user.js";
import type { ManagedServiceSpec } from "./types.js";

export async function viewManagedLogs(
  spec: ManagedServiceSpec,
  options: { lines: number; follow: boolean },
): Promise<void> {
  const hasLogFile = existsSync(spec.logPath);
  const installedSystemd = systemdUserBackend.isInstalled(spec).installed;

  if (!hasLogFile && installedSystemd) {
    const args = ["--user", "-u", spec.systemdUnit, "-n", String(options.lines), "--no-pager"];
    if (options.follow) args.push("-f");
    await new Promise<void>((resolve, reject) => {
      const child = spawn("journalctl", args, { stdio: "inherit" });
      child.on("error", reject);
      child.on("exit", () => resolve());
    });
    return;
  }

  if (!hasLogFile) {
    console.log(`No log file found at ${spec.logPath}.`);
    return;
  }

  if (options.follow) {
    if (process.platform !== "win32") {
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn("tail", ["-n", String(options.lines), "-f", spec.logPath], {
            stdio: "inherit",
          });
          child.on("error", reject);
          child.on("exit", () => resolve());
        });
        return;
      } catch {
        // Fall through to cross-platform pure-Node follower
      }
    }

    const initial = await readFile(spec.logPath, "utf8");
    const initialLines = initial.split(/\r?\n/);
    const tail = initialLines.slice(-Math.max(1, options.lines)).join("\n");
    if (tail) process.stdout.write(`${tail}\n`);

    let offset = (await stat(spec.logPath)).size;
    await new Promise<void>((resolve) => {
      const cleanup = () => {
        unwatchFile(spec.logPath);
        process.off("SIGINT", cleanup);
        process.off("SIGTERM", cleanup);
        resolve();
      };
      process.on("SIGINT", cleanup);
      process.on("SIGTERM", cleanup);
      watchFile(spec.logPath, { interval: 400 }, (curr) => {
        if (curr.size < offset) {
          offset = 0;
        }
        if (curr.size <= offset) return;
        const length = curr.size - offset;
        const start = offset;
        offset = curr.size;
        void open(spec.logPath, "r")
          .then(async (fh) => {
            try {
              const buf = Buffer.alloc(length);
              await fh.read(buf, 0, length, start);
              process.stdout.write(buf.toString("utf8"));
            } finally {
              await fh.close();
            }
          })
          .catch(() => {});
      });
    });
    return;
  }

  const content = await readFile(spec.logPath, "utf8");
  const allLines = content.split(/\r?\n/);
  const tail = allLines.slice(-Math.max(1, options.lines)).join("\n");
  if (tail) {
    console.log(tail);
  }
}
