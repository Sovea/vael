import * as m from "motion/react-m";
import { type ReactNode, useId } from "react";
import { VAEL_SPRING_SNAPPY } from "./motion.js";
import styles from "./segmented-control.module.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  title?: string;
  disabled?: boolean;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  fullWidth = false,
  className,
}: {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  fullWidth?: boolean;
  className?: string;
}) {
  const layoutId = useId();

  return (
    <div
      className={className ? `${styles.root} ${className}` : styles.root}
      data-full-width={fullWidth ? "true" : undefined}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const itemDisabled = disabled || Boolean(opt.disabled);
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            title={opt.title}
            disabled={itemDisabled}
            className={styles.item}
            data-active={active ? "true" : "false"}
            onClick={() => {
              if (!itemDisabled) onChange(opt.value);
            }}
          >
            {active && (
              <m.span
                layoutId={layoutId}
                className={styles.thumb}
                transition={VAEL_SPRING_SNAPPY}
                aria-hidden="true"
              />
            )}
            <span className={styles.content}>
              {opt.icon}
              <span>{opt.label}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}
