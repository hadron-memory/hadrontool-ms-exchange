import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { encryptToken } from '../crypto.js';
import { db } from '../db.js';
import { fakeProvider, graphEvent, resetDb } from '../test/fakes.js';
import { MAX_WINDOW_DAYS } from '../ops/calendar.js';

const AUTH = { Authorization: 'Bearer test-tool-token' };
const WINDOW = { start: '2026-12-01T00:00:00Z', end: '2026-12-08T00:00:00Z' };

async function seedConnection(): Promise<string> {
  const row = await db.connection.create({
    data: { mailboxEmail: 'prof@example.edu', refreshTokenEnc: encryptToken('rt-original') },
  });
  return row.id;
}

beforeEach(() => resetDb(db));

describe('POST /ops/get-schedule', () => {
  it('returns busy intervals only, never event contents, resolving primary to the mailbox', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {}))
      .post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.status).toBe(200);
    expect(res.body.schedules).toEqual( [{ id: 'primary', busy: [{ start: '2026-12-01T15:00:00.000Z', end: '2026-12-01T16:00:00.000Z' }], error: null }]
    );
    // The fake returned a subject and a location; neither may appear anywhere.
    expect(JSON.stringify(res.body)).not.toMatch(/Secret|Room 9|subject|location/);
    const [method, args] = provider.calls[0];
    expect(method).toBe('getSchedule');
    expect(args[1]).toEqual(['prof@example.edu']);
    expect(args[2]).toBe('2026-12-01T00:00:00.000Z');
  });

  it('keeps an unresolved schedule in its slot with an error marker', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {}))
      .post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW, schedules: ['primary', 'x@example.edu'] });
    expect(res.status).toBe(200);
    expect(res.body.schedules.map((s: { id: string }) => s.id)).toEqual(['primary', 'x@example.edu']);
  });

  it.each([
    ['end before start', { start: WINDOW.end, end: WINDOW.start }],
    ['end equal to start', { start: WINDOW.start, end: WINDOW.start }],
    ['a window past the cap', { start: WINDOW.start, end: '2027-01-03T00:00:00Z' }],
    ['a time with no offset', { start: '2026-12-01T00:00:00', end: WINDOW.end }],
    ['a non-date', { start: 'soon', end: WINDOW.end }],
  ])('refuses %s before any Graph call', async (_n, w) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {}))
      .post('/ops/get-schedule').set(AUTH).send({ connectionId, ...w });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_error');
    expect(provider.calls).toHaveLength(0);
  });

  it('accepts exactly the cap and refuses one second past it', async () => {
    const connectionId = await seedConnection();
    const start = new Date('2026-12-01T00:00:00Z');
    const edge = new Date(start.getTime() + MAX_WINDOW_DAYS * 86400000);
    const ok = await request(createApp(db, fakeProvider(), async () => {}))
      .post('/ops/get-schedule').set(AUTH).send({ connectionId, start: start.toISOString(), end: edge.toISOString() });
    expect(ok.status).toBe(200);
    const over = await request(createApp(db, fakeProvider(), async () => {}))
      .post('/ops/get-schedule').set(AUTH)
      .send({ connectionId, start: start.toISOString(), end: new Date(edge.getTime() + 1000).toISOString() });
    expect(over.status).toBe(400);
  });

  it('refuses more than 20 schedules', async () => {
    const connectionId = await seedConnection();
    const res = await request(createApp(db, fakeProvider(), async () => {}))
      .post('/ops/get-schedule').set(AUTH)
      .send({ connectionId, ...WINDOW, schedules: Array.from({ length: 21 }, (_, i) => `u${i}@example.edu`) });
    expect(res.status).toBe(400);
  });

  it('answers the indistinguishable not-found for an unknown connection', async () => {
    const res = await request(createApp(db, fakeProvider(), async () => {}))
      .post('/ops/get-schedule').set(AUTH).send({ connectionId: 'nope', ...WINDOW });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe('connection_not_found');
  });

  it('maps a 403 (no Calendars.Read) to provider_scope_missing and leaves the connection ACTIVE', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['getSchedule'], error: { statusCode: 403, code: 'ErrorAccessDenied' } } });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: 'provider_scope_missing', scope: 'Calendars.Read' });
    const row = await db.connection.findUniqueOrThrow({ where: { id: connectionId } });
    expect(row.status).toBe('ACTIVE');
  });

  it('still maps a 401 to connection_unauthorized and marks ERROR', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['getSchedule'], error: { statusCode: 401 } } });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.body.error).toBe('connection_unauthorized');
    expect((await db.connection.findUniqueOrThrow({ where: { id: connectionId } })).status).toBe('ERROR');
  });
});

