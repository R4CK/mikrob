# Profile: FIN7 / Carbanak-linked cybercrime (ATT&CK G0046)

Class: financially motivated, organised, business-like crime group (public reporting describes
front companies, affiliate ties to ransomware crews, and a shift from card theft to extortion).
Naming is contested: Carbanak, Anunak, Cobalt Group and FIN7 overlap in public sources, so treat
this as an archetype of "organised financial fraud crew", not a precise roster.
Confidence: MEDIUM-HIGH for the archetype (long public record, U.S. prosecutions); LOW for any
claim about their current 2026 tempo (a 2026 web check found no new government advisory; vendor
profile pages only).

## Why it is in our library
Our product moves money-like values (settlement, consignment amounts, balances). The relevant
lesson is not their loaders but their goal: turn access into cash with the least noise, usually
through the finance and payment people and processes, with manipulated records or redirected payouts.

## TTPs (ATT&CK) and mapping

| Phase | Technique | Pattern | CleanCore-type landing point |
|---|---|---|---|
| Initial access | T1566.001/.002 | tailored phishing aimed at finance, admin or legal staff | tenant finance users, our own finance/admin roles |
| Initial access | T1566 + T1585 | impersonation of a vendor or service company | supplier/partner integrations, invoice workflows |
| Execution | T1204.002 | document/link needs user action | staff mailboxes |
| Credential access | T1056.003, T1555, T1539 | web-portal capture, stored credentials, sessions | login pages, session cookies |
| Collection | T1213, T1119 | find payment, payout and bank-detail records | settlement tables, payout settings |
| Impact (their goal) | T1657, T1565.001 | alter payout targets or amounts, trigger fraudulent payments | payout destination, rounding/settlement code, refund and void paths |
| Impact | T1486, T1657 | extortion after data theft | full tenant data |
| Exfil | T1567, T1048 | bulk transfer after staging | export endpoints |

## Kill chain against us (assume-breach start: a finance-role tenant user is phished)
`phish finance user -> session/credential theft -> login as that user -> change payout destination
or approve a settlement -> funds move -> cover by editing the audit view or timing near close`.
Choke points: (1) change of payout destination, (2) settlement/approval by one actor alone,
(3) reconcile step that compares charged vs server-recomputed totals.
Estimated blast radius (reasoning): bounded by the role's approval limit and settlement frequency;
the unknown is whether a single role can both edit destination and approve.

## Detections / tripwires (PROPOSED, none deployed)

- FN-D1 reconcile_mismatch: a settled or charged amount differing from the server-recomputed sum of
  its line items. Zero legitimate cause. Containment: quarantine the record, block further
  settlement for it, manual-review queue (reversible release).
- FN-D2 payout-destination change cooling-off: a change to a payout/bank/destination value followed
  by a settlement or payout inside the cooling window (e.g. 24 h). Containment: hold payout and
  notify the previous contact point out of band. FP guard: documented onboarding exception path.
- FN-D3 four-eyes breach: the same identity creating AND approving a money-moving record, or an
  approval made from a session younger than N minutes. Hook: approval handler, sentinel in audit row.
- FN-D4 canary payee: a decoy payee/account record flagged canary, excluded from tests and seeds.
  Any read, edit or payout attempt on it is a confirmed record-trawling hit. Keep it out of all
  seed and fixture flows or it will fire constantly.
- FN-D5 void/refund anomaly: refund or void volume by one identity above a per-identity baseline,
  or refunds to a destination different from the original.

## Gate questions
1. Can one identity change the payout destination and approve the payout?
2. Does any money path trust a client-supplied amount instead of recomputing server-side?
3. Is there a recomputation tripwire (FN-D1) and does it block, not only log?
4. Are void/update mutators guarded as strictly as create?

## Out of scope for this file
No lure documents, no loader or skimmer code, no fraud how-to, no card-data handling steps.
