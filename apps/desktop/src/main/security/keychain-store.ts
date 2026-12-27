import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { sanitizeCustomHttpHeaders } from "@vael/shared";

const PROXY_HEADERS_KEY_PREFIX = "proxy-headers:";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

interface PersistedSecretsFile {
  readonly version: 1;
  readonly entries: Record<string, string>;
}

/**
 * Encrypts and persists per-Hub bearer tokens using Electron's OS Keychain (`safeStorage`:
 * macOS Keychain, Windows DPAPI, Linux libsecret). Refuses to write plaintext secrets when OS
 * encryption is unavailable.
 */
export class HubKeychainStore {
  private readonly filePath: string;
  private readonly storage: SafeStorageLike;

  constructor(userDataDir: string, storage: SafeStorageLike) {
    this.filePath = path.join(path.resolve(userDataDir), "hub-secrets.json");
    this.storage = storage;
  }

  isAvailable(): boolean {
    try {
      return this.storage.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  private readAll(): Record<string, string> {
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedSecretsFile>;
      if (parsed.entries && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
        const clean: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed.entries)) {
          if (typeof value === "string" && value.length > 0) {
            clean[key] = value;
          }
        }
        return clean;
      }
      return {};
    } catch {
      return {};
    }
  }

  private writeAll(entries: Record<string, string>): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    const payload: PersistedSecretsFile = { version: 1, entries };
    try {
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore temp cleanup failure
      }
      throw err;
    }
  }

  setHubToken(hubId: string, token: string): void {
    const trimmedId = hubId.trim();
    const trimmedToken = token.trim();
    if (!trimmedId || !trimmedToken) {
      throw new Error("Hub ID and token must be non-empty.");
    }
    if (!this.isAvailable()) {
      throw new Error("OS keychain encryption is unavailable on this machine.");
    }
    const encrypted = this.storage.encryptString(trimmedToken).toString("base64");
    const entries = this.readAll();
    entries[trimmedId] = encrypted;
    this.writeAll(entries);
  }

  getHubToken(hubId: string): string | null {
    const trimmedId = hubId.trim();
    if (!trimmedId || !this.isAvailable()) return null;
    const encoded = this.readAll()[trimmedId];
    if (!encoded) return null;
    try {
      return this.storage.decryptString(Buffer.from(encoded, "base64"));
    } catch {
      return null;
    }
  }

  hasHubToken(hubId: string): boolean {
    const trimmedId = hubId.trim();
    if (!trimmedId) return false;
    return Boolean(this.readAll()[trimmedId]);
  }

  deleteHubToken(hubId: string): void {
    const trimmedId = hubId.trim();
    if (!trimmedId) return;
    const entries = this.readAll();
    if (!(trimmedId in entries)) return;
    delete entries[trimmedId];
    this.writeAll(entries);
  }

  setHubProxyHeaders(hubId: string, headers: Record<string, string>): void {
    const trimmedId = hubId.trim();
    if (!trimmedId) {
      throw new Error("Hub ID must be non-empty.");
    }
    const clean = sanitizeCustomHttpHeaders(headers);
    if (Object.keys(clean).length === 0) {
      this.deleteHubProxyHeaders(trimmedId);
      return;
    }
    if (!this.isAvailable()) {
      throw new Error("OS keychain encryption is unavailable on this machine.");
    }
    const encrypted = this.storage.encryptString(JSON.stringify(clean)).toString("base64");
    const entries = this.readAll();
    entries[`${PROXY_HEADERS_KEY_PREFIX}${trimmedId}`] = encrypted;
    this.writeAll(entries);
  }

  getHubProxyHeaders(hubId: string): Record<string, string> | null {
    const trimmedId = hubId.trim();
    if (!trimmedId || !this.isAvailable()) return null;
    const encoded = this.readAll()[`${PROXY_HEADERS_KEY_PREFIX}${trimmedId}`];
    if (!encoded) return null;
    try {
      const decrypted = this.storage.decryptString(Buffer.from(encoded, "base64"));
      const parsed = JSON.parse(decrypted) as Record<string, unknown>;
      const clean = sanitizeCustomHttpHeaders(parsed);
      return Object.keys(clean).length > 0 ? clean : null;
    } catch {
      return null;
    }
  }

  getHubProxyHeaderNames(hubId: string): string[] {
    const headers = this.getHubProxyHeaders(hubId);
    return headers ? Object.keys(headers) : [];
  }

  hasHubProxyHeaders(hubId: string): boolean {
    const trimmedId = hubId.trim();
    if (!trimmedId) return false;
    return Boolean(this.readAll()[`${PROXY_HEADERS_KEY_PREFIX}${trimmedId}`]);
  }

  deleteHubProxyHeaders(hubId: string): void {
    const trimmedId = hubId.trim();
    if (!trimmedId) return;
    const key = `${PROXY_HEADERS_KEY_PREFIX}${trimmedId}`;
    const entries = this.readAll();
    if (!(key in entries)) return;
    delete entries[key];
    this.writeAll(entries);
  }
}
