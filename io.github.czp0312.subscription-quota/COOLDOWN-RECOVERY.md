# Quota cooldown ledger

When the host supplies a private plugin data directory, Subscription Quota
persists active HTTP 429 cooldowns and HTTP 503 Retry-After deadlines in
`quota-cooldowns.json`. A later request reads and validates the ledger before
using the network, even after a plugin reload. Manual refresh does not bypass a
known deadline. Identical concurrent requests still coalesce in the current
process.
The same ledger and `Retry-After` handling now also covers the OAuth token
endpoint (sign-in and refresh), so a rate-limited refresh is not re-sent on every
poll; the ledger stores only the request digest, never the refresh token. One
snapshot reads the ledger once (a single synchronous read) and shares it across
all of its requests.

The ledger is limited to 1024 active entries and 256 KiB. It records exact-request
digests, response statuses and retry deadlines; raw credentials, request URLs
and response bodies are not stored. Expired entries are removed on later writes,
and a shorter deadline cannot replace a longer active one. Treat digests and
deadlines as private operational metadata. Writes use the shared durable-file
implementation and a cooperative lock.

If the ledger is damaged or unavailable, polling fails closed. Preserve the file,
inspect the storage error and repair it without shortening a known server
deadline. Do not remove the ledger simply to circumvent rate limits. An abandoned
lock requires confirmation that its writer is stopped before operator recovery.

This is exact-request restart protection, not an account-wide or distributed
request reservation. Hosts lacking the data-directory capability use
process-local protection. A crash before a received server deadline is durably
recorded cannot be ruled out.

Explicit Retry-After hints have a seven-day safety ceiling, independent of the
six-hour local exponential-backoff cap. The same bounded deadline is used in
memory and in the ledger. Other accounts without a usable window or active
cooldown retain the base polling cadence; requests for a cooling account remain
blocked at its network boundary. Long panel timers are chained until the original
planned deadline rather than polling when a platform timer limit is reached.
