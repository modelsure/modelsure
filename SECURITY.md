# Security policy

ModelSure handles copies of production model traffic, so we take security reports seriously.

## Reporting a vulnerability

Please do not open a public issue. Instead, either:

- use GitHub's private vulnerability reporting ("Report a vulnerability" on the repository's Security tab), or
- email [hello@modelsure.dev](mailto:hello@modelsure.dev) with "Security" in the subject.

Include what is affected, how to reproduce it, and the impact you expect. Please do not include real customer data. We will acknowledge your report within three working days, keep you informed while we fix it, and credit you when the fix is released unless you would rather we did not.

## Supported versions

ModelSure is in early alpha. Security fixes go into the latest release only.

| Version | Supported |
| --- | --- |
| 0.1.x (latest) | Yes |
| Older | No |

## What ModelSure does to protect traffic

- Ingest keys are stored only as hashes, are shown once when created, and can be revoked.
- Secrets and personal data are masked before a request is stored; only a small, capped share of prompts and answers is kept at all.
- The audit log is append-only: the database refuses edits and deletions.
- The server binds to `127.0.0.1` by default.
