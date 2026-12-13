# Key Pool

Rotate several API keys behind one PI-Desktop provider.

Give one provider a pool of keys. Every request draws the next healthy one, so a
key that hits its rate limit costs you a request rather than a conversation. The
pool tracks per-key cooldowns, backoff and remaining budget, and the panel shows
what each key is doing right now.

```
OpenAI key pool · 3 keys
  k1  personal    Ready          12 / 500 left
  k2  team        Cooling down · 41s
  k3  billing-b   Ready          498 / 500 left
```

## How rotation is possible at all

PI-Desktop has two ways for a plugin to be a provider:

- `authKind: "api_key"` — the host stores one key and **never gives it to the
  plugin**, so nothing can be rotated.
- `authKind: "oauth"` — the host asks the plugin for a credential through
  `onProviderOAuth`, and asks again whenever the stored credential is within 30
  seconds of its `expiresAt`.

This plugin uses the second one. Every credential it returns is minted exactly
one second from expiry, so the host asks the pool for a fresh decision before
each request, and the pool answers with whichever key it has chosen. That is the
entire rotation mechanism — no proxy, no patched client, no fake endpoint.

## What it cannot do (read this)

The host performs the inference request. The plugin never sees the status code of
a real completion, so it **cannot react to a 429 that happens mid-conversation**.

Everything the pool knows about a key's health comes from:

1. **Its own probe** — `GET /models` on the provider's own endpoint, one cheap
   authenticated request per key. That is how a key is found to be throttled,
   out of credit or rejected, and how the remaining-budget numbers are read.
2. **What you tell it** — the panel's bench-clearing and the `keypool_manage`
   tool let you correct the plugin when you know better.

