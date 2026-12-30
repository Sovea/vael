/**
 * Copies plain text to the system clipboard with automatic fallback for non-HTTPS LAN origins
 * (where `navigator.clipboard` is unavailable due to browser secure-context restrictions).
 *
 * Returns `true` when the copy succeeded, `false` otherwise (never throws).
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;

  if (
    typeof navigator !== "undefined" &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === "function"
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall through to legacy textarea copy (e.g. unfocused document or restricted permission)
    }
  }

  if (typeof document === "undefined" || !document.body) {
    return false;
  }

  let textarea: HTMLTextAreaElement | null = null;
  try {
    textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "-9999px";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";
    document.body.appendChild(textarea);

    const rawActiveEl = document.activeElement as { focus?: (opts?: FocusOptions) => void } | null;
    const restoreFocus =
      rawActiveEl && typeof rawActiveEl.focus === "function"
        ? () => rawActiveEl.focus?.({ preventScroll: true })
        : null;
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, text.length);

    const copied =
      typeof document.execCommand === "function" ? document.execCommand("copy") : false;
    restoreFocus?.();
    return copied;
  } catch {
    return false;
  } finally {
    if (textarea?.parentNode) {
      textarea.parentNode.removeChild(textarea);
    }
  }
}
