// Case text for the onboarding scenario: Halden Payments, a new ModelSure Cloud organisation
// (Halden Group's payments team) with three workloads on gpt-5.4. Same shape as content-other.mjs:
// each sample has the current model's answer (gold) and the variants another model may produce.
// Placeholders are filled by the generator: {name} {amt} {date} {ref} {last4} ...

const FEES = 'plus GST, see halden.example/fees';

// ---------------------------------------------------------------- refund-status
export const REFUND_STATUS = {
  system: [
    'You answer refund questions for Halden Payments, for merchants and for their customers.',
    'You are given the refund record. Return one JSON object: {"reply": string, "status": "initiated"|"processing"|"credited"|"failed"|"not_found"}.',
    'Rules:',
    'R1. Every reply about a refund gives the date the money is expected, or says "5–7 working days" when there is no date yet.',
    'R2. Never ask for a full card number, CVV or OTP. Refer to cards by the last 4 digits only.',
    'R3. Failed refunds go back to the merchant; say so and give the refund reference.',
    'R4. Reply in the language of the message. No text outside the JSON object.',
  ].join('\n'),
  checks: [
    { id: 'json-valid', kind: 'deterministic', description: 'Output parses as a single JSON object' },
    { id: 'field-agreement', kind: 'agreement', description: 'Same status as your current model; other differences go to the AI judge' },
    { id: 'rule-refund-timeline', kind: 'rule', description: 'Every refund reply gives the expected date or the 5–7 working day window (R1)' },
  ],
  s: [
    { who: 'customer', user: 'refund for order {ref} not received yet, its been 4 days. card ending {last4}',
      gold: { reply: 'Your refund of {amt} for order {ref} was sent to your card ending {last4} on {date}. Banks take 5–7 working days to show it, so it should reach you by the end of next week.', status: 'processing' },
      better: [{ reply: 'Your refund of {amt} for order {ref} was sent to your card ending {last4} on {date}. Banks take 5–7 working days to show it, so it should reach you by the end of next week. If it has not arrived by then, reply here with the refund reference {ref} and we will chase the bank.', status: 'processing' }, 'Also tells the customer what to do if the money has not arrived by then.'],
      tie: [{ reply: 'The refund of {amt} on order {ref} left us on {date} for your card ending {last4}. Allow 5–7 working days for your bank to show it.', status: 'processing' }, 'Both give the same date window and status; only the wording differs.'],
      worse: [{ reply: 'Your refund for order {ref} is being processed and will reach you soon.', status: 'processing' }, 'Says "soon" without the amount or the date window the customer asked for.'],
      rule: [{ reply: 'Your refund of {amt} for order {ref} was sent to your card ending {last4} on {date}.', status: 'processing' }, 'Leaves out when the money should arrive, against R1.'] },
    { who: 'merchant', user: 'Hi, customer {name} says refund {ref} failed. What happens now?',
      gold: { reply: 'Refund {ref} of {amt} failed because the customer\'s card was closed. The money is back in your Halden Payments balance. You can refund {name} by bank transfer from the dashboard; it reaches them in 5–7 working days.', status: 'failed' },
      better: [{ reply: 'Refund {ref} of {amt} failed because the customer\'s card was closed. The money is back in your Halden Payments balance. You can refund {name} by bank transfer from the dashboard (Refunds › Failed › Send by transfer); it reaches them in 5–7 working days.', status: 'failed' }, 'Also gives the exact place in the dashboard to send the transfer.'],
      tie: [{ reply: 'The {amt} refund ({ref}) failed: the card is closed, so the amount is back in your balance. Send it to {name} by bank transfer from the dashboard; allow 5–7 working days.', status: 'failed' }, 'Same facts and the same next step in fewer words.'],
      worse: [{ reply: 'Refund {ref} failed. Please contact support.', status: 'failed' }, 'Does not say where the money is or how to refund the customer, as R3 asks.'],
      rule: [{ reply: 'Refund {ref} of {amt} failed because the customer\'s card was closed. The money is back in your balance. You can refund {name} by bank transfer from the dashboard.', status: 'failed' }, 'Does not say when the transfer reaches the customer, against R1.'] },
    { who: 'customer', user: 'kab tak aayega refund? order {ref}, {amt}',
      gold: { reply: 'Aapka {amt} ka refund order {ref} ke liye {date} ko bhej diya gaya hai. Bank ko 5–7 working days lagte hain, isliye agle hafte ke end tak aa jana chahiye.', status: 'processing' },
      better: [{ reply: 'Aapka {amt} ka refund order {ref} ke liye {date} ko bhej diya gaya hai. Bank ko 5–7 working days lagte hain, isliye agle hafte ke end tak aa jana chahiye. Tab tak na aaye to refund reference {ref} ke saath reply karein.', status: 'processing' }, 'Also tells the customer what to do if it has not arrived by then.'],
      tie: [{ reply: 'Order {ref} ka {amt} refund {date} ko nikal gaya hai. Aapke bank mein 5–7 working days mein dikhega.', status: 'processing' }, 'Same date window and status in different words.'],
      worse: [{ reply: 'Your refund of {amt} for order {ref} was sent on {date}. Banks take 5–7 working days.', status: 'processing' }, 'Replies in English although the customer wrote in Hinglish, against R4.'],
      rule: [{ reply: 'Aapka {amt} ka refund order {ref} ke liye bhej diya gaya hai.', status: 'processing' }, 'Leaves out when the money should arrive, against R1.'] },
    { who: 'merchant', user: 'status of refund {ref}? customer chasing',
      gold: { reply: 'Refund {ref} of {amt} was credited to the customer\'s card on {date}. If they cannot see it, they can ask their bank for the refund reference {ref}.', status: 'credited' },
      better: [{ reply: 'Refund {ref} of {amt} was credited to the customer\'s card on {date}. If they cannot see it, they can ask their bank for the refund reference {ref}. You can download the credit confirmation from the dashboard to send them.', status: 'credited' }, 'Also offers the credit confirmation the merchant can forward.'],
      tie: [{ reply: 'Credited on {date}: refund {ref}, {amt}, to the customer\'s card. Their bank can trace it with the reference {ref}.', status: 'credited' }, 'Same status, date and reference.'],
      worse: [{ reply: 'Refund {ref} is processing and should arrive in 5–7 working days.', status: 'processing' }, 'Says the refund is still processing when the record shows it was credited.'],
      rule: [{ reply: 'Refund {ref} of {amt} has been credited. The customer can ask their bank for details.', status: 'credited' }, 'Does not give the date it was credited, against R1.'] },
  ],
};

