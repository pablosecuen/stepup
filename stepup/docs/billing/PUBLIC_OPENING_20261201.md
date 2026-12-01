# Public opening — 2026-12-01

Production billing is public. BILLING_PILOT_OWNER_IDS is scoped only to preview; its presence there must not be copied back into production.
BILLING_ENABLED=true and BILLING_ENFORCEMENT_ENABLED=true. BILLING_GRANDFATHER_CUTOFF matches the existing database cutoff. billing_settings.write_gate_enabled=true.
The five existing grandfathered accounts retain access. A new account without a registered trial or approved payment is redirected from operational pages to /suscripcion-pendiente, while /facturacion and /facturacion/planes remain available.
Confirmation SMTP is enabled through Resend. A confirmation email was delivered to an owned QA alias and its eight-digit OTP was successfully verified against Supabase. No charge or card registration was performed.
The web now accepts current eight-digit OTPs and legacy six-digit OTPs; Supabase remains authoritative for verification. Auth email template copy is corrected in the repository, but its hosted update was blocked by automatic review because config push may overwrite unrelated remote settings. Do not claim the hosted template copy is updated.
