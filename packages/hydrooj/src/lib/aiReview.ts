import { createHash } from 'crypto';
import { ValidationError } from '../error';
import { DEFAULT_PROMPT_TEMPLATES, renderPromptTemplate } from './promptTemplates';

// Local numeric constants keep this pure library importable by unit tests without global.Hydro.
const STATUS_ACCEPTED = 1;
const STATUS_COMPILE_ERROR = 7;
const STATUS_FORMAT_ERROR = 31;
const STATUS_TEXTS: Record<number, string> = {
    0: 'Waiting', 1: 'Accepted', 2: 'Wrong Answer', 3: 'Time Limit Exceeded', 4: 'Memory Limit Exceeded',
    5: 'Output Limit Exceeded', 6: 'Runtime Error', 7: 'Compile Error', 8: 'System Error', 9: 'Canceled',
    20: 'Running', 21: 'Compiling', 22: 'Fetched', 31: 'Format Error',
};

export type AiReviewScope = 'zero_only' | 'all_unfinished';
export type AiReviewStrictness = 'lenient' | 'moderate' | 'strict';

export const AI_REVIEW_SUPPORTED_RULES = ['oi', 'ioi', 'strictioi', 'ledo'];
export const AI_REVIEW_CONVERSION_OPTIONS = [30, 50, 70] as const;
export const AI_REVIEW_SCOPE_OPTIONS: AiReviewScope[] = ['zero_only', 'all_unfinished'];
export const AI_REVIEW_STRICTNESS_OPTIONS: AiReviewStrictness[] = ['lenient', 'moderate', 'strict'];
export const RUBRIC_PROMPT_VERSION = 'ai-review-rubric-v1';
export const ANALYSIS_PROMPT_VERSION = 'ai-review-analysis-v2';
export const AI_REVIEW_MAX_ATTEMPTS = 3;
export const AI_REVIEW_ACTOR_SYSTEM = 0;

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
    enabled: false,
    scope: 'zero_only',
    strictness: 'moderate',
    conversionPercent: 30,
    externalConsent: false,
};

function toBool(value: any, fallback: boolean): boolean {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'number') return value !== 0;
    return ['true', 'on', '1', 'yes'].includes(String(value).trim().toLowerCase());
}

export function isAiReviewRuleSupported(rule: string): boolean {
    return AI_REVIEW_SUPPORTED_RULES.includes(rule);
}

/** Normalize and validate the AI-review fields from a contest form/body. */
export function normalizeAiReviewSettings(input: any = {}, prev?: AiReviewSettings, operator?: number): AiReviewSettings {
    const raw = input || {};
    const p = prev || DEFAULT_AI_REVIEW_SETTINGS;
    const enabled = toBool(raw.enabled ?? raw.aiReviewEnabled, p.enabled);
    const scope = raw.scope ?? raw.aiReviewScope ?? p.scope;
    const strictness = raw.strictness ?? raw.aiReviewStrictness ?? p.strictness;
    const conversionRaw = raw.conversionPercent ?? raw.aiReviewConversion ?? raw.aiReviewConversionPercent ?? p.conversionPercent;
    const conversionPercent = Number(conversionRaw);
    const consentRaw = raw.externalConsent ?? raw.aiReviewConsent ?? raw.aiReviewShare;
    const externalConsent = toBool(consentRaw, p.externalConsent);
    if (!AI_REVIEW_SCOPE_OPTIONS.includes(scope)) {
        throw new ValidationError('aiReviewScope', null, '分析范围只能是只看零分卷或所有未满分答卷');
    }
    if (!AI_REVIEW_STRICTNESS_OPTIONS.includes(strictness)) {
        throw new ValidationError('aiReviewStrictness', null, '给分尺度只能是宽松、适中或严格');
    }
    if (!(AI_REVIEW_CONVERSION_OPTIONS as readonly number[]).includes(conversionPercent)) {
        throw new ValidationError('aiReviewConversion', null, '过程分折算率只能选择 30%、50% 或 70%');
    }
    if (enabled && !externalConsent) {
        throw new ValidationError('aiReviewConsent', null, '开启 AI 辅助判题前，请确认允许向外部模型发送学生代码、编译输出和评测摘要');
    }
    return {
        enabled,
        scope,
        strictness,
        conversionPercent: conversionPercent as 30 | 50 | 70,
        externalConsent,
        updatedAt: new Date(),
        updatedBy: operator,
    };
}

