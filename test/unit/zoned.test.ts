import { describe, expect, it } from 'vitest';
import { addSendDays, isInSendWindow, localDay, localParts } from '../../src/lib/zoned.js';

describe('zoned time', () => {
  it('reads wall-clock parts in a zone', () => {
    // 2026-03-02 is a Monday. 15:30 UTC = 10:30 in New York (EST).
    expect(localParts(new Date('2026-03-02T15:30:00Z'), 'America/New_York')).toEqual({ date: '2026-03-02', weekday: 1, minutes: 630 });
    // Late Sunday UTC is already Monday in Tokyo.
    expect(localParts(new Date('2026-03-01T20:00:00Z'), 'Asia/Tokyo')).toMatchObject({ date: '2026-03-02', weekday: 1 });
  });

  it('gives the local calendar day for the daily counters', () => {
    expect(localDay(new Date('2026-03-02T03:00:00Z'), 'America/Los_Angeles').toISOString()).toBe('2026-03-01T00:00:00.000Z');
  });

  it('applies the send window in the campaign zone', () => {
    const w = { timezone: 'Europe/Berlin', sendDays: [1, 2, 3, 4, 5], windowStartMin: 540, windowEndMin: 1020 };
    expect(isInSendWindow(w, new Date('2026-03-02T08:00:00Z'))).toBe(true); // Mon 09:00 Berlin
    expect(isInSendWindow(w, new Date('2026-03-02T07:59:00Z'))).toBe(false); // 08:59
    expect(isInSendWindow(w, new Date('2026-03-02T16:00:00Z'))).toBe(false); // 17:00, end is exclusive
    expect(isInSendWindow(w, new Date('2026-03-07T10:00:00Z'))).toBe(false); // Saturday
  });

  it('counts only sending days when scheduling follow-ups', () => {
    const w = { timezone: 'America/New_York', sendDays: [1, 2, 3, 4, 5] };
    const friday = new Date('2026-03-06T15:00:00Z');
    expect(addSendDays(friday, 1, w).toISOString()).toBe('2026-03-09T15:00:00.000Z'); // Monday
    expect(addSendDays(friday, 3, w).toISOString()).toBe('2026-03-11T15:00:00.000Z'); // Wednesday
    expect(addSendDays(friday, 0, w)).toBe(friday);
    expect(addSendDays(friday, 2, { ...w, sendDays: [1, 2, 3, 4, 5, 6, 7] }).toISOString()).toBe('2026-03-08T15:00:00.000Z');
  });
});
