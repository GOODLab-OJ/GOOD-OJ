import { createHash } from 'crypto';
import { ValidationError } from '../error';
import { DEFAULT_PROMPT_TEMPLATES, renderPromptTemplate } from './promptTemplates';

const ACCEPTED = 1;
const STATUS_TEXTS: Record<number, string> = {
    0: 'Waiting', 1: 'Accepted', 2: 'Wrong Answer', 3: 'Time Limit Exceeded', 4: 'Memory Limit Exceeded',
    5: 'Output Limit Exceeded', 6: 'Runtime Error', 7: 'Compile Error', 8: 'System Error', 9: 'Canceled',
    20: 'Running', 21: 'Compiling', 22: 'Fetched', 31: 'Format Error',
};

export type AiReviewScope = 'zero_only' | 'all_unfinished';
export type AiReviewStrictness = 'lenient' | 'moderate' | 'strict';
export const AI_REVIEW_SUPPORTED_RULES = ['oi', 'ioi', 'strictioi', 'ledo'];
export const AI_REVIEW_CONVERSION_OPTIONS = [30, 50, 70] as const;
const SCOPES: AiReviewScope[] = ['zero_only', 'all_unfinished'];
const STRICTNESSES: AiReviewStrictness[] = ['lenient', 'moderate', 'strict'];
export const RUBRIC_PROMPT_VERSION = 'ai-review-rubric-v1';
export const ANALYSIS_PROMPT_VERSION = 'ai-review-analysis-v2';
export const AI_REVIEW_MAX_ATTEMPTS = 3;

export interface AiReviewSettings {
    enabled: boolean;
    scope: AiReviewScope;
    strictness: AiReviewStrictness;
    conversionPercent: 30 | 50 | 70;
    externalConsent: boolean;
    updatedAt?: Date;
    updatedBy?: number;
}

export const DEFAULT_AI_REVIEW_SETTINGS: AiReviewSettings = {
    enabled: false, scope: 'zero_only', strictness: 'moderate', conversionPercent: 30, externalConsent: false,
};

const toBool = (value: any, fallback: boolean) => {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    return ['true', 'on', '1', 'yes'].includes(String(value).trim().toLowerCase());
};

export const isAiReviewRuleSupported = (rule: string) => AI_REVIEW_SUPPORTED_RULES.includes(rule);

/** Accept both the form field names and the stored setting names. */
export function normalizeAiReviewSettings(input: any = {}, prev?: AiReviewSettings, operator?: number): AiReviewSettings {
    const raw = input || {};
    const old = prev || DEFAULT_AI_REVIEW_SETTINGS;
    const enabled = toBool(raw.enabled ?? raw.aiReviewEnabled, old.enabled);
    const scope = raw.scope ?? raw.aiReviewScope ?? old.scope;
    const strictness = raw.strictness ?? raw.aiReviewStrictness ?? old.strictness;
    const conversionPercent = Number(raw.conversionPercent ?? raw.aiReviewConversion
        ?? raw.aiReviewConversionPercent ?? old.conversionPercent);
    const externalConsent = toBool(raw.externalConsent ?? raw.aiReviewConsent ?? raw.aiReviewShare, old.externalConsent);
    if (!SCOPES.includes(scope)) throw new ValidationError('aiReviewScope', null, '分析范围无效');
    if (!STRICTNESSES.includes(strictness)) throw new ValidationError('aiReviewStrictness', null, '给分尺度无效');
    if (!(AI_REVIEW_CONVERSION_OPTIONS as readonly number[]).includes(conversionPercent)) {
        throw new ValidationError('aiReviewConversion', null, '过程分折算率只能选择 30%、50% 或 70%');
    }
    if (enabled && !externalConsent) {
        throw new ValidationError('aiReviewConsent', null, '开启 AI 辅助判题前，请确认允许向外部模型发送学生代码、编译输出和评测摘要');
    }
    return {
        enabled, scope, strictness, conversionPercent: conversionPercent as 30 | 50 | 70,
        externalConsent, updatedAt: new Date(), updatedBy: operator,
    };
}