Probes run on demand (the panel's *Probe* buttons) and automatically for stale
keys about once a minute, three at a time. A key is only benched when a probe
says so; a key that was busy during a probe is not.

The rest is not negotiable by design: token counts, spend and per-request cost
are not tracked, because the plugin is not on the request path and will not
invent numbers it cannot see.

## Loading it

The package is complete: `manifest.json`, `main.js`, `lib/`, `renderer/`.
PI-Desktop discovers plugins through its own registry, so a folder placed under
`~/.pi-desktop/plugins/installed/` is not picked up until the host knows about
it. Load it the way you load any plugin — from the Plugins page or your usual
install flow — then reload the app.

Once loaded, four things appear:

- command **Key Pool: Manage API keys** (command palette) — opens the panel
- a **Key Pools** tab in the right-hand work panel
- a **Key Pool** category in Settings → AI providers, with one entry per
  supported upstream
- agent tools `keypool_status` and `keypool_manage`

## Using it

1. Run **Key Pool: Manage API keys**.
2. Find your provider's card and add one or more keys. Each key gets a label and
   an optional weight (only used by the weighted strategy).
3. Press **Probe** to check them. Healthy keys show their remaining budget.
4. In Settings → AI providers, connect the matching pool provider
   ("Connect key pool"). Because the keys already exist, connecting needs no
   interaction: it just starts handing them out.
5. Pick a model from that provider as usual.

The pool's key files stay in the plugin's data directory; nothing is copied into
your provider settings.

## The work-panel dock

The plugin contributes a view called *Key Pools* that opens as a **tab in the
right-hand work panel** — the same strip that holds Files and the Browser, right
beside your conversation — and stays one click away. It is a read-out plus quick
actions, not a second control panel:

- one collapsed row per pool: `2/3 ready · next 41m`, turning amber when a key is
  benched and red if a pool file cannot be read
- expand a row for its keys: state badge with a live countdown, budget meter,
  requests used, last probe message on hover
- per-key `probe`, `off`/`on` and `clear` (drop a bench) buttons
- the header tally is ready/total across every pool, and `⤢` opens the full panel

**＋ add keys** in an expanded pool opens a paste dialog: one key, or a whole
batch separated by commas, semicolons or new lines. The dialog hangs off the page
rather than off the list, because the list is rebuilt whenever the 3-second poll
sees a change and a form living inside it would disappear mid-paste. Removing a
key and choosing a strategy stay in the full panel. Folding state is remembered.

Declaring `placement: "sidebar"` instead would move this view to the left rail,
where the host renders a plugin view as a full page rather than a dock — worth
knowing before editing the manifest.

The dock re-reads the pool every 3 seconds (8 while the view is hidden) and only
rebuilds the DOM when something other than a countdown changed, so an expanded
pool does not collapse under you.

## Strategies

Set per provider, in the panel or with `keypool_manage`.

| Strategy | Picks |
| --- | --- |
| `round_robin` (default) | Each eligible key in turn, wrapping around |
| `least_recently_used` | The eligible key that has waited longest |
| `least_used` | The eligible key with the fewest assignments |
| `weighted` | Random, proportional to each key's weight (1–100) |

A key is **eligible** when it is enabled, not cooling down, and not known to be
out of budget. When every key is benched, the selector can identify the one
that recovers soonest for diagnostics, but the credential request fails until
an enabled key becomes eligible. The hook does not serve a benched credential.

## Cooldowns

Failure class comes from the probe's status code, then exponential backoff
applies, capped at six hours:

| Class | Trigger | First cooldown |
| --- | --- | --- |
| `rate_limit` | 429 | 60 s |
| `auth` | 401, 403 | 15 min |
| `quota` | 402, or 429 mentioning `insufficient_quota` | 60 min |
| `server` | 5xx | 10 s |
| `network` | no response | 15 s |

A `Retry-After` header wins when it is longer than the local guess — including when
it is longer than the six-hour cap, which is this plugin's guess and not the
provider's — but never shortens the floor, otherwise a server answering "retry in
1s" would keep the pool in a hot loop. A header beyond a **seven-day safety
ceiling** is not a window anyone can plan around (a year, an overflowed
millisecond count), so the six-hour maximum applies instead of an unusable value. A
successful probe clears the cooldown and the backoff level. Re-enabling a key clears
them too, because that is you overriding the guess.

## When a probe result is thrown away

A probe is one network round trip per key, and you can edit a key while it is in
flight. Replacing a key's secret clears its cooldown, backoff and last outcome,
because all three described the credential that just went away.

That combination used to lose an edit: a probe started against the **old** secret
could answer after the swap and write its failure, cooldown and quota onto the
**new** key, benching a credential that nothing had ever sent a request with. The
probe path now snapshots what the result is about *before* the request — the key
id, a SHA-256 digest of the secret, and the cooldown/backoff level it was measured
at — and commits the result only when the key is still in the pool **and** its
secret is byte-for-byte the one that was probed. Otherwise the result is dropped:

- the probe row still says what the provider answered, with `applied: false` and
  `discarded: "secret_changed"` (or `"key_removed"`),
- a per-reason counter (`__internals.probeDiscards`) records that it happened,
- and a log line names the key and both penalty levels — never the secret.

A probe against an unchanged key behaves as before: a success clears the bench
and adopts the advertised budget, a failure applies the class cooldown. When
probes overlap, an outdated success cannot clear a newer recorded penalty, and
a subsequent failure for the same credential is applied without shortening an
active cooldown or exhausted quota reset. Replaced or removed credentials still
reject results that described their previous identity.

## When the store file is unreadable

Pool files are plain JSON in the plugin's data directory. If one will not parse —
invalid UTF-8, a truncated write, an interrupted save, an editor accident — the pool used to be
unusable until somebody repaired the file by hand. The reader now repairs the
situation instead:

1. the bad file is renamed to `<provider>.json.corrupt-<timestamp>` (an ISO
   timestamp with `:` and `.` flattened, because Windows file names cannot hold
   them), so nothing is deleted and the bytes stay available for inspection;
2. `<provider>.json.bak` is tried next. The primary is replaced first. Only if
   the previous primary passed validation does the writer then attempt to save
   those previous bytes as the backup. If that backup write fails, the existing
   backup remains untouched and may be older than the immediately previous save;
3. only if that is missing or also unreadable does the pool start from an empty
   document.

Which of the three paths was taken is reported in the plugin log, with both file
names, and kept for the panel: a card whose pool was recovered carries a
`recovery` note (`source`, `reason`, the quarantined file) for ten minutes.
A `.bak` is **not** always exactly one save behind. The primary is replaced first
and the previous bytes are saved as the backup afterwards, so a backup write that
fails leaves an older `.bak` in place while later primary saves still succeed.
Recovering from it can therefore lose one or more saves, and how many cannot be
known from the files. Two different things can be left behind, and they are not
equally good:

- the quarantined `<provider>.json.corrupt-<timestamp>` file holds the newest bytes
  exactly as they were on disk — but they are the bytes that failed to parse, so it
  is a copy to inspect and repair by hand, not a guaranteed intact save;
- when the primary was missing rather than corrupt there is no quarantined copy at
  all, and the saves the backup does not carry are simply gone.

The recovery result names the quarantined file in `droppedSave`, so nobody has to
guess which file holds the newest bytes.

A pool file is written under `<provider>.json.lock`. The lock names its owner: a
random token minted for that acquisition, the writing pid, and the host. If a writer
crashes inside that critical section the lock stays behind, and the next reader
reclaims it — but only when the record names this host and a pid that is not running
here, and that removal is reported.
**Elapsed time is never the reason**: a writer paused for an hour inside a slow
`fsync` still owns its lock, and dispossessing it is how one pool file gets two
writers and one lost save. A record that names another host is not judged at all —
this process cannot ask another machine whether its pid is running — and neither is
a pid-only record, which is what a build before the token existed left behind: a pid
number identifies nobody on its own. Those are left for you. If a crashed writer's
pid was reused by an unrelated process the lock looks live and the plugin refuses
rather than guessing: check that the writer is stopped and remove the file by hand.

Reclaiming and releasing are both ownership-aware. Neither deletes a lock at a path
it merely checked — an identity check followed by `unlink` is racy, because the path
can be swapped between the two calls. Instead the lock is first **renamed** to a
private claim path named after a fresh uuid (`rename` is atomic, so exactly one
caller can win), the moved record is then compared with the identity that was
observed, and only a matching record is deleted. A record that does not match is put
back with a hard link, which fails rather than overwrite a newer lock. Two writers
that both decide the same lock is abandoned therefore cannot delete each other's
locks: the loser puts the winner's lock back. A lock held by a live process is still
an error — two writers must never interleave.

The atomic replace itself retries. A rename onto a pool file can fail with
`EPERM`, `EACCES` or `EBUSY` — access denied, **sharing violation, lock
violation** — for a reason no operator can act on: on Windows an indexer, a backup
agent or antivirus holds the file open for a moment in order to read it. That
rename is retried up to five times with a ~50 ms pause and only then fails, with
the original error rather than a rewritten one. After a successful write the file
is fsynced, and so is the containing directory where the platform allows it
(Windows does not), so the rename is not the only thing standing between you and a
half-written pool.

## Budget headers understood

Requests, tokens and reset windows, in whichever spelling the vendor uses:

- `x-ratelimit-limit-requests`, `x-ratelimit-remaining-requests`,
  `x-ratelimit-reset-requests` (durations such as `6m0s`)
- `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-tokens`
- `anthropic-ratelimit-requests-{limit,remaining,reset}` and the `-tokens-` trio
- generic `ratelimit-limit`, `ratelimit-remaining`, `ratelimit-reset`,
  `x-ratelimit-reset` (epoch seconds)
- `retry-after` (seconds or an HTTP date)

A zero remainder with a known reset time benches the key until then. A zero
remainder with no reset time is shown but not acted on — it is not actionable.

## When your provider list changes

Sync follows the app's own provider table, so the pool always describes the
providers you actually configured. The table is re-checked cheaply: a fingerprint
of provider ids, `updated_at` and each row's model count is hashed, and while it
matches, a sync returns immediately without reading or writing the manifest. That
is why it can run at load, from the panel's overview poll and on a timer (about
15 s while a panel is open, otherwise 60 s) without costing anything.

