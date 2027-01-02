import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { TextReader, Uint8ArrayReader, Uint8ArrayWriter, ZipReader, ZipWriter } from '@zip.js/zip.js';
import {
    Context, ContestModel as contest, db, ForbiddenError, Handler, PERM, ProblemModel as problem,
    PromptTemplateModel as promptTemplates, ValidationError,
} from 'hydrooj';
import { AuthoringExtension, band, Choice, levels, requireInput, Slot } from 'hydrooj/authoring';
import type { ModelService } from 'goodoj-ai-core';
import { adopt, checks, keyOf, readCases, references, verify } from './cases';
import {
    excerpt, paperSchema, planSchema, priorities, reviewSchema, shortlist, unpackPlan, verifyRecommendations,
} from './rules';

export const inject = ['goodojAI'];

function model(ctx: Context): ModelService {
    return ctx.get('goodojAI');
}

async function ask(handler: Handler, instructions: string, data: unknown, schema: Record<string, unknown>,
        options: { timeoutMs?: number; maxOutputTokens?: number } = {}) {
    requireInput(handler.request.body.share === true, '请确认允许发送数据到外部模型');
    await handler.limitRate('authoring_ai', 60, 10, '{{user}}');
    return model(handler.ctx).ask(instructions, data, schema, options);
}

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
        const instructions = await promptTemplates.getPromptInstructions(
            this.domain._id, this.user._id, 'authoring.review',
        );
        const analysis = await ask(this, instructions, { title, statement, summary }, reviewSchema);
        this.response.body = { ...analysis, suggestions: [...suggestions, ...analysis.suggestions] };
    }
}


const AI_GENERATE_INSTRUCTIONS = [
    '你是算法题目命题助手。根据教师给出的自然语言描述，产出一道可直接录入题库的题目草案。',
    '题面使用中文 Markdown，包含「题目描述 / 输入格式 / 输出格式 / 样例 / 数据范围」小节，样例给出具体输入与输出；题面控制在 1200 字内。',
    '严格输出这些字段：title（简洁标题）、statement（完整题面）、tags（1 至 3 个知识点）、level（基础、简单、中等、困难之一）、suggestions（命题与边界检查要点）、inputs（不超过 5 组候选边界输入，纯文本）、reference（与指定语言一致的参考程序源码，控制在 40 行内）。',
    '不要编造题目未定义的规则，输入输出协议必须自洽；reference 只是给教师核对的草稿，服务端不会执行它。',
    '不要输出 JSON 之外的内容，不要改动输出字段结构，不要给分或评价学生代码。',
].join('\n');
const AI_REFINE_INSTRUCTIONS = [
    '你是算法题目命题助手。教师已给出题面草稿，请在不改变题目核心与已有数据的前提下完善它。',
    '补全或修正「题目描述 / 输入格式 / 输出格式 / 样例 / 数据范围」小节，消除不自洽处，明确边界与复杂度量级，并给出更合适的标题、知识点标签与难度；题面控制在 1200 字内。',
    '严格输出这些字段：title、statement（完善后的完整题面）、tags（1 至 3 个知识点）、level（基础、简单、中等、困难之一）、suggestions（改动说明与仍需人工核验的要点）、inputs（不超过 5 组候选边界输入，纯文本）、reference（与指定语言一致的参考程序源码，控制在 40 行内）。',
    '补充要求只用于调整风格与侧重点，不得据此凭空新增题面未定义的规则；reference 只是给教师核对的草稿，服务端不会执行它。',
    '不要输出 JSON 之外的内容，不要改动输出字段结构，不要给分或评价学生代码。',
].join('\n');
const stringField = { type: 'string' };
const stringList = { type: 'array', items: stringField };
const AI_GENERATE_SCHEMA = {
    title: stringField, statement: stringField, tags: stringList,
    level: { type: 'string', enum: levels },
    suggestions: stringList, inputs: stringList, reference: stringField,
};

