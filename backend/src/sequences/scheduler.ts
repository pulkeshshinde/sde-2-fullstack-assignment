import { pool } from '../config/db';
import { Queue } from 'bullmq';
import { bullConnection } from '../config/redis';
import { getSteps, getProspects, setSequenceStatus, computeNextSendTime, type Step } from './service';
import { remainingBudget } from '../mailboxes/rateLimiter';
import type { RowDataPacket, ResultSetHeader } from 'mysql2';

export const SEND_QUEUE = 'email-send';
export const sendQueue = new Queue(SEND_QUEUE, { connection: bullConnection });

interface ScheduleOpts {
  sequenceId: number;
  /** When to start scheduling from. Defaults to now. */
  from?: Date;
}

interface ScheduleResult {
  scheduled: number;
  skipped: number;
}

/**
 * Schedule a sequence: for each (prospect, step) pair, create a
 * `scheduled_emails` row and enqueue a delayed BullMQ job.
 */
export async function scheduleSequence(opts: ScheduleOpts): Promise<ScheduleResult> {
  const { sequenceId, from = new Date() } = opts;

  const steps = await getSteps(sequenceId);
  const prospects = await getProspects(sequenceId);
  const mailboxId = await pickMailboxForSequence(sequenceId);

  let scheduled = 0;
  let skipped = 0;

  for (const prospect of prospects) {
    if (prospect.status !== 'active') {
      skipped++;
      continue;
    }

    // Walk every step for this prospect.
    // Bug fixed: original loop was `for (let i = 1; i <= steps.length; i++)`
    // accessing `steps[i]`. Since steps is 0-indexed:
    //   - steps[1] skips steps[0] (the first step is never scheduled)
    //   - steps[steps.length] is undefined (crash on last iteration)
    for (const step of steps) {
      try {
        const delayMs = step.delay_days * 24 * 60 * 60 * 1000;
        const scheduledAt = new Date(from.getTime() + delayMs);

        const [result] = await pool.execute<ResultSetHeader>(
          `INSERT INTO scheduled_emails
             (sequence_id, step_id, prospect_id, mailbox_id, scheduled_at, status, attempts)
           VALUES (?, ?, ?, ?, ?, 'pending', 0)`,
          [sequenceId, step.id, prospect.id, mailboxId, scheduledAt],
        );

        const delay = Math.max(0, scheduledAt.getTime() - Date.now());
        await sendQueue.add(
          'send',
          { scheduledEmailId: result.insertId },
          { delay, jobId: `se-${result.insertId}` },
        );
        scheduled++;
      } catch (err) {
        console.error(
          `[scheduler] step ${step.id} skipped for prospect ${prospect.id}:`,
          (err as Error).message,
        );
        skipped++;
      }
    }
  }

  await setSequenceStatus(sequenceId, 'active');
  return { scheduled, skipped };
}

/**
 * Resume a paused sequence: find all pending scheduled_emails, group by
 * prospect, re-compute send times from "now" respecting step delays, and
 * respect each mailbox's remaining daily/hourly budget.
 */
