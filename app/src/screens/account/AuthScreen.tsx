// /signup and /login (docs/12 §5, docs/13 §1.4): GitHub, Google, or a sign-in link to a work email.
// On a Cloud server, GitHub and Google go to its /auth/<provider>/start and come back signed in; the email
// link is not built there yet, so the form is hidden. In the demo all three are stubs: no email is sent.
import { useId, useState, type FormEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useDataSource, useSession } from '../../data/context';
import { OnboardingShell } from '../../components/OnboardingShell';
import { Button } from '../../components/Button';
import { PRIVACY_HREF, SIGN_IN_METHODS, TERMS_HREF } from '../../cloud/config';
import { isLive, runtimeConfig, type SignInMethod } from '../../data/runtimeConfig';
import { toCheckEmail, toHome, toLogin, toSignup, toWelcome } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import css from './account.module.css';

export type AuthIntent = 'create' | 'log_in';
export interface CheckEmailState { email: string; intent: AuthIntent }

export function AuthScreen({ intent }: { intent: AuthIntent }) {
  const create = intent === 'create';
  useTitle(create ? 'Create your account' : 'Log in');
  const ds = useDataSource();
  const session = useSession();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const live = isLive();
  const offers = (m: SignInMethod) => (live ? (runtimeConfig().signIn ?? []).includes(m) : SIGN_IN_METHODS[m]);
  const [email, setEmail] = useState('');
  const [error, setError] = useState<string | null>(null);
  // Set by the server when a GitHub or Google sign-in comes back without signing in.
  const serverError = params.get('error');
  const [busy, setBusy] = useState(false);
  const hint = useId();

  if (session.data?.deployment.mode === 'self_hosted') {
    return (
      <OnboardingShell>
        <h1 className={css.h1}>No accounts on this install</h1>
        <p className={css.lede}>A self-hosted ModelSure has no sign-in. Whoever can reach it opens Home.</p>
        <p className={css.actions}><Button variant="primary" href={toHome()}>Open Home</Button></p>
      </OnboardingShell>
    );
  }

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await ds.requestSignIn({ email, intent });
      const state: CheckEmailState = { email: email.trim(), intent };
      navigate(toCheckEmail(), { state });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const oauth = (method: SignInMethod) => () => {
    if (!live) {
      navigate(create ? toWelcome('org') : toHome()); // Demo: signed in at once.
      return;
    }
    const q = new URLSearchParams({ intent });
    const next = params.get('next');
    if (next) q.set('next', next);
    window.location.assign(`/auth/${method}/start?${q.toString()}`);
  };

  return (
    <OnboardingShell stub={live ? undefined : 'sign-in'}>
      <h1 className={css.h1}>{create ? 'Create your ModelSure account' : 'Log in to ModelSure'}</h1>
      {create && <p className={css.lede}>Connect your traffic in a couple of minutes and see, per workload, whether you are on the right model.</p>}
      {serverError && <p className="field-hint" role="alert">{serverError}</p>}
      {(offers('github') || offers('google')) && (
        <div className={css.oauth}>
          {offers('github') && <Button variant="primary" size={40} onClick={oauth('github')}>Continue with GitHub</Button>}
          {offers('google') && <Button variant={offers('github') ? undefined : 'primary'} size={40} onClick={oauth('google')}>Continue with Google</Button>}
        </div>
      )}
      {!live && <form className={css.emailForm} onSubmit={submit} noValidate>
        <span className={css.or}>or use your work email</span>
        <label className="field">
          <span className="field-label">Work email</span>
          <input
            className="input" type="email" name="email" autoComplete="email" inputMode="email" placeholder="dev@company.com"
            value={email} onChange={(e) => setEmail(e.target.value)} aria-invalid={!!error} aria-describedby={error ? hint : undefined}
          />
          {error && <span className="field-hint" id={hint} role="alert">{error}</span>}
        </label>
        <Button variant={SIGN_IN_METHODS.github ? 'secondary' : 'primary'} type="submit" size={40} disabled={busy}>Email me a sign-in link</Button>
      </form>}
      <p className={css.switch}>
        {create ? <>Already have an account? <Link to={toLogin()}>Log in</Link></> : <>New to ModelSure? <Link to={toSignup()}>Create an account</Link></>}
      </p>
      {create && (
        <p className={css.legal}>
          By continuing you agree to the <a href={TERMS_HREF} target="_blank" rel="noreferrer">Terms</a> and
          the <a href={PRIVACY_HREF} target="_blank" rel="noreferrer">Privacy policy</a>.
        </p>
      )}
    </OnboardingShell>
  );
}
