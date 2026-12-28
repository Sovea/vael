import { prefixMessages } from "../../types.js";
import cliZhCn from "./cli.json" with { type: "json" };
import commonZhCn from "./common.json" with { type: "json" };
import composerZhCn from "./composer.json" with { type: "json" };
import desktopZhCn from "./desktop.json" with { type: "json" };
import errorsZhCn from "./errors.json" with { type: "json" };
import fleetZhCn from "./fleet.json" with { type: "json" };
import inspectorZhCn from "./inspector.json" with { type: "json" };
import pushZhCn from "./push.json" with { type: "json" };
import settingsZhCn from "./settings.json" with { type: "json" };
import tasksZhCn from "./tasks.json" with { type: "json" };

export const zhCnNamespaces = {
  common: commonZhCn,
  tasks: tasksZhCn,
  composer: composerZhCn,
  inspector: inspectorZhCn,
  settings: settingsZhCn,
  fleet: fleetZhCn,
  desktop: desktopZhCn,
  push: pushZhCn,
  errors: errorsZhCn,
  cli: cliZhCn,
} as const;

export const zhCnMessages: Readonly<Record<string, string>> = {
  ...prefixMessages("common", commonZhCn),
  ...prefixMessages("tasks", tasksZhCn),
  ...prefixMessages("composer", composerZhCn),
  ...prefixMessages("inspector", inspectorZhCn),
  ...prefixMessages("settings", settingsZhCn),
  ...prefixMessages("fleet", fleetZhCn),
  ...prefixMessages("desktop", desktopZhCn),
  ...prefixMessages("push", pushZhCn),
  ...prefixMessages("errors", errorsZhCn),
  ...prefixMessages("cli", cliZhCn),
};
