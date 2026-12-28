export const fleetEn = {
  "authGate.bearerTokenLabel": "Bearer token",
  "authGate.clearSavedToken": "Clear saved token",
  "authGate.connected": "Connected",
  "authGate.disclosureAuthToken":
    "When <code>{envPrefix}AUTH_TOKEN</code> or <code>--token</code> was passed on startup, paste that exact value above.",
  "authGate.disclosureDataDir":
    "If you used <code>--data-dir '<'path'>'</code>, the generated file is stored at <code>'<'path'>'/auth.token</code>.",
  "authGate.disclosurePairing":
    "Once signed in, pair remote execution machines directly from <code>Settings → Machines</code> using a one-time pairing code (no hub master token needed).",
  "authGate.disclosureSummary":
    "Started with {envPrefix}AUTH_TOKEN, --token, or a custom data directory?",
  "authGate.guideLogHint":
    "You can also check the <code>{daemonBin}</code> startup log for <code>[{daemonBin} security]</code>.",
  "authGate.guideText":
    "On the machine running <code>{daemonBin}</code>, read the generated token file or run the CLI helper:",
  "authGate.guideTitle": "Where to find the token",
  "authGate.hideToken": "Hide token",
  "authGate.leadMismatch":
    "The token stored in this browser does not match this {brand} hub. Paste the current bearer token from the server to reconnect.",
  "authGate.leadRequired":
    "This hub is bound to a non-loopback address and requires a bearer token. The token stays in this browser only and is never placed in URLs.",
  "authGate.showToken": "Show token",
  "authGate.titleMismatch": "Saved token rejected",
  "authGate.titleRequired": "Connect to remote hub",
  "authGate.tokenRejected": "Token rejected by hub.",
  "authGate.verifyAndConnect": "Verify and connect",
  "authGate.verifying": "Verifying…",
  "palette.action.addRepo": "Add repository",
  "palette.action.addRepoHint": "Local, clone, or new",
  "palette.action.hideSidebar": "Hide sidebar",
  "palette.action.languagePrefix": "Language: {language}",
  "palette.action.newTask": "New task",
  "palette.action.paletteCustom": "Palette: Customize colors…",
  "palette.action.paletteCustomHint": "OKLCH customizer",
  "palette.action.palettePrefix": "Palette: {name}",
  "palette.action.settingsPrefix": "Settings: {section}",
  "palette.action.showSidebar": "Show sidebar",
  "palette.action.switchTerminalDock": "Switch terminal dock (Right / Bottom)",
  "palette.action.themeDark": "Theme: Dark",
  "palette.action.themeLight": "Theme: Light",
  "palette.action.themeSystem": "Theme: Follow system",
  "palette.action.toggleTerminal": "Toggle terminal",
  "palette.activeValue": "Active ({value})",
  "palette.empty": "No matching tasks or commands.",
  "palette.footerNav": "Navigate with ↑ ↓ and Enter",
  "palette.footerNewTask": "⌘N for new task",
  "palette.group.actions": "Actions",
  "palette.group.tasks": "Tasks",
  "palette.placeholder": "Jump to a task, setting, or command…",
} as const satisfies Record<string, string>;
