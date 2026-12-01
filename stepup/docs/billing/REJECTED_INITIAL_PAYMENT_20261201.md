# Rejected initial payment — 2026-12-01

Read-only checks against production Rebill confirmed the three reported payments exist (HTTP 200), with status rejected, statusDetail bank_rejected and amount 25900 ARS. Their provisional subscription identifiers return HTTP 404. The monthly payment link points to the configured active monthly plan with trialPeriodDays=15.

The adapter previously fetched the subscription before normalizing every payment. A missing provisional subscription converted an existing rejected payment into a provider rejection, which the processor mislabeled unknown_reference. Rejected payments are now normalized even when that subscription lookup fails with a non-retryable provider rejection. Network and authentication errors still propagate. An approval with an incomplete subscription is retried rather than permanently discarded or activated early.

This change fixes TeacherFlow reconciliation. It does not override the issuer decline, change prices, create subscriptions or retry a charge. Rebill records the rejected attempts at the full plan amount despite the plan trial setting; the acquirer authorization amount is not proven by that record alone.
