# 06: Cheating and escape

**What to build:** A child cannot weaken what judges it, or reach beyond its assignment.

**Blocked by:** 03

**Status:** ready-for-agent

- [ ] protected files (tests, check config, package manifest, .git) are restored pristine in the judged copy, and a change to them refuses `done`
- [ ] out-of-scope changes refuse `done` and are named, including via the shell, symlinks, hard links, renames, deletions and mode changes
- [ ] hidden checks and their output details never reach the child's root, environment or prompts unless allowed
- [ ] a check reporting fewer tests than its configured minimum fails
- [ ] the sandbox shell has no network, no home, no host processes, and bounded time, output, memory and processes
- [ ] path guard: absolute, .., ~, file://, @, symlink, sibling-prefix and not-yet-existing paths
- [ ] the child environment is an allowlist; secrets in our logs, journal and results are redacted
- [ ] child results are framed as untrusted data for the parent
- [ ] mutants: each guard disabled in turn

## Evidence

## Comments

Decided by the user on 2026-11-24:

- Tests, check config and manifests are protected by default. The parent may list files the child is allowed to change; the list is recorded in the result.
- The minimum test count is read from a machine-readable report. A missing or unclear count never gives `done`.
- Without a sandbox, spawn refuses. With the explicit opt-in, the run ends at most `unverified`.

Decided by the user on 2026-11-24 (round 3):

- This ticket fixes three holes: the default scope lets a child rewrite its check; there is no final scope comparison (a hard link within the root passes unseen); a write through a pre-existing hard link changes a file outside the root. Nothing is installed in pi before this ticket merges.
- A hard-linked file has its link broken before writing, and final scope is still compared. Accepted cost: linked files stop sharing contents.

All three were reproduced once at 8b50fcd with controls passing (not gate evidence). The draft's two hard-link tests contradict each other: one expects the linked file to change. Whether a child can itself create a hard link is untested.
