// Runs scripts/check-plain.mjs (docs/12 §10.3) as part of `pnpm test`.
import { describe, expect, it } from 'vitest';
import { findWords, scanAll } from '../../../scripts/check-plain.mjs';

/** Files package C owns (docs/12 §10.1): reported, not failed here. */
const C_OWNED = [/^app\/src\/routes\.tsx$/, /^app\/src\/data\//, /^app\/src\/demo\//, /^app\/src\/cloud\//, /^app\/src\/screens\/(home|onboarding|account)\//,
  /^app\/src\/components\/(AppShell|Nav|OrgSwitcher|AccountMenu|OnboardingShell)\.tsx$/, /^app\/src\/components\/charts\//,
  /^app\/src\/screens\/settings\/(OrganisationSection|BillingSection)\.tsx$/];

describe('check-plain', () => {
  it('finds whole words only', () => {
    expect(findWords('Each cell shows a verdict', false)).toEqual(['verdict', 'cell']);
    expect(findWords('cell-state matrix-cell', false)).toEqual([]);
    expect(findWords('ranges at 98.1% level', true)).toEqual(['\\d+(\\.\\d+)?% (interval|level)']);
    expect(findWords('ranges at 98.1% level', false)).toEqual([]);
  });
  it('the app screens have no retired word, and method words only behind Show the numbers or in Detailed', () => {
    const hits = scanAll().filter((h) => !C_OWNED.some((re) => re.test(h.file.replace(/\\/g, '/'))));
    expect(hits.map((h) => `${h.file}:${h.line} [${h.words.join(', ')}] ${h.text}`)).toEqual([]);
  });
});
