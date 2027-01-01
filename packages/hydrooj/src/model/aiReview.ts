import { ObjectId } from 'mongodb';
import { streamToBuffer } from '@hydrooj/utils/lib/utils';
import { Context } from '../context';
import { Logger } from '../logger';
import db from '../service/db';
import { ValidationError } from '../error';
import {
    AI_REVIEW_MAX_ATTEMPTS, AiReviewSettings, ReviewRubric, ReviewValidationError, actualCoverage, assertAiReviewRule,
    buildAnalysisPrompt, buildRubricPrompt, computeAdjustment, computeFinalScore, fingerprintRecord, hashText,
    isAiReviewRuleSupported, judgeSummary, normalizeAiReviewSettings, round2, strictnessGuide, validateAnalysis,
    validateRubric, ANALYSIS_PROMPT_VERSION, RUBRIC_PROMPT_VERSION,
} from '../lib/aiReview';
import { askAi } from '../lib/aiClient';
import { resolvePromptTemplate } from './promptTemplate';
import * as contest from './contest';
import problem from './problem';
import record from './record';
import storage from './storage';
import ScheduleModel from './schedule';
import { PERM, PRIV, STATUS } from './builtin';

const logger = new Logger('model/aiReview');
const coll = (db as any).collection.bind(db) as (name: string) => any;
export const collItem = coll('contest.aiReview.item');
export const collRubric = coll('contest.aiReview.rubric');
export const collAssignee = coll('contest.aiReview.assignee');
export const collAudit = coll('contest.aiReview.audit');

const TICK = 'aiReview.tick';
const WORKER_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const PENDING = [STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING];
const SKIP = [STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED, STATUS.STATUS_HACK_SUCCESSFUL, STATUS.STATUS_HACK_UNSUCCESSFUL];
const NOW = () => new Date();
const later = (ms: number) => new Date(Date.now() + ms);
const sleepDelay = (n: number) => [30000, 120000][Math.min(Math.max(0, n - 1), 1)];

export function getFullScore(tdoc: any, pid: number): number {
    const n = Number(tdoc.score?.[pid] ?? 100);
    return Number.isFinite(n) && n > 0 ? n : 100;
}

export function getMachineScore(tdoc: any, tsdoc: any, pid: number): number {
    const F = getFullScore(tdoc, pid);
    const d = tsdoc.detail?.[pid] || {};
    return round2(F * Number((tdoc.rule === 'ledo' ? d.penaltyScore ?? d.score : d.score) ?? 0) / 100);
}

export function isTeacherPortal(u: any): boolean {
    if (!u) return false;
    return u.portal !== undefined ? u.portal === 'teacher' : u.priv === PRIV.PRIV_ALL;
}

const isManager = (u: any, tdoc: any) => !!u?.own?.(tdoc) || !!u?.hasPerm?.(PERM.PERM_EDIT_DOMAIN);
export const canEnterReview = (u: any) => isTeacherPortal(u) || !!u?.hasPerm?.(PERM.PERM_EDIT_DOMAIN);
export const canManageAssignees = async (u: any, tdoc: any) => isManager(u, tdoc);
export const canExportGrades = canManageAssignees;
export const listAssignees = (domainId: string, tid: ObjectId) => collAssignee.find({ domainId, tid }).toArray();

/** Problem ids the user may review. An empty array (or a failed reviewContext check) denies access. */
export async function allowedPids(domainId: string, tdoc: any, u: any): Promise<number[]> {
    if (isManager(u, tdoc)) return tdoc.pids.slice();
    if (!isTeacherPortal(u)) return [];
    const assignment = await collAssignee.findOne({ domainId, tid: tdoc.docId, uid: u._id });
    return (assignment?.pids || []).filter((pid: number) => tdoc.pids.includes(pid));
}

export async function logAuditFor(tdoc: any, uid: number, pid: number, action: string, before: any, after: any, operator: number, extra: any = {}) {
    await collAudit.insertOne({
        domainId: tdoc.domainId, tid: tdoc.docId, uid, pid, action, before, after, operator, ...extra, at: NOW(),
    });
}
export const addAudit = async (entry: any) => collAudit.insertOne({ ...entry, at: NOW() });

// ---------- settings & scheduling ----------

export async function saveAiReviewSettings(domainId: string, tid: ObjectId, input: any, operator?: number): Promise<AiReviewSettings> {
    const tdoc = await contest.get(domainId, tid);
    const prev: AiReviewSettings = tdoc.aiReview;
    const next = normalizeAiReviewSettings(input, prev, operator);
    assertAiReviewRule(tdoc.rule, next);
    const analysisChanged = prev && (prev.strictness !== next.strictness || prev.scope !== next.scope
        || prev.conversionPercent !== next.conversionPercent);
    if (analysisChanged && await collItem.findOne({ domainId, tid, decision: { $exists: true, $ne: null } })) {
        throw new ValidationError('aiReview', null, '本场已有确认过的成绩，不能修改给分尺度、分析范围或折算率');
    }
    await contest.edit(domainId, tid, { aiReview: next });
    if (next.enabled && prev?.strictness !== next.strictness) {
        await collRubric.updateMany({ domainId, tid }, { $set: { status: 'queued', attempts: 0, nextAttemptAt: NOW() } });
        await collItem.updateMany({ domainId, tid, decision: { $exists: false } }, {
            $set: { state: 'queued', attempts: 0, nextAttemptAt: NOW(), updatedAt: NOW() },
            $unset: { analysis: '', lastError: '', leaseBy: '', leaseUntil: '' },
        });
    }
    if (next.enabled) {
        await collRubric.updateMany({ domainId, tid, status: 'failed' }, {
            $set: { status: 'queued', attempts: 0, nextAttemptAt: NOW(), updatedAt: NOW() }, $unset: { lastError: '' },
        });
    }
    await syncReviewSchedule(domainId, tid);
    return next;
}

