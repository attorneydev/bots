import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { matches, lastDue } from './schedule.js';

const MIN = 60e3;

export function createScheduler({ tz, entries, submit, statePath, now = () => new Date(), onError = (e) => console.error('scheduler error', e) }) {
  let lastMinute = -1; // epoch minute already handled
  let timer = null;

  const fire = (bot, entry) => {
    try { submit(bot, { trigger: 'schedule', prompt: entry.prompt }); } catch (e) { onError(e); }
  };
  const mark = (min) => {
    lastMinute = min; // set first: a failing write must not make this minute fire again
    try {
      const tmp = statePath + '.tmp';
      writeFileSync(tmp, JSON.stringify({ lastTick: new Date(min * MIN).toISOString() }));
      renameSync(tmp, statePath);
    } catch (e) { onError(e); }
  };
  const list = () => { try { return entries(); } catch (e) { onError(e); return []; } };

  function tick() {
    const min = Math.floor(now().getTime() / MIN);
    if (min === lastMinute) return;
    const at = new Date(min * MIN);
    for (const { bot, entry } of list()) if (matches(entry, at, tz)) fire(bot, entry);
    mark(min);
  }

  function catchUp() {
    const d = now();
    let since = null;
    try {
      const t = new Date(JSON.parse(readFileSync(statePath, 'utf8')).lastTick);
      if (!isNaN(t)) since = t;
    } catch { /* fresh install or unreadable state: nothing to catch up */ }
    if (since) {
      for (const { bot, entry } of list()) if (lastDue(entry, since, d, tz)) fire(bot, entry);
    }
    mark(Math.floor(d.getTime() / MIN));
  }

  function startTimer() {
    if (timer) return;
    timer = setInterval(() => { try { tick(); } catch (e) { onError(e); } }, 10_000);
    timer.unref?.();
  }
  function stopTimer() { clearInterval(timer); timer = null; }

  const lastTick = () => (lastMinute < 0 ? null : new Date(lastMinute * MIN).toISOString());

  return { tick, catchUp, lastTick, startTimer, stopTimer };
}
