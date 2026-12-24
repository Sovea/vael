import { createHash } from "node:crypto";

// Keep actor IDs identical across foreground gateways, managed workers and Hub admission.
function digest(...fields: string[]) {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex");
}

export function botInstallation(channel: string, clientId: string, tenant: string, sender: string) {
  return digest(channel, clientId, tenant, sender);
}

export function botActor(
  installation: string,
  tenant: string,
  sender: string,
  conversation: string,
) {
  return digest(installation, tenant, sender, conversation);
}

/** Public join key scoped to a managed connection, independent of its live pairing state. */
export function botConversationId(connectionId: string, grantId: string, actorId: string) {
  return digest(connectionId, grantId, actorId);
}