export async function syncReviewSchedule(domainId: string, tid: ObjectId) {
    await ScheduleModel.deleteMany({ type: 'schedule', subType: TICK, domainId, tid });
    const tdoc: any = await contest.get(domainId, tid).catch(() => null);
    if (!tdoc?.aiReview?.enabled || !isAiReviewRuleSupported(tdoc.rule)) return;
    await ScheduleModel.add({ type: 'schedule', subType: TICK, domainId, tid, executeAfter: NOW() });
    if (+new Date(tdoc.endAt) > Date.now() + 1000) {
        await ScheduleModel.add({ type: 'schedule', subType: TICK, domainId, tid, executeAfter: new Date(tdoc.endAt) });
    }
}

export async function ensureTick(domainId: string, tid: ObjectId, when: Date) {
    const exists = await ScheduleModel.coll.findOne({
        type: 'schedule', subType: TICK, domainId, tid, executeAfter: { $lte: when },
    });
    if (!exists) await ScheduleModel.add({ type: 'schedule', subType: TICK, domainId, tid, executeAfter: when });
}

// ---------- rubric material ----------

export async function getProblemStatement(domainId: string, pid: number): Promise<{ title: string; statement: string; pdoc: any }> {
    const pdoc: any = await problem.get(domainId, pid, problem.PROJECTION_PUBLIC, true);
    if (!pdoc) throw new Error('problem_not_found');
    let statement = '';
    try {
        const entries: any[] = await (problem as any).getStatements(pdoc);
        statement = (entries || []).map((e) => (typeof e.content === 'string' ? e.content : '')).filter(Boolean).join('\n\n');
    } catch { /* fallback to legacy content */ }
    return { title: pdoc.title || `Problem ${pid}`, statement: statement || String(pdoc.content || ''), pdoc };
}

function summarizeConfig(rawConfig: any) {
    if (!rawConfig || typeof rawConfig !== 'string') return null;
    let cfg: any;
    try { cfg = require('js-yaml').load(rawConfig) || {}; } catch { return null; }
    const out: any = { score: cfg.score, time: cfg.time, memory: cfg.memory, type: cfg.type };
    if (Array.isArray(cfg.subtasks)) {
        out.subtasks = cfg.subtasks.map((s: any, i: number) => ({
            id: s.id ?? i + 1, type: s.type || 'sum', score: s.score,
            cases: Array.isArray(s.cases) ? s.cases.length : 0,
            caseScores: Array.isArray(s.cases) ? s.cases.slice(0, 30).map((c: any) => c.score ?? null) : [],
        }));
    } else if (Array.isArray(cfg.cases)) {
        out.cases = cfg.cases.length;
        out.caseScores = cfg.cases.slice(0, 60).map((c: any) => c.score ?? null);
    }
    if (cfg.checker_type) out.checker_type = cfg.checker_type;
    if (cfg.subType) out.subType = cfg.subType;
    return out;
}

export async function loadRubricMaterial(domainId: string, tdoc: any, pid: number, strictness: string) {
    const m = await getProblemStatement(domainId, pid);
    const fullScore = getFullScore(tdoc, pid);
    const testGroups = summarizeConfig(m.pdoc.config);
    const pdoc = m.pdoc as any;
    let referenceSolution: any = pdoc.referenceSolution ?? pdoc.aiReference ?? null;
    if (typeof referenceSolution !== 'string') referenceSolution = referenceSolution?.code ?? null;
    if (typeof referenceSolution !== 'string') referenceSolution = null;
    if (!referenceSolution) {
        const saved: any = await (db as any).collection('problem.reference')
            .findOne({ domainId, problemId: pdoc._id }, { sort: { updated: -1 } });
        if (typeof saved?.code === 'string' && saved.code.trim()) referenceSolution = saved.code;
    }
    const materialHash = hashText({
        title: m.title, statement: m.statement, fullScore, testGroups, referenceSolution, strictness,
        promptVersion: RUBRIC_PROMPT_VERSION,
    });
    return { title: m.title, statement: m.statement, fullScore, testGroups, referenceSolution, materialHash };
}

async function readyRubrics(tdoc: any): Promise<Record<string, any>> {
    const docs = await collRubric.find({
        domainId: tdoc.domainId, tid: tdoc.docId, strictness: tdoc.aiReview.strictness, status: 'ready',
    }).toArray();
    return Object.fromEntries(docs.map((doc) => [String(doc.pid), doc]));
}

