import {
    analyzeMessage,
    clampNumber,
    continuationMadeNoProgress,
    countVisibleChars,
    dynamicOutputTokenLimit,
    dynamicPromptBudget,
    dynamicStatusTokenLimit,
    modelMatchesFilter,
    slimPromptMessages,
    stripReasoning,
    upsertAdditionalParameter,
    visibleText,
} from './lib/detect.js';

const MODULE_NAME = 'anti_truncation';
const EXTENSION_NAME = '防截断助手';
const VERSION = '1.7.0';
const PROMPT_KEY = 'anti_truncation_guard';

// SillyTavern extension prompt constants. Numeric values are used instead of
// importing private modules so the extension also works when its folder is
// renamed during a GitHub install.
const EXTENSION_PROMPT_IN_CHAT = 1;
const EXTENSION_PROMPT_ROLE_SYSTEM = 0;
const EXTENSION_PROMPT_ROLE_USER = 1;

const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    autoContinue: true,
    detectTitleOnly: true,
    detectIncompleteEnding: true,
    forceTarget: false,
    requireEndingMarker: false,
    endingMarkers: 'SENTINEL DATA_FILE,故事未定',
    lightweightStatusFix: true,
    targetChars: 900,
    maxContinuations: 3,
    continueDelaySeconds: 0.8,
    maxTotalChars: 12000,
    modelFilter: '',

    streamWatchdog: true,
    smoothStreaming: true,
    smoothStreamingSpeed: 88,
    stallSeconds: 45,
    fastFirstToken: false,
    firstTokenTimeoutSeconds: 75,
    firstTokenRetries: 1,
    slimRequestMode: 'on',

    requestGuard: true,
    dynamicTokenLimit: true,
    promptSlimming: true,
    promptTokenBudget: 0,
    minMaxTokens: 2048,
    requestReasoningEffort: 'auto',

    injectPrompt: true,
    promptRole: 'system',
    promptText: [
        '[防截断] 完整写完本轮回复，不要只写标题或在句中停止。',
        '续写时从断点接续，不重复、不解释、不重写标题，结尾落在完整句子上。',
    ].join('\n'),

    applyContextSize: 32768,
    applyMaxTokens: 4096,
    applyReasoningEffort: 'low',
    writeReasoningAdditionalParameter: false,
});

const NUMERIC_LIMITS = Object.freeze({
    targetChars: [0, 20000],
    maxContinuations: [0, 10],
    continueDelaySeconds: [0, 30],
    maxTotalChars: [500, 100000],
    smoothStreamingSpeed: [1, 100],
    stallSeconds: [0, 600],
    firstTokenTimeoutSeconds: [15, 600],
    firstTokenRetries: [0, 3],
    minMaxTokens: [256, 65536],
    promptTokenBudget: [0, 200000],
    applyContextSize: [4096, 262144],
    applyMaxTokens: [256, 65536],
});

const MODEL_FIELD_BY_SOURCE = Object.freeze({
    custom: 'custom_model',
    openai: 'openai_model',
    claude: 'claude_model',
    makersuite: 'google_model',
    google: 'google_model',
    vertexai: 'vertexai_model',
    openrouter: 'openrouter_model',
    deepseek: 'deepseek_model',
    xai: 'xai_model',
    perplexity: 'perplexity_model',
    groq: 'groq_model',
    mistralai: 'mistralai_model',
    cohere: 'cohere_model',
    ai21: 'ai21_model',
    azure_openai: 'azure_openai_model',
    zai: 'zai_model',
    nanogpt: 'nanogpt_model',
    electronhub: 'electronhub_model',
    chutes: 'chutes_model',
    pollinations: 'pollinations_model',
    aimlapi: 'aimlapi_model',
    moonshot: 'moonshot_model',
    siliconflow: 'siliconflow_model',
});

let settings = structuredClone(DEFAULT_SETTINGS);
let initialized = false;
let eventsRegistered = false;
let runtimeDisabled = false;
let panelReady = false;
let lastRenderAt = 0;

const state = {
    generationActive: false,
    generationType: '',
    generationEligible: false,
    startedAt: 0,
    lastTokenAt: 0,
    firstTokenMs: 0,
    firstTokenRetriesUsed: 0,
    firstTokenStopping: false,
    expectingPluginRetry: false,
    requestPromptChars: 0,
    requestPromptTokensApprox: 0,
    requestMessageCount: 0,
    streamChunks: 0,
    streamChars: 0,
    streamText: '',
    lastRequestModel: '',
    userStopped: false,
    manualStopChain: false,
    watchdogStopping: false,
    watchdogTriggered: false,
    expectingPluginContinue: false,
    lightweightStatusFixInProgress: false,
    messageReceivedForGeneration: false,
    generationSnapshot: null,
    evaluationTimer: null,
    watchdogTimer: null,
    status: '待命',
    statusDetail: '等待生成。',
    log: [],
    chain: {
        chatKey: '',
        messageId: -1,
        messageName: '',
        continuations: 0,
        previousText: '',
    },
};

function ctx() {
    return globalThis.SillyTavern?.getContext?.() || {};
}

function eventTypes() {
    const context = ctx();
    return context.event_types || context.eventTypes || {};
}

function toast(type, message) {
    const toastr = globalThis.toastr;
    if (toastr && typeof toastr[type] === 'function') {
        toastr[type](message, EXTENSION_NAME);
    }
}

function nowTime() {
    return new Date().toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
    });
}

function addLog(message) {
    state.log.unshift(`[${nowTime()}] ${message}`);
    state.log = state.log.slice(0, 30);
    renderStatus(true);
    console.info(`[${MODULE_NAME}] ${message}`);
}

function setStatus(status, detail) {
    state.status = status;
    if (detail) state.statusDetail = detail;
    renderStatus(true);
}

