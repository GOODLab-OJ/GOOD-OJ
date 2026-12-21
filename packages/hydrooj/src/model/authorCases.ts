/* eslint-disable no-await-in-loop */
import { createHash } from 'crypto';
import { load } from 'js-yaml';
import { ObjectId } from 'mongodb';
import { readSubtasksFromFiles } from '@hydrooj/common';
import { streamToBuffer } from '@hydrooj/utils/lib/utils';
import { requireInput } from '../lib/authoring';
import db from '../service/db';
import * as contest from './contest';
import problem, { ProblemDoc } from './problem';
import storage from './storage';
import system from './system';

interface Reference {
    domainId: string;
    uid: number;
    problemId: ObjectId;
    lang: string;
    code: string;
    updated: Date;
}
interface Verification extends Omit<Reference, 'code' | 'lang'> {
    stamp: string;
    inputs: string[];
    outputs: string[];
    expires: Date;
}
declare module '../service/db' {
    interface Collections {
        'problem.reference': Reference;
        'problem.verification': Verification;
    }
}
export const references = db.collection('problem.reference');
export const checks = db.collection('problem.verification');
export const keyOf = (p: ProblemDoc, uid: number) => ({ problemId: p._id, domainId: p.domainId, uid });
const stamp = (p: ProblemDoc) => createHash('sha256').update(JSON.stringify([p._id, p.data, p.config, p.content])).digest('hex');
const normalized = (s: string) => s.replace(/\r\n/g, '\n').trimEnd();
const root = 'http://127.0.0.1:5050';

export async function readCases(p: ProblemDoc) {
    const names = p.data.map((f) => f.name);
    const config: any = load(String(p.config || '{}')) || {};
    const files = readSubtasksFromFiles(names, config).flatMap((t) => t.cases || []);
    const simple = !p.reference && !config.subtasks && !config.cases && !config.redirect && !config.filename
        && !config.checker && !config.noOutputFile && (!config.type || config.type === 'default')
        && names.every((n) => /^(?:\d+\.(in|out|ans)|config\.ya?ml)$/.test(n))
        && files.length * 2 === names.filter((n) => !n.startsWith('config.')).length;
    const bytes = p.data.reduce((v, f) => v + f.size, 0);
    const pairs = [];
    if (simple && bytes <= 8 * 1024 * 1024 && files.length <= 48) {
        const read = async (n: string) => (await streamToBuffer(await storage.get(
            'problem/' + p.domainId + '/' + p.docId + '/testdata/' + n,
        ))).toString();
        for (const f of files) pairs.push({ input: await read(f.input), output: await read(f.output), name: f.input });
    }
    const eligible = simple && files.length === pairs.length;
    const inputs: string[] = pairs.map((c) => normalized(c.input));
    const lengths = inputs.map((s) => s.length);
    const summary = eligible ? {
        count: inputs.length, duplicates: inputs.length - new Set(inputs).size,
        shortest: lengths.length ? Math.min(...lengths) : 0, longest: Math.max(...lengths, 0),
        hasZeroInput: inputs.includes('0'), hasNegativeInteger: inputs.some((s) => /(^|\s)-\d+/.test(s)),
    } : null;
    return { pairs, summary, eligible, bytes };
}

async function execute(cmd: object, timeout = 5000) {
    const result = await fetch(root + '/run', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ cmd: [cmd] }), signal: AbortSignal.timeout(timeout),
    }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const run = result?.[0];
    requireInput(run, '沙箱不可用，请检查服务');
    return run;
}