describe('POST /ops/list-events', () => {
  it('returns the neutral ToolCalendarEvent shape with a default limit of 25', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.status).toBe(200);
    expect(res.body.events[0]).toEqual({
      id: 'evt-1', calendarId: 'primary', title: 'Planning', description: 'Agenda inside', location: 'Room 4',
      start: { dateTime: '2026-12-01T15:00:00.000Z', date: null, timeZone: 'UTC' },
      end: { dateTime: '2026-12-01T16:00:00.000Z', date: null, timeZone: 'UTC' },
      isAllDay: false, status: 'confirmed',
      organizer: { name: 'Org Anizer', address: 'org@example.edu' }, isOrganizer: false,
      attendees: [{ name: 'Al', address: 'al@example.edu', optional: true, response: 'tentative' }],
      myResponse: 'accepted', webLink: 'https://outlook.example/evt-1', seriesId: null,
      createdAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z',
    });
    expect(provider.calls[0][1][3]).toBe(25);
  });

  it('renders all-day events as dates and cancelled/tentative status', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const orig = provider.listCalendarView;
    provider.listCalendarView = async (...a) => ({
      ...(await orig(...a)),
      data: [
        graphEvent({ id: 'a', isAllDay: true, start: { dateTime: '2026-12-02T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-12-03T00:00:00.0000000', timeZone: 'UTC' } }),
        graphEvent({ id: 'b', isCancelled: true }),
        graphEvent({ id: 'c', showAs: 'tentative' }),
      ],
    });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW, top: 100 });
    const [a, b, c] = res.body.events;
    expect(a.start).toEqual({ dateTime: null, date: '2026-12-02', timeZone: null });
    expect(a.end.date).toBe('2026-12-03');
    expect([b.status, c.status]).toEqual(['cancelled', 'tentative']);
  });

  it.each([[0], [101], [1.5]])('refuses top=%s before any Graph call', async (top) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW, top });
    expect(res.status).toBe(400);
    expect(provider.calls).toHaveLength(0);
  });

  it('requires a bounded window (start and end)', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, start: WINDOW.start });
    expect(res.status).toBe(400);
    expect(provider.calls).toHaveLength(0);
  });

  it('maps a 403 to provider_scope_missing', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['listCalendarView'], error: { statusCode: 403, code: 'ErrorAccessDenied' } } });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.body.error).toBe('provider_scope_missing');
  });

  it('adds no calendar mutation operation', async () => {
    const res = await request(createApp(db, fakeProvider(), async () => {})).post('/ops/read-minds').set(AUTH).send({});
    const calendarOps = (res.body.operations as string[]).filter((o) => /event|calendar|schedule/.test(o));
    expect(calendarOps.sort()).toEqual(['get-schedule', 'list-events']);
  });
});

describe('a mail 403 is unchanged by the calendar scope mapping', () => {
  it('still maps a 403 on a mail op to connection_unauthorized and marks the connection ERROR', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['getMessage'], error: { statusCode: 403 } } });
    const res = await request(createApp(db, provider, async () => {}))
      .post('/ops/get-message').set(AUTH).send({ connectionId, messageId: 'm-1' });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('connection_unauthorized');
    expect((await db.connection.findUniqueOrThrow({ where: { id: connectionId } })).status).toBe('ERROR');
  });
});

describe('403 on a calendar op: only an access-denied code is a missing scope', () => {
  it.each([['ErrorInformationBarrier'], [undefined]])('answers provider_forbidden for code %s and leaves the connection ACTIVE', async (code) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['listCalendarView'], error: { statusCode: 403, code } } });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe('provider_forbidden');
    expect((await db.connection.findUniqueOrThrow({ where: { id: connectionId } })).status).toBe('ACTIVE');
  });

  it.each([['Authorization_RequestDenied'], ['AccessDenied']])('treats %s as a missing scope', async (code) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider({ failWith: { methods: ['getSchedule'], error: { statusCode: 403, code } } });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.body.error).toBe('provider_scope_missing');
  });
});

