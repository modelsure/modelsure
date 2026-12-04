/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** `http` selects HttpDataSource (modelsure serve) when the page carries no server config; anything else uses fixtures. */
  readonly VITE_DATA?: string;
  /** `0` hides the demo strip. */
  readonly VITE_DEMO?: string;
}
interface ImportMeta {
  readonly env: ImportMetaEnv;
}
