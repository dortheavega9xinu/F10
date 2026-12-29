import { useEffect, useState } from 'react';

interface PageAvatarProps {
  name: string;
  fbPageId?: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}

const NUMERIC_ID_RE = /^\d{5,32}$/;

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

export function PageAvatar({
  name,
  fbPageId,
  size = 'md',
  className = '',
}: PageAvatarProps) {
  const [imgFailed, setImgFailed] = useState(false);
  const validId = fbPageId && NUMERIC_ID_RE.test(fbPageId.trim()) ? fbPageId.trim() : '';
  const src = validId
    ? `https://graph.facebook.com/v21.0/${encodeURIComponent(validId)}/picture?type=normal`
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
