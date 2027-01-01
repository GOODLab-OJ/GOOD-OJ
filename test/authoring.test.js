// Run from the repository root with node -r @hydrooj/register test/authoring.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const superagent = require('superagent');
const { apply: registerModel } = require('../packages/goodoj-ai-core');
const { Context } = require('cordis');

test('model plugin exposes only the server-side service and releases it when stopped', async () => {
    const ctx = new Context();
    const plugin = ctx.plugin(registerModel);
    await plugin;
    const service = ctx.get('goodojAI');
    assert.deepEqual(Object.keys(service).sort(), ['ask', 'configured']);
    assert.equal(typeof service.ask, 'function');
    await plugin.dispose();
    assert.equal(ctx.get('goodojAI'), undefined);
});
const { band, assemble, validateSlots } = require('../packages/hydrooj/src/lib/authoring');
const {
    reviewSchema, paperSchema, unpackPlan, shortlist, verifyRecommendations, excerpt,
} = require('../packages/goodoj-ai-authoring/rules');

test('four bands, total score and unique matching with locks and swaps', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 7, 8, 10, 11].map(band), [-1, 0, 0, 1, 1, 2, 2, 3, 3, -1]);
    const bank = [{ id: 1, level: 0, tags: ['数组'] }, { id: 2, level: 0, tags: [] }];
    const slots = [{ level: 0, score: 40, tag: '' }, { level: 0, score: 60, tag: '数组' }];
    validateSlots(slots, 100);
    assert.throws(() => validateSlots(slots, 90));
    assert.deepEqual(assemble(bank, slots, [1, 999]), [2, 1]);
    assert.throws(() => assemble(bank, [{ ...slots[0], locked: 1 }, slots[1]]));
    assert.deepEqual(assemble(bank, [{ ...slots[0], exclude: 2 }]), [1]);
});

const pick = { id: 2, minutes: 15, reason: '考查遍历', algorithm: '循环', complexity: 'O(n)' };
const report = { picks: [pick, { ...pick, id: 3 }], reason: '考查循环', similarity: '解法相似' };

test('AI selection is validated against the actual per-slot candidate list', () => {
    const conditions = [{ allowedIds: [2, 3] }, { allowedIds: [3] }];
    assert.deepEqual(verifyRecommendations(report, conditions).ids, [2, 3]);
    for (const picks of [[pick], [pick, pick], [...report.picks].reverse(),
        [{ ...pick, minutes: 0 }, report.picks[1]], [{ ...pick, id: 999 }, report.picks[1]]]) {
        assert.throws(() => verifyRecommendations({ ...report, picks }, conditions));
    }
});

test('bounded shortlist retains rare tags and locks, excludes swaps and avoids recent exams when possible', () => {
    const bank = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, level: 0, tags: i === 999 ? ['栈'] : [] }));
    const slot = { level: 0, tag: '', score: 10 };
    const recent = new Map([[1, 3], [2, 2]]);
    const slots = [{ ...slot, exclude: 3 }, { ...slot, tag: '栈' }, { ...slot, locked: 2 }];
    const { candidates, conditions } = shortlist(bank, slots, recent);
    assert.equal(candidates.length, 48);
    assert.deepEqual(conditions[1].allowedIds, [1000]);
    assert.deepEqual(conditions[2].allowedIds, [2]);
    assert(!conditions[0].allowedIds.includes(2));
    assert(!candidates.some((p) => [1, 3].includes(p.id)));
    assert.equal(assemble(candidates, slots).length, 3);
    assert.equal(shortlist(bank.slice(0, 2), [slot, slot], recent).candidates.length, 2);
    assert.throws(() => shortlist(bank.slice(0, 2), slots, recent));
    assert.throws(() => validateSlots([{ ...slot, locked: '1' }], 10));
});

test('optional statement extracts are bounded and omit sample sections and links', () => {
    assert.equal(excerpt('任务描述 https://example.com/a\n## 样例\n123'), '任务描述');
    assert.equal(excerpt('题'.repeat(500)).length, 320);
});

