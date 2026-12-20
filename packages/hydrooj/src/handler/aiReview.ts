import { ObjectId } from 'mongodb';
import { stringify as toCSV } from 'csv-stringify/sync';
import { Context } from '../context';
import { ForbiddenError, NotFoundError, ValidationError } from '../error';
import {
    computeAdjustment, computeFinalScore, round2,
} from '../lib/aiReview';
import { PERM } from '../model/builtin';
import * as aiReview from '../model/aiReview';
import * as contest from '../model/contest';
import domain from '../model/domain';
import problem from '../model/problem';
import record from '../model/record';
import user from '../model/user';
import { Handler, param, Types } from '../service/server';

async function reviewContext(domainId: string, tid: ObjectId, userObj: any) {
    const tdoc: any = await contest.get(domainId, tid);
    const allowed = await aiReview.allowedPids(domainId, tdoc, userObj);
    if (!allowed.length) throw new ForbiddenError();
    return { tdoc, allowed };
}

function safeItem(it: any, tdoc: any, titles: Record<number, string> = {}) {
    const k = tdoc.aiReview?.conversionPercent ?? 30;
    const preview = it.analysis ? computeFinalScore(it.machineScore, {
        fullScore: it.fullScore, actualCoverage: it.actualCoverage ?? 0,
        coverageCeilingPercent: it.analysis.coverageCeilingPercent,
        conversionPercent: k, pPercent: it.analysis.suggestedP,
    }) : null;
    return {
        id: String(it._id),
        uid: it.uid,
        candidateNo: String(it.uid),
        pid: it.pid,
        title: titles[it.pid] || `#${it.pid}`,
        state: it.state,
        machineScore: it.machineScore,
        fullScore: it.fullScore,
        actualCoverage: it.actualCoverage,
        analysis: it.analysis || null,
        decision: it.decision || null,
        finalPPercent: it.finalPPercent ?? null,
        confirmedFinal: it.confirmedFinal ?? null,
        suggestedP: it.analysis?.suggestedP ?? null,
        previewFinal: preview,
        previewDelta: preview === null ? 0 : round2(preview - it.machineScore),
        attempts: it.attempts || 0,
        lastError: it.lastError || null,
    };
}

async function getTitles(domainId: string, pids: number[]) {
    const res: Record<number, string> = {};
    try {
        const pdict = await problem.getList(domainId, pids, true, true, problem.PROJECTION_CONTEST_LIST);
        for (const key of Object.keys(pdict)) res[Number(key)] = pdict[key].title;
    } catch (e) { /* title is cosmetic */ }
    return res;
}

export class ContestReviewHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const { tdoc, allowed } = await reviewContext(domainId, tid, this.user);
        this.response.template = 'contest_review.html';
        this.response.body = {
            tdoc,
            allowedPids: allowed,
            canManageAssignees: await aiReview.canManageAssignees(this.user, tdoc),
            canExportGrades: await aiReview.canExportGrades(this.user, tdoc),
            aiReviewRuleSupported: true,
            page_name: 'contest_review',
        };
    }
}

export class ContestReviewListHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const { tdoc, allowed } = await reviewContext(domainId, tid, this.user);
        const args: any = this.args;
        const state = args.state || 'all';
        const opts: any = {
            state, pid: args.pid ? Number(args.pid) : 0, errorType: args.errorType || '',
            page: Number(args.page) || 1, limit: Number(args.limit) || 50,
            k: tdoc.aiReview?.conversionPercent ?? 30,
        };
        const { docs, total, page, limit } = await aiReview.listItems(domainId, tid, allowed, opts);
        const titles = await getTitles(domainId, tdoc.pids);
        const summary = await aiReview.getSummary(tdoc);
        this.response.body = {
            items: docs.map((it: any) => safeItem(it, tdoc, titles)),
            total, page, limit, summary,
            tdoc: {
                _id: String(tdoc.docId), title: tdoc.title, rule: tdoc.rule,
                pids: tdoc.pids, beginAt: tdoc.beginAt, endAt: tdoc.endAt,
                keepScoreboardHidden: tdoc.keepScoreboardHidden,
                aiReview: tdoc.aiReview || null,
            },
            problems: tdoc.pids.map((pid: number) => ({ pid, title: titles[pid] || `#${pid}` })),
            allowedPids: allowed,
            canManageAssignees: await aiReview.canManageAssignees(this.user, tdoc),
            canExportGrades: await aiReview.canExportGrades(this.user, tdoc),
        };
    }
}

