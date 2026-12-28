import { LEGAL_DOCUMENTS, type LegalSlug } from '../data/legalPages';

interface FooterProps {
  activeSlug: LegalSlug | null;
  onSelectLegal: (slug: LegalSlug) => void;
}

export function Footer({ activeSlug, onSelectLegal }: FooterProps) {
  return (
    <footer className="relative z-20 border-t border-[#E2E8F0]/70">
      <div className="max-w-[1200px] mx-auto px-6 py-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-xs text-[#64748B]">
        <span className="whitespace-nowrap shrink-0">
          © {new Date().getFullYear()} Artic Lab
        </span>

        <nav
          aria-label="Policies and legal"
          className="flex flex-wrap items-center gap-x-6 gap-y-2"
        >
          {LEGAL_DOCUMENTS.map((doc) => {
            const active = doc.slug === activeSlug;
            return (
              <a
                key={doc.slug}
                href={`#/${doc.slug}`}
                onClick={(e) => {
                  e.preventDefault();
                  onSelectLegal(doc.slug);
                }}
                className={`transition-colors whitespace-nowrap shrink-0 ${
                  active
                    ? 'text-[#0B1220] font-semibold'
                    : 'text-[#64748B] hover:text-[#0B1220]'
                }`}
              >
                {doc.navLabel}
              </a>
            );
          })}
        </nav>
      </div>
    </footer>
  );
}
