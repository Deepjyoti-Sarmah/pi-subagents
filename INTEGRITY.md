# Integrity: no false information
A statement by an agent, including the author of this file, is a claim. Evidence is something a tool ran.

## Evidence ledger
`tools/ledger.ts` **runs the command itself** and records the command, exit code, output hash, commit, full tree hash, actor and time. An agent supplies a label, not a result.
- `red` needs a non-zero exit and output matching the stated reason. `green` needs exit 0. `mutant` needs a non-zero exit and a tree that differs from the last green.
- Entries form a hash chain; appends are serialised by a kernel lock, so two agents cannot interleave or overwrite each other.
- There is no edit or delete command. A correction is a new entry that names the old one.
- One ledger serves every worktree. Its head is copied into each merge commit, so a later rewrite disagrees with git history.

## Who may say what
| Role | May | May not |
|---|---|---|
| implementor | write code; record red, green and mutant runs | review or merge its own work; edit tests after review without a new review |
| reviewer | read, run, record its own runs, approve or reject | change the code; see the implementor's conclusions before its own |
| integrator | re-run the gate, then merge | merge with a broken chain, a missing red or a rejection |

## What this does not prevent
Every agent here runs as the same Linux user, so a determined one could rewrite the whole ledger. That becomes visible at the next merge, not impossible. Two stronger steps are available: `sudo chattr +a` on the ledger file, which makes the kernel allow appends only, and keeping heads somewhere agents cannot write. A red run proves a test failed, not that it failed for a good reason; the reviewer judges that. In the product itself, children are confined and cannot reach the journal.
