import assert from 'node:assert/strict';
import test from 'node:test';

import {
    analyzeMessage,
    continuationMadeNoProgress,
    countVisibleChars,
    dynamicOutputTokenLimit,
    dynamicPromptBudget,
    dynamicStatusTokenLimit,
    estimateTokenCount,
    modelMatchesFilter,
    slimPromptMessages,
    stripReasoning,
    upsertAdditionalParameter,
} from '../lib/detect.js';

test('detects an empty visible reply after reasoning', () => {
    const result = analyzeMessage('<think>still thinking</think>');
    assert.equal(result.shouldContinue, true);
    assert.equal(result.code, 'empty');
});

test('detects title-only replies', () => {
    for (const text of ['# 雨夜重逢', '《雨夜重逢》', '第一章 雨夜', '**雨夜重逢**']) {
        const result = analyzeMessage(text);
        assert.equal(result.shouldContinue, true, text);
        assert.equal(result.code, 'title-only', text);
    }
});

test('detects a reply cut in the middle of a sentence', () => {
    const result = analyzeMessage('他推开门，刚想开口，却看见走廊尽头站着');
    assert.equal(result.shouldContinue, true);
    assert.equal(result.code, 'incomplete-ending');
});

test('detects unclosed dialogue and code fences', () => {
    assert.equal(analyzeMessage('他低声说：“别走。').code, 'unbalanced');
    assert.equal(analyzeMessage('```js\nconsole.log(1)').code, 'unbalanced');
});

test('accepts a complete short reply by default', () => {
    const result = analyzeMessage('他点了点头，转身离开了房间。');
    assert.equal(result.shouldContinue, false);
    assert.equal(result.code, 'complete');
});

test('detects a complete body missing its status-bar ending', () => {
    const options = {
        requireEndingMarker: true,
        endingMarkers: 'SENTINEL DATA_FILE,故事未定',
    };
    const missing = analyzeMessage('他死死按着宗九的手不放。“把申请单拿出来。”', options);
    assert.equal(missing.shouldContinue, true);
    assert.equal(missing.code, 'missing-ending-marker');

    const complete = analyzeMessage(
        '他死死按着宗九的手不放。“把申请单拿出来。”\n\nSENTINEL DATA_FILE: YAN XINDU\n故事未定\n记录',
        options,
    );
    assert.equal(complete.shouldContinue, false);
    assert.equal(complete.code, 'complete');
});

test('can continue a complete reply until the target length', () => {
    const result = analyzeMessage('他点了点头。', {
        targetChars: 900,
        forceTarget: true,
    });
    assert.equal(result.shouldContinue, true);
    assert.equal(result.code, 'below-target');
});

test('stops at the hard character cap even if the ending is incomplete', () => {
    const result = analyzeMessage('字'.repeat(200), { maxTotalChars: 100 });
    assert.equal(result.shouldContinue, false);
    assert.equal(result.code, 'max-total-chars');
});

test('counts visible characters without whitespace or reasoning', () => {
    assert.equal(countVisibleChars('<think>hidden</think>你 好\n世界'), 4);
    assert.equal(stripReasoning('<thinking>x</thinking>正文'), '正文');
});

test('detects continuations that add nothing or repeat the tail', () => {
    const previous = '他站在雨里，看着远处亮起的灯，一句话也没有说出口。';
    assert.equal(continuationMadeNoProgress(previous, previous), true);
    assert.equal(continuationMadeNoProgress(previous, `${previous}嗯。`), true);
    assert.equal(
        continuationMadeNoProgress(previous, `${previous}${previous}`),
        true,
    );
    assert.equal(
        continuationMadeNoProgress(
            previous,
            `${previous}片刻后，他终于抬起头，把伞向她那边倾了过去，轻声说先回家吧。`,
        ),
        false,
    );
});

test('matches comma-separated model filters case-insensitively', () => {
    assert.equal(modelMatchesFilter('', 'anything'), true);
    assert.equal(modelMatchesFilter('argon, opus', '【梨量】gemini-4-ARGON'), true);
    assert.equal(modelMatchesFilter('argon', 'gemini-flash'), false);
});

