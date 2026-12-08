# Profile: Opportunistic multi-tenant attacker (our own profile, not a named group)

Class: a low-to-mid skill actor who signs up as, or buys access to, a legitimate tenant and probes
the platform for cross-tenant weaknesses, or who scans the internet for exposed endpoints and
default/leaked credentials. Motivation: data resale, fraud, free resource use, foothold resale.
Confidence: this is a constructed threat model grounded in OWASP API Top 10 and ATT&CK, not a
reporting-based actor profile. Its value is that it is the most likely actor against a SaaS.

## Starting position
Valid tenant-user session in tenant A (legitimately obtained) OR no session, only the public
internet. Goal: read or change tenant B data, reach admin functions, abuse capacity.

## TTPs (ATT&CK / OWASP) and mapping

| Phase | Technique | Pattern | Landing point |
|---|---|---|---|
| Recon | T1595.002, T1592 | scan, enumerate routes and error messages | verbose errors, route listings, debug endpoints |
| Initial access | T1190, T1110.004 | exploit public endpoint; credential stuffing with leaked pairs | login, magic-link, webhook receivers |
| Authz abuse | OWASP API1 (BOLA/IDOR) | swap object ids, tenant ids, slug guessing | every `/:id` route, export/download links |
| Authz abuse | OWASP API3/API5 | mass assignment of role/tenant fields; reach admin function with user token | profile update, create endpoints, `/admin/*` |
| Rate/abuse | T1499 (modelled only), OWASP API4 | normalisation gaps in rate-limit keys, unbounded lists | public write paths, search/list |
| Injection | T1190 | SSRF through URL fields, upload abuse | webhook URL fields, file upload |
| Collection / exfil | T1213, T1530, T1567 | paginate everything, export | list endpoints, export |

## Kill chain against us
`recon -> sign up or stuff credentials -> find an id-bearing route without tenant check ->
enumerate -> mass-assign a role field -> admin function -> bulk read -> sell`.
Choke points: (1) tenant check at the data layer, not the route, (2) role field never bindable from
a request body, (3) per-tenant read volume.

## Detections / tripwires (PROPOSED, none deployed)

- OM-D1 cross-tenant id probe: a request referencing an object id that belongs to another tenant
  (the authz layer already knows it denied this). Count denials per identity; N >= 5 cross-tenant
  denials in 10 min is an enumeration signal. Containment: session throttle, alert; a single denial
  is normal (stale link) and must not block.
- OM-D2 canary tenant and canary rows: a decoy tenant and rows flagged canary; any id access to them
  from a non-seeding context is a confirmed enumerator (IDs can be sequential or guessable, so
  place canaries at predictable neighbours). Must be isolated from tests and seeds.
- OM-D3 honeypot admin-ish paths: routes that no client calls (`/admin/export-all`, `/.env`,
  `/debug`) answer a plausible response and alert with full request context. Never real data.
- OM-D4 mass-assignment sentinel: server-side rejection (not silent ignore) of request bodies that
  contain role/tenant/price fields the endpoint does not accept; count and alert on the rejection.
- OM-D5 volume anomaly: per-identity read volume or list pagination depth above a baseline,
  and webhook HMAC failure storms (> 10 in 60 s from one IP). Containment: tarpit only hostile-identified
  traffic, keyed on IP plus distinct-failure count, with TTL.

## Gate questions
1. Where is the tenant predicate enforced: every query, or only the route? (Mutate it away and see.)
2. Which body fields can a client set that it should not (role, tenantId, price, status)?
3. Is the denial logged with actor, target tenant and route so OM-D1 is computable?
4. Do error messages and 404 vs 403 differences leak object existence?

## Out of scope for this file
No exploit code, no scanning of anything that is not ours. Probes run only against our own lab.
