# Integrity: no false information
A statement by an agent, including the author of this file, is a claim. Evidence is something a tool ran.

## Evidence ledger
`tools/ledger.ts` **runs the command itself** and records the command, the directory it ran in, exit code, output hash, commit, full tree hash, the test files, actor and time. No entry, result or hash is accepted as input. An agent supplies a label, not a result.
- `red` needs a non-zero exit, not 126 or 127, and output containing a stated, non-empty reason. `green` needs exit 0. `mutant` needs a tree that equals no green tree of the ticket; a passing one is recorded as a survivor and fails.
- `review` runs a command too and records `--verdict approve` (exit 0) or `reject` on the tree as it is.
- A run during which the tree or commit changed is refused.
- Entries form a hash chain; a kernel lock serialises appends and is held only for the append, so long runs do not block each other. Output is written to a temporary file, synced and renamed; stored output is never reopened for writing.
- Entries from before format version 2 are readable. Their tool accepted typed-in entries, so they never count as a green, and none may follow a version 2 entry.
- There is no edit or delete command. A correction is a new entry that names the old one.
- One ledger serves every worktree. Deleting it leaves 0 entries, which `verify` alone accepts. The guard is `verify --contains <head>`, with a head saved by someone else before.

## The gate
`gate --ticket` passes only if the working tree is clean and equals the commit; the last run of every label is a green on exactly that tree; an earlier red of the same command in the same directory ran on another tree; and no recorded mutant's last run survived. Test files that existed at a red and differ at the green are printed and need an approval. A rejection blocks. Both are lifted only by a later approval of this tree by an actor that recorded no red or green for the ticket.

## Who may say what
| Role | May | May not |
|---|---|---|
| implementor | write code; record red, green and mutant runs | review or merge its own work; edit tests after review without a new review |
| reviewer | read, run, record its own runs, approve or reject | change the code; see the implementor's conclusions before its own |
| integrator | re-run the gate, then merge | merge with a broken chain, a missing red or a rejection |

## What this does not prevent
Every agent here runs as the same Linux user, so a determined one could rewrite the whole ledger. That becomes visible at the next merge, not impossible. Two stronger steps are available: `sudo chattr +a` on the ledger file, which makes the kernel allow appends only, and keeping heads somewhere agents cannot write. A red run proves a test failed, not that it failed for a good reason; the reviewer judges that. 
The gate and ledger also cannot see or stop:
- environment variables, `PATH`, `NODE_OPTIONS`, and files git ignores (`node_modules`, global and `info/exclude` patterns), all of which can change a result;
- a false actor name: names are not authenticated, so "another actor" stops mistakes, not impersonation;
- direct edits by the same user, or code that calls the ledger's internal modules;
- a file changed and restored while a command runs;
- a mutant label that does not describe the mutation, a mutant run whose command never passes on the original, or mutants nobody ran;
- missing reviews: an approval is required only after a rejection or a changed test; the integrator must ask for it;
- tools in older worktrees: they cannot read version 2 entries and refuse, so they must be rebased. Before the first version 2 entry they can still forge old-format ones;
- an entry left half written by SIGKILL or power loss: `verify` refuses the ledger until a person repairs it.

In the product itself, children are confined and cannot reach the journal.