export function assertAiReviewRule(rule: string, settings: AiReviewSettings) {
    if (settings.enabled && !isAiReviewRuleSupported(rule)) {
        throw new ValidationError('rule', null, 'XCPC 赛制不支持 AI 过程分，请改用 OI、IOI、乐多或 IOI(严格)');
    }
}

export const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

export interface ScoreInput {
    fullScore: number;
    actualCoverage: number;
    coverageCeilingPercent: number;
    conversionPercent: number;
    pPercent: number;
}

/** Process points for the not-yet-covered part: F × max(0, c-a) × k × p. */
export function computeAdjustment(input: ScoreInput): number {
    const gap = Math.max(0, input.coverageCeilingPercent / 100 - input.actualCoverage);
    return round2(input.fullScore * gap * (input.conversionPercent / 100) * (input.pPercent / 100));
}

export const computeFinalScore = (machineScore: number, input: ScoreInput) => Math.min(
    input.fullScore, round2(machineScore + computeAdjustment(input)),
);

/**
 * Accepted test cases / all test cases (not weighted score). No detail + positive score => null,
 * so the caller records a failure instead of inventing coverage.
 */
export function actualCoverage(record: { status?: number; score?: number; testCases?: { status?: number }[] }): number | null {
    const tests = record?.testCases || [];
    if (tests.length) return tests.filter((t) => t.status === ACCEPTED).length / tests.length;
    if ([7, 31].includes(Number(record?.status)) || Number(record?.score || 0) === 0) return 0;
    return null;
}

/** Everything that makes a judge result a new evaluation version (rejudge => new fingerprint). */
export function fingerprintRecord(record: any): string {
    const cases = (record.testCases || []).map((c: any) => [c.id, c.subtaskId, c.status, c.score, c.time, c.memory]);
    return hashText([
        String(record._id), record.judgeAt ? new Date(record.judgeAt).getTime() : null, record.status, record.score,
        record.time, record.memory, (record.compilerTexts || []).join('\n'), cases, record.subtasks || {},
    ]);
}

export const hashText = (parts: unknown) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');

export const ERROR_TYPES = [
    'compile_error', 'wrong_answer_logic', 'boundary_condition', 'io_format', 'complexity',
    'runtime_error', 'partial_implementation', 'other', 'uncertain',
];
export const ERROR_TYPE_LABELS: Record<string, string> = {
    compile_error: '编译错误', wrong_answer_logic: '思路/逻辑错误', boundary_condition: '边界条件', io_format: '输入输出格式',
    complexity: '复杂度过高', runtime_error: '运行错误', partial_implementation: '实现不完整', other: '其他', uncertain: '无法确定',
};

export class ReviewValidationError extends Error {
    code = 'invalid_model_output';
    constructor(message: string) { super(message); this.name = 'ReviewValidationError'; }
}

const bad = (message: string): never => { throw new ReviewValidationError(`模型返回：${message}`); };
const text = (value: any, name: string, allowEmpty = false) => {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim())) bad(`${name} 字段无效`);
    return value as string;
};
const percent = (value: any) => {
    if (!Number.isInteger(value) || value < 0 || value > 100) bad('c/p 必须是 0–100 的整数');
    return value as number;
};
const strings = (value: any, name: string) => {
    if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) bad(`${name} 字段无效`);
    return (value as string[]).map((x) => x.slice(0, 1000));
};

export interface ReviewRubric {
    keyPoints: string[];
    approaches: { name: string; whenApplicable: string; coverageNotes: string }[];
    qualityCriteria: string[];
    basis?: string;
}