/** Append failures to an existing item or upsert a failed placeholder; item is always one (uid,pid) slot. */
async function saveFailure(tdoc: any, uid: number, pid: number, rid: ObjectId | null, versionKey: string, code: string, message = '') {
    const key = { domainId: tdoc.domainId, tid: tdoc.docId, uid, pid };
    await collItem.updateOne(key, {
        $setOnInsert: { ...key, createdAt: NOW() },
        $set: { rid, versionKey, state: 'failed', attempts: 0, updatedAt: NOW(), lastError: { code, message, at: NOW() } },
    }, { upsert: true });
}

type Budget = { deadline: number; calls: number; maxCalls: number };
const canCall = (b: Budget) => Date.now() < b.deadline - 5000 && b.calls < b.maxCalls;

async function generateRubric(tdoc: any, pid: number, b: Budget): Promise<any> {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const strictness = tdoc.aiReview.strictness;
    let material: any;
    try { material = await loadRubricMaterial(domainId, tdoc, pid, strictness); } catch (e: any) {
        logger.warn('load rubric material failed %s/%s: %s', tid, pid, e.message);
        return null;
    }
    let doc: any = await collRubric.findOne({ domainId, tid, pid, strictness });
    if (doc?.status === 'ready' && doc.materialHash === material.materialHash) return doc;
    if (doc && doc.materialHash !== material.materialHash) {
        await collRubric.updateOne({ _id: doc._id }, {
            $set: { status: 'queued', attempts: 0, nextAttemptAt: NOW(), materialHash: material.materialHash },
        });
        await collItem.updateMany({ domainId, tid, pid, state: { $in: ['analyzed', 'queued', 'running'] } }, {
            $set: { state: 'queued', nextAttemptAt: NOW() },
            $unset: { analysis: '', decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '' },
        });
        doc = await collRubric.findOne({ _id: doc._id });
    }
    if (!doc) {
        doc = await collRubric.findOneAndUpdate({ domainId, tid, pid, strictness }, {
            $setOnInsert: {
                domainId, tid, pid, strictness, materialHash: material.materialHash, promptVersion: RUBRIC_PROMPT_VERSION,
                status: 'queued', attempts: 0, nextAttemptAt: NOW(), createdAt: NOW(),
            },
        }, { upsert: true, returnDocument: 'after' });
    }
    if (!doc || (doc.status === 'failed' && (doc.attempts || 0) >= AI_REVIEW_MAX_ATTEMPTS)) return doc;
    if (doc.nextAttemptAt && +new Date(doc.nextAttemptAt) > Date.now()) return doc;
    if (!canCall(b)) return doc;
    b.calls++;
    await collRubric.updateOne({ _id: doc._id }, { $set: { status: 'generating', updatedAt: NOW() }, $inc: { attempts: 1 } });
    doc = await collRubric.findOne({ _id: doc._id });
    try {
        const prompt = await resolvePromptTemplate(domainId, tdoc.owner, 'review.rubric', {
            strictness, strictnessGuide: strictnessGuide(strictness),
        });
        const req = buildRubricPrompt({
            title: material.title, statement: material.statement, fullScore: material.fullScore, strictness,
            testGroups: material.testGroups, hasReferenceSolution: !!material.referenceSolution,
            referenceSolution: material.referenceSolution,
        }, prompt.instructions);
        const result = await askAi({ ...req, timeoutMs: 120000 });
        await collRubric.updateOne({ _id: doc._id }, {
            $set: {
                status: 'ready', rubric: validateRubric(result.value), promptVersion: RUBRIC_PROMPT_VERSION,
                model: result.model, generatedAt: NOW(), updatedAt: NOW(), templateHash: prompt.templateHash,
            },
            $unset: { lastError: '', nextAttemptAt: '' },
        });
    } catch (e: any) {
        const failed = doc.attempts >= AI_REVIEW_MAX_ATTEMPTS;
        const error = { code: e?.code || (e instanceof ReviewValidationError ? 'invalid_model_output' : 'ai_error'),
            message: String(e?.message || e).slice(0, 500), at: NOW() };
        await collRubric.updateOne({ _id: doc._id }, {
            $set: { status: failed ? 'failed' : 'queued', lastError: error, nextAttemptAt: later(sleepDelay(doc.attempts)), updatedAt: NOW() },
        });
        logger.warn('rubric failed tid=%s pid=%s code=%s: %s', tid, pid, error.code, error.message);
    }
    return collRubric.findOne({ _id: doc._id });
}

async function ensureRubrics(tdoc: any, b: Budget): Promise<Record<string, any>> {
    for (const pid of tdoc.pids) {
        if (!canCall(b)) break;
        await generateRubric(tdoc, pid, b);
    }
    return readyRubrics(tdoc);
}

// ---------- review items / eligibility ----------

export async function readSubmissionCode(rdoc: any): Promise<string> {
    if (typeof rdoc.code === 'string' && rdoc.code.trim()) return rdoc.code;
    const ref = rdoc.files?.code;
    if (!ref) return '';
    const stream = await storage.get(`submission/${String(ref).split('#')[0]}`);
    if (!stream) throw new Error('code_unavailable');
    const buf: Buffer = Buffer.isBuffer(stream) ? stream : await streamToBuffer(stream);
    if (buf.length > 512 * 1024) throw new Error('code_too_large');
    if (buf.includes(0)) throw new Error('code_unavailable_binary');
    return buf.toString('utf8');
}

