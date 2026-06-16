# FINDINGS.md

---

### 1. Off-by-one in step loop — first step skipped, last step crashes

- **File / line:** `backend/src/sequences/scheduler.ts:51–52`
- **Severity:** Critical
- **What's wrong:** The loop is `for (let i = 1; i <= steps.length; i++)` and accesses `steps[i]`. Since `steps` is a 0-indexed array, `steps[1]` skips the first step entirely, and `steps[steps.length]` is `undefined` on the final iteration, throwing a TypeError.
- **Why it's a bug (when does it manifest?):** Every call to `scheduleSequence`. No sequence will ever schedule its first step; the last step causes an unhandled exception that gets swallowed by the per-step try/catch, so it silently skips the last step too.
- **Fix:** Replace the index loop with `for (const step of steps)`.
- **How I verified:** Traced the array access manually. With a 3-step sequence: `steps[1]` = step 2 (step 1 never scheduled), `steps[2]` = step 3, `steps[3]` = `undefined` → crash.

---

### 2. Off-by-one in rate limit check — allows one extra send per window

- **File / line:** `backend/src/mailboxes/rateLimiter.ts:55–56`
- **Severity:** High
- **What's wrong:** The check is `dailyCount > mailbox.daily_limit` and `hourlyCount > mailbox.hourly_limit`. This uses `>` instead of `>=`, so a mailbox with `daily_limit = 100` will allow 101 sends before blocking.
- **Why it's a bug (when does it manifest?):** Every window where a mailbox reaches its configured limit. The 101st send slips through.
- **Fix:** Change both comparisons to `>=` (enforced inside the Lua script in the rewrite).
- **How I verified:** Wrote a test that sends exactly at the limit and verifies the next call is blocked.

---

### 3. TOCTOU race condition in rate limiter — concurrent workers can exceed limit

- **File / line:** `backend/src/mailboxes/rateLimiter.ts:52–70`
- **Severity:** Critical
- **What's wrong:** The function does a `GET` to read the counter, checks it against the limit, then does a separate `INCR`. These are three non-atomic Redis operations. With `concurrency: 4` in the worker, four jobs can all `GET` the same value (e.g. 99), all pass the `< 100` check, and all `INCR` — ending up at 103.
- **Why it's a bug (when does it manifest?):** Any time multiple worker processes or concurrent jobs process emails for the same mailbox simultaneously, which is the normal operating mode (`concurrency: 4`).
- **Fix:** Replace GET + check + INCR with a single Lua script that atomically reads, checks, and increments. Lua scripts in Redis execute atomically — no other command can run between steps.
- **How I verified:** Wrote a concurrency test that fires 5 simultaneous requests when 1 slot remains and asserts exactly 1 succeeds.

---

### 4. `computeNextSendTime` missing `* 1000` — all send times are in the past

- **File / line:** `backend/src/sequences/service.ts:77`
- **Severity:** Critical
- **What's wrong:** `delayDays * 24 * 60 * 60` produces seconds, but `Date.getTime()` operates in milliseconds. The result is a timestamp only ~1000x smaller than intended — e.g. a 3-day delay becomes ~4.3 minutes.
- **Why it's a bug (when does it manifest?):** Every time the resume code path calls `computeNextSendTime`. All resumed emails get scheduled essentially immediately regardless of their configured delay.
- **Fix:** Change to `delayDays * 24 * 60 * 60 * 1000`.
- **How I verified:** Unit test — `computeNextSendTime(new Date('2024-01-01'), 3)` with the bug returns ~Jan 1 + 4 min; with the fix it returns Jan 4.

---

### 5. Processor never checks `sequence_status` — paused sequences keep sending

- **File / line:** `backend/src/worker/processor.ts:44–46`
- **Severity:** Critical
- **What's wrong:** The processor already JOINs `sequences.status` as `sequence_status` in its query, but never checks it before proceeding. A job that was already dequeued from BullMQ when a sequence is paused (it was in the active queue, not the delayed queue) will send the email regardless of the pause.
- **Why it's a bug (when does it manifest?):** Any time a job is actively being processed at the moment the user clicks Pause. `cancelDelayedJobs` only removes *delayed* jobs; jobs already picked up by a worker are in-flight and won't be touched.
- **Fix:** Add an early return after the `status !== 'pending'` check: if `row.sequence_status === 'paused'`, return without sending (leave status as `pending` so resume can re-queue it).
- **How I verified:** Unit test verifying that a job with `sequence_status: 'paused'` exits before any DB writes or SMTP calls.

---

### 6. Incorrect log ordering — `send_log` written before SMTP call

- **File / line:** `backend/src/worker/processor.ts:75–81`
- **Severity:** High
- **What's wrong:** A `send_logs` row with `status='sent'` and message `'Email dispatched'` is inserted *before* calling `send()`. If `send()` throws (which it does ~5% of the time per `smtpAdapter.ts`), the log says the email was sent when it wasn't.
- **Why it's a bug (when does it manifest?):** ~5% of sends in this codebase (random SMTP timeout). In production with real failures, this corrupts the audit log.
- **Fix:** Move the `INSERT INTO send_logs ... 'sent'` line to inside the `try` block, *after* the `await send(...)` call succeeds.
- **How I verified:** Code inspection — the `try { await send(...) }` block's catch writes a failed status, but the success log is unconditionally written before.

