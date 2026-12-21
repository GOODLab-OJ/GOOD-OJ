import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { shuffle } from 'lodash';
import { ObjectId } from 'mongodb';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';
import { Context } from '../context';
import { ForbiddenError, ValidationError } from '../error';
import {
    aiConfig, ask, assemble, band, Choice, excerpt, levels, paperSchema, planSchema, priorities, requireInput, reviewSchema,
    shortlist, Slot, unpackPlan, validateSlots, verifyRecommendations,
} from '../lib/authoring';
import { normalizeAiReviewSettings } from '../lib/aiReview';
import { syncReviewSchedule } from '../model/aiReview';
import { adopt, checks, keyOf, readCases, references, verify } from '../model/authorCases';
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

    async editable(pid: number) {
        requireInput(Number.isSafeInteger(pid) && pid > 0, '题号无效');
        const p = await problem.get(this.domain._id, pid, problem.PROJECTION_PUBLIC, true);
        if (!p || (!this.user.own(p, PERM.PERM_EDIT_PROBLEM_SELF) && !this.user.hasPerm(PERM.PERM_EDIT_PROBLEM))) {
            throw new ForbiddenError();
        }
        requireInput(!p.reference && !p.examSnapshot, '不能改动引用题');
        return p;
    }

    async ai(instructions: string, data: unknown, schema: Record<string, unknown>) {
        requireInput(this.request.body.share === true, '请确认允许发送数据到外部模型');
        await this.limitRate('authoring_ai', 60, 10, '{{user}}');
        return await ask(instructions, data, schema);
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

    async recentUsage(domainId: string) {
        const owner = this.user._id;
        const exams = await contest.getMulti(domainId, { owner, paperId: { $exists: true }, beginAt: { $lte: new Date() } })
            .project({ paperId: 1 }).limit(20).toArray();
        const recent = new Map<number, number>();
        if (!exams.length) return recent;
        const versions = await papers.find({ domainId, owner, _id: { $in: exams.map((e) => e.paperId) } })
            .project({ ids: 1 }).toArray();
        for (const paper of versions) {
            for (const id of paper.ids) recent.set(id, (recent.get(id) || 0) + 1);
        }
        return recent;
    }

    async recommend(domainId: string, bank: Choice[], slots: Slot[]) {
        const { note = '', minutes, preferences = [], excerpts, scenario } = this.request.body;
        requireInput(this.request.body.share === true, '请确认允许发送数据到外部模型');
        requireInput(typeof note === 'string' && note.length <= 500, '补充要求须在 500 字以内');
        requireInput(Array.isArray(preferences) && preferences.length <= Object.keys(priorities).length
            && preferences.every((key) => typeof key === 'string' && Object.hasOwn(priorities, key)), '选题偏好无效');
        const recent = preferences.includes('fresh') ? await this.recentUsage(domainId) : new Map<number, number>();
        const { candidates, conditions } = shortlist(bank, slots, recent);
        const snippets = new Map<number, string>();
        if (excerpts === true) {
            const texts = await db.collection('problem.statement').find({
                domainId, docId: { $in: candidates.map((p) => p.id) }, file: { $exists: false },
            }).project({ docId: 1, content: 1, lang: 1 }).sort({ _id: 1 }).toArray();
            for (const text of texts) {
                if (!text.content || (snippets.has(text.docId) && !text.lang?.startsWith('zh'))) continue;
                const snippet = excerpt(text.content);
                if (snippet) snippets.set(text.docId, snippet);
            }
        }
        const result = await this.ai(
            '请为整卷挑选编程题。按 conditions 的顺序逐题返回 picks，只能从该题的 allowedIds 中选一个 id，全卷不能重复。'
            + 'locked 非零时必须保留该题。硬约束优先于偏好与 note，不能改变题序、难度、知识点或分值。'
            + '综合比较不同组合。按偏好考虑能力覆盖、核心解法差异、梯度和用时。历史使用情况由本地处理，禁止推测或提及。引用题目请用标题，不要将数据库 id 当作题序。'
            + '逐题给出简短的选题理由 reason、预期核心算法 algorithm、时间复杂度 complexity 和目标考生预计独立读题编码调试的分钟数 minutes。'
            + '实事求是估时，不要凑满时长。材料不足时注明推测或待核实。总 reason 只简述选题取舍，不要汇总数字，similarity 仅比较最终 picks 中入选题目的解法差异或相似风险，不得提及未选题目。'
            + '只解释教学依据，不提供源代码。每项限一句话。',
            {
                scenario: scenario === 'course' ? '课程考试' : '复试机试', minutes, note, conditions,
                preferences: preferences.filter((key) => key !== 'fresh').map((key) => priorities[key]),
                bank: candidates.map(({ id, level, tags, title }) => ({
                    id, level: levels[level], title, tags, excerpt: snippets.get(id),
                })),
            }, paperSchema);
        const report = verifyRecommendations(result, conditions);
        // An occasional comparison with an unselected alternative is not evidence of overlap on this paper.
        const outside = candidates.filter((p) => !report.ids.includes(p.id) && p.title.length >= 3);
        if (outside.some((p) => report.similarity.includes(p.title))) {
            report.similarity = '模型比较中含有卷外题目，已略去。请结合重复标签和逐题预期解法复核。';
        }
        return {
            ...report, mode: 'ai', candidateCount: candidates.length, excerptCount: snippets.size,
            picks: report.picks.map((p, i) => ({
                ...p, locked: !!slots[i].locked, hasExcerpt: snippets.has(p.id),
                recentUses: preferences.includes('fresh') ? recent.get(p.id) || 0 : undefined,
            })),
        };
    }

    async get() {
        this.response.template = 'paper_main.html';
        this.response.body = {
            bank: await this.bank(this.domain._id), levels, priorities, configured: !!aiConfig().key,
            groups: (await user.listGroup(this.domain._id)).map((g) => g.name),
        };
    }

    async post() {
        const domainId = this.domain._id;
        const { action, slots, total, title, minutes, start, audience, ids, note, scenario } = this.request.body;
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
            requireInput(typeof note === 'string' && note.trim() && note.length <= 500, '请用 500 字以内描述试卷');
            const tags = [...new Set((await this.bank(domainId)).flatMap((p) => p.tags))];
            const plan = await this.ai('把描述转换为试卷表单。minutes 默认90。bands 按题返回难度数组下标 0 至 3。scores 逐题分值数组，默认总分100。tags 每题一个现有标签，未指定知识点或不限时必须填空字符串，不能自行推断标签。三个数组均与题数相等。',
                { note, levels, tags }, planSchema);
            this.response.body = unpackPlan(plan, tags);
            return;
        }
        validateSlots(slots, total);
        const bank = shuffle(await this.bank(domainId));
        if (action === 'generate') {
            const { mode, share } = this.request.body;
            requireInput(Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440, '考试时长须为 1 至 1440 分钟');
            requireInput(['ai', 'random'].includes(mode) || mode === undefined, '请选择组卷模式');
            if (mode === 'ai' || (mode === undefined && share === true)) {
                this.response.body = await this.recommend(domainId, bank, slots);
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

class ProblemReviewHandler extends TeacherHandler {
    async post() {
        const { title, statement } = this.request.body;
        requireInput(typeof statement === 'string' && statement.trim(), '请提供题面文本');
        const pid = this.request.body.problemId;
        const summary = pid ? (await readCases(await this.editable(pid))).summary : null;
        const suggestions = [];
        if (pid) suggestions.push(summary ? '已有 ' + summary.count + ' 组，重复 ' + summary.duplicates
            + ' 组，输入长度 ' + summary.shortest + '～' + summary.longest + ' 字符。'
            : '自定义配置或数据规模超出自动分析范围，请人工核验。');
        const aliases = { 输入: /输入|\binput\b/i, 输出: /输出|\boutput\b/i, 范围: /范围|约束|constraints?|range/i, 样例: /样例|示例|sample|example/i };
        for (const [keyword, pattern] of Object.entries(aliases)) {
            if (keyword === '范围' && /[≤≥]|[<>]=|\d+\s*至\s*\d+/.test(statement)) continue;
            if (!pattern.test(statement)) suggestions.push(`请检查是否缺少「${keyword}」说明`);
        }
        if (!this.request.body.share) {
            this.response.body = { suggestions: suggestions.length ? suggestions : ['已找到输入、输出、范围和样例。请再核对边界及预期输出。'] };
            return;
        }
        const analysis = await this.ai(
            '审查编程题。保留原题限制、输入输出协议与样例，转换为中文 Markdown 题面。缺失信息不要猜，列入 suggestions。给出 title、level、tags、statement 和最多 5 个合法边界测试输入 inputs。禁止 HTML 或外部链接。参考现有用例摘要分析缺失覆盖，在建议中说明预期算法、复杂度与学生预计解题分钟数。用例摘要仅为统计，缺少细节时不要断言缺失。包含边界以外的典型值和易错输入，共给出五组不同输入。',
            { title, statement, summary }, reviewSchema);
        this.response.body = { ...analysis, suggestions: [...suggestions, ...analysis.suggestions] };
    }
}

// Only run reference code explicitly supplied by the teacher, never code from a ZIP or an AI response.
class VerifyCasesHandler extends TeacherHandler {
    async post() {
        this.checkPerm(PERM.PERM_SUBMIT_PROBLEM);
        const { code, inputs, lang = 'py', action, problemId, ticket } = this.request.body;
        const p = problemId ? await this.editable(problemId) : null;
        const uid = this.user._id;
        if (action === 'load') {
            requireInput(p, '请先保存题目');
            const ref = await references.findOne(keyOf(p, uid));
            this.response.body = { code: ref?.code || '', lang: ref?.lang || 'py' };
            return;
        }
        if (action === 'adopt') {
            requireInput(p && this.request.body.confirmed === true && typeof ticket === 'string', '请确认采用');
            this.response.body = { count: await adopt(p, uid, ticket) };
            return;
        }
        requireInput(['cc', 'py'].includes(lang) && typeof code === 'string' && code.trim() && code.length <= 20000,
            '请输入 Python 3 或 C++17 参考程序（最多 20000 字符）');
        if (action === 'save') {
            requireInput(p, '请先保存题目');
            await references.updateOne(keyOf(p, uid), { $set: { lang, code, updated: new Date() } }, { upsert: true });
            this.response.body = { saved: true };
            return;
        }
        await this.limitRate('authoring_verify', 60, 5, '{{user}}');
        requireInput(Array.isArray(inputs) && inputs.length >= 1 && inputs.length <= 5
            && inputs.every((x) => typeof x === 'string' && x.length <= 4000), '每次 1 至 5 组，每组最多 4000 字符');
        const result = await verify(code, lang, inputs, p);
        const zip = new ZipWriter(new Uint8ArrayWriter());
        for (const [i, input] of result.inputs.entries()) {
            await zip.add('candidate' + (i + 1) + '.in', new TextReader(input));
            await zip.add('candidate' + (i + 1) + '.out', new TextReader(result.outputs[i]));
        }
        const id = result.eligible && (await checks.insertOne({
            ...keyOf(p, uid), ...result, expires: new Date(Date.now() + 900000), updated: new Date(),
        })).insertedId;
        this.response.body = { inputs: result.inputs, outputs: result.outputs, checked: result.checked, ticket: id,
            zip: Buffer.from(await zip.close()).toString('base64') };
    }
}

// Process only data files. Never unpack paths or execute programs from an uploaded archive.
async function readPackage(path: string, folder: string) {
    const limit = 8 * 1024 * 1024;
    requireInput((await stat(path)).size <= limit, '压缩包上限 8 MB');
    const reader = new ZipReader(new Uint8ArrayReader(await readFile(path)));
    try {
        const entries = await reader.getEntries();
        requireInput(entries.length <= 1000, '压缩包文件过多');
        const pairs = new Map<string, { input?: string; output?: string }>();
        let statement = '';
        let bytes = 0;
        for (const entry of entries) {
            const name = entry.filename;
            if (!('getData' in entry) || name.includes('__MACOSX/') || (folder && !name.startsWith(folder + '/'))) continue;
            const match = name.match(/^(.+)\.(in|out|ans)$/i);
            const isText = /(^|\/)(problem|task|statement|description)\.(md|txt)$/i.test(name);
            if (!match && !isText) continue;
            bytes += entry.uncompressedSize;
            requireInput(bytes <= limit && entry.uncompressedSize <= 2 * 1024 * 1024, '解压数据过大，请按单题上传');
            const raw = await entry.getData(new Uint8ArrayWriter(), { checkSignature: true });
            const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
            if (isText) {
                requireInput(!statement, '检测到多个题面，请指定单题目录');
                statement = text;
            } else {
                const pair = pairs.get(match[1]) || {};
                const key = match[2].toLowerCase() === 'in' ? 'input' : 'output';
                requireInput(pair[key] === undefined, '存在重复数据文件');
                pair[key] = text;
                pairs.set(match[1], pair);
            }
        }
        const cases = Array.from(pairs, ([name, pair]) => ({ name, ...pair }));
        const dirs = new Set(cases.map((c) => c.name.slice(0, c.name.lastIndexOf('/') + 1)));
        requireInput(dirs.size <= 1, '检测到多个测试数据目录，请指定单题数据所在目录');
        requireInput(cases.length <= 48, '单题最多转换 48 对输入输出');
        return { statement, cases };
    } catch (e) {
        if (e instanceof ValidationError) throw e;
        throw new ValidationError('file', null, '无法读取压缩包，请使用未加密的 ZIP 和 UTF-8 文本');
    } finally {
        await reader.close();
    }
}

class ConvertHandler extends TeacherHandler {
    async get() {
        this.response.template = 'problem_convert.html';
        this.response.body = { levels, configured: !!aiConfig().key };
    }

    async post() {
        const { action, folder, title, statement, difficulty, tags } = this.request.body;
        const file = this.request.files?.file;
        const parsed = file ? await readPackage(file.filepath, String(folder || '').replace(/\/+$/, '')) : null;
        if (action === 'inspect') {
            requireInput(parsed, '请选择 ZIP 文件');
            this.response.body = { statement: parsed.statement, cases: parsed.cases.map((c) => ({
                name: c.name, complete: c.input !== undefined && c.output !== undefined,
            })) };
            return;
        }
        const cases = parsed?.cases || [{ input: '2 3\n', output: '5\n' }, { input: '0 0\n', output: '0\n' }];
        requireInput(action === 'template' || (['convert', 'import'].includes(action) && parsed
            && typeof title === 'string' && title.trim() && title.length <= 150
            && typeof statement === 'string' && statement.trim() && statement.length <= 200000
            && band(+difficulty) >= 0), '请补齐题面、标题和难度');
        requireInput(cases.length && cases.every((c) => c.input !== undefined && c.output !== undefined), '需完整输入和答案文件');
        const zip = new ZipWriter(new Uint8ArrayWriter());
        const add = (name: string, data: string) => zip.add(name, new TextReader(data));
        const sample = action === 'template';
        await add('problem.yaml', JSON.stringify({
            title: sample ? '两数相加' : title, hidden: true, difficulty: sample ? 1 : +difficulty,
            tag: sample ? ['数学'] : String(tags || '').split(/[,，]/).map((s) => s.trim()).filter(Boolean),
        }));
        await add('problem.md', sample ? '## 题目描述\n求两数之和。\n## 输入格式\n两个 0 至 100 的整数。\n## 输出格式\n输出和。\n## 样例\n输入 2 3，输出 5。' : statement);
        await add('testdata/config.yaml', 'time: 2s\nmemory: 256m\n');
        for (const [i, c] of cases.entries()) {
            await add(`testdata/${i + 1}.in`, c.input);
            await add(`testdata/${i + 1}.out`, c.output);
        }
        const buffer = await zip.close();
        if (action === 'import') {
            requireInput(this.request.body.confirmed === 'yes', '请先核对题面和测试数据');
            const dir = await mkdtemp(join(tmpdir(), 'oj-convert-'));
            try {
                const archive = join(dir, 'problem.zip');
                await writeFile(archive, buffer);
                const [pid] = await problem.import(this.domain._id, archive, { operator: this.user._id, hidden: true });
                requireInput(pid, '导入未完成，请核对题库和文件限制后再试');
                this.response.body = { pid, url: this.url('problem_detail', { pid }) };
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        } else this.response.body = { zip: Buffer.from(buffer).toString('base64') };
    }
}

export async function apply(ctx: Context) {
    await startAnswers(ctx);
    await db.ensureIndexes(papers, { name: 'version', key: { series: 1, version: 1 }, unique: true },
        { name: 'byOwner', key: { domainId: 1, owner: 1, updated: -1 } });
    await db.ensureIndexes(checks, { name: 'expire', key: { expires: 1 }, expireAfterSeconds: 0 });
    await db.ensureIndexes(references, { name: 'owner', key: { domainId: 1, uid: 1, problemId: 1 }, unique: true });
    ctx.Route('paper_main', '/paper', PaperHandler, PERM.PERM_CREATE_CONTEST);
    ctx.Route('problem_convert', '/problem/convert', ConvertHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.Route('problem_verify_cases', '/problem/verify-cases', VerifyCasesHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.Route('problem_review', '/problem/review', ProblemReviewHandler, PERM.PERM_CREATE_PROBLEM);
}
