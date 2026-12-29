import { Select as BaseSelect } from "@base-ui/react/select";
import { useT } from "@vael/i18n/react";
import { Check, ChevronDown, Search } from "lucide-react";
import { type ReactNode, useMemo, useRef, useState } from "react";
import { AdaptiveOverlay } from "../components/AdaptiveOverlay.js";
import { skipTouchInitialFocus } from "../lib/input-device.js";
import { useViewport } from "../lib/viewport.js";
import styles from "./select.module.css";

export interface SelectOption {
  value: string;
  label: string;
  description?: string | null;
  badge?: string | null;
  disabled?: boolean;
  mono?: boolean;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  prefix?: ReactNode;
  variant?: "field" | "pill";
  size?: "sm" | "md";
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  mono?: boolean;
  ariaLabel?: string;
  align?: "start" | "end";
  className?: string;
}

/**
 * Unified Design System Select primitive:
 * - Desktop (non-searchable): `@base-ui/react/select` with full listbox ARIA,
 *   arrow-key navigation, typeahead, trigger-width anchoring, and smooth enter/exit transitions.
 * - Searchable or Compact/Mobile: `AdaptiveOverlay` (desktop Popover / mobile Bottom Sheet)
 *   with integrated filter search and identical visual rhythm.
 */
export function Select({
  value,
  options,
  onChange,
  placeholder,
  prefix,
  variant = "field",
  size = "md",
  disabled = false,
  searchable = false,
  searchPlaceholder,
  mono = false,
  ariaLabel,
  align = "start",
  className,
}: SelectProps) {
  const { t } = useT();
  const effectivePlaceholder = placeholder ?? t("common.select.placeholder");
  const effectiveSearchPlaceholder = searchPlaceholder ?? t("common.select.filterPlaceholder");
  const { isCompact } = useViewport();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const searchInputRef = useRef<HTMLInputElement>(null);

  const selected = useMemo(() => options.find((o) => o.value === value) ?? null, [options, value]);
  const useSearchOrSheet = searchable || isCompact;

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        opt.value.toLowerCase().includes(q) ||
        (opt.description?.toLowerCase().includes(q) ?? false) ||
        (opt.badge?.toLowerCase().includes(q) ?? false),
    );
  }, [options, query]);

  if (useSearchOrSheet) {
    return (
      <AdaptiveOverlay.Root
        open={open}
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setQuery("");
        }}
      >
        <AdaptiveOverlay.Trigger
          className={className ? `${styles.trigger} ${className}` : styles.trigger}
          data-variant={variant}
          data-size={size}
          disabled={disabled}
          aria-label={ariaLabel}
        >
          <span className={styles.triggerLeft}>
            {prefix}
            <span
              className={styles.triggerValue}
              data-placeholder={!selected && !value ? "true" : undefined}
              data-mono={mono || selected?.mono ? "true" : undefined}
            >
              {selected ? selected.label : value || effectivePlaceholder}
            </span>
          </span>
          <span className={styles.chevron} aria-hidden="true">
            <ChevronDown size={13} aria-hidden="true" />
          </span>
        </AdaptiveOverlay.Trigger>

        <AdaptiveOverlay.Content
          title={ariaLabel || effectivePlaceholder}
          side="bottom"
          align={align}
          sideOffset={6}
          className={isCompact ? styles.sheetPopup : styles.popup}
          initialFocus={searchable ? skipTouchInitialFocus : undefined}
        >
          {searchable && options.length > 5 && (
            <div className={styles.searchWell}>
              <Search size={12.5} className={styles.searchIcon} aria-hidden="true" />
              <input
                ref={searchInputRef}
                type="text"
                className={styles.searchInput}
                placeholder={effectiveSearchPlaceholder}
                aria-label={effectiveSearchPlaceholder}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    const firstEnabled = filteredOptions.find((o) => !o.disabled);
                    if (firstEnabled) {
                      e.preventDefault();
                      onChange(firstEnabled.value);
                      setOpen(false);
                      setQuery("");
                    }
                  }
                }}
              />
            </div>
          )}

          <div
            className={styles.list}
            role="listbox"
            aria-label={ariaLabel || effectivePlaceholder}
          >
            {filteredOptions.length === 0 ? (
              <div className={styles.emptyState}>
                {query.trim() ? t("common.select.noMatching") : t("common.select.noOptions")}
              </div>
            ) : (
              filteredOptions.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={styles.item}
                    data-selected={isSelected ? "true" : undefined}
                    data-disabled={opt.disabled ? "true" : undefined}
                    disabled={opt.disabled}
                    onClick={() => {
                      if (opt.disabled) return;
                      onChange(opt.value);
                      setOpen(false);
                      setQuery("");
                    }}
                  >
                    <div className={styles.itemBody}>
                      <span
                        className={styles.itemLabel}
                        data-mono={mono || opt.mono ? "true" : undefined}
                      >
                        {opt.label}
                      </span>
                      {opt.description && (
                        <span className={styles.itemDesc}>{opt.description}</span>
                      )}
                    </div>
                    <div className={styles.itemRight}>
                      {opt.badge && <span className={styles.itemBadge}>{opt.badge}</span>}
                      {isSelected && (
                        <span className={styles.checkIcon} aria-hidden="true">
                          <Check size={13} strokeWidth={2.2} />
                        </span>
                      )}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </AdaptiveOverlay.Content>
      </AdaptiveOverlay.Root>
    );
  }

  return (
    <BaseSelect.Root
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === "string") {
          onChange(next);
        }
      }}
    >
      <BaseSelect.Trigger
        className={className ? `${styles.trigger} ${className}` : styles.trigger}
        data-variant={variant}
        data-size={size}
        aria-label={ariaLabel}
      >
        <span className={styles.triggerLeft}>
          {prefix}
          <span
            className={styles.triggerValue}
            data-placeholder={!selected && !value ? "true" : undefined}
            data-mono={mono || selected?.mono ? "true" : undefined}
          >
            {selected ? selected.label : value || effectivePlaceholder}
          </span>
        </span>
        <BaseSelect.Icon className={styles.chevron}>
          <ChevronDown size={13} aria-hidden="true" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>

      <BaseSelect.Portal>
        <BaseSelect.Positioner
          className={styles.positioner}
          side="bottom"
          align={align}
          sideOffset={6}
          alignItemWithTrigger={false}
        >
          <BaseSelect.Popup className={styles.popup}>
            <BaseSelect.List className={styles.list}>
              {options.length === 0 ? (
                <div className={styles.emptyState}>{t("common.select.noOptions")}</div>
              ) : (
                options.map((opt) => (
                  <BaseSelect.Item
                    key={opt.value}
                    value={opt.value}
                    disabled={opt.disabled}
                    className={styles.item}
                  >
                    <div className={styles.itemBody}>
                      <BaseSelect.ItemText
                        className={styles.itemLabel}
                        data-mono={mono || opt.mono ? "true" : undefined}
                      >
                        {opt.label}
                      </BaseSelect.ItemText>
                      {opt.description && (
                        <span className={styles.itemDesc}>{opt.description}</span>
                      )}
                    </div>
                    <div className={styles.itemRight}>
                      {opt.badge && <span className={styles.itemBadge}>{opt.badge}</span>}
                      <BaseSelect.ItemIndicator className={styles.checkIcon}>
                        <Check size={13} strokeWidth={2.2} />
                      </BaseSelect.ItemIndicator>
                    </div>
                  </BaseSelect.Item>
                ))
              )}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