export function assertAiReviewRule(rule: string, settings: AiReviewSettings) {
    if (settings.enabled && !isAiReviewRuleSupported(rule)) {
        throw new ValidationError('rule', null, 'XCPC 赛制暂不支持 AI 过程分，请改用 OI、IOI、乐多或 IOI(严格)');
    }
}

export function round2(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
}

export interface ScoreInput {
    fullScore: number;
    actualCoverage: number;
    coverageCeilingPercent: number;
    conversionPercent: number;
    pPercent: number;
}

/** Extra process points, expressed in the same points as fullScore. */
export function computeAdjustment(input: ScoreInput): number {
    const { fullScore, actualCoverage, coverageCeilingPercent, conversionPercent, pPercent } = input;
    const gap = Math.max(0, coverageCeilingPercent / 100 - actualCoverage);
    return round2(fullScore * gap * (conversionPercent / 100) * (pPercent / 100));
}

export function computeFinalScore(machineScore: number, input: ScoreInput): number {
    return Math.min(input.fullScore, round2(machineScore + computeAdjustment(input)));
}

/**
 * Actual test-point coverage used for the coverage gap.
 * This uses the number of accepted test cases over all test cases (not weighted score).
 * Returns null when the record has a positive score but the judge details are missing.
 */
export function actualCoverage(record: { status?: number; score?: number; testCases?: { status?: number }[] }): number | null {
    const tests = record?.testCases || [];
    if (tests.length) {
        const accepted = tests.filter((t) => t.status === STATUS_ACCEPTED).length;
        return accepted / tests.length;
    }
    if (record?.status === STATUS_COMPILE_ERROR
        || record?.status === STATUS_FORMAT_ERROR
        || Number(record?.score || 0) === 0) return 0;
    return null;
}

/** Stable fingerprint covering everything that makes an evaluation result a new version. */
export function fingerprintRecord(record: any): string {
    const cases = (record.testCases || []).map((c: any) => [c.id, c.subtaskId, c.status, c.score, c.time, c.memory]);
    const subtasks = record.subtasks || {};
    const payload = [
        String(record._id),
        record.judgeAt ? new Date(record.judgeAt).getTime() : null,
        record.status,
        record.score,
        record.time,
        record.memory,
        (record.compilerTexts || []).join('\n'),
        cases,
        subtasks,
    ];
    return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

export function hashText(parts: unknown): string {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export const ERROR_TYPES = [
    'compile_error', 'wrong_answer_logic', 'boundary_condition', 'io_format', 'complexity',
    'runtime_error', 'partial_implementation', 'other', 'uncertain',
];
export const ERROR_TYPE_LABELS: Record<string, string> = {
    compile_error: '编译错误',
    wrong_answer_logic: '思路/逻辑错误',
    boundary_condition: '边界条件',
    io_format: '输入输出格式',
    complexity: '复杂度过高',
    runtime_error: '运行错误',
    partial_implementation: '实现不完整',
    other: '其他',
    uncertain: '无法确定',
};

export class ReviewValidationError extends Error {
    code: string;

    constructor(code: string, message: string) {
        super(message);
        this.name = 'ReviewValidationError';
        this.code = code;
    }
}

function requireString(value: any, name: string, allowEmpty = false): string {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
        throw new ReviewValidationError('invalid_model_output', `模型返回的 ${name} 字段无效`);
    }
    return value;
}

function requirePercent(value: any, name: string): number {
    if (!Number.isInteger(value) || value < 0 || value > 100) {
        throw new ReviewValidationError('invalid_model_output', `模型返回的 ${name} 必须是 0–100 的整数`);
    }
    return value;
}

function requireStringArray(value: any, name: string): string[] {
    if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) {
        throw new ReviewValidationError('invalid_model_output', `模型返回的 ${name} 字段无效`);
    }
    return value.map((x: string) => x.slice(0, 1000));
}

