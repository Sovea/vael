import { Loader2 } from "lucide-react";
import type { ButtonHTMLAttributes, Ref } from "react";
import styles from "./button.module.css";

export type ButtonVariant = "default" | "primary" | "ghost" | "danger" | "success";
export type ButtonSize = "sm" | "md" | "icon";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
}

export function Button({
  ref,
  variant = "default",
  size = "md",
  loading = false,
  disabled,
  type = "button",
  className,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      disabled={disabled || loading}
      data-variant={variant}
      data-size={size}
      data-loading={loading ? "true" : undefined}
      className={className ? `${styles.btn} ${className}` : styles.btn}
      {...rest}
    >
      {loading && <Loader2 size={13} className={styles.spinner} aria-hidden="true" />}
      {children}
    </button>
  );
}
