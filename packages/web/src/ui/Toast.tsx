import { Toast as BaseToast } from "@base-ui/react/toast";
import { useT } from "@vael/i18n/react";
import { AlertCircle, AlertTriangle, CheckCircle2, Info, Loader2, X } from "lucide-react";
import type { ReactNode } from "react";
import styles from "./toast.module.css";

export type ToastTone = "info" | "success" | "warning" | "error" | "loading";

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastOptions {
  description?: ReactNode;
  timeout?: number;
  id?: string;
  action?: ToastAction;
}

export const vaelToastManager = BaseToast.createToastManager();

function addTypedToast(type: ToastTone, title: ReactNode, options?: ToastOptions): string {
  let createdId = options?.id;
  const action = options?.action;
  const id = vaelToastManager.add({
    id: options?.id,
    type,
    title,
    description: options?.description,
    timeout: options?.timeout ?? (type === "error" ? 5200 : action ? 5200 : 3200),
    priority: type === "error" ? "high" : "low",
    ...(action
      ? {
          actionProps: {
            children: action.label,
            onClick: () => {
              if (createdId) {
                vaelToastManager.close(createdId);
              }
              action.onClick();
            },
          },
        }
      : {}),
  });
  createdId = id;
  return id;
}

/**
 * Global imperative toast helper usable from any component or store callback.
 */
export const toast = {
  info(title: ReactNode, description?: ReactNode, options?: Omit<ToastOptions, "description">) {
    return addTypedToast("info", title, { ...options, description });
  },
  success(title: ReactNode, description?: ReactNode, options?: Omit<ToastOptions, "description">) {
    return addTypedToast("success", title, { ...options, description });
  },
  warning(title: ReactNode, description?: ReactNode, options?: Omit<ToastOptions, "description">) {
    return addTypedToast("warning", title, { ...options, description });
  },
  error(title: ReactNode, description?: ReactNode, options?: Omit<ToastOptions, "description">) {
    return addTypedToast("error", title, { ...options, description });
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
              {item.actionProps && <BaseToast.Action className={styles.action} />}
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
