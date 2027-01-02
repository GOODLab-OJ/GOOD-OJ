import { askAi, isAiConfigured } from 'hydrooj/ai-client';
import { requireInput, ValidationError } from 'hydrooj/authoring';

interface FieldSpec {
    type: string;
    enum?: string[];
    items?: FieldSpec;
    properties?: Record<string, FieldSpec>;
}

function validField(value: unknown, spec: FieldSpec): boolean {
    if (spec.type === 'string') return typeof value === 'string' && (!spec.enum || spec.enum.includes(value));
    if (spec.type === 'integer') return Number.isSafeInteger(value);
    if (spec.type === 'array') return Array.isArray(value) && value.every((item) => validField(item, spec.items));
    return spec.type === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === Object.keys(spec.properties).length
        && Object.entries(spec.properties).every(([key, field]) => validField(value[key], field));
}

/** Use the same server-side model configuration as AI review (`~/.hydro/ai.env`). */
export async function ask(instructions: string, data: unknown, properties: Record<string, unknown>, options: { timeoutMs?: number; maxOutputTokens?: number } = {}) {
    requireInput(isAiConfigured(), '尚未配置 DEEPSEEK_API_KEY，请写入 ~/.hydro/ai.env，可先使用本地模式');
    const input = JSON.stringify(data);
    requireInput(input.length <= 30000, '内容过长，请缩短题面或筛选题目');
    let value: any;
    try {
        const result = await askAi({
            instructions,
            data,
            schema: {
                type: 'object',
                properties,
                required: Object.keys(properties),
                additionalProperties: false,
            },
            schemaName: 'authoring',
            timeoutMs: options.timeoutMs ?? 60000,
            maxOutputTokens: options.maxOutputTokens ?? 4800,
            maxInputChars: 30000,
        });
        value = result.value;
    } catch (e: any) {
        throw new ValidationError('AI', null, e?.message || 'AI 服务请求失败，请检查密钥、代理或配额');
    }
    requireInput(validField(value, { type: 'object', properties: properties as Record<string, FieldSpec> }), '模型返回字段无效，请重试');
    return value;
}

export function configured() {
    return isAiConfigured();
}