Adding a provider on an endpoint the pool already declares does not create a
second card: its models are merged into the existing one, curated ids first. The
live NVIDIA case is six curated models plus three bound in Settings on one card of
nine — which is what makes a model you configured selectable at all.

Applying the merged list needs the host's help, and the help is limited. Where the
build exposes `pi.provider.register`, the plugin declares the merged catalogue at
load — one positional call per provider, behind a guard, so a build without the
API simply skips it — which applies the list even when the manifest write failed
or `manifest.json` is read-only. It is a *load-time* declaration, though: a host
that is already running cannot be handed a new list. So a provider added
mid-session is written to `manifest.json` immediately and becomes selectable after
a reload, and the panel says exactly that — "provider list updated — reload
PI-Desktop to select the new models" — only while the running app is still on the
list it read. Nothing is shown when the change applied at load.

## Which providers get a pool

**Every provider you configured in PI-Desktop — including custom ones.** The pool
no longer relies on a fixed list:

1. The plugin reads the app's provider table — `~/.pi-desktop/pi.sqlite`,
   `providers`, **read-only, one SELECT**, and never the `secret_ref` column. It
   does that at load, from the panel's overview poll, on a timer, and whenever you
   press **Sync** (or call `keypool.sync`).
2. Each usable row becomes a pool: `name + " key pool"`, its `base_url`, its
   `api_style`, and the model ids you already have persisted for it.
