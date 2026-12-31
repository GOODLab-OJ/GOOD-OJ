import { ObjectId } from 'mongodb';
import { sleep, streamToBuffer } from '@hydrooj/utils/lib/utils';
import { Context } from '../context';
import { Logger } from '../logger';
import db from '../service/db';
import { ValidationError } from '../error';
import {
    AI_REVIEW_MAX_ATTEMPTS, AiReviewSettings, ReviewRubric, ReviewValidationError,
    actualCoverage, assertAiReviewRule, buildAnalysisPrompt, buildRubricPrompt, computeAdjustment, computeFinalScore,
    fingerprintRecord, hashText, isAiReviewRuleSupported, judgeSummary, normalizeAiReviewSettings,
    RUBRIC_PROMPT_VERSION, ANALYSIS_PROMPT_VERSION, round2, strictnessGuide, validateAnalysis, validateRubric,
} from '../lib/aiReview';
import { AiCallError, getAiConfig, askAi } from '../lib/aiClient';
import { resolvePromptTemplate } from './promptTemplate';
import * as contest from './contest';
import problem from './problem';
import record from './record';
import storage from './storage';
import user from './user';
import ScheduleModel from './schedule';
import { PERM, PRIV, STATUS } from './builtin';

const logger = new Logger('model/aiReview');

const collection = (db as any).collection.bind(db) as (name: string) => any;
export const collItem = collection('contest.aiReview.item');
export const collAttempt = collection('contest.aiReview.attempt');
export const collRubric = collection('contest.aiReview.rubric');
export const collAssignee = collection('contest.aiReview.assignee');
export const collAudit = collection('contest.aiReview.audit');

const PENDING_STATUSES = [
    STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING,
];
const SKIP_STATUSES = [
    STATUS.STATUS_CANCELED, STATUS.STATUS_IGNORED, STATUS.STATUS_HACK_SUCCESSFUL, STATUS.STATUS_HACK_UNSUCCESSFUL,
];

export const WORKER_ID = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
const TICK_SUBTYPE = 'aiReview.tick';

export function getFullScore(tdoc: any, pid: number): number {
    const n = Number(tdoc.score?.[pid] ?? 100);
    return Number.isFinite(n) && n > 0 ? n : 100;
}

export function getMachineScore(tdoc: any, tsdoc: any, pid: number): number {
    const F = getFullScore(tdoc, pid);
    const d = tsdoc.detail?.[pid] || {};
    if (tdoc.rule === 'ledo') {
        const pscore = Number(d.penaltyScore ?? d.score ?? 0);
        return round2(F * pscore / 100);
    }
    return round2(F * Number(d.score ?? 0) / 100);
}

export function canEnterReview(userObj: any): boolean {
    // D's portal is the source of truth when present. Keeping the portal-less path lets
    // this feature be developed/tested on the pre-D baseline; it does not use uname/root.
    return isTeacherPortal(userObj) || isDomainAdmin(userObj);
}

export function isTeacherPortal(userObj: any): boolean {
    if (!userObj) return false;
    if (userObj.portal !== undefined) return userObj.portal === 'teacher';
    // Pre-D compatibility only (root super-admin was the teacher before domains/portals).
    return userObj.priv === PRIV.PRIV_ALL;
}

export function isDomainAdmin(userObj: any): boolean {
    return !!userObj?.hasPerm?.(PERM.PERM_EDIT_DOMAIN);
}

export function isExamOwner(userObj: any, tdoc: any): boolean {
    return !!userObj?.own?.(tdoc);
}

export async function getAssignee(domainId: string, tid: ObjectId, uid: number) {
    return collAssignee.findOne({ domainId, tid, uid });
}

export async function listAssignees(domainId: string, tid: ObjectId) {
    return collAssignee.find({ domainId, tid }).toArray();
}

/** Allowed problem ids for this user. Empty → not allowed to use the review APIs. */
export async function allowedPids(domainId: string, tdoc: any, userObj: any): Promise<number[]> {
    if (isExamOwner(userObj, tdoc) || isDomainAdmin(userObj)) return tdoc.pids.slice();
    if (!isTeacherPortal(userObj)) return [];
    const a = await getAssignee(domainId, tdoc.docId, userObj._id);
    if (!a) return [];
    return (a.pids || []).filter((pid: number) => tdoc.pids.includes(pid));
}

export async function canManageAssignees(userObj: any, tdoc: any): Promise<boolean> {
    return isExamOwner(userObj, tdoc) || isDomainAdmin(userObj);
}

export async function canExportGrades(userObj: any, tdoc: any): Promise<boolean> {
    return isExamOwner(userObj, tdoc) || isDomainAdmin(userObj);
}

export async function addAudit(entry: any) {
    await collAudit.insertOne({ ...entry, at: new Date() });
}

export async function logAuditFor(tdoc: any, uid: number, pid: number, action: string, before: any, after: any, operator: number, extra: any = {}) {
    await addAudit({
        domainId: tdoc.domainId, tid: tdoc.docId, uid, pid, action, before, after, operator, ...extra,
    });
}

// ---------- settings & scheduling ----------

export async function saveAiReviewSettings(domainId: string, tid: ObjectId, input: any, operator?: number): Promise<AiReviewSettings> {
    const tdoc = await contest.get(domainId, tid);
    const prev: AiReviewSettings = tdoc.aiReview;
    const next = normalizeAiReviewSettings(input, prev, operator);
    assertAiReviewRule(tdoc.rule, next);
    if (prev && (prev.strictness !== next.strictness || prev.scope !== next.scope || prev.conversionPercent !== next.conversionPercent)) {
        const confirmed = await collItem.findOne({
            domainId, tid, decision: { $exists: true, $ne: null },
        });
        if (confirmed) {
            throw new ValidationError('aiReview', null, '本场已有确认过的成绩，不能修改给分尺度、分析范围或折算率');
        }
    }
    await contest.edit(domainId, tid, { aiReview: next });
    if (next.enabled && next.strictness !== (prev?.strictness)) {
        await collRubric.updateMany({ domainId, tid }, { $set: { status: 'queued', attempts: 0, nextAttemptAt: new Date() } });
        await collItem.updateMany({ domainId, tid, decision: { $exists: false } }, {
            $set: { state: 'queued', attempts: 0, nextAttemptAt: new Date(), updatedAt: new Date() },
            $unset: { analysis: '', lastError: '', leaseBy: '', leaseUntil: '' },
        });
    }
    if (next.enabled) {
        await collRubric.updateMany({ domainId, tid, status: 'failed' }, {
            $set: { status: 'queued', attempts: 0, nextAttemptAt: new Date(), updatedAt: new Date() },
            $unset: { lastError: '' },
        });
    }
    await syncReviewSchedule(domainId, tid);
    return next;
}

