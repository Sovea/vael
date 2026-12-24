import { createHash } from "node:crypto";
import type {
  BotChat,
  BotChatHealth,
  BotOwner,
  BotPairingNotice,
  BotResponse,
  IntegrationCommand,
  IntegrationEventPage,
  IntegrationLive,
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
  sentAt?: number;
  text: string;
  replyTo?: string;
  media?: { reference: string; name: string };
  action?: { code: string; choice: number };
}
/** Returning false acknowledges a callback without refreshing its session. */
export type Accept = (message: Incoming) => boolean | undefined;

export interface ReplyPart {
  text: string;
  format?: "markdown";
}

/** One evolving reply. The channel owns its layout and remote transport. */
export interface ReplyCard extends ReplyPart {
  trackId: string;
  create?: boolean;
  phase: IntegrationLive["state"] | "completed" | "failed" | "cancelled";
  multipart?: boolean;
}

/** A definitive refusal. Timeouts and ambiguous responses must never trigger a second post. */
export class CardRejected extends Error {
  constructor(readonly reason: "permission" | "unavailable" | "missing") {
    super(`Live reply rejected (${reason}).`);
  }
}

export interface Delivery extends ReplyPart {
  id: string;
  card?: ReplyCard;
  action?: { code: string; labels: string[] };
}
export type Membership = "present" | "absent" | "permission" | "unavailable";

/** Safe, channel-independent reasons. Only a confirmed loss of membership stops a chat. */
export class GroupDeliveryError extends Error {
  constructor(readonly issue: NonNullable<BotChatHealth["issue"]>) {
    super(`Group delivery failed (${issue}).`);
  }
}

export interface Channel {
  readonly installation: string;
  readonly capabilities: { buttons: boolean; replies: boolean; maxTextBytes?: number };
  renderReply?(text: string, format: BotResponse["format"]): ReplyPart[];
  /** Omit on channels without editable replies. Return undefined if the full answer cannot fit. */
  renderCard?(
    text: string,
    format: BotResponse["format"],
    verbatim?: boolean,
  ): ReplyPart | undefined;
  /** Check current access for both incoming messages and persisted work. */
  allows?(address: Address): boolean;
  /** Return only currently authorized groups. A membership check must never post. */
  groups?(): Address[];
  checkMembership?(address: Address): Promise<Membership>;
  forgetGroup?(address: Address): void;
  start(accept: Accept): Promise<void>;
  stop(): void;
  send(to: Address, message: Delivery, current?: () => boolean): Promise<{ messageId?: string }>;
  download?(reference: string): Promise<Blob>;
}

/** A managed channel accepts pairing requests before opening its gateway. */
export interface ManagedChannel extends Channel {
  authorize(owner: BotOwner, chats: BotChat[]): void;
  allows(address: Address): boolean;
  /** Only the fixed pairing notifications may use the original request's reply capability. */
  replyToBind(notice: BotPairingNotice): Promise<void>;
}

export interface Integration {
  readonly identity: string;
  execute(command: IntegrationCommand): Promise<IntegrationReceipt>;
  poll(after: number, live?: boolean, watch?: string): Promise<IntegrationEventPage>;
  upload(actorId: string, file: Blob, name: string): Promise<string>;
}

export class HubError extends Error {
  constructor(
    readonly status: number,
    readonly reason?: string,
  ) {
    super(`Integration API returned HTTP ${status}`);
  }
}

/** A permanent failure to retrieve an attachment. Retrying the prompt without it is unsafe. */
export class MediaUnavailable extends Error {}

export function digest(...fields: string[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}
