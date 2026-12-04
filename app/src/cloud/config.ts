// ModelSure Cloud stub configuration (docs/12 §5). Front-end only in this build: no auth, no billing, no network.
// Founder: the Terms and Privacy targets are [to decide] (docs/12 §5 /signup row).

/** The public site, for the Terms and Privacy links. */
export const SITE_URL = 'https://modelsure.dev';
export const TERMS_HREF = `${SITE_URL}/terms/`;
export const PRIVACY_HREF = `${SITE_URL}/privacy/`;

/** Sign-in methods shown on /signup and /login (docs/12 §11 Q2: email only, or GitHub and Google as well). */
export const SIGN_IN_METHODS = { github: true, google: true } as const;

/** Seconds before "Resend" is offered on /check-email. */
export const RESEND_AFTER_S = 60;

/** Minutes the sign-in link is valid for. */
export const LINK_EXPIRES_MIN = 15;

/** Minutes without a request before Connect shows the fix. */
export const NO_REQUESTS_HINT_MIN = 10;

/** The two Cloud cells, both on Google Cloud. An organisation's data stays in the one it was created in. */
export const REGIONS = {
  us: { name: 'US', city: 'Northern Virginia', id: 'us-east4', ingest: 'https://ingest.us.modelsure.dev' },
  eu: { name: 'EU', city: 'Frankfurt', id: 'europe-west3', ingest: 'https://ingest.eu.modelsure.dev' },
} as const;
export type RegionKey = keyof typeof REGIONS;

/** `us` or `us-east4` → the US cell; anything else → null. */
export function regionOf(region: string | null | undefined): (typeof REGIONS)[RegionKey] | null {
  return Object.entries(REGIONS).find(([k, r]) => region === k || region === r.id)?.[1] ?? null;
}

/** `US (Northern Virginia, us-east4)`; an unknown region reads as given. */
export function regionLabel(region: string): string {
  const r = regionOf(region);
  return r ? `${r.name} (${r.city}, ${r.id})` : region;
}