function sanitizeSettings(candidate = {}) {
    const merged = { ...structuredClone(DEFAULT_SETTINGS), ...candidate };

    for (const [key, [min, max]] of Object.entries(NUMERIC_LIMITS)) {
        merged[key] = clampNumber(merged[key], DEFAULT_SETTINGS[key], min, max);
    }
    merged.maxContinuations = Math.round(merged.maxContinuations);
    merged.firstTokenRetries = Math.round(merged.firstTokenRetries);

    for (const key of [
        'enabled',
        'autoContinue',
        'detectTitleOnly',
        'detectIncompleteEnding',
        'forceTarget',
        'requireEndingMarker',
        'lightweightStatusFix',
        'streamWatchdog',
        'smoothStreaming',
        'fastFirstToken',
        'requestGuard',
        'dynamicTokenLimit',
        'promptSlimming',
        'injectPrompt',
        'writeReasoningAdditionalParameter',
    ]) {
        merged[key] = Boolean(merged[key]);
    }

    if (!['auto', 'minimal', 'low', 'medium', 'high'].includes(merged.requestReasoningEffort)) {
        merged.requestReasoningEffort = DEFAULT_SETTINGS.requestReasoningEffort;
    }
    if (!['auto', 'low', 'medium', 'high'].includes(merged.applyReasoningEffort)) {
        merged.applyReasoningEffort = DEFAULT_SETTINGS.applyReasoningEffort;
    }
    if (!['on', 'off'].includes(merged.slimRequestMode)) {
        merged.slimRequestMode = DEFAULT_SETTINGS.slimRequestMode;
    }
    if (!['system', 'user'].includes(merged.promptRole)) {
        merged.promptRole = DEFAULT_SETTINGS.promptRole;
    }

    merged.modelFilter = String(merged.modelFilter || '');
    merged.endingMarkers = String(merged.endingMarkers || DEFAULT_SETTINGS.endingMarkers);
    merged.promptText = String(merged.promptText || DEFAULT_SETTINGS.promptText);
    return merged;
}

function loadSettings() {
    const context = ctx();
    context.extensionSettings ||= {};
    const saved = context.extensionSettings[MODULE_NAME] || {};
    settings = sanitizeSettings(saved);
    context.extensionSettings[MODULE_NAME] = settings;
    return settings;
}

function saveSettings() {
    const context = ctx();
    context.extensionSettings ||= {};
    settings = sanitizeSettings(settings);
    context.extensionSettings[MODULE_NAME] = settings;
    context.saveSettingsDebounced?.();
}

function chatKey() {
    const context = ctx();
    return [
        context.chatId ?? '',
        context.groupId ?? '',
        context.characterId ?? '',
        context.name2 ?? '',
    ].join(':');
}

function currentModel(requestModel = '') {
    if (requestModel) return String(requestModel);
    if (state.lastRequestModel) return state.lastRequestModel;

    const chatSettings = ctx().chatCompletionSettings || {};
    const source = String(chatSettings.chat_completion_source || '');
    const field = MODEL_FIELD_BY_SOURCE[source];
    if (field && chatSettings[field]) return String(chatSettings[field]);

    // Provider extensions may expose the selected model under a custom field.
    // The request-ready event remains the authoritative source once a request
    // has been built; this fallback is only for the panel/manual check.
    return String(
        chatSettings.custom_model
        || chatSettings.openai_model
        || chatSettings.google_model
        || chatSettings.claude_model
        || '',
    );
}

function modelAllowed(requestModel = '') {
    return modelMatchesFilter(settings.modelFilter, currentModel(requestModel));
}

function pluginEnabled() {
    return settings.enabled && !runtimeDisabled;
}

function updatePromptInjection() {
    const context = ctx();
    if (typeof context.setExtensionPrompt !== 'function') return;

    const enabled = pluginEnabled() && settings.injectPrompt && settings.promptText.trim();
    const role = settings.promptRole === 'user'
        ? EXTENSION_PROMPT_ROLE_USER
        : EXTENSION_PROMPT_ROLE_SYSTEM;

    try {
        context.setExtensionPrompt(
            PROMPT_KEY,
            enabled ? settings.promptText.trim() : '',
            EXTENSION_PROMPT_IN_CHAT,
            0,
            false,
            role,
        );
    } catch (error) {
        console.warn(`[${MODULE_NAME}] Failed to update prompt injection`, error);
    }
}

function renderSettings() {
    if (!panelReady) return;
    document.querySelectorAll('[data-st-at-setting]').forEach((element) => {
        const key = element.dataset.stAtSetting;
        if (!(key in settings)) return;
        if (element.type === 'checkbox') {
            element.checked = Boolean(settings[key]);
        } else {
            element.value = settings[key];
        }
    });
    renderStatus(true);
}

function renderStatus(force = false) {
    if (!panelReady) return;
    const now = Date.now();
    if (!force && now - lastRenderAt < 250) return;
    lastRenderAt = now;

    const setText = (id, value) => {
        const element = document.getElementById(id);
        if (element) element.textContent = String(value);
    };

    setText('st-at-status-state', state.status);
    const firstTokenText = state.firstTokenMs > 0
        ? `${(state.firstTokenMs / 1000).toFixed(1)}s`
        : state.generationActive && state.startedAt
            ? `${Math.max(0, (now - state.startedAt) / 1000).toFixed(0)}s…`
            : '—';
    setText('st-at-status-first-token', firstTokenText);
    setText('st-at-status-chars', `${state.streamChars} 字`);
    setText(
        'st-at-status-continuations',
        `${state.chain.continuations} / ${settings.maxContinuations}`,
    );
    setText('st-at-status-detail', state.statusDetail);

    const logElement = document.getElementById('st-at-log');
    if (logElement) {
        logElement.textContent = state.log.length ? state.log.join('\n') : '暂无记录。';
    }
}

function resetChain(reason = '') {
    state.chain = {
        chatKey: chatKey(),
        messageId: -1,
        messageName: '',
        continuations: 0,
        previousText: '',
    };
    state.manualStopChain = false;
    state.userStopped = false;
    if (reason) addLog(reason);
    renderStatus(true);
}

function cancelEvaluation() {
    if (state.evaluationTimer) {
        clearTimeout(state.evaluationTimer);
        state.evaluationTimer = null;
    }
}

function scheduleEvaluation(reason, options = {}) {
    cancelEvaluation();
    const delay = options.immediate
        ? 50
        : Math.max(300, settings.continueDelaySeconds * 1000);
    state.evaluationTimer = setTimeout(() => {
        state.evaluationTimer = null;
        void evaluateLatestMessage(reason, options);
    }, delay);
}

function isEligibleGenerationType(type) {
    const normalized = String(type || 'normal').toLowerCase();
    return !['quiet', 'impersonate', 'first_message', 'command', 'extension'].includes(normalized);
}

