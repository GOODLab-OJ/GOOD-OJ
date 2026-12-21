import type { Context } from 'hydrooj';
import { ask, configured } from './client';

export function apply(ctx: Context) {
    ctx.provide('goodojAI', { ask, configured });
}

export type ModelService = { ask: typeof ask; configured: typeof configured };