async function invalidate(existing: any, tdoc: any, rdoc: any, versionKey: string) {
    if (existing.decision) {
        await logAuditFor(tdoc, existing.uid, existing.pid, 'invalidated', {
            decision: existing.decision, finalPPercent: existing.finalPPercent, confirmedFinal: existing.confirmedFinal,
        }, null, 0, { rid: String(rdoc._id), versionKey });
    }
    await collItem.updateOne({ _id: existing._id }, {
        $set: {
            rid: rdoc._id, versionKey, state: 'queued', attempts: 0, nextAttemptAt: NOW(), updatedAt: NOW(),
            fullScore: getFullScore(tdoc, existing.pid), machineScore: existing.machineScore,
            autoRejudgeCount: existing.rid?.equals?.(rdoc._id) ? existing.autoRejudgeCount || 0 : 0,
        },
        $unset: {
            analysis: '', decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '',
            lastError: '', leaseBy: '', leaseUntil: '',
        },
    });
}

async function autoRejudge(tdoc: any, rdoc: any, existing: any) {
    const key = { domainId: tdoc.domainId, tid: tdoc.docId, uid: rdoc.uid, pid: rdoc.pid };
    if ((existing?.autoRejudgeCount || 0) >= 1) {
        if (existing) {
            await collItem.updateOne({ _id: existing._id }, {
                $set: { state: 'failed', lastError: { code: 'system_error', message: '系统错误重判后仍未成功', at: NOW() }, updatedAt: NOW() },
            });
        }
        return;
    }
    const waiting = { state: 'waiting_judge', autoRejudgeCount: 1, nextAttemptAt: later(30000), updatedAt: NOW() };
    if (existing) await collItem.updateOne({ _id: existing._id }, { $set: waiting });
    else await collItem.updateOne(key, { $setOnInsert: { ...key, rid: rdoc._id, versionKey: fingerprintRecord(rdoc), fullScore: getFullScore(tdoc, rdoc.pid), machineScore: 0, actualCoverage: 0, createdAt: NOW() }, $set: { ...waiting, attempts: 0 } }, { upsert: true });
    try {
        const priority = await record.submissionPriority(rdoc.uid, -2000);
        await record.reset(tdoc.domainId, rdoc._id, true);
        await record.judge(tdoc.domainId, [rdoc._id], priority, { detail: false }, { rejudge: true });
    } catch (e: any) {
        logger.error('auto rejudge failed rid=%s: %s', rdoc._id, e.message);
        await saveFailure(tdoc, rdoc.uid, rdoc.pid, rdoc._id, fingerprintRecord(rdoc), 'auto_rejudge_failed', String(e.message || e).slice(0, 300));
    }
}

/** Scan official final submissions (tsdoc.detail[pid].rid) and maintain one review item per candidate/problem. */
async function collectEligible(tdoc: any, ready: Record<string, any>, failedRubrics: Set<number>) {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const tsdocs = await contest.getMultiStatus(domainId, { docId: tid }).toArray();
    const existingDocs = await collItem.find({ domainId, tid }).toArray();
    const existingByKey = new Map(existingDocs.map((it: any) => [`${it.uid}/${it.pid}`, it]));
    for (const tsdoc of tsdocs) {
        for (const pid of tdoc.pids) {
            const d: any = tsdoc.detail?.[pid];
            if (!d?.rid) continue;
            const existing: any = existingByKey.get(`${tsdoc.uid}/${pid}`);
            const rdoc: any = await record.get(domainId, d.rid).catch(() => null);
            if (!rdoc) {
                await saveFailure(tdoc, tsdoc.uid, pid, d.rid, existing?.versionKey || '', 'record_missing');
                continue;
            }
            const versionKey = fingerprintRecord(rdoc);
            const key = { domainId, tid, uid: tsdoc.uid, pid };
            if (PENDING.includes(rdoc.status)) {
                if (existing && existing.versionKey !== versionKey) await invalidate(existing, tdoc, rdoc, versionKey);
                await collItem.updateOne(existing ? { _id: existing._id } : key, {
                    $setOnInsert: {
                        ...key, rid: d.rid, versionKey, fullScore: getFullScore(tdoc, pid), machineScore: 0,
                        actualCoverage: 0, attempts: 0, autoRejudgeCount: 0, createdAt: NOW(),
                    },
                    $set: { state: 'waiting_judge', nextAttemptAt: later(30000), updatedAt: NOW() },
                }, { upsert: true });
                continue;
            }
            if (rdoc.status === STATUS.STATUS_SYSTEM_ERROR) { await autoRejudge(tdoc, rdoc, existing); continue; }
            const F = getFullScore(tdoc, pid);
            const machineScore = getMachineScore(tdoc, tsdoc, pid);
            const skip = SKIP.includes(rdoc.status) || machineScore >= F
                || (tdoc.aiReview.scope === 'zero_only' && Number(rdoc.score) !== 0);
            if (skip) { if (existing) await collItem.deleteOne({ _id: existing._id }); continue; }
            let coverage: number | null;
            try { coverage = actualCoverage(rdoc); } catch { coverage = null; }
            if (coverage === null) {
                await saveFailure(tdoc, tsdoc.uid, pid, d.rid, versionKey, 'missing_test_case_detail', '缺少逐测试点结果，不能计算实际覆盖率');
                continue;
            }
            let code = '';
            try { code = await readSubmissionCode(rdoc); } catch (e: any) {
                await saveFailure(tdoc, tsdoc.uid, pid, d.rid, versionKey, 'code_unavailable', String(e.message || e).slice(0, 300));
                continue;
            }
            if (!code.trim()) continue;
            if (!ready[String(pid)]) {
                if (failedRubrics.has(pid)) {
                    await saveFailure(tdoc, tsdoc.uid, pid, d.rid, versionKey, 'rubric_failed', '评分依据生成失败');
                } else if (existing) {
                    if (existing.versionKey !== versionKey) await invalidate(existing, tdoc, rdoc, versionKey);
                    if (existing.state === 'analyzed' || existing.state === 'failed') {
                        await collItem.updateOne({ _id: existing._id }, { $set: { state: 'queued', nextAttemptAt: later(10000), updatedAt: NOW() } });
                    }
                }
                continue;
            }
            if (existing?.versionKey === versionKey) {
                await collItem.updateOne({ _id: existing._id }, {
                    $set: { machineScore, actualCoverage: coverage, fullScore: F, updatedAt: NOW() },
                });
            } else if (existing) {
                await invalidate(existing, tdoc, rdoc, versionKey);
                await collItem.updateOne({ _id: existing._id }, { $set: { machineScore, actualCoverage: coverage, fullScore: F, updatedAt: NOW() } });
            } else {
                await collItem.updateOne(key, {
                    $setOnInsert: {
                        ...key, rid: d.rid, versionKey, fullScore: F, machineScore, actualCoverage: coverage,
                        state: 'queued', attempts: 0, autoRejudgeCount: 0, nextAttemptAt: NOW(), createdAt: NOW(), updatedAt: NOW(),
                    },
                }, { upsert: true });
            }
        }
    }
}

