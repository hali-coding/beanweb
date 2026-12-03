/**
 * Which BeanWeb this build is: the single-user `desktop` that keeps everything
 * in this browser, or `pro`, where users sign in and their desktops live on a
 * central server. Chosen at build time by the Vite mode (`vite --mode pro`) --
 * the same switch `vite.config.ts` picks the entry file by, so the two cannot
 * disagree.
 *
 * For small UI branches only -- a menu item, a line of text. The two editions
 * have *separate entry files* (`main.tsx`, `pro/main.tsx`) so that nothing of
 * Pro's ends up in the desktop bundle; never choose a code path that imports
 * Pro modules with this flag.
 */
export type Edition = 'desktop' | 'pro'

export const EDITION: Edition = import.meta.env.MODE === 'pro' ? 'pro' : 'desktop'

export const isPro = EDITION === 'pro'
