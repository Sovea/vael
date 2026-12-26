import { z } from "zod";
import { IntegrationGrantInputSchema, IntegrationIdSchema } from "./integrations.js";

export const BOT_API = "/api/bots";
/** A foreground adapter's application credentials must stay out of agent and terminal environments. */
export const BOT_SECRET_ENV_SUFFIXES = ["DINGTALK_CLIENT_SECRET", "FEISHU_APP_SECRET"] as const;
export const BOT_LEAD_SETUP = "Set the Default Lead Provider in Settings → Providers → Defaults.";
const key = z.string().trim().min(1).max(512);
export const BotPolicySchema = IntegrationGrantInputSchema.pick({
  profileId: true,
  nodeId: true,
  readOnly: true,
  initialRepos: true,
});
export type BotPolicy = z.infer<typeof BotPolicySchema>;
export const BotConnectSchema = z.strictObject({
  channel: z.literal("dingtalk"),
  clientId: key,
  clientSecret: key,
  label: z.string().trim().min(1).max(80).optional(),
  reuse: IntegrationIdSchema.optional(),
});
export type BotConnect = z.infer<typeof BotConnectSchema>;
const instructions = z.string().trim().max(4000);
export const BotResponseSchema = z.strictObject({
  format: z.enum(["auto", "markdown", "plain"]).default("auto"),
  streaming: z.enum(["auto", "off"]).default("auto"),
  progress: z.boolean().default(true),
});
export type BotResponse = z.infer<typeof BotResponseSchema>;
export const BotPreferencesSchema = z.strictObject({
  instructions: instructions.default(""),
  language: z.enum(["auto", "en", "zh", "ja", "ko", "fr", "es", "de"]).default("auto"),
  style: z.enum(["natural", "professional", "friendly"]).default("natural"),
  detail: z.enum(["balanced", "concise", "detailed"]).default("balanced"),
  response: BotResponseSchema.prefault({}),
});
export type BotPreferences = z.infer<typeof BotPreferencesSchema>;
export const BotActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("approve"),
    requestId: key,
    policy: BotPolicySchema.optional(),
  }),
  z.strictObject({ action: z.literal("reject"), requestId: key }),
  z.strictObject({ action: z.literal("preferences"), preferences: BotPreferencesSchema }),
  z.strictObject({
    action: z.literal("chatInstructions"),
    chatId: z.string().min(1).max(520),
    instructions,
  }),
  z.strictObject({ action: z.literal("policy"), policy: BotPolicySchema }),
  z.strictObject({ action: z.enum(["pause", "resume", "refresh", "disconnect", "retry"]) }),
  z.strictObject({
    action: z.enum(["pauseChat", "resumeChat", "unbind", "test", "checkChat"]),
    chatId: z.string().min(1).max(520),
  }),
  z.strictObject({ action: z.literal("credentials"), clientSecret: key }),
]);
export type BotAction = z.infer<typeof BotActionSchema>;
export interface BotOwner {
  tenant: string;
  sender: string;
  name: string;
}

export const BotTaskOriginSchema = z.object({
  connectionId: z.string().min(1),
  channel: z.string().min(1),
  botLabel: z.string().min(1),
  conversationId: z.string().min(1),
  chatName: z.string().optional(),
  chatKind: z.enum(["group", "direct"]).optional(),
});
export type BotTaskOrigin = z.infer<typeof BotTaskOriginSchema>;

export interface BotConversationTurn {
  id: string;
  prompt: string;
  createdAt: number;
  reply?: string;
  completedAt?: number;
  status: string;
}

// A channel can verify group membership without proving that it can send a message.
export const BotChatHealthSchema = z.strictObject({
  state: z.enum(["unverified", "available", "absent", "awaiting_mention", "delivery_issue"]),
  lastConfirmedAt: z.number().int().nonnegative().max(8.64e15).optional(),
  checkedAt: z.number().int().nonnegative().max(8.64e15).optional(),
  checkIssue: z.enum(["permission", "unavailable"]).optional(),
  issue: z.enum(["permission", "restricted", "unreachable", "transient", "disbanded"]).optional(),
});
export type BotChatHealth = z.infer<typeof BotChatHealthSchema>;
export interface BotChat {
  conversationId?: string;
  id: string;
  kind: "group" | "direct";
  name: string;
}
export interface BotPairing {
  owner: BotOwner;
  chat: BotChat;
  requestId: string;
  expiresAt: number;
}
/** Minimal, transient navigation snapshot. Full identities stay in the admin API. */
export const BotConnectionRequestsSchema = z.array(
  z.strictObject({ connectionId: key, requestId: key, expiresAt: z.number().int() }),
);
export type BotConnectionRequest = z.infer<typeof BotConnectionRequestsSchema>[number];