export class ContestReviewItemHandler extends Handler {
    @param('tid', Types.ObjectId)
    @param('reviewId', Types.String)
    async get(domainId: string, tid: ObjectId, reviewId: string) {
        const { tdoc, allowed } = await reviewContext(domainId, tid, this.user);
        let _id: ObjectId;
        try { _id = new ObjectId(reviewId); } catch { throw new NotFoundError('item'); }
        const it: any = await aiReview.collItem.findOne({ _id, domainId, tid });
        if (!it) throw new NotFoundError('item');
        if (!allowed.includes(it.pid)) throw new ForbiddenError();
        const rdoc: any = await record.get(domainId, it.rid);
        let code = '';
        let codeError = '';
        if (rdoc) {
            try { code = await aiReview.readSubmissionCode(rdoc); } catch (e: any) { codeError = String(e.message || e); }
        }
        const titles = await getTitles(domainId, [it.pid]);
        const safeSubmission = rdoc ? {
            _id: String(rdoc._id), status: rdoc.status, score: rdoc.score, time: rdoc.time, memory: rdoc.memory,
            lang: rdoc.lang, judgeAt: rdoc.judgeAt || null,
            compilerTexts: (rdoc.compilerTexts || []).map((x: any) => (typeof x === 'string' ? x : x?.message || '')),
            subtasks: rdoc.subtasks || null,
            testCases: (rdoc.testCases || []).map((c: any) => ({
                id: c.id, subtaskId: c.subtaskId, status: c.status, score: c.score, time: c.time, memory: c.memory,
            })),
            testCount: (rdoc.testCases || []).length,
            passedCount: (rdoc.testCases || []).filter((c: any) => c.status === 1).length,
        } : null;
        this.response.body = {
            item: safeItem(it, tdoc, titles),
            code, codeError, submission: safeSubmission,
            judgeTexts: (rdoc?.judgeTexts || []).map((x: any) => (typeof x === 'string' ? x : x?.message || '')).slice(0, 30),
            rule: tdoc.rule,
        };
    }
}

export class ContestReviewRubricHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const { tdoc, allowed } = await reviewContext(domainId, tid, this.user);
        const strictness = tdoc.aiReview?.strictness || 'moderate';
        const docs = await aiReview.collRubric.find({ domainId, tid, strictness }).toArray();
        const titles = await getTitles(domainId, tdoc.pids);
        this.response.body = {
            strictness,
            conversionPercent: tdoc.aiReview?.conversionPercent ?? 30,
            items: tdoc.pids.filter((pid: number) => allowed.includes(pid)).map((pid: number) => {
                const d: any = docs.find((x: any) => x.pid === pid);
                return {
                    pid, title: titles[pid] || `#${pid}`,
                    status: d?.status || 'missing', rubric: d?.rubric || null,
                    lastError: d?.lastError || null,
                };
            }),
        };
    }
}

export class ContestReviewConfirmHandler extends Handler {
    @param('tid', Types.ObjectId)
    async post(domainId: string, tid: ObjectId) {
        const { tdoc } = await reviewContext(domainId, tid, this.user);
        const items = this.request.body?.items;
        if (!Array.isArray(items) || !items.length) throw new ValidationError('items', null, '请选择要处理的答卷');
        const results = await aiReview.confirmItems(tdoc, this.user, items);
        this.response.body = { results, summary: await aiReview.getSummary(tdoc) };
    }
}

export class ContestReviewRetryHandler extends Handler {
    @param('tid', Types.ObjectId)
    async post(domainId: string, tid: ObjectId) {
        const { tdoc, allowed } = await reviewContext(domainId, tid, this.user);
        const ids = Array.isArray(this.request.body?.ids) ? this.request.body.ids.map(String) : [];
        const count = await aiReview.retryFailed(tdoc, ids, !!this.request.body?.allFailed, allowed);
        this.response.body = { count, summary: await aiReview.getSummary(tdoc) };
    }
}

