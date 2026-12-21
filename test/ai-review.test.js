// Run from the repository root: node -r @hydrooj/register test/ai-review.test.js
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
    normalizeAiReviewSettings, assertAiReviewRule, actualCoverage, computeAdjustment, computeFinalScore,
    round2, fingerprintRecord, validateAnalysis, validateRubric, RUBRIC_JSON_SCHEMA, applyFinalScores, confirmedMark,
} = require('../packages/hydrooj/src/lib/aiReview');

test('AI review settings: defaults, 30/50/70, consent and XCPC exclusion', () => {
    const d = normalizeAiReviewSettings({}, undefined, 2);
    assert.equal(d.enabled, false);
    assert.equal(d.scope, 'zero_only');
    assert.equal(d.strictness, 'moderate');
    assert.equal(d.conversionPercent, 30);
    assert.equal(d.externalConsent, false);
    assert.throws(() => normalizeAiReviewSettings({ enabled: true, conversionPercent: 30 }, undefined, 2));
    for (const k of [30, 50, 70]) {
        const s = normalizeAiReviewSettings({ enabled: true, conversionPercent: String(k), externalConsent: 'true' }, undefined, 2);
        assert.equal(s.conversionPercent, k);
        assert.doesNotThrow(() => assertAiReviewRule('oi', s));
        assert.doesNotThrow(() => assertAiReviewRule('ioi', s));
        assert.doesNotThrow(() => assertAiReviewRule('strictioi', s));
        assert.doesNotThrow(() => assertAiReviewRule('ledo', s));
        assert.throws(() => assertAiReviewRule('acm', s));
    }
    assert.throws(() => normalizeAiReviewSettings({ enabled: true, conversionPercent: 31, externalConsent: true }));
    assert.throws(() => normalizeAiReviewSettings({ enabled: true, conversionPercent: 30, scope: 'nope', externalConsent: true }));
    let prev = normalizeAiReviewSettings({ enabled: true, conversionPercent: 50, externalConsent: true }, undefined, 2);
    prev = normalizeAiReviewSettings({ enabled: false }, prev, 3);
    assert.equal(prev.enabled, false);
    assert.equal(prev.conversionPercent, 50);
});

test('coverage formula uses test-case count and adds to the machine score', () => {
    const input = { fullScore: 10, actualCoverage: 0.3, coverageCeilingPercent: 80, conversionPercent: 50, pPercent: 90 };
    assert.equal(computeAdjustment(input), 2.25);
    assert.equal(computeFinalScore(3, input), 5.25);
    assert.equal(computeFinalScore(0, input), 2.25);
    assert.equal(computeAdjustment({ ...input, actualCoverage: 0.9 }), 0);
    assert.equal(computeAdjustment({ ...input, pPercent: 0 }), 0);
    assert.equal(computeFinalScore(6, { ...input, actualCoverage: 0.6, coverageCeilingPercent: 100, conversionPercent: 30, pPercent: 100 }), 7.2);
    assert.equal(computeFinalScore(10, { ...input, coverageCeilingPercent: 100, pPercent: 100 }), 10);
    assert.equal(computeAdjustment({ ...input, fullScore: 7, actualCoverage: 0.3, coverageCeilingPercent: 80, conversionPercent: 30, pPercent: 100 }), 1.05);
    assert.equal(round2(0.1 + 0.2), 0.3);
});

test('actual coverage is passed cases / all cases and missing detail is not fabricated', () => {
    assert.equal(actualCoverage({ status: 2, score: 30, testCases: [{ status: 1 }, { status: 2 }, { status: 2 }, { status: 1 }] }), 0.5);
    assert.equal(actualCoverage({ status: 7, score: 0, testCases: [] }), 0);
    assert.equal(actualCoverage({ status: 2, score: 20, testCases: [] }), null);
    assert.equal(actualCoverage({ status: 1, score: 100, testCases: [{ status: 1 }] }), 1);
});

test('record fingerprint changes on rejudge and is stable otherwise', () => {
    const r = { _id: '65aa', judgeAt: new Date(1000), status: 2, score: 30, time: 1, memory: 2, testCases: [{ status: 2, score: 30 }], subtasks: {}, compilerTexts: [] };
    const a = fingerprintRecord(r);
    assert.equal(a, fingerprintRecord({ ...r }));
    assert.notEqual(a, fingerprintRecord({ ...r, judgeAt: new Date(2000) }));
    assert.notEqual(a, fingerprintRecord({ ...r, score: 31 }));
});

