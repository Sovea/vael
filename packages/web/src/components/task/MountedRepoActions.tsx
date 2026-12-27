import type { TaskRepoRecord } from "@vael/shared";
import { ArrowRightLeft, ChevronLeft, PanelRight, RefreshCw, Terminal, Trash2 } from "lucide-react";
import { useState } from "react";
import { vaelApi } from "../../api/client.js";
import { skipTouchInitialFocus } from "../../lib/input-device.js";
import prim from "../../styles/primitives.module.css";
import ui from "../../styles/ui.module.css";
import ws from "../../styles/workspace-strip.module.css";
import { AdaptiveOverlay } from "../AdaptiveOverlay.js";
import {
  BranchPickerPanel,
  formatShortBaseRef,
  isNonDefaultBaseRef,
} from "../BranchPickerPanel.js";

export function MountedRepoActions({
  taskId,
  mount,
  defaultBranch,
  defaultFetchRemote,
  isClosed,
  unmounting,
  backLabel,
  onBack,
  onViewChange,
  onFocusScope,
  onInspectDiff,
  onUnmount,
  onRetargeted,
  onClose,
}: {
  taskId: string;
  mount: TaskRepoRecord;
  defaultBranch?: string;
  defaultFetchRemote: boolean;
  isClosed: boolean;
  unmounting: boolean;
  backLabel?: string;
  onBack?: () => void;
  onViewChange?: (view: "actions" | "retarget") => void;
  onFocusScope: () => void;
  onInspectDiff: () => void;
  onUnmount: () => void;
  onRetargeted: () => void;
  onClose: () => void;
}) {
  const [view, setView] = useState<"actions" | "retarget">("actions");
  const [fetchOnSwitch, setFetchOnSwitch] = useState(defaultFetchRemote);
  const [busy, setBusy] = useState(false);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [statusInfo, setStatusInfo] = useState<string | null>(null);

  const isDirect = mount.mountMode === "direct";
  const shortBase = formatShortBaseRef(mount.baseRef, defaultBranch);
  const isCustomBase = !isDirect && isNonDefaultBaseRef(mount.baseRef, defaultBranch);

  function switchView(next: "actions" | "retarget") {
    setView(next);
    onViewChange?.(next);
  }

  async function handleRetarget(targetBaseRef: string, fetchRemote: boolean) {
    setBusy(true);
    setStatusError(null);
    setStatusInfo(null);
    try {
      const { result } = await vaelApi.retargetMount(taskId, mount.mountSlug, {
        baseRef: targetBaseRef,
        mode: "auto",
        fetchRemote,
      });
      onRetargeted();
      switchView("actions");
      setStatusInfo(
        result.strategyUsed === "rebase"
          ? `Rebased ${result.aheadCountBefore} commit${result.aheadCountBefore === 1 ? "" : "s"} onto ${result.baseRef}.`
          : `Now based on ${result.baseRef}${result.headSha ? ` (${result.headSha})` : ""}.`,
      );
    } catch (err) {
      setStatusError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (view === "retarget") {
    return (
      <BranchPickerPanel
        repoRef={mount.repoId}
        repoLabel={mount.mountSlug}
        selectedRef={mount.baseRef}
        excludeTaskId={taskId}
        fetchRemote={fetchOnSwitch}
        onFetchRemoteChange={setFetchOnSwitch}
        fetchToggleLabel="Fetch latest on switch"
        busy={busy}
        externalError={statusError}
        backLabel="Back"
        onBack={() => {
          setStatusError(null);
          switchView("actions");
        }}
        onSelect={(ref, opts) => void handleRetarget(ref, opts.fetchRemote)}
        onClose={onClose}
      />
    );
  }

  return (
    <>
      {onBack && (
        <div className={ws.mobileWorkspaceHead}>
          <button type="button" className={ws.mobileWorkspaceBackBtn} onClick={onBack}>
            <ChevronLeft size={13} />
            <span>{backLabel ?? "Back"}</span>
          </button>
        </div>
      )}
      <div className={ws.mountMetaBlock}>
        <div className={ws.mountMetaHeading}>
          <span className="mono" style={{ fontSize: 12, fontWeight: 600 }}>
            repos/{mount.mountSlug}
          </span>
          {mount.discoveredSkills.length > 0 && (
            <span style={{ fontSize: 11, color: "var(--text-muted)" }}>
              {mount.discoveredSkills.length} skill
              {mount.discoveredSkills.length > 1 ? "s" : ""}
            </span>
          )}
        </div>
        <div className={ws.mountMetaGrid}>
          <span className={ws.mountMetaKey}>Mode</span>
          <span className={ws.mountMetaVal}>
            {isDirect ? "Local directory" : "Isolated worktree"}
          </span>
          <span className={ws.mountMetaKey}>Branch</span>
          <span className={`${ws.mountMetaVal} mono`} title={mount.branchName}>
            {mount.branchName}
          </span>
          {isDirect ? (
            <>
              <span className={ws.mountMetaKey}>Path</span>
              <span className={`${ws.mountMetaVal} mono`} title={mount.worktreePath}>
                {mount.worktreePath}
              </span>
            </>
          ) : (
            <>
              <span className={ws.mountMetaKey}>Based on</span>
              <span
                className={`${ws.mountMetaVal} ${isCustomBase ? ws.mountMetaValCustom : ""} mono`}
                title={mount.baseRef}
              >
                {mount.baseRef}
              </span>
            </>
          )}
        </div>
      </div>

      {statusError && (
        <div className={`${ws.mountInlineStatus} ${ws.mountInlineError}`}>{statusError}</div>
      )}
      {statusInfo && !statusError && (
        <div className={`${ws.mountInlineStatus} ${ws.mountInlineInfo}`}>{statusInfo}</div>
      )}

      {!isClosed && !isDirect && (
        <>
          <button
            type="button"
            className={prim.menuItem}
            disabled={busy}
            onClick={() => {
              setStatusError(null);
              setStatusInfo(null);
              switchView("retarget");
            }}
          >
            <span className={ui.row} style={{ gap: 8 }}>
              <ArrowRightLeft size={12} /> Switch base branch…
            </span>
          </button>
          {mount.baseRef && (
            <button
              type="button"
              className={prim.menuItem}
              disabled={busy}
              onClick={() => void handleRetarget(mount.baseRef, true)}
            >
              <span className={ui.row} style={{ gap: 8 }}>
                <RefreshCw size={12} />
                {busy ? "Syncing…" : `Sync with latest ${shortBase}`}
              </span>
            </button>
          )}
        </>
      )}

      {!isClosed && (
        <button
          type="button"
          className={prim.menuItem}
          onClick={() => {
            onFocusScope();
            onClose();
          }}
        >
          <span className={ui.row} style={{ gap: 8 }}>
            <Terminal size={12} /> Focus reply in repos/{mount.mountSlug}
          </span>
        </button>
      )}
      <button
        type="button"
        className={prim.menuItem}
        onClick={() => {
          onInspectDiff();
          onClose();
        }}
      >
        <span className={ui.row} style={{ gap: 8 }}>
          <PanelRight size={12} /> Inspect diff
        </span>
      </button>
      {!isClosed && (
        <button
          type="button"
          className={prim.menuItem}
          style={{ color: "var(--status-failed)" }}
          disabled={unmounting || busy}
          onClick={() => {
            onClose();
            onUnmount();
          }}
        >
          <span className={ui.row} style={{ gap: 8 }}>
            <Trash2 size={12} />
            {unmounting ? "Unmounting..." : isDirect ? "Detach local repo" : "Unmount worktree"}
          </span>
        </button>
      )}
    </>
  );
}

export function MountedRepoChip({
  taskId,
  mount,
  defaultBranch,
  defaultFetchRemote,
  runningWorkerAlias,
  isClosed,
  unmounting,
  onFocusScope,
  onInspectDiff,
  onUnmount,
  onRetargeted,
}: {
  taskId: string;
  mount: TaskRepoRecord;
  defaultBranch?: string;
  defaultFetchRemote: boolean;
  runningWorkerAlias: string | null;
  isClosed: boolean;
  unmounting: boolean;
  onFocusScope: () => void;
  onInspectDiff: () => void;
  onUnmount: () => void;
  onRetargeted: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"actions" | "retarget">("actions");

  const isDirect = mount.mountMode === "direct";
  const shortBase = formatShortBaseRef(mount.baseRef, defaultBranch);
  const isCustomBase = !isDirect && isNonDefaultBaseRef(mount.baseRef, defaultBranch);

  return (
    <AdaptiveOverlay.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          setView("actions");
        }
      }}
    >
      <AdaptiveOverlay.Trigger
        className={ws.mountChip}
        data-custom-base={isCustomBase ? "true" : "false"}
        title={
          isDirect
            ? `Local directory (${mount.worktreePath}) — branch ${mount.branchName}`
            : `Worktree branch ${mount.branchName} — based on ${mount.baseRef}`
        }
      >
        <span className={ws.mountLiveDot} aria-hidden="true" />
        <span className={`${ws.mountSlugGroup} mono`}>
          <span>{mount.mountSlug}</span>
          {isDirect ? (
            <span className={ws.mountBaseTag} data-custom-base="false">
              <span className={ws.mountSlash}>/</span>
              {mount.branchName && mount.branchName !== "HEAD" ? mount.branchName : "local"}
            </span>
          ) : (
            shortBase && (
              <span className={ws.mountBaseTag} data-custom-base={isCustomBase ? "true" : "false"}>
                <span className={ws.mountSlash}>/</span>
                {shortBase}
              </span>
            )
          )}
        </span>
        {runningWorkerAlias && <span className={ws.mountWorkerTag}>{runningWorkerAlias}</span>}
      </AdaptiveOverlay.Trigger>
      <AdaptiveOverlay.Content
        title={view === "retarget" ? `Switch branch · ${mount.mountSlug}` : mount.mountSlug}
        side="bottom"
        align="start"
        sideOffset={6}
        className={view === "retarget" ? ws.repoPickerPopup : prim.menuPopup}
        initialFocus={skipTouchInitialFocus}
        style={
          view === "retarget"
            ? { width: "auto", maxHeight: "none" }
            : { minWidth: 268, maxWidth: 340 }
        }
      >
        {open && (
          <MountedRepoActions
            taskId={taskId}
            mount={mount}
            defaultBranch={defaultBranch}
            defaultFetchRemote={defaultFetchRemote}
            isClosed={isClosed}
            unmounting={unmounting}
            onViewChange={setView}
            onFocusScope={onFocusScope}
            onInspectDiff={onInspectDiff}
            onUnmount={onUnmount}
            onRetargeted={onRetargeted}
            onClose={() => setOpen(false)}
          />
        )}
      </AdaptiveOverlay.Content>
    </AdaptiveOverlay.Root>
  );
}
