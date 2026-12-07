/** 上游健康度：连续失败计数 + 降级（契约 503 upstream_unavailable）。 */

export interface ProviderHealthSnapshot {
  provider: string;
  failures: number;
  lastFailureAt: number;
  degraded: boolean;
}

interface HealthState {
  failures: number;
  lastFailureAt: number;
}

export class ProviderHealthRegistry {
  private readonly state = new Map<string, HealthState>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly threshold = 5,
    private readonly windowMs = 60_000
  ) {}

  recordSuccess(providerId: string): void {
    this.state.delete(providerId);
  }

  recordFailure(providerId: string): void {
    const now = this.now();
    const current = this.state.get(providerId) ?? { failures: 0, lastFailureAt: now };
    current.failures += 1;
    current.lastFailureAt = now;
    this.state.set(providerId, current);
  }

  isDegraded(providerId: string): boolean {
    const current = this.state.get(providerId);
    if (!current) return false;
    if (current.failures < this.threshold) return false;
    if (this.now() - current.lastFailureAt > this.windowMs) {
      this.state.delete(providerId);
      return false;
    }
    return true;
  }

  snapshot(providerId: string): ProviderHealthSnapshot {
    const current = this.state.get(providerId);
    return {
      provider: providerId,
      failures: current?.failures ?? 0,
      lastFailureAt: current?.lastFailureAt ?? 0,
      degraded: this.isDegraded(providerId)
    };
  }

  reset(): void {
    this.state.clear();
  }
}