test('upserts YAML additional parameters without dropping other lines', () => {
    const inserted = upsertAdditionalParameter('top_k: 20', 'reasoning_effort', 'low');
    assert.equal(inserted.changed, true);
    assert.equal(inserted.text, 'top_k: 20\nreasoning_effort: low');

    const replaced = upsertAdditionalParameter(
        'reasoning_effort: high\ntop_k: 20',
        'reasoning_effort',
        'low',
    );
    assert.equal(replaced.text, 'reasoning_effort: low\ntop_k: 20');

    const list = upsertAdditionalParameter('- top_k: 20', 'reasoning_effort', 'low');
    assert.equal(list.changed, false);
    assert.equal(list.text, '- top_k: 20');
});

test('upserts JSON additional parameters and refuses invalid JSON', () => {
    const inserted = upsertAdditionalParameter('{"top_k":20}', 'reasoning_effort', 'low');
    assert.deepEqual(JSON.parse(inserted.text), { top_k: 20, reasoning_effort: 'low' });

    const invalid = upsertAdditionalParameter('{not json', 'reasoning_effort', 'low');
    assert.equal(invalid.changed, false);
    assert.equal(invalid.text, '{not json');
});


test('infers the output token limit from recent reply lengths', () => {
    assert.equal(estimateTokenCount('你好世界'), 4);
    const short = dynamicOutputTokenLimit(['短回复。', '也不长。'], { baseline: 2048 });
    assert.equal(short.limit, 2048);
    assert.equal(dynamicPromptBudget(52571), 38000);
    assert.equal(dynamicPromptBudget(12000), 16000);
    assert.equal(dynamicPromptBudget(120000), 64000);

    const longReply = '剧情'.repeat(2500);
    const long = dynamicOutputTokenLimit(
        ['短回复。', longReply, longReply],
        { baseline: 4096, maximum: 16384 },
    );
    assert.ok(long.limit > 4096);
    assert.ok(long.limit <= 16384);
    assert.equal(long.sampleCount, 3);

    assert.ok(dynamicStatusTokenLimit(['状态'.repeat(800)]) > 1200);
});


test('slims old status bars, duplicate system paragraphs and old turns', () => {
    const repeated = '这是一段很长的系统规则，'.repeat(12);
    const messages = [
        { role: 'system', content: repeated },
        { role: 'system', content: repeated },
        ...Array.from({ length: 16 }, (_value, index) => ({
            role: index % 2 ? 'assistant' : 'user',
            content: index % 2
                ? `第 ${index} 轮正文。\n\nSENTINEL DATA_FILE: OLD\n故事未定\n记录`
                : `第 ${index} 轮输入${'内容'.repeat(200)}`,
        })),
        { role: 'user', content: '最新输入' },
    ];
    const result = slimPromptMessages(messages, {
        markers: 'SENTINEL DATA_FILE,故事未定',
        keepStatusBars: 3,
        budgetTokens: 2500,
    });
    assert.ok(result.afterTokens < result.beforeTokens);
    assert.ok(result.strippedStatusBars >= 4);
    assert.equal(result.dedupedParagraphs, 1);
    assert.ok(result.trimmedMessages > 0);
    assert.equal(result.messages.at(-1).content, '最新输入');
    assert.ok(result.messages.some(message => message.content.includes('SENTINEL DATA_FILE')));
});


test('prompt slimming preserves thinking-plugin tags', () => {
    const tagged = '<thinkless_preset>这是一段用于识别思考开始的指定标签内容，需要完整保留下来，不能因为重复就被删除。</thinkless_preset>';
    const result = slimPromptMessages([
        { role: 'system', content: tagged },
        { role: 'system', content: tagged },
        { role: 'user', content: '继续' },
    ], { markers: '', keepStatusBars: 3, budgetTokens: 0 });
    assert.equal(result.dedupedParagraphs, 0);
    assert.equal(result.messages.filter(message => message.content.includes('thinkless_preset')).length, 2);
});


test('continues body before a residual date/record tail', () => {
    const result = analyzeMessage('正文写到靶场刺\n\n于December 29, 2026 9:07 PM\n记录', {
        requireEndingMarker: true,
        endingMarkers: 'SENTINEL DATA_FILE,故事未定',
    });
    assert.equal(result.code, 'incomplete-ending');
    assert.equal(result.shouldContinue, true);
});


test('continues incomplete body even when status bar exists', () => {
    const result = analyzeMessage('正文写到靶场刺\n\nSENTINEL DATA_FILE\n故事未定\n记录', {
        requireEndingMarker: true,
        endingMarkers: 'SENTINEL DATA_FILE,故事未定',
    });
    assert.equal(result.code, 'incomplete-ending');
    assert.equal(result.shouldContinue, true);
});
