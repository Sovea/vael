import { prefixMessages } from "../../types.js";
import { cliEn } from "./cli.js";
import { commonEn } from "./common.js";
import { composerEn } from "./composer.js";
import { desktopEn } from "./desktop.js";
import { errorsEn } from "./errors.js";
import { fleetEn } from "./fleet.js";
import { inspectorEn } from "./inspector.js";
import { pushEn } from "./push.js";
import { settingsEn } from "./settings.js";
import { tasksEn } from "./tasks.js";

export const enNamespaces = {
  common: commonEn,
  tasks: tasksEn,
  composer: composerEn,
  inspector: inspectorEn,
  settings: settingsEn,
  fleet: fleetEn,
  desktop: desktopEn,
  push: pushEn,
  errors: errorsEn,
  cli: cliEn,
} as const;

export type VaelNamespace = keyof typeof enNamespaces;

export const enMessages = {
  ...prefixMessages("common", commonEn),
  ...prefixMessages("tasks", tasksEn),
  ...prefixMessages("composer", composerEn),
  ...prefixMessages("inspector", inspectorEn),
  ...prefixMessages("settings", settingsEn),
  ...prefixMessages("fleet", fleetEn),
  ...prefixMessages("desktop", desktopEn),
  ...prefixMessages("push", pushEn),
  ...prefixMessages("errors", errorsEn),
  ...prefixMessages("cli", cliEn),
} as const;

export type VaelMessageCatalog = typeof enMessages;
export type VaelMessageKey = keyof VaelMessageCatalog & string;
