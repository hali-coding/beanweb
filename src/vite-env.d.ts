/// <reference types="vite/client" />

// `moduleDetection: force` makes this file a module, so a bare `declare const`
// would be local to it; the global has to be declared as one.
declare global {
  /** ISO-8601 time the bundle was built; `define` in vite.config.ts. */
  const __BUILD_TIME__: string
  /** Whether this build has BeanContainer; `WITH_BEANCONTAINER` in vite.config.ts. */
  const __BEANCONTAINER__: boolean
}

export {}