export function validateRubric(value: any): ReviewRubric {
    if (!value || typeof value !== 'object' || Array.isArray(value)) bad('评分依据无效');
    if (!Array.isArray(value.approaches) || !value.approaches.length) bad('未给出可接受方法说明');
    return {
        keyPoints: strings(value.keyPoints, 'keyPoints'),
        approaches: value.approaches.map((a: any) => ({
            name: text(a?.name, 'approaches.name'),
            whenApplicable: text(a?.whenApplicable, 'approaches.whenApplicable', true),
            coverageNotes: text(a?.coverageNotes, 'approaches.coverageNotes', true),
        })),
        qualityCriteria: strings(value.qualityCriteria, 'qualityCriteria'),
        basis: typeof value.basis === 'string' ? value.basis.slice(0, 500) : '',
    };
}

export interface ReviewAnalysis {
    errorType: string;
    reason: string;
    method: string;
    coverageCeilingPercent: number;
    suggestedP: number;
    coverageBasis: string;
    qualityBasis: string;
    relevantLines: { start: number; end: number }[];
    uncertainties: string[];
}

export function validateAnalysis(value: any, codeLineCount: number): ReviewAnalysis {
    if (!value || typeof value !== 'object' || Array.isArray(value)) bad('分析结果无效');
    const relevantLines: { start: number; end: number }[] = [];
    let dropped = false;
    for (const item of Array.isArray(value.relevantLines) ? value.relevantLines : []) {
        const start = Number(item?.start);
        const end = Number(item?.end);
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start && end <= codeLineCount) {
            relevantLines.push({ start, end });
        } else dropped = true;
    }
    const uncertainties = strings(value.uncertainties ?? [], 'uncertainties');
    if (dropped) uncertainties.push('模型返回的代码行号超出范围，已忽略');
    return {
        errorType: ERROR_TYPES.includes(value.errorType) ? value.errorType : 'other',
        reason: text(value.reason, 'reason').slice(0, 2000),
        method: text(value.method, 'method').slice(0, 1000),
        coverageCeilingPercent: percent(value.coverageCeilingPercent),
        suggestedP: percent(value.suggestedP),
        coverageBasis: text(value.coverageBasis, 'coverageBasis', true).slice(0, 2000),
        qualityBasis: text(value.qualityBasis, 'qualityBasis', true).slice(0, 2000),
        relevantLines,
        uncertainties,
    };
}

const str = { type: 'string' };
const strList = { type: 'array', items: str };
const pct = { type: 'integer', minimum: 0, maximum: 100 };
const lines = {
    type: 'array',
    items: {
        type: 'object', properties: { start: { type: 'integer', minimum: 1 }, end: { type: 'integer', minimum: 1 } },
        required: ['start', 'end'], additionalProperties: false,
    },
};

export const RUBRIC_JSON_SCHEMA = {
    type: 'object',
    properties: {
        keyPoints: strList,
        approaches: {
            type: 'array', items: {
                type: 'object', properties: { name: str, whenApplicable: str, coverageNotes: str },
                required: ['name', 'whenApplicable', 'coverageNotes'], additionalProperties: false,
            },
        },
        qualityCriteria: strList,
        basis: str,
    },
    required: ['keyPoints', 'approaches', 'qualityCriteria', 'basis'],
    additionalProperties: false,
};

export const ANALYSIS_JSON_SCHEMA = {
    type: 'object',
    properties: {
        errorType: { type: 'string', enum: ERROR_TYPES }, reason: str, method: str,
        coverageCeilingPercent: pct, suggestedP: pct, coverageBasis: str, qualityBasis: str,
        relevantLines: lines, uncertainties: strList,
    },
    required: ['errorType', 'reason', 'method', 'coverageCeilingPercent', 'suggestedP',
        'coverageBasis', 'qualityBasis', 'relevantLines', 'uncertainties'],
    additionalProperties: false,
};

