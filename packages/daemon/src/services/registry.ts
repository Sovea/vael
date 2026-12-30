import { AgentCatalogService } from "./agent-catalog.js";
import { AttachmentService } from "./attachment-service.js";
import { BotService } from "./bot-service.js";
import type { ControlPlaneContext } from "./context.js";
import { CounselService } from "./counsel-service.js";
import { DecisionService } from "./decision-service.js";
import { IntegrationService } from "./integration-service.js";
import { NodeRegistry } from "./node-registry.js";
import { OrchestrationStatsService } from "./orchestration-stats.js";
import { OutboxDispatcher } from "./outbox-dispatcher.js";
import { PromptComposer } from "./prompt-composer.js";
import { RepoService } from "./repo-service.js";
import { ReviewService } from "./review-service.js";
import { RewindService } from "./rewind-service.js";
import { RunQueueService } from "./run-queue-service.js";
import { RunRecoveryService } from "./run-recovery-service.js";
import { RunService } from "./run-service.js";
import { StorageService } from "./storage-service.js";
import { TaskService } from "./task-service.js";
import { TaskTitleService } from "./task-title-service.js";

/** Every control-plane service, keyed by the accessor used in `this.services.<key>`. */
export interface ServiceRegistry {
  readonly bots: BotService;
  readonly integrations: IntegrationService;
  readonly nodes: NodeRegistry;
  readonly agents: AgentCatalogService;
  readonly repos: RepoService;
  readonly attachments: AttachmentService;
  readonly outbox: OutboxDispatcher;
  readonly prompts: PromptComposer;
  readonly rewind: RewindService;
  readonly decisions: DecisionService;
  readonly tasks: TaskService;
  readonly titles: TaskTitleService;
  readonly runs: RunService;
  readonly runQueue: RunQueueService;
  readonly runRecovery: RunRecoveryService;
  readonly stats: OrchestrationStatsService;
  readonly reviews: ReviewService;
  readonly counsel: CounselService;
  readonly storage: StorageService;
}

export function createServices(ctx: ControlPlaneContext): ServiceRegistry {
  return {
    bots: new BotService(ctx),
    integrations: new IntegrationService(ctx),
    nodes: new NodeRegistry(ctx),
    agents: new AgentCatalogService(ctx),
    repos: new RepoService(ctx),
    attachments: new AttachmentService(ctx),
    outbox: new OutboxDispatcher(ctx),
    prompts: new PromptComposer(ctx),
    rewind: new RewindService(ctx),
    decisions: new DecisionService(ctx),
    tasks: new TaskService(ctx),
    titles: new TaskTitleService(ctx),
    runs: new RunService(ctx),
    runQueue: new RunQueueService(ctx),
    runRecovery: new RunRecoveryService(ctx),
    stats: new OrchestrationStatsService(ctx),
    reviews: new ReviewService(ctx),
    counsel: new CounselService(ctx),
    storage: new StorageService(ctx),
  };
}
