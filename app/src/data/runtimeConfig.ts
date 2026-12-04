// What the server that sent this page says about itself. `modelsure serve` puts
// <script id="modelsure-config" type="application/json">{"data":"http","capabilities":{…}}</script>
// into index.html; `modelsure demo` puts {"data":"fixture"}. A dev server or a static host sends no tag,
// and then the build-time VITE_DATA setting decides (fixtures unless it says "http").
import type { Capabilities } from './DataSource';

export interface RuntimeConfig { data: 'fixture' | 'http'; capabilities: Capabilities | null }

let cached: RuntimeConfig | null = null;

export function parseRuntimeConfig(text: string | null | undefined, fallback: RuntimeConfig['data']): RuntimeConfig {
  if (text) {
    try {
      const raw = JSON.parse(text) as { data?: unknown; capabilities?: unknown };
      const data = raw.data === 'http' || raw.data === 'fixture' ? raw.data : fallback;
      const caps = raw.capabilities && typeof raw.capabilities === 'object' ? (raw.capabilities as Capabilities) : null;
      return { data, capabilities: caps };
    } catch {
      // A broken tag is treated as no tag.
    }
  }
  return { data: fallback, capabilities: null };
}

export function runtimeConfig(): RuntimeConfig {
  if (cached) return cached;
  const fallback = import.meta.env.VITE_DATA === 'http' ? 'http' : 'fixture';
  const tag = typeof document === 'undefined' ? null : document.getElementById('modelsure-config');
  cached = parseRuntimeConfig(tag?.textContent, fallback);
  return cached;
}

/** True when the app talks to a real `modelsure serve`, not the bundled demo scenarios. */
export const isLive = (): boolean => runtimeConfig().data === 'http';
