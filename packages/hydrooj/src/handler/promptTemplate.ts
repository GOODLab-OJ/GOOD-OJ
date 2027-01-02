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


/** Teacher-facing copy for the /ai-prompts page. Contracts stay in lib/promptTemplates.ts. */
interface PromptUiCopy {
    group: string;
    name: string;
    tag: string;
    use: string;
    effect: string;
    tips: string[];
}

const PROMPT_UI_COPY: Record<PromptTemplateKind, PromptUiCopy> = {
    'authoring.review': {
        group: 'AI 命题',
        name: '题面检查 / 改写',
        tag: '定下「怎么检查题面、怎么规范格式、怎么建议难度和标签」的口径。',
        use: '出题页「本地检查」、题库「AI 转换外部题包」',
        effect: '检查建议、建议难度与标签、题面改写前后的对比',
        tips: [
            '写清本课程的术语和题面格式要求',
            '难度按基础 / 简单 / 中等 / 困难四档来说',
            '缺的信息让 AI 列进「建议」，不要让它瞎猜',
        ],
    },
    'authoring.plan': {
        group: 'AI 命题',
        name: '自然语言组卷',
        tag: '定下「一句话组卷要求怎么变成考试时长、题数、分值和难度」的口径。',
        use: '组卷页「用 AI 从描述填表」',
        effect: '一句话变成考试时长、每题分值、难度分布和知识点',
        tips: [
            '写清本班常用时长和题数习惯',
            '难度分布、分值递进可以固定成惯例',
            '这里只填表单条件，不要让 AI 挑具体题目',
        ],
    },
    'authoring.recommend': {
        group: 'AI 命题',
        name: '智能选题',
        tag: '定下「从候选题里挑一整套、每题理由怎么写」的口径。',
        use: '「开始 AI 选题」「AI 智能组卷」「AI 换题」',
        effect: '选了哪几题、每题为什么选、预期算法与用时',
        tips: [
            '写清挑题偏好，比如避免与近期考试重复',
            '要求逐题给预期算法和复杂度',
            '题序、难度、分值由系统定，模板改不了',
        ],
    },
    'review.rubric': {
        group: 'AI 判题',
        name: '评分依据（Rubric）',
        tag: '定下「每道题的考点、可接受解法和过程质量标准怎么写」的口径。',
        use: '发布考试后系统自动生成，复核页「查看本卷评分依据」',
        effect: '复核页里每题共用的评分依据与覆盖理由',
        tips: [
            '写清本课程看重的考点和次优解法的处理口径',
            '边界条件、只蒙对 n=0/1 的解法可以单独从严',
            '必须保留 {{strictnessGuide}}，宽松 / 适中 / 严格才有效',
        ],
    },
    'review.analysis': {
        group: 'AI 判题',
        name: '答卷分析',
        tag: '定下「怎么看学生代码的方法、错因和过程质量」的口径。',
        use: '考试结束后系统自动生成，在复核页查看',
        effect: '复核页的建议补分、错因分类、相关代码行与依据',
        tips: [
            '写清错因怎么分类，比如边界条件与格式分开',
            '拿不准的地方要求写进 uncertainties',
            '必须保留 {{strictnessGuide}}，且不直接给最终分数',
        ],
    },
};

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
                ui: PROMPT_UI_COPY[def.kind],
                custom: !!doc,
                updatedAt: doc?.updatedAt || null,
            };
        });
        this.response.template = 'prompt_templates.html';
        this.response.body = { items, groups: ['AI 命题', 'AI 判题'], page_name: 'prompt_templates', configured: isAiConfigured() };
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
