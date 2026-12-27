export const APP_SCHEMA = "app";

export const APP_SCHEMA_HOST = {
  PAGE: "page",
} as const satisfies Record<string, string>;

export type AppSchemaHost = (typeof APP_SCHEMA_HOST)[keyof typeof APP_SCHEMA_HOST];

export const LAUNCHER_ORIGIN = `${APP_SCHEMA}://${APP_SCHEMA_HOST.PAGE}`;

export const DESKTOP_IPC_NAMESPACE = "vael-desktop";
export const DESKTOP_MIREL_NAMESPACE = "vael-desktop";
export const DESKTOP_ADMIN_GLOBAL_KEY = "__VAEL_DESKTOP__" as const;