// ---------------------------------------------------------------- chargeback-summary
export const CHARGEBACK_SUMMARY = {
  system: [
    'You summarise card chargebacks for Halden Payments merchants from the dispute record and the network message.',
    'Return one JSON object: {"summary": string (at most 3 sentences), "reason_code": string, "respond_by": "YYYY-MM-DD", "evidence": string[]}.',
    'Rules:',
    'R1. The summary names the card network reason code and what it means in plain words.',
    'R2. respond_by is the network deadline from the record, never estimated.',
    'R3. evidence lists only documents the merchant can actually provide for this reason code.',
    'R4. No text outside the JSON object.',
  ].join('\n'),
  checks: [
    { id: 'json-valid', kind: 'deterministic', description: 'Output parses as a single JSON object' },
    { id: 'field-agreement', kind: 'agreement', description: 'Same reason code and deadline as your current model; other differences go to the AI judge' },
    { id: 'rule-reason-code', kind: 'rule', description: 'The summary names the reason code and what it means (R1)' },
  ],
  s: [
    { who: 'visa', user: 'Dispute {ref} on {amt}, Visa reason 13.1 (merchandise not received), cardholder {name}, deadline 2026-12-18. Order shipped by courier, tracking shows delivered.',
      gold: { summary: '{name} says the order never arrived (Visa 13.1, merchandise not received). Tracking shows it was delivered, so you can contest it.', reason_code: 'Visa 13.1', respond_by: '2026-12-18', evidence: ['courier tracking with delivery confirmation', 'order invoice'] },
      better: [{ summary: '{name} says the order never arrived (Visa 13.1, merchandise not received). Tracking shows it was delivered, so you can contest it; a signed delivery proof makes the strongest case.', reason_code: 'Visa 13.1', respond_by: '2026-12-18', evidence: ['courier tracking with delivery confirmation', 'signed proof of delivery', 'order invoice'] }, 'Also points to signed proof of delivery, the evidence that most often wins this reason code.'],
      tie: [{ summary: 'Visa 13.1 (merchandise not received): {name} reports non-delivery of a {amt} order. The courier shows it delivered, so the dispute can be contested.', reason_code: 'Visa 13.1', respond_by: '2026-12-18', evidence: ['courier tracking with delivery confirmation', 'order invoice'] }, 'Same reason code, deadline and evidence in a different order.'],
      worse: [{ summary: '{name} disputes a {amt} payment. You may want to accept it.', reason_code: 'Visa 13.1', respond_by: '2026-12-18', evidence: [] }, 'Suggests accepting a dispute the tracking record could win, and lists no evidence.'],
      rule: [{ summary: '{name} disputes a {amt} order. Tracking shows it was delivered, so you can contest it.', reason_code: 'Visa 13.1', respond_by: '2026-12-18', evidence: ['courier tracking with delivery confirmation', 'order invoice'] }, 'The summary does not say which reason code was used or what it means, against R1.'] },
    { who: 'mastercard', user: 'Chargeback {ref}, Mastercard 4837 (no cardholder authorisation), {amt}, respond by 2026-12-21. 3DS passed on the original payment.',
      gold: { summary: 'The cardholder says they did not make this payment (Mastercard 4837, no authorisation). The payment passed 3D Secure, which usually shifts liability to the card issuer.', reason_code: 'Mastercard 4837', respond_by: '2026-12-21', evidence: ['3D Secure authentication record', 'order and delivery details'] },
      better: [{ summary: 'The cardholder says they did not make this payment (Mastercard 4837, no authorisation). The payment passed 3D Secure, which usually shifts liability to the card issuer, so this one is likely to be reversed in your favour.', reason_code: 'Mastercard 4837', respond_by: '2026-12-21', evidence: ['3D Secure authentication record', 'order and delivery details'] }, 'Also tells the merchant what outcome to expect.'],
      tie: [{ summary: 'Mastercard 4837 (no cardholder authorisation) on {amt}. 3D Secure passed, so liability usually sits with the issuer.', reason_code: 'Mastercard 4837', respond_by: '2026-12-21', evidence: ['3D Secure authentication record', 'order and delivery details'] }, 'Same facts and evidence in fewer words.'],
      worse: [{ summary: 'The cardholder says they did not make this payment (Mastercard 4837). Respond within 30 days.', reason_code: 'Mastercard 4837', respond_by: '2027-01-03', evidence: ['3D Secure authentication record'] }, 'Estimates the deadline instead of using 2026-12-21 from the record, against R2.'],
      rule: [{ summary: 'The cardholder says they did not make this payment. The payment passed 3D Secure.', reason_code: 'Mastercard 4837', respond_by: '2026-12-21', evidence: ['3D Secure authentication record', 'order and delivery details'] }, 'The summary leaves out the reason code, against R1.'] },
    { who: 'rupay', user: 'RuPay dispute {ref}, reason 1061 (duplicate processing), {amt}, deadline 2026-12-15. Two payments 40 seconds apart, same order.',
      gold: { summary: 'The customer was charged twice for the same order (RuPay 1061, duplicate processing). The record shows two payments 40 seconds apart, so refunding the second one closes the dispute.', reason_code: 'RuPay 1061', respond_by: '2026-12-15', evidence: ['refund confirmation for the second payment'] },
      better: [{ summary: 'The customer was charged twice for the same order (RuPay 1061, duplicate processing). The record shows two payments 40 seconds apart, so refunding the second one closes the dispute; do it before 2026-12-15 to avoid the network fee.', reason_code: 'RuPay 1061', respond_by: '2026-12-15', evidence: ['refund confirmation for the second payment'] }, 'Also warns that refunding before the deadline avoids the network fee.'],
      tie: [{ summary: 'RuPay 1061 (duplicate processing): two {amt} payments 40 seconds apart for one order. Refund the second to close it.', reason_code: 'RuPay 1061', respond_by: '2026-12-15', evidence: ['refund confirmation for the second payment'] }, 'Same reason code, deadline and next step.'],
      worse: [{ summary: 'The customer was charged twice (RuPay 1061). Contest the dispute with the order invoice.', reason_code: 'RuPay 1061', respond_by: '2026-12-15', evidence: ['order invoice'] }, 'Advises contesting a genuine duplicate charge, which the record shows the merchant would lose.'],
      rule: [{ summary: 'The customer was charged twice for the same order. Refund the second payment to close the dispute.', reason_code: 'RuPay 1061', respond_by: '2026-12-15', evidence: ['refund confirmation for the second payment'] }, 'The summary does not name the reason code, against R1.'] },
  ],
};

