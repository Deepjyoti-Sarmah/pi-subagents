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
