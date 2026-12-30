import { prefixMessages } from "../../types.js";
import commonZhCn from "./common.json" with { type: "json" };
import composerZhCn from "./composer.json" with { type: "json" };
import errorsZhCn from "./errors.json" with { type: "json" };
import fleetZhCn from "./fleet.json" with { type: "json" };
import inspectorZhCn from "./inspector.json" with { type: "json" };
import pushZhCn from "./push.json" with { type: "json" };
import settingsZhCn from "./settings.json" with { type: "json" };
import tasksZhCn from "./tasks.json" with { type: "json" };

/** Web-surface zh-CN catalog (excludes CLI & Desktop-only namespaces). */
export const zhCnWebMessages = {
  ...prefixMessages("common", commonZhCn),
  ...prefixMessages("tasks", tasksZhCn),
  ...prefixMessages("composer", composerZhCn),
  ...prefixMessages("inspector", inspectorZhCn),
  ...prefixMessages("settings", settingsZhCn),
  ...prefixMessages("fleet", fleetZhCn),
  ...prefixMessages("push", pushZhCn),
  ...prefixMessages("errors", errorsZhCn),
} as const;
