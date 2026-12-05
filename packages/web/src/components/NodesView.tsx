import { Cpu, Server } from "lucide-react";
import { useVaelStore } from "../store/vael-store.js";
import layout from "../styles/layout.module.css";
import ui from "../styles/ui.module.css";

export function NodesView() {
  const nodes = useVaelStore((s) => s.nodes);

  return (
    <div className={layout.fullPage}>
      <div>
        <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>Execution Nodes (Hands)</h2>
        <p style={{ margin: "4px 0 0", color: "var(--text-secondary)", fontSize: 12.5 }}>
          Decoupled execution machines registered with this vaeld control plane. Tasks can span
          multiple nodes simultaneously.
        </p>
      </div>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill, minmax(340px, 1fr))",
          gap: 12,
        }}
      >
        {nodes.map((node) => (
          <div key={node.id} className={ui.card}>
            <div className={ui.rowBetween}>
              <div className={ui.row}>
                <Server size={15} />
                <strong>{node.name}</strong>
              </div>
              <span className={ui.badge} data-tone={node.status === "online" ? "review" : "closed"}>
                {node.status}
              </span>
            </div>
            <div className={ui.row}>
              <span className={ui.monoChip}>{node.id}</span>
              <span className={ui.monoChip}>
                <Cpu size={11} style={{ marginRight: 4, verticalAlign: "middle" }} />
                {node.os}/{node.arch}
              </span>
              <span className={ui.monoChip}>{node.transport}</span>
            </div>
            <div className={ui.row}>
              {node.tags.map((t) => (
                <span key={t} className={ui.badge} data-tone="active">
                  {t}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
