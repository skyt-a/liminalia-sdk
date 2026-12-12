import { parseRateLimitCooldownMs, providerStopReason, type ProviderStopKind } from "./login.ts";

/**
 * エージェント呼び出しの保護（レート制限・規約拒否時のクールダウン遮断、同一エージェントへの同時多重起動とミリ秒単位の連続バーストの抑制）。
 * 単一の定額サブスクリプションアカウントから複数の子プロセスを同時に立ち上げて連続リクエストを投げ続ける挙動を防ぐ。
 */

export interface AgentGuardLimits {
  /** 同一エージェント ID で同時に動かしてよいターン・起動の数。 */
  maxConcurrentPerAgent: number;
  /** 同一エージェント ID へ続けて呼び出すときに空ける最小間隔（ミリ秒）。 */
  minGapMs: number;
  /** レート制限・利用上限に達したあと、自動・後続の呼び出しを控える時間（ミリ秒）。 */
  rateLimitCooldownMs: number;
  /** サブスクリプション利用不可・アカウント制限が返ったあと、自動呼び出しを止める時間（ミリ秒）。 */
  policyCooldownMs: number;
  now?(): number;
}

export const DEFAULT_AGENT_GUARD_LIMITS: AgentGuardLimits = {
  maxConcurrentPerAgent: 2,
  minGapMs: 350,
  rateLimitCooldownMs: 60_000,
  policyCooldownMs: 5 * 60_000,
};

interface CooldownEntry {
  kind: ProviderStopKind;
  until: number;
  message: string;
}

interface AgentLane {
  active: number;
  lastStartAt: number | null;
  queue: (() => void)[];
}

export class AgentGuard {
  private readonly limits: AgentGuardLimits;
  private readonly cooldowns = new Map<string, CooldownEntry>();
  private readonly lanes = new Map<string, AgentLane>();

  constructor(limits: Partial<AgentGuardLimits> = {}) {
    this.limits = { ...DEFAULT_AGENT_GUARD_LIMITS, ...limits };
  }

  private now(): number {
    return this.limits.now?.() ?? Date.now();
  }

  /** いまクールダウン中なら、その理由と残り時間つきの案内を返す。 */
  cooldownOf(agentId: string): CooldownEntry | null {
    const entry = this.cooldowns.get(agentId);
    if (!entry) return null;
    if (this.now() >= entry.until) {
      this.cooldowns.delete(agentId);
      return null;
    }
    return entry;
  }

  /** クールダウン中なら例外を投げてプロセス起動を止める。manualRefresh=true のときは期限切れ確認のため解除を許す。 */
  assertAllowed(agentId: string, o?: { manualRefresh?: boolean }): void {
    if (o?.manualRefresh) {
      this.cooldowns.delete(agentId);
      return;
    }
    const active = this.cooldownOf(agentId);
    if (!active) return;
    const remainSec = Math.max(1, Math.ceil((active.until - this.now()) / 1000));
    throw new Error(`${active.message}（保護のためあと ${remainSec} 秒は呼び出しを控えます）`);
  }

  /** エージェントから返った失敗メッセージを見て、レート制限や利用制限ならクールダウンを記録し、案内文を返す。 */
  recordError(agentId: string, errorMessage: string | undefined): string | null {
    if (!errorMessage) return null;
    const stop = providerStopReason(errorMessage);
    if (!stop) return null;
    if (stop.kind !== "auth") {
      const now = this.now();
      const wait = stop.kind === "rate_limit"
        ? Math.max(this.limits.rateLimitCooldownMs, parseRateLimitCooldownMs(errorMessage, now) ?? 0)
        : this.limits.policyCooldownMs;
      if (now + wait >= (this.cooldowns.get(agentId)?.until ?? 0)) {
        this.cooldowns.set(agentId, { kind: stop.kind, until: now + wait, message: stop.message });
      }
    }
    return stop.message;
  }

  /** クールダウンを手動で消す（設定を直して再確認するとき）。 */
  clearCooldown(agentId?: string): void {
    if (agentId === undefined) this.cooldowns.clear();
    else this.cooldowns.delete(agentId);
  }

  /**
   * 同一エージェントの同時実行数と最小起動間隔を守って処理を実行する。
   * signal が中断されたら順番待ちから抜ける。
   */
  async run<T>(agentId: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.assertAllowed(agentId);
    const release = await this.acquire(agentId, signal);
    try {
      signal?.throwIfAborted();
      this.assertAllowed(agentId);
      return await fn();
    } finally {
      release();
    }
  }

  private laneOf(agentId: string): AgentLane {
    let lane = this.lanes.get(agentId);
    if (!lane) {
      lane = { active: 0, lastStartAt: null, queue: [] };
      this.lanes.set(agentId, lane);
    }
    return lane;
  }

  private async acquire(agentId: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("中止しました");
    const lane = this.laneOf(agentId);
    if (lane.active >= this.limits.maxConcurrentPerAgent) {
      await new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          const idx = lane.queue.indexOf(wake);
          if (idx >= 0) lane.queue.splice(idx, 1);
          reject(signal?.reason instanceof Error ? signal.reason : new Error("中止しました"));
        };
        const wake = () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        lane.queue.push(wake);
      });
    } else {
      lane.active++;
    }
    try {
      while (lane.lastStartAt !== null) {
        const waitMs = lane.lastStartAt + this.limits.minGapMs - this.now();
        if (waitMs <= 0) break;
        await sleep(waitMs, signal);
      }
      signal?.throwIfAborted();
      lane.lastStartAt = this.now();
    } catch (e) {
      this.releaseLane(lane);
      throw e;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseLane(lane);
    };
  }

  private releaseLane(lane: AgentLane): void {
    const next = lane.queue.shift();
    if (next) next();
    else lane.active--;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("中止しました"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("中止しました"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