export async function syncReviewSchedule(domainId: string, tid: ObjectId) {
    await ScheduleModel.deleteMany({ type: 'schedule', subType: TICK_SUBTYPE, domainId, tid });
    let tdoc: any;
    try { tdoc = await contest.get(domainId, tid); } catch { return; }
    if (!tdoc.aiReview?.enabled) return;
    if (!isAiReviewRuleSupported(tdoc.rule)) return;
    await ScheduleModel.add({
        type: 'schedule', subType: TICK_SUBTYPE, domainId, tid, executeAfter: new Date(),
    });
    const endAt = new Date(tdoc.endAt);
    if (endAt.getTime() > Date.now() + 1000) {
        await ScheduleModel.add({ type: 'schedule', subType: TICK_SUBTYPE, domainId, tid, executeAfter: endAt });
    }
}

export async function ensureTick(domainId: string, tid: ObjectId, when: Date) {
    const exists = await ScheduleModel.coll.findOne({
        type: 'schedule', subType: TICK_SUBTYPE, domainId, tid, executeAfter: { $lte: when },
    });
    if (!exists) await ScheduleModel.add({ type: 'schedule', subType: TICK_SUBTYPE, domainId, tid, executeAfter: when });
}

// ---------- material & rubric ----------

export async function getProblemStatement(domainId: string, pid: number): Promise<{ title: string; statement: string; pdoc: any }> {
    const pdoc = await problem.get(domainId, pid, problem.PROJECTION_PUBLIC, true);
    if (!pdoc) throw new Error('problem_not_found');
    let statement = '';
    try {
        const entries: any[] = await (problem as any).getStatements(pdoc);
        statement = (entries || []).map((e) => (typeof e.content === 'string' ? e.content : '')).filter(Boolean).join('\n\n');
    } catch (e) {
        statement = '';
    }
    if (!statement) statement = String(pdoc.content || '');
    return { title: pdoc.title || `Problem ${pid}`, statement, pdoc };
}

