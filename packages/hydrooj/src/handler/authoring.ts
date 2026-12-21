import { shuffle } from 'lodash';
import { ObjectId } from 'mongodb';
import { Context } from '../context';
import { ForbiddenError } from '../error';
import { assemble, AuthoringExtension, band, Choice, levels, requireInput, Slot, validateSlots } from '../lib/authoring';
import { normalizeAiReviewSettings } from '../lib/aiReview';
import { syncReviewSchedule } from '../model/aiReview';
import db from '../service/db';
import { PERM } from '../model/builtin';
import * as contest from '../model/contest';
import domain from '../model/domain';
import { startAnswers } from '../model/examAnswer';
import { papers, publishWithCopies, savePaper } from '../model/paper';
import problem from '../model/problem';
import user from '../model/user';
import { Handler } from '../service/server';

class TeacherHandler extends Handler {
    async prepare() {
        if (this.user.portal !== 'teacher') throw new ForbiddenError();
        if (this.request.method.toLowerCase() === 'post') {
            await this.limitRate('authoring', 60, 40, '{{user}}');
        }
    }
}

class PaperHandler extends TeacherHandler {
    async bank(domainId: string) {
        const filter = this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN)
            ? {} : { $or: [{ owner: this.user._id }, { maintainer: this.user._id }] };
        const docs = await problem.getMulti(domainId, { ...filter, hidden: true, examSnapshot: { $exists: false }, reference: { $exists: false }, difficulty: { $gte: 1, $lte: 10 } })
            .project({ docId: 1 }).limit(1000).toArray();
        const dict = await problem.getList(domainId, docs.map((p) => p.docId),
            this.user.hasPerm(PERM.PERM_VIEW_PROBLEM_HIDDEN) || this.user._id, false, [...problem.PROJECTION_LIST, 'config'], true);
        const bank: Choice[] = [];
        for (const p of Object.values(dict)) {
            if (!p?.hidden || !p.config || typeof p.config === 'string' || p.config.type !== 'default' || !p.config.count) continue;
            bank.push({ id: p.docId, level: band(p.difficulty), title: p.title, tags: p.tag || [], count: p.config.count });
        }
        return bank;
    }

    get extension(): AuthoringExtension | undefined {
        return this.ctx.get('goodojAuthoring');
    }

    async get() {
        this.response.template = 'paper_main.html';
        this.response.body = {
            bank: await this.bank(this.domain._id), levels, priorities: this.extension?.priorities, configured: this.extension?.configured(),
            groups: (await user.listGroup(this.domain._id)).map((g) => g.name),
        };
    }

    async post() {
        const domainId = this.domain._id;
        const { action, slots, total, title, minutes, start, audience, ids, scenario } = this.request.body;
        const { paperId } = this.request.body;
        const owner = this.user._id;
        if (action === 'list') {
            const history = await papers.find({ domainId, owner, deleted: { $ne: true } }).sort({ updated: -1 }).limit(150).toArray();
            this.response.body = { history };
            return;
        }
        if (action === 'delete') {
            requireInput(typeof paperId === 'string' && ObjectId.isValid(paperId), '无效试卷');
            const result = await papers.updateOne({ _id: new ObjectId(paperId), domainId, owner }, { $set: { deleted: true } });
            requireInput(result.modifiedCount, '试卷不存在');
            this.response.body = { deleted: true };
            return;
        }
        if (action === 'plan') {
            requireInput(this.extension, 'AI 命题插件未启用');
            this.response.body = await this.extension.plan(this, await this.bank(domainId));
            return;
        }
        validateSlots(slots, total);
        const bank = shuffle(await this.bank(domainId));
        if (action === 'generate') {
            const { mode, share } = this.request.body;
            requireInput(Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440, '考试时长须为 1 至 1440 分钟');
            requireInput(['ai', 'random'].includes(mode) || mode === undefined, '请选择组卷模式');
            if (mode === 'ai' || (mode === undefined && share === true)) {
                requireInput(this.extension, 'AI 命题插件未启用');
                this.response.body = await this.extension.recommend(this, bank, slots);
            } else {
                this.response.body = { ids: assemble(bank, slots), mode: 'random', reason: '已按条件随机选题，未调用 AI。' };
            }
            return;
        }
        requireInput(['save', 'publish'].includes(action), '未知操作');
        requireInput(typeof title === 'string' && title.trim() && title.length <= 100, '请填写考试名称');
        requireInput(Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440, '考试时长须为 1 至 1440 分钟');
        requireInput(Array.isArray(ids) && ids.length === slots.length && ids.every(Number.isSafeInteger), '请先生成试卷');
        assemble(bank, slots.map((s: Slot, i: number) => ({ ...s, locked: ids[i], exclude: undefined })));
        requireInput(ids.every((id) => id > 0), '题目无效');
        const save = () => savePaper(domainId, owner, paperId, {
            title: title.trim(), minutes, scenario: scenario === 'course' ? 'course' : 'interview', total, ids,
            titles: ids.map((id) => bank.find((p) => p.id === id).title),
            slots: slots.map((s: Slot, i: number) => ({ level: s.level, tag: s.tag, score: s.score, locked: s.locked ? ids[i] : 0 })),
        });
        if (action === 'save') {
            this.response.body = { paper: await save() };
            return;
        }
        requireInput(this.request.body.confirmed === true, '请先确认试题和考试安排');
        const assign = Array.from(new Set<string>(String(audience || '').split(/[,，\n]/).map((x) => x.trim()).filter(Boolean)));
        requireInput(assign.length && assign.length <= 500, '必须指定考生 UID 或用户组');
        const uids = assign.filter((a) => /^\d+$/.test(a)).map(Number);
        const groups = (await user.listGroup(domainId)).map((g) => g.name);
        const members = await domain.collUser.countDocuments({ domainId, join: true, uid: { $in: uids } });
        requireInput(members === uids.length && assign.every((a) => /^\d+$/.test(a) || groups.includes(a)), '存在无效的考生 UID 或用户组');
        const beginAt = start ? new Date(start) : new Date();
        requireInput(Number.isFinite(+beginAt) && +beginAt >= Date.now() - 60000, '请检查开始时间');

        const review = this.request.body.aiReview;
        const aiReview = review?.enabled === true ? normalizeAiReviewSettings({
            enabled: true, externalConsent: review.externalConsent === true, scope: review.scope,
            strictness: review.strictness, conversionPercent: review.conversionPercent,
        }, undefined, owner) : undefined;
        const score = Object.fromEntries(ids.map((id, i) => [id, slots[i].score]));
        const health = await fetch('http://127.0.0.1:5050/version', { signal: AbortSignal.timeout(3000) }).catch(() => null);
        requireInput(health?.ok, '沙箱不可用，请检查判题服务');
        const autoSubmit = this.request.body.autoSubmit !== false;
        const endPolicy = autoSubmit ? '交卷时自动提交截止前服务器已保存的最新代码。请确认保存状态，建议主动提交。'
            : '请在截止前正式提交，未提交的编辑内容不计分。';
        const content = `${scenario === 'course' ? '课程考试' : '复试机试'} · 满分 ${total} 分 · ${minutes} 分钟。各题取最高正式提交成绩。${endPolicy}\n\n`
            + ids.map((id, i) => `第 ${i + 1} 题 ${score[id]} 分`).join('，');
        const paper = await save();
        const tid = await publishWithCopies(domainId, paper, async (copies) => {
            const begin = start ? beginAt : new Date();
            const end = new Date(+begin + minutes * 60000);
            requireInput(end > new Date(), '开考时间已过，请调整时间');
            return await contest.add(domainId, title.trim(), content, owner, 'ioi', begin, end, copies, false, {
                score: Object.fromEntries(copies.map((pid, i) => [pid, slots[i].score])),
                assign, allowViewCode: false, keepScoreboardHidden: true, autoHide: false,
                ...(aiReview && { aiReview }), autoSubmit, paperId: paper._id, paperVersion: paper.version, scenario: paper.scenario,
            });
        });
        if (aiReview) await syncReviewSchedule(domainId, tid);
        this.response.body = { tid, url: this.url('contest_detail', { tid }) };
    }
}

export async function apply(ctx: Context) {
    await startAnswers(ctx);
    await db.ensureIndexes(papers, { name: 'version', key: { series: 1, version: 1 }, unique: true },
        { name: 'byOwner', key: { domainId: 1, owner: 1, updated: -1 } });
    ctx.Route('paper_main', '/paper', PaperHandler, PERM.PERM_CREATE_CONTEST);
}