const noticeStage = z.enum(["pending", "reminder", "approved", "rejected", "expired"]);
export interface BotPairingNotice {
  type: "pairingNotice";
  requestId: string;
  messageId: string;
  owner: BotOwner;
  chatId: string;
  stage: z.infer<typeof noticeStage>;
  expiresAt: number;
  additional: boolean;
}
export interface BotPairingDelivery
  extends Pick<BotPairingNotice, "requestId" | "chatId" | "stage"> {
  status: "waiting" | "sending" | "sent" | "failed";
}
export interface BotConnection {
  id: string;
  channel: "dingtalk";
  clientId: string;
  label: string;
  status: "connecting" | "online" | "reconnecting" | "paused" | "error";
  issue?: string;
  grantId?: string;
  reused: boolean;
  policy: BotPolicy;
  preferences?: BotPreferences;
  cardStatus?: "available" | "permission" | "unavailable";
  /** Empty when the Hub has no default. Older Hubs omit this field. */
  defaultLeadAgentId?: string;
  owner?: BotOwner;
  chats: (BotChat & { paused: boolean; instructions?: string; health?: BotChatHealth })[];
  pending?: BotPairing;
  /** Latest pairing feedback in this session, independent of access and task delivery. */
  pairingDelivery?: BotPairingDelivery;
  pairing?: { code: string; expiresAt: number };
}
export interface BotList {
  scanAvailable?: boolean;
  connections: BotConnection[];
  reusable: { id: string; label: string; policy: BotPolicy }[];
}
export type BotScan =
  | { id: string; status: "starting" | "failed" | "expired" }
  | { id: string; status: "waiting"; verificationUrl: string; expiresAt: number }
  | { id: string; status: "connected"; connection: BotConnection };

// Private process IPC. Never return worker configuration from an HTTP endpoint.
export interface BotWorkerConfig {
  channel: "dingtalk";
  clientId: string;
  clientSecret: string;
  active?: {
    hubUrl: string;
    /** Public leaf certificate for the managed loopback connection only. */
    hubCertificate?: string;
    token: string;
    database: string;
    owner: BotOwner;
    chats: BotChat[];
    response?: BotResponse;
    identityOrigin?: string;
  };
}
export type BotWorkerInput =
  | { type: "register"; channel: "dingtalk"; source: string }
  | { type: "configure"; config: BotWorkerConfig }
  | BotPairingNotice
  | { type: "test"; requestId: string; chatId: string }
  | { type: "checkChat"; requestId: string; chatId: string };
export const BotWorkerEventSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("registration"),
    verificationUrl: z.string().min(1).max(1536),
    expiresAt: z.number().int(),
  }),
  z.strictObject({ type: z.literal("registered"), clientId: key, clientSecret: key }),
  z.strictObject({ type: z.literal("registrationEnded"), status: z.enum(["expired", "failed"]) }),
  z.strictObject({
    type: z.literal("status"),
    status: z.enum(["connecting", "online", "reconnecting", "error"]),
    issue: z.string().max(300).optional(),
  }),
  z.strictObject({
    type: z.literal("bind"),
    messageId: key,
    code: z
      .string()
      .regex(/^[0-9]{6}$/)
      .optional(),
    owner: z.strictObject({ tenant: key, sender: key, name: key }),
    chat: z.strictObject({
      id: z.string().min(1).max(520),
      kind: z.enum(["group", "direct"]),
      name: key,
    }),
  }),
  z.strictObject({
    type: z.literal("chatHealth"),
    chatId: z.string().min(1).max(520),
    health: BotChatHealthSchema,
  }),
  z.strictObject({ type: z.literal("checkChat"), requestId: key, ok: z.boolean() }),
  z.strictObject({
    type: z.literal("pairingNotice"),
    requestId: key,
    stage: noticeStage,
    ok: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("cardStatus"),
    status: z.enum(["available", "permission", "unavailable"]),
  }),
  z.strictObject({ type: z.literal("test"), requestId: key, ok: z.boolean() }),
]);
export type BotWorkerEvent = z.infer<typeof BotWorkerEventSchema>;