function summarizeConfig(rawConfig: any) {
    if (!rawConfig || typeof rawConfig !== 'string') return null;
    let cfg: any = {};
    try {
        // js-yaml is already a hydrooj dependency; import lazily to keep module init cheap.
        const yaml = require('js-yaml');
        cfg = yaml.load(rawConfig) || {};
    } catch (e) {
        return null;
    }
    const out: any = { score: cfg.score, time: cfg.time, memory: cfg.memory, type: cfg.type };
    if (Array.isArray(cfg.subtasks)) {
        out.subtasks = cfg.subtasks.map((s: any, i: number) => ({
            id: s.id ?? (i + 1),
            type: s.type || 'sum',
            score: s.score,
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
    const pdocAny = m.pdoc as any;
    let referenceSolution: string | null = null;
    const ref = pdocAny.referenceSolution ?? pdocAny.aiReference;
    if (typeof ref === 'string') referenceSolution = ref;
    else if (ref && typeof ref.code === 'string') referenceSolution = ref.code;
    if (!referenceSolution) {
        // Authoring saves teacher-confirmed reference programs in problem.reference.
        // Use the most recently saved one for this problem; it is only sent to the model.
        const saved: any = await (db as any).collection('problem.reference')
            .findOne({ domainId, problemId: pdocAny._id }, { sort: { updated: -1 } });
        if (typeof saved?.code === 'string' && saved.code.trim()) referenceSolution = saved.code;
    }
    const materialHash = hashText({
        title: m.title, statement: m.statement, fullScore, testGroups, referenceSolution,
        strictness, promptVersion: RUBRIC_PROMPT_VERSION,
    });
    return { title: m.title, statement: m.statement, fullScore, testGroups, referenceSolution, materialHash };
}

type RubricDoc = any;

async function getReadyRubrics(domainId: string, tid: ObjectId, strictness: string): Promise<Record<string, RubricDoc>> {
    const docs = await collRubric.find({ domainId, tid, strictness, status: 'ready' }).toArray();
    const res: Record<string, RubricDoc> = {};
    for (const d of docs) res[String(d.pid)] = d;
    return res;
}

async function ensureOneRubric(tdoc: any, pid: number, budget: { deadline: number; calls: number; maxCalls: number }): Promise<RubricDoc | null> {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const strictness = tdoc.aiReview.strictness;
    let material: any;
    try {
        material = await loadRubricMaterial(domainId, tdoc, pid, strictness);
    } catch (e: any) {
        logger.warn('load rubric material failed %s/%s: %s', tid, pid, e.message);
        return null;
    }
    let doc = await collRubric.findOne({ domainId, tid, pid, strictness });
    if (doc && doc.status === 'ready' && doc.materialHash === material.materialHash) return doc;
    if (doc && doc.materialHash !== material.materialHash) {
        await collRubric.updateOne({ _id: doc._id }, {
            $set: { status: 'queued', attempts: 0, nextAttemptAt: new Date(), materialHash: material.materialHash },
        });
        // Old unconfirmed suggestions depend on an obsolete rubric; invalidate them.
        await collItem.updateMany({ domainId, tid, pid, state: { $in: ['analyzed', 'queued', 'running'] } }, {
            $set: { state: 'queued', nextAttemptAt: new Date() },
            $unset: { analysis: '', decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '' },
        });
        doc = await collRubric.findOne({ _id: doc._id });
    }
    if (!doc) {
        const ins = await collRubric.findOneAndUpdate({
            domainId, tid, pid, strictness,
        }, {
            $setOnInsert: {
                domainId, tid, pid, strictness, materialHash: material.materialHash, promptVersion: RUBRIC_PROMPT_VERSION,
                status: 'queued', attempts: 0, nextAttemptAt: new Date(), createdAt: new Date(),
            },
        }, { upsert: true, returnDocument: 'after' });
        doc = ins;
    }
    if (!doc) return null;
    if (doc.status === 'failed' && (doc.attempts || 0) >= AI_REVIEW_MAX_ATTEMPTS) return doc;
    if (doc.status === 'ready' && doc.materialHash === material.materialHash) return doc;
    if (doc.nextAttemptAt && new Date(doc.nextAttemptAt).getTime() > Date.now()) return doc;
    if (Date.now() > budget.deadline - 5000 || budget.calls >= budget.maxCalls) return doc;
    budget.calls++;
    await collRubric.updateOne({ _id: doc._id }, {
        $set: { status: 'generating', updatedAt: new Date() },
        $inc: { attempts: 1 },
    });
    doc = await collRubric.findOne({ _id: doc._id });
    try {
        if (!getAiConfig().key) throw new AiCallError('ai_not_configured', '尚未配置 DEEPSEEK_API_KEY，请写入 ~/.hydro/ai.env');
        const promptInfo = await resolvePromptTemplate(domainId, tdoc.owner, 'review.rubric', {
            strictness, strictnessGuide: strictnessGuide(strictness),
        });
        const req = buildRubricPrompt({
            title: material.title, statement: material.statement, fullScore: material.fullScore,
            strictness, testGroups: material.testGroups,
            hasReferenceSolution: !!material.referenceSolution, referenceSolution: material.referenceSolution,
        }, promptInfo.instructions);
        const result = await askAi({ ...req, timeoutMs: 120000 });
        const rubric = validateRubric(result.value);
        await collRubric.updateOne({ _id: doc._id }, {
            $set: {
                status: 'ready', rubric, promptVersion: RUBRIC_PROMPT_VERSION, model: result.model,
                generatedAt: new Date(), updatedAt: new Date(), templateHash: promptInfo.templateHash,
            },
            $unset: { lastError: '', nextAttemptAt: '' },
        });
        return collRubric.findOne({ _id: doc._id });
    } catch (e: any) {
        const code = e?.code || (e instanceof ReviewValidationError ? 'invalid_model_output' : 'ai_error');
        const message = String(e?.message || e).slice(0, 500);
        const failed = (doc.attempts || 1) >= AI_REVIEW_MAX_ATTEMPTS;
        const delay = [30000, 120000][Math.min(Math.max(0, (doc.attempts || 1) - 1), 1)];
        await collRubric.updateOne({ _id: doc._id }, {
            $set: {
                status: failed ? 'failed' : 'queued', lastError: { code, message, at: new Date() },
                nextAttemptAt: new Date(Date.now() + delay), updatedAt: new Date(),
            },
        });
        logger.warn('rubric failed tid=%s pid=%s code=%s: %s', tid, pid, code, message);
        return collRubric.findOne({ _id: doc._id });
    }
}

async function ensureRubrics(tdoc: any, budget: { deadline: number; calls: number; maxCalls: number }): Promise<Record<string, RubricDoc>> {
    for (const pid of tdoc.pids) {
        // Stop automatically spending model calls after budget/max calls.
        // Unprocessed pids remain queued for a following tick.
        if (Date.now() > budget.deadline - 5000 || budget.calls >= budget.maxCalls) break;
        await ensureOneRubric(tdoc, pid, budget);
    }
    return getReadyRubrics(tdoc.domainId, tdoc.docId, tdoc.aiReview.strictness);
}

// ---------- review items / eligibility ----------

export async function readSubmissionCode(rdoc: any): Promise<string> {
    if (typeof rdoc.code === 'string' && rdoc.code.trim()) return rdoc.code;
    const ref = rdoc.files?.code;
    if (!ref) return '';
    const id = String(ref).split('#')[0];
    const stream = await storage.get(`submission/${id}`);
    if (!stream) throw new Error('code_unavailable');
    const buf: Buffer = Buffer.isBuffer(stream) ? stream : await streamToBuffer(stream);
    if (buf.length > 512 * 1024) throw new Error('code_too_large');
    if (buf.includes(0)) throw new Error('code_unavailable_binary');
    return buf.toString('utf8');
}

async function invalidateItemForNewVersion(existing: any, rdoc: any, versionKey: string, tdoc: any) {
    const priorDecision = !!existing.decision;
    if (priorDecision) {
        await logAuditFor(tdoc, existing.uid, existing.pid, 'invalidated', {
            decision: existing.decision, finalPPercent: existing.finalPPercent, confirmedFinal: existing.confirmedFinal,
        }, null, 0, { rid: String(rdoc._id), versionKey });
    }
    await collItem.updateOne({ _id: existing._id }, {
        $set: {
            rid: rdoc._id, versionKey, state: 'queued', attempts: 0, nextAttemptAt: new Date(),
            fullScore: getFullScore(tdoc, existing.pid), machineScore: existing.machineScore,
            autoRejudgeCount: existing.rid?.equals?.(rdoc._id) ? (existing.autoRejudgeCount || 0) : 0,
            updatedAt: new Date(),
        },
        $unset: {
            analysis: '', decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '',
            lastError: '', leaseBy: '', leaseUntil: '',
        },
    });
}

async function autoRejudge(tdoc: any, rdoc: any, existing: any) {
    const key = { domainId: tdoc.domainId, tid: tdoc.docId, uid: rdoc.uid, pid: rdoc.pid };
    let count = existing?.autoRejudgeCount || 0;
    if (count >= 1) {
        if (existing) {
            await collItem.updateOne({ _id: existing._id }, {
                $set: { state: 'failed', lastError: { code: 'system_error', message: '系统错误重判后仍未成功', at: new Date() }, updatedAt: new Date() },
            });
        }
        return;
    }
    count++;
    if (existing) {
        await collItem.updateOne({ _id: existing._id }, {
            $set: { state: 'waiting_judge', autoRejudgeCount: count, nextAttemptAt: new Date(Date.now() + 30000), updatedAt: new Date() },
        });
    } else {
        await collItem.updateOne(key, {
            $setOnInsert: {
                ...key, rid: rdoc._id, versionKey: fingerprintRecord(rdoc), fullScore: getFullScore(tdoc, rdoc.pid),
                machineScore: getMachineScore(tdoc, {}, rdoc.pid), actualCoverage: 0,
                createdAt: new Date(),
            },
            $set: { state: 'waiting_judge', autoRejudgeCount: count, nextAttemptAt: new Date(Date.now() + 30000), attempts: 0, updatedAt: new Date() },
        }, { upsert: true });
    }
    try {
        const priority = await record.submissionPriority(rdoc.uid, -2000);
        await record.reset(tdoc.domainId, rdoc._id, true);
        await record.judge(tdoc.domainId, [rdoc._id], priority, { detail: false }, { rejudge: true });
    } catch (e: any) {
        logger.error('auto rejudge failed rid=%s: %s', rdoc._id, e.message);
        if (existing) {
            await collItem.updateOne({ _id: existing._id }, {
                $set: { state: 'failed', lastError: { code: 'auto_rejudge_failed', message: String(e.message || e).slice(0, 300), at: new Date() } },
            });
        }
    }
}

async function markFailed(tdoc: any, uid: number, pid: number, rid: ObjectId | null, versionKey: string, code: string, message = '') {
    const key = { domainId: tdoc.domainId, tid: tdoc.docId, uid, pid };
    await collItem.updateOne(key, {
        $setOnInsert: { ...key, createdAt: new Date() },
        $set: {
            rid, versionKey, state: 'failed', attempts: 0, updatedAt: new Date(),
            lastError: { code, message, at: new Date() },
        },
    }, { upsert: true });
}

/**
 * Scan the official final submission per candidate/problem (tsdoc.detail[pid].rid) and
 * create/update the eligible review items. Idempotent; may be called by every tick.
 */
async function collectEligible(tdoc: any, readyRubrics: Record<string, RubricDoc>, failedRubrics = new Set<number>()) {
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const settings = tdoc.aiReview;
    const tsdocs = await contest.getMultiStatus(domainId, { docId: tid }).toArray();
    const existingDocs = await collItem.find({ domainId, tid }).toArray();
    const existingByKey: Record<string, any> = {};
    for (const it of existingDocs) existingByKey[`${it.uid}/${it.pid}`] = it;

    for (const tsdoc of tsdocs) {
        const uid = tsdoc.uid;
        for (const pid of tdoc.pids) {
            const key = `${uid}/${pid}`;
            const existing = existingByKey[key];
            const d: any = tsdoc.detail?.[pid];
            if (!d?.rid) continue;
            let rdoc: any;
            try {
                rdoc = await record.get(domainId, d.rid);
            } catch (e) {
                rdoc = null;
            }
            if (!rdoc) {
                await markFailed(tdoc, uid, pid, d.rid, existing?.versionKey || '', 'record_missing');
                continue;
            }
            const versionKey = fingerprintRecord(rdoc);
            if (PENDING_STATUSES.includes(rdoc.status)) {
                if (existing) {
                    if (existing.versionKey !== versionKey) await invalidateItemForNewVersion(existing, rdoc, versionKey, tdoc);
                    await collItem.updateOne({ _id: existing._id }, {
                        $set: { state: 'waiting_judge', nextAttemptAt: new Date(Date.now() + 30000), updatedAt: new Date() },
                    });
                } else {
                    await collItem.updateOne({ domainId, tid, uid, pid }, {
                        $setOnInsert: {
                            domainId, tid, uid, pid, rid: d.rid, versionKey, fullScore: getFullScore(tdoc, pid),
                            machineScore: 0, actualCoverage: 0, attempts: 0, autoRejudgeCount: 0, createdAt: new Date(),
                        },
                        $set: { state: 'waiting_judge', nextAttemptAt: new Date(Date.now() + 30000), updatedAt: new Date() },
                    }, { upsert: true });
                }
                continue;
            }
            if (rdoc.status === STATUS.STATUS_SYSTEM_ERROR) {
                await autoRejudge(tdoc, rdoc, existing);
                continue;
            }
            if (SKIP_STATUSES.includes(rdoc.status)) {
                if (existing) await collItem.deleteOne({ _id: existing._id });
                continue;
            }
            const F = getFullScore(tdoc, pid);
            const machineScore = getMachineScore(tdoc, tsdoc, pid);
            if (machineScore >= F) { // full score → skip
                if (existing) await collItem.deleteOne({ _id: existing._id });
                continue;
            }
            if (settings.scope === 'zero_only' && Number(rdoc.score) !== 0) {
                if (existing) await collItem.deleteOne({ _id: existing._id });
                continue;
            }
            let coverage: number | null;
            try {
                coverage = actualCoverage(rdoc);
            } catch (e) {
                coverage = null;
            }
            if (coverage === null) {
                await markFailed(tdoc, uid, pid, d.rid, versionKey, 'missing_test_case_detail', '缺少逐测试点结果，不能计算实际覆盖率');
                continue;
            }
            let code = '';
            try {
                code = await readSubmissionCode(rdoc);
            } catch (e: any) {
                await markFailed(tdoc, uid, pid, d.rid, versionKey, 'code_unavailable', String(e.message || e).slice(0, 300));
                continue;
            }
            if (!code.trim()) continue; // blank / no code
            // Only now is the review item eligible. If the rubric isn't ready yet, leave it for a later tick.
            const rubric = readyRubrics[String(pid)];
            if (!rubric) {
                if (failedRubrics.has(pid)) {
                    await markFailed(tdoc, uid, pid, d.rid, versionKey, 'rubric_failed', '评分依据生成失败');
                    continue;
                }
                if (existing) {
                    if (existing.versionKey !== versionKey) await invalidateItemForNewVersion(existing, rdoc, versionKey, tdoc);
                    if (existing.state === 'analyzed' || existing.state === 'failed') {
                        await collItem.updateOne({ _id: existing._id }, {
                            $set: { state: 'queued', nextAttemptAt: new Date(Date.now() + 10000), updatedAt: new Date() },
                        });
                    }
                }
                continue;
            }
            if (existing) {
                if (existing.versionKey === versionKey) {
                    // Keep decisions/analysis; only refresh machine snapshot.
                    const $set: any = { machineScore, actualCoverage: coverage, fullScore: F, updatedAt: new Date() };
                    if (existing.state === 'stale') {
                        $set.state = 'queued';
                        $set.nextAttemptAt = new Date();
                    }
                    await collItem.updateOne({ _id: existing._id }, { $set });
                    continue;
                }
                await invalidateItemForNewVersion(existing, rdoc, versionKey, tdoc);
                await collItem.updateOne({ _id: existing._id }, {
                    $set: { machineScore, actualCoverage: coverage, fullScore: F, updatedAt: new Date() },
                });
                continue;
            }
            await collItem.updateOne({ domainId, tid, uid, pid }, {
                $setOnInsert: {
                    domainId, tid, uid, pid, rid: d.rid, versionKey, fullScore: F, machineScore, actualCoverage: coverage,
                    state: 'queued', attempts: 0, autoRejudgeCount: 0, nextAttemptAt: new Date(),
                    createdAt: new Date(), updatedAt: new Date(),
                },
            }, { upsert: true });
        }
    }
}

// ---------- worker tick ----------

async function claimItem(domainId: string, tid: ObjectId) {
    const now = new Date();
    const leaseUntil = new Date(Date.now() + 180000);
    return collItem.findOneAndUpdate({
        domainId, tid,
        $or: [
            { state: 'queued', nextAttemptAt: { $lte: now } },
            { state: 'running', leaseUntil: { $lte: now } },
        ],
    }, {
        $set: { state: 'running', leaseBy: WORKER_ID, leaseUntil, updatedAt: now },
        $inc: { attempts: 1 },
    }, { sort: { nextAttemptAt: 1 }, returnDocument: 'after' });
}

async function setItemFailure(tdoc: any, item: any, e: any) {
    const code = e?.code || (e instanceof ReviewValidationError ? 'invalid_model_output' : 'analysis_error');
    const message = String(e?.message || e).slice(0, 500);
    const failed = (item.attempts || 1) >= AI_REVIEW_MAX_ATTEMPTS;
    const delay = [30000, 120000][Math.min(Math.max(0, (item.attempts || 1) - 1), 1)];
    const updated = await collItem.updateOne({
        _id: item._id, versionKey: item.versionKey, state: 'running', leaseBy: WORKER_ID,
    }, {
        $set: {
            state: failed ? 'failed' : 'queued', lastError: { code, message, at: new Date() },
            nextAttemptAt: new Date(Date.now() + delay), updatedAt: new Date(),
        },
        $unset: { leaseBy: '', leaseUntil: '' },
    });
    if (!updated.modifiedCount) return;
    await collAttempt.updateOne({
        domainId: tdoc.domainId, tid: tdoc.docId, uid: item.uid, pid: item.pid, rid: item.rid, versionKey: item.versionKey,
    }, { $set: { state: failed ? 'failed' : 'queued', attempts: item.attempts, lastError: { code, message }, updatedAt: new Date() } }, { upsert: true });
}

async function analyzeItem(tdoc: any, item: any) {
    const domainId = tdoc.domainId;
    let rdoc: any;
    try {
        rdoc = await record.get(domainId, item.rid);
    } catch (e) { rdoc = null; }
    if (!rdoc) return setItemFailure(tdoc, item, { code: 'record_missing', message: '找不到当前最终提交' });
    if (fingerprintRecord(rdoc) !== item.versionKey) {
        await collItem.updateOne({ _id: item._id, versionKey: item.versionKey, state: 'running', leaseBy: WORKER_ID }, {
            $set: { state: 'queued', nextAttemptAt: new Date(), updatedAt: new Date() }, $unset: { leaseBy: '', leaseUntil: '' },
        });
        return;
    }
    let code: string;
    try {
        code = await readSubmissionCode(rdoc);
    } catch (e: any) {
        return setItemFailure(tdoc, item, { code: 'code_unavailable', message: String(e.message || e) });
    }
    if (!code.trim()) {
        await collItem.deleteOne({ _id: item._id, versionKey: item.versionKey, state: 'running', leaseBy: WORKER_ID });
        return;
    }
    let coverage: number | null;
    try { coverage = actualCoverage(rdoc); } catch { coverage = null; }
    if (coverage === null) {
        return setItemFailure(tdoc, item, { code: 'missing_test_case_detail', message: '缺少逐测试点结果' });
    }
    const rubric = await collRubric.findOne({ domainId, tid: tdoc.docId, pid: item.pid, strictness: tdoc.aiReview.strictness, status: 'ready' });
    if (!rubric) return setItemFailure(tdoc, item, { code: 'rubric_missing', message: '本题评分依据尚未生成' });
    let statement = '';
    try {
        statement = (await getProblemStatement(domainId, item.pid)).statement;
    } catch (e) { statement = ''; }
    const promptInfo = await resolvePromptTemplate(domainId, tdoc.owner, 'review.analysis', {
        strictness: tdoc.aiReview.strictness,
        strictnessGuide: strictnessGuide(tdoc.aiReview.strictness),
    });
    const prompt = buildAnalysisPrompt({
        statement,
        rubric: rubric.rubric as ReviewRubric,
        strictness: tdoc.aiReview.strictness,
        code, lang: rdoc.lang || '',
        fullScore: getFullScore(tdoc, item.pid),
        machinePoints: item.machineScore,
        actualCoveragePercent: Math.round(coverage * 10000) / 100,
        recordSummary: judgeSummary(rdoc),
    }, promptInfo.instructions);
    try {
        if (!getAiConfig().key) throw new AiCallError('ai_not_configured', '尚未配置 DEEPSEEK_API_KEY，请写入 ~/.hydro/ai.env');
        const result = await askAi({ ...prompt, timeoutMs: 120000, maxInputChars: 60000 });
        const lineCount = code.split(/\r?\n/).length;
        const analysis = validateAnalysis(result.value, lineCount);
        const updated = await collItem.updateOne({ _id: item._id, versionKey: item.versionKey, state: 'running', leaseBy: WORKER_ID }, {
            $set: {
                state: 'analyzed', analysis, actualCoverage: coverage, machineScore: item.machineScore,
                model: result.model, promptVersion: ANALYSIS_PROMPT_VERSION,
                templateHash: promptInfo.templateHash, updatedAt: new Date(),
            },
            $unset: { lastError: '', leaseBy: '', leaseUntil: '' },
        });
        if (updated.modifiedCount) {
            await collAttempt.updateOne({
                domainId, tid: tdoc.docId, uid: item.uid, pid: item.pid, rid: item.rid, versionKey: item.versionKey,
            }, {
                $set: { state: 'analyzed', attempts: item.attempts, analysis, model: result.model, updatedAt: new Date() },
                $setOnInsert: { createdAt: new Date() },
            }, { upsert: true });
        }
    } catch (e: any) {
        return setItemFailure(tdoc, item, e);
    }
}

async function nextWakeAt(domainId: string, tid: ObjectId): Promise<Date | null> {
    const [item, running, rubric] = await Promise.all([
        collItem.find({ domainId, tid, state: { $in: ['queued', 'waiting_judge'] } }).sort({ nextAttemptAt: 1 }).limit(1).toArray(),
        collItem.find({ domainId, tid, state: 'running' }).sort({ leaseUntil: 1 }).limit(1).toArray(),
        collRubric.find({ domainId, tid, status: { $in: ['queued', 'generating'] } }).sort({ nextAttemptAt: 1 }).limit(1).toArray(),
    ]);
    const dates = [item[0]?.nextAttemptAt, running[0]?.leaseUntil, rubric[0]?.nextAttemptAt]
        .filter(Boolean).map((d: any) => new Date(d).getTime());
    if (!dates.length) return null;
    return new Date(Math.max(Date.now() + 1000, Math.min(...dates)));
}

export async function onTick(doc: any) {
    let tdoc: any;
    try { tdoc = await contest.get(doc.domainId, doc.tid); } catch { return; }
    if (!tdoc.aiReview?.enabled || !tdoc.aiReview.externalConsent || !isAiReviewRuleSupported(tdoc.rule)) return;
    const domainId = tdoc.domainId;
    const tid = tdoc.docId;
    const beforeEnd = Date.now() < new Date(tdoc.endAt).getTime();
    const budget = { deadline: Date.now() + 4 * 60 * 1000, calls: 0, maxCalls: 4 };
    if (beforeEnd) {
        await ensureRubrics(tdoc, budget);
        const wake = await nextWakeAt(domainId, tid);
        if (wake) await ensureTick(domainId, tid, wake);
        return;
    }
    let ready = await ensureRubrics(tdoc, budget);
    // Mark work waiting on a permanently failed rubric as failed (not stuck in processing).
    const failedRubrics = new Set<number>();
    for (const pid of tdoc.pids) {
        const rb = await collRubric.findOne({ domainId, tid, pid, strictness: tdoc.aiReview.strictness });
        if (rb && rb.status === 'failed' && (rb.attempts || 0) >= AI_REVIEW_MAX_ATTEMPTS) {
            failedRubrics.add(pid);
            await collItem.updateMany({ domainId, tid, pid, state: { $in: ['queued', 'waiting_judge'] } }, {
                $set: { state: 'failed', lastError: { code: 'rubric_failed', message: '评分依据生成失败', at: new Date() }, updatedAt: new Date() },
            });
        }
    }
    try { await collectEligible(tdoc, ready, failedRubrics); } catch (e) { logger.error(e); }
    const pendingCount = await collItem.countDocuments({ domainId, tid, state: { $in: ['queued', 'running', 'waiting_judge'] } });
    if (!pendingCount) {
        const wake = await nextWakeAt(domainId, tid);
        if (wake) await ensureTick(domainId, tid, wake);
        return;
    }
    // Put a recovery tick in before any potentially long model call.
    await ensureTick(domainId, tid, new Date(Date.now() + 120000));
    while (budget.calls < budget.maxCalls && Date.now() < budget.deadline - 5000) {
        const item = await claimItem(domainId, tid);
        if (!item) break;
        budget.calls++;
        await analyzeItem(tdoc, item).catch((e) => logger.error('analyze item fail %s: %s', item._id, e.message));
    }
    const wake = await nextWakeAt(domainId, tid);
    if (wake) await ensureTick(domainId, tid, wake);
}

// ---------- queries & confirmation ----------

export async function getRubricDocs(domainId: string, tid: ObjectId) {
    return collRubric.find({ domainId, tid }).toArray();
}

export async function getSummary(tdoc: any, allowedScope?: number[]) {
    const domainId = tdoc.domainId; const tid = tdoc.docId;
    const tsdocs = await contest.getMultiStatus(domainId, { docId: tid }).toArray();
    const items = await collItem.find({ domainId, tid }).toArray();
    const byKey: Record<string, any> = {};
    for (const it of items) byKey[`${it.uid}/${it.pid}`] = it;
    const pids = allowedScope ? tdoc.pids.filter((pid: number) => allowedScope.includes(pid)) : tdoc.pids;
    let total = 0; let skipped = 0; let suggested = 0; let failed = 0; let processing = 0;
    let adopted = 0; let kept = 0; let unreviewed = 0;
    const k = tdoc.aiReview?.conversionPercent ?? 30;
    for (const ts of tsdocs) {
        for (const pid of pids) {
            total++;
            const it = byKey[`${ts.uid}/${pid}`];
            if (!it) { skipped++; continue; }
            if (it.state === 'failed') { failed++; continue; }
            if (it.state === 'waiting_judge' || it.state === 'queued' || it.state === 'running') { processing++; continue; }
            if (it.state === 'analyzed' && it.analysis) {
                if (it.decision === 'accept' || it.decision === 'set-p') { adopted++; continue; }
                if (it.decision === 'keep') { kept++; continue; }
                unreviewed++;
                const preview = computeFinalScore(it.machineScore, {
                    fullScore: getFullScore(tdoc, pid), actualCoverage: it.actualCoverage ?? 0,
                    coverageCeilingPercent: it.analysis.coverageCeilingPercent, conversionPercent: k,
                    pPercent: it.analysis.suggestedP,
                });
                if (preview > it.machineScore) suggested++;
            } else skipped++;
        }
    }
    return { total, skipped, suggested, adopted, kept, unreviewed, failed, processing };
}

export async function getAcceptedConfirmationMap(domainId: string, tid: ObjectId) {
    const docs = await collItem.find({ domainId, tid, decision: { $in: ['accept', 'set-p', 'keep'] } }).toArray();
    const map: Record<string, any> = {};
    for (const d of docs) map[`${d.uid}/${d.pid}`] = d;
    return map;
}

export async function confirmItems(tdoc: any, userObj: any, input: any[]) {
    const domainId = tdoc.domainId; const tid = tdoc.docId;
    const allowed = await allowedPids(domainId, tdoc, userObj);
    const results: any[] = [];
    for (const request of input) {
        const { id, action, pPercent } = request || {};
        let item: any;
        try { item = await collItem.findOne({ _id: new ObjectId(String(id)), domainId, tid }); } catch { item = null; }
        if (!item) { results.push({ id, ok: false, error: 'not_found' }); continue; }
        if (!allowed.includes(item.pid)) { results.push({ id, ok: false, error: 'forbidden' }); continue; }
        if (item.state !== 'analyzed' || !item.analysis) { results.push({ id, ok: false, error: 'not_ready_or_stale' }); continue; }
        // The submitted record must still be the same evaluation version.
        let rdoc: any = null;
        try { rdoc = await record.get(domainId, item.rid); } catch { rdoc = null; }
        if (!rdoc || fingerprintRecord(rdoc) !== item.versionKey) {
            results.push({ id, ok: false, error: 'version_mismatch' }); continue;
        }
        const tsdoc: any = await contest.getStatus(domainId, tid, item.uid);
        if (String(tsdoc?.detail?.[item.pid]?.rid ?? '') !== String(item.rid)) {
            results.push({ id, ok: false, error: 'not_current_final' }); continue;
        }
        if (action === 'undo') {
            if (!item.decision) { results.push({ id, ok: false, error: 'not_decided' }); continue; }
            const undone = await collItem.updateOne({
                _id: item._id, versionKey: item.versionKey, state: 'analyzed', decision: { $exists: true },
            }, {
                $unset: { decision: '', finalPPercent: '', confirmedFinal: '', confirmedBy: '', confirmedAt: '' },
                $set: { updatedAt: new Date() },
            });
            if (!undone.modifiedCount) { results.push({ id, ok: false, error: 'version_mismatch' }); continue; }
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
            if (!Number.isInteger(pPercent) || pPercent < 0 || pPercent > 100) {
                results.push({ id, ok: false, error: 'invalid_p' }); continue;
            }
            p = pPercent;
        } else { results.push({ id, ok: false, error: 'invalid_action' }); continue; }
        const F = getFullScore(tdoc, item.pid);
        const k = tdoc.aiReview.conversionPercent;
        const delta = action === 'keep' ? 0 : computeAdjustment({
            fullScore: F, actualCoverage: item.actualCoverage ?? 0, coverageCeilingPercent: item.analysis.coverageCeilingPercent,
            conversionPercent: k, pPercent: p,
        });
        const finalScore = action === 'keep' ? item.machineScore : Math.min(F, round2(item.machineScore + delta));
        const decision = action === 'accept' ? 'accept' : action === 'keep' ? 'keep' : 'set-p';
        const updated = await collItem.updateOne({ _id: item._id, versionKey: item.versionKey, state: 'analyzed' }, {
            $set: {
                decision, finalPPercent: p, confirmedFinal: finalScore, confirmedBy: userObj._id,
                confirmedAt: new Date(), updatedAt: new Date(),
            },
        });
        if (!updated.modifiedCount) { results.push({ id, ok: false, error: 'version_mismatch' }); continue; }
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
    const domainId = tdoc.domainId; const tid = tdoc.docId;
    const filter: any = { domainId, tid, state: 'failed' };
    if (Array.isArray(allowed)) filter.pid = { $in: allowed };
    if (!allFailed && Array.isArray(ids) && ids.length) {
        filter._id = { $in: ids.map((id) => new ObjectId(String(id))) };
    }
    const res = await collItem.updateMany(filter, {
        $set: { state: 'queued', attempts: 0, nextAttemptAt: new Date(), updatedAt: new Date() },
        $unset: { lastError: '', leaseBy: '', leaseUntil: '' },
    });
    // Also retry failed rubrics; otherwise their items would immediately fail again.
    await collRubric.updateMany({
        domainId, tid, status: 'failed',
        ...(Array.isArray(allowed) ? { pid: { $in: allowed } } : {}),
    }, {
        $set: { status: 'queued', attempts: 0, nextAttemptAt: new Date() },
    });
    await ensureTick(domainId, tid, new Date());
    return res.modifiedCount;
}

export async function listItems(domainId: string, tid: ObjectId, allowed: number[], opts: any = {}) {
    const match: any = { domainId, tid, ...(allowed.length ? { pid: { $in: allowed } } : { pid: { $in: [] } }) };
    if (opts.pid) match.pid = { $in: allowed.filter((pid) => pid === Number(opts.pid)) };
    if (opts.state === 'suggested') {
        match.state = 'analyzed';
        match.$or = [{ decision: { $exists: false } }, { decision: null }];
        // Positive preview is filtered in memory because it depends on the settings/snapshot.
    } else if (opts.state === 'adopted') {
        match.state = 'analyzed';
        match.decision = { $in: ['accept', 'set-p'] };
    } else if (opts.state === 'kept') {
        match.state = 'analyzed';
        match.decision = 'keep';
    } else if (opts.state === 'unreviewed') {
        match.state = 'analyzed';
        match.$or = [{ decision: { $exists: false } }, { decision: null }];
    } else if (opts.state === 'failed') match.state = 'failed';
    else if (opts.state === 'pending') match.state = { $in: ['queued', 'running', 'waiting_judge'] };
    else if (opts.state === 'all' || !opts.state) { /* all */ }
    if (opts.errorType) match['analysis.errorType'] = opts.errorType;
    let docs = await collItem.find(match).sort({ pid: 1, uid: 1 }).toArray();
    if (opts.state === 'suggested') docs = docs.filter((it) => computeFinalScore(it.machineScore, {
        fullScore: it.fullScore, actualCoverage: it.actualCoverage || 0,
        coverageCeilingPercent: it.analysis.coverageCeilingPercent, conversionPercent: opts.k || 30,
        pPercent: it.analysis.suggestedP,
    }) > it.machineScore);
    const total = docs.length;
    const page = Math.max(1, Number(opts.page) || 1);
    const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
    docs = docs.slice((page - 1) * limit, page * limit);
    return { docs, total, page, limit };
}

export async function deleteByContest(domainId: string, tid: ObjectId) {
    await Promise.all([
        collItem.deleteMany({ domainId, tid }),
        collAttempt.deleteMany({ domainId, tid }),
        collRubric.deleteMany({ domainId, tid }),
        collAssignee.deleteMany({ domainId, tid }),
        collAudit.deleteMany({ domainId, tid }),
        ScheduleModel.deleteMany({ type: 'schedule', subType: TICK_SUBTYPE, domainId, tid }),
    ]);
}

export async function deleteByDomain(domainId: string) {
    await Promise.all([
        collItem.deleteMany({ domainId }), collAttempt.deleteMany({ domainId }),
        collRubric.deleteMany({ domainId }), collAssignee.deleteMany({ domainId }), collAudit.deleteMany({ domainId }),
        ScheduleModel.deleteMany({ type: 'schedule', subType: TICK_SUBTYPE, domainId }),
    ]);
}

export async function apply(ctx: Context) {
    await Promise.all([
        collItem.createIndexes([
            { key: { domainId: 1, tid: 1, uid: 1, pid: 1 }, name: 'aiReviewItemSlot', unique: true },
            { key: { domainId: 1, tid: 1, state: 1, nextAttemptAt: 1 }, name: 'aiReviewItemQueue' },
        ]),
        collAttempt.createIndexes([
            { key: { domainId: 1, tid: 1, uid: 1, pid: 1, rid: 1, versionKey: 1 }, name: 'aiReviewAttemptVersion', unique: true },
        ]),
        collRubric.createIndexes([
            { key: { domainId: 1, tid: 1, pid: 1, strictness: 1 }, name: 'aiReviewRubricKey', unique: true },
        ]),
        collAssignee.createIndexes([
            { key: { domainId: 1, tid: 1, uid: 1 }, name: 'aiReviewAssigneeKey', unique: true },
            { key: { uid: 1, domainId: 1 }, name: 'aiReviewAssigneeTeacher' },
        ]),
        collAudit.createIndexes([{ key: { domainId: 1, tid: 1, at: -1 }, name: 'aiReviewAuditTime' }]),
    ]);
    await ctx.inject(['worker'], (c) => {
        c.worker.addHandler(TICK_SUBTYPE, onTick);
    });
    ctx.on('record/judge', async (rdoc: any) => {
        try {
            if (!rdoc?.contest) return;
            const cs = rdoc.contest.toString();
            if (cs.startsWith('0'.repeat(23))) return;
            const tdoc = await contest.get(rdoc.domainId, rdoc.contest);
            if (!tdoc.aiReview?.enabled || !tdoc.aiReview.externalConsent || !isAiReviewRuleSupported(tdoc.rule)) return;
            if (!contest.isDone(tdoc)) return;
            const tsdoc = await contest.getStatus(rdoc.domainId, tdoc.docId, rdoc.uid);
            const d: any = tsdoc?.detail?.[rdoc.pid];
            if (!d?.rid || !d.rid.equals(rdoc._id)) return;
            const version = fingerprintRecord(rdoc);
            const existing = await collItem.findOne({ domainId: rdoc.domainId, tid: tdoc.docId, uid: rdoc.uid, pid: rdoc.pid });
            if (existing && existing.versionKey === version) return; // duplicate event / already handled
            await ensureTick(rdoc.domainId, tdoc.docId, new Date());
        } catch (e) {
            logger.error('record/judge listener error: %s', e?.message || e);
        }
    });
    (ctx as any).on('contest/edit', async (tdoc: any) => {
        try {
            if (tdoc?.docId && tdoc?.domainId && tdoc?.rule) await syncReviewSchedule(tdoc.domainId, tdoc.docId);
            else if (tdoc?.domainId && tdoc?.docId) await syncReviewSchedule(tdoc.domainId, tdoc.docId);
        } catch (e) { logger.error('contest/edit schedule sync error: %s', e?.message || e); }
    });
    (ctx as any).on('contest/del', async (domainId: string, tid: ObjectId) => {
        try { await deleteByContest(domainId, tid); } catch (e) { logger.error(e); }
    });
    (ctx as any).on('domain/delete', async (domainId: string) => {
        try { await deleteByDomain(domainId); } catch (e) { logger.error(e); }
    });
    // Safety net after restart: pick up any still-pending contest work for enabled exams.
    const timer = setInterval(async () => {
        try {
            const docs = await (db as any).collection('document').find({
                docType: 30, 'aiReview.enabled': true, 'aiReview.updatedAt': { $exists: true },
            }, { projection: { domainId: 1, docId: 1, endAt: 1 } }).limit(100).toArray();
            for (const d of docs) {
                const [pendingItem, pendingRubric] = await Promise.all([
                    collItem.findOne({ domainId: d.domainId, tid: d.docId, state: { $in: ['queued', 'running', 'waiting_judge'] } }),
                    collRubric.findOne({ domainId: d.domainId, tid: d.docId, status: { $in: ['queued', 'generating'] } }),
                ]);
                if (pendingItem || pendingRubric) await ensureTick(d.domainId, d.docId, new Date());
            }
        } catch (e) { /* table may not exist during install; ignore */ }
    }, 60000);
    if (timer.unref) timer.unref();
    (ctx as any).on('app/exit', () => clearInterval(timer));
}

export default {
    getSummary, onTick, syncReviewSchedule, saveAiReviewSettings, allowedPids, confirmItems, retryFailed,
    listItems, deleteByContest, addAudit, logAuditFor,
};
(global.Hydro.model as any).aiReview = {
    getSummary, getAcceptedConfirmationMap, listItems, allowedPids, confirmItems, retryFailed,
};
