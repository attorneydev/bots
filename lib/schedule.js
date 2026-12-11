const FREQS = ['hourly', 'daily', 'weekly', 'monthly'];
const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const fmts = new Map();
function local(d, tz) {
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', weekday: 'short', day: 'numeric', hour: 'numeric', minute: 'numeric' });
    fmts.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { day: Date.UTC(+p.year, +p.month - 1, +p.day) / 864e5, wd: WD[p.weekday], dom: +p.day, h: +p.hour, m: +p.minute };
}

export function matches(t, d, tz) {
  const l = local(d, tz);
  if (l.m !== t.minute) return false;
  if (t.freq === 'hourly') return true;
  if (l.h !== t.hour) return false;
  // Autumn DST repeats a wall-clock hour: only the first occurrence counts.
  const p = local(new Date(d.getTime() - 60 * MIN), tz);
  if (p.h === l.h && p.m === l.m) return false;
  if (t.freq === 'weekly') return l.wd === t.day;
  if (t.freq === 'monthly') return l.dom === t.day;
  // Calendar days (not 24 h blocks) since the anchor date, so DST does not shift it.
  if (t.every) return (((l.day - Date.parse(t.from) / 864e5) % t.every) + t.every) % t.every === 0;
  return true;
}

const MIN = 60e3;
// Every real tz offset is a multiple of 15 min, so only UTC minutes with (m - t.minute) % 15 === 0 can match.
const mod15 = (e, t) => (((e - t.minute) % 15) + 15) % 15;

export function nextRun(t, now, tz) {
  let e = Math.floor(now.getTime() / MIN) + 1;
  e += (15 - mod15(e, t)) % 15;
  for (let i = 0; i < 63 * 96; i++, e += 15) {
    const d = new Date(e * MIN);
    if (matches(t, d, tz)) return d.toISOString();
  }
  return null;
}

export function lastDue(t, since, now, tz) {
  const floor = Math.max(since.getTime(), now.getTime() - 7 * 864e5);
  let e = Math.floor(now.getTime() / MIN);
  e -= mod15(e, t);
  for (; e * MIN > floor; e -= 15) {
    const d = new Date(e * MIN);
    if (matches(t, d, tz)) return d;
  }
  return null;
}

// Local calendar date (YYYY-MM-DD) of d in tz: the anchor of an every-N-days entry.
export const localDate = (d, tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);

function bad(field, msg) { return Object.assign(new Error(msg), { field }); }

// today: the anchor date given to an every-N-days entry that has none (callers pass localDate(now, tz)).
export function parseEntry(e, today) {
  if (!e || typeof e !== 'object') throw bad('freq', 'entry must be an object');
  if (!FREQS.includes(e.freq)) throw bad('freq', `freq must be one of ${FREQS.join(', ')}`);
  const m = typeof e.time === 'string' && /^(\d{2}):(\d{2})$/.exec(e.time);
  if (!m || +m[1] > 23 || +m[2] > 59) throw bad('time', 'time must be HH:MM');
  let day = null;
  if (e.freq === 'weekly' || e.freq === 'monthly') {
    const [lo, hi] = e.freq === 'weekly' ? [0, 6] : [1, 28];
    if (!Number.isInteger(e.day) || e.day < lo || e.day > hi) throw bad('day', `day must be ${lo}-${hi}`);
    day = e.day;
  }
  let every = null, from = null;
  if (e.every != null) {
    if (e.freq !== 'daily') throw bad('every', 'every works with daily only');
    if (!Number.isInteger(e.every) || e.every < 2 || e.every > 31) throw bad('every', 'every must be a whole number of days, 2-31');
    from = e.from ?? today; // a stored entry must carry its anchor: re-anchoring on every load would move the runs
    if (typeof from !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(Date.parse(from))) throw bad('from', 'from must be YYYY-MM-DD');
    every = e.every;
  }
  if (typeof e.prompt !== 'string' || !e.prompt.trim() || e.prompt.length > 10000) throw bad('prompt', 'prompt must be 1-10000 chars');
  if (e.paused !== undefined && typeof e.paused !== 'boolean') throw bad('paused', 'paused must be true or false');
  return { freq: e.freq, hour: +m[1], minute: +m[2], day, prompt: e.prompt, ...(every ? { every, from } : {}), ...(e.paused ? { paused: true } : {}) };
}
