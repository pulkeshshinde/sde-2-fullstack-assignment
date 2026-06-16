# AI_USAGE.md

## Tools used

**Claude (Anthropic)** — primary assistant throughout. Used for:
- Initial code review pass (fed each file, asked for a structured bug list)
- Drafting the Lua script for atomic rate-limit check+increment
- First draft of `resumeSequence` implementation
- Drafting test scaffolding for the rate limiter

**No Copilot / Cursor** — worked in a plain editor; all AI interaction was
through the chat interface.

---

## Prompts that worked well

### 1. Structured bug review

> "Here are the backend source files for an email sequencing tool. Read them
> carefully and list every correctness bug, concurrency issue, security issue,
> and risky pattern you can find. For each one, tell me the exact file and line,
> what's wrong, and when it manifests. Don't skip subtle ones."

This produced a solid first-pass list covering the off-by-one in the loop,
the rate-limiter TOCTOU, and the missing `* 1000`. What made it work was
being explicit about *categories* (correctness, concurrency, security) and
asking for *manifestation conditions*, which forced specificity rather than
vague "this could be better" commentary.

### 2. Lua script for atomic increment

> "I need to replace a Redis GET + check + INCR sequence with an atomic
> operation. Write a Lua script for ioredis that reads two counters (daily and
> hourly), checks them against limits passed as ARGV, and only increments both
> if neither limit is exceeded. Return a string: 'daily_exceeded',
> 'hourly_exceeded', or 'ok'."

Got a clean, correct Lua script on the first try. The key was specifying the
return protocol explicitly (string enum) rather than letting AI pick a return
format — this made the calling code simple to write.

---

## Where AI led me astray

### Resume implementation — wrong anchor logic

When I asked Claude to implement `resumeSequence`, the first draft chained steps
*relative to each other*: step 2's `scheduled_at` was computed as
`step1.scheduled_at + step2.delay_days`. This looks intuitive but contradicts
the spec, which says delay_days is "measured from now (not from the original
schedule)".

The code was plausible and the logic was internally consistent — I almost
missed it. I caught it by re-reading the spec line:

> "the step's `delay_days` measured from 'now' (not from the original schedule)"

The AI's version treated `delay_days` as relative to the previous step's fire
time (like a chain), whereas the spec means each step is independently anchored
to the resume moment. I rewrote the anchor logic to use a single `now` base for
all steps per prospect, with each step's offset computed independently.

This is a good example of AI producing code that is *internally consistent and
reasonable* but wrong because it didn't weight a specific phrase in the
requirements heavily enough. The fix was re-reading the spec myself rather than
asking AI to re-read it.
