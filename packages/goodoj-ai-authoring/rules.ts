import {
    assemble, Choice, levels, matches, requireInput, Slot, validateSlots, ValidationError,
} from 'hydrooj/authoring';

const string = { type: 'string' };
const strings = { type: 'array', items: string };
export const reviewSchema = {
    title: string, statement: string, tags: strings, level: { type: 'string', enum: levels },
    suggestions: strings, inputs: strings,
};
const numbers = { type: 'array', items: { type: 'integer' } };
export const planSchema = { minutes: { type: 'integer' }, bands: numbers, scores: numbers, tags: strings };
export function unpackPlan(plan: { minutes: number; bands: number[]; scores: number[]; tags: string[] }, tags: string[]) {
    requireInput(Number.isInteger(plan.minutes) && plan.minutes >= 1 && plan.minutes <= 1440, '时长无效');
    requireInput(plan.bands.length === plan.scores.length && plan.tags.length === plan.scores.length, '请明确每题的分值与难度');
    const slots = plan.bands.map((level, i) => ({ level, score: plan.scores[i], tag: plan.tags[i] }));
    const total = plan.scores.reduce((v, score) => v + score, 0);
    validateSlots(slots, total);
    requireInput(slots.every((slot) => !slot.tag || tags.includes(slot.tag)), '包含题库中没有的标签，请修改描述');
    return { slots, total, minutes: plan.minutes };
}
const recommendation = {
    id: { type: 'integer' }, minutes: { type: 'integer' }, algorithm: string, complexity: string, reason: string,
};
export const paperSchema = {
    picks: { type: 'array', items: {
        type: 'object', properties: recommendation, required: Object.keys(recommendation), additionalProperties: false,
    } },
    reason: string, similarity: string,
};

export const priorities = {
    coverage: '扩大知识点覆盖',
    diverse: '避免相似解法',
    progression: '难度逐步递增',
    duration: '匹配考试时长',
    fresh: '减少近期原题',
};

// Seed a feasible set before sampling alternatives round-robin, so a rare tag or lock cannot be lost.
export function shortlist(bank: Choice[], slots: Slot[], recent: Map<number, number>) {
    const sorted = [...bank].sort((a, b) => (recent.get(a.id) || 0) - (recent.get(b.id) || 0));
    // Keep recent questions out of the prompt unless needed for a valid assignment.
    const locks = new Set(slots.map((s) => s.locked).filter(Boolean));
    const unused = sorted.filter((p) => !recent.has(p.id) || locks.has(p.id));
    let seed: number[];
    try {
        seed = assemble(unused, slots);
    } catch (e) {
        if (!(e instanceof ValidationError) || unused.length === sorted.length) throw e;
        seed = assemble(sorted, slots);
    }
    const ids = new Set(seed);
    const eligible = sorted.filter((p) => !recent.has(p.id) || ids.has(p.id));
    const pools = slots.map((s) => eligible.filter((p) => matches(p, s) && (s.locked || !locks.has(p.id))));
    for (let i = 0; i < sorted.length && ids.size < 48; i++) {
        for (const pool of pools) {
            if (pool[i]) ids.add(pool[i].id);
            if (ids.size === 48) break;
        }
    }
    return {
        candidates: sorted.filter((p) => ids.has(p.id)),
        conditions: slots.map(({ level, tag, score, locked }, i) => ({
            level: levels[level], tag, score, locked: locked || 0,
            allowedIds: pools[i].filter((p) => ids.has(p.id)).map((p) => p.id),
        })),
    };
}

export function excerpt(content: string) {
    return content.split(/^#{1,6}\s*(样例|示例|Sample|Examples?)/im)[0]
        .replace(/https?:\/\/\S+|file:\/\/\S+|<\/?[a-z][^>]*>/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 320);
}

interface PickAnalysis {
    id: number;
    minutes: number;
    reason: string;
    algorithm: string;
    complexity: string;
}
export function verifyRecommendations(result: { picks: PickAnalysis[]; reason: string; similarity: string },
    conditions: { allowedIds: number[] }[]) {
    const ids = result.picks.map((p) => p.id);
    requireInput(ids.length === conditions.length && new Set(ids).size === ids.length
        && ids.every((id, i) => conditions[i].allowedIds.includes(id)), 'AI 选题未满足题位或去重要求，未替换试卷。请重试或使用条件随机组卷');
    requireInput(result.reason.trim() && result.similarity.trim() && result.picks.every((p) => p.minutes > 0 && p.minutes <= 1440
        && p.reason.trim() && p.algorithm.trim() && p.complexity.trim()), 'AI 分析不完整，未替换试卷，请重试');
    return { ...result, ids };
}
