import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Search, X } from 'lucide-react';
import type { FbAccount, FbPage } from '../../workspaceApi';

interface PagePickerModalProps {
  open: boolean;
  title: string;
  subtitle?: string;
  pages: FbPage[];
  accountById: Map<string, FbAccount>;
  readyTokenHints: Map<string, string>;
  sealedTokens: Map<string, string>;
  initialSelectedIds: string[];
  showApplyToAll: boolean;
  onClose: () => void;
  onSave: (selectedPageIds: string[], applyToAll: boolean) => void;
}

function formatCompact(num: number): string {
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

function StatusDot({ status }: { status: FbPage['status'] }) {
  const color =
    status === 'active'
      ? 'bg-[#15803D]'
      : status === 'paused'
      ? 'bg-[#B45309]'
      : 'bg-[#B91C1C]';
  return <span className={`w-2 h-2 rounded-full shrink-0 ${color}`} aria-hidden="true" />;
}

export function PagePickerModal({
  open,
  title,
  subtitle,
  pages,
  accountById,
  readyTokenHints,
  sealedTokens,
  initialSelectedIds,
  showApplyToAll,
  onClose,
  onSave,
}: PagePickerModalProps) {
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Set<string>>(() => new Set(initialSelectedIds));
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelected(new Set(initialSelectedIds));
    setQuery('');
    const t = window.setTimeout(() => {
      searchInputRef.current?.focus();
    }, 30);
    return () => window.clearTimeout(t);
  }, [open, initialSelectedIds]);

  useEffect(() => {
    if (!open) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [open, onClose]);

  const filteredPages = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return pages;
    return pages.filter((pg) => {
      const parentName = accountById.get(pg.accountId)?.name ?? '';
      return (
        pg.name.toLowerCase().includes(q) ||
        (pg.handle ?? '').toLowerCase().includes(q) ||
        (pg.fbPageId ?? '').toLowerCase().includes(q) ||
        parentName.toLowerCase().includes(q)
      );
    });
  }, [pages, query, accountById]);

  const togglePage = (pageId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  };

  const allFilteredSelected =
    filteredPages.length > 0 && filteredPages.every((pg) => selected.has(pg.id));

  const toggleSelectFiltered = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allFilteredSelected) {
        filteredPages.forEach((pg) => next.delete(pg.id));
      } else {
        filteredPages.forEach((pg) => next.add(pg.id));
      }
      return next;
    });
  };

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/45 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      role="dialog"
      aria-modal="true"
      aria-label={title}
    >
      <div className="w-full max-w-lg rounded-xl border border-[#DCE3EC] bg-white shadow-[0_24px_60px_rgba(11,18,32,0.18)] overflow-hidden flex flex-col max-h-[82vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-[#E2E8F0] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="font-display text-base font-bold text-[#0B1220] truncate">
              {title}
            </h3>
            {subtitle && (
              <p className="mt-0.5 text-xs text-[#64748B] truncate">{subtitle}</p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close page selector"
            className="w-8 h-8 rounded-lg inline-flex items-center justify-center text-[#64748B] hover:text-[#0B1220] hover:bg-[#F1F5F9] transition-colors shrink-0"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Search + Bulk actions */}
        <div className="px-5 py-3 border-b border-[#E2E8F0] bg-[#F7F9FC] space-y-2.5">
          <div className="relative">
            <Search
              className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search page name, handle, account, or ID..."
              className="w-full h-10 rounded-lg border border-[#DCE3EC] bg-white pl-9 pr-3 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
            />
          </div>
          <div className="flex items-center justify-between text-xs">
            <span className="text-[#64748B] tabular-nums">
              {selected.size} selected
            </span>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={toggleSelectFiltered}
                disabled={filteredPages.length === 0}
                className="font-medium text-[#1D4ED8] hover:underline disabled:opacity-40"
              >
                {allFilteredSelected ? 'Unselect visible' : 'Select visible'}
              </button>
              {selected.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelected(new Set())}
                  className="font-medium text-[#64748B] hover:text-[#0B1220]"
                >
                  Clear
                </button>
              )}
            </div>
          </div>
        </div>

        {/* List */}
        <div className="flex-1 overflow-y-auto divide-y divide-[#E2E8F0]">
          {filteredPages.length === 0 ? (
            <div className="px-5 py-12 text-center text-xs text-[#64748B]">
              No matching Facebook Pages found.
            </div>
          ) : (
            filteredPages.map((pg) => {
              const isChecked = selected.has(pg.id);
              const parent = accountById.get(pg.accountId);
              const fbUid = parent?.fbUserId;
              const hasToken = Boolean(
                fbUid && (readyTokenHints.has(fbUid) || sealedTokens.has(fbUid))
              );
              return (
                <button
                  key={pg.id}
                  type="button"
                  onClick={() => togglePage(pg.id)}
                  className={`w-full px-5 py-3 flex items-center gap-3 text-left transition-colors ${
                    isChecked ? 'bg-[#EFF6FF]/75' : 'hover:bg-[#F7F9FC]'
                  }`}
                >
                  <span
                    className={`w-4.5 h-4.5 rounded-[5px] border flex items-center justify-center shrink-0 transition-colors ${
                      isChecked
                        ? 'bg-[#1D4ED8] border-[#1D4ED8] text-white'
                        : 'border-[#CBD5E1] bg-white'
                    }`}
                    aria-hidden="true"
                  >
                    {isChecked && <Check className="w-3 h-3 stroke-[3]" />}
                  </span>

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 min-w-0">
                      <StatusDot status={pg.status} />
                      <span className="text-sm font-medium text-[#0B1220] truncate">
                        {pg.name}
                      </span>
                    </div>
                    <div className="mt-0.5 flex items-center gap-2 text-[11px] text-[#64748B] truncate">
                      <span>{parent?.name ?? 'Account'}</span>
                      {pg.handle && <span className="truncate">{pg.handle}</span>}
                      <span className="font-mono tabular-nums">
                        {formatCompact(pg.followers)}
                      </span>
                    </div>
                  </div>

                  <span
                    className={`text-[11px] font-medium shrink-0 ${
                      hasToken ? 'text-[#15803D]' : 'text-[#B45309]'
                    }`}
                  >
                    {hasToken ? 'Ready' : 'Needs token'}
                  </span>
                </button>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#E2E8F0] bg-[#F7F9FC] flex flex-wrap items-center justify-between gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-[38px] px-3.5 rounded-lg border border-[#DCE3EC] bg-white text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] transition-colors"
          >
            Cancel
          </button>

          <div className="flex items-center gap-2">
            {showApplyToAll && (
              <button
                type="button"
                onClick={() => onSave(Array.from(selected), true)}
                className="min-h-[38px] px-3.5 rounded-lg border border-[#1D4ED8]/30 bg-white text-xs font-semibold text-[#1D4ED8] hover:bg-[#EFF6FF] transition-colors whitespace-nowrap"
              >
                Apply to all posts
              </button>
            )}
            <button
              type="button"
              onClick={() => onSave(Array.from(selected), false)}
              className="min-h-[38px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-xs font-semibold text-white transition-colors whitespace-nowrap"
            >
              Done{selected.size > 0 ? ` (${selected.size})` : ''}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}
