import type { ControlPlaneContext } from "./context.js";

/** Every control-plane service, keyed by the accessor used in `this.services.<key>`. */
export type ServiceRegistry = Record<string, never>;

export function createServices(_ctx: ControlPlaneContext): ServiceRegistry {
  return {};
}