const STRICTNESS_GUIDE: Record<AiReviewStrictness, string> = {
    lenient: '宽松：重点看核心算法方向和主要过程。小笔误、边界缺漏的扣分要轻；suggestedP 偏向宽松。',
    moderate: '适中：方法思路和关键过程都成立才给较高过程分，常见边界错误要降低 suggestedP。',
    strict: '严格：思路、复杂度、边界、实现完整性都要求高；只有真正成立的步骤才给高 suggestedP，不确定则给保守值。',
};
export const strictnessGuide = (strictness: AiReviewStrictness) => STRICTNESS_GUIDE[strictness] || STRICTNESS_GUIDE.moderate;

export function judgeSummary(record: any) {
    let tests = record.testCases || [];
    if (tests.length > 60) tests = tests.slice(0, 60).concat([{ note: '其余测试点省略' }]);
    return {
        status: STATUS_TEXTS[record.status] || String(record.status), score: record.score,
        time: record.time, memory: record.memory,
        compilerText: (record.compilerTexts || []).join('\n').slice(0, 4000),
        subtasks: record.subtasks || null,
        testCases: tests.map((c: any) => (c.note ? c : {
            id: c.id, subtaskId: c.subtaskId, status: c.status, score: c.score, time: c.time, memory: c.memory,
        })),
    };
}

function promptInstructions(kind: 'review.rubric' | 'review.analysis', strictness: AiReviewStrictness, template?: string) {
    return renderPromptTemplate(kind, template || DEFAULT_PROMPT_TEMPLATES[kind].defaultTemplate, {
        strictness, strictnessGuide: strictnessGuide(strictness),
    });
}

export function buildRubricPrompt(input: {
    title: string; statement: string; fullScore: number; strictness: AiReviewStrictness; testGroups: unknown;
    hasReferenceSolution: boolean; referenceSolution?: string | null;
}, template?: string) {
    return {
        instructions: promptInstructions('review.rubric', input.strictness, template),
        data: {
            task: 'rubric', title: input.title, statement: String(input.statement || '').slice(0, 10000),
            fullScore: input.fullScore, strictness: input.strictness, testGroups: input.testGroups || null,
            hasReferenceSolution: input.hasReferenceSolution,
            referenceSolution: input.referenceSolution ? String(input.referenceSolution).slice(0, 12000) : null,
        },
        schema: RUBRIC_JSON_SCHEMA, schemaName: 'ai_review_rubric',
    };
}

export function buildAnalysisPrompt(input: {
    statement: string; rubric: ReviewRubric; strictness: AiReviewStrictness; code: string; lang: string;
    fullScore: number; machinePoints: number; actualCoveragePercent: number; recordSummary: unknown;
}, template?: string) {
    return {
        instructions: promptInstructions('review.analysis', input.strictness, template),
        data: {
            task: 'analyze', statement: String(input.statement || '').slice(0, 8000), rubric: input.rubric,
            strictness: input.strictness,
            codeWithLineNumbers: input.code.split(/\r?\n/).map((line, i) => `${i + 1}: ${line}`).join('\n'),
            lang: input.lang, fullScore: input.fullScore, machinePoints: input.machinePoints,
            actualCoveragePercent: input.actualCoveragePercent, judgeSummary: input.recordSummary,
        },
        schema: ANALYSIS_JSON_SCHEMA, schemaName: 'ai_review_analysis',
    };
}

export interface FinalOverlayEntry {
    uid: number; pid: number; rid: any; versionKey: string; machinePoints: number; finalPoints: number;
    adjustment: number; decision: string; finalPPercent: number;
}

/** The scoreboard and release path must agree which confirmation still applies to the current final record. */
export function confirmedMark(ts: { uid: number; detail?: Record<number, { rid?: unknown }> }, pid: number,
    overlay: Record<string, FinalOverlayEntry>) {
    const entry = overlay[`${ts.uid}/${pid}`];
    const rid = ts.detail?.[pid]?.rid;
    return entry && rid && String(entry.rid) === String(rid) ? entry : undefined;
}

const fmtScore = (value: number) => Number.isInteger(value) ? String(value) : String(round2(value));

