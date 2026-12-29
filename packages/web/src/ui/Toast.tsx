import { Toast as BaseToast } from "@base-ui/react/toast";
import { useT } from "@vael/i18n/react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Loader2, X } from "lucide-react";
import type { ReactNode } from "react";
import styles from "./toast.module.css";

export type ToastTone = "info" | "success" | "warning" | "error" | "loading";

export const vaelToastManager = BaseToast.createToastManager();

function addTypedToast(
  type: ToastTone,
  title: ReactNode,
  options?: { description?: ReactNode; timeout?: number; id?: string },
): string {
  return vaelToastManager.add({
    id: options?.id,
    type,
    title,
    description: options?.description,
    timeout: options?.timeout ?? (type === "error" ? 5200 : 3200),
    priority: type === "error" ? "high" : "low",
  });
}

/**
 * Global imperative toast helper usable from any component or store callback.
 */
export const toast = {
  info(title: ReactNode, description?: ReactNode) {
    return addTypedToast("info", title, { description });
  },
  success(title: ReactNode, description?: ReactNode) {
    return addTypedToast("success", title, { description });
  },
  warning(title: ReactNode, description?: ReactNode) {
    return addTypedToast("warning", title, { description });
  },
  error(title: ReactNode, description?: ReactNode) {
    return addTypedToast("error", title, { description });
  },
  loading(title: ReactNode, description?: ReactNode) {
    return addTypedToast("loading", title, { description, timeout: 0 });
  },
  promise<Value>(
    promiseValue: Promise<Value>,
    messages: {
      loading: string;
      success: string | ((value: Value) => string);
      error: string | ((err: unknown) => string);
    },
  ): Promise<Value> {
    return vaelToastManager.promise(promiseValue, {
      loading: { title: messages.loading, type: "loading" },
      success: (val) => ({
        title: typeof messages.success === "function" ? messages.success(val) : messages.success,
        type: "success",
      }),
      error: (err) => ({
        title: typeof messages.error === "function" ? messages.error(err) : messages.error,
        type: "error",
      }),
    });
  },
  close(id?: string) {
    vaelToastManager.close(id);
  },
};

function ToastToneIcon({ tone }: { tone: string | undefined }) {
  if (tone === "success") {
    return (
      <span className={styles.icon} data-tone="success" aria-hidden="true">
        <CheckCircle2 size={15} />
      </span>
    );
  }
  if (tone === "error") {
    return (
      <span className={styles.icon} data-tone="error" aria-hidden="true">
        <AlertCircle size={15} />
      </span>
    );
  }
  if (tone === "warning") {
    return (
      <span className={styles.icon} data-tone="warning" aria-hidden="true">
        <AlertTriangle size={15} />
      </span>
    );
  }
  if (tone === "loading") {
    return (
      <span className={styles.icon} data-tone="loading" aria-hidden="true">
        <Loader2 size={15} className={styles.spin} />
      </span>
    );
  }
  return (
    <span className={styles.icon} data-tone="info" aria-hidden="true">
      <Info size={15} />
    </span>
  );
}

function VaelToastStack() {
  const { t } = useT();
  const { toasts } = BaseToast.useToastManager();

  return (
    <BaseToast.Portal>
      <BaseToast.Viewport className={styles.viewport}>
        {toasts.map((item) => (
          <BaseToast.Root
            key={item.id}
            toast={item}
            swipeDirection={["right", "down"]}
            className={styles.toast}
          >
            <BaseToast.Content className={styles.content}>
              <ToastToneIcon tone={item.type} />
              <div className={styles.body}>
                {item.title && <BaseToast.Title className={styles.title} />}
                {item.description && <BaseToast.Description className={styles.description} />}
              </div>
              <BaseToast.Close className={styles.close} aria-label={t("common.toast.dismissAria")}>
                <X size={13} />
              </BaseToast.Close>
            </BaseToast.Content>
          </BaseToast.Root>
        ))}
      </BaseToast.Viewport>
    </BaseToast.Portal>
  );
}

export function VaelToastProvider({ children }: { children: ReactNode }) {
  return (
    <BaseToast.Provider toastManager={vaelToastManager} timeout={3400} limit={3}>
      {children}
      <VaelToastStack />
    </BaseToast.Provider>
  );
}
