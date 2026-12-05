import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  Menu,
  Notification,
  nativeImage,
  shell,
  Tray,
} from "electron";
import type {
  DesktopNotifyPayload,
  OpenIdePayload,
  OpenTerminalPayload,
  TrayBadgePayload,
} from "./preload.js";

const HUB_URL = process.env.VAEL_HUB_URL ?? "http://127.0.0.1:7420";
const QUICK_DELEGATE_SHORTCUT = process.env.VAEL_QUICK_SHORTCUT ?? "CommandOrControl+Shift+V";

const here = path.dirname(fileURLToPath(import.meta.url));
let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;

// Inline 16x16 Forged Iron / Deep Moss / Amber Gold Vael mark (zero external asset dependency)
const TRAY_ICON_DATA_URL =
  "data:image/svg+xml;base64," +
  Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16">` +
      `<rect width="16" height="16" rx="4" fill="#233D32"/>` +
      `<path d="M4.2 4.5L8 12.2L11.8 4.5" fill="none" stroke="#D49A3A" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/>` +
      `</svg>`,
  ).toString("base64");

function focusMainWindow(): BrowserWindow {
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow();
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  return mainWindow;
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: "Vael — Mission Control",
    backgroundColor: "#1C1E21",
    webPreferences: {
      preload: path.join(here, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  void win.loadURL(HUB_URL);

  win.on("close", (event) => {
    // Keep Vael resident in system tray so ambient badge & notifications keep running
    if (process.platform === "darwin" && !isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  return win;
}

let isQuitting = false;

function buildTrayLabel(badge: TrayBadgePayload): string {
  const parts: string[] = [];
  if (badge.needsDecisionCount > 0) {
    parts.push(`!${badge.needsDecisionCount}`);
  }
  if (badge.readyReviewCount > 0) {
    parts.push(`✓${badge.readyReviewCount}`);
  }
  if (badge.activeCount > 0 && parts.length === 0) {
    parts.push(`${badge.activeCount}`);
  }
  return parts.join(" ");
}

function setupTray(): void {
  const icon = nativeImage.createFromDataURL(TRAY_ICON_DATA_URL);
  tray = new Tray(icon);
  tray.setToolTip(`Vael Mission Control (${HUB_URL})`);

  const contextMenu = Menu.buildFromTemplate([
    {
      label: "Open Mission Control",
      click: () => focusMainWindow(),
    },
    {
      label: "Quick Delegate Task",
      accelerator: QUICK_DELEGATE_SHORTCUT,
      click: () => {
        const win = focusMainWindow();
        win.webContents.send("vael:quickDelegate");
      },
    },
    { type: "separator" },
    {
      label: `Hub: ${HUB_URL}`,
      enabled: false,
    },
    { type: "separator" },
    {
      label: "Quit Vael",
      click: () => {
        isQuitting = true;
        app.quit();
      },
    },
  ]);
  tray.setContextMenu(contextMenu);
  tray.on("click", () => focusMainWindow());
}

function registerIpcHandlers(): void {
  ipcMain.on("vael:setTrayBadge", (_event, payload: TrayBadgePayload) => {
    if (!tray) return;
    const label = buildTrayLabel(payload);
    if (process.platform === "darwin") {
      tray.setTitle(label ? ` ${label}` : "");
    }
    tray.setToolTip(
      `Vael — ${payload.needsDecisionCount} decision · ${payload.readyReviewCount} review · ${payload.activeCount} active`,
    );
  });

  ipcMain.on("vael:notify", (_event, payload: DesktopNotifyPayload) => {
    if (!Notification.isSupported()) return;
    const notif = new Notification({
      title: payload.title,
      body: payload.body,
    });
    notif.on("click", () => {
      const win = focusMainWindow();
      if (payload.taskId) {
        win.webContents.send("vael:focusTask", payload.taskId);
      }
    });
    notif.show();
  });

  ipcMain.handle(
    "vael:openIde",
    async (_event, payload: OpenIdePayload): Promise<{ ok: boolean; error?: string }> => {
      const editor = payload.editor ?? "cursor";
      try {
        if (payload.sshHost) {
          const scheme = editor === "vscode" ? "vscode" : "cursor";
          const remoteUri = `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(payload.sshHost)}${payload.worktreePath}`;
          await shell.openExternal(remoteUri);
          return { ok: true };
        }
        const cmd = editor === "vscode" ? "code" : "cursor";
        await new Promise<void>((resolve, reject) => {
          execFile(cmd, [payload.worktreePath], (err) => (err ? reject(err) : resolve()));
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  ipcMain.handle(
    "vael:openTerminal",
    async (_event, payload: OpenTerminalPayload): Promise<{ ok: boolean; error?: string }> => {
      try {
        if (process.platform === "darwin") {
          const script = payload.sshHost
            ? `tell application "Terminal" to do script "ssh -t ${payload.sshHost} 'cd ${payload.worktreePath} && exec $SHELL -l'"`
            : `tell application "Terminal" to do script "cd '${payload.worktreePath.replace(/'/g, "'\\''")}'"`;
          await new Promise<void>((resolve, reject) => {
            execFile("osascript", ["-e", script], (err) => (err ? reject(err) : resolve()));
          });
          return { ok: true };
        }
        if (process.platform === "win32") {
          const args = payload.sshHost
            ? ["ssh", "-t", payload.sshHost, `cd ${payload.worktreePath} && exec $SHELL -l`]
            : ["-d", payload.worktreePath];
          await new Promise<void>((resolve, reject) => {
            execFile("wt.exe", args, (err) => (err ? reject(err) : resolve()));
          });
          return { ok: true };
        }
        // Linux desktop fallback
        const args = payload.sshHost
          ? ["-e", "ssh", "-t", payload.sshHost, `cd ${payload.worktreePath} && exec $SHELL -l`]
          : ["--working-directory", payload.worktreePath];
        await new Promise<void>((resolve, reject) => {
          execFile("x-terminal-emulator", args, (err) => (err ? reject(err) : resolve()));
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
}

app.on("before-quit", () => {
  isQuitting = true;
});

app.on("will-quit", () => {
  globalShortcut.unregisterAll();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  focusMainWindow();
});

void app.whenReady().then(() => {
  registerIpcHandlers();
  setupTray();
  mainWindow = createMainWindow();

  globalShortcut.register(QUICK_DELEGATE_SHORTCUT, () => {
    const win = focusMainWindow();
    win.webContents.send("vael:quickDelegate");
  });
});
