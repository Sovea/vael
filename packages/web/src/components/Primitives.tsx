import { Popover } from "@base-ui/react/popover";
import type { PermissionMode } from "@vael/shared";
import { Check, ChevronDown, Shield, ShieldAlert, ShieldCheck } from "lucide-react";
import { type ReactNode, useState } from "react";
import styles from "../styles/primitives.module.css";

export interface SelectOption {
  value: string;
  label: string;
  description?: string | null;
  badge?: string | null;
}

export function VaelSelect({
  value,
  options,
  onChange,
  placeholder = "Select...",
  prefix,
  variant = "field",
  disabled = false,
  ariaLabel,
  align = "start",
}: {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  prefix?: ReactNode;
  variant?: "field" | "pill";
  disabled?: boolean;
  ariaLabel?: string;
  align?: "start" | "end";
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.value === value);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={variant === "pill" ? styles.pillTrigger : styles.fieldTrigger}
        disabled={disabled}
        aria-label={ariaLabel}
      >
        <span className={styles.triggerLeft}>
          {prefix}
          <span className={styles.triggerText}>
            {selected ? selected.label : value || placeholder}
          </span>
        </span>
        <ChevronDown size={12} className={styles.chevron} />
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Positioner sideOffset={6} align={align}>
          <Popover.Popup className={styles.menuPopup}>
            {options.length === 0 ? (
              <div className={styles.emptyMenu}>No options available</div>
            ) : (
              options.map((opt) => {
                const isSelected = opt.value === value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={styles.menuItem}
                    data-selected={isSelected}
                    onClick={() => {
                      onChange(opt.value);
                      setOpen(false);
                    }}
                  >
                    <div className={styles.menuItemBody}>
                      <span className={styles.menuItemLabel}>{opt.label}</span>
                      {opt.description && (
                        <span className={styles.menuItemDesc}>{opt.description}</span>
                      )}
                    </div>
                    <div className={styles.menuItemRight}>
                      {opt.badge && <span className={styles.menuBadge}>{opt.badge}</span>}
                      {isSelected && <Check size={13} color="var(--brand-gold)" />}
                    </div>
                  </button>
                );
              })
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
}: {
  value: T;
  options: Array<{ value: T; label: string; icon?: ReactNode; title?: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  return (
    <div className={styles.segmentedRoot}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            title={opt.title}
            disabled={disabled}
            className={styles.segmentedItem}
            data-active={active}
            onClick={() => onChange(opt.value)}
          >
            {opt.icon}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export const PERMISSION_MODE_META: Record<
  PermissionMode,
  { label: string; shortLabel: string; description: string }
> = {
  ask: {
    label: "Ask First",
    shortLabel: "Ask",
    description: "Never auto-approve privileged tool requests; escalate to Vael Decisions.",
  },
  auto_edits: {
    label: "Auto-Accept Edits",
    shortLabel: "Auto-Edit",
    description: "Automatically permit workspace reads and file edits while keeping guardrails.",
  },
  full_auto: {
    label: "Full Auto",
    shortLabel: "Full Auto",
    description: "Unattended autonomous execution inside isolated worktrees.",
  },
};

export function PermissionModeSegmented({
  value,
  onChange,
  disabled = false,
}: {
  value: PermissionMode;
  onChange: (mode: PermissionMode) => void;
  disabled?: boolean;
}) {
  return (
    <SegmentedControl
      value={value}
      disabled={disabled}
      onChange={onChange}
      options={[
        {
          value: "ask",
          label: "Ask First",
          icon: <ShieldAlert size={13} />,
          title: PERMISSION_MODE_META.ask.description,
        },
        {
          value: "auto_edits",
          label: "Auto-Edit",
          icon: <Shield size={13} />,
          title: PERMISSION_MODE_META.auto_edits.description,
        },
        {
          value: "full_auto",
          label: "Full Auto",
          icon: <ShieldCheck size={13} />,
          title: PERMISSION_MODE_META.full_auto.description,
        },
      ]}
    />
  );
}
