import { existsSync, renameSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import pino, { type Logger, type LoggerOptions } from "pino";

export const DEFAULT_LOG_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB per file
export const DEFAULT_LOG_MAX_BACKUPS = 3; // .log + .log.1 .. .log.3 (~80 MiB cap)
const PERIODIC_ROTATION_CHECK_MS = 5 * 60 * 1000;

/**
 * Sensitive key paths redacted automatically across all local structured logs
 * so log files remain safe to inspect or share when troubleshooting.
 */
export const DEFAULT_LOG_REDACT_PATHS: readonly string[] = [
  "token",
  "authToken",
  "authorization",
  "apiKey",
  "password",
  "secret",
  "cookie",
  "*.token",
  "*.authToken",
  "*.authorization",
  "*.apiKey",
  "*.password",
  "*.secret",
  "*.cookie",
  "headers.authorization",
  "headers.cookie",
  "req.headers.authorization",
  "req.headers.cookie",
];

export interface RotateLogFileOptions {
  maxBytes?: number;
  maxBackups?: number;
}

/**
 * Rotates `logFilePath` (`foo.log` -> `foo.log.1` -> ... -> `foo.log.<maxBackups>`) when its
 * current size meets or exceeds `maxBytes`. Best-effort and never throws on transient FS errors.
 */
export function rotateLogFileIfOversizedSync(
  logFilePath: string,
  options: RotateLogFileOptions = {},
): boolean {
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxBackups = Math.max(1, options.maxBackups ?? DEFAULT_LOG_MAX_BACKUPS);
  const resolved = path.resolve(logFilePath);

  let size = 0;
  try {
    size = statSync(resolved).size;
  } catch {
    return false;
  }
  if (size < maxBytes) {
    return false;
  }

  try {
    const oldest = `${resolved}.${maxBackups}`;
    if (existsSync(oldest)) {
      rmSync(oldest, { force: true });
    }
    for (let i = maxBackups - 1; i >= 1; i -= 1) {
      const src = `${resolved}.${i}`;
      const dst = `${resolved}.${i + 1}`;
      if (existsSync(src)) {
        renameSync(src, dst);
      }
    }
    renameSync(resolved, `${resolved}.1`);
    return true;
  } catch {
    return false;
  }
}

export interface CreateVaelLoggerOptions {
  name: string;
  level?: string;
  logFile?: string | null;
  maxBytes?: number;
  maxBackups?: number;
}

/**
 * Creates a strictly local structured JSON logger (zero telemetry) with automatic secret
 * redaction and optional size-capped file rotation.
 */
export function createVaelLogger(options: CreateVaelLoggerOptions): Logger {
  const loggerOptions: LoggerOptions = {
    name: options.name,
    level: options.level ?? "info",
    redact: {
      paths: [...DEFAULT_LOG_REDACT_PATHS],
      censor: "[REDACTED]",
    },
  };

  if (!options.logFile) {
    return pino(loggerOptions);
  }

  const resolvedLogFile = path.resolve(options.logFile);
  const maxBytes = options.maxBytes ?? DEFAULT_LOG_MAX_BYTES;
  const maxBackups = options.maxBackups ?? DEFAULT_LOG_MAX_BACKUPS;

  rotateLogFileIfOversizedSync(resolvedLogFile, { maxBytes, maxBackups });
  const destination = pino.destination({
    dest: resolvedLogFile,
    append: true,
    mkdir: true,
  });

  // Periodic size guard for long-running daemon/node services so logs never grow unbounded.
  const rotationTimer = setInterval(() => {
    if (rotateLogFileIfOversizedSync(resolvedLogFile, { maxBytes, maxBackups })) {
      try {
        destination.reopen(resolvedLogFile);
      } catch {
        // Best-effort reopen
      }
    }
  }, PERIODIC_ROTATION_CHECK_MS);
  rotationTimer.unref?.();

  return pino(loggerOptions, destination);
}

/**
 * Installs process-level listeners so unhandled rejections and fatal uncaught exceptions
 * are recorded to the local structured log before exit.
 */
export function installProcessErrorLogging(logger: Logger, processLabel: string): () => void {
  const onUncaughtMonitor = (err: Error, origin: string) => {
    logger.fatal({ err, origin, process: processLabel }, "Uncaught fatal exception");
    try {
      logger.flush();
    } catch {
      // Best-effort flush
    }
  };
  const onUnhandledRejection = (reason: unknown) => {
    const err = reason instanceof Error ? reason : new Error(String(reason));
    logger.error({ err, process: processLabel }, "Unhandled promise rejection");
  };

  process.on("uncaughtExceptionMonitor", onUncaughtMonitor);
  process.on("unhandledRejection", onUnhandledRejection);

  return () => {
    process.off("uncaughtExceptionMonitor", onUncaughtMonitor);
    process.off("unhandledRejection", onUnhandledRejection);
  };
}