/**
 * Project confirmed adjustments onto a copy of the scoreboard rows. Never writes to tsdoc/record/journal.
 * Supports the OI-column rules only (oi / ioi / strictioi / ledo).
 */
export function applyFinalScores(tdoc: any, rows: any[], tsdocs: any[], overlay: Record<string, FinalOverlayEntry>) {
    if (!rows?.length || !tdoc.aiReview?.enabled || !isAiReviewRuleSupported(tdoc.rule)) return rows;
    const header: any[] = rows[0];
    const idxUser = header.findIndex((c) => c?.type === 'user');
    const idxTotal = header.findIndex((c) => c?.type === 'total_score');
    const idxRank = header.findIndex((c) => c?.type === 'rank');
    const nProblems = tdoc.pids.length;
    const problemStart = idxTotal + 1;
    if (idxUser < 0 || idxTotal < 0 || header.length < problemStart + nProblems) return rows;
    const tsByUid = new Map(tsdocs.map((ts) => [String(ts.uid), ts]));
    const newHeader = header.concat(
        { type: 'string', value: '初始总分' }, { type: 'string', value: '调整分' }, { type: 'string', value: '最终总分' },
    );
    const data: { row: any[]; total: number; unrank: boolean; sourceOrder: number }[] = [];
    for (let r = 1; r < rows.length; r++) {
        if (!Array.isArray(rows[r])) continue;
        const row = rows[r].slice();
        const ts: any = tsByUid.get(String(row[idxUser]?.raw)) || { detail: {} };
        let adjustment = 0;
        for (let i = 0; i < nProblems; i++) {
            const pid = tdoc.pids[i];
            const cell = row[problemStart + i];
            const ov = cell && confirmedMark(ts, pid, overlay);
            if (!ov) continue;
            const F = Number(tdoc.score?.[pid] ?? 100) || 100;
            const adj = round2(ov.finalPoints - ov.machinePoints);
            adjustment += adj;
            if (cell.type === 'records' && Array.isArray(cell.raw)) {
                cell.type = 'record';
                cell.raw = ts.detail?.[pid]?.rid ?? null;
            }
            cell.value = fmtScore(ov.finalPoints);
            cell.score = Math.round((ov.finalPoints / F) * 100) || 0;
            cell.hover = `初始分 ${fmtScore(ov.machinePoints)} + 调整 ${fmtScore(Math.max(0, adj))} = 最终 ${fmtScore(ov.finalPoints)}`;
        }
        adjustment = round2(adjustment);
        const machineTotal = Number(ts.score || 0);
        const finalTotal = round2(machineTotal + adjustment);
        if (row[idxTotal]) {
            row[idxTotal].value = fmtScore(finalTotal);
            row[idxTotal].hover = adjustment
                ? `初始总分 ${fmtScore(machineTotal)} + 调整 ${fmtScore(adjustment)} = 最终 ${fmtScore(finalTotal)}`
                : (row[idxTotal].hover || '');
        }
        row.push(
            { type: 'string', value: fmtScore(machineTotal) }, { type: 'string', value: fmtScore(adjustment) },
            { type: 'string', value: fmtScore(finalTotal) },
        );
        data.push({ row, total: finalTotal, unrank: !!ts.unrank, sourceOrder: r });
    }
    data.sort((a, b) => (b.total - a.total) || (a.sourceOrder - b.sourceOrder));
    let lastTotal: number | null = null;
    let lastRank = 0;
    let rankedCount = 0;
    for (const entry of data) {
        if (idxRank < 0) break;
        if (entry.unrank) { entry.row[idxRank].value = '0'; continue; }
        rankedCount++;
        if (lastTotal === null || entry.total !== lastTotal) lastRank = rankedCount;
        entry.row[idxRank].value = String(lastRank);
        lastTotal = entry.total;
    }
    rows.splice(0, rows.length, newHeader, ...data.map((d) => d.row));
    return rows;
}
