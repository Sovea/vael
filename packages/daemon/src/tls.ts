import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import tls from "node:tls";
import { type HubTlsStatus, VaelError } from "@vael/shared";

export const TLS_EXPIRING_SOON_DAYS = 14;
const MS_PER_DAY = 86_400_000;

export interface DaemonTlsPaths {
  certPath: string;
  keyPath: string;
  caPath?: string;
}

export interface LoadedTlsMaterial {
  leafCertificate: string;
  cert: string;
  key: string;
  ca?: string;
  metadata: Omit<HubTlsStatus, "reloadedAt" | "watching" | "lastReloadError">;
}

export function disabledHubTlsStatus(): HubTlsStatus {
  return {
    enabled: false,
    subject: null,
    issuer: null,
    sans: [],
    validFrom: null,
    validTo: null,
    daysRemaining: null,
    expired: false,
    expiringSoon: false,
    reloadedAt: null,
    watching: false,
    lastReloadError: null,
  };
}

/**
 * Validates and normalizes optional TLS file paths from CLI, env vars, or `daemon.json`.
 * Returns `undefined` when TLS is not configured, or throws a validation error if only
 * part of the certificate/key pair is provided.
 */
export function resolveDaemonTlsPaths(input: {
  certPath?: string | null;
  keyPath?: string | null;
  caPath?: string | null;
}): DaemonTlsPaths | undefined {
  const cert = input.certPath?.trim() || undefined;
  const key = input.keyPath?.trim() || undefined;
  const ca = input.caPath?.trim() || undefined;

  if (!cert && !key) {
    if (ca) {
      throw new VaelError("VALIDATION_ERROR", "--tls-ca requires both --tls-cert and --tls-key.");
    }
    return undefined;
  }
  if (!cert || !key) {
    throw new VaelError(
      "VALIDATION_ERROR",
      "Both --tls-cert and --tls-key must be provided together to enable native HTTPS.",
    );
  }
  return {
    certPath: path.resolve(cert),
    keyPath: path.resolve(key),
    caPath: ca ? path.resolve(ca) : undefined,
  };
}

function parseDistinguishedName(dn: string): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of dn.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key && val && !fields.has(key)) {
      fields.set(key, val);
    }
  }
  return fields;
}

function formatSubjectName(dn: string): string | null {
  const fields = parseDistinguishedName(dn);
  const cn = fields.get("CN");
  if (cn) return cn;
  const org = fields.get("O");
  if (org) return org;
  const singleLine = dn
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join(", ");
  return singleLine || null;
}

function formatIssuerName(dn: string): string | null {
  const fields = parseDistinguishedName(dn);
  const org = fields.get("O");
  const cn = fields.get("CN");
  if (org && cn) {
    if (org === cn || cn.toLowerCase().includes(org.toLowerCase())) {
      return cn;
    }
    return `${org} (${cn})`;
  }
  return cn ?? org ?? formatSubjectName(dn);
}

function parseSubjectAltNames(rawSan: string | undefined, fallbackCn: string | null): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  if (rawSan) {
    for (const part of rawSan.split(",")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const cleaned = trimmed
        .replace(/^DNS:/i, "")
        .replace(/^IP Address:/i, "")
        .replace(/^IP:/i, "")
        .trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
      }
    }
  }
  if (result.length === 0 && fallbackCn) {
    result.push(fallbackCn);
  }
  return result;
}

export function computeTlsExpiryMetrics(
  validToIso: string | null,
  nowMs = Date.now(),
): {
  daysRemaining: number | null;
  expired: boolean;
  expiringSoon: boolean;
} {
  if (!validToIso) {
    return { daysRemaining: null, expired: false, expiringSoon: false };
  }
  const expiresMs = Date.parse(validToIso);
  if (!Number.isFinite(expiresMs)) {
    return { daysRemaining: null, expired: false, expiringSoon: false };
  }
  const diffMs = expiresMs - nowMs;
  const daysRemaining = Math.ceil(diffMs / MS_PER_DAY);
  const expired = diffMs <= 0;
  const expiringSoon = !expired && daysRemaining <= TLS_EXPIRING_SOON_DAYS;
  return { daysRemaining, expired, expiringSoon };
}

export function refreshHubTlsExpiry(status: HubTlsStatus, nowMs = Date.now()): HubTlsStatus {
  if (!status.enabled || !status.validTo) return status;
  return {
    ...status,
    ...computeTlsExpiryMetrics(status.validTo, nowMs),
  };
}

async function readPemFile(filePath: string, label: string): Promise<string> {
  try {
    const content = await readFile(filePath, "utf8");
    if (!content.trim()) {
      throw new VaelError("VALIDATION_ERROR", `TLS ${label} file is empty: ${filePath}`);
    }
    return content;
  } catch (err) {
    if (err instanceof VaelError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      throw new VaelError("VALIDATION_ERROR", `TLS ${label} file not found: ${filePath}`);
    }
    if (code === "EACCES") {
      throw new VaelError("VALIDATION_ERROR", `TLS ${label} file is not readable: ${filePath}`);
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new VaelError(
      "VALIDATION_ERROR",
      `Failed to read TLS ${label} file (${filePath}): ${detail}`,
    );
  }
}

/**
 * Reads the configured PEM files, verifies certificate/private-key pairing in memory via
 * OpenSSL (`tls.createSecureContext`), and extracts read-only X.509 metadata.
 */
export async function loadAndValidateTlsMaterial(
  paths: DaemonTlsPaths,
): Promise<LoadedTlsMaterial> {
  const [cert, key, ca] = await Promise.all([
    readPemFile(paths.certPath, "certificate"),
    readPemFile(paths.keyPath, "private key"),
    paths.caPath ? readPemFile(paths.caPath, "CA chain") : Promise.resolve(undefined),
  ]);

  let x509: crypto.X509Certificate;
  try {
    x509 = new crypto.X509Certificate(cert);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new VaelError(
      "VALIDATION_ERROR",
      `Invalid X.509 PEM certificate in ${paths.certPath}: ${detail}`,
    );
  }

  try {
    tls.createSecureContext({
      cert,
      key,
      ...(ca ? { ca } : {}),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new VaelError(
      "VALIDATION_ERROR",
      `TLS certificate and private key validation failed: ${detail}`,
    );
  }

  const subject = formatSubjectName(x509.subject);
  const issuer = formatIssuerName(x509.issuer);
  const sans = parseSubjectAltNames(x509.subjectAltName, subject);
  const validFromDate = new Date(x509.validFrom);
  const validToDate = new Date(x509.validTo);
  const validFrom = Number.isFinite(validFromDate.getTime()) ? validFromDate.toISOString() : null;
  const validTo = Number.isFinite(validToDate.getTime()) ? validToDate.toISOString() : null;
  const expiry = computeTlsExpiryMetrics(validTo);

  return {
    leafCertificate: x509.toString(),
    cert,
    key,
    ca,
    metadata: {
      enabled: true,
      subject,
      issuer,
      sans,
      validFrom,
      validTo,
      ...expiry,
    },
  };
}
