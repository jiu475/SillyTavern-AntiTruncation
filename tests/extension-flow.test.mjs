import assert from 'node:assert/strict';
import test from 'node:test';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

class FakeEventSource {
    constructor() {
        this.handlers = new Map();
    }

    on(event, handler) {
        const handlers = this.handlers.get(event) || [];
        handlers.push(handler);
        this.handlers.set(event, handlers);
    }

    emit(event, ...args) {
        for (const handler of this.handlers.get(event) || []) {
            handler(...args);
        }
    }
}

test('streaming title-only reply triggers one Continue and then stops', async () => {
    const eventSource = new FakeEventSource();
    const event_types = {
        APP_READY: 'app_ready',
        GENERATION_STARTED: 'generation_started',
        STREAM_TOKEN_RECEIVED: 'stream_token_received',
        GENERATION_STOPPED: 'generation_stopped',
        GENERATION_ENDED: 'generation_ended',
        MESSAGE_RECEIVED: 'message_received',
        CHAT_CHANGED: 'chat_id_changed',
        CHAT_COMPLETION_SETTINGS_READY: 'chat_completion_settings_ready',
        PRESET_CHANGED: 'preset_changed',
    };

    const chat = [
        { name: 'User', is_user: true, is_system: false, mes: '继续故事' },
        { name: 'Character', is_user: false, is_system: false, mes: '上一条完整回复。' },
    ];
    const continueCalls = [];
    const rawCalls = [];
    let updatedMessage = null;
    let savedChat = false;
    const context = {
        chat,
        chatId: 'test-chat',
        characterId: 0,
        groupId: null,
        name2: 'Character',
        mainApi: 'openai',
        eventSource,
        event_types,
        extensionSettings: {},
        chatCompletionSettings: {
            chat_completion_source: 'custom',
            custom_model: '【梨量】gemini-4-argon',
            openai_max_context: 4095,
            openai_max_tokens: 300,
            stream_openai: false,
            reasoning_effort: 'auto',
            custom_include_body: '',
        },
        saveSettingsDebounced() {},
        setExtensionPrompt() {},
        isGenerating() { return false; },
        stopGeneration() {},
        async generateRaw(options) {
            rawCalls.push(options);
            return 'SENTINEL DATA_FILE: TEST\n故事未定\n记录';
        },
        updateMessageBlock(messageId, message) {
            updatedMessage = { messageId, mes: message.mes };
        },
        async saveChatConditional() { savedChat = true; },
        async executeSlashCommandsWithOptions(command) {
            continueCalls.push(command);
            return { isError: false };
        },
    };

    globalThis.SillyTavern = { getContext: () => context };
    globalThis.toastr = { info() {}, success() {}, warning() {}, error() {} };
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        text: async () => '<div id="st-anti-truncation-settings"></div>',
    });
    globalThis.document = {
        readyState: 'complete',
        querySelector(selector) {
            if (selector === '#extensions_settings2') {
                return { insertAdjacentHTML() {} };
            }
            return null;
        },
        querySelectorAll() { return []; },
        getElementById() { return null; },
        addEventListener() {},
    };

    await import('../index.js');
    await wait(50);

    eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);

    const request = {
        model: '【梨量】gemini-4-argon',
        messages: [{ role: 'user', content: '继续故事' }],
        stream: false,
        max_tokens: 300,
        seed: null,
        user: '',
        logprobs: false,
        temperature: 0.8,
    };
    eventSource.emit(event_types.CHAT_COMPLETION_SETTINGS_READY, request, {});
    assert.equal(request.stream, true);
    assert.equal(request.max_tokens, 2048);
    assert.equal('seed' in request, false);
    assert.equal('user' in request, false);
    assert.equal('logprobs' in request, false);
    assert.equal(request.temperature, 0.8);

    chat[1] = {
        name: 'Character',
        is_user: false,
        is_system: false,
        mes: '# 雨夜重逢',
    };
    eventSource.emit(event_types.STREAM_TOKEN_RECEIVED, '# 雨夜重逢');
    eventSource.emit(event_types.MESSAGE_RECEIVED, 1, 'normal');
    eventSource.emit(event_types.GENERATION_ENDED);
    await wait(1100);
    assert.deepEqual(continueCalls, ['/continue']);

    eventSource.emit(event_types.GENERATION_STARTED, 'continue', {}, false);
    chat[1].mes = '# 雨夜重逢\n\n他推开门，看见她站在雨里，终于把伞递了过去。';
    eventSource.emit(
        event_types.STREAM_TOKEN_RECEIVED,
        '他推开门，看见她站在雨里，终于把伞递了过去。',
    );
    eventSource.emit(event_types.MESSAGE_RECEIVED, 1, 'continue');
    eventSource.emit(event_types.GENERATION_ENDED);
    await wait(1100);
    assert.deepEqual(continueCalls, ['/continue']);

    chat[0] = {
        name: 'Character',
        is_user: false,
        is_system: false,
        mes: '上一轮正文。\n\nSENTINEL DATA_FILE: OLD\n故事未定\n于December 28, 2026\n记录',
    };
    chat[1].mes += '\n\n于December 29, 2026 8:29 PM\n记录';
    context.extensionSettings.anti_truncation.requireEndingMarker = true;
    context.extensionSettings.anti_truncation.lightweightStatusFix = true;
    eventSource.emit(event_types.GENERATION_STARTED, 'normal', {}, false);
    eventSource.emit(event_types.MESSAGE_RECEIVED, 1, 'normal');
    eventSource.emit(event_types.GENERATION_ENDED);
    await wait(1100);
    assert.equal(rawCalls.length, 1);
    assert.ok(rawCalls[0].prompt.length < 3000);
    assert.match(rawCalls[0].prompt, /状态栏样本 1/);
    assert.match(rawCalls[0].prompt, /每一轮的状态栏都不完全一样/);
    assert.match(rawCalls[0].prompt, /SENTINEL DATA_FILE: OLD/);
    assert.equal((chat[1].mes.match(/记录/g) || []).length, 1);
    assert.match(chat[1].mes, /SENTINEL DATA_FILE: TEST/);
    assert.equal(updatedMessage.messageId, 1);
    assert.equal(savedChat, true);
    assert.deepEqual(continueCalls, ['/continue']);
});