export interface ReviewRubric {
    keyPoints: string[];
    approaches: { name: string; whenApplicable: string; coverageNotes: string }[];
    qualityCriteria: string[];
    basis?: string;
}

export function validateRubric(value: any): ReviewRubric {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ReviewValidationError('invalid_model_output', '模型返回的评分依据无效');
    }
    const keyPoints = requireStringArray(value.keyPoints, 'keyPoints');
    if (!Array.isArray(value.approaches) || !value.approaches.length) {
        throw new ReviewValidationError('invalid_model_output', '模型未给出可接受方法说明');
    }
    const approaches = value.approaches.map((a: any) => {
        if (!a || typeof a !== 'object') throw new ReviewValidationError('invalid_model_output', 'approach 无效');
        return {
            name: requireString(a.name, 'approaches.name'),
            whenApplicable: requireString(a.whenApplicable, 'approaches.whenApplicable', true),
            coverageNotes: requireString(a.coverageNotes, 'approaches.coverageNotes', true),
        };
    });
    const qualityCriteria = requireStringArray(value.qualityCriteria, 'qualityCriteria');
    return {
        keyPoints,
        approaches,
        qualityCriteria,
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
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new ReviewValidationError('invalid_model_output', '模型返回的分析结果无效');
    }
    const rawLines = Array.isArray(value.relevantLines) ? value.relevantLines : [];
    const relevantLines: { start: number; end: number }[] = [];
    const dropped: string[] = [];
    for (const item of rawLines) {
        const start = Number(item?.start);
        const end = Number(item?.end);
        if (Number.isInteger(start) && Number.isInteger(end) && start >= 1 && end >= start && end <= codeLineCount) {
            relevantLines.push({ start, end });
        } else {
            dropped.push('模型返回的代码行号超出范围，已忽略');
        }
    }
    const errorType = ERROR_TYPES.includes(value.errorType) ? value.errorType : 'other';
    const uncertainties = requireStringArray(value.uncertainties ?? [], 'uncertainties');
    if (dropped.length) uncertainties.push(...Array.from(new Set(dropped)));
    return {
        errorType,
        reason: requireString(value.reason, 'reason').slice(0, 2000),
        method: requireString(value.method, 'method').slice(0, 1000),
        coverageCeilingPercent: requirePercent(value.coverageCeilingPercent, 'coverageCeilingPercent'),
        suggestedP: requirePercent(value.suggestedP, 'suggestedP'),
        coverageBasis: requireString(value.coverageBasis, 'coverageBasis', true).slice(0, 2000),
        qualityBasis: requireString(value.qualityBasis, 'qualityBasis', true).slice(0, 2000),
        relevantLines,
        uncertainties,
    };
}

const STRING_SCHEMA = { type: 'string' };
const STRING_ARRAY_SCHEMA = { type: 'array', items: STRING_SCHEMA };
const PERCENT_SCHEMA = { type: 'integer', minimum: 0, maximum: 100 };
const LINES_SCHEMA = {
    type: 'array',
    items: {
        type: 'object',
        properties: { start: { type: 'integer', minimum: 1 }, end: { type: 'integer', minimum: 1 } },
        required: ['start', 'end'],
        additionalProperties: false,
    },
};

export const RUBRIC_JSON_SCHEMA = {
    type: 'object',
    properties: {
        keyPoints: STRING_ARRAY_SCHEMA,
        approaches: {
            type: 'array',
            items: {
                type: 'object',
                properties: { name: STRING_SCHEMA, whenApplicable: STRING_SCHEMA, coverageNotes: STRING_SCHEMA },
                required: ['name', 'whenApplicable', 'coverageNotes'],
                additionalProperties: false,
            },
        },
        qualityCriteria: STRING_ARRAY_SCHEMA,
        basis: STRING_SCHEMA,
    },
    required: ['keyPoints', 'approaches', 'qualityCriteria', 'basis'],
    additionalProperties: false,
};

