import { Copy, Cpu, PauseCircle, Server } from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../api/client.js";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

export function NodesView() {
  const nodes = useVaelStore((s) => s.nodes);
  const refreshNodes = useVaelStore((s) => s.refreshNodes);
  const [copied, setCopied] = useState(false);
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
  const joinCmd = `vael node join ${hubOrigin} --name my-machine`;

  async function copyCommand() {
    try {
      await navigator.clipboard.writeText(joinCmd);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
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

        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <span style={{ fontSize: 13, fontWeight: 600 }}>Connect another machine</span>
          <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
            Run this command on a laptop, build server, or GPU box to join it outbound to this hub:
          </span>
          <div className={ui.row} style={{ flexWrap: "nowrap" }}>
            <pre className={ui.preBox} style={{ flex: 1, padding: "9px 12px", fontSize: 12 }}>
              {joinCmd}
            </pre>
            <button type="button" className={ui.btn} onClick={() => void copyCommand()}>
              <Copy size={13} /> {copied ? "Copied" : "Copy"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
