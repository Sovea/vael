import * as m from "motion/react-m";
import { type ReactNode, useId } from "react";
import { VAEL_SPRING_SNAPPY } from "./motion.js";
import styles from "./segmented-control.module.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  icon?: ReactNode;
  title?: string;
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  className,
}: {
  value: T;
  options: Array<SegmentedOption<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const layoutId = useId();

  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            aria-pressed={active}
            title={opt.title}
            disabled={disabled}
            className={styles.item}
            data-active={active ? "true" : "false"}
            onClick={() => onChange(opt.value)}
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
