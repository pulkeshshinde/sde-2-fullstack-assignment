import { useEffect, useState, useCallback } from 'react';

interface QuotaSnapshot {
  mailboxId: number;
  email: string;
  daily: { used: number; limit: number };
  hourly: { used: number; limit: number };
}

interface Mailbox {
  id: number;
  email: string;
}

const API = import.meta.env.VITE_API_URL ?? 'http://localhost:4000';
const REFRESH_INTERVAL_MS = 30_000; // 30 s — quota changes only when emails send

function getToken(): string | null {
  return localStorage.getItem('token');
}

function authHeaders(): HeadersInit {
  const t = getToken();
  return t ? { Authorization: `Bearer ${t}` } : {};
}

function pct(used: number, limit: number): number {
  if (limit === 0) return 0;
  return Math.round((used / limit) * 100);
}

function UsageBar({ used, limit, label }: { used: number; limit: number; label: string }) {
  const percent = pct(used, limit);
  const warn = percent >= 80;
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
        <span style={{ fontSize: 13, color: '#555' }}>{label}</span>
        <span
          style={{
            fontSize: 13,
            fontWeight: 600,
            color: warn ? '#c0392b' : '#333',
          }}
        >
          {used} / {limit}
          {warn && (
            <span
              title="Usage ≥ 80% of limit"
              style={{ marginLeft: 6, color: '#c0392b' }}
              aria-label="Warning: usage is high"
            >
              ⚠️
            </span>
          )}
        </span>
      </div>
      <div
        style={{
          height: 8,
          borderRadius: 4,
          background: '#e9ecef',
          overflow: 'hidden',
        }}
      >
        <div
          role="progressbar"
          aria-valuenow={percent}
          aria-valuemin={0}
          aria-valuemax={100}
          style={{
            height: '100%',
            width: `${Math.min(percent, 100)}%`,
            background: warn ? '#e74c3c' : '#3498db',
            borderRadius: 4,
            transition: 'width 0.4s ease',
          }}
        />
      </div>
      <div style={{ fontSize: 11, color: '#999', marginTop: 2 }}>{percent}% used</div>
    </div>
  );
}

function MailboxCard({ mailboxId }: { mailboxId: number }) {
  const [quota, setQuota] = useState<QuotaSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchQuota = useCallback(async () => {
    try {
      const res = await fetch(`${API}/mailboxes/${mailboxId}/quota`, {
        headers: authHeaders(),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: QuotaSnapshot = await res.json();
      setQuota(data);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [mailboxId]);

  useEffect(() => {
    fetchQuota();
    const id = setInterval(fetchQuota, REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, [fetchQuota]);

  if (error) {
    return (
      <div
        style={{
          padding: 16,
          borderRadius: 8,
          border: '1px solid #f5c6cb',
          background: '#fff5f5',
          color: '#c0392b',
          fontSize: 13,
        }}
      >
        Failed to load quota for mailbox {mailboxId}: {error}
      </div>
    );
  }

  if (!quota) {
    return (
      <div
        style={{
          padding: 20,
          borderRadius: 8,
          border: '1px solid #e0e0e0',
          background: '#fafafa',
          color: '#999',
          fontSize: 13,
          textAlign: 'center',
        }}
      >
        Loading…
      </div>
    );
  }

  const dailyWarn = pct(quota.daily.used, quota.daily.limit) >= 80;
  const hourlyWarn = pct(quota.hourly.used, quota.hourly.limit) >= 80;
  const anyWarn = dailyWarn || hourlyWarn;

  return (
    <div
      style={{
        padding: 20,
        borderRadius: 8,
        border: `1.5px solid ${anyWarn ? '#f5c6cb' : '#e0e0e0'}`,
        background: anyWarn ? '#fff9f9' : '#fff',
        boxShadow: '0 1px 4px rgba(0,0,0,0.06)',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          marginBottom: 16,
        }}
      >
        <span style={{ fontSize: 16 }}>📬</span>
        <span style={{ fontWeight: 600, fontSize: 15, color: '#222' }}>
          {quota.email}
        </span>
        {anyWarn && (
          <span
            style={{
              marginLeft: 'auto',
              fontSize: 11,
              fontWeight: 700,
              color: '#c0392b',
              background: '#fdecea',
              padding: '2px 8px',
              borderRadius: 99,
            }}
          >
            HIGH USAGE
          </span>
        )}
      </div>
      <UsageBar used={quota.daily.used} limit={quota.daily.limit} label="Daily sends" />
      <UsageBar used={quota.hourly.used} limit={quota.hourly.limit} label="Hourly sends" />
    </div>
  );
}

export default function MailboxQuota() {
  const [mailboxes, setMailboxes] = useState<Mailbox[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [lastRefreshed, setLastRefreshed] = useState<Date>(new Date());

  // Fetch the list of mailboxes once; individual cards manage their own quotas.
  useEffect(() => {
    (async () => {
      try {
        const res = await fetch(`${API}/mailboxes`, { headers: authHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: Mailbox[] = await res.json();
        setMailboxes(data);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setLoading(false);
      }
    })();
  }, []);

  // Update the "last refreshed" timestamp so the user can see data freshness.
  useEffect(() => {
    const id = setInterval(() => setLastRefreshed(new Date()), REFRESH_INTERVAL_MS);
    return () => clearInterval(id);
  }, []);

  if (loading) {
    return (
      <div style={{ padding: 32, color: '#999', textAlign: 'center' }}>
        Loading mailboxes…
      </div>
    );
  }

  if (error) {
    return (
      <div style={{ padding: 32, color: '#c0392b' }}>
        Error: {error}
      </div>
    );
  }

  return (
    <div style={{ padding: 32, maxWidth: 720, margin: '0 auto' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'baseline',
          justifyContent: 'space-between',
          marginBottom: 24,
        }}
      >
        <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0, color: '#111' }}>
          Mailbox Quota
        </h1>
        <span style={{ fontSize: 12, color: '#aaa' }}>
          Auto-refreshes every 30 s · last updated{' '}
          {lastRefreshed.toLocaleTimeString()}
        </span>
      </div>

      {mailboxes.length === 0 ? (
        <div style={{ color: '#888', fontSize: 14 }}>No mailboxes found.</div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {mailboxes.map((mb) => (
            <MailboxCard key={mb.id} mailboxId={mb.id} />
          ))}
        </div>
      )}
    </div>
  );
}
