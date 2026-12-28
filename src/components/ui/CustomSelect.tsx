import {
  useState,
  useRef,
  useEffect,
  useMemo,
  useCallback,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Search } from 'lucide-react';

export type SelectDotTone = 'green' | 'amber' | 'red' | 'cobalt' | 'slate';

export interface SelectOption<T extends string = string> {
  value: T;
  label: string;
  description?: string;
  meta?: string;
  dotTone?: SelectDotTone;
  disabled?: boolean;
}

interface CustomSelectProps<T extends string = string> {
  id?: string;
  value: T;
  options: SelectOption<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  disabled?: boolean;
  searchable?: boolean;
  searchPlaceholder?: string;
  size?: 'sm' | 'md';
  fullWidth?: boolean;
  className?: string;
  menuMinWidth?: number;
  ariaLabel?: string;
}

const DOT_CLASS: Record<SelectDotTone, string> = {
  green: 'bg-[#16A34A]',
  amber: 'bg-[#D97706]',
  red: 'bg-[#DC2626]',
  cobalt: 'bg-[#1D4ED8]',
  slate: 'bg-[#94A3B8]',
};

interface MenuPosition {
  top?: number;
  bottom?: number;
  left: number;
  width: number;
  openUp: boolean;
  maxHeight: number;
}

