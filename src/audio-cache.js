// Cache only successful, requester-independent metadata. Each caller owns its wait,
// and the last cancelled waiter also stops the underlying network/subprocess work.
export class MetadataCache {
  #values = new Map();
  #pending = new Map();

  constructor({ max = 128, ttl = 300_000, now = Date.now } = {}) {
    this.max = max;
    this.ttl = ttl;
    this.now = now;
  }

  remember(key, value) {
    if (this.#values.has(key)) this.#values.delete(key);
    if (this.#values.size >= this.max) this.#values.delete(this.#values.keys().next().value);
    this.#values.set(key, { value, until: this.now() + this.ttl });
  }

  async get(key, load, signal) {
    signal?.throwIfAborted();
    const hit = this.#values.get(key);
    if (hit && hit.until > this.now()) return hit.value;
    this.#values.delete(key);

    let task = this.#pending.get(key);
    if (!task) {
      if (this.#pending.size >= this.max) {
        throw Object.assign(Error('Too many active lookups. Try again shortly.'), { code: 'BUSY' });
      }
      const controller = new AbortController();
      task = { controller, users: 0 };
      this.#pending.set(key, task);
      task.promise = Promise.resolve().then(() => {
        controller.signal.throwIfAborted();
        return load(controller.signal);
      }).then(value => {
        if (value && !controller.signal.aborted) {
          this.remember(key, value);
        }
        return value;
      }).finally(() => {
        if (this.#pending.get(key) === task) this.#pending.delete(key);
      });
    }

    task.users++;
    let abort;
    try {
      if (!signal) return await task.promise;
      return await new Promise((resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        task.promise.then(resolve, reject);
      });
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
      if (--task.users === 0 && this.#pending.get(key) === task) {
        this.#pending.delete(key);
        task.controller.abort();
      }
    }
  }
}

// Bound concurrent cold starts. A running stream releases its permit on the
// first decoder output so it never holds a startup permit for the whole song.
export class AudioStarts {
  #waiting = [];
  #active = 0;
  constructor(limit) { this.limit = limit; }

  get used() { return this.#active; }

  acquire(signal) {
    signal?.throwIfAborted();
    if (this.#active < this.limit) return Promise.resolve(this.#take());
    return new Promise((resolve, reject) => {
      const abort = () => {
        const index = this.#waiting.indexOf(start);
        if (index >= 0) this.#waiting.splice(index, 1);
        reject(signal.reason);
      };
      const start = () => {
        signal?.removeEventListener('abort', abort);
        resolve(this.#take());
      };
      this.#waiting.push(start);
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  #take() {
    this.#active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#active--;
      this.#waiting.shift()?.();
    };
  }
}