// ---------- worker tick ----------

async function claimItem(domainId: string, tid: ObjectId) {
    const now = NOW();
    return collItem.findOneAndUpdate({
        domainId, tid,
        $or: [{ state: 'queued', nextAttemptAt: { $lte: now } }, { state: 'running', leaseUntil: { $lte: now } }],
    }, {
        $set: { state: 'running', leaseBy: WORKER_ID, leaseUntil: later(180000), updatedAt: now },
        $inc: { attempts: 1 },
    }, { sort: { nextAttemptAt: 1 }, returnDocument: 'after' });
}

const owned = (item: any) => ({ _id: item._id, versionKey: item.versionKey, state: 'running', leaseBy: WORKER_ID });

async function failAnalysis(item: any, e: any) {
    const error = { code: e?.code || (e instanceof ReviewValidationError ? 'invalid_model_output' : 'analysis_error'),
        message: String(e?.message || e).slice(0, 500), at: NOW() };
    const failed = (item.attempts || 1) >= AI_REVIEW_MAX_ATTEMPTS;
    await collItem.updateOne(owned(item), {
        $set: { state: failed ? 'failed' : 'queued', lastError: error, nextAttemptAt: later(sleepDelay(item.attempts || 1)), updatedAt: NOW() },
        $unset: { leaseBy: '', leaseUntil: '' },
    });
}

async function analyzeItem(tdoc: any, item: any) {
    const domainId = tdoc.domainId;
    const rdoc: any = await record.get(domainId, item.rid).catch(() => null);
    if (!rdoc) return failAnalysis(item, { code: 'record_missing', message: '找不到当前最终提交' });
    if (fingerprintRecord(rdoc) !== item.versionKey) {
        await collItem.updateOne(owned(item), {
            $set: { state: 'queued', nextAttemptAt: NOW(), updatedAt: NOW() }, $unset: { leaseBy: '', leaseUntil: '' },
        });
        return;
    }
    let code = '';
    try { code = await readSubmissionCode(rdoc); } catch (e: any) {
        return failAnalysis(item, { code: 'code_unavailable', message: String(e.message || e) });
    }
    if (!code.trim()) { await collItem.deleteOne(owned(item)); return; }
    const coverage = actualCoverage(rdoc);
    if (coverage === null) return failAnalysis(item, { code: 'missing_test_case_detail', message: '缺少逐测试点结果' });
    const rubric = await collRubric.findOne({ domainId, tid: tdoc.docId, pid: item.pid, strictness: tdoc.aiReview.strictness, status: 'ready' });
    if (!rubric) return failAnalysis(item, { code: 'rubric_missing', message: '本题评分依据尚未生成' });
    const statement = await getProblemStatement(domainId, item.pid).then((m) => m.statement).catch(() => '');
    const promptInfo = await resolvePromptTemplate(domainId, tdoc.owner, 'review.analysis', {
        strictness: tdoc.aiReview.strictness, strictnessGuide: strictnessGuide(tdoc.aiReview.strictness),
    });
    const prompt = buildAnalysisPrompt({
        statement, rubric: rubric.rubric as ReviewRubric, strictness: tdoc.aiReview.strictness,
        code, lang: rdoc.lang || '', fullScore: getFullScore(tdoc, item.pid), machinePoints: item.machineScore,
        actualCoveragePercent: Math.round(coverage * 10000) / 100, recordSummary: judgeSummary(rdoc),
    }, promptInfo.instructions);
    try {
        const result = await askAi({ ...prompt, timeoutMs: 120000, maxInputChars: 60000 });
        const analysis = validateAnalysis(result.value, code.split(/\r?\n/).length);
        await collItem.updateOne(owned(item), {
            $set: {
                state: 'analyzed', analysis, actualCoverage: coverage, machineScore: item.machineScore, model: result.model,
                promptVersion: ANALYSIS_PROMPT_VERSION, templateHash: promptInfo.templateHash, updatedAt: NOW(),
            },
            $unset: { lastError: '', leaseBy: '', leaseUntil: '' },
        });
    } catch (e: any) { await failAnalysis(item, e); }
}

