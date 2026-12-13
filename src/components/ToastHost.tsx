import { useEffect, useState } from "react";
import { clearToasts, dismissToast, subscribeToasts, type Toast } from "../toastBus";

// Renders the toast stack (GitKraken RE §Toast namespace: showToast / hideToast).
export function ToastHost() {
  const [toasts, setToasts] = useState<Toast[]>([]);

  useEffect(() => subscribeToasts(setToasts), []);

  if (!toasts.length) return null;
  return (
    <div className="ux-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => toast.action ? (
        <div key={toast.id} className={`ux-toast has-action is-${toast.kind}`}>
          <span>{toast.message}</span>
          <button type="button" className="ux-button compact" onClick={() => { dismissToast(toast.id); toast.action?.run(); }}>{toast.action.label}</button>
          <button type="button" className="ux-icon-button" aria-label="Dismiss" onClick={() => dismissToast(toast.id)}>×</button>
        </div>
      ) : (
        <button key={toast.id} type="button" className={`ux-toast is-${toast.kind}`} onClick={() => dismissToast(toast.id)}>
          <span>{toast.message}</span>
          <i aria-hidden="true">×</i>
        </button>
      ))}
      {toasts.length > 1 && (
        <button type="button" className="ux-toast-clear" onClick={clearToasts}>Clear all</button>
      )}
    </div>
  );
}
