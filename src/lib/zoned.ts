/**
 * Wall-clock helpers for IANA time zones, without a date library. Used for send
 * windows, follow-up timing and the per-day mailbox counters.
 */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

const WEEKDAYS: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

export interface LocalParts {
  /** YYYY-MM-DD in the zone. */
  date: string;
  /** ISO weekday, 1 = Monday. */
  weekday: number;
  /** Minutes since local midnight. */
  minutes: number;
}

export function localParts(at: Date, timeZone: string): LocalParts {
  const parts = Object.fromEntries(formatter(timeZone).formatToParts(at).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: WEEKDAYS[parts.weekday!]!,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
  };
}

/** The local calendar day as a Date at UTC midnight, for `@db.Date` columns. */
export function localDay(at: Date, timeZone: string): Date {
  return new Date(`${localParts(at, timeZone).date}T00:00:00.000Z`);
}

export interface SendWindow {
  timezone: string;
  sendDays: number[];
  windowStartMin: number;
  windowEndMin: number;
}

export function isInSendWindow(w: SendWindow, at: Date): boolean {
  const p = localParts(at, w.timezone);
  return w.sendDays.includes(p.weekday) && p.minutes >= w.windowStartMin && p.minutes < w.windowEndMin;
}

const DAY_MS = 86_400_000;

/**
 * `from` plus `days` sending days: each 24-hour step counts only if it lands on
 * one of `sendDays` in the zone (so "3 days" after a Friday send with Mon–Fri is
 * Wednesday). Zero returns `from`. The time of day is kept; the send window still
 * applies when the scheduler picks it up.
 */
export function addSendDays(from: Date, days: number, w: Pick<SendWindow, 'timezone' | 'sendDays'>): Date {
  if (days <= 0) return from;
  let at = from.getTime();
  let counted = 0;
  for (let guard = 0; counted < days && guard < days * 7 + 14; guard++) {
    at += DAY_MS;
    if (w.sendDays.includes(localParts(new Date(at), w.timezone).weekday)) counted++;
  }
  return new Date(at);
}
