import crypto from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RuntimeLocale } from "@vael/i18n";
import { createSyncTranslator } from "@vael/i18n/sync";
import { BRAND } from "@vael/shared";
import { extractOrigin } from "../../common/utils/window.js";

export interface CertTrustStoreOptions {
  readonly getLocale?: () => RuntimeLocale;
}

export interface TrustedCertificateRecord {
  readonly origin: string;
  readonly fingerprint: string;
  readonly subjectName: string;
  readonly issuerName: string;
  readonly validExpiry: number;
  readonly trustedAt: number;
}

export interface PendingCertificatePrompt {
  readonly origin: string;
  readonly fingerprint: string;
  readonly subjectName: string;
  readonly issuerName: string;
  readonly validExpiry: number;
  readonly mismatch: boolean;
  readonly previousFingerprint: string | null;
}

export interface CertificateCandidate {
  readonly fingerprint: string;
  readonly subjectName?: string;
  readonly issuerName?: string;
  readonly validExpiry?: number;
}

export type CertificateEvaluation =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly reason: string }
  | { readonly decision: "prompt"; readonly prompt: PendingCertificatePrompt };

export function normalizeCertFingerprint(raw: string): string {
  return raw.trim().toLowerCase();
}

/**
 * Trust-On-First-Use (TOFU) certificate fingerprint store for private LAN HTTPS Hubs.
 * Never bypasses TLS globally: only allows explicitly pinned `(origin, fingerprint)` pairs
 * belonging to user-registered Hubs and flags fingerprint changes as potential MITM mismatches.
 */
export class CertTrustStore {
  private readonly filePath: string;
  private readonly getLocale?: () => RuntimeLocale;
  private records = new Map<string, TrustedCertificateRecord>();

  constructor(userDataDir: string, options: CertTrustStoreOptions = {}) {
    this.filePath = path.join(path.resolve(userDataDir), "trusted-certs.json");
    this.getLocale = options.getLocale;
    this.loadFromDisk();
  }

  private getTranslator(locale?: RuntimeLocale) {
    return createSyncTranslator(locale ?? this.getLocale?.() ?? "en", BRAND);
  }

  private loadFromDisk(): void {
    this.records.clear();
    try {
      const raw = readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Partial<TrustedCertificateRecord>;
        const origin = extractOrigin(rec.origin);
        const fingerprint =
          typeof rec.fingerprint === "string" ? normalizeCertFingerprint(rec.fingerprint) : "";
        if (!origin?.startsWith("https://") || !fingerprint) continue;
        this.records.set(origin, {
          origin,
          fingerprint,
          subjectName: typeof rec.subjectName === "string" ? rec.subjectName : origin,
          issuerName: typeof rec.issuerName === "string" ? rec.issuerName : "Self-signed",
          validExpiry: typeof rec.validExpiry === "number" ? rec.validExpiry : 0,
          trustedAt: typeof rec.trustedAt === "number" ? rec.trustedAt : 0,
        });
      }
    } catch {
      // Fresh or unreadable file starts empty
    }
  }

  private saveToDisk(): void {
    const dir = path.dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.listTrusted(), null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      renameSync(tmp, this.filePath);
    } catch (err) {
      try {
        rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }

  listTrusted(): TrustedCertificateRecord[] {
    return Array.from(this.records.values()).sort((a, b) => a.origin.localeCompare(b.origin));
  }

  trustCertificate(
    input: Omit<TrustedCertificateRecord, "trustedAt">,
    locale?: RuntimeLocale,
  ): TrustedCertificateRecord {
    const origin = extractOrigin(input.origin);
    const fingerprint = normalizeCertFingerprint(input.fingerprint);
    if (!origin?.startsWith("https://") || !fingerprint) {
      const { t } = this.getTranslator(locale);
      throw new Error(t("desktop.cert.invalidTrustInput"));
    }
    const record: TrustedCertificateRecord = {
      origin,
      fingerprint,
      subjectName: input.subjectName || origin,
      issuerName: input.issuerName || "Self-signed",
      validExpiry: input.validExpiry || 0,
      trustedAt: Date.now(),
    };
    this.records.set(origin, record);
    this.saveToDisk();
    return record;
  }

  revokeCertificate(rawOrigin: string): void {
    const origin = extractOrigin(rawOrigin);
    if (!origin || !this.records.has(origin)) return;
    this.records.delete(origin);
    this.saveToDisk();
  }

  evaluate(
    rawUrl: string,
    cert: CertificateCandidate,
    trustedHubOrigins: ReadonlySet<string>,
    locale?: RuntimeLocale,
  ): CertificateEvaluation {
    const { t } = this.getTranslator(locale);
    const origin = extractOrigin(rawUrl);
    if (!origin?.startsWith("https://")) {
      return { decision: "deny", reason: t("desktop.cert.notHttpsOrigin") };
    }
    if (!trustedHubOrigins.has(origin)) {
      return { decision: "deny", reason: t("desktop.cert.unregisteredHubOrigin") };
    }
    const fingerprint = normalizeCertFingerprint(cert.fingerprint);
    if (!fingerprint) {
      return { decision: "deny", reason: t("desktop.cert.emptyFingerprint") };
    }

    const pinned = this.records.get(origin);
    if (pinned && pinned.fingerprint === fingerprint) {
      return { decision: "allow" };
    }

    return {
      decision: "prompt",
      prompt: {
        origin,
        fingerprint,
        subjectName: cert.subjectName || origin,
        issuerName: cert.issuerName || t("desktop.cert.unknownIssuer"),
        validExpiry: cert.validExpiry ?? 0,
        mismatch: Boolean(pinned && pinned.fingerprint !== fingerprint),
        previousFingerprint: pinned?.fingerprint ?? null,
      },
    };
  }
}