test('Responses transport, structured review, conversion, paper selection and failure handling', async (t) => {
    const savedHome = process.env.HOME;
    const home = mkdtempSync(join(tmpdir(), 'goodoj-ai-test-'));
    process.env.HOME = home;
    delete process.env.HYDRO_PROFILE;
    const envKeys = [
        'DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL', 'DEEPSEEK_BASE_URL', 'DEEPSEEK_PROXY', 'DEEPSEEK_REASONING_EFFORT',
        'OPENAI_API_KEY', 'OPENAI_MODEL', 'OPENAI_PROXY', 'HTTPS_PROXY', 'https_proxy',
    ];
    const savedEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
    for (const key of envKeys) delete process.env[key];
    t.after(() => {
        plugin?.dispose();
        if (savedHome === undefined) delete process.env.HOME;
        else process.env.HOME = savedHome;
        for (const key of envKeys) {
            if (savedEnv.get(key) === undefined) delete process.env[key];
            else process.env[key] = savedEnv.get(key);
        }
        rmSync(home, { recursive: true, force: true });
    });
    const ctx = new Context();
    const plugin = ctx.plugin(registerModel);
    await plugin;
    const { ask, configured } = ctx.get('goodojAI');
    assert.equal(configured(), false);
    await assert.rejects(ask('未配置', {}, paperSchema), (e) => /DEEPSEEK_API_KEY/.test(String(e.params?.[2] || e.message)));
    // Authoring shares the same DeepSeek configuration as AI review.
    process.env.DEEPSEEK_API_KEY = 'local-test-only';
    assert.equal(configured(), true);
    let request;
    let answer;
    const server = http.createServer(async (req, res) => {
        let text = '';
        for await (const part of req) text += part;
        request = { body: JSON.parse(text), auth: req.headers.authorization };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(answer));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const post = superagent.post.bind(superagent);
    t.mock.method(superagent, 'post', (url) => {
        assert.equal(url, 'https://api.deepseek.com/responses');
        return post('http://127.0.0.1:' + server.address().port);
    });
    for (const [schema, expected] of [
        [reviewSchema, { title: '求和', statement: '中文题面', tags: ['数学'], level: '基础', suggestions: ['核查边界'], inputs: ['0 0'] }],
        [paperSchema, report],
    ]) {
        answer = { status: 'completed', output: [{ type: 'reasoning' }, { content: [{ type: 'output_text', text: JSON.stringify(expected) }] }] };
        assert.deepEqual(await ask('测试', { title: 'sum' }, schema), expected);
        assert.equal(request.auth, 'Bearer local-test-only');
        assert.equal(request.body.model, 'deepseek-v4-pro');
        assert.equal(request.body.reasoning.effort, 'low');
        assert.equal(request.body.store, false);
        assert.equal(request.body.text.format.strict, true);
        assert.match(request.body.instructions, /测试$/);
        assert.deepEqual(request.body.text.format.schema.required, Object.keys(schema));
        assert.deepEqual(JSON.parse(request.body.input), { title: 'sum' });
    }
    await assert.rejects(ask('错误字段', {}, reviewSchema));
    answer.output[1].content[0].text = JSON.stringify({ ...report, picks: [{ ...pick, minutes: '15' }] });
    await assert.rejects(ask('嵌套类型错误', {}, paperSchema));
    answer = { status: 'incomplete' };
    await assert.rejects(ask('不完整', {}, paperSchema));
    delete process.env.DEEPSEEK_API_KEY;
    assert.equal(configured(), false);
    await assert.rejects(ask('未配置', {}, paperSchema), (e) => /DEEPSEEK_API_KEY/.test(String(e.params?.[2] || e.message)));
});

test('natural language plan validates the local form', () => {
    const plan = { minutes: 90, bands: [0, 1], tags: ['', '数组'], scores: [40, 60] };
    assert.equal(unpackPlan(plan, ['数组']).total, 100);
    assert.throws(() => unpackPlan(plan, []));
    assert.throws(() => unpackPlan({ ...plan, bands: [0, 4] }, ['数组']));
    assert.throws(() => unpackPlan({ ...plan, minutes: -1 }, ['数组']));
});