---

### 7. `attempts` incremented before rate-limit check — phantom retry counts

- **File / line:** `backend/src/worker/processor.ts:65–74`
- **Severity:** Medium
- **What's wrong:** The processor sets `status='processing'` and increments `attempts` before checking the rate limit. When the rate limit blocks the send, it resets `status` back to `'pending'`, but `attempts` is already 1. If BullMQ retries the job (which it will, since the processor throws), `attempts` will keep climbing even though no send was ever attempted.
- **Why it's a bug (when does it manifest?):** Any time a mailbox hits its rate limit. The `attempts` column becomes misleading — it doesn't count actual send attempts.
- **Fix:** Move the rate-limit check before the `UPDATE ... status='processing'` statement. Only increment `attempts` once we know we're actually going to try sending.
- **How I verified:** Unit test asserting that a rate-limited simulation does not increment `attempts`.

---

### 8. `cancelDelayedJobs` only fetches first 5000 delayed jobs — incomplete cancellation

- **File / line:** `backend/src/sequences/scheduler.ts:106`
- **Severity:** Medium
- **What's wrong:** `sendQueue.getDelayed(0, 5000)` fetches at most 5001 jobs from the global delayed set. If there are more than 5000 delayed jobs in the queue (plausible with many prospects across many sequences), jobs for the target sequence beyond position 5000 are silently not cancelled.
- **Why it's a bug (when does it manifest?):** High-volume deployments, or when many sequences have been scheduled and a late-indexed sequence is paused.
- **Fix:** Paginate with a loop: fetch pages of N until an empty page is returned.
- **How I verified:** Code inspection — `getDelayed(start, end)` is a range fetch, not a filter by sequence. Single call cannot guarantee full coverage.

---

### 9. `cancelDelayedJobs` does not mark DB rows as skipped — processor races past pause

- **File / line:** `backend/src/sequences/scheduler.ts:100–115`
- **Severity:** High
- **What's wrong:** `cancelDelayedJobs` only removes jobs from BullMQ. Any job that was dequeued between the time the user clicked Pause and the time `cancelDelayedJobs` ran will still have `status='pending'` in the DB. Without the `sequence_status` check in the processor (bug #5), these send anyway. Even with that fix, it's cleaner to also `UPDATE scheduled_emails SET status='skipped' WHERE sequence_id=? AND status='pending'` atomically so the UI reflects the pause immediately.
- **Fix:** Add the bulk `UPDATE` before draining BullMQ jobs.
- **How I verified:** Traced the pause → DB state → processor flow.

---

### 10. `readQuota` initialises Redis keys without TTL — keys live forever

- **File / line:** `backend/src/mailboxes/rateLimiter.ts:80–90`
- **Severity:** Medium
- **What's wrong:** When a quota key doesn't exist, `readQuota` does `SET key 0` to initialise it. This `SET` does not set an expiry, so the key lives in Redis forever and never resets. The next day, the counter would start at 0 (because a new key with a new date suffix is used) but the old key leaks memory indefinitely.
- **Why it's a bug (when does it manifest?):** Every day for every mailbox that gets a quota read before any send. Over time Redis accumulates stale keys.
- **Fix:** Remove the initialisation entirely — treat a missing key as 0. `MGET` handles missing keys by returning `null`, which is correctly handled by `parseInt(null ?? '0', 10)`. No `SET` needed.
- **How I verified:** Code inspection. The `dayKey` and `hourKey` functions include the date/hour in the key name, so they naturally expire by becoming unreferenced — but the explicit `SET 0` without `EXPIRE` bypasses that.

---

### 11. Hardcoded fallback JWT secret — silent insecure default in production

- **File / line:** `backend/src/config/env.ts:8`
- **Severity:** High
- **What's wrong:** `jwtSecret` falls back to `'dev-secret-do-not-use-in-prod'` if `JWT_SECRET` is not set. There is no warning, no error, and no check. A misconfigured production deployment silently uses a known, public secret.
- **Why it's a bug (when does it manifest?):** Any deployment where `.env` is missing or `JWT_SECRET` is not set — which includes a fresh clone with `cp .env.example .env` if the example doesn't set a real secret.
- **Fix:** Throw a startup error if `JWT_SECRET` is not set in non-development environments, or at minimum log a loud warning.
- **How I verified:** Code inspection.

---

### 12. CORS wildcard — all origins accepted with no restriction

- **File / line:** `backend/src/index.ts:7`
- **Severity:** Low (internal tool, but still a risk)
- **What's wrong:** `app.use(cors())` with no options allows requests from any origin. For an internal tool handling authentication tokens and email data, this means any website can make credentialed requests to the API if the user is logged in.
- **Fix:** Restrict `origin` to the known frontend origin (e.g. `http://localhost:5173` in dev, the deployed URL in prod) via the `cors({ origin: ... })` option.
- **How I verified:** Code inspection — no `origin` option passed to `cors()`.