function onGenerationStarted(type, _options, dryRun) {
    if (dryRun || state.lightweightStatusFixInProgress) return;

    const normalizedType = String(type || 'normal').toLowerCase();
    const pluginContinue = normalizedType === 'continue' && state.expectingPluginContinue;
    const pluginRetry = normalizedType === 'regenerate' && state.expectingPluginRetry;
    state.expectingPluginContinue = false;
    state.expectingPluginRetry = false;

    if (!pluginContinue && !pluginRetry) {
        state.firstTokenRetriesUsed = 0;
        // A fresh user generation, swipe, regenerate or manual Continue starts
        // a new anti-truncation chain with its own paid-retry budget.
        resetChain();
    }

    state.generationActive = true;
    state.generationType = normalizedType;
    state.generationEligible = pluginEnabled() && isEligibleGenerationType(normalizedType);
    state.startedAt = Date.now();
    state.lastTokenAt = 0;
    state.firstTokenMs = 0;
    state.firstTokenStopping = false;
    state.streamChunks = 0;
    state.streamChars = 0;
    state.streamText = '';
    state.watchdogStopping = false;
    state.watchdogTriggered = false;
    state.messageReceivedForGeneration = false;
    const snapshotMessage = latestAssistantMessage();
    state.generationSnapshot = {
        chatLength: Array.isArray(ctx().chat) ? ctx().chat.length : 0,
        messageId: snapshotMessage?.messageId ?? -1,
        messageText: String(snapshotMessage?.message?.mes || ''),
    };

    updatePromptInjection();
    setStatus(
        state.generationEligible ? '生成中' : '生成中（不监控）',
        state.generationEligible
            ? '等待首字；收到正文后开始计算流停滞时间。'
            : `本轮类型为 ${normalizedType}，不自动续写。`,
    );
    startWatchdog();
}

function onStreamToken(payload) {
    if (!state.generationActive || !state.generationEligible) return;

    const text = typeof payload === 'string'
        ? payload
        : String(payload?.text || payload?.token || payload?.content || '');

    state.streamChunks += 1;
    if (text) {
        state.streamText = text;
        state.streamChars = countVisibleChars(text);
    }
    if (state.streamChars > 0) {
        state.lastTokenAt = Date.now();
        if (!state.firstTokenMs && state.startedAt) {
            state.firstTokenMs = state.lastTokenAt - state.startedAt;
            addLog(`首字已到达：${(state.firstTokenMs / 1000).toFixed(1)} 秒。`);
        }
    }
    state.status = '流式接收中';
    state.statusDetail = `已收到 ${state.streamChunks} 个片段，约 ${state.streamChars} 字。`;
    renderStatus(false);
}

function onGenerationStopped() {
    state.generationActive = false;
    stopWatchdog();

    if (state.firstTokenStopping) {
        setStatus('首字卡死', '已停止无首字的请求，准备重新生成。');
        void triggerFirstTokenRetry();
        return;
    }

    if (state.watchdogStopping) {
        setStatus('流已停滞', '已停止卡住的生成，准备从现有正文继续。');
        scheduleEvaluation('watchdog-stopped');
        return;
    }

    state.userStopped = true;
    state.manualStopChain = true;
    cancelEvaluation();
    setStatus('已由用户停止', '本轮不会自动续写；下一次正常生成会重新启用。');
    addLog('检测到用户停止生成，已取消本轮自动续写。');
}

function onGenerationEnded() {
    if (state.lightweightStatusFixInProgress) return;
    const wasEligible = state.generationEligible;
    state.generationActive = false;
    stopWatchdog();
    if (!wasEligible) {
        setStatus('待命', '本轮生成结束。');
        return;
    }
    setStatus('检测中', '生成结束，正在判断回复是否完整。');
    scheduleEvaluation('generation-ended');
}

function onMessageReceived(messageId, type) {
    if (state.lightweightStatusFixInProgress) return;
    if (!isEligibleGenerationType(type || state.generationType)) return;
    state.messageReceivedForGeneration = true;
    // GENERATION_ENDED and MESSAGE_RECEIVED can arrive in either order in
    // different SillyTavern versions. Scheduling is debounced, and evaluation
    // waits until isGenerating() is false.
    scheduleEvaluation('message-received', { messageId });
}

function onChatChanged() {
    cancelEvaluation();
    stopWatchdog();
    state.generationActive = false;
    state.firstTokenStopping = false;
    state.firstTokenRetriesUsed = 0;
    state.lastRequestModel = '';
    resetChain();
    setStatus('待命', '已切换聊天，等待生成。');
    updatePromptInjection();
}

