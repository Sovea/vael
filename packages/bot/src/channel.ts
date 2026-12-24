import { createHash } from "node:crypto";
import type {
  BotChat,
  BotOwner,
  IntegrationCommand,
  IntegrationEventPage,
  IntegrationReceipt,
} from "@vael/shared";

// A channel authenticates the sender and supplies identifiers scoped to its installation.
// Never persist a webhook, access token or user-controlled destination here.
export interface Address {
  tenant: string;
  sender: string;
  conversation: string;
}
export interface Incoming {
  address: Address;
  messageId: string;
  text: string;
  replyTo?: string;
  media?: { reference: string; name: string };
  action?: { code: string; choice: number };
}
export interface Delivery {
  id: string;
  text: string;
  action?: { code: string; labels: string[] };
}
export interface Channel {
  readonly installation: string;
  readonly capabilities: { buttons: boolean; replies: boolean; maxTextBytes?: number };
  /** Check current access for both incoming messages and persisted work. */
  allows?(address: Address): boolean;
  start(accept: (message: Incoming) => void): Promise<void>;
  stop(): void;
  send(to: Address, message: Delivery): Promise<{ messageId?: string }>;
  download?(reference: string): Promise<Blob>;
}

/** A managed channel accepts pairing requests before opening its gateway. */
export interface ManagedChannel extends Channel {
  authorize(owner: BotOwner, chats: BotChat[]): void;
  allows(address: Address): boolean;
}

export interface Integration {
  readonly identity: string;
  execute(command: IntegrationCommand): Promise<IntegrationReceipt>;
  poll(after: number): Promise<IntegrationEventPage>;
  upload(actorId: string, file: Blob, name: string): Promise<string>;
}

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly busy = false,
    readonly chatInactive = false,
  ) {
    super(`Integration API returned HTTP ${status}`);
  }
}

/** A permanent failure to retrieve an attachment. Retrying the prompt without it is unsafe. */
export class MediaUnavailable extends Error {}

export function digest(...fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
