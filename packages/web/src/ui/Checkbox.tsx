import { Checkbox as BaseCheckbox } from "@base-ui/react/checkbox";
import { Check, Minus } from "lucide-react";
import * as m from "motion/react-m";
import styles from "./checkbox.module.css";
import { VAEL_SPRING_SNAPPY } from "./motion.js";

export interface CheckboxProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  indeterminate?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
  id?: string;
  className?: string;
}

/**
 * Controlled Checkbox primitive built on `@base-ui/react/checkbox`
 * with calm focus ring and subtle spring checkmark indicator.
 */
export function Checkbox({
  checked,
  onCheckedChange,
  indeterminate = false,
  disabled = false,
  ariaLabel,
  id,
  className,
}: CheckboxProps) {
  return (
    <BaseCheckbox.Root
      id={id}
      checked={checked}
      indeterminate={indeterminate}
      disabled={disabled}
      aria-label={ariaLabel}
      className={className ? `${styles.root} ${className}` : styles.root}
      onCheckedChange={onCheckedChange}
    >
      <BaseCheckbox.Indicator className={styles.indicator}>
        <m.span
          initial={{ scale: 0.65, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={VAEL_SPRING_SNAPPY}
          style={{ display: "inline-flex" }}
        >
          {indeterminate ? (
            <Minus size={11} strokeWidth={2.75} />
          ) : (
            <Check size={11} strokeWidth={2.75} />
          )}
        </m.span>
      </BaseCheckbox.Indicator>
    </BaseCheckbox.Root>
  );
}