function onChatCompletionSettingsReady(request, requestContext) {
    if (!request || typeof request !== 'object') return;

    const model = String(request.model || requestContext?.model || '');
    if (model) state.lastRequestModel = model;

    if (state.lightweightStatusFixInProgress) return;
    if (!pluginEnabled() || !settings.requestGuard) return;
    if (['quiet', 'impersonate'].includes(state.generationType)) return;
    if (!modelAllowed(model)) return;

    request.stream = true;

    let slimStats = null;
    if (settings.promptSlimming && Array.isArray(request.messages)) {
        slimStats = slimPromptMessages(request.messages, {
            markers: settings.endingMarkers,
            keepStatusBars: 3,
            budgetTokens: 0,
        });
        const budgetTokens = settings.promptTokenBudget > 0
            ? settings.promptTokenBudget
            : dynamicPromptBudget(slimStats.afterTokens);
        if (slimStats.afterTokens > budgetTokens) {
            const budgeted = slimPromptMessages(slimStats.messages, {
                markers: settings.endingMarkers,
                keepStatusBars: 3,
                budgetTokens,
            });
            slimStats = {
                ...budgeted,
                beforeTokens: slimStats.beforeTokens,
                strippedStatusBars: slimStats.strippedStatusBars + budgeted.strippedStatusBars,
                dedupedParagraphs: slimStats.dedupedParagraphs + budgeted.dedupedParagraphs,
                budgetTokens,
            };
        } else {
            slimStats = { ...slimStats, budgetTokens };
        }
        request.messages = slimStats.messages;
    }

    const messages = Array.isArray(request.messages) ? request.messages : [];
    state.requestMessageCount = messages.length;
    state.requestPromptChars = messages.reduce((total, message) => {
        if (typeof message?.content === 'string') return total + message.content.length;
        if (!Array.isArray(message?.content)) return total;
        return total + message.content.reduce(
            (sum, part) => sum + String(part?.text || '').length,
            0,
        );
    }, 0);
    const promptTextForEstimate = messages.map(message => {
        if (typeof message?.content === 'string') return message.content;
        if (!Array.isArray(message?.content)) return '';
        return message.content.map(part => String(part?.text || '')).join('');
    }).join('\n');
    const cjkChars = (promptTextForEstimate.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    state.requestPromptTokensApprox = Math.round(
        cjkChars + Math.max(0, state.requestPromptChars - cjkChars) / 4,
    );

    if (settings.slimRequestMode === 'on') {
        // Remove only empty optional fields. Model, messages and every
        // quality-related sampling parameter are left untouched.
        for (const [key, value] of Object.entries(request)) {
            if (key === 'model' || key === 'messages') continue;
            if (value === null || value === undefined || value === '') {
                delete request[key];
            }
        }
        if (request.logprobs === false) delete request.logprobs;
        if (request.top_logprobs === 0) delete request.top_logprobs;
    }

    const recentAssistantTexts = (Array.isArray(ctx().chat) ? ctx().chat : [])
        .filter(message => message && !message.is_user && !message.is_system)
        .slice(-8)
        .map(message => String(message.mes || ''));
    const dynamicLimit = settings.dynamicTokenLimit
        ? dynamicOutputTokenLimit(recentAssistantTexts, {
            baseline: settings.minMaxTokens,
            maximum: 16384,
        })
        : { limit: settings.minMaxTokens, referenceTokens: 0, sampleCount: 0 };
    const floor = dynamicLimit.limit;
    let raised = false;
    if (Number.isFinite(Number(request.max_tokens))) {
        const next = Math.max(Number(request.max_tokens), floor);
        raised ||= next !== Number(request.max_tokens);
        request.max_tokens = next;
    }
    if (Number.isFinite(Number(request.max_completion_tokens))) {
        const next = Math.max(Number(request.max_completion_tokens), floor);
        raised ||= next !== Number(request.max_completion_tokens);
        request.max_completion_tokens = next;
    }
    if (request.max_tokens == null && request.max_completion_tokens == null) {
        request.max_tokens = floor;
        raised = true;
    }

    if (settings.requestReasoningEffort !== 'auto') {
        request.reasoning_effort = settings.requestReasoningEffort;
    }

    addLog(
        `请求防截断已生效：stream=true，输出额度 ${floor}`
        + `${settings.dynamicTokenLimit
            ? `（按最近 ${dynamicLimit.sampleCount} 条回复自动计算，参考约 ${dynamicLimit.referenceTokens} tokens）`
            : ''}`
        + `${raised ? '（已抬高）' : ''}`
        + `${settings.requestReasoningEffort !== 'auto'
            ? `，reasoning_effort=${settings.requestReasoningEffort}`
            : ''}${slimStats && slimStats.afterTokens < slimStats.beforeTokens
            ? `；提示词瘦身 ${slimStats.beforeTokens}→${slimStats.afterTokens} tokens（去旧状态栏 ${slimStats.strippedStatusBars} 个、去重复段 ${slimStats.dedupedParagraphs} 段、裁旧消息 ${slimStats.trimmedMessages} 条，预算 ${slimStats.budgetTokens}）`
            : ''}；请求约 ${state.requestMessageCount} 条消息 / ${state.requestPromptChars} 字 / ${state.requestPromptTokensApprox} tokens。`,
    );
    if (state.requestPromptTokensApprox > settings.applyContextSize * 0.92) {
        addLog(`警告：请求约 ${state.requestPromptTokensApprox} tokens，已接近或超过 Context Size ${settings.applyContextSize}，强制提示词可能被酒馆截断。`);
        toast('warning', '提示词已接近上下文上限，请提高 Context Size。');
    }
}

function startWatchdog() {
    stopWatchdog();
    state.watchdogTimer = setInterval(checkWatchdog, 1000);
}

function stopWatchdog() {
    if (state.watchdogTimer) {
        clearInterval(state.watchdogTimer);
        state.watchdogTimer = null;
    }
}

function stopCurrentGeneration() {
    const context = ctx();
    try {
        if (typeof context.stopGeneration === 'function') {
            context.stopGeneration();
        } else {
            document.querySelector('#mes_stop, .mes_stop')?.click();
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] stopGeneration failed`, error);
    }
}

function checkWatchdog() {
    if (!pluginEnabled() || !state.generationActive || !state.generationEligible) return;
    renderStatus(true);

    const now = Date.now();
    if (
        settings.fastFirstToken
        && settings.firstTokenRetries > 0
        && state.firstTokenRetriesUsed < settings.firstTokenRetries
        && !state.firstTokenStopping
        && state.streamChars <= 0
        && state.startedAt
        && now - state.startedAt >= settings.firstTokenTimeoutSeconds * 1000
        && modelAllowed()
    ) {
        state.firstTokenStopping = true;
        setStatus(
            '首字卡死',
            `${settings.firstTokenTimeoutSeconds} 秒仍无正文，正在停止并重新生成。`,
        );
        addLog(`首字看门狗触发：${settings.firstTokenTimeoutSeconds} 秒无正文。`);
        toast('warning', '首字等待超时，正在自动重试一次。');
        stopCurrentGeneration();
        setTimeout(() => {
            if (state.firstTokenStopping) void triggerFirstTokenRetry();
        }, 5000);
        return;
    }

    if (
        !settings.streamWatchdog
        || !settings.autoContinue
        || settings.stallSeconds <= 0
        || state.watchdogTriggered
        || !state.lastTokenAt
        || state.streamChars <= 0
        || !modelAllowed()
    ) {
        return;
    }

    const stalledFor = now - state.lastTokenAt;
    if (stalledFor < settings.stallSeconds * 1000) return;

    state.watchdogTriggered = true;
    state.watchdogStopping = true;
    setStatus('流已停滞', `正文已 ${settings.stallSeconds} 秒没有新片段，正在停止并续写。`);
    addLog(`流式看门狗触发：${settings.stallSeconds} 秒无新片段。`);
    stopCurrentGeneration();

    // If a SillyTavern fork does not emit GENERATION_STOPPED, still evaluate.
    // Evaluation itself waits while isGenerating() remains true.
    setTimeout(() => {
        if (state.watchdogStopping) scheduleEvaluation('watchdog-timeout');
    }, 5000);
}

function latestAssistantMessage(preferredId) {
    const chat = ctx().chat || [];
    if (!Array.isArray(chat) || chat.length === 0) return null;

    const isAssistant = message => message && !message.is_user && !message.is_system;

    if (Number.isInteger(preferredId) && isAssistant(chat[preferredId])) {
        const hasLaterVisibleMessage = chat
            .slice(preferredId + 1)
            .some(message => message && !message.is_system);
        if (!hasLaterVisibleMessage) {
            return { message: chat[preferredId], messageId: preferredId };
        }
    }

    for (let index = chat.length - 1; index >= 0; index -= 1) {
        const message = chat[index];
        if (!message || message.is_system) continue;
        if (!isAssistant(message)) return null;
        return { message, messageId: index };
    }
    return null;
}

async function executeSlashCommand(command) {
    const context = ctx();
    let result;
    if (typeof context.executeSlashCommandsWithOptions === 'function') {
        result = await context.executeSlashCommandsWithOptions(command, {
            handleParserErrors: true,
            handleExecutionErrors: true,
            source: MODULE_NAME,
        });
    } else {
        const slashModule = await import('../../../slash-commands.js');
        result = await slashModule.executeSlashCommandsWithOptions(command, {
            handleParserErrors: true,
            handleExecutionErrors: true,
            source: MODULE_NAME,
        });
    }
    if (result?.isError) {
        throw new Error(result.errorMessage || `${command} command failed`);
    }
    return result;
}

async function triggerFirstTokenRetry() {
    if (!state.firstTokenStopping) return;
    state.firstTokenStopping = false;
    state.firstTokenRetriesUsed += 1;
    state.expectingPluginRetry = true;
    setStatus(
        '首字重试中',
        `正在重新生成（${state.firstTokenRetriesUsed} / ${settings.firstTokenRetries}），模型和参数不变。`,
    );
    addLog(`首字卡死，自动重新生成第 ${state.firstTokenRetriesUsed} 次。`);
    try {
        await executeSlashCommand('/regenerate');
    } catch (error) {
        state.expectingPluginRetry = false;
        setStatus('首字重试失败', `重新生成未能启动：${error?.message || error}`);
        addLog(`首字重试启动失败：${error?.message || error}`);
        toast('error', '首字重试启动失败，请看防截断助手面板记录。');
    }
}

async function triggerContinue(analysis, messageId) {
    state.chain.continuations += 1;
    state.chain.messageId = messageId;
    state.expectingPluginContinue = true;

    setStatus(
        '自动续写中',
        `${analysis.reason}。正在进行第 ${state.chain.continuations} / ${settings.maxContinuations} 次续写。`,
    );
    addLog(`检测到截断：${analysis.reason}；自动 Continue 第 ${state.chain.continuations} 次。`);
    toast('info', `检测到回复截断，正在自动续写（${state.chain.continuations}/${settings.maxContinuations}）`);

    try {
        await executeSlashCommand('/continue');
    } catch (error) {
        state.expectingPluginContinue = false;
        state.manualStopChain = true;
        setStatus('续写失败', `Continue 未能启动：${error?.message || error}`);
        addLog(`自动续写启动失败：${error?.message || error}`);
        toast('error', '自动续写启动失败，请看防截断助手面板记录。');
    } finally {
        renderStatus(true);
    }
}


function statusBarMarkers() {
    return String(settings.endingMarkers || '')
        .split(/[,，\n]/)
        .map(marker => marker.trim())
        .filter(Boolean);
}

function extractStatusBar(text) {
    const visible = visibleText(text || '');
    const positions = statusBarMarkers()
        .map(marker => visible.lastIndexOf(marker))
        .filter(position => position >= 0);
    if (positions.length === 0) return '';

    let start = Math.min(...positions);
    const before = visible.slice(0, start);
    const lines = before.split(/\r?\n/);
    // Keep a short decorative header / separator / code fence that belongs
    // to the status block instead of starting exactly at the marker.
    let includedLines = 0;
    for (let index = lines.length - 1; index >= 0 && includedLines < 3; index -= 1) {
        const line = lines[index].trim();
        if (!line) continue;
        if (/^(?:```|~~~|[-=*_─━]{3,}|<[^>]+>|\[[^\]]+\]|【[^】]+】)$/.test(line)) {
            start = before.lastIndexOf(lines[index]);
            includedLines += 1;
            continue;
        }
        break;
    }
    return visible.slice(start).trim().slice(0, 3000);
}

