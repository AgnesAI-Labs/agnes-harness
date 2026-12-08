/**
 * capability: tool:sidebar.right.pane.tab
 *
 * 通用槽位注册表，为右侧边栏标签页提供 register / list，
 * 并在同一槽位内保证 id 唯一、按 order 稳定排序。
 * 缺口的四要素说明见同目录 types.ts。
 */

import type { Disposable } from './types.js';

export interface SlotRegistry {
  register<T>(slot: string, contribution: T): Disposable;
  list<T>(slot: string): readonly T[];
  has(slot: string): boolean;
}

interface Entry {
  readonly value: unknown;
  readonly seq: number;
}

function readOrder(value: unknown): number {
  if (value && typeof value === 'object' && 'order' in value) {
    const order = (value as { order?: unknown }).order;
    if (typeof order === 'number' && Number.isFinite(order)) return order;
  }
  return Number.POSITIVE_INFINITY;
}

function readId(value: unknown): string | undefined {
  if (value && typeof value === 'object' && 'id' in value) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === 'string' && id.length > 0) return id;
  }
  return undefined;
}

export class InMemorySlotRegistry implements SlotRegistry {
  private readonly buckets = new Map<string, Entry[]>();
  private seq = 0;

  register<T>(slot: string, contribution: T): Disposable {
    let bucket = this.buckets.get(slot);
    if (!bucket) {
      bucket = [];
      this.buckets.set(slot, bucket);
    }

    const nextId = readId(contribution);
    if (nextId && bucket.some((entry) => readId(entry.value) === nextId)) {
      throw new Error(`[slots] duplicate contribution id "${nextId}" in slot "${slot}"`);
    }

    const entry: Entry = { value: contribution, seq: this.seq++ };
    bucket.push(entry);
    bucket.sort((a, b) => readOrder(a.value) - readOrder(b.value) || a.seq - b.seq);

    let disposed = false;
    return {
      dispose: () => {
        if (disposed) return;
        disposed = true;
        const current = this.buckets.get(slot);
        if (!current) return;
        const index = current.indexOf(entry);
        if (index >= 0) current.splice(index, 1);
        if (current.length === 0) this.buckets.delete(slot);
      },
    };
  }

  list<T>(slot: string): readonly T[] {
    return (this.buckets.get(slot) ?? []).map((entry) => entry.value as T);
  }

  has(slot: string): boolean {
    return this.buckets.has(slot);
  }
}
