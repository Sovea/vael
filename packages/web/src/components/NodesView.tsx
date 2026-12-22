import { Check, Copy, Cpu, KeyRound, PauseCircle, Server } from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

export function NodesView() {
  const nodes = useVaelStore((s) => s.nodes);
  const hubAuthRequired = useVaelStore((s) => s.hubAuthRequired);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const [copied, setCopied] = useState<"join" | "token" | null>(null);
  const [drainingId, setDrainingId] = useState<string | null>(null);

  async function handleDrainNode(nodeId: string) {
    setDrainingId(nodeId);
    try {
      await vaelApi.drainNode(nodeId, false);
      await refreshNodes();
    } finally {
      setDrainingId(null);
    }
  }

  const hubOrigin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:7420";
  const tokenFlag = hubAuthRequired ? " --token <hub-token>" : "";
  const joinCmd = `vael node join ${hubOrigin} --name my-machine${tokenFlag}`;
  const tokenLookupCmd = "vael daemon token";

  async function copyText(kind: "join" | "token", text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied(null), 1800);
    } catch {
      // Ignore clipboard failure
    }
  }

  return (
    <div style={{ height: "100%", overflowY: "auto" }}>
      <div className={layout.fullPage}>
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650, letterSpacing: "-0.02em" }}>
            Machines
          </h2>
          <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 13 }}>
            Local and remote machines connected to this Vael hub. Tasks can run across machines
            simultaneously without opening inbound ports.
          </p>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            borderTop: "1px solid var(--border-hairline)",
          }}
        >
          {nodes.map((node) => (
            <div
              key={node.id}
              style={{
                padding: "16px 0",
                borderBottom: "1px solid var(--border-hairline)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className={ui.row}>
                  <span
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: "50%",
                      background:
                        node.status === "online"
                          ? "var(--status-review)"
                          : node.status === "draining"
                            ? "var(--brand-gold)"
                            : "var(--status-closed)",
                    }}
                  />
                  <Server size={14} color="var(--text-secondary)" />
                  <strong style={{ fontSize: 14 }}>{node.name}</strong>
                  <span
                    className={ui.badge}
                    data-tone={
                      node.status === "online"
                        ? "review"
                        : node.status === "draining"
                          ? "decision"
                          : "closed"
                    }
                  >
                    {node.status}
                  </span>
                </div>
                <div
                  className={ui.row}
                  style={{ fontSize: 12, color: "var(--text-muted)", gap: 12 }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <Cpu size={12} /> {node.os} / {node.arch}
                  </span>
                  <span>{node.transport === "in_process" ? "Local host" : "WebSocket node"}</span>
                  {node.sshHost && <span className="mono">ssh: {node.sshHost}</span>}
                </div>
              </div>

              <div className={ui.row}>
                {node.tags.map((t) => (
                  <span key={t} className={ui.badge} data-tone="closed">
                    {t}
                  </span>
                ))}
                {node.transport === "ws" && node.status === "online" && (
                  <button
                    type="button"
                    className={`${ui.btn} ${ui.btnGhost}`}
                    style={{ fontSize: 12, padding: "4px 8px" }}
                    disabled={drainingId === node.id}
                    onClick={() => void handleDrainNode(node.id)}
                  >
                    <PauseCircle size={12} />
                    {drainingId === node.id ? "Draining..." : "Drain"}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 6 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <span style={{ fontSize: 13.5, fontWeight: 600 }}>Connect another machine</span>
            <span style={{ fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.5 }}>
              Saves credentials to <span className="mono">~/.vael-node/node.json</span> (0600) and
              starts persistently in the background via <span className="mono">systemd --user</span>{" "}
              on Linux, <span className="mono">launchd</span> on macOS, or a detached daemon
              elsewhere.
            </span>
          </div>

          <div className={ui.row} style={{ flexWrap: "nowrap" }}>
            <pre className={ui.preBox} style={{ flex: 1, padding: "9px 12px", fontSize: 12 }}>
              {joinCmd}
            </pre>
            <button type="button" className={ui.btn} onClick={() => void copyText("join", joinCmd)}>
              {copied === "join" ? <Check size={13} /> : <Copy size={13} />}
              {copied === "join" ? "Copied" : "Copy"}
            </button>
          </div>

          <span style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
            Manage with <span className="mono">vael node status</span>,{" "}
            <span className="mono">vael node logs</span>,{" "}
            <span className="mono">vael node stop</span>, or{" "}
            <span className="mono">vael node leave</span>. Pass{" "}
            <span className="mono">--foreground</span> inside containers or{" "}
            <span className="mono">--no-autostart</span> to skip boot autostart.
          </span>

          {hubAuthRequired && (
            <div
              style={{
                padding: "11px 13px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-subtle)",
                borderLeft: "2.5px solid var(--brand-gold)",
                background: "var(--bg-surface)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <span
                className={ui.row}
                style={{ gap: 7, fontSize: 12.5, color: "var(--text-secondary)" }}
              >
                <KeyRound size={13} color="var(--brand-gold)" style={{ flexShrink: 0 }} />
                <span>
                  This hub requires authentication. On the hub machine, read{" "}
                  <span className="mono">&lt;hub-token&gt;</span> via{" "}
                  <span className="mono">vael daemon token</span> or{" "}
                  <span className="mono">cat ~/.vael/auth.token</span>.
                </span>
              </span>
              <button
                type="button"
                className={ui.btn}
                style={{ fontSize: 11.5, padding: "4px 8px" }}
                onClick={() => void copyText("token", tokenLookupCmd)}
              >
                {copied === "token" ? <Check size={12} /> : <Copy size={12} />}
                {copied === "token" ? "Copied" : "Copy token command"}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
