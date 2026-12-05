export interface VaelDesktopBridge {
  readonly isElectron: boolean;
  setTrayBadge(payload: {
    activeCount: number;
    needsDecisionCount: number;
    readyReviewCount: number;
  }): void;
  notify(payload: { title: string; body: string; taskId?: string }): void;
  openIde(payload: {
    worktreePath: string;
    sshHost?: string | null;
    editor?: "cursor" | "vscode";
  }): Promise<{ ok: boolean; error?: string }>;
  openTerminal(payload: {
    worktreePath: string;
    sshHost?: string | null;
  }): Promise<{ ok: boolean; error?: string }>;
  onQuickDelegate(callback: () => void): () => void;
  onFocusTask(callback: (taskId: string) => void): () => void;
}

declare global {
  interface Window {
    vaelDesktop?: VaelDesktopBridge;
  }
}

export function getDesktopBridge(): VaelDesktopBridge | null {
  if (typeof window === "undefined") return null;
  return window.vaelDesktop ?? null;
}
