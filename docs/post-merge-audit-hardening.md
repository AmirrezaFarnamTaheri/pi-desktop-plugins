# Post-merge audit remediation register

PR [#7](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/pull/7) follows PRs #3–#6. The target branch is `main`; this work is deliberately **not merged**. This register distinguishes implemented fixes from host-dependent limits and new product capabilities. It is not a security certification.

## Defect crosswalk

| ID | Finding | Implementation / evidence |
| --- | --- | --- |
| F01 | Trusting supplied browser origin | Read the live origin and target where supported, guard page writes against navigation, scope cookies to the captured origin, and refuse automatic retention/clearing if the host cannot establish target identity. Browser storage-state tests exercise mismatch and navigation cases. |
| F02 | Cookie writes counted as successes without evidence | Interpret protocol results, retry only failed or unconfirmed cookies through page fallback, read back fallback writes, and count IndexedDB transactions only after completion. |
| F03 | Shared browser storage state | Target-scoped armed state with expiry, validated origin, explicit cleanup on unload; fail closed when target identity is unavailable. |
| F04 | Keypool size checked after allocation | Shared bounded reads reject oversized/non-regular files, use strict UTF-8 decoding, and read at most the configured byte limit plus the overflow sentinel. |
| F05 | Backup validated only as JSON | Validate schema, provider, key array, credential field types, uniqueness and bounds before using or replacing backup; enumerate recoverable backup-only pools. |
| F06 | Mutating Git actions described as read-only | Advisory command classifier treats branch/tag/remote mutations and dangerous output options as writes; conservative handling of ambiguous syntax. Not a shell sandbox. |
| F07 | Short and quoted credential leaks | Shared privacy rules redact short assignments and escaped quoted JSON values; legacy memory prompt and mutation responses redact credential-like values; failure recall accepts only known error codes. |
| F08 | Context Pack lacked aggregate limits | Asynchronous bounded file reads; path, total-byte, chunk, time and concurrency budgets; cooperative cancellation. |
| F09 | Silent evidence omissions | Return per-file outcomes, selected and omitted chunks, skip reasons, partial status and source digest. |
| F10 | Workspace boundary confused with confidentiality | Reject sensitive paths, including canonical targets, and strong credential-shaped content; report limitations instead of claiming arbitrary workspace contents are safe. Context Pack is a medium-risk tool. |
| F11 | Incorrect UTF-8 provenance | Decode strictly, retain BOM and original bytes, report byte-accurate spans and SHA-256 source digest; reject malformed UTF-8. |
| F12 | Lost concurrent memory writes | Exclusive cooperative locks around profile read/modify/write; provider pool mutation and credential assignment likewise serialized. Older network outcomes cannot overwrite a newer recorded outcome. |
| F13 | Non-atomic user-profile writes | Shared same-directory exclusive temporary file, file fsync, atomic rename, directory fsync where supported; preserve previous valid backup when primary data is invalid. |
| F14 | Idle cadence delayed a known reset | Known reset deadline is not multiplied or jittered; expired reset windows fall back to a normal polling interval. |
| F15 | Local backoff capped server Retry-After | Preserve server minimum; enforce cooldown at the actual quota request boundary, including manual refresh; coalesce identical in-flight requests; avoid browser timer overflow. Keypool refuses issuance of known unavailable credentials and preserves explicit cooldowns. |

The tests reside in each plugin's normal test directory and run via `npm test`; shared copies are checked by `npm run audit:plugins`. Regression tests are committed separately from fixes.

## Additional implemented improvements

- Persistence: canonical `shared/durable-file.cjs` with synchronized copies for independently installed profile and keypool plugins. Superagent refuses unreadable or invalid workflow state instead of initializing an empty workflow; genuine missing state still initializes.
- Security: canonical `shared/privacy.cjs`; browser lifecycle cleanup and request-boundary checks; redacted legacy mutation results.
- Retrieval: canonical `shared/lexical.cjs` for multilingual skill ranking, graph recall and Context Pack matching. Skill cache keyed by SHA-256 of all indexed documents. Symbol and file dependencies share the same source reads; symbol snapshots have a digest, and actual cycle members are distinguished from nodes blocked by cycles.
- Scheduling and resource management: cooperative Context Pack cancellation and bounded concurrency; provider cooldown and request coalescing; keypool transaction locking, strict credential eligibility, and stale probe outcome rejection.
- Host integration and diagnostics: workbench target lookup with restricted arguments; explicit skip, partial, recovery, cancellation and cooldown information. Existing independent plugin distribution remains intact.

## Verification checkpoints

- Initial defect reproduction: [run 48313417168](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48313417168) reproduced 13 failing assertions on a test-first revision.
- Browser and initial fixes: [run 48315186489](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48315186489) passed Linux, Windows and Chromium integration.
- Shared persistence/privacy and bounded retrieval: [run 48316580029](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48316580029) passed all three jobs.
- Further runtime defect reproduction: [run 48317141281](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48317141281) reproduced seven further failing assertions across Superagent, quota, graph and keypool suites.
- Runtime fixes: [run 48317442425](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48317442425) passed all three jobs.
- Final lexical and legacy privacy regression tests: [run 48317921468](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48317921468) is the test-first revision; [run 48318017578](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48318017578) verifies its implementation. Consult the current PR head checks for final status.

## Continuation checkpoint — persistence, restart recovery and provider integrity

The resumed implementation extends A01, A03, E05 and E06. It is still on PR #7, not merged.

| Work item | Delivered | Evidence |
| --- | --- | --- |
| A01 | Serialize all keypool store operations that can recover or mutate files. Acquire both provider locks in stable order during migration; remove the backup before the primary to avoid accidental resurrection. | Two-store contention and multi-lock failure/release regression tests |
| E06 | Keep a verified previous workflow revision, reject a stale loaded revision, enforce size/schema checks, and use an optional atomic-write capability provided by the workbench. Commit terminal state before removing worker evidence. | Interrupted write, missing primary, stale revision, optional capability and failed-cleanup regression tests |
| A03/E05 | Store exact-request cooldown digests and deadlines in a bounded versioned ledger in the plugin data directory. Validate on read, merge deadlines monotonically under cooperative lock, reject invalid or full ledgers, retain process-local protection if persistence fails. | Restart, corruption, independent ledger handles and deadline expiry tests |
| E05 | Preserve the stricter cooldown/known quota state on credential migration, including crash-repeated duplicate adoption. Reject committed requests with no verifiable session pin and invalidate pins when credentials are replaced or removed. | Migration, duplicate adoption, account routing and host-contract tests |

### Verification

- [Eight regression failures reproduced](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48319079409) on test-first commit `047bd3b`. [All three jobs passed](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48319382213) on implementation `4856020`.
- [Three further regression failures reproduced](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48319863159) on `ac8bd75`; [all three jobs passed](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48320060116) on `dac1bb6`. Additional ledger and migration integrity assertions are in `54c2d69`; consult the current head run before accepting the checkpoint.

### Operator recovery and limitations

- Superagent writes `.superagent/state.json.previous` before replacing the primary. If state is missing or invalid, stop the orchestrator and workers, preserve both files, inspect the previous revision and reconcile tickets, worktrees, reports and any external actions before explicitly restoring it. Never replay a worker just because the backup says it was running. The workbench's optional atomic write protects individual files; native fallback retains and verifies the previous revision but does not implement transactional compare-and-swap or guarantee filesystem durability.
- Subscription Quota stores `quota-cooldowns.json` in its private plugin data directory. The ledger contains exact-request hashes, statuses and deadlines, not raw credentials or URLs. A damaged ledger blocks requests; preserve and inspect it rather than deleting it to bypass a cooldown. Hashes are still sensitive metadata. Hosts without the data-path capability retain only process-local cooldowns. Ledger writes cooperate across processes, but the network request itself is not covered by a distributed reservation.
- Keypool migration intentionally chooses the stricter known restriction when a duplicate is encountered. No session pin crosses provider IDs. A committed request without a known session pin is refused; overlapping responses sharing a session cannot be fully distinguished without a native request identity.
- No native-host run, power-loss certification or distributed exactly-once dispatch guarantee is claimed.

## Continuation checkpoint — security boundaries, governed memory and skill evaluation

| Track | Delivered | Verification |
| --- | --- | --- |
| A02 | Conservative per-command option policies, bounded assessment, expanded protected-path checks and advisory permission decisions. | [Security and scanner suite](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48362574504) |
| A04/E01 | Verified active panel workspace, canonical reveal checks, bounded directory enumeration and source reads, strict UTF-8, protected source exclusions and partial-scan diagnostics. | [All three jobs passed](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48362574504) |
| E02 | Revision-bound metadata, exact IDs, write provenance, stale-manual-edit detection, optimistic revision checks, and local redacted review/export/deletion. | [Governance](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48363208083), [owner controls](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48363885835) |
| E03 | Deduplicated lexical proxy trials with label/coverage checks; offline paired task-outcome evaluation with hashed plans, distinct held-out tasks, evidence identity, safety and resource gates. | [Paired evaluation](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48363885835), [additional edge cases](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48364205498) |

The shell policy is advisory, not a sandbox or native authorization boundary.
Graph extraction remains heuristic, with best-effort filesystem containment.
Profile Markdown is authoritative; its sidecar contains current revision-bound
metadata, not a hidden copy of previous facts. A metadata write failure reports
the committed Markdown operation with a warning. A skill outcome verdict is
eligibility for human review, never automatic promotion; caller-supplied evidence
is not independently authenticated.

## CodeRabbit review remediation — 21 requested items

The test-first revision [5e53857](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/commit/5e53857657438d7ea9452d0781cdc2cfb8ae3ef3)
reproduced failures in [CI run 48365157141](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/actions/runs/48365157141).
The implementation is [56c2ce3](https://github.com/AmirrezaFarnamTaheri/pi-desktop-plugins/commit/56c2ce385ecae258c211fa2156217d37d69598c2).
The following register tracks the requested findings individually; consult the
current head CI before accepting the changes.

| Severity | Finding | Resolution |
| --- | --- | --- |
| Major | Bare credential ampersands | Preserve complete bare and quoted values in shared redaction; synchronize privacy copies. |
| Major | Cleanup save failure loses committed output | Keep initial save mandatory, return committed launch/handoff with cleanup warning on secondary failure. |
| Major | Message-only missing-file errors | Recognize explicit native missing-path forms, preserve failure for permissions and unrelated errors. |
| Major | Invalid UTF-8 blocks backup recovery | Typed decoder error; quarantine corruption, restore validated backup, propagate other I/O/size errors. |
| Major | Later rate-limit discarded after success | Keep same-credential failures; preserve longest active penalty and exhausted quota; discard conflicting successes. |
| Major | Quadratic webhook scanning | Direct bounded host matching, no unbounded prefix scan. |
| Major | Partial migration replays stale key state | Destination receipts committed with keys; drain only successful transfers; retain failed transfers and prevent replay from source copies. |
| Minor | Redacted legacy selector | Match raw or redacted representation with a single uniqueness check; exact entry ID/revision also supported. |
| Minor | Missing cleanup child skips others | Handle missing child inside loop; list-level absence alone marks directory missing. |
| Minor | Unbounded Retry-After | Separate seven-day ceiling, preserving ordinary ten-hour hints. |
| Minor | Cooldown stretches unrelated polling | Give windowless accounts without active cooldown their base cadence. |
| Minor | Capped timer loses deadline | Chain timers against absolute deadline. |
| Minor | Unknown target disarms unrelated targets | Verified target only; explicit no-argument global disarm reserved for unload. |
| Minor | Page-write failure hides possible progress | Report partial after evaluation starts even when no cookies were written. |
| Minor | Unterminated private-key scanning | Consume through EOF; reject incomplete key content, synchronize shared copies. |
| Minor | Migration test misses lost Retry-After | Set server delay longer than quota reset and retain quota assertions. |
| Minor | Size guard test intercepts wrong read | Count descriptor readSync calls and assert zero before size rejection. |
| Minor | Prototype-like session IDs lost | Own-property-safe map construction, projection, assignment and lookup. |
| Minor | Non-boolean enabled accepted | Validate present enabled field as boolean; preserve absent legacy field. |
| Outside diff | Backup timing | Document primary-first replacement, validated previous backup and possible older recovery copy. |
| Outside diff | All keys benched | Document refusal until a credential becomes eligible. |

The migration receipts are bounded and persist while the source retains keys.
Independent file commits are not a distributed transaction. The seven-day retry
ceiling is an explicit availability policy, not proof that arbitrary provider
headers are accurate. Native-host browser behavior remains unverified.

## Remaining architecture and expansion work

The concrete F01–F15 remediation is implemented within the existing runtime contracts. The architecture and expansion proposals are broader than these defects; do not mark them wholly complete based solely on a passing unit suite.

| Track | Delivered in this PR | Further acceptance work |
| --- | --- | --- |
| A01 – persistence consolidation | Shared bounded reads and durable writes; recovery-aware provider transactions and ordered migration locks; profile locks; workflow revision recovery | Native-host transactional state API, lock recovery with fencing, fully serialized migration/recovery across independent processes and crash-injection testing |
| A02 – security consolidation | Shared privacy rules, common confirmation patterns and conservative read/write boundaries | Capability-specific host authorization, robust shell parsing, privacy threat model and platform-specific boundary tests |
| A03 – host lifecycle / scheduling / diagnostics | Target-scoped cleanup, cancellation, persistent exact-request quota cooldowns and structured diagnostics | Native Pi Desktop capability matrix and live multi-target testing, common lifecycle/diagnostic contracts, persistent scheduler and provider-wide distributed reservations |
| A04 – retrieval consolidation | Common Unicode normalization, content-addressed snapshots and stronger cache identity | Benchmark corpus, parser accuracy metrics, bounded incremental indexing and cross-plugin retrieval evaluation |
| E01 – repository intelligence | Consistent dependency/symbol source capture, lexical recall, cycle/blocked distinction, bounded source evidence | Optional parser-backed cross-language symbol resolution and incremental index with accuracy/performance benchmarks |
| E02 – governed memory | Redaction, bounded reads, revision-bound metadata, exact-ID mutations, conservative legacy provenance and local owner review/removal/export | Native review UI, atomic multi-document metadata transaction, per-entry usage/feedback telemetry, project scope and richer conflict resolution |
| E03 – skill evaluation | Multilingual lexical ranker, stronger content fingerprint, deduplicated proxy trials and offline paired outcome evaluator with plan/evidence/resource/safety gates | Real independently collected task-outcome datasets, held-out runs, verified measurements, reviewed preregistration and host-authorized promotion workflow |
| E04 – secure browser automation | Origin/target-scoped storage, validated cookie outcomes and cleanup | Native host verification of pinned target identity across navigation, permission UX, isolation for same-origin target switches and live browser integration coverage |
| E05 – provider resource management | Correct Retry-After, persisted request cooldowns, conservative migration, committed-session guards and stale probe protection | OS credential-vault integration where host support exists, persistent account-wide quota/cost budgets and telemetry; no unauthorized credential sharing or rate-limit bypass |
| E06 – recoverable orchestration | Missing vs unreadable state discrimination, schema/size checks, verified previous revision and pre-cleanup state commit | Native-host transactional state commits, durable intent/outbox and idempotent worker dispatch, restart reconciliation and recovery/failure-injection scenarios |

## Residual constraints

- The native Pi Desktop host and its capabilities were not available for a direct end-to-end run. Workbench Chromium and HTTP integration are not a substitute for testing the native host. In particular, independent browser commands cannot guarantee an atomic navigation/target binding; automatic retention and clearing fail closed without verified target identity.
- Cooperative file locks serialize participating writers, not external editors. An abandoned lock requires explicit operator recovery. Backup and rename behavior is tested with fault simulation, not a proof of durability under every filesystem, power loss, or process crash.
- Path and content filtering are deliberately best-effort. The workspace itself is not a confidentiality boundary; unknown secret formats and concurrent filesystem changes cannot be ruled out.
- Static graph and symbol extraction is heuristic. Source reads are internally consistent per file, not a globally atomic filesystem snapshot.
- Quota cooldowns in the subscription monitor persist by exact request identity where the host provides a private data directory. Cooperative ledger writes do not establish provider-wide or distributed request reservations; hosts without that capability use process-local state.
- Local Git cloning was blocked by the execution environment's DNS. Changes were published through the authenticated repository connector and exercised by remote CI; no native desktop tests or local clean-clone verification are claimed.

**Release gate:** preserve the unmerged PR, require green checks on the final head, review security-sensitive changes, and verify native-host assumptions before treating the broader architecture and feature program as complete.
