// The site's Vite build replaces this only for the visitor bundle. Library
// builds, SSR, tests and the hosted editor retain the full runtime.
declare const __MECHANICA_CLIENT_ONLY__: boolean
export const clientOnly = typeof __MECHANICA_CLIENT_ONLY__ !== 'undefined' && __MECHANICA_CLIENT_ONLY__
