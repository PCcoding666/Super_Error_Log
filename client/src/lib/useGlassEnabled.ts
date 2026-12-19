import { useEffect, useState } from 'react';

function supportsWebGL2(): boolean {
  if (typeof document === 'undefined') return false;
  try {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl2');
    if (!gl) return false;
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return true;
  } catch {
    return false;
  }
}

function readReducedOrHighContrast(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return (
    window.matchMedia('(prefers-reduced-transparency: reduce)').matches ||
    window.matchMedia('(prefers-contrast: more)').matches
  );
}

/**
 * Enable WebGL2 Liquid Glass only when WebGL2 is available and the user has not
 * requested reduced transparency or increased contrast.
 */
export function useGlassEnabled(): boolean {
  const [webgl2] = useState<boolean>(() => supportsWebGL2());
  const [blocked, setBlocked] = useState<boolean>(() => readReducedOrHighContrast());

  useEffect(() => {
    if (!webgl2 || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const reducedQuery = window.matchMedia('(prefers-reduced-transparency: reduce)');
    const contrastQuery = window.matchMedia('(prefers-contrast: more)');
    const sync = (): void => setBlocked(reducedQuery.matches || contrastQuery.matches);
    sync();
    reducedQuery.addEventListener('change', sync);
    contrastQuery.addEventListener('change', sync);
    return () => {
      reducedQuery.removeEventListener('change', sync);
      contrastQuery.removeEventListener('change', sync);
    };
  }, [webgl2]);

  return webgl2 && !blocked;
}
