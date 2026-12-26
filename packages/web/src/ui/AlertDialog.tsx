import { AlertDialog as BaseAlertDialog } from "@base-ui/react/alert-dialog";
import type { ReactNode } from "react";
import styles from "./alert-dialog.module.css";
import { Button } from "./Button.js";

export interface AlertDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  error?: string | null;
  tone?: "danger" | "default";
  confirmLabel: string;
  cancelLabel?: string;
  busy?: boolean;
  busyLabel?: string;
  onConfirm: () => void;
  extraActions?: ReactNode;
  maxWidth?: number;
}

/**
 * Confirmation & destructive modal built on `@base-ui/react/alert-dialog`.
 * Prevents accidental backdrop-click dismissal for high-consequence actions.
 */
export function AlertDialog({
  open,
  onOpenChange,
  title,
  description,
  error,
  tone = "default",
  confirmLabel,
  cancelLabel = "Cancel",
  busy = false,
  busyLabel,
  onConfirm,
  extraActions,
  maxWidth,
}: AlertDialogProps) {
  return (
    <BaseAlertDialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && busy) return;
        onOpenChange(next);
      }}
    >
      <BaseAlertDialog.Portal>
        <BaseAlertDialog.Backdrop className={styles.backdrop} />
        <BaseAlertDialog.Popup className={styles.popup} style={maxWidth ? { maxWidth } : undefined}>
          <div className={styles.header}>
            <BaseAlertDialog.Title className={styles.title}>{title}</BaseAlertDialog.Title>
            {description && (
              <BaseAlertDialog.Description className={styles.description}>
                {description}
              </BaseAlertDialog.Description>
            )}
          </div>

          {error && (
            <div className={styles.error} role="alert">
              {error}
            </div>
          )}

          <div className={styles.actions}>
            <BaseAlertDialog.Close
              render={
                <Button variant="default" disabled={busy}>
                  {cancelLabel}
                </Button>
              }
            />
            {extraActions}
            <Button
              variant={tone === "danger" ? "danger" : "primary"}
              loading={busy}
              onClick={onConfirm}
            >
              {busy && busyLabel ? busyLabel : confirmLabel}
            </Button>
          </div>
        </BaseAlertDialog.Popup>
      </BaseAlertDialog.Portal>
    </BaseAlertDialog.Root>
  );
}