describe('schedule ids', () => {
  it('treats Primary in any case as the mailbox and refuses a non-address', async () => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    await request(createApp(db, provider, async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW, schedules: ['Primary'] }).expect(200);
    expect(provider.calls[0][1][1]).toEqual(['prof@example.edu']);
    const bad = await request(createApp(db, fakeProvider(), async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW, schedules: ['a@b'] });
    expect(bad.status).toBe(400);
  });
});

describe('all-day events (P2-1)', () => {
  const allDay = (id: string, s: string, e: string) =>
    graphEvent({ id, isAllDay: true, start: { dateTime: s, timeZone: 'UTC' }, end: { dateTime: e, timeZone: 'UTC' } });

  it.each([
    ['floating midnight (no conversion)', '2026-12-02T00:00:00.0000000', '2026-12-03T00:00:00.0000000'],
    ['converted from UTC+10 (14:00 the day before)', '2026-12-01T14:00:00.0000000', '2026-12-02T14:00:00.0000000'],
    ['converted from UTC-8 (08:00 same day)', '2026-12-02T08:00:00.0000000', '2026-12-03T08:00:00.0000000'],
  ])('gives the intended date 2026-12-02 for %s', async (_n, s, e) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    provider.listCalendarView = async () => ({ data: [allDay('a', s, e)] });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW });
    expect(res.body.events[0].start).toEqual({ dateTime: null, date: '2026-12-02', timeZone: null });
    expect(res.body.events[0].end.date).toBe('2026-12-03');
  });
});

