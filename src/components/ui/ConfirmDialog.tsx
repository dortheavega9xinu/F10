import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, Loader2 } from 'lucide-react';

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: 'danger' | 'warning';
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  tone = 'danger',
  busy = false,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  const isDanger = tone === 'danger';

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-center justify-center p-4 bg-[#0B1220]/45 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
      role="alertdialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="w-full max-w-sm rounded-xl border border-[#DCE3EC] bg-white shadow-[0_24px_60px_rgba(11,18,32,0.18)] p-5 space-y-4">
        <div className="flex items-start gap-3">
          <span
            className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
              isDanger
                ? 'bg-[#FEF2F2] text-[#B91C1C]'
                : 'bg-[#FFFBEB] text-[#B45309]'
            }`}
            aria-hidden="true"
          >
            <AlertTriangle className="w-4.5 h-4.5" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="font-display text-base font-bold text-[#0B1220]">
              {title}
            </h3>
            <p className="mt-1 text-xs text-[#526075] leading-relaxed">
              {description}
            </p>
          </div>
        </div>

        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            disabled={busy}
            onClick={onCancel}
            className="min-h-[38px] px-3.5 rounded-lg border border-[#DCE3EC] bg-white hover:bg-[#F7F9FC] text-xs font-medium text-[#334155] transition-colors disabled:opacity-50"
          >
            {cancelLabel}
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={onConfirm}
            className={`min-h-[38px] px-4 rounded-lg text-xs font-semibold text-white inline-flex items-center gap-1.5 transition-colors disabled:opacity-60 ${
              isDanger
                ? 'bg-[#B91C1C] hover:bg-[#991B1B]'
                : 'bg-[#B45309] hover:bg-[#92400E]'
            }`}
          >
            {busy && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            <span>{confirmLabel}</span>
          </button>
        </div>
      </div>
    </div>,
    document.body
  );
}
