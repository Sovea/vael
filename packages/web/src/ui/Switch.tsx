import { Switch as BaseSwitch } from "@base-ui/react/switch";
import * as m from "motion/react-m";
import type { ReactNode } from "react";
import { VAEL_SPRING_SNAPPY } from "./motion.js";
import styles from "./switch.module.css";

export interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
  size?: "sm" | "md";
  ariaLabel?: string;
  id?: string;
  className?: string;
}

/**
 * Controlled Switch primitive built on `@base-ui/react/switch` with
 * calibrated spring thumb physics via `motion/react-m`.
 */
export function Switch({
  checked,
  onCheckedChange,
  disabled = false,
  size = "md",
  ariaLabel,
  id,
  className,
}: SwitchProps) {
  const travel = size === "sm" ? 13 : 16;

  return (
    <BaseSwitch.Root
      id={id}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      data-size={size}
      className={className ? `${styles.root} ${className}` : styles.root}
      onCheckedChange={onCheckedChange}
    >
      <BaseSwitch.Thumb
        className={styles.thumb}
        render={
          <m.span
            initial={false}
            animate={{ x: checked ? travel : 0 }}
            transition={VAEL_SPRING_SNAPPY}
          />
        }
      />
    </BaseSwitch.Root>
  );
}

export interface SwitchRowProps extends SwitchProps {
  label: ReactNode;
  description?: ReactNode;
  rowClassName?: string;
}

export function SwitchRow({
  label,
  description,
  rowClassName,
  id,
  ...switchProps
}: SwitchRowProps) {
  return (
    <div className={rowClassName ? `${styles.row} ${rowClassName}` : styles.row}>
      <div className={styles.rowCopy}>
        <label className={styles.rowLabel} htmlFor={id}>
          {label}
        </label>
        {description && <span className={styles.rowDesc}>{description}</span>}
      </div>
      <Switch id={id} {...switchProps} />
    </div>
  );
}
