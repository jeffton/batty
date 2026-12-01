export const USAGE_CACHE_TTL_MS = 60_000;

type ScopedUsage<T> = { scope: string | undefined; snapshot: T };

export class UsageCache<T> {
  private readonly cache = new Map<string, { snapshot: T; expiresAt: number }>();
  private readonly subscribers = new Map<(snapshot: T) => void, string>();
  private pending?: Promise<ScopedUsage<T>>;
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt?: number;
  private current?: ScopedUsage<T>;

  constructor(
    private readonly scope: () => string | undefined,
    private readonly empty: (scope: string | undefined) => T,
    private readonly refresh: (scope: string, last?: T) => Promise<T>,
    private readonly now: () => number,
  ) {}

  get(): Promise<ScopedUsage<T>> {
    return this.reconcile();
  }

  subscribe(callback: (snapshot: T) => void): () => void {
    this.subscribers.set(callback, "");
    this.clearChangedScope(this.scope());
    if (this.current) this.notify(callback, this.current.snapshot);
    void this.reconcile();
    return () => {
      this.subscribers.delete(callback);
      if (this.subscribers.size === 0) this.clearTimer();
    };
  }

  scopeChanged() {
    this.cache.clear();
    this.clearTimer();
    const scope = this.scope();
    this.publish(scope, this.empty(scope));
    if (this.subscribers.size) void this.reconcile();
  }

  private reconcile(): Promise<ScopedUsage<T>> {
    this.clearChangedScope(this.scope());
    if (!this.pending) {
      this.pending = this.readSnapshot().finally(() => {
        this.pending = undefined;
        this.scheduleRefresh();
      });
    }
    return this.pending.then((result) =>
      result.scope === this.scope() ? result : this.reconcile(),
    );
  }

  private clearTimer() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
  }

  private scheduleRefresh() {
    if (this.subscribers.size === 0) return;
    const scope = this.scope();
    const expiresAt = scope === undefined ? undefined : this.cache.get(scope)?.expiresAt;
    if (this.timer && (expiresAt === undefined || expiresAt === this.timerAt)) return;
    this.clearTimer();
    this.timerAt = expiresAt ?? this.now() + USAGE_CACHE_TTL_MS;
    this.timer = setTimeout(
      () => {
        this.clearTimer();
        void this.reconcile();
      },
      Math.max(0, this.timerAt - this.now()),
    );
  }

  private notify(
    callback: (snapshot: T) => void,
    snapshot: T,
    serialized = JSON.stringify(snapshot),
  ) {
    if (this.subscribers.get(callback) === serialized) return;
    this.subscribers.set(callback, serialized);
    callback(snapshot);
  }

  private publish(scope: string | undefined, snapshot: T) {
    this.current = { scope, snapshot };
    const serialized = JSON.stringify(snapshot);
    for (const callback of this.subscribers.keys()) this.notify(callback, snapshot, serialized);
  }

  private clearChangedScope(scope: string | undefined) {
    if (this.current && this.current.scope !== scope) this.publish(scope, this.empty(scope));
  }

  private async readSnapshot(): Promise<ScopedUsage<T>> {
    for (;;) {
      const scope = this.scope();
      this.clearChangedScope(scope);
      let snapshot = this.empty(scope);
      if (scope !== undefined) {
        const cached = this.cache.get(scope);
        if (cached && cached.expiresAt > this.now()) snapshot = cached.snapshot;
        else {
          snapshot = await this.refresh(scope, cached?.snapshot);
          if (scope !== this.scope()) continue;
          this.cache.set(scope, { snapshot, expiresAt: this.now() + USAGE_CACHE_TTL_MS });
        }
      }
      if (scope === this.scope()) {
        this.publish(scope, snapshot);
        return { scope, snapshot };
      }
    }
  }
}
