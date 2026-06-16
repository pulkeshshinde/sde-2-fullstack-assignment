# DECISIONS.md

## Pause / Resume trade-offs

### What "pause" means for in-flight jobs

BullMQ's `getDelayed()` only covers jobs sitting in the delayed set — jobs that
have already been picked up by a worker (status: active in Bull's internal
queue) cannot be removed. This means there is an unavoidable race window
between when the user clicks Pause and when the worker finishes the job it is
currently executing.

I handle this at two layers:

1. **DB-first cancel:** Before draining BullMQ, `cancelDelayedJobs` issues
   `UPDATE scheduled_emails SET status='skipped' WHERE sequence_id=? AND status='pending'`.
   This means the processor — which re-reads the row from DB — will see
   `status != 'pending'` and exit immediately, even if its BullMQ job was
   already dequeued.

2. **sequence_status guard in processor:** The processor now checks
   `sequence_status === 'paused'` before any side effects. This catches the
   narrower race where the job was dequeued after the DB update but before the
   processor read the row.

Together these two layers close the window to a very small period (the time
between the processor reading the row and calling `checkAndIncrement`). That
sub-window cannot be closed without distributed transactions, which is
disproportionate for this tool.

### Resume: "from now" vs "from original schedule"

The spec says delay_days should be measured from "now", not from the original
schedule date. I follow this literally: each step's `scheduled_at` is
`now + step.delay_days * 24h`. Steps are not chained off each other within a
prospect — each is independently anchored to the resume time. This matches the
stated requirement and is simpler to reason about.

Alternative I considered: chain steps so step 2 fires `step2.delay_days` after
step 1. This mirrors the original scheduling logic but means a prospect who
paused mid-sequence would see compressed timings. I rejected it because the
spec is explicit about "from now."

### Budget enforcement on resume

`remainingBudget()` is called once per mailbox per resume operation and
cached in a local map. This is an approximation — the budget can change
between the time we read it and the time the job actually fires. I judged this
acceptable because:

- The rate limiter in the processor is the true enforcement point.
- Over-scheduling by a small amount (race between resume and active sends) is
  harmless — the processor will rate-limit those jobs and BullMQ will retry.
- Under-scheduling (being too conservative) would leave prospects without
  emails, which is worse.

Jobs that exceed the budget are counted as `skipped` in the response. They are
NOT permanently skipped in the DB — their status remains `pending`. An operator
can resume again the next day.

---

## Mailbox Quota UI trade-offs

### Refresh strategy: polling every 30 seconds

Options considered:

| Strategy | Pros | Cons |
|---|---|---|
| Manual refresh only | Simple, no load | Stale data; user has to remember |
| SSE / WebSocket | Real-time | Requires server changes; overkill for quota |
| Short poll (5 s) | Near-real-time | Unnecessary DB+Redis load for slowly-changing data |
| Poll every 30 s | Fresh enough; low load | Up to 30 s stale |

Quota changes only when emails are sent (worker fires) or when the hour/day
rolls over. The worker processes jobs with a concurrency of 4, so the fastest
it can drain a queue is ~4 emails per ~300 ms SMTP latency ≈ ~13 sends/second.
Quota numbers change meaningfully over seconds to minutes, not milliseconds.
30 seconds is fresh enough for an operator watching the dashboard and produces
negligible load.

### Per-card fetch vs. single endpoint

Each `MailboxCard` fetches its own quota independently. This avoids needing a
"batch quota" endpoint that doesn't exist yet, and isolates failures — a single
mailbox returning 404 doesn't blank the whole page. The trade-off is N requests
per refresh cycle instead of 1. With typical mailbox counts (< 20), this is
fine. If it becomes a concern, a `GET /mailboxes/quotas` batch endpoint could
replace this.

### Staleness indicator

The header shows "last updated HH:MM:SS" so the operator always knows how fresh
the data is. This is more honest than hiding the refresh mechanism.

---

## What I'd change with another day

1. **Batch quota endpoint** — `GET /mailboxes/quotas` returning all mailboxes'
   quotas in one query, replacing N individual fetches.
2. **Resume idempotency** — track a `resumed_at` timestamp on sequences so
   re-resuming without having sent anything doesn't re-anchor times to the new
   "now."
3. **Proper BullMQ job removal during pause** — use Bull's `obliterate` or a
   custom job name pattern to avoid the O(N) linear scan of all delayed jobs.
4. **`JWT_SECRET` startup validation** — throw on boot if the secret is the
   dev default and `NODE_ENV=production`.
5. **`scheduleSequence` idempotency** — currently calling it twice on the same
   sequence creates duplicate `scheduled_emails` rows. Should check for
   existing pending rows or use `INSERT IGNORE`.

---

## Things I noticed but consciously did not fix

- **No `seed.sql`** was provided. I reviewed `schema.sql` only. The README says
  Alice's first sequence is pre-scheduled — I haven't validated the seed data
  integrity.
- **`smtpAdapter.ts` 5% random failure** — this is intentional test behaviour.
  BullMQ's default retry policy will handle it. I didn't add retry
  configuration because it wasn't in scope and the defaults are reasonable.
- **No `prospects` API** — there's no endpoint to add prospects to a sequence.
  Noticed but out of scope for this assignment.
- **`scheduledEmailRouter` has no ownership check** — `GET /scheduled-emails/:id`
  doesn't verify the authenticated user owns that email. A user could enumerate
  other users' scheduled emails by ID. Noted; not fixed to keep changes minimal.