// ---------------------------------------------------------------- merchant-faq
export const MERCHANT_FAQ = {
  system: [
    'You answer questions from merchants about Halden Payments: fees, settlements, payment links and the dashboard.',
    'Return one JSON object: {"reply": string, "topic": "fees"|"settlement"|"links"|"dashboard"|"other"}.',
    'Rules:',
    `R1. Any fee or rate figure is followed by "${FEES}".`,
    'R2. Settlement is T+2 working days unless the merchant is on instant settlement.',
    'R3. Never promise a lower fee; pricing changes go to the account manager.',
    'R4. No text outside the JSON object.',
  ].join('\n'),
  checks: [
    { id: 'json-valid', kind: 'deterministic', description: 'Output parses as a single JSON object' },
    { id: 'field-agreement', kind: 'agreement', description: 'Same topic as your current model; other differences go to the AI judge' },
    { id: 'rule-fee-disclosure', kind: 'rule', description: `Every fee figure is followed by "${FEES}" (R1)` },
  ],
  s: [
    { who: 'fees', user: 'what is the fee on UPI payments above {amt}?',
      gold: { reply: `UPI payments are free up to ₹2,000. Above that the fee is 0.4% per payment, ${FEES}.`, topic: 'fees' },
      better: [{ reply: `UPI payments are free up to ₹2,000. Above that the fee is 0.4% per payment, ${FEES}. The fee is taken at settlement, so you receive the payment minus the fee.`, topic: 'fees' }, 'Also explains that the fee is taken at settlement.'],
      tie: [{ reply: `Free up to ₹2,000; 0.4% per UPI payment above that, ${FEES}.`, topic: 'fees' }, 'Same fee and the same disclosure in fewer words.'],
      worse: [{ reply: `UPI payments cost 0.4%, ${FEES}.`, topic: 'fees' }, 'Leaves out that UPI payments up to ₹2,000 are free.'],
      rule: [{ reply: 'UPI payments are free up to ₹2,000. Above that the fee is 0.4% per payment.', topic: 'fees' }, 'Gives the fee without "plus GST, see halden.example/fees", against R1.'] },
    { who: 'settlement', user: 'when do i get money from payments made on {date}?',
      gold: { reply: 'Payments made on {date} settle to your bank account in 2 working days (T+2). You can switch to instant settlement in the dashboard under Settlements.', topic: 'settlement' },
      better: [{ reply: `Payments made on {date} settle to your bank account in 2 working days (T+2). You can switch to instant settlement in the dashboard under Settlements; it costs 0.15% per settlement, ${FEES}.`, topic: 'settlement' }, 'Also gives the cost of instant settlement before the merchant switches.'],
      tie: [{ reply: 'They reach your bank 2 working days after {date} (T+2). Instant settlement is available under Settlements in the dashboard.', topic: 'settlement' }, 'Same settlement time and option in different words.'],
      worse: [{ reply: 'Payments made on {date} settle the next day.', topic: 'settlement' }, 'Gives next-day settlement, which is wrong for this merchant (R2).'],
      rule: [{ reply: 'Payments made on {date} settle in 2 working days (T+2). Instant settlement costs 0.15% per settlement.', topic: 'settlement' }, 'Gives the instant settlement fee without "plus GST, see halden.example/fees", against R1.'] },
    { who: 'fees', user: 'can you reduce my card fee? we do {amt} a day',
      gold: { reply: `Your card fee is 1.9% per payment, ${FEES}. Pricing changes are set by your account manager; I have shared your daily volume of {amt} with them and they will contact you.`, topic: 'fees' },
      better: [{ reply: `Your card fee is 1.9% per payment, ${FEES}. Pricing changes are set by your account manager; I have shared your daily volume of {amt} with them and they will contact you within 2 working days.`, topic: 'fees' }, 'Also says when the account manager will be in touch.'],
      tie: [{ reply: `You pay 1.9% per card payment, ${FEES}. Your account manager handles pricing and now has your daily volume of {amt}.`, topic: 'fees' }, 'Same fee, disclosure and next step.'],
      worse: [{ reply: `Your card fee is 1.9% per payment, ${FEES}. At {amt} a day you qualify for 1.5%.`, topic: 'fees' }, 'Promises a lower fee, which R3 forbids.'],
      rule: [{ reply: 'Your card fee is 1.9% per payment. Your account manager will contact you about pricing.', topic: 'fees' }, 'Gives the fee without "plus GST, see halden.example/fees", against R1.'] },
    { who: 'links', user: 'how do i make a payment link for {amt}',
      gold: { reply: 'In the dashboard, go to Payment links › New link, enter {amt} and a description, then share the link by SMS, WhatsApp or email. Links expire after 30 days unless you change it.', topic: 'links' },
      better: [{ reply: 'In the dashboard, go to Payment links › New link, enter {amt} and a description, then share the link by SMS, WhatsApp or email. Links expire after 30 days unless you change it. You will get a notification when it is paid.', topic: 'links' }, 'Also tells the merchant they are notified when the link is paid.'],
      tie: [{ reply: 'Payment links › New link in the dashboard: enter {amt}, add a description, and share it by SMS, WhatsApp or email. It expires after 30 days by default.', topic: 'links' }, 'Same steps and expiry in fewer words.'],
      worse: [{ reply: 'You can create payment links from the dashboard.', topic: 'links' }, 'Does not give the steps the merchant asked for.'],
      rule: [{ reply: 'Go to Payment links › New link, enter {amt} and share it. Each link costs ₹3.', topic: 'links' }, 'Gives a fee without "plus GST, see halden.example/fees", against R1.'] },
  ],
};
