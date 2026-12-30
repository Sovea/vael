import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import { useT } from "@vael/i18n/react";
import { X } from "lucide-react";
import type { ReactNode } from "react";
import styles from "./dialog.module.css";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  maxWidth?: number;
  closeLabel?: string;
}

/**
 * Standardized modal dialog built on `@base-ui/react/dialog` with
 * calibrated backdrop, smooth enter/exit transitions, and safe-area layout.
 */
export function Dialog({
  open,
  onOpenChange,
  eyebrow,
  title,
  description,
  children,
  footer,
  maxWidth,
  closeLabel,
}: DialogProps) {
  const { t } = useT();
  const effectiveCloseLabel = closeLabel ?? t("common.dialog.closeAria");
  return (
    <BaseDialog.Root open={open} onOpenChange={onOpenChange}>
      <BaseDialog.Portal>
        <BaseDialog.Backdrop className={styles.backdrop} />
        <BaseDialog.Popup className={styles.popup} style={maxWidth ? { maxWidth } : undefined}>
          <div className={styles.header}>
            <div className={styles.headerCopy}>
              {eyebrow && <div className={styles.eyebrow}>{eyebrow}</div>}
              <BaseDialog.Title className={styles.title}>{title}</BaseDialog.Title>
            </div>
            <BaseDialog.Close className={styles.closeBtn} aria-label={effectiveCloseLabel}>
              <X size={14} />
            </BaseDialog.Close>
          </div>

          {description && (
            <BaseDialog.Description className={styles.description}>
              {description}
            </BaseDialog.Description>
          )}

          {children && <div className={styles.body}>{children}</div>}
          {footer && <div className={styles.footer}>{footer}</div>}
        </BaseDialog.Popup>
      </BaseDialog.Portal>
    </BaseDialog.Root>
  );
}
