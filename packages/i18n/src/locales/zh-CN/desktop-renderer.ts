import { prefixMessages } from "../../types.js";
import commonZhCn from "./common.json" with { type: "json" };
import desktopZhCn from "./desktop.json" with { type: "json" };

/** Desktop Launcher renderer zh-CN catalog (only common + desktop namespaces). */
export const zhCnDesktopRendererMessages = {
  ...prefixMessages("common", commonZhCn),
  ...prefixMessages("desktop", desktopZhCn),
} as const;