export async function verify(code: string, lang: string, inputs: string[], p?: ProblemDoc) {
    const existing = p ? await readCases(p) : null;
    const seen = new Set(existing?.pairs.map((c) => normalized(c.input)));
    const fresh = inputs.filter((input) => {
        const v = normalized(input);
        if (seen.has(v)) return false;
        seen.add(v);
        return true;
    });
    requireInput(fresh.length, '输入均已存在，请补充其他测试点');
    const env = ['PATH=/usr/bin:/bin', 'LANG=C.UTF-8'];
    const files = [{ content: '' }, { name: 'stdout', max: 1048576 }, { name: 'stderr', max: 2048 }];
    let fileId: string;
    const outputs: string[] = [];
    try {
        if (lang === 'cc') {
            const result = await execute({
                args: ['/usr/bin/g++', '-std=c++17', '-O2', 'ref.cpp', '-o', 'ref'], env, files,
                copyIn: { 'ref.cpp': { content: code } }, copyOutCached: ['ref'],
                cpuLimit: 10000000000, clockLimit: 15000000000, memoryLimit: 536870912, procLimit: 32,
            }, 18000);
            fileId = result.fileIds?.ref;
            requireInput(result.status === 'Accepted' && fileId, '编译失败 ' + (result.files?.stderr || result.status));
        }
        const run = async (input: string, name: string) => {
            const result = await execute({
                args: fileId ? ['./ref'] : ['/usr/bin/python3', '-I', '-B', 'reference.py'],
                env, copyIn: fileId ? { ref: { fileId } } : { 'reference.py': { content: code } },
                files: [{ content: input }, ...files.slice(1)],
                cpuLimit: 1000000000, clockLimit: 2000000000, memoryLimit: 134217728, procLimit: 4,
            });
            requireInput(result.status === 'Accepted' && typeof result.files?.stdout === 'string',
                name + ' 运行失败 ' + result.status + ' ' + (result.files?.stderr?.slice(-300) || ''));
            return result.files.stdout as string;
        };
        for (const c of existing?.pairs || []) {
            const output = await run(c.input, c.name);
            requireInput(normalized(output) === normalized(c.output), '参考程序与原有答案不一致，请核查 ' + c.name);
        }
        for (const input of fresh) {
            const output = await run(input, '候选输入 ' + (outputs.length + 1));
            requireInput(output.length <= 16384, '候选输出过长，请缩小数据');
            outputs.push(output);
        }
    } finally {
        if (fileId) await fetch(root + '/file/' + encodeURIComponent(fileId), {
            method: 'DELETE', signal: AbortSignal.timeout(2000),
        }).catch(() => null);
    }
    return { inputs: fresh, outputs, eligible: existing?.eligible, checked: existing?.pairs.length || 0, stamp: p && stamp(p) };
}

const applying = new Set<string>();
export async function adopt(p: ProblemDoc, uid: number, ticket: string) {
    const id = p._id.toHexString();
    requireInput(!applying.has(id), '另一位教师正在更新测试点，请稍后重试');
    applying.add(id);
    try {
        const latest = await problem.get(p.domainId, p.docId, problem.PROJECTION_PUBLIC, true);
        requireInput(latest?._id.equals(p._id), '题目已变化');
        return await writeCases(latest, uid, ticket);
    } finally {
        applying.delete(id);
    }
}

async function writeCases(p: ProblemDoc, uid: number, ticket: string) {
    requireInput(ObjectId.isValid(ticket), '请先核验');
    const { domainId, docId } = p;
    const data = await checks.findOneAndDelete({
        _id: new ObjectId(ticket), ...keyOf(p, uid), expires: { $gt: new Date() }, stamp: stamp(p),
    });
    requireInput(data, '核验已过期或题目发生变化，请重新运行');
    requireInput(!(await contest.getRelated(domainId, docId)).some((t) => !contest.isDone(t)), '题目已用于未结束的考试');
    const total = [...data.inputs, ...data.outputs].reduce((v, s) => v + Buffer.byteLength(s), 0);
    const { eligible, bytes } = await readCases(p);
    requireInput(eligible && p.data.length + data.inputs.length * 2 <= system.get('limit.problem_files_max')
        && bytes + total <= system.get('limit.problem_files_max_size'), '请检查配置和题目文件限额');
    const used = new Set(p.data.map((f) => f.name.split('.')[0]));
    let next = 1;
    const created: string[] = [];
    try {
        for (const [i, input] of data.inputs.entries()) {
            while (used.has(String(next))) next++;
            for (const [ext, value] of [['out', data.outputs[i]], ['in', input]]) {
                const name = next + '.' + ext;
                await problem.addTestdata(domainId, docId, name, Buffer.from(value), uid);
                created.push(name);
            }
            next++;
        }
        return created.length / 2;
    } catch (e) {
        if (created.length) await problem.delTestdata(domainId, docId, created, uid);
        throw e;
    }
}