export function CustomSelect<T extends string = string>({
  id,
  value,
  options,
  onChange,
  placeholder = 'Select an option...',
  disabled = false,
  searchable,
  searchPlaceholder = 'Search...',
  size = 'md',
  fullWidth = true,
  className = '',
  menuMinWidth,
  ariaLabel,
}: CustomSelectProps<T>) {
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const [menuPos, setMenuPos] = useState<MenuPosition | null>(null);

  const showSearch = searchable ?? options.length >= 6;

  const selectedOption = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value]
  );

  const filteredOptions = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter(
      (opt) =>
        opt.label.toLowerCase().includes(q) ||
        (opt.description ?? '').toLowerCase().includes(q) ||
        (opt.meta ?? '').toLowerCase().includes(q)
    );
  }, [options, query]);

  const computePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const gap = 6;
    const margin = 12;
    const desiredWidth = Math.max(rect.width, menuMinWidth ?? 0);
    const maxAllowedWidth = Math.max(180, window.innerWidth - margin * 2);
    const width = Math.min(desiredWidth, maxAllowedWidth);

    let left = rect.left;
    if (left + width > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - width - margin);
    }

    const spaceBelow = window.innerHeight - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    const openUp = spaceBelow < 210 && spaceAbove > spaceBelow;
    const available = openUp ? spaceAbove : spaceBelow;
    const maxHeight = Math.max(140, Math.min(280, available));

    setMenuPos({
      top: openUp ? undefined : rect.bottom + gap,
      bottom: openUp ? window.innerHeight - rect.top + gap : undefined,
      left,
      width,
      openUp,
      maxHeight,
    });
  }, [menuMinWidth]);

  const openMenu = useCallback(() => {
    if (disabled) return;
    computePosition();
    setQuery('');
    const currentIdx = Math.max(
      0,
      options.findIndex((o) => o.value === value && !o.disabled)
    );
    setHighlightedIndex(currentIdx);
    setOpen(true);
  }, [disabled, computePosition, options, value]);

  const closeMenu = useCallback((returnFocus = false) => {
    setOpen(false);
    setQuery('');
    if (returnFocus) {
      window.requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const selectOption = useCallback(
    (opt: SelectOption<T>) => {
      if (opt.disabled) return;
      onChange(opt.value);
      closeMenu(true);
    },
    [onChange, closeMenu]
  );

  // Focus search input when opening searchable menu
  useEffect(() => {
    if (open && showSearch) {
      window.requestAnimationFrame(() => searchInputRef.current?.focus());
    }
  }, [open, showSearch]);

  // Keep menu anchored cleanly on scroll / resize
  useEffect(() => {
    if (!open) return;
    computePosition();

    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        triggerRef.current?.contains(target) ||
        menuRef.current?.contains(target)
      ) {
        return;
      }
      closeMenu(false);
    };

    const handleReposition = () => {
      computePosition();
    };

    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu(true);
      }
    };

    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleEscape, true);
    window.addEventListener('resize', handleReposition);
    window.addEventListener('scroll', handleReposition, true);

    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleEscape, true);
      window.removeEventListener('resize', handleReposition);
      window.removeEventListener('scroll', handleReposition, true);
    };
  }, [open, computePosition, closeMenu]);

  // Keep highlighted option scrolled into view
  useEffect(() => {
    if (!open || !listRef.current) return;
    const item = listRef.current.querySelector<HTMLElement>(
      `[data-option-index="${highlightedIndex}"]`
    );
    item?.scrollIntoView({ block: 'nearest' });
  }, [open, highlightedIndex]);

  const moveHighlight = (delta: number) => {
    if (filteredOptions.length === 0) return;
    let next = highlightedIndex;
    for (let i = 0; i < filteredOptions.length; i++) {
      next = (next + delta + filteredOptions.length) % filteredOptions.length;
      if (!filteredOptions[next]?.disabled) {
        setHighlightedIndex(next);
        return;
      }
    }
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!open) {
      if (
        e.key === 'ArrowDown' ||
        e.key === 'ArrowUp' ||
        e.key === 'Enter' ||
        e.key === ' '
      ) {
        e.preventDefault();
        openMenu();
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveHighlight(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveHighlight(-1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      const first = filteredOptions.findIndex((o) => !o.disabled);
      if (first >= 0) setHighlightedIndex(first);
    } else if (e.key === 'End') {
      e.preventDefault();
      for (let i = filteredOptions.length - 1; i >= 0; i--) {
        if (!filteredOptions[i]?.disabled) {
          setHighlightedIndex(i);
          break;
        }
      }
    } else if (e.key === 'Enter') {
      const active = filteredOptions[highlightedIndex];
      if (active) {
        e.preventDefault();
        selectOption(active);
      }
    } else if (e.key === 'Tab') {
      closeMenu(false);
    }
  };

  const heightClass = size === 'sm' ? 'min-h-[38px] px-3 py-1.5' : 'min-h-[42px] px-3.5 py-2';

  return (
    <div className={`${fullWidth ? 'w-full' : 'inline-block'} ${className}`}>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        onClick={() => (open ? closeMenu(false) : openMenu())}
        onKeyDown={handleKeyDown}
        className={`group w-full ${heightClass} rounded-lg border text-left inline-flex items-center justify-between gap-2.5 transition-all select-none disabled:opacity-60 disabled:cursor-not-allowed ${
          open
            ? 'border-[#1D4ED8] bg-white shadow-[0_0_0_3px_rgba(29,78,216,0.12)]'
            : 'border-[#DCE3EC] bg-[#F7F9FC] hover:bg-white hover:border-[#CBD5E1] focus:bg-white focus:border-[#1D4ED8] focus:shadow-[0_0_0_3px_rgba(29,78,216,0.12)] focus:outline-none'
        }`}
      >
        <span className="min-w-0 flex items-center gap-2 flex-1">
          {selectedOption?.dotTone && (
            <span
              aria-hidden="true"
              className={`w-2 h-2 rounded-full shrink-0 ${DOT_CLASS[selectedOption.dotTone]}`}
            />
          )}
          <span className="min-w-0 flex items-baseline gap-2 truncate">
            <span
              className={`text-sm truncate ${
                selectedOption
                  ? 'font-medium text-[#0B1220]'
                  : 'text-[#94A3B8]'
              }`}
            >
              {selectedOption ? selectedOption.label : placeholder}
            </span>
            {selectedOption?.meta && size === 'md' && (
              <span className="hidden sm:inline text-[11px] font-mono text-[#64748B] truncate">
                {selectedOption.meta}
              </span>
            )}
          </span>
        </span>
        <ChevronDown
          aria-hidden="true"
          className={`w-4 h-4 shrink-0 text-[#64748B] group-hover:text-[#0B1220] transition-transform duration-200 ${
            open ? 'rotate-180 text-[#1D4ED8]' : ''
          }`}
        />
      </button>

      {open &&
        menuPos &&
        createPortal(
          <div
            ref={menuRef}
            onKeyDown={handleKeyDown}
            style={{
              position: 'fixed',
              top: menuPos.top,
              bottom: menuPos.bottom,
              left: menuPos.left,
              width: menuPos.width,
              ['--dropdown-offset' as string]: menuPos.openUp ? '6px' : '-6px',
            }}
            className="z-[100] rounded-xl border border-[#DCE3EC] bg-white shadow-[0_14px_34px_-8px_rgba(11,18,32,0.14),0_2px_8px_-2px_rgba(11,18,32,0.06)] overflow-hidden anim-dropdown-enter"
          >
            {showSearch && (
              <div className="p-2 border-b border-[#E2E8F0] bg-[#F7F9FC]/70">
                <div className="relative">
                  <Search
                    className="w-3.5 h-3.5 text-[#64748B] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
                    aria-hidden="true"
                  />
                  <input
                    ref={searchInputRef}
                    type="text"
                    value={query}
                    onChange={(e) => {
                      setQuery(e.target.value);
                      setHighlightedIndex(0);
                    }}
                    placeholder={searchPlaceholder}
                    aria-label={searchPlaceholder}
                    className="w-full h-8 rounded-md border border-[#DCE3EC] bg-white pl-8 pr-2.5 text-xs text-[#0B1220] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
                  />
                </div>
              </div>
            )}

            <div
              ref={listRef}
              role="listbox"
              aria-labelledby={id}
              style={{ maxHeight: menuPos.maxHeight }}
              className="overflow-y-auto p-1.5 space-y-0.5"
            >
              {filteredOptions.length === 0 ? (
                <div className="py-6 px-3 text-center text-xs text-[#64748B]">
                  No matching options
                </div>
              ) : (
                filteredOptions.map((opt, idx) => {
                  const selected = opt.value === value;
                  const highlighted = idx === highlightedIndex;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      role="option"
                      disabled={opt.disabled}
                      data-option-index={idx}
                      aria-selected={selected}
                      onMouseEnter={() => setHighlightedIndex(idx)}
                      onClick={() => selectOption(opt)}
                      className={`w-full px-2.5 py-2 rounded-lg text-left flex items-center justify-between gap-3 transition-colors disabled:opacity-45 disabled:cursor-not-allowed ${
                        selected
                          ? 'bg-[#EEF3F8] text-[#0B1220]'
                          : highlighted
                          ? 'bg-[#F7F9FC] text-[#0B1220]'
                          : 'text-[#0B1220]'
                      }`}
                    >
                      <span className="min-w-0 flex items-start gap-2.5 flex-1">
                        {opt.dotTone && (
                          <span
                            aria-hidden="true"
                            className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${DOT_CLASS[opt.dotTone]}`}
                          />
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="block text-sm font-medium leading-snug truncate">
                            {opt.label}
                          </span>
                          {opt.description && (
                            <span className="block text-[11px] text-[#64748B] leading-snug truncate mt-0.5">
                              {opt.description}
                            </span>
                          )}
                        </span>
                      </span>

                      <span className="flex items-center gap-2 shrink-0">
                        {opt.meta && (
                          <span className="text-[11px] font-mono text-[#64748B] tabular-nums">
                            {opt.meta}
                          </span>
                        )}
                        <span className="w-4 h-4 inline-flex items-center justify-center">
                          {selected && (
                            <Check
                              className="w-4 h-4 text-[#1D4ED8]"
                              aria-hidden="true"
                            />
                          )}
                        </span>
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
