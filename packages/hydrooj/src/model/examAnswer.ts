/* eslint-disable no-await-in-loop */
import { ObjectId } from 'mongodb';
import { Context } from '../context';
import type { Tdoc } from '../interface';
import { requireInput } from '../lib/authoring';
import db from '../service/db';
import { STATUS } from './builtin';
import * as contest from './contest';
import domain from './domain';
import problem from './problem';
import record from './record';

interface Answer {
    domainId: string;
    tid: ObjectId;
    uid: number;
    pid: number;
    code: string;
    lang: string;
    revision: number;
    saved: Date;
    due: Date;
    state: 'draft' | 'processing' | 'done' | 'manual' | 'failed';
    rid: ObjectId;
    attempts: number;
}
declare module '../service/db' {
    interface Collections {
        'exam.answer': Answer;
    }
}
export const answers = db.collection('exam.answer');
export const answerKey = (t: Tdoc, uid: number, pid: number) => ({ domainId: t.domainId, tid: t.docId, uid, pid });

export async function saveAnswer(t: Tdoc, uid: number, pid: number, lang: string, code: string, revision: number) {
    const key = answerKey(t, uid, pid);
    const status = await contest.getStatus(t.domainId, t.docId, uid);
    const saved = new Date();
    requireInput(t.autoSubmit && status?.attend && status.startAt && contest.isOngoing(t, status), '考试已结束或尚未开始');
    requireInput(Number.isSafeInteger(revision) && revision >= 0, '草稿版本无效');
    let result;
    try {
        result = await answers.findOneAndUpdate({ ...key, revision, state: { $in: ['draft', 'manual'] } }, {
            $set: { code, lang, saved, state: code.trim() ? 'draft' : 'manual', due: t.endAt, attempts: 0, rid: new ObjectId() },
            $inc: { revision: 1 },
        }, { upsert: revision === 0, returnDocument: 'after' });
    } catch (e) {
        if (e.code !== 11000) throw e;
    }
    requireInput(result, '答案在另一窗口更新，请先备份本地内容再刷新');
    return { revision: result.revision, saved };
}

export async function submitted(t: Tdoc, uid: number, pid: number, code: string, lang: string, received: Date) {
    await answers.updateOne({ ...answerKey(t, uid, pid), state: 'draft',
        $or: [{ saved: { $lte: received } }, { code, lang }] }, { $set: { state: 'manual' } });
}

export async function closeAnswers(t: Tdoc, uid: number, end: Date) {
    await answers.updateMany({ domainId: t.domainId, tid: t.docId, uid, state: 'draft' }, { $set: { due: end } });
}

async function processAnswer(a: Answer & { _id: ObjectId }) {
    const { domainId, tid, uid, pid, rid, code, lang } = a;
    const t = await contest.get(domainId, tid);
    const status = await contest.getStatus(domainId, tid, uid);
    const deadline = Math.min(+t.endAt, +(status?.endAt || t.endAt));
    requireInput(t.autoSubmit && t.pids.includes(pid) && status?.attend && +a.saved <= deadline, '超出交卷范围');
    if (!contest.isDone(t, status)) {
        await answers.updateOne({ _id: a._id }, { $set: { state: 'draft', due: t.endAt } });
        return;
    }
    // Persisted rid is unique across retries, even when the worker restarts after insertion.
    const existing = await record.get(domainId, rid);
    if (!existing) {
        const prior = await record.coll.findOne({ domainId, contest: tid, uid, pid, code, lang,
            status: { $nin: [STATUS.STATUS_SYSTEM_ERROR, STATUS.STATUS_CANCELED] } }, { projection: { _id: 1 } });
        if (!prior) {
            await record.add(domainId, pid, uid, lang, code, false, { contest: tid, type: 'judge', submissionId: rid });
            await Promise.all([problem.inc(domainId, pid, 'nSubmit', 1), domain.incUserInDomain(domainId, uid, 'nSubmit')]);
        } else {
            await answers.updateOne({ _id: a._id }, { $set: { state: 'done', rid: prior._id } });
            return;
        }
    }
    if (!existing || existing.status === STATUS.STATUS_WAITING) {
        await contest.updateStatus(domainId, tid, uid, rid, pid);
        await record.judge(domainId, rid, 50, { detail: false }, { type: 'judge' });
    }
    await answers.updateOne({ _id: a._id }, { $set: { state: 'done' } });
}

let busy = false;
async function tick() {
    if (busy) return;
    busy = true;
    try {
        for (let i = 0; i < 80; i++) {
            const a = await answers.findOneAndUpdate({
                state: { $in: ['draft', 'processing'] }, due: { $lte: new Date(Date.now() - 1200) },
            }, { $set: { state: 'processing', due: new Date(Date.now() + 60000) }, $inc: { attempts: 1 } },
            { returnDocument: 'after', sort: { due: 1 } });
            if (!a) break;
            try {
                await processAnswer(a);
            } catch (e) {
                console.error('exam.answer', a._id, e.name);
                await answers.updateOne({ _id: a._id, state: 'processing' }, {
                    $set: { state: a.attempts >= 5 ? 'failed' : 'draft', due: new Date(Date.now() + 5000) },
                });
            }
        }
    } finally {
        busy = false;
    }
}

export async function startAnswers(ctx: Context) {
    await db.ensureIndexes(answers,
        { name: 'answer', key: { domainId: 1, tid: 1, uid: 1, pid: 1 }, unique: true },
        { name: 'pending', key: { state: 1, due: 1 } });
    ctx.interval(() => tick().catch((e) => console.error('exam.answer worker', e.name)), 2000);
}

export async function pending(t: Tdoc) {
    const filter = { domainId: t.domainId, tid: t.docId };
    const drafts = await answers.countDocuments({ ...filter, state: { $in: ['draft', 'processing', 'failed'] } });
    const failed = await answers.countDocuments({ ...filter, state: 'failed' });
    const judging = await record.coll.countDocuments({ domainId: t.domainId, contest: t.docId,
        status: { $in: [STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING,
            STATUS.STATUS_JUDGING, STATUS.STATUS_SYSTEM_ERROR] } });
    return { drafts, failed, judging };
}
