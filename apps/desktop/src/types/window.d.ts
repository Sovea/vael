/// <reference types="vite/client" />
import type { DESKTOP_ADMIN_GLOBAL_KEY } from "../common/constants/window.js";
import type { DesktopAdminApi } from "../common/types.js";

declare global {
  interface Window {
    readonly [DESKTOP_ADMIN_GLOBAL_KEY]?: DesktopAdminApi;
  }
}
