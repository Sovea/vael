import type { AgentCatalogEntry, AgentProbeStatus } from "@vael/shared";
import { Bot } from "lucide-react";
import { useState } from "react";
import styles from "../styles/effort-slider.module.css";

function isMonochromeRegistrySvg(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "cdn.agentclientprotocol.com" ||
      parsed.pathname.toLowerCase().endsWith(".svg")
    );
  } catch {
    return false;
  }
}

function monogramForAgent(name: string, id: string): string {
  const words = name
    .trim()
    .split(/[\s\-_]+/)
    .filter(Boolean);
  if (words.length >= 2) {
    const first = words[0]?.[0] ?? "";
    const second = words[1]?.[0] ?? "";
    return `${first}${second}`.toUpperCase();
  }
  const base = (words[0] || id).replace(/[^a-zA-Z0-9]/g, "");
  return base.slice(0, 2).toUpperCase() || "AI";
}

export function AgentIcon({
  agent,
  size = 16,
  showDegradedBadge = false,
  className,
}: {
  agent: Pick<AgentCatalogEntry, "id" | "name" | "icon" | "lastProbeStatus"> | null | undefined;
  size?: number;
  showDegradedBadge?: boolean;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const iconUrl = agent?.icon ?? null;
  const imgFailed = iconUrl !== null && failedUrl === iconUrl;

  const status: AgentProbeStatus | null = agent?.lastProbeStatus ?? null;
  const isDegraded =
    showDegradedBadge &&
    (status === "auth_required" || status === "error" || status === "not_installed");

  const renderGlyph = () => {
    if (!agent) {
      return <Bot size={size} strokeWidth={1.8} />;
    }
    if (iconUrl && !imgFailed) {
      const monochrome = isMonochromeRegistrySvg(iconUrl);
      return (
        <img
          src={iconUrl}
          alt=""
          width={size}
          height={size}
          className={styles.agentIconImg}
          data-monochrome={monochrome ? "true" : "false"}
          onError={() => setFailedUrl(iconUrl)}
          draggable={false}
        />
      );
    }
    if (agent.id === "mock") {
      return <Bot size={size} strokeWidth={1.8} />;
    }
    return (
      <span
        className={styles.agentMonogram}
        style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.5)) }}
      >
        {monogramForAgent(agent.name, agent.id)}
      </span>
    );
  };

  return (
    <span
      className={`${styles.agentIconWrap}${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
    >
      {renderGlyph()}
      {isDegraded && (
        <span className={styles.agentDegradedDot} data-status={status} aria-hidden="true" />
      )}
    </span>
  );
}
