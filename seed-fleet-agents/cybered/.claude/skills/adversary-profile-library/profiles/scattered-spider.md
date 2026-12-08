# Profile: Scattered Spider (UNC3944 / Octo Tempest / Muddled Libra), ATT&CK G1015

Class: financially motivated, human-process-centric intruder. Not a malware shop: it attacks the
people and recovery workflows around identity (help desk, MFA reset, SIM/phone number, SSO).
Confidence in this profile: HIGH for the TTP set (CISA/FBI AA23-320A, updated July 2025), MEDIUM for
current tempo and naming (vendor clusters overlap; vishing is now used by a wider e-crime ecosystem,
so a help-desk call alone is not attribution).

## Why it is in our library
Our crown jewels sit behind identity: the superadmin plane, tenant admin accounts, magic-link/TOTP
login and the fleet's own agent/owner channels. This actor shows how those get taken without any
exploit: by getting a human or a recovery flow to hand over the factor.

## TTPs (ATT&CK) and how they map to us

| Phase | Technique | What it looks like | CleanCore-type landing point |
|---|---|---|---|
| Recon | T1589.001, T1591.004 | LinkedIn/OSINT to find staff, roles, help-desk wording | staff names, support addresses, tenant-admin names on public pages |
| Resource dev | T1583.001, T1585.001 | look-alike SSO/help-desk domains, fake personas | domain look-alikes of our login and support domains |
| Initial access | T1566.004, T1598.004 (voice) | call support impersonating a user or staff, ask for reset | support flow that can reset a tenant admin's password/TOTP |
| Initial access | T1621 | MFA push bombing until approval | any push/approve factor, magic-link request spam |
| Initial access | T1451 (mobile), T1660 | SIM swap or smishing to take SMS OTP | any SMS/phone-number recovery path |
| Persistence | T1556.006, T1098.005 | enrol attacker's own MFA device right after reset | TOTP/device re-enrolment without waiting period |
| Persistence | T1136.003, T1098.003 | new admin account, role grant | tenant-admin creation, superadmin role grants |
| Priv-esc / defense evasion | T1484.002, T1078.004 | rogue federated IdP or trust added to SSO | SSO/OIDC config editing by a tenant admin |
| Execution | T1219 | legit remote-access tools installed "for support" | support-assist sessions on staff laptops |
| Collection / exfil | T1213, T1530, T1567.002 | mass read of tickets/docs/storage, upload to cloud storage | bulk export endpoints, document stores |
| Impact | T1657, T1486 | extortion; encryption of virtualisation hosts | host/hypervisor of the fleet (WSL2 host is single point) |

## Kill chain against us (assume-breach start: attacker has a staff name and a phone)
`OSINT (staff, support wording) -> vishing support / MFA fatigue -> factor reset or re-enrol ->
tenant-admin login -> create second admin + API key -> bulk export -> extortion note`.
Choke points: (1) factor reset/re-enrol, (2) first privileged action after a reset, (3) bulk export.
Dwell-time estimate (reasoning, not measured): hours, not weeks. Detection must be minutes.

## Detections / tripwires (PROPOSED, none deployed; each needs its own card + gates)

- SS-D1 reset-then-privilege: a password/TOTP/device change for an account followed within 24 h by
  (a) login from an ASN/country not seen for that account in 30 days AND (b) a privileged action
  (admin create, API-key mint, export). Hook: auth event log + audit log join. FP guard: legit
  travel after reset is rare; require both (a) and (b). Containment: step-up re-verification,
  hold the export for human release (reversible, TTL).
- SS-D2 factor-fatigue counter: N >= 5 denied/timed-out second-factor or magic-link challenges for one
  account in 10 min, or magic-link requests for one address from > 3 distinct IPs in 10 min.
  Containment: lock challenges for that account for a cool-down, alert owner out of band.
- SS-D3 enrolment cooling-off tripwire: a new TOTP/device registered and used for a superadmin or
  tenant-admin login within 10 min of enrolment. Normal onboarding never does that.
- SS-D4 decoy help-desk persona: a never-used decoy admin email and a decoy "support-escalation"
  contact in public-facing text. Any inbound mail/login/reset request naming it is a confirmed
  recon hit (zero legit use). Containment: alert only, no auto-action on a human channel.
- SS-D5 look-alike domain watch: certificate-transparency/lookalike monitoring for our login and
  support domains. Output goes to the owner; no outward action by us (no hack-back).

## Gate questions to ask a card that touches identity
1. Can any person-operated recovery path (support, email, phone) reset a factor without an
   out-of-band check by a second person?
2. Is there a delay and a notification to the OLD factor before a new one becomes valid?
3. Is the first privileged action after a recovery rate-limited or held?
4. Are the detections above reachable from the audit log we really write (check the code, not the doc)?

## Out of scope for this file
No phone scripts, no pretext scripts, no phishing kit content, no tooling build steps. This is a
defensive profile for our own systems.
