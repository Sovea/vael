import { execFile } from "node:child_process";
import http from "node:http";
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
  AuthLoopbackBridgePayload,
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
const activeLoopbackBridges = new Map<
  string,
  { server: http.Server; timer: ReturnType<typeof setTimeout> }
>();

function stopLoopbackBridge(sessionId: string): void {
  const existing = activeLoopbackBridges.get(sessionId);
  if (!existing) return;
  clearTimeout(existing.timer);
  activeLoopbackBridges.delete(sessionId);
  try {
    existing.server.close();
  } catch {
    // Ignore close errors
  }
}

function stopAllLoopbackBridges(): void {
  for (const sessionId of [...activeLoopbackBridges.keys()]) {
    stopLoopbackBridge(sessionId);
  }
}

function renderBridgeHtml(title: string, detail: string, ok: boolean): string {
  const accent = ok ? "#58B88A" : "#E06C65";
  const escapedTitle = title.replace(/[<>&"]/g, "");
  const escapedDetail = detail.replace(/[<>&"]/g, "");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${escapedTitle}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #111110; color: #F2EFE9; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .box { max-width: 420px; padding: 28px 32px; border: 1px solid #2A2A27; border-left: 3px solid ${accent}; border-radius: 10px; background: #181816; }
    h1 { margin: 0 0 8px; font-size: 18px; font-weight: 600; }
    p { margin: 0; font-size: 14px; line-height: 1.5; color: #A8A6A0; }
  </style>
</head>
<body>
  <div class="box">
    <h1>${escapedTitle}</h1>
    <p>${escapedDetail}</p>
  </div>
</body>
</html>`;
}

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
      const editorRaw = (payload.editor ?? "code").trim();
      const editorCmd = editorRaw === "vscode" ? "code" : editorRaw || "code";
      try {
        if (payload.sshHost) {
          const schemeMap: Record<string, string> = {
            code: "vscode",
            vscode: "vscode",
            cursor: "cursor",
            windsurf: "windsurf",
          };
          const scheme = schemeMap[editorCmd.toLowerCase()];
          if (!scheme) {
            return {
              ok: false,
              error: `Remote SSH open is not supported for '${editorCmd}'. Use VS Code, Cursor, Windsurf, or open via Terminal.`,
            };
          }
          const remoteUri = `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(payload.sshHost)}${payload.worktreePath}`;
          await shell.openExternal(remoteUri);
          return { ok: true };
        }
        await new Promise<void>((resolve, reject) => {
          execFile(editorCmd, [payload.worktreePath], (err) => (err ? reject(err) : resolve()));
        });
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  function quotePosixShell(arg: string): string {
    return `'${arg.replace(/'/g, "'\\''")}'`;
  }

  function escapeAppleScriptString(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");
  }

  ipcMain.handle(
    "vael:openTerminal",
    async (_event, payload: OpenTerminalPayload): Promise<{ ok: boolean; error?: string }> => {
      try {
        const remoteCmd = `cd -- ${quotePosixShell(payload.worktreePath)} && exec "$SHELL" -l`;
        if (process.platform === "darwin") {
          const shellCmd = payload.sshHost
            ? `ssh -t -- ${quotePosixShell(payload.sshHost)} ${quotePosixShell(remoteCmd)}`
            : `cd -- ${quotePosixShell(payload.worktreePath)}`;
          const script = `tell application "Terminal" to do script "${escapeAppleScriptString(shellCmd)}"`;
          await new Promise<void>((resolve, reject) => {
            execFile("osascript", ["-e", script], (err) => (err ? reject(err) : resolve()));
          });
          return { ok: true };
        }
        if (process.platform === "win32") {
          const args = payload.sshHost
            ? ["ssh", "-t", "--", payload.sshHost, remoteCmd]
            : ["-d", payload.worktreePath];
          await new Promise<void>((resolve, reject) => {
            execFile("wt.exe", args, (err) => (err ? reject(err) : resolve()));
          });
          return { ok: true };
        }
        // Linux desktop fallback
        const args = payload.sshHost
          ? ["-e", "ssh", "-t", "--", payload.sshHost, remoteCmd]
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

  ipcMain.handle(
    "vael:startAuthLoopbackBridge",
    async (
      _event,
      payload: AuthLoopbackBridgePayload,
    ): Promise<{ ok: boolean; error?: string }> => {
      if (
        !payload.sessionId ||
        !Number.isInteger(payload.port) ||
        payload.port <= 0 ||
        payload.port > 65535
      ) {
        return { ok: false, error: "Invalid loopback bridge parameters" };
      }

      let hubOrigin: string;
      let relayUrl: URL;
      try {
        hubOrigin = new URL(HUB_URL).origin;
        relayUrl = new URL(payload.relayEndpointUrl);
      } catch {
        return { ok: false, error: "Invalid relay endpoint URL" };
      }
      if (relayUrl.origin !== hubOrigin) {
        return { ok: false, error: "Relay endpoint origin does not match configured Vael Hub" };
      }

      stopLoopbackBridge(payload.sessionId);

      const expectedPath =
        payload.pathname && payload.pathname !== "/" ? payload.pathname.replace(/\/$/, "") : "/";

      const server = http.createServer(async (req, res) => {
        const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${payload.port}`);
        const reqPath =
          reqUrl.pathname && reqUrl.pathname !== "/" ? reqUrl.pathname.replace(/\/$/, "") : "/";

        if (reqPath !== expectedPath) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }

        try {
          const headers: Record<string, string> = { "content-type": "application/json" };
          if (payload.authToken) {
            headers.authorization = `Bearer ${payload.authToken}`;
          }
          const relayRes = await fetch(relayUrl.toString(), {
            method: "POST",
            headers,
            body: JSON.stringify({ callbackUrl: reqUrl.toString() }),
          });
          if (!relayRes.ok) {
            const errText = await relayRes.text();
            res.writeHead(502, { "content-type": "text/html; charset=utf-8" });
            res.end(
              renderBridgeHtml(
                "Sign-in relay failed",
                `Vael could not forward the callback (${relayRes.status}): ${errText.slice(0, 140)}`,
                false,
              ),
            );
            return;
          }
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(
            renderBridgeHtml(
              "Signed in to Vael",
              "Your sign-in callback was relayed to the remote Vael node. You can close this browser tab.",
              true,
            ),
          );
          stopLoopbackBridge(payload.sessionId);
          focusMainWindow();
        } catch (err) {
          res.writeHead(502, { "content-type": "text/html; charset=utf-8" });
          res.end(
            renderBridgeHtml(
              "Could not reach Vael Hub",
              err instanceof Error ? err.message : String(err),
              false,
            ),
          );
        }
      });

      return await new Promise<{ ok: boolean; error?: string }>((resolve) => {
        const onError = (err: Error) => {
          resolve({ ok: false, error: err.message });
        };
        server.once("error", onError);
        server.listen(payload.port, "127.0.0.1", () => {
          server.removeListener("error", onError);
          const timer = setTimeout(() => stopLoopbackBridge(payload.sessionId), 5 * 60_000);
          timer.unref();
          activeLoopbackBridges.set(payload.sessionId, { server, timer });
          resolve({ ok: true });
        });
      });
    },
  );

  ipcMain.handle("vael:stopAuthLoopbackBridge", (_event, sessionId: string) => {
    stopLoopbackBridge(sessionId);
  });
}

app.on("before-quit", () => {
  isQuitting = true;
});

app.on("will-quit", () => {
  stopAllLoopbackBridges();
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
