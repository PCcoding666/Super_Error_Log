/**
 * One multi-page submission (paper + answer-sheet photos) stays within this many pages (#372).
 * Dependency-free on purpose: the browser tray imports it directly, and every server check
 * (hint validation, set SQL, combined locate, replay manifests) shares the same number.
 */
export const MAX_SET_PAGES = 15;