// AI output is only ever written into the teacher's form; reference code is never executed server-side.
class ProblemAiHandler extends TeacherHandler {
    async post() {
        const { action, note = '', lang = 'py', title = '', statement = '' } = this.request.body;
        requireInput(action === 'generate' || action === 'refine', '未知操作');
        requireInput(lang === 'py' || lang === 'cc', '语言无效');
        requireInput(typeof note === 'string' && note.length <= 500, '描述须在 500 字以内');
        requireInput(action === 'refine' || note.trim(), '请先描述要生成的题目');
        requireInput(typeof title === 'string' && title.length <= 150, '标题过长');
        requireInput(typeof statement === 'string' && statement.length <= 20000, '题面过长');
        const result = await ask(this,
            action === 'generate' ? AI_GENERATE_INSTRUCTIONS : AI_REFINE_INSTRUCTIONS,
            { action, note, lang: lang === 'cc' ? 'C++17' : 'Python 3', title, statement },
            AI_GENERATE_SCHEMA, { timeoutMs: 90000, maxOutputTokens: 8000 });
        requireInput(typeof result.title === 'string' && result.title.trim() && result.title.length <= 150, '模型未给出有效标题');
        requireInput(typeof result.statement === 'string' && result.statement.trim() && result.statement.length <= 200000, '模型未给出有效题面');
        requireInput(Array.isArray(result.tags) && result.tags.length <= 8
            && result.tags.every((t) => typeof t === 'string' && t.length <= 30), '标签无效');
        requireInput(Array.isArray(result.suggestions) && result.suggestions.length <= 10
            && result.suggestions.every((t) => typeof t === 'string' && t.length <= 500), '检查要点无效');
        requireInput(Array.isArray(result.inputs) && result.inputs.length <= 5
            && result.inputs.every((x) => typeof x === 'string' && x.length <= 4000), '候选输入无效');
        requireInput(typeof result.reference === 'string' && result.reference.length <= 20000, '参考程序无效');
        this.response.body = result;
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
        this.response.body = { levels, configured: model(this.ctx).configured() };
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

async function plan(handler: Handler, bank: Choice[]) {
    const { note } = handler.request.body;
    requireInput(typeof note === 'string' && note.trim() && note.length <= 500, '请用 500 字以内描述试卷');
    const tags = [...new Set(bank.flatMap((p) => p.tags))];
    const instructions = await promptTemplates.getPromptInstructions(
        handler.domain._id, handler.user._id, 'authoring.plan',
    );
    const plan = await ask(handler, instructions, { note, levels, tags }, planSchema);
    return unpackPlan(plan, tags);
}

async function recentUsage(domainId: string, owner: number) {
    const exams = await contest.getMulti(domainId, { owner, paperId: { $exists: true }, beginAt: { $lte: new Date() } })
        .project({ paperId: 1 }).limit(20).toArray();
    const recent = new Map<number, number>();
    if (!exams.length) return recent;
    const versions = await db.collection('paper').find({ domainId, owner, _id: { $in: exams.map((e) => e.paperId) } })
        .project({ ids: 1 }).toArray();
    for (const paper of versions) {
        for (const id of paper.ids) recent.set(id, (recent.get(id) || 0) + 1);
    }
    return recent;
}

async function recommend(handler: Handler, bank: Choice[], slots: Slot[]) {
    const domainId = handler.domain._id;
    const { note = '', minutes, preferences = [], excerpts, scenario } = handler.request.body;
    requireInput(handler.request.body.share === true, '请确认允许发送数据到外部模型');
    requireInput(typeof note === 'string' && note.length <= 500, '补充要求须在 500 字以内');
    requireInput(Array.isArray(preferences) && preferences.length <= Object.keys(priorities).length
        && preferences.every((key) => typeof key === 'string' && Object.hasOwn(priorities, key)), '选题偏好无效');
    const recent = preferences.includes('fresh') ? await recentUsage(domainId, handler.user._id) : new Map<number, number>();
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
    const instructions = await promptTemplates.getPromptInstructions(
        handler.domain._id, handler.user._id, 'authoring.recommend',
    );
    const result = await ask(handler, instructions, {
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

export async function apply(ctx: Context) {
    await db.ensureIndexes(checks, { name: 'expire', key: { expires: 1 }, expireAfterSeconds: 0 });
    await db.ensureIndexes(references, { name: 'owner', key: { domainId: 1, uid: 1, problemId: 1 }, unique: true });
    ctx.Route('problem_convert', '/problem/convert', ConvertHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.Route('problem_verify_cases', '/problem/verify-cases', VerifyCasesHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.Route('problem_review', '/problem/review', ProblemReviewHandler, PERM.PERM_CREATE_PROBLEM);
    ctx.Route('problem_ai_generate', '/problem/ai-generate', ProblemAiHandler, PERM.PERM_CREATE_PROBLEM);
    const extension: AuthoringExtension = { priorities, plan, recommend, configured: () => model(ctx).configured() };
    ctx.provide('goodojAuthoring', extension);
}
