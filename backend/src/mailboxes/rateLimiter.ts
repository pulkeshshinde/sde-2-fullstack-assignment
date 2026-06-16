import { redis } from '../config/redis';
import { pool } from '../config/db';
import type { RowDataPacket } from 'mysql2';

export interface Mailbox {
  id: number;
  user_id: number;
  email: string;
  daily_limit: number;
  hourly_limit: number;
}

export type LimitReason = 'daily' | 'hourly';
export type CheckResult =
  | { allowed: true }
  | { allowed: false; reason: LimitReason };

export function dayKey(mailboxId: number, now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  return `rl:daily:${mailboxId}:${y}-${m}-${d}`;
}

export function hourKey(mailboxId: number, now = new Date()): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, '0');
  const d = String(now.getUTCDate()).padStart(2, '0');
  const h = String(now.getUTCHours()).padStart(2, '0');
  return `rl:hourly:${mailboxId}:${y}-${m}-${d}T${h}`;
}

export async function getMailbox(mailboxId: number): Promise<Mailbox | null> {
  const [rows] = await pool.execute<RowDataPacket[]>(
    'SELECT id, user_id, email, daily_limit, hourly_limit FROM mailboxes WHERE id = ?',
    [mailboxId],
  );
  return (rows[0] as Mailbox) ?? null;
}

/**
 * Lua script that atomically:
 *   1. Reads both counters
 *   2. Checks against limits
 *   3. Increments only if both limits have room
 *
 * Returns: "daily_exceeded" | "hourly_exceeded" | "ok"
 *
 * KEYS[1] = dayKey, KEYS[2] = hourKey
 * ARGV[1] = daily_limit, ARGV[2] = hourly_limit
 */
const CHECK_AND_INCREMENT_LUA = `
local daily  = tonumber(redis.call('GET', KEYS[1])) or 0
local hourly = tonumber(redis.call('GET', KEYS[2])) or 0
local dlimit = tonumber(ARGV[1])
local hlimit = tonumber(ARGV[2])

if daily >= dlimit then return 'daily_exceeded' end
if hourly >= hlimit then return 'hourly_exceeded' end

local nd = redis.call('INCR', KEYS[1])
if nd == 1 then redis.call('EXPIRE', KEYS[1], 86400) end

local nh = redis.call('INCR', KEYS[2])
if nh == 1 then redis.call('EXPIRE', KEYS[2], 3600) end

return 'ok'
`;

/**
 * Atomically check whether the mailbox can send another email right now, and
 * if so, increment both counters. Uses a Lua script so the check+increment is
 * a single atomic operation — no TOCTOU window.
 *
 * Bug fixed: original code used separate GET + INCR calls (TOCTOU race).
 * Bug fixed: original used `> limit` instead of `>= limit` (off-by-one).
 */
export async function checkAndIncrement(mailboxId: number): Promise<CheckResult> {
  const mailbox = await getMailbox(mailboxId);
  if (!mailbox) return { allowed: false, reason: 'daily' };

  const dKey = dayKey(mailboxId);
  const hKey = hourKey(mailboxId);

  const result = await (redis as unknown as {
    eval(script: string, numkeys: number, ...args: string[]): Promise<string>;
  }).eval(
    CHECK_AND_INCREMENT_LUA,
    2,
    dKey,
    hKey,
    String(mailbox.daily_limit),
    String(mailbox.hourly_limit),
  );

  if (result === 'daily_exceeded') return { allowed: false, reason: 'daily' };
  if (result === 'hourly_exceeded') return { allowed: false, reason: 'hourly' };
  return { allowed: true };
}

export interface QuotaSnapshot {
  mailboxId: number;
  email: string;
  daily: { used: number; limit: number };
  hourly: { used: number; limit: number };
}

export async function readQuota(mailboxId: number): Promise<QuotaSnapshot | null> {
  const mailbox = await getMailbox(mailboxId);
  if (!mailbox) return null;

  const dKey = dayKey(mailboxId);
  const hKey = hourKey(mailboxId);

  // Bug fixed: original SET without EXPIRY meant keys lived forever.
  // Use GET only — if key doesn't exist, count is 0; no need to SET it.
  const [dailyRaw, hourlyRaw] = await redis.mget(dKey, hKey);

  return {
    mailboxId,
    email: mailbox.email,
    daily: { used: parseInt(dailyRaw ?? '0', 10), limit: mailbox.daily_limit },
    hourly: { used: parseInt(hourlyRaw ?? '0', 10), limit: mailbox.hourly_limit },
  };
}

/**
 * Approximate remaining budget for a mailbox. Used by the resume code path.
 */
export async function remainingBudget(mailboxId: number): Promise<{
  daily: number;
  hourly: number;
} | null> {
  const snapshot = await readQuota(mailboxId);
  if (!snapshot) return null;
  return {
    daily: Math.max(0, snapshot.daily.limit - snapshot.daily.used),
    hourly: Math.max(0, snapshot.hourly.limit - snapshot.hourly.used),
  };
}
