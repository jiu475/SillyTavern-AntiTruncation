/**
 * Pure truncation-detection helpers.
 *
 * This module intentionally has no SillyTavern imports so it can be unit
 * tested with Node and reused by the browser extension entry point.
 */

const REASONING_BLOCKS = [
    /<think\b[^>]*>[\s\S]*?<\/think\s*>/gi,
    /<thinking\b[^>]*>[\s\S]*?<\/thinking\s*>/gi,
    /<reasoning\b[^>]*>[\s\S]*?<\/reasoning\s*>/gi,
    /<analysis\b[^>]*>[\s\S]*?<\/analysis\s*>/gi,
];

const UNCLOSED_REASONING = /<(?:think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*$/i;

const TITLE_PATTERNS = [
    /^#{1,6}\s+\S+/,
    /^《[^》]{1,80}》$/,
    /^【[^】]{1,80}】$/,
    /^\*\*[^*]{1,80}\*\*$/,
    /^第[0-9一二三四五六七八九十百千零〇两]+[章节回幕卷集][\s:：、.-]*\S*/,
    /^(?:标题|题目|章节)\s*[:：]\s*\S+/,
];

const COMPLETE_ENDINGS = new Set([
    '。', '！', '？', '!', '?', '…', '.', '」', '』', '）', ')', '】', '》',
    '”', '’', '"', "'", '～', '~', '♪', '♡', '♥',
]);

const INCOMPLETE_ENDINGS = new Set([
    '，', ',', '、', '：', ':', '；', ';', '—', '–', '-', '·', '/', '\\', '|',
    '（', '(', '[', '【', '《', '「', '『', '“', '‘', '<', '=', '+', '*',
]);

const BRACKET_PAIRS = [
    ['(', ')'],
    ['[', ']'],
    ['{', '}'],
    ['（', '）'],
    ['【', '】'],
    ['《', '》'],
    ['「', '」'],
    ['『', '』'],
    ['“', '”'],
    ['‘', '’'],
];

export function clampNumber(value, fallback, min, max) {
    const number = Number(value);
    if (!Number.isFinite(number)) return fallback;
    return Math.min(max, Math.max(min, number));
}

export function stripReasoning(text = '') {
    let result = String(text ?? '');
    for (const pattern of REASONING_BLOCKS) {
        result = result.replace(pattern, '');
    }
    return result.replace(UNCLOSED_REASONING, '');
}

export function visibleText(text = '') {
    return stripReasoning(text)
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim();
}

export function countVisibleChars(text = '') {
    return [...visibleText(text).replace(/\s/g, '')].length;
}

function nonEmptyLines(text) {
    return text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
}

export function isTitleOnly(text = '', options = {}) {
    const visible = visibleText(text);
    const chars = countVisibleChars(visible);
    const maxTitleChars = clampNumber(options.maxTitleChars, 100, 10, 500);
    if (!visible || chars > maxTitleChars) return false;

    const lines = nonEmptyLines(visible);
    if (lines.length === 0 || lines.length > 2) return false;
    if (/[。！？!?]/.test(visible)) return false;

    return lines.some(line => TITLE_PATTERNS.some(pattern => pattern.test(line)));
}

export function hasUnbalancedMarkup(text = '') {
    const visible = visibleText(text);
    const fenceCount = (visible.match(/```/g) || []).length;
    if (fenceCount % 2 === 1) return true;

    for (const [open, close] of BRACKET_PAIRS) {
        const opens = visible.split(open).length - 1;
        const closes = visible.split(close).length - 1;
        if (opens > closes) return true;
    }
    return false;
}

function lastMeaningfulChar(text) {
    const trimmed = visibleText(text).replace(/[\s*_~`>]+$/g, '');
    return [...trimmed].at(-1) || '';
}

export function classifyEnding(text = '') {
    const last = lastMeaningfulChar(text);
    if (!last) return { last, complete: false, incomplete: true };
    if (COMPLETE_ENDINGS.has(last)) return { last, complete: true, incomplete: false };
    if (INCOMPLETE_ENDINGS.has(last)) return { last, complete: false, incomplete: true };

    // A reply ending in a bare letter, digit or CJK character is usually cut
    // in the middle of a sentence. Emoji and decorative symbols are treated
    // as intentional endings.
    if (/[\p{L}\p{N}]/u.test(last)) {
        return { last, complete: false, incomplete: true };
    }
    return { last, complete: true, incomplete: false };
}

/**
 * Decide whether the latest assistant message looks truncated.
 *
 * @param {string} text Assistant message text.
 * @param {object} [options]
 * @param {number} [options.targetChars=900] Desired visible character count.
 * @param {boolean} [options.forceTarget=false] Continue complete-but-short replies.
 * @param {boolean} [options.detectTitleOnly=true]
 * @param {boolean} [options.detectIncompleteEnding=true]
 * @param {number} [options.maxTotalChars=12000] Hard safety cap.
 * @param {boolean} [options.requireEndingMarker=false] Require a status-bar marker near the end.
 * @param {string|string[]} [options.endingMarkers] Comma-separated ending markers.
 */
export function analyzeMessage(text = '', options = {}) {
    const visible = visibleText(text);
    const visibleChars = countVisibleChars(visible);
    const targetChars = clampNumber(options.targetChars, 900, 0, 100000);
    const maxTotalChars = clampNumber(options.maxTotalChars, 12000, 100, 1000000);
    const titleOnly = options.detectTitleOnly !== false && isTitleOnly(visible, options);
    const unbalanced = hasUnbalancedMarkup(visible);
    const ending = classifyEnding(visible);
    const endingMarkers = (Array.isArray(options.endingMarkers)
        ? options.endingMarkers
        : String(options.endingMarkers || '').split(/[,，\n]/))
        .map(marker => String(marker).trim())
        .filter(Boolean);
    const endingTail = visible.slice(-1800);
    const hasEndingMarker = endingMarkers.length === 0
        || endingMarkers.some(marker => endingTail.includes(marker));

    const base = {
        visible,
        visibleChars,
        targetChars,
        titleOnly,
        unbalanced,
        ending,
        endingMarkers,
        hasEndingMarker,
    };

    if (visibleChars >= maxTotalChars) {
        return {
            ...base,
            shouldContinue: false,
            code: 'max-total-chars',
            reason: `已达到安全上限 ${maxTotalChars} 字，停止自动续写`,
        };
    }

    if (!visible) {
        return {
            ...base,
            shouldContinue: true,
            code: 'empty',
            reason: '回复正文为空，可能只生成了思考内容或被上游截断',
        };
    }

    if (titleOnly) {
        return {
            ...base,
            shouldContinue: true,
            code: 'title-only',
            reason: '回复看起来只有标题，没有正文',
        };
    }

    if (unbalanced) {
        return {
            ...base,
            shouldContinue: true,
            code: 'unbalanced',
            reason: '回复存在未闭合的引号、括号或代码块',
        };
    }

    if (options.requireEndingMarker && endingMarkers.length > 0) {
        let bodyBeforeStatus = visible
            .replace(/(?:\n+|^)\s*(?:于\s*)?(?:\d{4}[-/年.]\d{1,2}[-/月.]\d{1,2}日?|(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s+\d{4})[^\n]*(?:\n+\s*记录\s*)?$/i, '')
            .replace(/\n+\s*记录\s*$/, '')
            .trimEnd();
        const markerPositions = endingMarkers
            .map(marker => bodyBeforeStatus.lastIndexOf(marker))
            .filter(position => position >= 0);
        if (markerPositions.length > 0) {
            const markerStart = Math.min(...markerPositions);
            const blankLine = bodyBeforeStatus.lastIndexOf('\n\n', markerStart);
            bodyBeforeStatus = bodyBeforeStatus.slice(0, blankLine >= 0 ? blankLine : markerStart).trimEnd();
        }
        const bodyEnding = classifyEnding(bodyBeforeStatus);
        if (
            options.detectIncompleteEnding !== false
            && bodyBeforeStatus
            && bodyBeforeStatus !== visible.trimEnd()
            && bodyEnding.incomplete
        ) {
            return {
                ...base,
                shouldContinue: true,
                code: 'incomplete-ending',
                reason: `正文在“${bodyEnding.last}”处结束且状态栏${hasEndingMarker ? '已出现' : '不完整'}，像是写到一半被截断`,
            };
        }
        if (!hasEndingMarker) {
            return {
                ...base,
                shouldContinue: true,
                code: 'missing-ending-marker',
                reason: `回复缺少结尾状态栏标记（${endingMarkers.join(' / ')}）`,
            };
        }
    }

    if (
        options.detectIncompleteEnding !== false
        && ending.incomplete
        && !(options.requireEndingMarker && hasEndingMarker)
    ) {
        return {
            ...base,
            shouldContinue: true,
            code: 'incomplete-ending',
            reason: `回复在“${ending.last}”处结束，像是写到一半被截断`,
        };
    }

    if (options.forceTarget && targetChars > 0 && visibleChars < targetChars) {
        return {
            ...base,
            shouldContinue: true,
            code: 'below-target',
            reason: `当前 ${visibleChars} 字，尚未达到目标 ${targetChars} 字`,
        };
    }

    return {
        ...base,
        shouldContinue: false,
        code: 'complete',
        reason: '回复结尾完整，未检测到明显截断',
    };
}

function compact(text = '') {
    return visibleText(text).replace(/\s/g, '');
}

/**
 * Detect a continuation that added almost nothing or simply repeated the
 * previous tail. This prevents paid retry loops on a broken upstream line.
 */
export function continuationMadeNoProgress(previousText = '', currentText = '', minAddedChars = 20) {
    const previous = compact(previousText);
    const current = compact(currentText);
    if (!previous || !current) return false;
    if (current === previous) return true;
    if (!current.startsWith(previous)) return false;

    const added = current.slice(previous.length);
    if ([...added].length < minAddedChars) return true;

    const tailLength = Math.min(120, previous.length);
    const previousTail = previous.slice(-tailLength);
    return previousTail.length >= 20 && added.includes(previousTail);
}

export function modelMatchesFilter(filter = '', model = '') {
    const keywords = String(filter || '')
        .split(/[,，\n]/)
        .map(item => item.trim().toLowerCase())
        .filter(Boolean);
    if (keywords.length === 0) return true;
    const haystack = String(model || '').toLowerCase();
    return keywords.some(keyword => haystack.includes(keyword));
}

/**
 * Insert or replace one scalar key in SillyTavern's Additional Parameters.
 * Supports the YAML mapping format and a JSON object. Unknown/non-object
 * content is left untouched instead of being corrupted.
 */
export function upsertAdditionalParameter(existing = '', key, value) {
    const source = String(existing ?? '');
    const trimmed = source.trim();

    if (trimmed.startsWith('{')) {
        try {
            const parsed = JSON.parse(trimmed);
            if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') {
                return { text: source, changed: false, format: 'json-invalid' };
            }
            parsed[key] = value;
            return { text: JSON.stringify(parsed), changed: true, format: 'json' };
        } catch {
            return { text: source, changed: false, format: 'json-invalid' };
        }
    }

    // Some old SillyTavern examples used a YAML list of one-key objects.
    // Appending a mapping line to that format could corrupt it, so leave it
    // for the user to convert manually.
    if (/^[ \t]*-[ \t]+[A-Za-z0-9_-]+[ \t]*:/m.test(source)) {
        return { text: source, changed: false, format: 'yaml-list' };
    }

    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const linePattern = new RegExp(`^([ \\t]*)${escapedKey}[ \\t]*:.*$`, 'm');
    const line = `${key}: ${value}`;
    if (linePattern.test(source)) {
        return { text: source.replace(linePattern, line), changed: true, format: 'yaml' };
    }

    const separator = source && !source.endsWith('\n') ? '\n' : '';
    return { text: `${source}${separator}${line}`, changed: true, format: 'yaml' };
}


export function estimateTokenCount(text = '') {
    const visible = visibleText(text);
    const cjkChars = (visible.match(/[\u3400-\u9fff\uf900-\ufaff]/g) || []).length;
    const otherChars = Math.max(0, [...visible].length - cjkChars);
    return Math.ceil(cjkChars + otherChars / 4);
}

/**
 * Infer an output-token ceiling from recent assistant replies. The limit
 * follows the conversation instead of staying at one fixed number: longer
 * recent replies and longer status bars raise it, with headroom for hidden
 * reasoning tokens. A baseline floor prevents it from dropping too low.
 */
export function dynamicOutputTokenLimit(texts = [], options = {}) {
    const baseline = clampNumber(options.baseline, 4096, 256, 65536);
    const maximum = clampNumber(options.maximum, 16384, baseline, 65536);
    const estimates = (Array.isArray(texts) ? texts : [])
        .map(text => estimateTokenCount(text))
        .filter(tokens => tokens > 0)
        .sort((a, b) => a - b);
    if (estimates.length === 0) {
        return { limit: baseline, referenceTokens: 0, sampleCount: 0 };
    }
    const percentileIndex = Math.min(
        estimates.length - 1,
        Math.ceil(estimates.length * 0.8) - 1,
    );
    const referenceTokens = Math.max(
        estimates[percentileIndex],
        Math.round(estimates.at(-1) * 0.85),
    );
    const rawLimit = referenceTokens * 1.8 + 1400;
    const rounded = Math.ceil(rawLimit / 512) * 512;
    return {
        limit: Math.min(maximum, Math.max(baseline, rounded)),
        referenceTokens,
        sampleCount: estimates.length,
    };
}

export function dynamicStatusTokenLimit(examples = []) {
    const estimates = (Array.isArray(examples) ? examples : [])
        .map(text => estimateTokenCount(text))
        .filter(tokens => tokens > 0);
    if (estimates.length === 0) return 1200;
    const rawLimit = Math.max(...estimates) * 1.6 + 400;
    const rounded = Math.ceil(rawLimit / 256) * 256;
    return Math.min(2600, Math.max(700, rounded));
}


function messageText(message) {
    if (typeof message?.content === 'string') return message.content;
    if (!Array.isArray(message?.content)) return '';
    return message.content.map(part => String(part?.text || '')).join('');
}

function stripStatusBarFromText(text, markers) {
    const positions = markers
        .map(marker => text.lastIndexOf(marker))
        .filter(position => position >= 0);
    if (positions.length === 0) return { text, stripped: false };
    let start = Math.min(...positions);
    const blankLine = text.lastIndexOf('\n\n', start);
    if (blankLine >= 0 && start - blankLine < 300) start = blankLine;
    return { text: text.slice(0, start).trimEnd(), stripped: true };
}

/**
 * Reduce prompt size without changing the saved chat:
 * - remove old status bars from assistant history, keeping the newest few
 *   as format examples;
 * - drop exact duplicate long paragraphs across system messages;
 * - if still over budget, trim the oldest conversation messages while
 *   preserving every system instruction and the newest turns.
 */
function isProtectedPromptText(text) {
    return /<\/?[a-z][^>]*>|thinkless|thinking|reasoning|思考|推理/i.test(String(text || ''));
}

export function slimPromptMessages(messages = [], options = {}) {
    const markers = (Array.isArray(options.markers)
        ? options.markers
        : String(options.markers || '').split(/[,，\n]/))
        .map(marker => String(marker).trim())
        .filter(Boolean);
    const keepStatusBars = Math.max(0, Math.round(clampNumber(options.keepStatusBars, 3, 0, 20)));
    const budgetTokens = Math.max(0, Math.round(clampNumber(options.budgetTokens, 0, 0, 500000)));
    const source = Array.isArray(messages) ? messages : [];
    const beforeTokens = source.reduce((sum, message) => sum + estimateTokenCount(messageText(message)), 0);

    const assistantIndexes = source
        .map((message, index) => (message?.role === 'assistant' ? index : -1))
        .filter(index => index >= 0);
    const keepStatusIndexes = new Set(assistantIndexes.slice(-keepStatusBars));
    const seenParagraphs = new Set();
    let strippedStatusBars = 0;
    let dedupedParagraphs = 0;

    let result = source.map((message, index) => {
        if (!message || typeof message.content !== 'string') return message;
        let content = message.content.replace(/\n{3,}/g, '\n\n');
        if (message.role === 'assistant' && markers.length > 0 && !keepStatusIndexes.has(index)) {
            const stripped = stripStatusBarFromText(content, markers);
            if (stripped.stripped) {
                content = stripped.text;
                strippedStatusBars += 1;
            }
        }
        if (message.role === 'system') {
            const paragraphs = content.split(/\n{2,}/);
            const kept = [];
            for (const paragraph of paragraphs) {
                const normalized = paragraph.trim().replace(/\s+/g, ' ');
                if (normalized.length >= 80 && !isProtectedPromptText(paragraph) && seenParagraphs.has(normalized)) {
                    dedupedParagraphs += 1;
                    continue;
                }
                if (normalized.length >= 80 && !isProtectedPromptText(paragraph)) seenParagraphs.add(normalized);
                kept.push(paragraph);
            }
            content = kept.join('\n\n');
        }
        return content === message.content ? message : { ...message, content };
    });

    let trimmedMessages = 0;
    if (budgetTokens > 0) {
        const tokenOf = message => estimateTokenCount(messageText(message));
        let total = result.reduce((sum, message) => sum + tokenOf(message), 0);
        const nonSystemIndexes = result
            .map((message, index) => (message?.role === 'system' ? -1 : index))
            .filter(index => index >= 0);
        const protectedIndexes = new Set(nonSystemIndexes.slice(-10));
        const removable = new Set();
        for (let index = 0; index < result.length && total > budgetTokens; index += 1) {
            if (result[index]?.role === 'system' || protectedIndexes.has(index) || isProtectedPromptText(messageText(result[index]))) continue;
            removable.add(index);
            total -= tokenOf(result[index]);
            trimmedMessages += 1;
        }
        if (removable.size > 0) {
            result = result.filter((_message, index) => !removable.has(index));
        }
    }

    const afterTokens = result.reduce((sum, message) => sum + estimateTokenCount(messageText(message)), 0);
    return {
        messages: result,
        beforeTokens,
        afterTokens,
        strippedStatusBars,
        dedupedParagraphs,
        trimmedMessages,
    };
}


/**
 * Infer a prompt budget from this user's own prompt size. A fixed budget is
 * wrong for both small chats and huge preset/world-book setups, so auto mode
 * keeps roughly seventy percent of the observed prompt, bounded to a sane
 * range and rounded for stable logs.
 */
export function dynamicPromptBudget(currentTokens = 0, options = {}) {
    const minimum = clampNumber(options.minimum, 16000, 4000, 200000);
    const maximum = clampNumber(options.maximum, 64000, minimum, 200000);
    const observed = Math.max(0, Number(currentTokens) || 0);
    if (observed <= 0) return 32000;
    const raw = observed * 0.72;
    const rounded = Math.round(raw / 1000) * 1000;
    return Math.min(maximum, Math.max(minimum, rounded));
}
