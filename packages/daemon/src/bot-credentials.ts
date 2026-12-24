import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { hardenSecretPath } from "@vael/node";
import { type IntegrationClient, IntegrationIdSchema, VaelError } from "@vael/shared";
import Database from "better-sqlite3";
import { z } from "zod";
import { hashRunToken } from "./services/support.js";

const legacyName = z.string().regex(/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,199}\.token$/);
const CredentialSchema = z.strictObject({
  clientSecret: z.string().min(1),
  token: z.string().min(1),
  legacy: legacyName.optional(),
});
export type BotCredentials = z.infer<typeof CredentialSchema>;

function ensureDirectory(dir: string, privateOnly: boolean) {
  const info = lstatSync(dir);
  if (
    !info.isDirectory() ||
    (process.platform !== "win32" &&
      (info.uid !== process.getuid?.() || (info.mode & (privateOnly ? 0o077 : 0o022)) !== 0))
  ) {
    throw new VaelError("FORBIDDEN", "Use a private bot directory owned by the Hub user.");
  }
}
function readSecret(file: string) {
  const fd = openSync(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 8192 ||
      (process.platform !== "win32" &&
        (stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0))
    )
      throw new VaelError("FORBIDDEN", "Use a private credential file owned by the Hub user.");
    return readFileSync(fd, "utf8").trim();
  } finally {
    closeSync(fd);
  }
}

// The API never accepts paths. Only opt-in credentials adjacent to this particular Hub
// can be migrated, and their hashes must match active grants on that Hub.
export class BotVault {
  private readonly dir: string;
  private readonly legacyDir: string;
  constructor(dataDir: string) {
    this.dir = path.resolve(dataDir, "bots");
    this.legacyDir = `${path.resolve(dataDir)}-bots`;
  }

  discover() {
    const found: { token: string; legacy: string }[] = [];
    try {
      ensureDirectory(this.legacyDir, false);
      for (const file of readdirSync(this.legacyDir, { withFileTypes: true })) {
        if (!file.isFile() || !legacyName.safeParse(file.name).success) continue;
        try {
          const token = readSecret(path.join(this.legacyDir, file.name));
          if (token) found.push({ token, legacy: file.name });
        } catch {
          // Ignore unreadable, shared or replaced files, including stale failed attempts.
        }
      }
    } catch {
      // Most Hubs have never provisioned a foreground bot.
    }
    return found;
  }

  private file(id: string) {
    return path.join(this.dir, `${IntegrationIdSchema.parse(id)}.json`);
  }
  async save(id: string, credentials: BotCredentials) {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    ensureDirectory(this.dir, true);
    if (process.platform === "win32") await hardenSecretPath(this.dir, { isDirectory: true });
    const dest = this.file(id);
    const tmp = `${dest}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(CredentialSchema.parse(credentials)), {
        flag: "wx",
        mode: 0o600,
      });
      await hardenSecretPath(tmp);
      renameSync(tmp, dest);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  read(id: string): BotCredentials {
    try {
      ensureDirectory(this.dir, true);
      return CredentialSchema.parse(JSON.parse(readSecret(this.file(id))));
    } catch {
      throw new VaelError(
        "CONFLICT",
        "Could not read the private bot credential. Check its permissions or reconnect.",
      );
    }
  }
  remove(id: string) {
    ensureDirectory(this.dir, true);
    rmSync(this.file(id), { force: true });
  }
  // Refuse a mismatched or still-running foreground store before transferring
  // control of its grant. This preflight never writes to the gateway database.
  legacyOrigin(
    id: string,
    secret: BotCredentials,
    client: IntegrationClient,
    origin: string,
    installation: string,
  ) {
    const file = this.database(id, secret);
    if (!existsSync(file)) return origin;
    let db: Database.Database | undefined;
    try {
      const info = lstatSync(file);
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        (process.platform !== "win32" &&
          (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))
      )
        throw new Error("Invalid gateway file");
      db = new Database(file, { fileMustExist: true, readonly: true, timeout: 0 });
      const checkpoint = db.prepare("SELECT identity FROM checkpoint WHERE id=1").pluck().get();
      const { port } = new URL(origin);
      for (const host of [
        origin,
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
        `http://[::1]:${port}`,
      ]) {
        const grant = JSON.stringify([new URL(host).origin, client.id, client.createdAt]);
        if (hashRunToken(JSON.stringify([grant, installation])) === checkpoint) return host;
      }
    } catch {
      throw new VaelError(
        "CONFLICT",
        "Cannot open the private gateway database. Stop the standalone gateway and check its file permissions.",
      );
    } finally {
      db?.close();
    }
    throw new VaelError(
      "CONFLICT",
      "The previous gateway used a different Hub, application or owner. Check the pairing identity or create a new grant.",
    );
  }
  database(id: string, secret: BotCredentials) {
    if (secret.legacy) {
      ensureDirectory(this.legacyDir, false);
      return path.join(this.legacyDir, `${legacyName.parse(secret.legacy)}.sqlite`);
    }
    return path.join(this.dir, `${IntegrationIdSchema.parse(id)}.sqlite`);
  }
}
