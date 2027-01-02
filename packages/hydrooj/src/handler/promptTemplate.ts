import { Context } from '../context';
import { ForbiddenError, ValidationError } from '../error';
import { askAi, isAiConfigured } from '../lib/aiClient';
import {
    buildTemplateGenerationInstructions, checkPromptTemplateContract, getPromptTemplateDefinition,
    PROMPT_TEMPLATE_CONTRACTS, PROMPT_TEMPLATE_KINDS, PromptTemplateKind,
} from '../lib/promptTemplates';
import { PERM } from '../model/builtin';
import * as promptTemplate from '../model/promptTemplate';
import { Handler } from '../service/server';

const GENERATION_SCHEMA = {
    type: 'object',
    properties: {
        instructions: { type: 'string' },
        changes: { type: 'string' },
    },
    required: ['instructions', 'changes'],
    additionalProperties: false,
};

class PromptTemplateHandler extends Handler {
    async prepare() {
        if (this.user.portal !== 'teacher') throw new ForbiddenError();
    }

    async get() {
        const domainId = this.domain._id;
        const custom = await promptTemplate.listCustomPromptTemplates(domainId, this.user._id);
        const byKind = new Map(custom.map((doc) => [doc.kind, doc]));
        const items = PROMPT_TEMPLATE_KINDS.map((kind) => {
            const def = getPromptTemplateDefinition(kind);
            const contract = PROMPT_TEMPLATE_CONTRACTS[kind];
            const doc = byKind.get(kind);
            return {
                kind: def.kind,
                title: def.title,
                description: def.description,
                instructions: doc?.instructions || def.defaultTemplate,
                variables: def.variables.map((name) => `{{${name}}}${def.requiredVariables.includes(name) ? '（必填）' : ''}`),
                where: contract.where,
                inputs: contract.inputs,
                outputs: contract.outputs,
                constraints: contract.constraints,
                custom: !!doc,
                updatedAt: doc?.updatedAt || null,
            };
        });
        this.response.template = 'prompt_templates.html';
        this.response.body = { items, page_name: 'prompt_templates', configured: isAiConfigured() };
    }

    /** Import only validates and returns previews; nothing is persisted until the teacher confirms. */
    private async importTemplates(body: any) {
        const items: { kind: string; instructions: unknown }[] = [];
        if (Array.isArray(body.items)) {
            if (!body.items.length || body.items.length > PROMPT_TEMPLATE_KINDS.length) {
                throw new ValidationError('items', null, `一次最多导入 ${PROMPT_TEMPLATE_KINDS.length} 类模板`);
            }
            for (const entry of body.items) {
                if (!entry || typeof entry !== 'object') throw new ValidationError('items', null, '导入项格式错误');
                items.push({ kind: String(entry.kind || ''), instructions: entry.instructions ?? entry.text });
            }
        } else {
            items.push({ kind: String(body.kind || ''), instructions: body.text ?? body.instructions });
        }
        const previews = items.map(({ kind, instructions }) => {
            if (!(PROMPT_TEMPLATE_KINDS as readonly string[]).includes(kind)) {
                throw new ValidationError('kind', null, '未知的提示词模板类型');
            }
            const checked = checkPromptTemplateContract(kind, instructions);
            return {
                kind,
                title: getPromptTemplateDefinition(kind).title,
                instructions: checked.instructions,
                problems: checked.problems,
                warnings: checked.warnings,
            };
        });
        this.response.body = { ok: true, previews };
    }

    /** Draft a template for exactly one kind, using that kind's contract as the only context. */
    private async generateTemplate(body: any) {
        const kind = String(body.kind || '');
        if (!(PROMPT_TEMPLATE_KINDS as readonly string[]).includes(kind)) {
            throw new ValidationError('kind', null, '未知的提示词模板类型');
        }
        const preference = typeof body.preference === 'string' ? body.preference.trim() : '';
        if (!preference || preference.length > 500) throw new ValidationError('preference', null, '请用 500 字以内描述你的偏好');
        if (!body.consent) throw new ValidationError('consent', null, '请先勾选同意调用 AI 服务');
        if (!isAiConfigured()) throw new ValidationError('AI', null, '尚未配置 DEEPSEEK_API_KEY，请写入 ~/.hydro/ai.env');
        await this.limitRate('prompt_template_generate', 3600, 10, '{{user}}');
        const contract = PROMPT_TEMPLATE_CONTRACTS[kind as PromptTemplateKind];
        const def = getPromptTemplateDefinition(kind);
        const result = await askAi({
            instructions: buildTemplateGenerationInstructions(kind, preference),
            data: {
                kind, where: contract.where, inputs: contract.inputs, outputs: contract.outputs,
                constraints: contract.constraints, defaultTemplate: def.defaultTemplate, preference,
            },
            schema: GENERATION_SCHEMA,
            schemaName: 'prompt_template_generation',
            timeoutMs: 60000,
            maxOutputTokens: 4000,
        });
        const checked = checkPromptTemplateContract(kind, result.value?.instructions);
        this.response.body = {
            ok: true,
            kind,
            title: def.title,
            instructions: checked.instructions,
            changes: typeof result.value?.changes === 'string' ? result.value.changes : '',
            problems: checked.problems,
            warnings: checked.warnings,
            model: result.model,
        };
    }

    async post() {
        const domainId = this.domain._id;
        await this.limitRate('prompt_template', 60, 30, '{{user}}');
        const body = this.request.body || {};
        const { action, kind } = body;
        const wantsJson = String(this.request.headers?.accept || '').includes('application/json');
        if (action === 'import' || action === 'generate') {
            if (!wantsJson) throw new ValidationError('action', null, '导入 / 生成需要 JSON 请求');
            if (action === 'import') await this.importTemplates(body);
            else await this.generateTemplate(body);
            return;
        }
        if (!(PROMPT_TEMPLATE_KINDS as readonly string[]).includes(kind)) {
            throw new ValidationError('kind', null, '未知的提示词模板类型');
        }
        let warnings: string[] = [];
        if (action === 'reset') {
            await promptTemplate.resetPromptTemplate(domainId, this.user._id, kind);
        } else if (action === 'save') {
            const checked = checkPromptTemplateContract(kind, body.instructions);
            if (checked.problems.length) throw new ValidationError('instructions', null, checked.problems.join('；'));
            warnings = checked.warnings;
            await promptTemplate.savePromptTemplate(domainId, this.user._id, kind, checked.instructions, this.user._id);
        } else {
            throw new ValidationError('action', null, '未知操作');
        }
        if (wantsJson) this.response.body = { ok: true, kind, warnings };
        else this.response.redirect = this.url('prompt_templates');
    }
}

export async function apply(ctx: Context) {
    ctx.Route('prompt_templates', '/ai-prompts', PromptTemplateHandler, PERM.PERM_VIEW_CONTEST);
}