export class ContestReviewAssigneesHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const tdoc: any = await contest.get(domainId, tid);
        if (!await aiReview.canManageAssignees(this.user, tdoc)) throw new ForbiddenError();
        const assignees = await aiReview.listAssignees(domainId, tid);
        this.response.body = {
            assignees: assignees.map((a: any) => ({ uid: a.uid, pids: a.pids, assignedBy: a.assignedBy, assignedAt: a.assignedAt })),
            pids: tdoc.pids,
        };
    }

    @param('tid', Types.ObjectId)
    async post(domainId: string, tid: ObjectId) {
        const tdoc: any = await contest.get(domainId, tid);
        if (!await aiReview.canManageAssignees(this.user, tdoc)) throw new ForbiddenError();
        const body: any = this.request.body || {};
        const uid = Number(body.uid);
        if (!Number.isSafeInteger(uid) || uid <= 0) throw new ValidationError('uid', null, '教师 UID 无效');
        if (body.action === 'remove') {
            await aiReview.collAssignee.deleteOne({ domainId, tid, uid });
            await aiReview.logAuditFor(tdoc, uid, 0, 'assignee_removed', null, null, this.user._id);
            this.response.body = { ok: true };
            return;
        }
        let pids: number[] = Array.isArray(body.pids) ? body.pids.map(Number) : String(body.pids || '').split(/[，,\s]+/).filter(Boolean).map(Number);
        pids = Array.from(new Set(pids));
        if (!pids.length || pids.some((p) => !tdoc.pids.includes(p))) throw new ValidationError('pids', null, '请选择本场内有效的题号');
        const target: any = await user.getById(domainId, uid);
        if (!target) throw new ValidationError('uid', null, '找不到该教师账号');
        if (!aiReview.isTeacherPortal(target)) throw new ValidationError('uid', null, '只能指定本域的教师账号作为阅卷老师');
        const membership = await domain.collUser.findOne({ domainId, uid, join: true });
        if (!membership) throw new ValidationError('uid', null, '该教师尚未加入当前域');
        await aiReview.collAssignee.updateOne({ domainId, tid, uid }, {
            $set: { pids, assignedBy: this.user._id, assignedAt: new Date() },
        }, { upsert: true });
        await aiReview.logAuditFor(tdoc, uid, 0, 'assignee_set', null, { pids }, this.user._id);
        this.response.body = { ok: true };
    }
}

export class ContestReviewAuditHandler extends Handler {
    @param('tid', Types.ObjectId)
    async get(domainId: string, tid: ObjectId) {
        const tdoc: any = await contest.get(domainId, tid);
        if (!await aiReview.canExportGrades(this.user, tdoc)) throw new ForbiddenError();
        const docs = await aiReview.collAudit.find({ domainId, tid }).sort({ at: -1 }).limit(5000).toArray();
        if (this.args.format === 'csv') {
            const rows = [
                ['时间', '操作人', '动作', '考生UID', '题号', '旧值', '新值', '版本'],
                ...docs.map((d: any) => [
                    d.at ? new Date(d.at).toISOString() : '', d.operator, d.action, d.uid, d.pid || '',
                    JSON.stringify(d.before ?? ''), JSON.stringify(d.after ?? ''), d.versionKey || '',
                ]),
            ];
            this.binary(toCSV(rows), `${tdoc.title}-改分记录.csv`);
            return;
        }
        this.response.body = { items: docs.map((d: any) => ({ ...d, _id: String(d._id), tid: String(d.tid) })) };
    }
}

export class ReviewTasksHandler extends Handler {
    async get(domainId: string) {
        if (!aiReview.canEnterReview(this.user)) throw new ForbiddenError();
        const owned = await contest.getMulti(domainId, { owner: this.user._id }).toArray();
        const assigned = await aiReview.collAssignee.find({ domainId, uid: this.user._id }).toArray();
        const tids = new Set<string>();
        const list: any[] = [];
        for (const t of owned) if (t.aiReview?.enabled) { tids.add(String(t.docId)); }
        for (const a of assigned) tids.add(String(a.tid));
        for (const ts of tids) {
            let tdoc: any;
            try { tdoc = await contest.get(domainId, ts as any); } catch { continue; }
            if (!tdoc.aiReview?.enabled) continue;
            list.push({ tid: String(tdoc.docId), title: tdoc.title, endAt: tdoc.endAt, summary: await aiReview.getSummary(tdoc) });
        }
        this.response.template = 'contest_review_tasks.html';
        this.response.body = { list, page_name: 'contest_review_tasks' };
    }
}

export async function apply(ctx: Context) {
    ctx.Route('contest_review', '/contest/:tid/review', ContestReviewHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_list', '/contest/:tid/review/list', ContestReviewListHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_item', '/contest/:tid/review/item/:reviewId', ContestReviewItemHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_rubric', '/contest/:tid/review/rubric', ContestReviewRubricHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_confirm', '/contest/:tid/review/confirm', ContestReviewConfirmHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_retry', '/contest/:tid/review/retry', ContestReviewRetryHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_assignees', '/contest/:tid/review/assignees', ContestReviewAssigneesHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('contest_review_audit', '/contest/:tid/review/audit', ContestReviewAuditHandler, PERM.PERM_VIEW_CONTEST);
    ctx.Route('review_tasks', '/review', ReviewTasksHandler, PERM.PERM_VIEW_CONTEST);
}
