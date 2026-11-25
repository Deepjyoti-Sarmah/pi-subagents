# Testing rules
1. **A test must be able to fail.** Each behaviour has a recorded red run before its green run, failing for the stated reason.
2. **No tautologies.** Expected values come from the spec or a worked literal, never from the code under test. **[checked]** Refused: asserting a literal, comparing an expression with the same text, or comparing two literals.
3. **Not structure-sensitive.** Test through a seam. **[checked]** Tests import only `node:`, `typebox`, pi, the entry points and `test/support/`. If a behaviour-preserving refactor breaks a test, the test is wrong.
4. **[checked]** Every test can reach an assertion through its body or functions of this project, and every suite reaches a test. No `only`, `skip`, `todo` or `runOnly`, as a function or an option. Known forms that are not refused, and are for review: an option object of an index-signature type (`Record<string, boolean>`); an option whose declared type hides the `skip` property; a skip called through a value of a project type that is not Node's; and Node's `test` called through a project function type, which is not recognised as a test at all, so its assertions are not checked either. Whether the assertion runs on every path is judged in review.
5. Fake only the model provider and the clock. Real pi, real processes, real files.
6. A negative test needs a positive control: show the tool works before showing that the guard stops it.
7. Every safety rule has a mutant that a test catches. A surviving mutant is a missing test.
8. No sleeping to wait. Wait for an event with a deadline. A flaky test is a bug to diagnose, not to retry.
9. A verifier that could not run proves nothing. Report `unverified`.
10. A probe that shows "nothing happened" is suspect until a control shows it can detect the event. (Our first compaction probe reported no compaction because its history was too small.)

## Seams
S1 Supervisor interface; S2 pi extension (both in the spec). S3 command line of `tools/rules.ts` and `tools/ledger.ts`.