function statusBarExamples(beforeMessageId, limit = 3) {
    const chat = Array.isArray(ctx().chat) ? ctx().chat : [];
    const examples = [];
    for (let index = Math.min(beforeMessageId - 1, chat.length - 1); index >= 0; index -= 1) {
        const message = chat[index];
        if (!message || message.is_user || message.is_system) continue;
        const statusBar = extractStatusBar(message.mes || '');
        if (statusBar) examples.push(statusBar);
        if (examples.length >= limit) break;
    }
    return examples.reverse();
}

function recentConversationContext(messageId) {
    const chat = Array.isArray(ctx().chat) ? ctx().chat : [];
    return chat
        .slice(Math.max(0, messageId - 5), messageId)
        .map(message => {
            const role = message.is_user ? '用户' : (message.name || '角色');
            return `${role}：${visibleText(message.mes || '').slice(-1600)}`;
        })
        .join('\n\n');
}

function stripPartialStatusTail(text) {
    return String(text || '')
        .replace(/\n{1,3}(?:于\s*)?(?:\d{4}[-年/]\d{1,2}[-月/]\d{1,2}日?|[A-Z][a-z]+ \d{1,2}, \d{4})[^\n]{0,40}\n\s*记录\s*$/i, '')
        .replace(/\n{2,}\s*记录\s*$/, '')
        .trimEnd();
}

async function appendLightweightStatusBar(message, messageId) {
    const context = ctx();
    if (typeof context.generateRaw !== 'function') return false;

    const currentReply = visibleText(message.mes || '').slice(-6000);
    const examples = statusBarExamples(messageId, 3);
    const recentContext = recentConversationContext(messageId);
    const prompt = [
        '下面是最近几轮回复结尾的状态栏。每一轮的状态栏都不完全一样：字段、数值、日期和记录内容会随剧情变化。',
        '请先从这些样本中自动识别不变的版式、字段顺序和写法，再根据最近上文与本轮回复推断本轮应有的新值。不要照抄旧日期、旧数值或旧记录。',
        examples.length
            ? examples.map((example, index) => `\n【状态栏样本 ${index + 1}】\n${example}`).join('\n')
            : '\n【状态栏样本】\n结尾状态栏必须包含 SENTINEL DATA_FILE、故事未定和记录。',
        recentContext ? `\n【最近上文】\n${recentContext}` : '',
        `\n【本轮回复】\n${currentReply}`,
        '\n只输出本轮完整状态栏本身。保持样本的版式、字段顺序、符号和语言；字段值必须按本轮剧情更新。不要续写剧情，不要解释，不要重复正文。',
    ].filter(Boolean).join('\n');

    state.lightweightStatusFixInProgress = true;
    setStatus('轻量补状态栏', '正在从最近几轮状态栏自动识别版式，并按本轮上文更新字段。');
    addLog('检测到缺状态栏，改用轻量补写，避免整段上下文 Continue。');
    try {
        const result = await context.generateRaw({
            prompt,
            systemPrompt: '你只负责补写角色扮演回复结尾的状态栏。严格沿用给出的格式，只输出状态栏。',
            responseLength: dynamicStatusTokenLimit(examples),
        });
        const statusBar = visibleText(stripReasoning(String(result || ''))).trim();
        const markers = statusBarMarkers();
        if (!statusBar || !markers.some(marker => statusBar.includes(marker))) {
            addLog('轻量补状态栏未返回有效状态栏，已停止，不再整段重发。');
            setStatus('状态栏未补上', '轻量请求没有返回有效状态栏，已停止以免继续烧时间和费用。');
            return true;
        }
        message.mes = `${stripPartialStatusTail(message.mes)}\n\n${statusBar}`;
        if (typeof context.updateMessageBlock === 'function') {
            context.updateMessageBlock(messageId, message);
        }
        if (typeof context.saveChatConditional === 'function') {
            await context.saveChatConditional();
        }
        state.streamChars = countVisibleChars(message.mes);
        setStatus('回复完整', '状态栏已轻量补上。');
        addLog('状态栏已轻量补上，未重发整段上下文。');
        return true;
    } catch (error) {
        addLog(`轻量补状态栏失败：${error?.message || error}。已停止，不再整段重发。`);
        setStatus('状态栏补写失败', '上游请求失败，已停止自动重试。');
        return true;
    } finally {
        state.lightweightStatusFixInProgress = false;
        renderStatus(true);
    }
}

