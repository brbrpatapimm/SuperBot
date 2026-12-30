import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';

const children = new Map();
const events = new Set();
let busyUntil = 0;

export function cpuBusy() {
  return performance.now() < busyUntil;
}

// Keep only fixed internal labels. Short-lived jobs may finish between samples.
export function noteWork(label) {
  events.add(label);
}

export function trackChild(child, label) {
  if (!child?.pid) return;
  noteWork(label);
  children.set(child, { label, started: performance.now() });
  child.once('close', () => children.delete(child));
}

export function parseCpuStat(text) {
  const usage = /^usage_usec (\d+)$/m.exec(text);
  const throttled = /^nr_throttled (\d+)$/m.exec(text);
  return usage ? { usage: Number(usage[1]), throttled: throttled ? Number(throttled[1]) : null } : null;
}

// Only use the namespace root when we can identify a quota-limited container.
// A host-wide cpu.stat would cause unrelated workloads to suppress prefetch.
async function containerAvailable() {
  if (process.platform !== 'linux') return false;
  try {
    const membership = await readFile('/proc/self/cgroup', 'utf8');
    const limit = await readFile('/sys/fs/cgroup/cpu.max', 'utf8');
    return /^0::\/$/m.test(membership) && /^\d+ \d+/.test(limit);
  } catch { return false; }
}

export function parseChildUsec(stat) {
  // Linux x64 and arm64 expose utime and stime in USER_HZ (100 ticks/s).
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const ticks = Number(fields[11]) + Number(fields[12]);
  return Number.isFinite(ticks) ? ticks * 10000 : null;
}

async function snapshot(container) {
  const time = performance.now();
  const { user, system } = process.cpuUsage();
  const jobs = new Map();
  const group = container ? readFile('/sys/fs/cgroup/cpu.stat', 'utf8').then(parseCpuStat).catch(() => null) : null;
  const trackJobs = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch);
  if (trackJobs) {
    await Promise.all(Array.from(children, async ([child, { label, started }]) => {
      try {
        const usec = parseChildUsec(await readFile(`/proc/${child.pid}/stat`, 'utf8'));
        if (usec !== null && children.has(child)) jobs.set(child, { label, usec, started });
      } catch { /* Child exited or procfs is restricted. */ }
    }));
  }
  return { time, node: user + system, group: await group, jobs, trackJobs };
}

export function cpuWindow(prev, next) {
  const ms = next.time - prev.time;
  if (!(ms > 0)) return null;
  const percent = usec => Math.round(usec / ms) / 10;
  const node = percent(next.node - prev.node);
  const grouped = prev.group && next.group && next.group.usage >= prev.group.usage;
  let tracked = next.node - prev.node;
  const throttled = grouped && prev.group.throttled != null && next.group.throttled != null
    ? Math.max(0, next.group.throttled - prev.group.throttled) : null;
  const byJob = {};
  for (const [child, { label, usec, started }] of next.jobs) {
    const before = prev.jobs.get(child)?.usec ?? (started >= prev.time ? 0 : null);
    if (before == null || usec < before) continue;
    tracked += usec - before;
    byJob[label] = (byJob[label] ?? 0) + usec - before;
  }
  for (const label of Object.keys(byJob)) byJob[label] = percent(byJob[label]);
  const scope = grouped ? 'cgroup' : next.trackJobs ? 'tracked' : 'node';
  const total = percent(grouped ? next.group.usage - prev.group.usage : tracked);
  return { ms: Math.round(ms), scope, total, node, throttled, byJob };
}

export function cpuPolicy(high = 25) {
  let last, hot = false, lastReport = -Infinity;
  return (sample, now) => {
    const { total, scope, throttled } = sample;
    const previous = last?.scope === scope ? last.total : null;
    const delta = previous == null ? null : Math.round((total - previous) * 10) / 10;
    const pressure = total >= high || throttled > 0;
    if (previous == null) hot = false;
    const recovered = hot && !pressure && total < high * 0.8;
    let reason;
    if (pressure && !hot) reason = 'high';
    else if (recovered) reason = 'recovered';
    else if (Math.abs(delta) >= 10) reason = delta > 0 ? 'rise' : 'drop';
    else if (pressure && now - lastReport >= 30000) reason = 'sustained';
    if (reason) lastReport = now;
    if (pressure || recovered) hot = pressure;
    last = sample;
    return { pressure, reason, previous, delta };
  };
}

// Weight each sample by elapsed time, including delayed ticks. Never mix CPU scopes.
export function cpuTrend(high = 25, target = 10) {
  const samples = [];
  let elapsed = 0;
  return sample => {
    if (samples.length && samples[0].scope !== sample.scope) {
      samples.length = 0;
      elapsed = 0;
    }
    samples.push(sample);
    elapsed += sample.ms;
    while (samples.length > 1 && elapsed - samples[0].ms >= 60000) elapsed -= samples.shift().ms;
    const windowMs = Math.min(elapsed, 60000);
    let sum = 0, peak = 0, highMs = 0, node = 0;
    const jobs = {};
    for (const item of samples) {
      const ms = item.ms - (item === samples[0] ? elapsed - windowMs : 0);
      sum += item.total * ms;
      node += item.node * ms;
      peak = Math.max(peak, item.total);
      if (item.total >= high) highMs += ms;
      for (const [label, value] of Object.entries(item.byJob)) jobs[label] = (jobs[label] ?? 0) + value * ms;
    }
    const average = value => Math.round(value * 10 / windowMs) / 10;
    for (const label of Object.keys(jobs)) jobs[label] = average(jobs[label]);
    return { windowMs, avg: average(sum), peak, highMs, avgNode: average(node), avgByJob: jobs,
      overTarget: windowMs >= 30000 && sum >= target * windowMs };
  };
}

export function startCpuMonitor(context, high, sampleCpu = snapshot, target = 10) {
  const decide = cpuPolicy(high);
  const trendFor = cpuTrend(high, target);
  let overTarget = false, lastSummary = 0;
  let stopped = false, prev, timer;
  async function tick(container) {
    if (stopped) return;
    const next = await sampleCpu(container);
    if (stopped) return;
    const sample = prev && cpuWindow(prev, next);
    prev = next;
    if (sample) {
      const { pressure, reason: change, previous, delta } = decide(sample, next.time);
      const trend = trendFor(sample);
      if (pressure || trend.overTarget) busyUntil = next.time + 6000;
      const crossing = trend.overTarget !== overTarget;
      overTarget = trend.overTarget;
      const summary = next.time - lastSummary >= 60000 && (trend.peak >= target || trend.avg >= 2);
      if (summary || crossing) lastSummary = next.time;
      const reason = change ?? (crossing ? (overTarget ? 'average-high' : 'average-recovered') : summary ? 'summary' : null);
      if (reason) {
        const activity = [...new Set([...events, ...Array.from(children.values(), job => job.label)])];
        console.log('[perf] cpu ' + JSON.stringify({
          at: new Date().toISOString(), reason, previous, delta, ...sample, trend, activity, ...context(),
        }));
      }
      events.clear();
    }
    timer = setTimeout(tick, 2000, container);
    timer.unref();
  }
  if (sampleCpu === snapshot) void containerAvailable().then(tick);
  else void tick(false);
  return () => {
    stopped = true;
    clearTimeout(timer);
    busyUntil = 0;
    events.clear();
  };
}