test('analysis validation: percent range, line range, error type fallback', () => {
    const valid = {
        errorType: 'boundary_condition', reason: 'x', method: '枚举', coverageCeilingPercent: 80, suggestedP: 90,
        coverageBasis: 'small', qualityBasis: 'near', relevantLines: [{ start: 2, end: 5 }], uncertainties: [],
    };
    const a = validateAnalysis(valid, 3);
    assert.equal(a.relevantLines.length, 0);
    assert.ok(a.uncertainties.includes('模型返回的代码行号超出范围，已忽略'));
    const inside = validateAnalysis({ ...valid, relevantLines: [{ start: 2, end: 3 }], irrelevant: true }, 5);
    assert.equal(inside.relevantLines.length, 1);
    assert.ok(!inside.uncertainties.includes('模型返回的代码行号超出范围，已忽略'));
    assert.throws(() => validateAnalysis({ ...valid, suggestedP: 101 }, 5));
    assert.throws(() => validateAnalysis({ ...valid, suggestedP: 90.5 }, 5));
    assert.throws(() => validateAnalysis({ ...valid, coverageCeilingPercent: -1 }, 5));
    assert.equal(validateAnalysis({ ...valid, errorType: 'unknown-new-type' }, 5).errorType, 'other');

    const rubric = validateRubric({ keyPoints: ['dp'], approaches: [{ name: '枚举', whenApplicable: 'n小', coverageNotes: '小数据' }], qualityCriteria: ['核心正确'], basis: 'statement' });
    assert.equal(rubric.approaches.length, 1);
    assert.throws(() => validateRubric({ keyPoints: [], approaches: [], qualityCriteria: [] }));
    assert.equal(RUBRIC_JSON_SCHEMA.additionalProperties, false);
});

test('scoreboard projection: confirmed adjustment, new columns, re-rank', () => {
    const tdoc = { rule: 'ioi', pids: [1, 2], score: { 1: 10, 2: 20 }, aiReview: { enabled: true, conversionPercent: 30 } };
    const header = [{ type: 'rank', value: '#' }, { type: 'user', value: 'User' }, { type: 'total_score', value: 'Total' },
        { type: 'record', value: '1', raw: 1 }, { type: 'record', value: '2', raw: 2 }];
    const rows = [
        header,
        [{ type: 'rank', value: '1' }, { type: 'user', value: 'a', raw: 1 }, { type: 'total_score', value: '20' }, { type: 'record', value: '0', raw: 'r1' }, { type: 'record', value: '20', raw: 'x' }],
        [{ type: 'rank', value: '2' }, { type: 'user', value: 'b', raw: 2 }, { type: 'total_score', value: '15' }, { type: 'record', value: '5', raw: 'r2' }, { type: 'record', value: '10', raw: 'y' }],
    ];
    const tsdocs = [
        { uid: 1, score: 20, detail: { 1: { rid: 'r1' }, 2: { rid: 'x' } } },
        { uid: 2, score: 15, detail: { 1: { rid: 'r2' }, 2: { rid: 'y' } } },
    ];
    const overlay = { '2/1': { uid: 2, pid: 1, rid: 'r2', versionKey: 'v2', machinePoints: 5, finalPoints: 8, adjustment: 3, decision: 'set-p', finalPPercent: 100 } };
    applyFinalScores(tdoc, rows, tsdocs, overlay);
    assert.equal(rows[0].length, 8);
    assert.equal(rows[0][5].value, '机器总分');
    assert.equal(rows[1][1].raw, 1);
    assert.equal(rows[1][2].value, '20');
    assert.equal(rows[1][5].value, '20');
    assert.equal(rows[1][6].value, '0');
    assert.equal(rows[1][7].value, '20');
    assert.equal(rows[1][0].value, '1');
    assert.equal(rows[2][1].raw, 2);
    assert.equal(rows[2][0].value, '2');
    assert.equal(rows[2][2].value, '18');
    assert.equal(rows[2][3].value, '8');
    assert.equal(rows[2][5].value, '15');
    assert.equal(rows[2][6].value, '3');
    assert.equal(rows[2][7].value, '18');
});

test('grade release and scoreboard only use a confirmed mark for the current scoring submission', () => {
    const ts = { uid: 4, detail: { 5: { rid: 'last' } } };
    const item = { rid: 'last', finalPoints: 12, adjustment: 5 };
    const overlay = { '4/5': item };
    assert.equal(confirmedMark(ts, 5, overlay), item);
    assert.equal(confirmedMark(ts, 6, overlay), undefined);
    assert.equal(confirmedMark({ ...ts, uid: 3 }, 5, overlay), undefined);
    ts.detail[5].rid = 'newer';
    assert.equal(confirmedMark(ts, 5, overlay), undefined);
});
