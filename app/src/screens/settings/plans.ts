// ModelSure Cloud plans (docs/13 §1.4, §9 row 3). Every number shown in Settings → Usage and billing comes from here.
import type { PlanTier } from '@fixtures/types';

export interface Plan {
  id: PlanTier; name: string; price: string;
  workloads: number | null; members: number | null; outsideReviewers: number | null; retentionDays: number | null;
  features: string[];
}

export const PLANS: Plan[] = [
  { id: 'free', name: 'Free', price: '$0, no card', workloads: 3, members: 1, outsideReviewers: 2, retentionDays: 14,
    features: ['Your own provider keys', 'Optional $5 trial credit'] },
  { id: 'team', name: 'Team', price: '$299 a month', workloads: 15, members: 5, outsideReviewers: null, retentionDays: 30,
    features: ['Slack and GitHub alerts', 'US or EU region'] },
  { id: 'enterprise', name: 'Enterprise', price: 'Yearly, custom', workloads: null, members: null, outsideReviewers: null, retentionDays: null,
    features: ['Single sign-on', 'Activity export', 'Redaction', 'In-VPC worker', 'Billing through your cloud marketplace'] },
];

export const planById = (id: PlanTier | null | undefined): Plan => PLANS.find((p) => p.id === id) ?? PLANS[0]!;

/** Default and limits for how long requests kept in full are stored outside frozen benchmarks. */
export const RETENTION = { defaultDays: 14, minDays: 0, maxDays: 90 } as const;
