# VENDORED -- do not edit here

This directory is a VENDORED copy of third-party work. Local edits are lost on the next re-vendor;
change it upstream, or fork it and re-point this entry.

| field | value |
|---|---|
| source repo | https://github.com/mattpocock/skills |
| subdir | skills/engineering/wizard |
| vendored commit | `5da0a4333732cf4228a9a8cdb3559d0032ae96ef` |
| commit date | 2026-12-04T15:40:46Z |
| vendored at | 2026-12-04T17:13:54+01:00 |
| licence | see UPSTREAM-LICENSE next to this file (upstream: `LICENSE`) |
| watch clone | {{INSTALL_DIR}}/store/adopted/mattpocock__skills |

> **Usage restriction:** resync 58af1d7..5da0a43 (card e096564f): tput robustness fallback for terminals without dim text (#1540)

## Re-vendor

```
store/vendor-skill.sh --repo https://github.com/mattpocock/skills --name wizard --subdir skills/engineering/wizard --ref 5da0a43 --note "resync 58af1d7..5da0a43 (card e096564f): tput robustness fallback for terminals without dim text (#1540)" --dest {{INSTALL_DIR}}/seed-skills
```

Upstream changes are DETECTED + FLAGGED by store/git-repo-watcher.sh; they are never auto-applied
here. Re-vendoring is always a deliberate act (supply-chain rule: a skill steers agents, so an
upstream edit is reviewed before it lands).
