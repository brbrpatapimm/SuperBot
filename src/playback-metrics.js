export class PlaybackMetrics {
  #samples = new Map();
  #dirty = false;

  constructor(limit = 200) {
    this.limit = limit;
  }

  // null represents a failed start. User cancellations are excluded.
  record(kind, elapsed) {
    if (elapsed !== null && (!Number.isFinite(elapsed) || elapsed < 0)) return;
    const values = this.#samples.get(kind) ?? [];
    values.push(elapsed);
    if (values.length > this.limit) values.shift();
    this.#samples.set(kind, values);
    this.#dirty = true;
  }

  report() {
    if (!this.#dirty) return null;
    this.#dirty = false;
    const result = {};
    for (const [kind, values] of this.#samples) {
      const times = values.filter(Number.isFinite).sort((a, b) => a - b);
      result[kind] = {
        attempts: values.length,
        failed: values.length - times.length,
        p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
      };
    }
    return result;
  }
}

export const playbackMetrics = new PlaybackMetrics();