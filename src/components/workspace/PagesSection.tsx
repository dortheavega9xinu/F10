import { useMemo, useState, type FormEvent } from 'react';
import {
  Check,
  Link2,
  Loader2,
  Plus,
  Search,
  Tag,
  X,
} from 'lucide-react';
import { CustomSelect } from '../ui/CustomSelect';
import { PageAvatar } from '../ui/PageAvatar';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import {
  bulkUpdateFbPageTags,
  MAX_PAGE_TAG_LEN,
  MAX_PAGE_TAGS,
  updateFbPageTags,
  type FbAccount,
  type FbPage,
} from '../../workspaceApi';

interface PagesSectionProps {
  userId: string;
  accounts: FbAccount[];
  pages: FbPage[];
  sealedTokens: Map<string, string>;
  readyTokenHints: Map<string, string>;
  onPagesUpdated: (nextPages: FbPage[]) => void;
  onOpenAccounts: () => void;
  onNotify: (msg: string) => void;
}

type TagFilter = '__all__' | '__untagged__' | string;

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

export function PagesSection({
  userId,
  accounts,
  pages,
  sealedTokens,
  readyTokenHints,
  onPagesUpdated,
  onOpenAccounts,
  onNotify,
}: PagesSectionProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [accountFilter, setAccountFilter] = useState<string>('all');
  const [tagFilter, setTagFilter] = useState<TagFilter>('__all__');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());

  // Inline single-page tag editor state
  const [editingPageId, setEditingPageId] = useState<string | null>(null);
  const [singleTagInput, setSingleTagInput] = useState('');
  const [busyPageIds, setBusyPageIds] = useState<Set<string>>(() => new Set());

  // Bulk tag state
  const [bulkTagInput, setBulkTagInput] = useState('');
  const [bulkSaving, setBulkSaving] = useState(false);

  // Confirmation modal state for deleting tags
  const [pendingTagConfirm, setPendingTagConfirm] = useState<
    | { kind: 'single'; page: FbPage; tag: string }
    | { kind: 'bulk'; tag: string; count: number }
    | null
  >(null);

  const [errorMsg, setErrorMsg] = useState('');

  const accountById = useMemo(
    () => new Map(accounts.map((a) => [a.id, a])),
    [accounts]
  );

  // Collect all unique tags across all pages with counts
  const tagSummary = useMemo(() => {
    const counts = new Map<string, { label: string; count: number }>();
    let untaggedCount = 0;
    let taggedPagesCount = 0;

    for (const pg of pages) {
      if (pg.tags.length === 0) {
        untaggedCount += 1;
        continue;
      }
      taggedPagesCount += 1;
      for (const tag of pg.tags) {
        const key = tag.toLowerCase();
        const existing = counts.get(key);
        if (existing) {
          existing.count += 1;
        } else {
          counts.set(key, { label: tag, count: 1 });
        }
      }
    }

    const sorted = Array.from(counts.entries())
      .map(([key, val]) => ({ key, label: val.label, count: val.count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

    return { sorted, untaggedCount, taggedPagesCount };
  }, [pages]);

  const accountOptions = useMemo(
    () => [
      { value: 'all', label: 'All Accounts', meta: String(pages.length) },
      ...accounts.map((acc) => ({
        value: acc.id,
        label: acc.name,
        meta: String(pages.filter((p) => p.accountId === acc.id).length),
      })),
    ],
    [accounts, pages]
  );

  const filteredPages = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return pages.filter((pg) => {
      if (accountFilter !== 'all' && pg.accountId !== accountFilter) return false;
      if (tagFilter === '__untagged__' && pg.tags.length > 0) return false;
      if (
        tagFilter !== '__all__' &&
        tagFilter !== '__untagged__' &&
        !pg.tags.some((t) => t.toLowerCase() === tagFilter)
      ) {
        return false;
      }
      if (!q) return true;
      const parentName = accountById.get(pg.accountId)?.name ?? '';
      return (
        pg.name.toLowerCase().includes(q) ||
        (pg.handle ?? '').toLowerCase().includes(q) ||
        (pg.fbPageId ?? '').toLowerCase().includes(q) ||
        pg.category.toLowerCase().includes(q) ||
        parentName.toLowerCase().includes(q) ||
        pg.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [pages, accountFilter, tagFilter, searchQuery, accountById]);

  const selectedList = useMemo(
    () => Array.from(selectedIds).filter((id) => pages.some((p) => p.id === id)),
    [selectedIds, pages]
  );

  const sharedTagsOnSelection = useMemo(() => {
    if (selectedList.length === 0) return [];
    const selectedSet = new Set(selectedList);
    const map = new Map<string, string>();
    for (const pg of pages) {
      if (!selectedSet.has(pg.id)) continue;
      for (const tag of pg.tags) {
        const key = tag.toLowerCase();
        if (!map.has(key)) map.set(key, tag);
      }
    }
    return Array.from(map.values()).sort((a, b) => a.localeCompare(b));
  }, [selectedList, pages]);

  const allVisibleSelected =
    filteredPages.length > 0 && filteredPages.every((pg) => selectedIds.has(pg.id));

  const toggleSelectPage = (pageId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  };

  const toggleSelectVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        filteredPages.forEach((pg) => next.delete(pg.id));
      } else {
        filteredPages.forEach((pg) => next.add(pg.id));
      }
      return next;
    });
  };

  const markBusy = (pageId: string, busy: boolean) => {
    setBusyPageIds((prev) => {
      const next = new Set(prev);
      if (busy) next.add(pageId);
      else next.delete(pageId);
      return next;
    });
  };

  const saveSinglePageTags = async (page: FbPage, nextTags: string[], successMsg?: string) => {
    setErrorMsg('');
    markBusy(page.id, true);
    try {
      const saved = await updateFbPageTags(userId, page.id, nextTags);
      onPagesUpdated(
        pages.map((p) => (p.id === page.id ? { ...p, tags: saved } : p))
      );
      if (successMsg) onNotify(successMsg);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to update page tags.'
      );
    } finally {
      markBusy(page.id, false);
    }
  };

  const handleAddSingleTag = async (page: FbPage, rawTag: string) => {
    const clean = rawTag.replace(/\s+/g, ' ').trim().slice(0, MAX_PAGE_TAG_LEN);
    if (!clean) return;
    if (page.tags.some((t) => t.toLowerCase() === clean.toLowerCase())) {
      setSingleTagInput('');
      return;
    }
    if (page.tags.length >= MAX_PAGE_TAGS) {
      setErrorMsg(`A page can have up to ${MAX_PAGE_TAGS} tags.`);
      return;
    }
    setSingleTagInput('');
    await saveSinglePageTags(page, [...page.tags, clean]);
  };

  const handleRemoveSingleTag = async (page: FbPage, tagToRemove: string) => {
    const nextTags = page.tags.filter(
      (t) => t.toLowerCase() !== tagToRemove.toLowerCase()
    );
    await saveSinglePageTags(page, nextTags);
  };

  const handleBulkAddTag = async (rawTag: string) => {
    const clean = rawTag.replace(/\s+/g, ' ').trim().slice(0, MAX_PAGE_TAG_LEN);
    if (!clean || selectedList.length === 0) return;

    setErrorMsg('');
    setBulkSaving(true);
    try {
      const currentTagsById = new Map(pages.map((p) => [p.id, p.tags]));
      const updatedMap = await bulkUpdateFbPageTags({
        userId,
        pageIds: selectedList,
        currentTagsById,
        addTag: clean,
      });
      onPagesUpdated(
        pages.map((p) => {
          const updated = updatedMap.get(p.id);
          return updated ? { ...p, tags: updated } : p;
        })
      );
      setBulkTagInput('');
      onNotify(`Added tag "${clean}" to ${selectedList.length} page(s).`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to apply tag in bulk.'
      );
    } finally {
      setBulkSaving(false);
    }
  };

  const handleBulkRemoveTag = async (tagToRemove: string) => {
    if (selectedList.length === 0) return;
    setErrorMsg('');
    setBulkSaving(true);
    try {
      const currentTagsById = new Map(pages.map((p) => [p.id, p.tags]));
      const updatedMap = await bulkUpdateFbPageTags({
        userId,
        pageIds: selectedList,
        currentTagsById,
        removeTag: tagToRemove,
      });
      onPagesUpdated(
        pages.map((p) => {
          const updated = updatedMap.get(p.id);
          return updated ? { ...p, tags: updated } : p;
        })
      );
      onNotify(`Removed tag "${tagToRemove}" from ${selectedList.length} page(s).`);
    } catch (err) {
      setErrorMsg(
        err instanceof Error ? err.message : 'Failed to remove tag in bulk.'
      );
    } finally {
      setBulkSaving(false);
    }
  };

  const handleBulkFormSubmit = (e: FormEvent) => {
    e.preventDefault();
    void handleBulkAddTag(bulkTagInput);
  };

  // Keep tag filter valid if last page with that tag was untagged
  const activeTagFilter =
    tagFilter === '__all__' ||
    tagFilter === '__untagged__' ||
    tagSummary.sorted.some((t) => t.key === tagFilter)
      ? tagFilter
      : '__all__';

  return (
    <div className="space-y-6 pb-12">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-[#0B1220]">
            Pages
          </h1>
          <p className="mt-1 text-sm text-[#526075]">
            View all synced Facebook Pages and organize them with tags for faster posting.
          </p>
        </div>

        {pages.length > 0 && (
          <div className="flex items-center gap-3 text-xs text-[#526075] font-mono tabular-nums shrink-0">
            <span>{pages.length} pages</span>
            <span className="text-[#CBD5E1]">·</span>
            <span>{tagSummary.taggedPagesCount} tagged</span>
            <span className="text-[#CBD5E1]">·</span>
            <span>{tagSummary.sorted.length} tags</span>
          </div>
        )}
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#B91C1C] flex items-center justify-between gap-3"
        >
          <span>{errorMsg}</span>
          <button
            type="button"
            onClick={() => setErrorMsg('')}
            aria-label="Dismiss error"
            className="text-[#B91C1C]/70 hover:text-[#B91C1C]"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {pages.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#CBD5E1] bg-white px-6 py-16 text-center">
          <div className="w-11 h-11 rounded-full bg-[#EEF3F8] flex items-center justify-center mx-auto text-[#1D4ED8]">
            <Link2 className="w-5 h-5" aria-hidden="true" />
          </div>
          <h2 className="mt-4 font-display text-lg font-bold text-[#0B1220]">
            No Facebook Pages yet
          </h2>
          <p className="mt-1.5 text-sm text-[#64748B] max-w-md mx-auto">
            Connect a Facebook account in Accounts to sync all your Pages here and group them with tags.
          </p>
          <button
            type="button"
            onClick={onOpenAccounts}
            className="mt-5 min-h-[42px] px-5 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] text-sm font-semibold text-white transition-colors"
          >
            Go to Accounts
          </button>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Search + Account Filter */}
          <div className="rounded-xl border border-[#E2E8F0] bg-white p-4 space-y-3">
            <div className="flex flex-col sm:flex-row gap-3">
              <div className="relative flex-1">
                <Search
                  className="w-4 h-4 text-[#94A3B8] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search page name, handle, ID, account, or tag..."
                  className="w-full h-[42px] rounded-lg border border-[#DCE3EC] bg-[#F7F9FC] pl-9 pr-3 text-sm text-[#0B1220] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#1D4ED8] focus:outline-none"
                />
              </div>

              <div className="w-full sm:w-[230px] shrink-0">
                <CustomSelect
                  value={accountFilter}
                  options={accountOptions}
                  onChange={setAccountFilter}
                  searchPlaceholder="Search account..."
                  ariaLabel="Filter by Facebook account"
                />
              </div>
            </div>

            {/* Tag filter strip */}
            <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-[#E2E8F0]">
              <Tag className="w-3.5 h-3.5 text-[#64748B] mr-1 shrink-0" aria-hidden="true" />
              <button
                type="button"
                onClick={() => setTagFilter('__all__')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  activeTagFilter === '__all__'
                    ? 'bg-[#0B1220] text-white'
                    : 'bg-[#F1F5F9] text-[#526075] hover:text-[#0B1220]'
                }`}
              >
                All ({pages.length})
              </button>
              <button
                type="button"
                onClick={() => setTagFilter('__untagged__')}
                className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                  activeTagFilter === '__untagged__'
                    ? 'bg-[#0B1220] text-white'
                    : 'bg-[#F1F5F9] text-[#526075] hover:text-[#0B1220]'
                }`}
              >
                Untagged ({tagSummary.untaggedCount})
              </button>
              {tagSummary.sorted.map((tag) => (
                <button
                  key={tag.key}
                  type="button"
                  onClick={() => setTagFilter(tag.key)}
                  className={`px-2.5 py-1 rounded-md text-xs font-medium transition-colors whitespace-nowrap ${
                    activeTagFilter === tag.key
                      ? 'bg-[#1D4ED8] text-white'
                      : 'bg-[#EFF6FF] text-[#1E40AF] hover:bg-[#DBEAFE]'
                  }`}
                >
                  {tag.label} ({tag.count})
                </button>
              ))}
            </div>
          </div>

          {/* Bulk Tag Bar (visible when 1+ pages are checked) */}
          {selectedList.length > 0 && (
            <div className="rounded-xl border border-[#1D4ED8]/30 bg-[#EFF6FF]/75 p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3 text-xs">
                  <span className="font-semibold text-[#0B1220] tabular-nums">
                    {selectedList.length} page{selectedList.length === 1 ? '' : 's'} selected
                  </span>
                  <button
                    type="button"
                    onClick={toggleSelectVisible}
                    className="font-medium text-[#1D4ED8] hover:underline"
                  >
                    {allVisibleSelected ? 'Unselect visible' : 'Select all visible'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setSelectedIds(new Set())}
                    className="font-medium text-[#64748B] hover:text-[#0B1220]"
                  >
                    Clear
                  </button>
                </div>
              </div>

              <form onSubmit={handleBulkFormSubmit} className="flex flex-col sm:flex-row gap-2">
                <input
                  type="text"
                  maxLength={MAX_PAGE_TAG_LEN}
                  value={bulkTagInput}
                  disabled={bulkSaving}
                  onChange={(e) => setBulkTagInput(e.target.value)}
                  placeholder="Type a tag name (e.g. News, Tech, Main)..."
                  className="flex-1 min-h-[38px] rounded-lg border border-[#DCE3EC] bg-white px-3 text-xs text-[#0B1220] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none disabled:opacity-60"
                />
                <button
                  type="submit"
                  disabled={bulkSaving || !bulkTagInput.trim()}
                  className="min-h-[38px] px-4 rounded-lg bg-[#1D4ED8] hover:bg-[#1E40AF] disabled:bg-[#94A3B8] text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0"
                >
                  {bulkSaving ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>Add tag to selected</span>
                </button>
              </form>

              {tagSummary.sorted.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-[#526075] mr-1">Quick add:</span>
                  {tagSummary.sorted.slice(0, 8).map((tag) => (
                    <button
                      key={`q_${tag.key}`}
                      type="button"
                      disabled={bulkSaving}
                      onClick={() => void handleBulkAddTag(tag.label)}
                      className="px-2 py-0.5 rounded border border-[#1D4ED8]/25 bg-white text-[#1E40AF] hover:bg-[#DBEAFE]/60 disabled:opacity-50"
                    >
                      + {tag.label}
                    </button>
                  ))}
                </div>
              )}

              {sharedTagsOnSelection.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-[#1D4ED8]/15 text-[11px]">
                  <span className="text-[#526075] mr-1">Remove from selected:</span>
                  {sharedTagsOnSelection.map((tag) => (
                    <button
                      key={`rm_${tag}`}
                      type="button"
                      disabled={bulkSaving}
                      onClick={() =>
                        setPendingTagConfirm({
                          kind: 'bulk',
                          tag,
                          count: selectedList.length,
                        })
                      }
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-[#B91C1C]/25 bg-white text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50"
                    >
                      <span>{tag}</span>
                      <X className="w-3 h-3" aria-hidden="true" />
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Pages List */}
          <div className="rounded-xl border border-[#E2E8F0] bg-white overflow-hidden">
            <div className="px-4 sm:px-5 py-3 border-b border-[#E2E8F0] bg-[#F7F9FC] flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={toggleSelectVisible}
                disabled={filteredPages.length === 0}
                className="inline-flex items-center gap-2.5 text-xs font-medium text-[#526075] hover:text-[#0B1220] disabled:opacity-40"
              >
                <span
                  className={`w-4 h-4 rounded-[4px] border flex items-center justify-center shrink-0 transition-colors ${
                    allVisibleSelected
                      ? 'bg-[#1D4ED8] border-[#1D4ED8] text-white'
                      : 'border-[#CBD5E1] bg-white'
                  }`}
                  aria-hidden="true"
                >
                  {allVisibleSelected && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                </span>
                <span>
                  {filteredPages.length === pages.length
                    ? `${filteredPages.length} pages`
                    : `${filteredPages.length} of ${pages.length} pages`}
                </span>
              </button>
              <span className="text-[11px] text-[#64748B] hidden sm:inline">
                Click + Tag on any page to organize
              </span>
            </div>

            {filteredPages.length === 0 ? (
              <div className="px-6 py-12 text-center text-xs text-[#64748B]">
                No pages match your current filter.
              </div>
            ) : (
              <ul className="divide-y divide-[#E2E8F0]">
                {filteredPages.map((pg) => {
                  const parent = accountById.get(pg.accountId);
                  const fbUid = parent?.fbUserId;
                  const hasToken = Boolean(
                    fbUid && (readyTokenHints.has(fbUid) || sealedTokens.has(fbUid))
                  );
                  const isChecked = selectedIds.has(pg.id);
                  const isBusy = busyPageIds.has(pg.id);
                  const isEditing = editingPageId === pg.id;

                  // Suggestions not yet on this page
                  const suggestions = tagSummary.sorted
                    .filter((t) => !pg.tags.some((pt) => pt.toLowerCase() === t.key))
                    .slice(0, 6);

                  return (
                    <li
                      key={pg.id}
                      className={`px-4 sm:px-5 py-4 transition-colors ${
                        isChecked ? 'bg-[#EFF6FF]/45' : 'hover:bg-[#F7F9FC]/60'
                      }`}
                    >
                      <div className="flex items-start gap-3">
                        <button
                          type="button"
                          onClick={() => toggleSelectPage(pg.id)}
                          aria-label={`Select ${pg.name}`}
                          className="mt-0.5 shrink-0"
                        >
                          <span
                            className={`w-4.5 h-4.5 rounded-[5px] border flex items-center justify-center transition-colors ${
                              isChecked
                                ? 'bg-[#1D4ED8] border-[#1D4ED8] text-white'
                                : 'border-[#CBD5E1] bg-white hover:border-[#1D4ED8]'
                            }`}
                          >
                            {isChecked && <Check className="w-3 h-3 stroke-[3]" />}
                          </span>
                        </button>

                        <PageAvatar
                          name={pg.name}
                          pictureUrl={pg.pictureUrl}
                          size="md"
                          className="mt-0.5"
                        />

                        <div className="min-w-0 flex-1 space-y-2">
                          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1.5">
                            <div className="min-w-0">
                              <div className="flex items-center gap-2 min-w-0">
                                <StatusDot status={pg.status} />
                                <span className="text-sm font-semibold text-[#0B1220] truncate">
                                  {pg.name}
                                </span>
                                <span
                                  className={`text-[11px] font-medium shrink-0 ${
                                    hasToken ? 'text-[#15803D]' : 'text-[#B45309]'
                                  }`}
                                >
                                  {hasToken ? 'Ready' : 'Needs token'}
                                </span>
                              </div>
                              <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11px] text-[#64748B]">
                                <span>{parent?.name ?? 'Account'}</span>
                                {pg.handle && <span>{pg.handle}</span>}
                                <span className="text-[#94A3B8]">{pg.category}</span>
                              </div>
                            </div>

                            <div className="flex items-center gap-4 text-xs shrink-0">
                              <div className="text-left sm:text-right">
                                <span className="font-mono font-semibold text-[#0B1220] tabular-nums">
                                  {formatCompact(pg.followers)}
                                </span>
                                <span className="ml-1 text-[11px] text-[#64748B]">followers</span>
                              </div>
                              {isBusy && (
                                <Loader2
                                  className="w-3.5 h-3.5 animate-spin text-[#1D4ED8]"
                                  aria-label="Saving tag"
                                />
                              )}
                            </div>
                          </div>

                          {/* Tags Row */}
                          <div className="flex flex-wrap items-center gap-1.5">
                            {pg.tags.map((tag) => (
                              <span
                                key={tag}
                                className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-md border border-[#1D4ED8]/20 bg-[#EFF6FF] text-[11px] font-medium text-[#1E40AF]"
                              >
                                <span>{tag}</span>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() =>
                                    setPendingTagConfirm({
                                      kind: 'single',
                                      page: pg,
                                      tag,
                                    })
                                  }
                                  aria-label={`Remove tag ${tag} from ${pg.name}`}
                                  className="w-4 h-4 rounded inline-flex items-center justify-center text-[#1E40AF]/65 hover:text-[#B91C1C] hover:bg-white/70 disabled:opacity-40"
                                >
                                  <X className="w-2.5 h-2.5" />
                                </button>
                              </span>
                            ))}

                            {isEditing ? (
                              <form
                                onSubmit={(e) => {
                                  e.preventDefault();
                                  void handleAddSingleTag(pg, singleTagInput);
                                }}
                                className="inline-flex items-center gap-1"
                              >
                                <input
                                  type="text"
                                  autoFocus
                                  maxLength={MAX_PAGE_TAG_LEN}
                                  value={singleTagInput}
                                  onChange={(e) => setSingleTagInput(e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Escape') {
                                      setEditingPageId(null);
                                      setSingleTagInput('');
                                    }
                                  }}
                                  placeholder="Tag name..."
                                  className="w-32 h-6 rounded-md border border-[#1D4ED8] bg-white px-2 text-[11px] text-[#0B1220] placeholder:text-[#94A3B8] focus:outline-none"
                                />
                                <button
                                  type="submit"
                                  disabled={isBusy || !singleTagInput.trim()}
                                  className="h-6 px-2 rounded-md bg-[#1D4ED8] text-[11px] font-semibold text-white disabled:bg-[#94A3B8]"
                                >
                                  Add
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setEditingPageId(null);
                                    setSingleTagInput('');
                                  }}
                                  aria-label="Cancel adding tag"
                                  className="w-6 h-6 rounded-md inline-flex items-center justify-center text-[#64748B] hover:text-[#0B1220]"
                                >
                                  <X className="w-3 h-3" />
                                </button>
                              </form>
                            ) : (
                              pg.tags.length < MAX_PAGE_TAGS && (
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => {
                                    setEditingPageId(pg.id);
                                    setSingleTagInput('');
                                  }}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-dashed border-[#CBD5E1] text-[11px] font-medium text-[#526075] hover:border-[#1D4ED8] hover:text-[#1D4ED8] transition-colors disabled:opacity-40"
                                >
                                  <Plus className="w-3 h-3" aria-hidden="true" />
                                  <span>Tag</span>
                                </button>
                              )
                            )}
                          </div>

                          {/* Existing tag suggestions while inline editor is open */}
                          {isEditing && suggestions.length > 0 && (
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              <span className="text-[10px] text-[#64748B]">Existing:</span>
                              {suggestions.map((sug) => (
                                <button
                                  key={`s_${pg.id}_${sug.key}`}
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => void handleAddSingleTag(pg, sug.label)}
                                  className="px-1.5 py-0.5 rounded bg-[#F1F5F9] hover:bg-[#EFF6FF] hover:text-[#1D4ED8] text-[10px] font-medium text-[#526075] transition-colors"
                                >
                                  + {sug.label}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}

      <ConfirmDialog
        open={Boolean(pendingTagConfirm)}
        title={
          pendingTagConfirm?.kind === 'bulk'
            ? `Remove tag "${pendingTagConfirm.tag}"?`
            : `Remove tag "${pendingTagConfirm?.tag ?? ''}"?`
        }
        description={
          pendingTagConfirm?.kind === 'bulk'
            ? `This will remove "${pendingTagConfirm.tag}" from ${pendingTagConfirm.count} selected page(s).`
            : pendingTagConfirm
            ? `This will remove "${pendingTagConfirm.tag}" from "${pendingTagConfirm.page.name}".`
            : ''
        }
        confirmLabel="Remove tag"
        busy={
          pendingTagConfirm?.kind === 'bulk'
            ? bulkSaving
            : pendingTagConfirm
            ? busyPageIds.has(pendingTagConfirm.page.id)
            : false
        }
        onCancel={() => setPendingTagConfirm(null)}
        onConfirm={() => {
          if (!pendingTagConfirm) return;
          const target = pendingTagConfirm;
          if (target.kind === 'bulk') {
            void handleBulkRemoveTag(target.tag).finally(() => setPendingTagConfirm(null));
          } else {
            void handleRemoveSingleTag(target.page, target.tag).finally(() =>
              setPendingTagConfirm(null)
            );
          }
        }}
      />
    </div>
  );
}
