# Profile: Malicious tenant / insider (our own profile, not a named group)

Class: a legitimate, authenticated principal who abuses legitimate access: a hostile or compromised
tenant admin, a departing employee of a tenant, a support or ops person, or a fleet agent whose
credential or prompt has been subverted. Assume-breach by definition: credentials are valid, so
perimeter controls do not help.
Confidence: constructed threat model (CERT insider-threat patterns, ATT&CK Valid Accounts and
Collection/Exfil tactics). No external reporting claim is made.

## Starting position
One of: (a) tenant admin of tenant A, (b) support/ops staff with read tools, (c) superadmin
operator, (d) a fleet agent (gate agent, builder) with its own token and tool rights, possibly
steered by injected text in data it reads.

## TTPs (ATT&CK) and mapping

| Phase | Technique | Pattern | Landing point |
|---|---|---|---|
| Access | T1078 | uses own valid account beyond purpose | all roles |
| Discovery | T1087, T1069, T1018 | enumerate users, roles, tenants, other agents | list endpoints, agent registry |
| Priv-esc | T1098, T1548 | grant self roles, create second admin, widen scope | role grant, tenant-admin create |
| Defense evasion | T1070, T1562 | edit or delete own audit rows, disable alerting, change allow-lists | audit store, alert config, allow-lists |
| Collection | T1213, T1119, T1005 | bulk read beyond job need | exports, reports |
| Exfil | T1567, T1537 | to personal storage or another tenant | download, email-out, webhook-out |
| Impact | T1565.001, T1531, T1485 | alter records, lock others out, delete | settlement, user mgmt, backups |
| Agent-specific | OWASP LLM01/LLM06 | injected text makes an agent use a tool it should not (confused deputy) | agent tool calls, verdict comments, queue messages |

## Kill chain against us
`valid login -> read audit rules and alert config -> grant a second hidden admin -> bulk export in
small slices -> edit own audit trail or change alert thresholds -> leave`.
Choke points: (1) role grant, (2) audit and alert-config writes, (3) export volume.
Key property: detection must come from the integrity of the logging path, because the actor can
reach the same UI and, for same-UID agents, possibly the same files.

## Detections / tripwires (PROPOSED, none deployed)

- MI-D1 privileged-change digest: every role grant, admin create, allow-list or alert-config change
  is written to an append-only chain (see `tamper-evident-worm-chain`) and its head is sent off-box.
  Tripwire: chain verify fails, or head not received by the next scheduled anchor. Containment: alert
  the owner; freeze further grants pending review.
- MI-D2 self-grant and second-actor rule: an identity that grants a role to itself or to an account it
  created in the same session. Containment: block + owner review (reversible).
- MI-D3 export-slice detector: cumulative rows read by one identity per day over a rolling 7 days,
  not per request, so slicing under a per-request cap is still seen.
- MI-D4 decoy record in a tenant: a canary customer/record that only bulk readers touch. Any read
  outside the seeding context identifies a trawler and names the identity.
- MI-D5 agent behaviour envelope: for each agent, a short list of expected tool/API actions; an
  action outside it (queue send to an unusual target, token-file read, write to a protected path)
  raises an alert with the triggering input hash. Treat injected-instruction text in data as a source
  of the deviation, not the actor.
- MI-D6 alert-suppression watch: any change that lowers a threshold, disables a rule or edits an
  allow-list triggers a mandatory second-person confirmation record.

## Gate questions
1. Who can write the audit log, and can that same identity edit or delete it?
2. Can an identity grant itself, or an account it created, more rights?
3. Is there a cumulative (not per-request) read/export limit with an alert?
4. For agent features: what is the worst thing an injected instruction can make this tool do, and is
   there a confirmation or allow-list in front of it?

## Out of scope for this file
No steps to defeat a real person's monitoring, no data-theft how-to, nothing aimed at third parties.
