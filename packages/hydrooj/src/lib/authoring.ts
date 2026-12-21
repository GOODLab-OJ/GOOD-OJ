import { ValidationError } from '../error';

export const levels = ['基础', '简单', '中等', '困难'];
export function band(n: number) {
    if (!Number.isInteger(n) || n < 1 || n > 10) return -1;
    return n <= 2 ? 0 : n <= 4 ? 1 : n <= 7 ? 2 : 3;
}

export function requireInput(ok: unknown, reason: string) {
    if (!ok) throw new ValidationError('参数', null, reason);
}

export interface Choice { id: number; level: number; tags: string[]; title: string; count: number }
export interface Slot { level: number; tag: string; score: number; locked?: number; exclude?: number }

export function validateSlots(slots: Slot[], total: number) {
    requireInput(Array.isArray(slots) && slots.length >= 1 && slots.length <= 12, '请选择 1 至 12 道题');
    for (const s of slots) {
        requireInput(s && [s.locked, s.exclude].every((id) => id === undefined || (Number.isSafeInteger(id) && id >= 0))
            && levels[s.level] && Number.isInteger(s.level) && typeof s.tag === 'string'
            && s.tag.length <= 60 && Number.isInteger(s.score) && s.score > 0 && s.score <= 1000, '难度、知识点或分值有误');
    }
    requireInput(slots.reduce((n, s) => n + s.score, 0) === total, '每题分值之和应等于总分');
}

export function matches(p: Choice, s: Slot) {
    return p.level === s.level && (!s.tag || p.tags.includes(s.tag)) && (!s.locked || s.locked === p.id) && p.id !== s.exclude;
}

// Bipartite matching lets a narrower slot displace an earlier, more flexible choice.
export function assemble(bank: Choice[], slots: Slot[], preferred: number[] = []) {
    const owner = new Map<number, number>();
    const choices = slots.map((s, i) => bank.filter((p) => matches(p, s))
        .sort((a, b) => Number(b.id === preferred[i]) - Number(a.id === preferred[i])));
    function place(index: number, visited: Set<number>): boolean {
        for (const p of choices[index]) {
            if (visited.has(p.id)) continue;
            visited.add(p.id);
            if (!owner.has(p.id) || place(owner.get(p.id), visited)) {
                owner.set(p.id, index);
                return true;
            }
        }
        return false;
    }
    const result: number[] = [];
    slots.forEach((s, i) => requireInput(place(i, new Set()),
        `第 ${i + 1} 题（${levels[s.level]} ${s.tag}）没有不重复的可用题目，请调整条件或解锁`));
    owner.forEach((idx, pid) => { result[idx] = pid; });
    return result;
}

export interface AuthoringExtension {
    configured(): boolean;
    priorities: Record<string, string>;
    plan(handler: import('../service/server').Handler, bank: Choice[]): Promise<unknown>;
    recommend(handler: import('../service/server').Handler, bank: Choice[], slots: Slot[]): Promise<unknown>;
}
