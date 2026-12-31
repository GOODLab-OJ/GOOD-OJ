import { Context } from '../context';
import { ForbiddenError, ValidationError } from '../error';
import { getPromptTemplateDefinition, PROMPT_TEMPLATE_KINDS } from '../lib/promptTemplates';
import { PERM } from '../model/builtin';
import * as promptTemplate from '../model/promptTemplate';
import { Handler } from '../service/server';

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
            const doc = byKind.get(kind);
            return {
                kind: def.kind,
                title: def.title,
                description: def.description,
                instructions: doc?.instructions || def.defaultTemplate,
                variables: def.variables.map((name) => `{{${name}}}${def.requiredVariables.includes(name) ? '（必填）' : ''}`),
                custom: !!doc,
                updatedAt: doc?.updatedAt || null,
            };
        });
        this.response.template = 'prompt_templates.html';
        this.response.body = { items, page_name: 'prompt_templates' };
    }

    async post() {
        const domainId = this.domain._id;
        await this.limitRate('prompt_template', 60, 30, '{{user}}');
        const { action, kind, instructions } = this.request.body || {};
        if (!PROMPT_TEMPLATE_KINDS.includes(kind)) throw new ValidationError('kind', null, '未知的提示词模板类型');
        if (action === 'reset') {
            await promptTemplate.resetPromptTemplate(domainId, this.user._id, kind);
        } else if (action === 'save') {
            await promptTemplate.savePromptTemplate(domainId, this.user._id, kind, instructions, this.user._id);
        } else {
            throw new ValidationError('action', null, '未知操作');
        }
        this.response.redirect = this.url('prompt_templates');
    }
}

export async function apply(ctx: Context) {
    ctx.Route('prompt_templates', '/ai-prompts', PromptTemplateHandler, PERM.PERM_VIEW_CONTEST);
}