async function nextWakeAt(tdoc: any): Promise<Date | null> {
    const { domainId, docId: tid, aiReview: { strictness } } = tdoc;
    const [item, running, rubric] = await Promise.all([
        collItem.find({ domainId, tid, state: { $in: ['queued', 'waiting_judge'] } }).sort({ nextAttemptAt: 1 }).limit(1).toArray(),
        collItem.find({ domainId, tid, state: 'running' }).sort({ leaseUntil: 1 }).limit(1).toArray(),
        collRubric.find({ domainId, tid, strictness, status: { $in: ['queued', 'generating'] } }).sort({ nextAttemptAt: 1 }).limit(1).toArray(),
    ]);
    const dates = [item[0]?.nextAttemptAt, running[0]?.leaseUntil, rubric[0]?.nextAttemptAt]
        .filter(Boolean).map((d: any) => +new Date(d));
    return dates.length ? new Date(Math.max(Date.now() + 1000, Math.min(...dates))) : null;
}

export async function onTick(doc: any) {
    const tdoc: any = await contest.get(doc.domainId, doc.tid).catch(() => null);
    if (!tdoc?.aiReview?.enabled || !tdoc.aiReview.externalConsent || !isAiReviewRuleSupported(tdoc.rule)) return;
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const b: Budget = { deadline: Date.now() + 4 * 60 * 1000, calls: 0, maxCalls: 4 };
    if (Date.now() < +new Date(tdoc.endAt)) {
        await ensureRubrics(tdoc, b);
        const wake = await nextWakeAt(tdoc);
        if (wake) await ensureTick(domainId, tid, wake);
        return;
    }
    const ready = await ensureRubrics(tdoc, b);
    const failedRubrics = new Set<number>();
    for (const pid of tdoc.pids) {
        const rb = await collRubric.findOne({ domainId, tid, pid, strictness: tdoc.aiReview.strictness });
        if (rb?.status === 'failed' && (rb.attempts || 0) >= AI_REVIEW_MAX_ATTEMPTS) {
            failedRubrics.add(pid);
            await collItem.updateMany({ domainId, tid, pid, state: { $in: ['queued', 'waiting_judge'] } }, {
                $set: { state: 'failed', lastError: { code: 'rubric_failed', message: '评分依据生成失败', at: NOW() }, updatedAt: NOW() },
            });
        }
    }
    await collectEligible(tdoc, ready, failedRubrics).catch((e) => logger.error(e));
    const pendingCount = await collItem.countDocuments({ domainId, tid, state: { $in: ['queued', 'running', 'waiting_judge'] } });
    if (!pendingCount) {
        const wake = await nextWakeAt(tdoc);
        if (wake) await ensureTick(domainId, tid, wake);
        return;
    }
    await ensureTick(domainId, tid, later(120000));
    while (canCall(b)) {
        const item = await claimItem(domainId, tid);
        if (!item) break;
        b.calls++;
        await analyzeItem(tdoc, item).catch((e) => logger.error('analyze item fail %s: %s', item._id, e.message));
    }
    const wake = await nextWakeAt(tdoc);
    if (wake) await ensureTick(domainId, tid, wake);
}

// ---------- queries & confirmation ----------

export async function getSummary(tdoc: any, allowedScope?: number[]) {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const tsdocs = await contest.getMultiStatus(domainId, { docId: tid }).toArray();
    const byKey = new Map((await collItem.find({ domainId, tid }).toArray()).map((it: any) => [`${it.uid}/${it.pid}`, it]));
    const pids = allowedScope ? tdoc.pids.filter((pid: number) => allowedScope.includes(pid)) : tdoc.pids;
    const counts = { total: 0, skipped: 0, suggested: 0, adopted: 0, kept: 0, unreviewed: 0, failed: 0, processing: 0 };
    const k = tdoc.aiReview?.conversionPercent ?? 30;
    for (const ts of tsdocs) for (const pid of pids) {
        counts.total++;
        const it: any = byKey.get(`${ts.uid}/${pid}`);
        if (!it) { counts.skipped++; continue; }
        if (it.state === 'failed') { counts.failed++; continue; }
        if (['waiting_judge', 'queued', 'running'].includes(it.state)) { counts.processing++; continue; }
        if (it.state !== 'analyzed' || !it.analysis) { counts.skipped++; continue; }
        if (it.decision === 'accept' || it.decision === 'set-p') { counts.adopted++; continue; }
        if (it.decision === 'keep') { counts.kept++; continue; }
        counts.unreviewed++;
        if (preview(it, getFullScore(tdoc, pid), k) > it.machineScore) counts.suggested++;
    }
    return counts;
}