async function evaluateLatestMessage(reason, options = {}) {
    const manual = Boolean(options.manual);

    if (!pluginEnabled()) {
        setStatus('已关闭', '防截断助手当前未启用。');
        return;
    }
    if (!settings.autoContinue && !manual) {
        setStatus('仅检测', '自动续写已关闭；可在面板中手动检测上一条。');
        return;
    }
    if ((state.manualStopChain || state.userStopped) && !manual) {
        setStatus('本轮已停止', '用户已停止本轮自动续写。');
        return;
    }
    if (!modelAllowed()) {
        setStatus('模型不匹配', `当前模型不在启用名单中：${currentModel() || '未知模型'}`);
        return;
    }

    const context = ctx();
    if (typeof context.isGenerating === 'function' && context.isGenerating()) {
        scheduleEvaluation(`${reason}-waiting`, options);
        return;
    }

    const found = latestAssistantMessage(options.messageId);
    if (!found) {
        setStatus('待命', '没有可检测的最新 AI 回复。');
        return;
    }

    const { message, messageId } = found;

    // Some SillyTavern versions emit GENERATION_ENDED before the finished
    // message is committed to context.chat. Do not judge the previous reply
    // while waiting for MESSAGE_RECEIVED / the chat array to change.
    if (!manual && state.generationSnapshot && !state.messageReceivedForGeneration) {
        const snapshot = state.generationSnapshot;
        const chatLength = Array.isArray(context.chat) ? context.chat.length : 0;
        const unchanged = chatLength === snapshot.chatLength
            && messageId === snapshot.messageId
            && String(message.mes || '') === snapshot.messageText;
        if (unchanged && Date.now() - state.startedAt < 10000) {
            scheduleEvaluation(`${reason}-waiting-for-message`, options);
            return;
        }
    }

    const key = chatKey();
    if (state.chain.chatKey !== key || state.chain.messageId !== messageId) {
        // A different assistant message starts a fresh retry budget. During a
        // Continue, SillyTavern appends to the same message index.
        state.chain = {
            chatKey: key,
            messageId,
            messageName: String(message.name || ''),
            continuations: manual ? 0 : state.chain.continuations,
            previousText: '',
        };
        if (!manual && state.generationType !== 'continue') {
            state.chain.continuations = 0;
        }
    }

    const text = String(message.mes || '');
    state.streamChars = countVisibleChars(text);

    if (
        state.chain.previousText
        && continuationMadeNoProgress(state.chain.previousText, text)
    ) {
        state.manualStopChain = true;
        setStatus('续写无进展', '上一次续写几乎没有新增正文，或只是重复了结尾，已停止重试以避免浪费费用。');
        addLog('续写无进展，已停止本轮自动续写。');
        toast('warning', '续写没有新增正文，已停止自动重试。');
        return;
    }

    const analysis = analyzeMessage(text, {
        targetChars: settings.targetChars,
        forceTarget: settings.forceTarget,
        detectTitleOnly: settings.detectTitleOnly,
        detectIncompleteEnding: settings.detectIncompleteEnding,
        maxTotalChars: settings.maxTotalChars,
        requireEndingMarker: settings.requireEndingMarker,
        endingMarkers: settings.endingMarkers,
    });

    if (!analysis.shouldContinue) {
        state.watchdogStopping = false;
        setStatus('回复完整', `${analysis.reason}。当前约 ${analysis.visibleChars} 字。`);
        addLog(`检测完成：${analysis.reason}（${analysis.visibleChars} 字）。`);
        return;
    }

    if (state.chain.continuations >= settings.maxContinuations) {
        state.watchdogStopping = false;
        setStatus(
            '已达续写上限',
            `${analysis.reason}；已续写 ${state.chain.continuations} 次，不再自动重试。`,
        );
        addLog(`仍疑似截断，但已达到 ${settings.maxContinuations} 次续写上限。`);
        toast('warning', '回复仍疑似截断，但已达到自动续写上限。');
        return;
    }

    if (
        analysis.code === 'missing-ending-marker'
        && settings.lightweightStatusFix
    ) {
        state.chain.continuations += 1;
        state.watchdogStopping = false;
        if (await appendLightweightStatusBar(message, messageId)) return;
    }

    state.chain.previousText = text;
    state.watchdogStopping = false;
    await triggerContinue(analysis, messageId);
}

function setDomValue(selector, value) {
    const element = document.querySelector(selector);
    if (!element) return false;

    if (element.type === 'checkbox') {
        element.checked = Boolean(value);
    } else {
        element.value = value;
    }
    element.dispatchEvent(new Event('input', { bubbles: true }));
    element.dispatchEvent(new Event('change', { bubbles: true }));
    globalThis.jQuery?.(element).trigger('input').trigger('change');
    return true;
}

