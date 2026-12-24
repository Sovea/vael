import { z } from "zod";

/** Headless client protocol. These DTOs never carry Web snapshots or provider configuration. */
export const INTEGRATION_API = "/api/integrations/v1";
const key = z.string().min(1).max(256);
export const IntegrationIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
export const IntegrationGrantInputSchema = z.strictObject({
  id: IntegrationIdSchema,
  label: z.string().trim().min(1).max(100),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  profileId: key.optional(),
  nodeId: key.optional(),
  readOnly: z.boolean().default(true),
  permissionMode: z.literal("ask").default("ask"),
  initialRepos: z
    .array(z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/))
    .max(12)
    .default([]),
});
export type IntegrationGrantInput = z.infer<typeof IntegrationGrantInputSchema>;
export const IntegrationClientSchema = IntegrationGrantInputSchema.omit({ tokenHash: true }).extend(
  {
    createdAt: z.number().int(),
    startSeq: z.number().int().nonnegative(),
    revokedAt: z.number().int().nullable(),
  },
);
export type IntegrationClient = z.infer<typeof IntegrationClientSchema>;

const request = { requestId: key, actorId: key };
const text = z.string().trim().min(1).max(64_000);
export const IntegrationCommandSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    ...request,
    kind: z.literal("submit"),
    taskId: key.optional(),
    prompt: text,
    attachmentIds: z.array(key).max(20).optional(),
  }),
  z.strictObject({ ...request, kind: z.literal("cancel"), taskId: key, turnId: key }),
  z
    .strictObject({
      ...request,
      kind: z.literal("decide"),
      taskId: key,
      decisionId: key,
      optionId: key.optional(),
      answerText: text.optional(),
    })
    .refine(
      (v) => Boolean(v.optionId) !== Boolean(v.answerText),
      "Provide exactly one decision answer",
    ),
  z.strictObject({
    ...request,
    kind: z.literal("permission"),
    taskId: key,
    runId: key,
    permissionId: key,
    optionId: key,
  }),
]);
export type IntegrationCommand = z.infer<typeof IntegrationCommandSchema>;
export const IntegrationReceiptSchema = z.strictObject({
  taskId: key,
  turnId: key,
  runId: key.nullable(),
  status: z.enum(["accepted", "answered", "cancelled"]),
});
export type IntegrationReceipt = z.infer<typeof IntegrationReceiptSchema>;

const origin = { actorId: key, taskId: key, turnId: key, runId: key };
const event = { ...origin, seq: z.number().int().positive() };
const option = { id: key, label: z.string() };
// Never pass through a provider's description, path, parameters or result.
const activity = z
  .array(
    z.strictObject({
      kind: z.enum(["read", "search", "edit", "execute", "fetch", "tool"]),
      status: z.enum(["running", "completed", "failed"]),
    }),
  )
  .max(6)
  .optional();
export const IntegrationEventSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...event, kind: z.literal("turn.started"), requestId: key }),
  z.strictObject({
    ...event,
    kind: z.enum(["turn.completed", "turn.failed", "turn.cancelled"]),
    text: z.string(),
    activity,
  }),
  z.strictObject({
    ...event,
    kind: z.literal("decision.requested"),
    decisionId: key,
    title: z.string(),
    options: z.array(z.strictObject(option)),
    allowFreeform: z.boolean(),
  }),
  z.strictObject({ ...event, kind: z.literal("decision.answered"), decisionId: key }),
]);
export type IntegrationEvent = z.infer<typeof IntegrationEventSchema>;
export const IntegrationPermissionSchema = z.strictObject({
  ...origin,
  permissionId: key,
  toolTitle: z.string(),
  options: z.array(z.strictObject({ ...option, kind: z.enum(["allow_once", "reject_once"]) })),
});
export type IntegrationPermission = z.infer<typeof IntegrationPermissionSchema>;
/** Replaceable snapshots for live delivery. Never part of the durable event cursor. */
export const IntegrationLiveSchema = z.strictObject({
  ...origin,
  startedAt: z.number().int().nonnegative(),
  state: z.enum(["working", "tools", "writing", "waiting"]),
  text: z.string().max(64000).optional(),
  activity,
});
export type IntegrationLive = z.infer<typeof IntegrationLiveSchema>;
export const IntegrationEventPageSchema = z.strictObject({
  cursor: z.number().int().nonnegative(),
  hasMore: z.boolean(),
  events: z.array(IntegrationEventSchema),
  /** Opt-in deletions in this cursor range. A deleted task has no remaining run events. */
  deletedTaskIds: z.array(key).optional(),
  permissions: z.array(IntegrationPermissionSchema),
  live: z.array(IntegrationLiveSchema).optional(),
  /** Only returned to watchers. Independent of the durable event cursor. */
  liveRevision: z.string().optional(),
});
export type IntegrationEventPage = z.infer<typeof IntegrationEventPageSchema>;
