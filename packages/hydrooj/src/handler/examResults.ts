import { ObjectId } from 'mongodb';
import { Context } from '../context';
import { ForbiddenError } from '../error';
import { confirmedMark, round2 } from '../lib/aiReview';
import { loadFinalOverlay } from '../lib/finalScore';
import { requireInput } from '../lib/authoring';
import { PERM } from '../model/builtin';
import * as contest from '../model/contest';
import { answers, pending } from '../model/examAnswer';
import db from '../service/db';
import { Handler, param, Types } from '../service/server';
import { ContestDetailBaseHandler } from './contest';

interface Grade {
    domainId: string;
    tid: ObjectId;
    uid: number;
    title: string;
    publishedAt: Date;
    by: number;
    marks: number[];
    total: number;
    score: number;
}
declare module '../service/db' {
    interface Collections {
        'exam.grade': Grade;
    }
}
const grades = db.collection('exam.grade');

class ReleaseHandler extends ContestDetailBaseHandler {
    @param('tid', Types.ObjectId)
    async post(domainId: string, tid: ObjectId) {
        const t = this.tdoc;
        if (!t?.paperId || !(this.user.own(t) || this.user.hasPerm(PERM.PERM_EDIT_DOMAIN))) throw new ForbiddenError();
        requireInput(contest.isDone(t), '请在考试截止后操作');
        const { action } = this.request.body;
        if (action === 'retry') {
            await answers.updateMany({ domainId, tid, state: 'failed' }, {
                $set: { state: 'draft', attempts: 0, due: new Date() },
            });
        } else if (action === 'withdraw') {
            await contest.edit(domainId, tid, { publishedAt: null });
        } else {
            requireInput(action === 'release' && this.request.body.confirmed === true, '请确认复核结果');
            const open = await pending(t);
            requireInput(!open.drafts && !open.judging, '存在未交卷、正在判题或异常记录，请稍后再试');
            await contest.recalcStatus(domainId, tid);
            const participants = await contest.getMultiStatus(domainId, { docId: tid, attend: 1 }).toArray();
            const overlay = t.aiReview?.enabled ? await loadFinalOverlay(domainId, tid) : {};
            const publishedAt = new Date();
            const rows = participants.map((s) => {
                let adjustment = 0;
                const marks = t.pids.map((pid) => {
                    const reviewed = confirmedMark(s, pid, overlay);
                    if (reviewed) {
                        adjustment += reviewed.adjustment;
                        return reviewed.finalPoints;
                    }
                    return (s.detail?.[pid]?.score || 0) * (t.score?.[pid] || 100) / 100;
                });
                return {
                    domainId, tid, uid: s.uid, title: t.title, publishedAt, by: this.user._id,
                    marks, total: t.pids.reduce((v, pid) => v + (t.score?.[pid] || 100), 0),
                    score: t.aiReview?.enabled ? round2((s.score || 0) + round2(adjustment)) : marks.reduce((v, n) => v + n, 0),
                };
            });
            requireInput(rows.length, '无已参加考试的考生');
            await grades.insertMany(rows);
            await contest.edit(domainId, tid, { publishedAt });
        }
        this.response.body = { success: true };
    }
}

class MyGradesHandler extends Handler {
    async get() {
        const domainId = this.domain._id;
        const results = await grades.aggregate([
            { $match: { domainId, uid: this.user._id } },
            { $sort: { publishedAt: -1 } },
            { $lookup: {
                from: db.collection('document').collectionName, localField: 'tid', foreignField: 'docId', as: 'exam',
                pipeline: [{ $match: { domainId, docType: 30 } }, { $project: { publishedAt: 1 } }],
            } },
            { $match: { $expr: { $eq: ['$publishedAt', { $first: '$exam.publishedAt' }] } } },
            { $project: { title: 1, publishedAt: 1, score: 1, total: 1, marks: 1, tid: 1 } },
        ]).toArray();
        this.response.template = 'my_grades.html';
        this.response.body = { results };
    }
}

export async function apply(ctx: Context) {
    await db.ensureIndexes(grades, { name: 'byStudent', key: { domainId: 1, uid: 1, publishedAt: -1 } });
    ctx.Route('exam_release', '/contest/:tid/release', ReleaseHandler, PERM.PERM_VIEW_CONTEST_SCOREBOARD);
    ctx.Route('my_grades', '/my-grades', MyGradesHandler, PERM.PERM_VIEW_CONTEST);
}
