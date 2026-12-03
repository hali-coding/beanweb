import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

// Registers every application before the first render.
import './apps'
import { registerInstalledPackages } from './lib/packages/install'

import App from './App'

/*
 * The desktop itself, shared by both editions. The desktop edition imports it
 * straight away (`main.tsx`); the Pro edition imports it only once it knows who
 * is signed in and has put their records where the stores will read them
 * (`pro/main.tsx`) -- every store reads its record the moment this module
 * graph is evaluated, so nothing in it may be imported any earlier.
 *
 * Installed packages join the registry alongside the built-ins, and before the
 * first render for the same reason: a window restored for a package has to be
 * able to resolve its app on the very first pass, or it paints as empty chrome.
 * The index this reads is synchronous; the packages' code is fetched later,
 * when a window actually opens.
 */
registerInstalledPackages()

const root = document.getElementById('root')
if (!root) throw new Error('#root is missing from index.html')

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
