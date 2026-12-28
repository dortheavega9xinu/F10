import { LEGAL_DOCUMENTS, type LegalDocument, type LegalSlug } from '../data/legalPages';

interface LegalPageProps {
  document: LegalDocument;
  onSelect: (slug: LegalSlug) => void;
  onBackHome: () => void;
}

export function LegalPage({ document, onSelect, onBackHome }: LegalPageProps) {
  return (
    <div className="relative z-10 flex-1 w-full max-w-[1040px] mx-auto px-6 pt-8 pb-20 lg:pt-14 lg:pb-28">
      <div className="flex flex-col lg:grid lg:grid-cols-12 gap-12 lg:gap-16">
        {/* Left policy switcher */}
        <aside className="lg:col-span-3">
          <div className="lg:sticky lg:top-10 flex flex-col gap-6">
            <button
              type="button"
              onClick={onBackHome}
              className="self-start text-sm font-medium text-[#526075] hover:text-[#0B1220] transition-colors whitespace-nowrap shrink-0"
            >
              ← Back to F10
            </button>

            <nav
              aria-label="Legal documents"
              className="flex lg:flex-col gap-1 overflow-x-auto pb-2 lg:pb-0 border-b lg:border-b-0 border-[#E2E8F0]"
            >
              {LEGAL_DOCUMENTS.map((doc) => {
                const active = doc.slug === document.slug;
                return (
                  <button
                    key={doc.slug}
                    type="button"
                    onClick={() => onSelect(doc.slug)}
                    aria-current={active ? 'page' : undefined}
                    className={`text-left px-3 py-2 text-sm rounded-lg transition-colors whitespace-nowrap shrink-0 ${
                      active
                        ? 'bg-[#E9EFF7] text-[#0B1220] font-semibold'
                        : 'text-[#526075] hover:text-[#0B1220] hover:bg-[#EEF3F8]/70 font-medium'
                    }`}
                  >
                    {doc.navLabel}
                  </button>
                );
              })}
            </nav>
          </div>
        </aside>

        {/* Main document content */}
        <article className="lg:col-span-9 max-w-[68ch]">
          <div className="pb-8 border-b border-[#E2E8F0]">
            <p className="text-xs font-mono text-[#526075] tracking-wide mb-3">
              F10 by Artic Lab · Updated {document.updatedAt}
            </p>
            <h1 className="font-display font-bold text-[#0B1220] tracking-[-0.03em] leading-[1.08] text-[clamp(2rem,4vw,3rem)]">
              {document.title}
            </h1>
            <p className="mt-4 text-base text-[#526075] leading-relaxed">
              {document.summary}
            </p>
          </div>

          <div className="divide-y divide-[#E2E8F0]">
            {document.sections.map((section) => (
              <section key={section.number} className="py-8">
                <h2 className="font-display text-lg sm:text-xl font-semibold text-[#0B1220] tracking-tight flex items-baseline gap-3">
                  <span className="font-mono text-sm font-medium text-[#1D4ED8] tabular-nums shrink-0">
                    {section.number}
                  </span>
                  <span>{section.heading}</span>
                </h2>

                <div className="mt-3.5 space-y-3.5 text-[15px] leading-[1.7] text-[#334155]">
                  {section.paragraphs.map((paragraph, idx) => (
                    <p key={idx}>{paragraph}</p>
                  ))}

                  {section.bullets && section.bullets.length > 0 && (
                    <ul className="mt-3 space-y-2 list-disc pl-5 text-[#334155]">
                      {section.bullets.map((item, idx) => (
                        <li key={idx} className="pl-1">
                          {item}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            ))}
          </div>

          <div className="pt-8 border-t border-[#E2E8F0] text-sm text-[#526075]">
            <p>
              Questions about this policy can be directed to Artic Lab through our
              official support channels. Policies may be updated periodically as F10
              evolves.
            </p>
          </div>
        </article>
      </div>
    </div>
  );
}
