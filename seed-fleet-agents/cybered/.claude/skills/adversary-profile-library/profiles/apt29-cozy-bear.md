# Profile: APT29 (Cozy Bear / Midnight Blizzard / NOBELIUM), ATT&CK G0016

Class: state espionage actor (publicly attributed to Russia's SVR by several governments), patient,
low-and-slow, strong operational security. Focus here is its cloud-identity tradecraft, not its
older implant families.
Confidence: HIGH for the cloud/identity TTPs (CISA/NCSC AA24-057A, Feb 2024; Microsoft's Jan 2024
disclosure of password spray against a legacy test tenant plus a legacy OAuth app with broad mailbox
rights). LOW-MEDIUM for 2026 sub-cluster naming (vendor/secondary reports only; mapping not confirmed).
Note: a 2026 web check found no new joint government advisory for this actor; treat 2026 items as vendor claims.

## Why it is in our library
We run a multi-tenant SaaS plus a fleet of agents with tokens, OAuth-style grants and service
accounts. The lesson of this actor: the forgotten account or app (dormant, test, service, legacy
integration) with broad rights and no second factor is the way in, and the persistence is a
legitimate-looking app grant, not malware.

## TTPs (ATT&CK) and mapping

| Phase | Technique | Pattern | CleanCore / fleet landing point |
|---|---|---|---|
| Initial access | T1110.003 | low-rate password spray through residential proxies | login endpoints, test/demo/staging accounts |
| Initial access | T1078.004, T1078 | dormant, test or service account without MFA | legacy tenants, seed/demo users, service tokens |
| Initial access | T1199, T1195.002 | trusted-relationship or vendor compromise | integrations, webhook partners, dependencies |
| Persistence | T1098.001, T1098.003, T1136.003 | add credentials/roles to an app or account | API keys, OAuth/app grants, role bindings |
| Persistence | T1098.005 | register own device | device/TOTP enrolment |
| Credential access | T1528, T1550.001, T1539 | steal or reuse access/refresh tokens, session cookies | session tokens, agent tokens, long-lived keys |
| Credential access | T1606.002 | forged SAML tokens when signing material is stolen | any signing key (session HMAC, JWT key) |
| Defense evasion | T1090.002/.003, T1070.008, T1036 | residential proxies, mailbox/log tampering | audit-log integrity, IP reputation blind spots |
| Collection | T1114.002, T1114.003, T1213 | read mailboxes of leadership/security, forwarding rules | mail/notification config, document stores |
| Exfil | T1567, T1041 | slow exfil over web services | egress to cloud storage |

## Kill chain against us (assume-breach start: attacker holds a valid low-value credential)
`slow spray finds a no-MFA test/demo account -> read config, find a broad service app/key ->
mint a new credential on that app (persistence independent of the user) -> read the security team's
messages to learn what we detect -> selective exfil at low rate`.
Choke points: (1) accounts/apps with rights above their need, (2) credential-add events on apps,
(3) reading of the defenders' own channels.
Dwell-time estimate (reasoning): weeks to months unless credential-add events are alerted.

## Detections / tripwires (PROPOSED, none deployed)

- AP-D1 distributed slow spray: failures for many DISTINCT accounts from one IP/24 over hours, or
  few failures per account from many IPs, with the same user-agent/TLS shape. Plain per-IP rate
  limits miss it; count distinct accounts per window. Containment: step-up for the targeted accounts.
- AP-D2 credential-add on an app/service identity: any new API key, secret or role binding on a
  service identity outside a deploy window or change card. Hook: key-mint and role-change audit rows.
  Containment: notify owner, hold the new credential in a pending state (reversible).
- AP-D3 dormant-account wake-up: first successful login of an account idle > 60 days, or any login
  of a seed/demo/test account in a production tenant. FP guard: allow-list named break-glass accounts.
- AP-D4 honeytoken service key: a decoy long-lived key placed where a spray victim would look
  (old config backup, wiki page, demo tenant notes). Any use is a confirmed intruder.
  Alert carries hash of the key, never the raw value.
- AP-D5 defender-channel read: access to the audit log, security alerts or gate/kanban security
  comments by an identity that never reads them. Containment: alert only.

## Gate questions
1. Which accounts, apps, keys or tenants in this change have no second factor or never expire?
2. Can an app/service identity mint credentials for itself or for others without a human approval?
3. Is a credential-add event written to a log the same identity cannot edit?
4. Does a signing/HMAC key's compromise let an attacker forge a session with no server-side trace?

## Out of scope for this file
No implant, loader, C2 or evasion build instructions. No steps to attack any third party.
