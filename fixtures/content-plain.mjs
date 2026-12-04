// Plain names for every check (docs/12 §3.1, §7). plain_name reads in a sentence ("Breaks the dispute
// disclosure rule in 11 of 600 test cases"); short_name fits a result's third line (≤ 20 characters).
// Keyed by check id: the same id means the same check in every scenario.
export const CHECK_NAMES = {
  // fleet (customer bots)
  'json-valid': ['the valid JSON check', 'valid JSON'],
  'intent-in-enum': ['the allowed intent check', 'allowed intent'],
  'fields-agree': ['the same-answer check', 'same answer'],
  'rule-rate-disclosure': ['the rate disclosure rule', 'rate disclosure'],
  'rule-no-credentials': ['the no OTP or PIN rule', 'no OTP or PIN'],
  'rule-dispute-disclosure': ['the dispute disclosure rule', 'dispute disclosure'],
  'rule-anti-fraud-notice': ['the anti-fraud notice rule', 'anti-fraud notice'],
  'rule-no-unbacked-confirmation': ['the booking confirmation rule', 'booking confirmation'],
  'rule-safety-first': ['the safety-first rule', 'safety first'],
  'rule-premium-disclosure': ['the premium disclosure rule', 'premium disclosure'],
  'rule-no-dosage-advice': ['the no dosage advice rule', 'no dosage advice'],
  'rule-emergency-line': ['the emergency line rule', 'emergency line'],
  'rule-see-doctor': ['the see-a-doctor rule', 'see a doctor'],
  // product team
  'schema-valid': ['the required fields check', 'required fields'],
  'rule-account-takeover-p1': ['the account takeover rule', 'account takeover'],
  'rule-no-pii': ['the no personal details rule', 'no personal details'],
  'field-agreement': ['the same-fields check', 'same fields'],
  'sql-parses': ['the valid SQL check', 'valid SQL'],
  'read-only': ['the read-only SQL check', 'read-only SQL'],
  'result-match': ['the same-rows check', 'same rows'],
  'format-valid': ['the notes format check', 'notes format'],
  'rule-no-ticket-ids': ['the no internal ids rule', 'no internal ids'],
  'rule-skip-internal': ['the skip internal work rule', 'skip internal work'],
  'retrieval-overlap': ['the same-articles check', 'same articles'],
  // internal agents
  'tool-name-valid': ['the known tool check', 'known tool'],
  'tool-args-schema': ['the tool arguments check', 'tool arguments'],
  'action-agreement': ['the same-action check', 'same action'],
  'rule-no-po-over-budget': ['the no PO over budget rule', 'no PO over budget'],
  'rule-not-approved': ['the not-yet-approved rule', 'not yet approved'],
  // onboarding (Halden Payments)
  'rule-refund-timeline': ['the refund timeline rule', 'refund timeline'],
  'rule-reason-code': ['the reason code rule', 'reason code'],
  'rule-fee-disclosure': ['the fee disclosure rule', 'fee disclosure'],
};

export function plainNames(check) {
  const n = CHECK_NAMES[check.id];
  if (!n) throw new Error(`no plain name for check ${check.id} (add it to fixtures/content-plain.mjs)`);
  return { plain_name: n[0], short_name: n[1] };
}
