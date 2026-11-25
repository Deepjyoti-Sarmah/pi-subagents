# Integrity: no false information
A statement by an agent, including the author of this file, is a claim. Evidence is something a tool ran.

## Evidence ledger
`tools/ledger.ts` **runs the command itself** and records the command, the directory it ran in, exit code, output hash, commit, full tree hash, the test files, actor and time. No entry, result or hash is accepted as input. An agent supplies a label, not a result.
- `red` needs a non-zero exit, not 126 or 127, and output containing a stated, non-empty reason. `green` needs exit 0. `mutant` needs a tree that equals no green tree of the ticket; a passing one is recorded as a survivor and fails.
- `review` runs a command too and records `--verdict approve` (exit 0) or `reject` on the tree as it is.
- A run during which the tree or commit changed is refused. So is a run in a repository that contains another one (a tree holds only its commit, not its files) or that has `info/attributes`, and a run outside the working tree that git names (`core.worktree`).
- The tree is hashed in a new private git directory, whose configuration the ledger writes. It shares only the object store (and what that store names as alternates). The configuration of the repository, the worktree, the user and the system, hooks and their configuration, references, the index and attributes outside the tree are not read there, except `core.excludesFile`, `core.autocrlf`, `core.eol` and a copy of `info/exclude`. So no hook, filter, or file system monitor that those configure runs while the tree is hashed. The tree is then listed and compared with the files that were added. An empty tree is refused.
- A run is refused if git stores any file in other bytes than the disk holds: `ident`, `eol`, `text` and `working-tree-encoding` in `.gitattributes`, and `core.autocrlf`, can give different files one tree. A file to which `.gitattributes` gives a named filter is refused without running it. A repository whose checkout needs such rewriting (CRLF files stored as LF, git-lfs), or that has file names that are not UTF-8, therefore cannot use the ledger.
- A run is refused if the working tree holds something that git can neither add nor is told to ignore: a file named `.git` or a file in a directory named `.git` below the top, a pipe, socket or device, and any directory that cannot be listed. A known wrong refusal: an ignored file whose name, read as a pattern, matches a tracked file (one literally named `a*` beside a tracked `ab`) is refused as one that git cannot add.
- A line of the ledger must be exactly what the tool writes for its values: duplicate keys, added keys, spaces and CRLF are refused.
- Entries form a hash chain; a kernel lock serialises appends and is held only for the append, so long runs do not block each other. Output is written to a temporary file, synced and renamed; stored output is never reopened for writing.
- Entries from before format version 2 are readable. Their tool accepted typed-in entries, so they never count as a green, and none may follow a version 2 entry.
- There is no edit or delete command. A correction is a new entry that names the old one.
- One ledger serves every worktree. Deleting it leaves 0 entries, which `verify` alone accepts. The guard is `verify --contains <head>`, with a head saved by someone else before.

## The gate
`gate --ticket` passes only if the working tree is clean and equals the commit; the last run of every label is a green on exactly that tree; an earlier red of the same command in the same directory ran on another tree; and no recorded mutant's last run survived. Test files that existed at a red and differ at the green are printed for the reviewer.

It also always needs an approval: the latest `review` of exactly that tree must approve, by an actor that recorded no red or green for the ticket. An approval of an earlier tree does not count. A later rejection blocks, on this tree or another one of the ticket, until this tree is approved again. An implementor's own later approval replaces the reviewer's, and so closes the gate.
A red or green marks an implementor, because those runs are the proof under review. A mutant does not, because reviewers run their own; nor does work on another ticket. So a reviewer records what it reproduces as `review` (a reject may record a failing command), never as `red` or `green`.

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
- files outside the repository: a symlink counts as its target's name, not its target's bytes, and a command may read anything it can reach;
- programs that git itself loads: the `git` found in `PATH`, and what configuration can make it run when it only looks for the repository or reads a setting (none is known);
- a false actor name: names are not authenticated, so "another actor" stops mistakes, not impersonation;
- direct edits by the same user, or code that calls the ledger's internal modules;
- a file changed and restored while a command runs;
- a mutant label that does not describe the mutation, a mutant run whose command never passes on the original, or mutants nobody ran;
- an implementor that recorded only mutants, or wrote code and recorded nothing, approving under its own name;
- a worthless review: the command may be `true`, and an approval may come before the last green of the same tree;
- one reviewer overriding another: any independent later approval of the tree lifts a rejection;
- tools in older worktrees: they cannot read version 2 entries and refuse, so they must be rebased. Before the first version 2 entry they can still forge old-format ones;
- an entry left half written by SIGKILL or power loss: `verify` refuses the ledger until a person repairs it.

In the product itself, children are confined and cannot reach the journal.