describe('all-day events take their date from the event\'s own zone (#9)', () => {
  const ev = (zone: string | null, s: string, e: string, endZone?: string | null) =>
    graphEvent({
      id: 'a', isAllDay: true,
      start: { dateTime: s, timeZone: 'UTC' }, end: { dateTime: e, timeZone: 'UTC' },
      ...(zone === null ? {} : { originalStartTimeZone: zone }),
      ...(endZone === undefined ? {} : { originalEndTimeZone: endZone }),
    });
  const read = async (e: ReturnType<typeof graphEvent>) => {
    const connectionId = await seedConnection();
    const provider = fakeProvider();
    provider.listCalendarView = async () => ({ data: [e] });
    const res = await request(createApp(db, provider, async () => {})).post('/ops/list-events').set(AUTH).send({ connectionId, ...WINDOW });
    return res.body.events[0] as { start: { date: string }; end: { date: string } };
  };

  // Converted renderings east of UTC+12: the UTC instant is before 12:00 the day before, where rounding picks the wrong day.
  it.each([
    ['Tonga Standard Time (UTC+13)', 'Tonga Standard Time', '2026-12-01T11:00:00.0000000', '2026-12-02T11:00:00.0000000'],
    ['Samoa Standard Time (UTC+13)', 'Samoa Standard Time', '2026-12-01T11:00:00.0000000', '2026-12-02T11:00:00.0000000'],
    ['Line Islands Standard Time (UTC+14)', 'Line Islands Standard Time', '2026-12-01T10:00:00.0000000', '2026-12-02T10:00:00.0000000'],
    ['Chatham Islands Standard Time (UTC+13:45)', 'Chatham Islands Standard Time', '2026-12-01T10:15:00.0000000', '2026-12-02T10:15:00.0000000'],
    ['New Zealand Standard Time (NZDT, UTC+13)', 'New Zealand Standard Time', '2026-12-01T11:00:00.0000000', '2026-12-02T11:00:00.0000000'],
    ['an IANA name (Pacific/Kiritimati)', 'Pacific/Kiritimati', '2026-12-01T10:00:00.0000000', '2026-12-02T10:00:00.0000000'],
  ])('gives 2026-12-02 and 2026-12-03 for a converted %s', async (_n, zone, s, e) => {
    const out = await read(ev(zone, s, e));
    expect(out.start.date).toBe('2026-12-02');
    expect(out.end.date).toBe('2026-12-03');
  });

  it('keeps the floating rendering right whatever zone the event names', async () => {
    for (const zone of ['Pacific Standard Time', 'Tonga Standard Time', 'India Standard Time', null]) {
      const out = await read(ev(zone, '2026-12-02T00:00:00.0000000', '2026-12-03T00:00:00.0000000'));
      expect([zone, out.start.date, out.end.date]).toEqual([zone, '2026-12-02', '2026-12-03']);
    }
  });

  it('converts west and east of UTC with a named zone', async () => {
    expect((await read(ev('Pacific Standard Time', '2026-12-02T08:00:00.0000000', '2026-12-03T08:00:00.0000000'))).start.date).toBe('2026-12-02');
    expect((await read(ev('AUS Eastern Standard Time', '2026-12-01T13:00:00.0000000', '2026-12-02T13:00:00.0000000'))).start.date).toBe('2026-12-02');
  });

  it('uses the end zone for the end boundary when it differs', async () => {
    // The start is Pacific (08:00Z = local midnight 2026-12-02), the end Tonga (2026-12-02T11:00Z = local midnight 12-03):
    // only the end zone gives 12-03 (with the start zone the end is 03:00 and rounding gives 12-02).
    const out = await read(ev('Pacific Standard Time', '2026-12-02T08:00:00.0000000', '2026-12-02T11:00:00.0000000', 'Tonga Standard Time'));
    expect(out.start.date).toBe('2026-12-02');
    expect(out.end.date).toBe('2026-12-03');
  });

  it('gives cases only the zone path gets right (rounding would pick the other day)', async () => {
    // Dateline (UTC-12): local midnight 12-02 is 12:00Z, a tie that rounds to 12-03.
    expect((await read(ev('Dateline Standard Time', '2026-12-02T12:00:00.0000000', '2026-12-03T12:00:00.0000000'))).start.date).toBe('2026-12-02');
    // Chatham standard time (UTC+12:45, June): local midnight 06-02 is 06-01T11:15Z, which rounds to 06-01.
    expect((await read(ev('Chatham Islands Standard Time', '2026-06-01T11:15:00.0000000', '2026-06-02T11:15:00.0000000'))).start.date).toBe('2026-06-02');
  });

  it('does not read a prototype property as a zone, and an unknown end zone falls back', async () => {
    const out = await read(ev('constructor', '2026-12-01T14:00:00.0000000', '2026-12-02T14:00:00.0000000', 'Nowhere Standard Time'));
    expect(out.start.date).toBe('2026-12-02');
    expect(out.end.date).toBe('2026-12-03');
  });

  it('falls back to the nearest UTC midnight for a missing, unknown or disagreeing zone', async () => {
    for (const zone of [null, 'Nowhere Standard Time', 'Pacific Standard Time']) {
      const out = await read(ev(zone, '2026-12-01T14:00:00.0000000', '2026-12-02T14:00:00.0000000'));
      expect([zone, out.start.date]).toEqual([zone, '2026-12-02']);
    }
  });
});

describe('schedule id matching is linear (SEC10 P2)', () => {
  it('refuses a 100 KB pathological id quickly, and an over-long id by length', async () => {
    const connectionId = await seedConnection();
    const evil = 'a@' + 'b.'.repeat(50000) + '@';
    const t0 = Date.now();
    const res = await request(createApp(db, fakeProvider(), async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW, schedules: [evil] });
    expect(res.status).toBe(400);
    expect(Date.now() - t0).toBeLessThan(500);
  });

  it('still accepts ordinary addresses and refuses malformed ones', async () => {
    const connectionId = await seedConnection();
    for (const [id, status] of [['a@b.edu', 200], ['first.last@sub.example.co.uk', 200], ['a@b', 400], ['a@.b', 400], ['a@b..c', 400], ['@b.c', 400], ['a b@c.d', 400]] as const) {
      const r = await request(createApp(db, fakeProvider(), async () => {})).post('/ops/get-schedule').set(AUTH).send({ connectionId, ...WINDOW, schedules: [id] });
      expect(r.status, id).toBe(status);
    }
  });
});
