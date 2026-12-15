import type { VaelControlPlane } from "../control-plane.js";
import type { ControlPlaneContext } from "./context.js";
import type { ServiceRegistry } from "./registry.js";

/** Base class of every control-plane service: shared context plus late-bound sibling services. */
export abstract class ControlPlaneService {
  constructor(protected readonly ctx: ControlPlaneContext) {}

  protected get services(): ServiceRegistry {
    return this.ctx.services;
  }

  /** Transitional access to members that still live on the facade. */
  protected get cp(): VaelControlPlane {
    return this.ctx.cp;
  }
}
