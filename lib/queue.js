// Run queue + rate breaker. Pure: no I/O; start(run) is injected and called synchronously.
const MAX_WAITING = 5;
const WINDOW_MS = 3600 * 1000;

export function createQueue({ maxParallel, start, now = Date.now, canStart = () => true }) {
  const running = new Map(); // botName -> bot
  const waiting = []; // {run, bot} in arrival order (global FIFO)
  const accepted = new Map(); // botName -> enqueue timestamps (ms)

  const capped = () => [...running.values()].filter((b) => !b.priority).length;

  function pump() {
    for (let i = 0; i < waiting.length; ) {
      const { run, bot } = waiting[i];
      if (!canStart(run) || running.has(bot.name) || (!bot.priority && capped() >= maxParallel)) { i++; continue; }
      waiting.splice(i, 1);
      running.set(bot.name, bot);
      start(run);
      i = 0; // state changed; rescan from the oldest
    }
  }

  // The two enqueue checks; returns the recent-timestamps list so enqueue can record into it.
  // An owner chat message is never refused by the breaker: it guards against loops (schedules, resumes), not the owner typing.
  function check(bot, trigger) {
    const t = now();
    const recent = (accepted.get(bot.name) ?? []).filter((x) => t - x < WINDOW_MS);
    accepted.set(bot.name, recent);
    if (trigger !== 'chat' && recent.length >= bot.maxRunsPerHour) return { reason: 'breaker', recent, t };
    if (waiting.filter((w) => w.bot.name === bot.name).length >= MAX_WAITING) return { reason: 'queue_full', recent, t };
    return { reason: null, recent, t };
  }

  return {
    refusal: (bot, trigger) => check(bot, trigger).reason,
    enqueue(run, bot) {
      const { reason, recent, t } = check(bot, run?.trigger);
      if (reason) return { ok: false, reason };
      if (run?.trigger !== 'chat') recent.push(t); // owner chat neither hits nor fills the breaker
      waiting.push({ run, bot });
      pump();
      return { ok: true };
    },
    kick: pump,
    done(botName) { running.delete(botName); pump(); },
    isBusy: (botName) => running.has(botName),
    snapshot() {
      const w = {};
      for (const x of waiting) w[x.bot.name] = (w[x.bot.name] ?? 0) + 1;
      return { running: [...running.keys()], waiting: w };
    },
    // Drops the bot's waiting runs except those for which keep(run) is true.
    drop(botName, keep = () => false) {
      const out = [];
      for (let i = waiting.length - 1; i >= 0; i--) {
        if (waiting[i].bot.name === botName && !keep(waiting[i].run)) out.unshift(waiting.splice(i, 1)[0].run);
      }
      return out;
    },
    waitingRun: (runId) => waiting.find((w) => w.run?.id === runId)?.run ?? null, // the live object, so edits survive its start
    // Removes one waiting run (by run object or run.id); returns whether it was waiting.
    remove(runId) {
      const i = waiting.findIndex((w) => w.run === runId || w.run?.id === runId);
      if (i < 0) return false;
      waiting.splice(i, 1);
      return true;
    },
  };
}