function applyRecommendedSettings() {
    const context = ctx();
    const applied = [];
    const mainApi = String(context.mainApi || 'openai');

    if (mainApi === 'openai') {
        const chatSettings = context.chatCompletionSettings;
        if (chatSettings && typeof chatSettings === 'object') {
            chatSettings.openai_max_context = settings.applyContextSize;
            chatSettings.openai_max_tokens = settings.applyMaxTokens;
            chatSettings.stream_openai = true;
            chatSettings.reasoning_effort = settings.applyReasoningEffort;
        }

        if (setDomValue('#openai_max_context', settings.applyContextSize)) applied.push('Context Size');
        if (setDomValue('#openai_max_tokens', settings.applyMaxTokens)) applied.push('Max Response Length');
        if (setDomValue('#stream_openai', true)) applied.push('Streaming');
        if (setDomValue('#openai_reasoning_effort', settings.applyReasoningEffort)) {
            applied.push('Reasoning Effort');
        }

        if (
            settings.writeReasoningAdditionalParameter
            && settings.applyReasoningEffort !== 'auto'
        ) {
            const existing = chatSettings?.custom_include_body
                ?? document.querySelector('#custom_include_body')?.value
                ?? '';
            const updated = upsertAdditionalParameter(
                existing,
                'reasoning_effort',
                settings.applyReasoningEffort,
            );
            if (updated.changed) {
                if (chatSettings) chatSettings.custom_include_body = updated.text;
                setDomValue('#custom_include_body', updated.text);
                applied.push('Additional Parameters');
            } else {
                toast('warning', 'Additional Parameters 不是有效的 YAML/JSON，未自动修改。');
                addLog('Additional Parameters 格式无法安全解析，未写入 reasoning_effort。');
            }
        }
    } else {
        if (setDomValue('#max_context', settings.applyContextSize)) applied.push('Context Size');
        if (setDomValue('#amount_gen', settings.applyMaxTokens)) applied.push('Response Length');

        const streamingSelectors = [
            '#streaming_textgenerationwebui',
            '#streaming_kobold',
            '#streaming_novel',
            '#streaming_horde',
        ];
        if (streamingSelectors.some(selector => setDomValue(selector, true))) {
            applied.push('Streaming');
        }
    }

    if (settings.smoothStreaming) {
        if (setDomValue('#smooth_streaming', true)) applied.push('平滑流式');
        if (setDomValue('#smooth_streaming_speed', settings.smoothStreamingSpeed)) {
            applied.push(`出字速度 ${settings.smoothStreamingSpeed}`);
        }
        setDomValue('#streaming_fps', 30);
    }

    context.saveSettingsDebounced?.();
    const summary = applied.length
        ? `已应用：${applied.join('、')}。`
        : '没有找到可修改的酒馆设置控件，请确认当前 API 类型。';
    setStatus('设置已应用', summary);
    addLog(summary);
    toast(applied.length ? 'success' : 'warning', summary);
    return applied;
}

function applyArgonPreset() {
    settings = sanitizeSettings({
        ...settings,
        enabled: true,
        autoContinue: true,
        detectTitleOnly: true,
        detectIncompleteEnding: true,
        forceTarget: false,
        requireEndingMarker: true,
        endingMarkers: 'SENTINEL DATA_FILE,故事未定',
        lightweightStatusFix: true,
        targetChars: 1200,
        maxContinuations: 3,
        continueDelaySeconds: 0.8,
        maxTotalChars: 12000,
        modelFilter: 'argon',
        streamWatchdog: true,
        smoothStreaming: true,
        smoothStreamingSpeed: 88,
        stallSeconds: 45,
        fastFirstToken: false,
        firstTokenTimeoutSeconds: 180,
        firstTokenRetries: 0,
        slimRequestMode: 'on',
        requestGuard: true,
        dynamicTokenLimit: true,
        promptSlimming: true,
        promptTokenBudget: 0,
        minMaxTokens: 2048,
        requestReasoningEffort: 'low',
        injectPrompt: true,
        promptRole: 'system',
        applyContextSize: 200000,
        promptText: [
            '[防截断] 完整写完本轮回复，不要只写标题或在句中停止。',
            '每轮结尾必须带状态栏（SENTINEL DATA_FILE / 故事未定 / 记录）。',
            '续写时从断点接续，不重复、不解释；若正文已完整但缺状态栏，只补状态栏，不要续写剧情。',
        ].join('\n'),
        applyMaxTokens: 4096,
        applyReasoningEffort: 'low',
        writeReasoningAdditionalParameter: false,
    });
    saveSettings();
    renderSettings();
    updatePromptInjection();
    resetChain();
    applyRecommendedSettings();
    addLog('已载入梨量 Argon 推荐：Context 200000，提示词预算按上文自动计算，目标 1200 字，状态栏轻量补写，首字重试关闭。');
    toast('success', '梨量 Argon 推荐设置已应用。');
}


function applySpeedPreset() {
    settings = sanitizeSettings({
        ...settings,
        enabled: true,
        autoContinue: true,
        detectTitleOnly: true,
        detectIncompleteEnding: true,
        forceTarget: false,
        requireEndingMarker: true,
        endingMarkers: 'SENTINEL DATA_FILE,故事未定',
        lightweightStatusFix: true,
        targetChars: 1000,
        maxContinuations: 2,
        continueDelaySeconds: 0.8,
        maxTotalChars: 12000,
        modelFilter: '',
        streamWatchdog: true,
        smoothStreaming: true,
        smoothStreamingSpeed: 88,
        stallSeconds: 45,
        fastFirstToken: false,
        firstTokenTimeoutSeconds: 180,
        firstTokenRetries: 0,
        slimRequestMode: 'on',
        requestGuard: true,
        dynamicTokenLimit: true,
        promptSlimming: true,
        promptTokenBudget: 0,
        minMaxTokens: 2048,
        requestReasoningEffort: 'minimal',
        injectPrompt: true,
        promptRole: 'system',
        applyContextSize: 200000,
        promptText: [
            '[防截断] 完整写完本轮回复，不要只写标题或在句中停止。',
            '每轮结尾必须带状态栏（SENTINEL DATA_FILE / 故事未定 / 记录）。',
            '续写时从断点接续，不重复、不解释；若正文已完整但缺状态栏，只补状态栏，不要续写剧情。',
        ].join('\n'),
        applyMaxTokens: 4096,
        applyReasoningEffort: 'low',
        writeReasoningAdditionalParameter: false,
    });
    saveSettings();
    renderSettings();
    updatePromptInjection();
    resetChain();
    applyRecommendedSettings();
    addLog('已载入极速模式：token 预算按上文自动计算，Reasoning minimal，旧状态栏和重复段自动瘦身。');
    toast('success', '极速模式已应用。');
}

function extensionFolderName() {
    try {
        const parts = new URL(import.meta.url).pathname.split('/').filter(Boolean);
        const extensionsIndex = parts.lastIndexOf('extensions');
        if (extensionsIndex >= 0 && parts[extensionsIndex + 1] === 'third-party') {
            return decodeURIComponent(parts[extensionsIndex + 2] || '');
        }
        return decodeURIComponent(parts.at(-2) || '');
    } catch {
        return '';
    }
}