function preview(it: any, fullScore: number, k: number) {
    return computeFinalScore(it.machineScore, {
        fullScore, actualCoverage: it.actualCoverage ?? 0,
        coverageCeilingPercent: it.analysis.coverageCeilingPercent, conversionPercent: k, pPercent: it.analysis.suggestedP,
    });
}

export async function confirmItems(tdoc: any, userObj: any, input: any[]) {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const allowed = await allowedPids(domainId, tdoc, userObj);
    const results: any[] = [];
    for (const request of input) {
        const { id, action, pPercent } = request || {};
        const item: any = await collItem.findOne({ _id: new ObjectId(String(id)), domainId, tid }).catch(() => null);
        const fail = (error: string) => results.push({ id, ok: false, error });
        if (!item) { fail('not_found'); continue; }
        if (!allowed.includes(item.pid)) { fail('forbidden'); continue; }
        if (item.state !== 'analyzed' || !item.analysis) { fail('not_ready_or_stale'); continue; }
        const rdoc: any = await record.get(domainId, item.rid).catch(() => null);
        if (!rdoc || fingerprintRecord(rdoc) !== item.versionKey) { fail('version_mismatch'); continue; }
        const tsdoc: any = await contest.getStatus(domainId, tid, item.uid);
        if (String(tsdoc?.detail?.[item.pid]?.rid ?? '') !== String(item.rid)) { fail('not_current_final'); continue; }
        if (action === 'undo') {
            if (!item.decision) { fail('not_decided'); continue; }
            const undone = await collItem.updateOne({ _id: item._id, versionKey: item.versionKey, state: 'analyzed', decision: { $exists: true } }, {
                $unset: { decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '' },
                $set: { updatedAt: NOW() },
            });
            if (!undone.modifiedCount) { fail('version_mismatch'); continue; }
            await logAuditFor(tdoc, item.uid, item.pid, 'undo', {
                decision: item.decision, finalPPercent: item.finalPPercent ?? null, confirmedFinal: item.confirmedFinal ?? null,
            }, null, userObj._id, { rid: String(item.rid), versionKey: item.versionKey });
            results.push({ id: String(item._id), ok: true, decision: null });
            continue;
        }
        let p: number;
        if (action === 'accept') p = item.analysis.suggestedP;
        else if (action === 'keep') p = 0;
        else if (action === 'set-p') {
            if (!Number.isInteger(pPercent) || pPercent < 0 || pPercent > 100) { fail('invalid_p'); continue; }
            p = pPercent;
        } else { fail('invalid_action'); continue; }
        const F = getFullScore(tdoc, item.pid);
        const delta = action === 'keep' ? 0 : computeAdjustment({
            fullScore: F, actualCoverage: item.actualCoverage ?? 0,
            coverageCeilingPercent: item.analysis.coverageCeilingPercent,
            conversionPercent: tdoc.aiReview.conversionPercent, pPercent: p,
        });
        const finalScore = action === 'keep' ? item.machineScore : Math.min(F, round2(item.machineScore + delta));
        const decision = action === 'accept' ? 'accept' : action === 'keep' ? 'keep' : 'set-p';
        const updated = await collItem.updateOne({ _id: item._id, versionKey: item.versionKey, state: 'analyzed' }, {
            $set: { decision, finalPPercent: p, confirmedFinal: finalScore, confirmedBy: userObj._id, confirmedAt: NOW(), updatedAt: NOW() },
        });
        if (!updated.modifiedCount) { fail('version_mismatch'); continue; }
        await logAuditFor(tdoc, item.uid, item.pid, decision, {
            decision: item.decision || null, finalPPercent: item.finalPPercent ?? null, confirmedFinal: item.confirmedFinal ?? null,
        }, { decision, finalPPercent: p, confirmedFinal: finalScore, delta }, userObj._id, {
            rid: String(item.rid), versionKey: item.versionKey,
        });
        results.push({ id: String(item._id), ok: true, decision, finalPPercent: p, confirmedFinal: finalScore, delta });
    }
    return results;
}

export async function retryFailed(tdoc: any, ids?: string[], allFailed = false, allowed?: number[]) {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const filter: any = { domainId, tid, state: 'failed' };
    if (Array.isArray(allowed)) filter.pid = { $in: allowed };
    if (!allFailed && ids?.length) filter._id = { $in: ids.map((id) => new ObjectId(String(id))) };
    const result = await collItem.updateMany(filter, {
        $set: { state: 'queued', attempts: 0, nextAttemptAt: NOW(), updatedAt: NOW() },
        $unset: { lastError: '', leaseBy: '', leaseUntil: '' },
    });
    await collRubric.updateMany({
        domainId, tid, status: 'failed', ...(Array.isArray(allowed) ? { pid: { $in: allowed } } : {}),
    }, { $set: { status: 'queued', attempts: 0, nextAttemptAt: NOW() } });
    await ensureTick(domainId, tid, NOW());
    return result.modifiedCount;
}

