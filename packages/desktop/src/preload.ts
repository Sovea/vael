import { contextBridge, ipcRenderer } from "electron";

export interface TrayBadgePayload {
  activeCount: number;
  needsDecisionCount: number;
  readyReviewCount: number;
}

export interface DesktopNotifyPayload {
  title: string;
  body: string;
  taskId?: string;
}

export interface OpenIdePayload {
  worktreePath: string;
  sshHost?: string | null;
  editor?: "cursor" | "vscode";
}

export interface OpenTerminalPayload {
  worktreePath: string;
  sshHost?: string | null;
}

export interface AuthLoopbackBridgePayload {
  sessionId: string;
  port: number;
  pathname: string;
  relayEndpointUrl: string;
  authToken?: string | null;
}

contextBridge.exposeInMainWorld("vaelDesktop", {
  isElectron: true,
  setTrayBadge: (payload: TrayBadgePayload) => {
    ipcRenderer.send("vael:setTrayBadge", payload);
  },
  notify: (payload: DesktopNotifyPayload) => {
    ipcRenderer.send("vael:notify", payload);
  },
  openIde: (payload: OpenIdePayload): Promise<{ ok: boolean; error?: string }> => {
    return ipcRenderer.invoke("vael:openIde", payload);
  },
  openTerminal: (payload: OpenTerminalPayload): Promise<{ ok: boolean; error?: string }> => {
    return ipcRenderer.invoke("vael:openTerminal", payload);
  },
  startAuthLoopbackBridge: (
    payload: AuthLoopbackBridgePayload,
  ): Promise<{ ok: boolean; error?: string }> => {
    return ipcRenderer.invoke("vael:startAuthLoopbackBridge", payload);
  },
  stopAuthLoopbackBridge: (sessionId: string): Promise<void> => {
    return ipcRenderer.invoke("vael:stopAuthLoopbackBridge", sessionId);
  },
  onQuickDelegate: (callback: () => void): (() => void) => {
    const handler = () => callback();
    ipcRenderer.on("vael:quickDelegate", handler);
    return () => ipcRenderer.removeListener("vael:quickDelegate", handler);
  },
  onFocusTask: (callback: (taskId: string) => void): (() => void) => {
    const handler = (_ev: Electron.IpcRendererEvent, taskId: string) => callback(taskId);
    ipcRenderer.on("vael:focusTask", handler);
    return () => ipcRenderer.removeListener("vael:focusTask", handler);
  },
});