export const ANALYSIS_JSON_SCHEMA = {
    type: 'object',
    properties: {
        errorType: { type: 'string', enum: ERROR_TYPES },
        reason: STRING_SCHEMA,
        method: STRING_SCHEMA,
        coverageCeilingPercent: PERCENT_SCHEMA,
        suggestedP: PERCENT_SCHEMA,
        coverageBasis: STRING_SCHEMA,
        qualityBasis: STRING_SCHEMA,
        relevantLines: LINES_SCHEMA,
        uncertainties: STRING_ARRAY_SCHEMA,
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

export function strictnessGuide(strictness: AiReviewStrictness): string {
    return STRICTNESS_GUIDE[strictness] || STRICTNESS_GUIDE.moderate;
}

function lineNumberedCode(code: string): string {
    return code.split(/\r?\n/).map((line, i) => `${i + 1}: ${line}`).join('\n');
}

export function judgeSummary(record: any) {
    let tests = record.testCases || [];
    if (tests.length > 60) tests = tests.slice(0, 60).concat([{ note: '其余测试点省略' } as any]);
    return {
        status: STATUS_TEXTS[record.status] || String(record.status),
        score: record.score,
        time: record.time,
        memory: record.memory,
        compilerText: (record.compilerTexts || []).join('\n').slice(0, 4000),
        subtasks: record.subtasks || null,
        testCases: tests.map((c: any) => (c.note ? c : {
            id: c.id, subtaskId: c.subtaskId, status: c.status, score: c.score, time: c.time, memory: c.memory,
        })),
    };
}

export function buildRubricPrompt(input: {
    title: string;
    statement: string;
    fullScore: number;
    strictness: AiReviewStrictness;
    testGroups: unknown;
    hasReferenceSolution: boolean;
    referenceSolution?: string | null;
}, template = DEFAULT_PROMPT_TEMPLATES['review.rubric'].defaultTemplate) {
    const instructions = renderPromptTemplate('review.rubric', template, {
        strictness: input.strictness,
        strictnessGuide: strictnessGuide(input.strictness),
    });
    const data = {
        task: 'rubric',
        title: input.title,
        statement: String(input.statement || '').slice(0, 10000),
        fullScore: input.fullScore,
        strictness: input.strictness,
        testGroups: input.testGroups || null,
        hasReferenceSolution: input.hasReferenceSolution,
        referenceSolution: input.referenceSolution ? String(input.referenceSolution).slice(0, 12000) : null,
    };
    return { instructions, data, schema: RUBRIC_JSON_SCHEMA, schemaName: 'ai_review_rubric' };
}

export function buildAnalysisPrompt(input: {
    statement: string;
    rubric: ReviewRubric;
    strictness: AiReviewStrictness;
    code: string;
    lang: string;
    fullScore: number;
    machinePoints: number;
    actualCoveragePercent: number;
    recordSummary: unknown;
}, template = DEFAULT_PROMPT_TEMPLATES['review.analysis'].defaultTemplate) {
    const instructions = renderPromptTemplate('review.analysis', template, {
        strictness: input.strictness,
        strictnessGuide: strictnessGuide(input.strictness),
    });
    const data = {
        task: 'analyze',
        statement: String(input.statement || '').slice(0, 8000),
        rubric: input.rubric,
        strictness: input.strictness,
        codeWithLineNumbers: lineNumberedCode(input.code),
        lang: input.lang,
        fullScore: input.fullScore,
        machinePoints: input.machinePoints,
        actualCoveragePercent: input.actualCoveragePercent,
        judgeSummary: input.recordSummary,
    };
    return { instructions, data, schema: ANALYSIS_JSON_SCHEMA, schemaName: 'ai_review_analysis' };
}

export function toPercent(value: number): number {
    return Math.round(value * 10000) / 100;
}

export interface FinalOverlayEntry {
    uid: number;
    pid: number;
    rid: any;
    versionKey: string;
    machinePoints: number;
    finalPoints: number;
    adjustment: number;
    decision: string;
    finalPPercent: number;
}

// Results and the scoreboard must agree on which confirmations still apply.
export function confirmedMark(ts: { uid: number; detail?: Record<number, { rid?: unknown }> }, pid: number,
    overlay: Record<string, FinalOverlayEntry>) {
    const entry = overlay[ts.uid + '/' + pid];
    const rid = ts.detail?.[pid]?.rid;
    return entry && rid && String(entry.rid) === String(rid) ? entry : undefined;
}

function fmtScore(value: number): string {
    return Number.isInteger(value) ? String(value) : String(round2(value));
}

/**
 * Apply confirmed AI-review adjustments to a scoreboard rows copy, then re-rank for
 * score-based rules. It never writes to tsdoc / record / journal.
 * Supported scoreboard layouts: oi / ioi / strictioi / ledo (inherited OI columns).
 */
export function applyFinalScores(tdoc: any, rows: any[], tsdocs: any[], overlay: Record<string, FinalOverlayEntry>) {
    if (!rows?.length || !tdoc.aiReview?.enabled || !isAiReviewRuleSupported(tdoc.rule)) return rows;
    const header: any[] = rows[0];
    const idxUser = header.findIndex((c) => c?.type === 'user');
    const idxTotal = header.findIndex((c) => c?.type === 'total_score');
    if (idxUser < 0 || idxTotal < 0) return rows;
    const nProblems = tdoc.pids.length;
    const problemStart = idxTotal + 1;
    if (header.length < problemStart + nProblems) return rows;
    const tsByUid: Record<string, any> = {};
    for (const ts of tsdocs) tsByUid[String(ts.uid)] = ts;
    const newHeader = header.slice();
    newHeader.push(
        { type: 'string', value: '机器总分' },
        { type: 'string', value: '调整分' },
        { type: 'string', value: '最终总分' },
    );
    const data: { row: any[]; total: number; unrank: boolean; sourceOrder: number }[] = [];
    for (let r = 1; r < rows.length; r++) {
        const src = rows[r];
        if (!Array.isArray(src)) continue;
        const row = src.slice();
        const uid = row[idxUser]?.raw;
        const ts = tsByUid[String(uid)] || { detail: {} };
        let adjustment = 0;
        for (let i = 0; i < nProblems; i++) {
            const pid = tdoc.pids[i];
            const cell = row[problemStart + i];
            if (!cell) continue;
            const ov = confirmedMark(ts, pid, overlay);
            if (!ov) continue;
            const F = Number(tdoc.score?.[pid] ?? 100) || 100;
            const adj = round2(ov.finalPoints - ov.machinePoints);
            adjustment += adj;
            if (cell.type === 'records' && Array.isArray(cell.raw)) {
                const rid = ts.detail?.[pid]?.rid ?? null;
                cell.type = 'record';
                cell.raw = rid;
            }
            cell.value = fmtScore(ov.finalPoints);
            cell.score = Math.round((ov.finalPoints / F) * 100) || 0;
            cell.hover = `机器 ${fmtScore(ov.machinePoints)} + 调整 ${fmtScore(Math.max(0, adj))} = 最终 ${fmtScore(ov.finalPoints)}`;
        }
        adjustment = round2(adjustment);
        const machineTotal = Number(ts.score || 0);
        const finalTotal = round2(machineTotal + adjustment);
        if (row[idxTotal]) {
            row[idxTotal].value = fmtScore(finalTotal);
            row[idxTotal].hover = adjustment
                ? `机器总分 ${fmtScore(machineTotal)} + 调整 ${fmtScore(adjustment)} = 最终 ${fmtScore(finalTotal)}`
                : (row[idxTotal].hover || '');
        }
        row.push(
            { type: 'string', value: fmtScore(machineTotal) },
            { type: 'string', value: fmtScore(adjustment) },
            { type: 'string', value: fmtScore(finalTotal) },
        );
        data.push({ row, total: finalTotal, unrank: !!ts.unrank, sourceOrder: r });
    }
    data.sort((a, b) => (b.total - a.total) || (a.sourceOrder - b.sourceOrder));
    let lastTotal: number | null = null;
    let lastRank = 0;
    let rankedCount = 0;
    data.forEach((entry) => {
        const rankIdx = header.findIndex((c) => c?.type === 'rank');
        if (rankIdx >= 0) {
            if (entry.unrank) entry.row[rankIdx].value = '0';
            else {
                rankedCount++;
                if (lastTotal === null || entry.total !== lastTotal) lastRank = rankedCount;
                entry.row[rankIdx].value = String(lastRank);
                lastTotal = entry.total;
            }
        }
    });
    rows.splice(0, rows.length, newHeader, ...data.map((d) => d.row));
    return rows;
}