export async function listItems(domainId: string, tid: ObjectId, allowed: number[], opts: any = {}) {
    const match: any = { domainId, tid, pid: { $in: opts.pid ? allowed.filter((pid) => pid === Number(opts.pid)) : allowed } };
    if (opts.state === 'suggested' || opts.state === 'unreviewed') {
        match.state = 'analyzed';
        match.$or = [{ decision: { $exists: false } }, { decision: null }];
    } else if (opts.state === 'adopted') { match.state = 'analyzed'; match.decision = { $in: ['accept', 'set-p'] }; }
    else if (opts.state === 'kept') { match.state = 'analyzed'; match.decision = 'keep'; }
    else if (opts.state === 'failed') match.state = 'failed';
    else if (opts.state === 'pending') match.state = { $in: ['queued', 'running', 'waiting_judge'] };
    if (opts.errorType) match['analysis.errorType'] = opts.errorType;
    let docs = await collItem.find(match).sort({ pid: 1, uid: 1 }).toArray();
    if (opts.state === 'suggested') {
        docs = docs.filter((it) => preview(it, it.fullScore ?? 100, opts.k || 30) > it.machineScore);
    }
    const total = docs.length;
    const page = Math.max(1, Number(opts.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
    return { docs: docs.slice((page - 1) * limit, page * limit), total, page, limit };
}

export async function deleteByContest(domainId: string, tid: ObjectId) {
    await Promise.all([collItem, collRubric, collAssignee, collAudit].map((c) => c.deleteMany({ domainId, tid }))
        .concat(ScheduleModel.deleteMany({ type: 'schedule', subType: TICK, domainId, tid })));
}

export async function deleteByDomain(domainId: string) {
    await Promise.all([collItem, collRubric, collAssignee, collAudit].map((c) => c.deleteMany({ domainId }))
        .concat(ScheduleModel.deleteMany({ type: 'schedule', subType: TICK, domainId })));
}

export async function apply(ctx: Context) {
    await Promise.all([
        collItem.createIndexes([
            { key: { domainId: 1, tid: 1, uid: 1, pid: 1 }, name: 'aiReviewItemSlot', unique: true },
            { key: { domainId: 1, tid: 1, state: 1, nextAttemptAt: 1 }, name: 'aiReviewItemQueue' },
        ]),
        collRubric.createIndexes([{ key: { domainId: 1, tid: 1, pid: 1, strictness: 1 }, name: 'aiReviewRubricKey', unique: true }]),
        collAssignee.createIndexes([
            { key: { domainId: 1, tid: 1, uid: 1 }, name: 'aiReviewAssigneeKey', unique: true },
            { key: { uid: 1, domainId: 1 }, name: 'aiReviewAssigneeTeacher' },
        ]),
        collAudit.createIndexes([{ key: { domainId: 1, tid: 1, at: -1 }, name: 'aiReviewAuditTime' }]),
    ]);
    ctx.inject(['worker'], (c) => c.worker.addHandler(TICK, onTick));
    ctx.on('record/judge', async (rdoc: any) => {
        try {
            if (!rdoc?.contest || rdoc.contest.toString().startsWith('0'.repeat(23))) return;
            const tdoc = await contest.get(rdoc.domainId, rdoc.contest);
            if (!tdoc.aiReview?.enabled || !tdoc.aiReview.externalConsent || !isAiReviewRuleSupported(tdoc.rule) || !contest.isDone(tdoc)) return;
            const tsdoc: any = await contest.getStatus(rdoc.domainId, tdoc.docId, rdoc.uid);
            if (!tsdoc?.detail?.[rdoc.pid]?.rid?.equals(rdoc._id)) return;
            const existing = await collItem.findOne({ domainId: rdoc.domainId, tid: tdoc.docId, uid: rdoc.uid, pid: rdoc.pid });
            if (existing?.versionKey !== fingerprintRecord(rdoc)) await ensureTick(rdoc.domainId, tdoc.docId, NOW());
        } catch (e: any) { logger.error('record/judge listener error: %s', e?.message || e); }
    });
    ctx.on('contest/edit', async (tdoc: any) => {
        try { if (tdoc?.domainId && tdoc?.docId) await syncReviewSchedule(tdoc.domainId, tdoc.docId); } catch (e: any) {
            logger.error('contest/edit schedule sync error: %s', e?.message || e);
        }
    });
    ctx.on('contest/del', async (domainId: string, tid: ObjectId) => { await deleteByContest(domainId, tid).catch(logger.error); });
    ctx.on('domain/delete', async (domainId: string) => { await deleteByDomain(domainId).catch(logger.error); });
    const timer = setInterval(async () => {
        try {
            const docs = await (db as any).collection('document').find({
                docType: 30, 'aiReview.enabled': true, 'aiReview.updatedAt': { $exists: true },
            }, { projection: { domainId: 1, docId: 1 } }).limit(100).toArray();
            for (const d of docs) {
                const pending = await collItem.findOne({ domainId: d.domainId, tid: d.docId, state: { $in: ['queued', 'running', 'waiting_judge'] } })
                    || await collRubric.findOne({ domainId: d.domainId, tid: d.docId, status: { $in: ['queued', 'generating'] } });
                if (pending) await ensureTick(d.domainId, d.docId, NOW());
            }
        } catch { /* tables may not exist during install */ }
    }, 60000);
    timer.unref?.();
    ctx.on('app/exit', () => clearInterval(timer));
}

export default {
    getSummary, onTick, syncReviewSchedule, saveAiReviewSettings, allowedPids, confirmItems, retryFailed,
    listItems, deleteByContest, addAudit, logAuditFor,
};
(global.Hydro.model as any).aiReview = { getSummary, listItems, allowedPids, confirmItems, retryFailed };