3. The manifest's provider block is rebuilt from that list whenever it changed,
   and the merged catalogue is declared to the host at load where the build
   exposes `pi.provider.register`. Add a provider in Settings with any base URL
   and it gets a pool card without touching this source tree — see [When your
   provider list changes](#when-your-provider-list-changes) for what takes effect
   without a reload.

**The committed `manifest.json` declares the curated starters only.** A provider
that came from the app's provider table exists on *your* machine and nowhere else:
shipping its id would leave every other install with a card the running host cannot
resolve, and connecting it fails with "Unknown key pool provider". So a synced
provider is runtime-only — declared to the host at load, written to the local
`manifest.json` so a restart still reads it, and never part of the file in this
repository. `test/manifest.test.js` fails if a `p_…` id is committed.

**The card id never moves.** For an endpoint the catalogue knows, the card keeps
the endpoint-derived id (`openrouter`, `openai`, …) whichever side of the app the
provider was configured on. An endpoint it does not know uses `p_` plus the app's
provider id with punctuation stripped. Renaming a provider therefore never orphans
the keys in its pool, and neither does adding or removing the app's own provider
row — an id that moved would strand the keys, the host's provider row and its
stored OAuth credential all at once.

### Why one vendor can show up twice

The pool *replaces* a provider; it is not a second key slot beside it. So both
entries stay in Settings, and only one of them rotates:

| Entry | Auth | Keys |
| --- | --- | --- |
| `OpenRouter` — the one you added yourself | `api_key_and_base_url` | one; the host keeps it and never shows it to a plugin |
| `OpenRouter key pool` — this plugin | `oauth` | every key you put in the pool |

The move is: add keys to the pool, then press **Connect key pool**, then disable
the original provider so the model picker stops offering one endpoint twice.
The order matters — connecting a pool that holds no keys is refused with that
same instruction.

The pool's own model list is the union of the models this plugin declares for that
endpoint and the models bound to the app's row, curated ids first. Mirroring the
app's row alone is not enough: a native OpenRouter entry carrying a single preview
model (`stealth/…`) would otherwise replace four usable OpenRouter models with it,
leaving the pool nothing to choose from.

An install that already had a host provider row created for an older id can show
that row as an extra card whose **Connect** is refused — the host will not run OAuth
for a provider the plugin no longer declares, and a plugin cannot delete host rows.
Remove such a row in Settings; any keys it held are adopted into the card that is
served. After this change the id no longer moves, so no new ones appear.

`lib/catalogue.json` holds the built-in suggestions used on a fresh install
(`openai`, `anthropic`, `google`, `openrouter`, `groq`, `xai`, `mistral`,
`deepseek`, `nvidia`); endpoints and model ids there were taken from the app's own
`models.dev` catalogue rather than from memory. Rows that cannot back a pool
(disabled, no endpoint, no models, or owned by this plugin) are skipped rather
than guessed at.

Keys you added to a pool before the app had a provider on that endpoint are moved
into the surviving pool on the next sync — the replaced file is deleted only once
every key is present in the new one, so an interrupted run leaves the originals
where they were.

The model list on each card is what you can pick from in Settings — the host only
resolves models a provider declared.

```
node tools/build-manifest.js          # re-sync + rewrite the manifest now
```

## Data and security

- Keys live in the plugin's data directory, one JSON file per provider, written
  with mode `0600` via temp file + rename. On Windows the POSIX mode bits are
  advisory; the file sits in your user profile like the rest of the plugin data.
- **This is plaintext at rest.** The plugin cannot reach the OS keychain. If that
  is not acceptable for your threat model, do not use this plugin for those keys.
- A key is only ever sent to the endpoint printed on its card. Probes put the
  credential in a request header, never in the URL, because the host records
  outbound URLs in its audit log.
- A key is shown as `sha256:1a2b3c` — the first six hex characters of the SHA-256
  of the secret, and nothing else. No prefix, no suffix, no length: the digest is
  what tells two keys of a pool apart in the panel, in `keypool_status` rows and in
  every `overview` payload, and it cannot be turned back into the key (a truncated
  cryptographic hash is not reversible, and six hex characters are 24 bits of
  identity, not information about the secret). No key is ever written to a log
  line, a transcript or a tool result.
- The agent tools can read pool state and change enablement/strategy. They
  **cannot add or reveal a key**: that only happens through the panel, where you
  are the one typing.
- Permissions asked for: `provider.register`, `provider.oauth`, `ui.panel`,
  `agent.tool.register`, `net.fetch`, `net.anyHost`. `net.anyHost` is what lets a
  pool point at your own gateway or a regional endpoint; a fixed domain list
  would silently break custom base URLs.

## Agent tools

`keypool_status` (low risk) — per provider: key count, ready/benched split, each
key's state, cooldown, assignments, remaining budget, last probe status, and
`connected` — whether PI-Desktop holds a credential for the pool, which is what
decides if the card can serve at all (`null` when that cannot be read). Pass
`providerId` to report a single pool.

`keypool_manage` (medium risk) — `status`, `enable`, `disable`, `resetCooldown`,
`setStrategy`, always for one explicit `providerId`.

## Development

```
node --test "test/*.test.js"           # every suite
node --test test/pool.test.js          # engine, batch parsing, header parsing, probe building
node --test test/integration.test.js   # the real main.js against a stub host
node --test test/host-contract.test.js # the shapes the shipped host actually sends
node --test test/manifest.test.js      # manifest conformance the host enforces
node --test test/sync.test.js          # provider-table sync and the manifest builder
node --test test/accounts.test.js      # session affinity and the commit rule
node --test test/storage.test.js       # quarantine/recover, retrying atomic replace
node --test test/probe-race.test.js    # a probe that lands after its key changed
node --test test/defects.test.js      # the regressions a real-host pass found
node --test test/lock.test.js          # the lock: live owners keep it, reclaim is owner-aware
node --test test/docs.test.js          # the claims this README makes about loss and locks
```

All of them are offline: no network, no clock dependence, no real key files.

```
lib/pool.js        rotation engine — pure functions over a JSON pool
lib/ratelimit.js   rate-limit header normalisation
lib/probe.js       probe request building + result classification
lib/storage.js     synchronous, atomic pool persistence
lib/owner-lock.cjs the pool-file lock: owner identity, rename-and-verify reclaim
lib/durable-file.cjs  byte-synced copy of shared/durable-file.cjs (reads, atomic replace)
lib/presets.js     upstream catalogue (drives the manifest and the probes)
main.js            host integration: credentials, panel bridge, tools
renderer/          the full panel
views/             the sidebar dock (views/index.html + dock.css + dock.js)
test/              the suites above
```

The engine is deliberately separate from the host: `selectKey(pool, now)` takes
the clock as an argument, which is why the cooldown and backoff rules can be
tested against fixed timestamps instead of sleep() calls.

## Session affinity and the commit rule

Two rules from prodex's provider routing apply on top of the rotation strategies:

- **A session keeps its key.** When the host identifies the session (`sessionId`,
  `sessionKey` or `conversationId` on the OAuth hook), the key that served it is
  remembered per provider — on disk, in the pool file — and reused on later requests
  while it stays eligible. That keeps a provider's prompt cache warm across turns.
- **No rotation after commit.** When a request arrives with `committed: true`, the key
  it started on is reused only when the session has a known, eligible affinity.
  Missing identity, missing affinity, and replacement or removal of the pinned credential
  are refusals, not permission to borrow the last credential used by another session.
  A retry starts a fresh request and may land on another key.

Provider migration preserves cooldown and observed quota constraints instead of treating
a migrated credential as new. Session pins are not transferred across provider IDs.
The host supplies session-level identity; this does not certify per-request identity
when the host runs overlapping responses within one session.

Fresh requests still rotate per the provider's strategy. Eligibility gates (disabled,
cooling down, out of quota) always win: no strategy can select a benched key.

