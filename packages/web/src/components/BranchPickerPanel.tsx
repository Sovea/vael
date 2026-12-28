import { useT } from "@vael/i18n/react";
import { BRAND, type DefaultBaseStrategy, type RepoRefEntry } from "@vael/shared";
import {
  ArrowLeft,
  Check,
  GitBranch,
  GitCommitHorizontal,
  GitFork,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { focusIfFinePointer } from "../lib/input-device.js";
import {
  ensureRepoRefs,
  resolveEffectiveDefaultBaseRef,
  useRepoRefs,
} from "../lib/repo-refs-cache.js";
import { useVaelStore } from "../store/vael-store.js";
import styles from "../styles/branch-picker.module.css";
import { Switch } from "../ui/index.js";

export function formatShortBaseRef(baseRef: string, defaultBranch?: string): string {
  const trimmed = baseRef.trim();
  if (!trimmed) return defaultBranch || "main";
  if (trimmed.startsWith(`${BRAND.branchPrefix}/`) || trimmed.startsWith("vael/")) {
    const parts = trimmed.split("/");
    if (parts[1]) return `task/${parts[1]}`;
  }
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const prefix = trimmed.slice(0, slashIdx);
    if (prefix === "origin" || prefix === "upstream") {
      return trimmed.slice(slashIdx + 1);
    }
  }
  return trimmed;
}

export function isNonDefaultBaseRef(
  baseRef: string | undefined,
  defaultBranch: string | undefined,
  primaryRemote = "origin",
): boolean {
  if (!baseRef?.trim()) return false;
  const normalized = baseRef.trim();
  const def = (defaultBranch || "main").trim();
  if (normalized === def || normalized === `${primaryRemote}/${def}`) return false;
  return true;
}

interface GroupedRefSection {
  key: string;
  label: string;
  items: RepoRefEntry[];
}

export interface BranchPickerPanelProps {
  repoRef: string;
  repoLabel?: string;
  selectedRef?: string;
  baseStrategy?: DefaultBaseStrategy;
  excludeTaskId?: string;
  nodeId?: string;
  fetchRemote: boolean;
  onFetchRemoteChange?: (next: boolean) => void;
  fetchToggleLabel?: string;
  embedded?: boolean;
  busy?: boolean;
  externalError?: string | null;
  backLabel?: string;
  onBack?: () => void;
  onResetToDefault?: () => void;
  onSelect: (ref: string, options: { fetchRemote: boolean }) => void;
  onClose?: () => void;
}

export function BranchFetchSwitch({
  checked,
  onChange,
  label,
  standalone = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  standalone?: boolean;
}) {
  const switchId = useId();
  return (
    <label
      htmlFor={switchId}
      className={`${styles.switchRow} ${standalone ? styles.switchRowStandalone : ""}`}
      data-checked={checked ? "true" : "false"}
    >
      <span>{label}</span>
      <Switch
        id={switchId}
        size="sm"
        ariaLabel={label}
        checked={checked}
        onCheckedChange={onChange}
      />
    </label>
  );
}

const SKELETON_ROWS = [0, 1, 2, 3] as const;

