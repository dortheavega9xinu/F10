interface NavbarProps {
  onNavigateHome: () => void;
  onNavigateLogin: () => void;
  onNavigateAdmin: () => void;
  onNavigateWorkspace?: () => void;
  isLoginView?: boolean;
  isAdmin?: boolean;
  userEmail?: string | null;
}

export function Navbar({
  onNavigateHome,
  onNavigateLogin,
  onNavigateAdmin,
  onNavigateWorkspace,
  isLoginView = false,
  isAdmin = false,
  userEmail = null,
}: NavbarProps) {
  const handleRightClick = () => {
    if (isAdmin) {
      onNavigateAdmin();
    } else if (userEmail && onNavigateWorkspace) {
      onNavigateWorkspace();
    } else {
      onNavigateLogin();
    }
  };

  return (
    <header className="w-full relative z-30">
      <div className="max-w-[1200px] mx-auto px-6 py-5 flex items-center justify-between gap-8">
        <a
          href="#/"
          onClick={(e) => {
            e.preventDefault();
            onNavigateHome();
          }}
          className="inline-flex flex-col items-start whitespace-nowrap shrink-0"
        >
          <span className="font-display text-2xl font-bold tracking-tight text-[#0B1220] leading-none">
            F10
          </span>
          <span className="mt-1 text-[11px] font-medium tracking-[0.02em] text-[#526075] leading-none">
            by Artic Lab
          </span>
        </a>

        {!isLoginView && (
          <button
            type="button"
            onClick={handleRightClick}
            className="inline-flex items-center justify-center min-h-[40px] px-5 py-2 text-sm font-medium text-white bg-[#0B1220] hover:bg-[#1D4ED8] rounded-lg transition-colors duration-200 whitespace-nowrap shrink-0"
          >
            {isAdmin ? 'Admin Panel' : userEmail ? 'Workspace' : 'Login'}
          </button>
        )}
      </div>
    </header>
  );
}