## Controls

Each provider card carries:

- **Add keys** — opens a form that takes one key per line, so a batch of keys can be
  pasted at once. A label (optional, numbered when several keys arrive together) and a
  weight ride along with them.
- **Show keys / Hide keys** — collapses the key list; the choice is remembered per
  provider across reloads.
- **Probe all** — probes every key in the pool once.

Every key row also has **Probe**, **Disable/Enable**, **Clear bench** (when benched) and
**Remove**.

## Key health

Keys are painted with a traffic light, both per row and as a proportional bar above the
list:

| Colour | Meaning |
| --- | --- |
| Green | Working: the key can serve a request right now. |
| Orange | Cooling down or out of budget: benched by a 429/quota, recovers on its own (the countdown is in the badge). |
| Red | Dead: the provider rejected the credential (HTTP 401/403) or the key was switched off. Waiting will not help — replace it or re-enable it. |

The dock shows the same colours as dots, with the counts in its tooltip.

## Collapsing

Each card header collapses the pool to one row — name, health dots, ready count —
and the choice is remembered per provider. A collapsed card still tells you whether
the pool is healthy.

## Getting keys back out

Three explicit actions. Nothing is revealed by default, and no key is ever logged:

- **Click the fingerprint** (`k1 · sk-…k1`) to show the key for 20 seconds, then it
  locks itself again.
