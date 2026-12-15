import { AgentCatalogService } from "./agent-catalog.js";
import { AttachmentService } from "./attachment-service.js";
import type { ControlPlaneContext } from "./context.js";
import { NodeRegistry } from "./node-registry.js";
import { OutboxDispatcher } from "./outbox-dispatcher.js";
import { RepoService } from "./repo-service.js";

/** Every control-plane service, keyed by the accessor used in `this.services.<key>`. */
export interface ServiceRegistry {
  readonly nodes: NodeRegistry;
  readonly agents: AgentCatalogService;
  readonly repos: RepoService;
  readonly attachments: AttachmentService;
  readonly outbox: OutboxDispatcher;
}

export function createServices(ctx: ControlPlaneContext): ServiceRegistry {
  return {
    nodes: new NodeRegistry(ctx),
    agents: new AgentCatalogService(ctx),
    repos: new RepoService(ctx),
    attachments: new AttachmentService(ctx),
    outbox: new OutboxDispatcher(ctx),
  };
}
