/* eslint-disable no-await-in-loop */
import { createHash } from 'crypto';
import { ObjectId } from 'mongodb';
import { requireInput, Slot } from '../lib/authoring';
import db from '../service/db';
import * as document from './document';
import problem from './problem';
import storage from './storage';

interface PaperForm {
    title: string;
    minutes: number;
    scenario: 'course' | 'interview';
    total: number;
    slots: Slot[];
    ids: number[];
    titles: string[];
}
export interface Paper extends PaperForm {
    domainId: string;
    owner: number;
    series: ObjectId;
    version: number;
    updated: Date;
    deleted?: boolean;
}

declare module '../service/db' {
    interface Collections {
        paper: Paper;
    }
}
export const papers = db.collection('paper');

export async function savePaper(domainId: string, owner: number, current: string, data: PaperForm) {
    requireInput(!current || typeof current === 'string' && ObjectId.isValid(current), '试卷编号无效');
    const prev = current && await papers.findOne({ _id: new ObjectId(current), domainId, owner, deleted: { $ne: true } });
    requireInput(!current || prev, '试卷不可用');
    const paper = {
        _id: new ObjectId(), domainId, owner, series: prev?.series || new ObjectId(), version: (prev?.version || 0) + 1,
        updated: new Date(), ...data,
    };
    try {
        await papers.insertOne(paper);
    } catch (e) {
        if (e.code !== 11000) throw e;
        requireInput(false, '已有更新的版本，请读取最新版或另存为新试卷');
    }
    return paper;
}

async function material(domainId: string, pid: number) {
    const p = await problem.get(domainId, pid, problem.PROJECTION_PUBLIC, true);
    requireInput(p?.hidden && !p.reference && !p.examSnapshot, '题目状态已改变，请重新选题');
    const statements = (await problem.getStatements(p)).map(({ name, lang, content, file }) => ({
        name, lang, ...(file ? { file } : { content }),
    }));
    requireInput(statements.some((s) => 'file' in s || (s.content?.trim() && s.content !== 'No content')), '存在空题面，请先补齐题面');
    const stamp = createHash('sha256').update(JSON.stringify([p._id, p.title, p.config, p.data, p.additional_file, statements])).digest('hex');
    return { p, statements, stamp };
}

// Hydro storage.copy retains the old object when a source file is later replaced.
export async function publishWithCopies<T>(domainId: string, paper: Paper & { _id: ObjectId }, publish: (ids: number[]) => Promise<T>) {
    const copies: number[] = [];
    try {
        for (const source of paper.ids) {
            const { p, statements, stamp } = await material(domainId, source);
            const pid = await problem.add(domainId, '', p.title, '', paper.owner, [], { hidden: true });
            copies.push(pid);
            for (const [folder, files] of [['testdata', p.data], ['additional_file', p.additional_file || []]] as const) {
                for (const f of files) {
                    const suffix = '/' + folder + '/' + f.name;
                    await storage.copy('problem/' + domainId + '/' + source + suffix, 'problem/' + domainId + '/' + pid + suffix);
                }
            }
            await problem.setStatements(domainId, pid, statements, true);
            requireInput((await material(domainId, source)).stamp === stamp, '复制期间原题发生变化，请重新发布');
            await document.coll.updateOne({ domainId, docId: pid, docType: document.TYPE_PROBLEM }, {
                $set: { data: p.data, additional_file: p.additional_file || [], config: p.config || '', examSnapshot: paper._id },
            });
            const copy = await problem.get(domainId, pid);
            requireInput(copy?.config && typeof copy.config === 'object' && copy.config.type === 'default'
                && copy.config.count && !copy.config.redirect, '副本缺少有效测试点');
        }
        return await publish(copies);
    } catch (e) {
        for (const pid of copies) await problem.del(domainId, pid, true);
        throw e;
    }
}
