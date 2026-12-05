import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getAssetUrl } from '../storage/assetUrls';
import { TokenBadge } from './TokenBadge';

// Renders an asset blob by its blobKey (image types).
export function AssetImage({
  blobKey,
  className,
  alt = '',
}: {
  blobKey?: string | null;
  className?: string;
  alt?: string;
}) {
  const url = useAssetUrl(blobKey);
  if (!url) {
    return (
      <div className={`bg-panel2 flex items-center justify-center text-gray-600 text-xs ${className}`}>
        нет
      </div>
    );
  }
  return <img src={url} className={className} alt={alt} />;
}

export function useAssetUrl(blobKey?: string | null): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    if (!blobKey) {
      setUrl(null);
      return;
    }
    getAssetUrl(blobKey).then((u) => alive && setUrl(u));
    return () => {
      alive = false;
    };
  }, [blobKey]);
  return url;
}

let modalSeq = 0;
const modalStack: number[] = [];

export function Modal({
  open,
  onClose,
  title,
  children,
  wide,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  // Escape закрывает только ВЕРХНЕЕ окно. Раньше его ловили все открытые разом:
  // открыл розетку из студии, нажал Escape — закрылась и студия.
  // onClose часто новая функция на каждой отрисовке — держим в ref, иначе окно
  // переподписывалось бы и «всплывало» наверх стека.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const id = ++modalSeq;
    modalStack.push(id);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && modalStack[modalStack.length - 1] === id) closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const at = modalStack.indexOf(id);
      if (at >= 0) modalStack.splice(at, 1);
    };
  }, [open]);
  if (!open) return null;
  // Портал в document.body: панель верхняя имеет backdrop-blur, а backdrop-filter
  // создаёт containing block для position:fixed — без портала модалки якорятся к
  // тонкой шапке и обрезаются (см. правку «модальные окна ускакивают вверх»).
  return createPortal(
    <div
      className="fixed inset-0 z-50 bg-[rgba(6,5,12,0.72)] backdrop-blur-sm flex items-start sm:items-center justify-center p-4 overflow-y-auto"
      onClick={onClose}
    >
      <div
        className={`glass-panel p-4 sm:p-5 w-full my-auto ${wide ? 'max-w-3xl' : 'max-w-lg'} max-h-[90vh] overflow-y-auto scrollbar-thin`}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <h3 className="font-brand font-extrabold text-lg text-[#f5f2fc]">{title}</h3>
          <button
            className="w-8 h-8 rounded-[10px] flex items-center justify-center text-[#d6cdf0] bg-white/[0.04] border border-[rgba(180,150,255,0.22)] hover:bg-[rgba(160,110,255,0.16)] hover:border-[rgba(190,150,255,0.5)] transition-colors"
            onClick={onClose}
          >
            ✕
          </button>
        </div>
        {children}
      </div>
    </div>,
    document.body
  );
}

export function Field({
  label,
  children,
  hint,
  className,
  tokens,
}: {
  label: string;
  children: ReactNode;
  hint?: string;
  className?: string;
  /** Текст поля — у заголовка покажется, сколько он весит в токенах. */
  tokens?: string | string[];
}) {
  return (
    <div className={`mb-3 ${className ?? ''}`}>
      {tokens !== undefined ? (
        <div className="flex items-baseline justify-between gap-2">
          <label className="label">{label}</label>
          <TokenBadge text={tokens} />
        </div>
      ) : (
        <label className="label">{label}</label>
      )}
      {children}
      {hint && <p className="text-xs text-gray-500 mt-1">{hint}</p>}
    </div>
  );
}
