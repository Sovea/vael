import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import { Check } from "lucide-react";
import * as m from "motion/react-m";
import { VAEL_SPRING_SNAPPY } from "./motion.js";
import styles from "./option-card.module.css";

export interface OptionCardItem<T extends string> {
  value: T;
  label: string;
  description: string;
  disabled?: boolean;
}

export function OptionCardGroup<T extends string>({
  value,
  options,
  onChange,
  disabled = false,
  ariaLabel,
  className,
}: {
  value: T;
  options: Array<OptionCardItem<T>>;
  onChange: (value: T) => void;
  disabled?: boolean;
  ariaLabel?: string;
  className?: string;
}) {
  return (
    <RadioGroup
      className={className ? `${styles.grid} ${className}` : styles.grid}
      value={value}
      disabled={disabled}
      aria-label={ariaLabel}
      onValueChange={(next) => {
        if (typeof next === "string") {
          onChange(next as T);
        }
      }}
    >
      {options.map((opt) => {
        const checked = opt.value === value;
        return (
          <Radio.Root
            key={opt.value}
            value={opt.value}
            disabled={disabled || opt.disabled}
            className={styles.card}
          >
            <div className={styles.head}>
              <span className={styles.label}>{opt.label}</span>
              <span className={styles.indicator} aria-hidden="true">
                {checked && (
                  <m.span
                    initial={{ scale: 0.5, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={VAEL_SPRING_SNAPPY}
                    style={{ display: "inline-flex" }}
                  >
                    <Check size={10} strokeWidth={2.8} />
                  </m.span>
                )}
              </span>
            </div>
            <span className={styles.desc}>{opt.description}</span>
          </Radio.Root>
        );
      })}
    </RadioGroup>
  );
}