export function BranchPickerPanel({
  repoRef,
  repoLabel,
  selectedRef,
  baseStrategy: baseStrategyProp,
  excludeTaskId,
  nodeId,
  fetchRemote,
  onFetchRemoteChange,
  fetchToggleLabel,
  embedded = false,
  busy = false,
  externalError = null,
  backLabel,
  onBack,
  onResetToDefault,
  onSelect,
  onClose,
}: BranchPickerPanelProps) {
  const { t, format } = useT();
  const resolvedFetchToggleLabel = fetchToggleLabel ?? t("composer.branch.fetchLatestOnMount");
  const storeBaseStrategy = useVaelStore((s) => s.settings.defaultBaseStrategy);
  const baseStrategy = baseStrategyProp ?? storeBaseStrategy;

  const {
    data,
    loading,
    revalidating,
    fetching,
    error: loadError,
  } = useRepoRefs(repoRef, { nodeId, excludeTaskId });

  const [query, setQuery] = useState("");
  const [highlightIdx, setHighlightIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!embedded) {
      focusIfFinePointer(inputRef.current);
    }
  }, [embedded]);

  const hasLocalCheckout = Boolean(
    data && (data.localHeadBranch !== null || data.refs.some((r) => r.kind === "local_head")),
  );

  const effectiveDefault = useMemo(
    () =>
      resolveEffectiveDefaultBaseRef({
        data,
        defaultBranch: data?.defaultBranch,
        baseStrategy,
        hasLocalCheckout,
      }),
    [data, baseStrategy, hasLocalCheckout],
  );

  const activeRef = selectedRef?.trim() || effectiveDefault.ref;
  const hasExplicitOverride = Boolean(selectedRef?.trim());

  const normalizedQuery = query.trim().toLowerCase();

  const sections = useMemo<GroupedRefSection[]>(() => {
    const refs = data?.refs ?? [];
    const matches = (entry: RepoRefEntry) => {
      if (!normalizedQuery) return true;
      return (
        entry.ref.toLowerCase().includes(normalizedQuery) ||
        entry.name.toLowerCase().includes(normalizedQuery) ||
        (entry.taskTitle ?? "").toLowerCase().includes(normalizedQuery) ||
        (entry.subject ?? "").toLowerCase().includes(normalizedQuery)
      );
    };

    const baseline: RepoRefEntry[] = [];
    const activeTasks: RepoRefEntry[] = [];
    const localBranches: RepoRefEntry[] = [];
    const remoteBranches: RepoRefEntry[] = [];

    for (const entry of refs) {
      if (!matches(entry)) continue;
      if (entry.kind === "default" || entry.kind === "local_head") {
        baseline.push(entry);
      } else if (entry.kind === "active_task") {
        activeTasks.push(entry);
      } else if (entry.kind === "local") {
        localBranches.push(entry);
      } else {
        remoteBranches.push(entry);
      }
    }

    // Lead with the strategy's active baseline: current checkout first under local_head,
    // remote/main default first under remote_default.
    baseline.sort((a, b) => {
      const rank = (entry: RepoRefEntry) => {
        if (baseStrategy === "local_head") {
          if (entry.isCurrentLocalHead) return 0;
          if (entry.isDefault) return 1;
          return 2;
        }
        if (entry.isDefault) return 0;
        if (entry.isCurrentLocalHead) return 1;
        return 2;
      };
      return rank(a) - rank(b);
    });

    const out: GroupedRefSection[] = [];
    if (baseline.length > 0) {
      out.push({ key: "baseline", label: t("composer.branch.section.baseline"), items: baseline });
    }
    if (activeTasks.length > 0) {
      out.push({
        key: "active_tasks",
        label: t("composer.branch.section.activeTasks"),
        items: activeTasks,
      });
    }
    if (localBranches.length > 0) {
      out.push({
        key: "local",
        label: t("composer.branch.section.local"),
        items: localBranches,
      });
    }
    if (remoteBranches.length > 0) {
      out.push({
        key: "remote",
        label: t("composer.branch.section.remote"),
        items: remoteBranches,
      });
    }
    return out;
  }, [data, normalizedQuery, baseStrategy, t]);

  const exactMatchExists = useMemo(() => {
    const q = query.trim();
    if (!q) return true;
    return (data?.refs ?? []).some((r) => r.ref === q || r.name === q);
  }, [data, query]);

  const flatRefs = useMemo(() => {
    const list: string[] = [];
    for (const sec of sections) {
      for (const item of sec.items) {
        list.push(item.ref);
      }
    }
    const q = query.trim();
    if (q && !exactMatchExists) {
      list.push(q);
    }
    return list;
  }, [sections, query, exactMatchExists]);

  const activeHighlightIdx = flatRefs.length > 0 ? Math.min(highlightIdx, flatRefs.length - 1) : 0;

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (flatRefs.length > 0) {
        setHighlightIdx((i) => (i + 1) % flatRefs.length);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (flatRefs.length > 0) {
        setHighlightIdx((i) => (i - 1 + flatRefs.length) % flatRefs.length);
      }
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = flatRefs[activeHighlightIdx] ?? query.trim();
      if (chosen && !busy) {
        onSelect(chosen, { fetchRemote });
      }
    } else if (e.key === "Escape") {
      if (onBack) {
        e.preventDefault();
        onBack();
      } else if (onClose) {
        e.preventDefault();
        onClose();
      }
    }
  }

  function handleManualFetch() {
    void ensureRepoRefs(repoRef, { nodeId, excludeTaskId, fetchRemote: true });
  }

  function handleRetryLocal() {
    void ensureRepoRefs(repoRef, { nodeId, excludeTaskId, force: true });
  }

  let runningIndex = 0;

  // Avoid a redundant header bar inside popovers/sheets that already have a title,
  // unless we need a Back action or an explicit Reset button for a custom branch override.
  const showReset = Boolean(onResetToDefault && hasExplicitOverride);
  const showHeader = Boolean(onBack || showReset);
  const isSweeping = fetching || revalidating;

  return (
    <div className={`${styles.panel} ${embedded ? styles.panelEmbedded : ""}`}>
      {showHeader && (
        <div className={styles.headerBar}>
          {onBack ? (
            <button type="button" className={styles.headerBackBtn} onClick={onBack}>
              <ArrowLeft size={12} />
              <span>{backLabel ?? t("common.actions.back")}</span>
            </button>
          ) : (
            <span className={`${styles.headerTitle} mono`}>
              {repoLabel ?? t("composer.branch.baseBranch")}
            </span>
          )}
          <span className={styles.headerMeta}>
            {onBack && repoLabel && (
              <span className={`${styles.headerRepoTag} mono`}>{repoLabel}</span>
            )}
            {showReset && onResetToDefault && (
              <button type="button" className={styles.resetLink} onClick={onResetToDefault}>
                {t("common.actions.reset")}
              </button>
            )}
          </span>
        </div>
      )}

      <div className={styles.searchBar} data-sweeping={isSweeping ? "true" : "false"}>
        <Search size={13} className={styles.searchIcon} />
        <input
          ref={inputRef}
          type="text"
          className={styles.searchInput}
          placeholder={t("composer.branch.filterPlaceholder")}
          value={query}
          disabled={busy}
          onChange={(e) => {
            setQuery(e.target.value);
            setHighlightIdx(0);
          }}
          onKeyDown={handleKeyDown}
        />
        {query && (
          <button
            type="button"
            className={styles.clearBtn}
            aria-label={t("composer.branch.clearFilterAria")}
            onClick={() => setQuery("")}
          >
            <X size={11} />
          </button>
        )}
        <button
          type="button"
          className={styles.fetchBtn}
          disabled={fetching || loading || busy}
          title={t("composer.branch.fetchTitle")}
          onClick={handleManualFetch}
        >
          <RefreshCw size={11} className={fetching ? styles.spin : undefined} />
          <span>{fetching ? t("composer.branch.fetching") : t("composer.branch.fetch")}</span>
        </button>
        <div className={styles.searchSeam} aria-hidden="true" />
      </div>

      {externalError && <div className={styles.errorBanner}>{externalError}</div>}
      {loadError && !externalError && flatRefs.length > 0 && (
        <div className={styles.errorBanner}>
          <span>{loadError}</span>
          <button
            type="button"
            className={styles.retryBtn}
            disabled={loading || fetching}
            onClick={handleRetryLocal}
          >
            {t("common.actions.retry")}
          </button>
        </div>
      )}
      {data?.fetchWarning && <div className={styles.warningBanner}>{data.fetchWarning}</div>}

      <div className={styles.scrollArea} role="listbox" aria-label={t("composer.branch.listAria")}>
        {loading && flatRefs.length === 0 ? (
          <div
            className={styles.skeletonList}
            role="status"
            aria-busy="true"
            aria-label={t("composer.branch.loadingAria")}
          >
            {SKELETON_ROWS.map((rowIdx) => (
              <div key={rowIdx} className={styles.skeletonRow}>
                <span className={styles.skeletonBarPrimary} />
                <span className={styles.skeletonBarSecondary} />
              </div>
            ))}
          </div>
        ) : loadError && flatRefs.length === 0 ? (
          <div className={styles.errorState}>
            <div className={styles.errorStateMsg}>{loadError}</div>
            <button
              type="button"
              className={styles.retryBtn}
              disabled={fetching}
              onClick={handleRetryLocal}
            >
              <RefreshCw size={11} className={fetching ? styles.spin : undefined} />
              <span>{t("common.actions.retry")}</span>
            </button>
          </div>
        ) : flatRefs.length === 0 ? (
          <div className={styles.emptyState}>{t("composer.branch.empty")}</div>
        ) : (
          <>
            {sections.map((section) => (
              <div key={section.key} className={styles.sectionGroup}>
                <div className={styles.sectionLabel}>{section.label}</div>
                {section.items.map((item) => {
                  const idx = runningIndex;
                  runningIndex += 1;
                  const isSelected = Boolean(activeRef && activeRef === item.ref);
                  const isHighlighted = idx === activeHighlightIdx;
                  const age = item.committedAt ? format.compactRelativeTime(item.committedAt) : "";

                  const primaryText =
                    item.kind === "active_task" && item.taskTitle
                      ? item.taskTitle
                      : item.ref === "HEAD"
                        ? item.name
                        : item.ref;
                  const secondaryText =
                    item.kind === "active_task"
                      ? item.ref
                      : item.dirty && !item.subject
                        ? t("composer.branch.uncommittedChanges", { count: item.dirtyFilesCount })
                        : item.subject;

                  const roleLabel = item.isCurrentLocalHead
                    ? t("composer.branch.role.current")
                    : item.isDefault
                      ? t("composer.branch.role.default")
                      : null;

                  return (
                    <button
                      key={`${section.key}:${item.ref}`}
                      type="button"
                      role="option"
                      aria-selected={isSelected}
                      className={styles.refRow}
                      data-selected={isSelected ? "true" : "false"}
                      data-highlighted={isHighlighted ? "true" : "false"}
                      disabled={busy}
                      title={
                        item.dirty
                          ? t("composer.branch.dirtyCheckoutTooltip", {
                              count: item.dirtyFilesCount,
                            })
                          : undefined
                      }
                      onMouseEnter={() => setHighlightIdx(idx)}
                      onClick={() => onSelect(item.ref, { fetchRemote })}
                    >
                      <span className={styles.refRowLead}>
                        {item.kind === "active_task" ? (
                          <GitFork
                            size={12}
                            className={`${styles.refIcon} ${styles.refIconTask}`}
                          />
                        ) : (
                          <GitBranch
                            size={12}
                            className={`${styles.refIcon} ${item.isCurrentLocalHead ? styles.refIconCurrent : item.isDefault ? styles.refIconDefault : ""}`}
                          />
                        )}
                        <span className={styles.refText}>
                          <span
                            className={`${styles.refPrimary} ${item.kind === "active_task" ? "" : "mono"}`}
                          >
                            {primaryText}
                          </span>
                          {(secondaryText || (item.dirty && item.subject)) && (
                            <span
                              className={`${styles.refSecondary} ${item.kind === "active_task" ? "mono" : ""}`}
                            >
                              {item.dirty && item.subject ? (
                                <>
                                  <span className={styles.dirtyInline}>
                                    {t("composer.branch.uncommittedInline", {
                                      count: item.dirtyFilesCount,
                                    })}
                                  </span>
                                  <span className={styles.secondarySubject}>{item.subject}</span>
                                </>
                              ) : (
                                secondaryText
                              )}
                            </span>
                          )}
                        </span>
                      </span>

                      <span className={styles.refTrail}>
                        {roleLabel ? (
                          <span
                            className={
                              item.isCurrentLocalHead ? styles.currentTag : styles.defaultTag
                            }
                          >
                            {roleLabel}
                          </span>
                        ) : (
                          age && <span className={styles.refTime}>{age}</span>
                        )}
                        {isSelected && (
                          <Check size={13} className={styles.selectedCheck} aria-hidden="true" />
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}

            {query.trim() && !exactMatchExists && (
              <div className={styles.sectionGroup}>
                <div className={styles.sectionLabel}>{t("composer.branch.section.customRef")}</div>
                <button
                  type="button"
                  role="option"
                  aria-selected={false}
                  className={styles.refRow}
                  data-highlighted={runningIndex === activeHighlightIdx ? "true" : "false"}
                  disabled={busy}
                  onMouseEnter={() => setHighlightIdx(runningIndex)}
                  onClick={() => onSelect(query.trim(), { fetchRemote })}
                >
                  <span className={styles.refRowLead}>
                    <GitCommitHorizontal size={12} className={styles.refIcon} />
                    <span className={styles.refText}>
                      <span className={`${styles.refPrimary} mono`}>{query.trim()}</span>
                      <span className={styles.refSecondary}>
                        {t("composer.branch.customRefHint")}
                      </span>
                    </span>
                  </span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      {onFetchRemoteChange && (
        <div className={styles.footerBar}>
          <BranchFetchSwitch
            checked={fetchRemote}
            onChange={onFetchRemoteChange}
            label={resolvedFetchToggleLabel}
          />
        </div>
      )}
    </div>
  );
}
