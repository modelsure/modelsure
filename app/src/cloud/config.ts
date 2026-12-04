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
