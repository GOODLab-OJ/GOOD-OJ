import { Context } from '../context';
import {
    DEFAULT_PROMPT_TEMPLATES, getPromptTemplateDefinition, hashPromptTemplate,
    PromptTemplateKind, renderPromptTemplate, validatePromptTemplate,
} from '../lib/promptTemplates';
import db from '../service/db';

const coll = (db as any).collection('ai.promptTemplate');

export interface PromptTemplateDoc {
    domainId: string;
    owner: number;
    kind: PromptTemplateKind;
    instructions: string;
    updatedAt: Date;
    updatedBy: number;
}

/** Read the teacher's personal override for a kind, falling back to the built-in default. */
export async function resolvePromptTemplate(
    domainId: string, owner: number, kind: PromptTemplateKind, variables: Record<string, string> = {},
) {
    const def = getPromptTemplateDefinition(kind);
    const doc: PromptTemplateDoc | null = owner ? await coll.findOne({ domainId, owner, kind }) : null;
    const rawTemplate = doc?.instructions || def.defaultTemplate;
    return {
        instructions: renderPromptTemplate(kind, rawTemplate, variables),
        templateHash: hashPromptTemplate(rawTemplate),
        custom: !!doc,
    };
}

export async function getPromptInstructions(
    domainId: string, owner: number, kind: PromptTemplateKind, variables: Record<string, string> = {},
): Promise<string> {
    return (await resolvePromptTemplate(domainId, owner, kind, variables)).instructions;
}

export async function listCustomPromptTemplates(domainId: string, owner: number) {
    const docs: PromptTemplateDoc[] = await coll.find({ domainId, owner }).toArray();
    return docs;
}

export async function savePromptTemplate(
    domainId: string, owner: number, kind: string, instructions: unknown, operator: number,
) {
    const def = getPromptTemplateDefinition(kind);
    const text = validatePromptTemplate(def.kind, instructions);
    const now = new Date();
    await coll.updateOne({ domainId, owner, kind: def.kind }, {
        $set: { instructions: text, updatedAt: now, updatedBy: operator },
        $setOnInsert: { domainId, owner, kind: def.kind },
    }, { upsert: true });
    return { kind: def.kind, instructions: text, updatedAt: now };
}

export async function resetPromptTemplate(domainId: string, owner: number, kind: string) {
    const def = getPromptTemplateDefinition(kind);
    await coll.deleteOne({ domainId, owner, kind: def.kind });
    return { kind: def.kind, instructions: def.defaultTemplate };
}

export async function apply(_ctx: Context) {
    await coll.createIndex({ domainId: 1, owner: 1, kind: 1 }, { name: 'aiPromptTemplateKey', unique: true });
    (global.Hydro.model as any).promptTemplate = {
        resolvePromptTemplate, getPromptInstructions, listCustomPromptTemplates,
        savePromptTemplate, resetPromptTemplate, DEFAULT_PROMPT_TEMPLATES,
    };
}

export default {
    resolvePromptTemplate, getPromptInstructions, listCustomPromptTemplates,
    savePromptTemplate, resetPromptTemplate, DEFAULT_PROMPT_TEMPLATES,
};