- **Copy** puts one key on the clipboard.
- **Copy all** copies every enabled key of that provider as `label<TAB>key`, one per line.

The main process logs that a reveal or export happened — never the value.

## Editing a key

**Edit** opens a sheet with label, weight, an enabled switch, and an optional
replacement key. Replacing the credential clears the old cooldown, backoff and
quota, because all three described the old key.

## Honest numbers

A budget is shown only once a probe or a provider response actually reported one.
Until then the row says `unknown` and no meter is drawn: absent is never rendered
as zero. (The old code coerced `null` through `Number()`, which is how an unprobed
key ended up claiming "0 left".)

### Partial provider migration

The destination stores bounded, opaque per-key migration receipts in the same
atomic write as transferred credentials. Only successfully transferred source
keys are drained. Failed transfers remain in the source pool. A restored source
copy or interrupted drain cannot reapply stale restrictions to a receipt-matched
destination key. Receipts for a source are released after its primary and backup
are removed. This is cooperative crash recovery, not an atomic transaction
across two independent filesystem documents. Backups and receipt digests are
private operational data.

### Recovering a missing custom-provider configuration

If `providers.json` disappears and its backup is restored, the pool writes
`providers.json.recovery-pending` before publishing the restored file. Custom
credentials stay blocked, including after restarting the plugin. The backup may
describe an older endpoint. Stop the plugin, inspect and correct every restored
provider's URL and API style, recover any quarantined configuration, and archive
the recovery-pending marker outside the data directory only after confirming the
destinations. Restart or refresh the catalogue. A normal first run without a
provider file or backup does not require this acknowledgement.
