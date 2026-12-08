# Profile: Lazarus Group (ATT&CK G0032) and APT41 / Winnti (G0096), supply-chain lens

Class: two state-linked clusters (DPRK-linked, PRC-linked) combined here ONLY for their software
supply-chain behaviour. Lazarus-linked sets are financially motivated as well as espionage-driven
(crypto/developer targeting); APT41 is dual-mode (state espionage plus financially motivated work).
Confidence: HIGH that both have compromised software supply chains historically (public reporting,
MITRE group pages). MEDIUM for 2026 specifics: reports of fake-recruiter lures leading developers
to malicious npm/PyPI packages are credible but secondary. A 2026 web check found NO source tying
APT41 to npm campaigns, so the npm-package pattern is attributed to the DPRK side only.

## Why it is in our library
We are a Node/TypeScript shop with a large dependency tree, a CI/land pipeline, vendored skills,
MCP configs and agents that run code. The developer machine, the package, the skill file and the
build step are all attack surface. Our own fleet has the extra exposure that agents read untrusted
text and can be steered through installed skills or tool configs.

## TTPs (ATT&CK) and mapping

| Phase | Technique | Pattern | Landing point here |
|---|---|---|---|
| Recon / resource dev | T1585.001, T1593 | fake recruiter or collaborator persona, fake repo | anyone with commit or install rights |
| Initial access | T1195.001 | malicious or typosquatted package, trojanised dependency or dev tool | npm tree, vendored skills, MCP servers, editor extensions |
| Initial access | T1195.002 | compromise of a vendor's build/update channel | upstream tools we update to latest |
| Execution | T1204.002, T1059.007 | "coding test" or sample project run by the developer | any "run this repo" step |
| Execution | install hooks (T1059) | package install/postinstall scripts | `npm install` anywhere on the host |
| Persistence / cred access | T1552.001, T1555, T1539 | harvest .env files, SSH keys, tokens, browser sessions | token files, agent auth headers, deploy keys |
| Lateral | T1078, T1021.004 | reuse stolen keys against build/deploy systems | land scripts, remote hosts |
| Defense evasion | T1036, T1027 | look-alike names, staged payloads fetched later | review blind spots: payload not in the diff |
| Impact | T1657 | theft of funds or wallet-related secrets | money/consignment paths |

## Kill chain against us (assume-breach start: a poisoned dependency or skill is already merged)
`dependency/skill update pulled by "always update" -> install or load step runs attacker code under
the agent's UID -> read token files -> call agent/queue APIs as that agent -> push a poisoned change
through the land path -> persistence in a skill or hook`.
Choke points: (1) install/update step, (2) same-UID reach to token files, (3) land path acceptance.
This is the same-UID boundary already recorded as a known limitation; the profile shows who would use it.

## Detections / tripwires (PROPOSED, none deployed)

- LA-D1 new-package diff gate: every change to a lockfile or manifest produces a machine list of added
  or version-bumped packages with age, maintainer change, install-script presence and name distance
  to a known package (typosquat distance). Anything new with an install script or age < 30 days
  needs an explicit human line in the gate comment. Hook: gate step, read-only, no install.
- LA-D2 install-script tripwire: in the isolated gate worktree, flag any lifecycle script or network
  call in a dependency (static scan only, never execute). FP guard: allow-list known build scripts.
- LA-D3 honeytoken in token-file shape: a decoy token/key file next to real ones (same directory
  naming, never loaded by code). Any read of it by a process that is not the decoy checker, or any
  use of the decoy value at an API, is confirmed credential harvesting. Hash only in alerts.
- LA-D4 skill/hook/config change watch: any change under skills, hooks, MCP config or settings that
  is not in a gated card. Compare working tree to the last landed commit; alert on drift.
- LA-D5 unexpected outbound from a dev/gate process: gate worktrees and agent sessions should reach a
  short allow-list; an install-time or test-time connection to a new domain is a tripwire. Where
  egress logging does not exist yet, record that as a gap in the card instead of claiming coverage.

## Gate questions
1. Does this change add or bump a dependency, skill, hook or MCP entry, and was it read, not only installed?
2. Is any new code path run at install/load time with the caller's privileges?
3. Does the update step pin by hash/sha, or by a moving tag?
4. What does a compromised dependency reach in the same UID (token files, queues, land scripts)?

## Out of scope for this file
No malware, loader, RAT, wallet-draining or package-poisoning instructions, no lure texts.
