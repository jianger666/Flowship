/**
 * 有界容量 + TTL 的轻量化 Map 缓存（LRU 淘汰 + 读取过期主动删除）。
 *
 * 适用于长驻桌面端服务端进程内的模块级缓存，避免只增不减导致的慢速内存泄漏。
 * 利用 JS Map 的插入顺序特性：命中时 delete + set 刷新热度，超限淘汰最久未用的头部条目。
 */

export interface LruTtlMapOptions {
  /** 允许保存的最大条目数（必须 >= 1） */
  maxEntries: number;
  /** 生存时间（毫秒）；<= 0 或 undefined 表示仅按容量 LRU 淘汰、不按时间过期 */
  ttlMs?: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number | null;
}

export class LruTtlMap<K, V> {
  private readonly store = new Map<K, CacheEntry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number | null;

  constructor(opts: LruTtlMapOptions) {
    if (!Number.isFinite(opts.maxEntries) || opts.maxEntries < 1) {
      throw new Error(`LruTtlMap maxEntries must be >= 1, got ${opts.maxEntries}`);
    }
    this.maxEntries = Math.floor(opts.maxEntries);
    this.ttlMs =
      typeof opts.ttlMs === "number" && opts.ttlMs > 0 ? opts.ttlMs : null;
  }

  get size(): number {
    return this.store.size;
  }

  get(key: K, now: number = Date.now()): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== null && now >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    // 刷新 LRU 顺序：移到尾部
    this.store.delete(key);
    this.store.set(key, entry);
    return entry.value;
  }

  has(key: K, now: number = Date.now()): boolean {
    const entry = this.store.get(key);
    if (!entry) return false;
    if (entry.expiresAt !== null && now >= entry.expiresAt) {
      this.store.delete(key);
      return false;
    }
    return true;
  }

  set(key: K, value: V, now: number = Date.now(), customTtlMs?: number): void {
    const effectiveTtl =
      typeof customTtlMs === "number"
        ? customTtlMs > 0
          ? customTtlMs
          : null
        : this.ttlMs;
    const expiresAt = effectiveTtl !== null ? now + effectiveTtl : null;

    if (this.store.has(key)) {
      this.store.delete(key);
    }
    this.store.set(key, { value, expiresAt });

    // 优先驱逐最旧的条目（LRU 头部）
    while (this.store.size > this.maxEntries) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.store.delete(oldestKey);
    }
  }

  delete(key: K): boolean {
    return this.store.delete(key);
  }

  clear(): void {
    this.store.clear();
  }

  /** 主动清扫所有已过期条目（供低频维护路径调用） */
  pruneExpired(now: number = Date.now()): number {
    let removed = 0;
    for (const [k, entry] of this.store) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.store.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  keys(): MapIterator<K> {
    return this.store.keys();
  }

  entries(now: number = Date.now()): Array<[K, V]> {
    const out: Array<[K, V]> = [];
    for (const [k, entry] of this.store) {
      if (entry.expiresAt !== null && now >= entry.expiresAt) {
        this.store.delete(k);
        continue;
      }
      out.push([k, entry.value]);
    }
    return out;
  }
}
