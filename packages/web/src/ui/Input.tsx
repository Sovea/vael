import type { InputHTMLAttributes, ReactNode, Ref, TextareaHTMLAttributes } from "react";
import styles from "./input.module.css";

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "prefix"> {
  ref?: Ref<HTMLInputElement>;
  size?: "sm" | "md";
  mono?: boolean;
  invalid?: boolean;
  prefix?: ReactNode;
  suffix?: ReactNode;
  wrapperClassName?: string;
}

export function Input({
  ref,
  size = "md",
  mono = false,
  invalid = false,
  prefix,
  suffix,
  disabled,
  className,
  wrapperClassName,
  ...rest
}: InputProps) {
  return (
    <div
      className={wrapperClassName ? `${styles.shell} ${wrapperClassName}` : styles.shell}
      data-size={size}
      data-invalid={invalid ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
    >
      {prefix && <span className={styles.affix}>{prefix}</span>}
      <input
        ref={ref}
        disabled={disabled}
        aria-invalid={invalid || undefined}
        data-mono={mono ? "true" : undefined}
        className={className ? `${styles.input} ${className}` : styles.input}
        {...rest}
      />
      {suffix && <span className={styles.affix}>{suffix}</span>}
    </div>
  );
}

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  ref?: Ref<HTMLTextAreaElement>;
  mono?: boolean;
  invalid?: boolean;
}

export function Textarea({
  ref,
  mono = false,
  invalid = false,
  className,
  ...rest
}: TextareaProps) {
  return (
    <textarea
      ref={ref}
      aria-invalid={invalid || undefined}
      data-mono={mono ? "true" : undefined}
      data-invalid={invalid ? "true" : undefined}
      className={className ? `${styles.textarea} ${className}` : styles.textarea}
      {...rest}
    />
  );
}