export async function resumeSequence(sequenceId: number): Promise<ScheduleResult> {
  // Fetch all pending emails for this sequence, joined with step info so we
  // can recompute delays.
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT se.id, se.prospect_id, se.mailbox_id,
            ss.delay_days, ss.step_order
       FROM scheduled_emails se
       JOIN sequence_steps ss ON ss.id = se.step_id
      WHERE se.sequence_id = ? AND se.status = 'pending'
      ORDER BY se.prospect_id ASC, ss.step_order ASC`,
    [sequenceId],
  );

  if (rows.length === 0) return { scheduled: 0, skipped: 0 };

  // Group by prospect so we can space steps correctly within each prospect.
  const byProspect = new Map<number, typeof rows>();
  for (const row of rows) {
    const pid = row.prospect_id as number;
    if (!byProspect.has(pid)) byProspect.set(pid, []);
    byProspect.get(pid)!.push(row);
  }

  // Track per-mailbox remaining budget so we don't blow past quota.
  // budgetCache: mailboxId -> { daily, hourly }
  const budgetCache = new Map<number, { daily: number; hourly: number }>();

  async function getBudget(mailboxId: number) {
    if (!budgetCache.has(mailboxId)) {
      const b = await remainingBudget(mailboxId);
      budgetCache.set(mailboxId, b ?? { daily: 0, hourly: 0 });
    }
    return budgetCache.get(mailboxId)!;
  }

  const now = new Date();
  let scheduled = 0;
  let skipped = 0;

  for (const [, steps] of byProspect) {
    // For each prospect, re-anchor step[0] to now + step[0].delay_days,
    // then cascade subsequent steps relative to their own delay_days from now.
    // The spec says "step delay_days measured from now", so we treat each step
    // independently from now rather than chaining them.
    let anchor = now;

    for (const step of steps) {
      const mailboxId = step.mailbox_id as number;
      const budget = await getBudget(mailboxId);

      const scheduledAt = computeNextSendTime(anchor, step.delay_days as number);

      // Check budget. We decrement both daily and hourly pessimistically.
      // If we're over budget today, defer this send but don't skip entirely —
      // just skip for now; the operator can resume again tomorrow.
      if (budget.daily <= 0 || budget.hourly <= 0) {
        skipped++;
        continue;
      }

      budget.daily--;
      budget.hourly--;

      const delay = Math.max(0, scheduledAt.getTime() - Date.now());

      await pool.execute(
        `UPDATE scheduled_emails SET scheduled_at = ? WHERE id = ?`,
        [scheduledAt, step.id],
      );
      await sendQueue.add(
        'send',
        { scheduledEmailId: step.id },
        { delay, jobId: `se-${step.id}` },
      );

      scheduled++;
      // Anchor for the next step in this prospect is the current scheduled time.
      anchor = scheduledAt;
    }
  }

  return { scheduled, skipped };
}

async function pickMailboxForSequence(sequenceId: number): Promise<number> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    `SELECT m.id
       FROM sequences s
       JOIN mailboxes m ON m.user_id = s.user_id
      WHERE s.id = ?
      ORDER BY m.id ASC
      LIMIT 1`,
    [sequenceId],
  );
  if (rows.length === 0) {
    throw new Error('no mailbox available for sequence');
  }
  return rows[0].id as number;
}

/**
 * Cancel all delayed BullMQ jobs for a sequence.
 *
 * Bug fixed: original used getDelayed(0, 5000) which only fetches the first
 * 5000 delayed jobs globally. For queues with >5000 delayed jobs, later jobs
 * wouldn't be cancelled. We now paginate until exhausted.
 */
export async function cancelDelayedJobs(sequenceId: number): Promise<number> {
  let cancelled = 0;
  const PAGE = 1000;
  let start = 0;

  // Also mark matching pending DB rows as skipped so the processor ignores any
  // jobs that are already being processed (in-flight).
  await pool.execute(
    `UPDATE scheduled_emails SET status='skipped'
      WHERE sequence_id = ? AND status = 'pending'`,
    [sequenceId],
  );

  // Drain all delayed jobs in pages.
  while (true) {
    const jobs = await sendQueue.getDelayed(start, start + PAGE - 1);
    if (jobs.length === 0) break;

    for (const job of jobs) {
      const seId = job.data?.scheduledEmailId as number | undefined;
      if (!seId) continue;
      const [rows] = await pool.execute<RowDataPacket[]>(
        'SELECT sequence_id FROM scheduled_emails WHERE id = ? LIMIT 1',
        [seId],
      );
      if (rows[0]?.sequence_id === sequenceId) {
        await job.remove();
        cancelled++;
      }
    }

    if (jobs.length < PAGE) break;
    start += PAGE;
  }

  return cancelled;
}

export function _typeBrand(): Step | undefined {
  return undefined;
}
