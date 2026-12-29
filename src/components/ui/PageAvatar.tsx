import { useEffect, useState } from 'react';

interface PageAvatarProps {
  name: string;
  pictureUrl?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const SIZE_CLASSES: Record<NonNullable<PageAvatarProps['size']>, string> = {
  sm: 'w-7 h-7 text-[10px]',
  md: 'w-9 h-9 text-xs',
  lg: 'w-11 h-11 text-sm',
};

function getInitials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return 'P';
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
  return `${words[0][0]}${words[1][0]}`.toUpperCase();
}

/**
 * Renders a cached Facebook Page profile picture stored during Sync (0 Meta API calls per render).
 * Falls back smoothly to monogram initials if not yet synced or if the CDN URL expires.
 */
export function PageAvatar({
  name,
  pictureUrl,
  size = 'md',
  className = '',
}: PageAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const src =
    typeof pictureUrl === 'string' && pictureUrl.startsWith('https://')
      ? pictureUrl
      : '';

  useEffect(() => {
    setImgFailed(false);
  }, [src]);

  const showImg = Boolean(src && !imgFailed);

  return (
    <span
      className={`${SIZE_CLASSES[size]} rounded-full overflow-hidden shrink-0 border border-[#E2E8F0] bg-[#EEF3F8] text-[#1E40AF] font-semibold inline-flex items-center justify-center select-none ${className}`}
      aria-hidden="true"
    >
      {showImg ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="w-full h-full object-cover"
        />
      ) : (
        <span>{getInitials(name)}</span>
      )}
    </span>
  );
}