async function checkForUpdate(button) {
    const folder = extensionFolderName();
    if (!folder) {
        toast('error', '无法识别插件目录，请在扩展管理中更新。');
        return;
    }
    const originalText = button?.textContent || '检查更新';
    if (button) {
        button.disabled = true;
        button.textContent = '更新中…';
    }
    try {
        const headers = ctx().getRequestHeaders?.() || { 'Content-Type': 'application/json' };
        let lastError = '';
        for (const global of [false, true]) {
            const response = await fetch('/api/extensions/update', {
                method: 'POST',
                headers,
                body: JSON.stringify({ extensionName: `/${folder}`, global }),
            });
            if (!response.ok) {
                lastError = await response.text();
                continue;
            }
            const data = await response.json();
            if (data.isUpToDate) {
                toast('success', '已经是最新版。');
                addLog('检查更新完成：已经是最新版。');
            } else {
                toast('success', '更新完成，正在刷新酒馆。');
                addLog(`插件已更新${data.shortCommitHash ? `到 ${data.shortCommitHash}` : ''}，正在刷新。`);
                setTimeout(() => globalThis.location?.reload(), 900);
            }
            return;
        }
        throw new Error(lastError || '更新接口无响应');
    } catch (error) {
        toast('error', '一键更新失败，请在扩展管理中更新。');
        addLog(`一键更新失败：${error?.message || error}`);
    } finally {
        if (button) {
            button.disabled = false;
            button.textContent = originalText;
        }
    }
}

function bindPanel() {
    document.querySelectorAll('[data-st-at-setting]').forEach((element) => {
        const handler = () => {
            const key = element.dataset.stAtSetting;
            if (!(key in DEFAULT_SETTINGS)) return;

            if (element.type === 'checkbox') {
                settings[key] = element.checked;
            } else if (typeof DEFAULT_SETTINGS[key] === 'number') {
                settings[key] = Number(element.value);
            } else {
                settings[key] = element.value;
            }

            saveSettings();
            renderStatus(true);
            updatePromptInjection();
        };
        element.addEventListener('input', handler);
        element.addEventListener('change', handler);
    });

    document.getElementById('st-at-argon-preset')?.addEventListener('click', applyArgonPreset);
    document.getElementById('st-at-speed-preset')?.addEventListener('click', applySpeedPreset);
    document.getElementById('st-at-update')?.addEventListener('click', event => {
        void checkForUpdate(event.currentTarget);
    });
    document.getElementById('st-at-apply-recommended')?.addEventListener('click', applyRecommendedSettings);

    document.getElementById('st-at-check-now')?.addEventListener('click', () => {
        state.manualStopChain = false;
        state.userStopped = false;
        state.chain.continuations = 0;
        state.chain.previousText = '';
        scheduleEvaluation('manual', { manual: true, immediate: true });
    });

    document.getElementById('st-at-stop-chain')?.addEventListener('click', () => {
        state.manualStopChain = true;
        cancelEvaluation();
        setStatus('本轮已停止', '不会再自动续写当前回复；正在生成的文字不会被强制停止。');
        addLog('用户在面板中停止了本轮自动续写。');
    });

    document.getElementById('st-at-reset')?.addEventListener('click', () => {
        settings = structuredClone(DEFAULT_SETTINGS);
        saveSettings();
        renderSettings();
        updatePromptInjection();
        resetChain();
        setStatus('待命', '插件设置已恢复默认。');
        addLog('插件设置已恢复默认。');
        toast('success', '防截断助手已恢复默认设置。');
    });
}

async function loadPanel() {
    if (document.getElementById('st-anti-truncation-settings')) {
        panelReady = true;
        return;
    }

    const target = document.querySelector('#extensions_settings2')
        || document.querySelector('#extensions_settings');
    if (!target) throw new Error('找不到 SillyTavern 扩展设置面板');

    const settingsUrl = new URL('./settings.html', import.meta.url);
    settingsUrl.searchParams.set('v', VERSION);
    const response = await fetch(settingsUrl);
    if (!response.ok) {
        throw new Error(`settings.html 加载失败（HTTP ${response.status}）`);
    }

    target.insertAdjacentHTML('beforeend', await response.text());
    panelReady = true;
    bindPanel();
    renderSettings();
}

function registerEvents() {
    if (eventsRegistered) return;
    const context = ctx();
    const events = eventTypes();
    const source = context.eventSource;
    if (!source?.on) throw new Error('SillyTavern eventSource 不可用');

    const on = (eventName, handler) => {
        if (eventName) source.on(eventName, handler);
    };

    on(events.GENERATION_STARTED || 'generation_started', onGenerationStarted);
    on(events.STREAM_TOKEN_RECEIVED || 'stream_token_received', onStreamToken);
    on(events.GENERATION_STOPPED || 'generation_stopped', onGenerationStopped);
    on(events.GENERATION_ENDED || 'generation_ended', onGenerationEnded);
    on(events.MESSAGE_RECEIVED || 'message_received', onMessageReceived);
    on(events.CHAT_CHANGED || 'chat_id_changed', onChatChanged);
    on(
        events.CHAT_COMPLETION_SETTINGS_READY || 'chat_completion_settings_ready',
        onChatCompletionSettingsReady,
    );
    on(events.PRESET_CHANGED || 'preset_changed', () => {
        state.lastRequestModel = '';
        updatePromptInjection();
    });
    eventsRegistered = true;
}

async function init() {
    runtimeDisabled = false;
    if (initialized) {
        updatePromptInjection();
        return;
    }
    initialized = true;

    try {
        loadSettings();
        registerEvents();
        await loadPanel();
        updatePromptInjection();
        setStatus('待命', `v${VERSION} 已加载，等待生成。`);
        addLog(`防截断助手 v${VERSION} 已加载。`);
    } catch (error) {
        initialized = false;
        console.error(`[${MODULE_NAME}] Initialization failed`, error);
        toast('error', `防截断助手加载失败：${error?.message || error}`);
    }
}

export async function onActivate() {
    await init();
}

export async function onEnable() {
    runtimeDisabled = false;
    await init();
}

export function onDisable() {
    runtimeDisabled = true;
    state.firstTokenStopping = false;
    cancelEvaluation();
    stopWatchdog();
    const context = ctx();
    context.setExtensionPrompt?.(
        PROMPT_KEY,
        '',
        EXTENSION_PROMPT_IN_CHAT,
        0,
        false,
        EXTENSION_PROMPT_ROLE_SYSTEM,
    );
}

const contextAtLoad = ctx();
const eventsAtLoad = eventTypes();
if (contextAtLoad.eventSource?.on && eventsAtLoad.APP_READY) {
    contextAtLoad.eventSource.on(eventsAtLoad.APP_READY, () => {
        setTimeout(() => void init(), 0);
    });
}

if (globalThis.jQuery) {
    globalThis.jQuery(() => {
        setTimeout(() => void init(), 0);
    });
} else if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => void init(), { once: true });
} else {
    setTimeout(() => void init(), 0);
}
