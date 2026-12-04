// /check-email (docs/12 §5): "Check your email". The demo opens the link with a button; Resend after 60 s.
import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useDataSource } from '../../data/context';
import { OnboardingShell } from '../../components/OnboardingShell';
import { Button } from '../../components/Button';
import { LINK_EXPIRES_MIN, RESEND_AFTER_S } from '../../cloud/config';
import { toHome, toSignup, toWelcome } from '../../lib/href';
import { useTitle } from '../../lib/useTitle';
import type { CheckEmailState } from './AuthScreen';
import css from './account.module.css';

export function CheckEmailScreen() {
  useTitle('Check your email');
  const ds = useDataSource();
  const navigate = useNavigate();
  const state = useLocation().state as CheckEmailState | null;
  const [left, setLeft] = useState(RESEND_AFTER_S);
  const [resent, setResent] = useState<string | null>(null);

  useEffect(() => {
    if (left <= 0) return;
    const t = setTimeout(() => setLeft((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [left]);

  if (!state?.email) {
    return (
      <OnboardingShell stub="sign-in">
        <h1 className={css.h1}>Check your email</h1>
        <p className={css.lede}>Enter your email first, and we send you a sign-in link. <Link to={toSignup()}>Create an account</Link></p>
      </OnboardingShell>
    );
  }

  const resend = async () => {
    try {
      await ds.requestSignIn({ email: state.email, intent: state.intent });
      setResent(`Sent again to ${state.email}.`);
      setLeft(RESEND_AFTER_S);
    } catch (e) {
      setResent(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <OnboardingShell stub="sign-in">
      <h1 className={css.h1}>Check your email</h1>
      <p className={css.lede}>We sent a sign-in link to <strong className={css.email}>{state.email}</strong>. It expires in {LINK_EXPIRES_MIN} minutes.</p>
      <p className={css.actions}>
        <Button variant="primary" size={40} onClick={() => navigate(state.intent === 'create' ? toWelcome('org') : toHome())}>Open the link</Button>
      </p>
      <p className={css.resend} aria-live="polite">
        {left > 0
          ? <>No email? You can resend it in {left} s.</>
          : <>No email? Check spam, or <button type="button" className={css.linkButton} onClick={resend}>Resend</button>.</>}
        {resent && <> {resent}</>}
      </p>
    </OnboardingShell>
  );
}
