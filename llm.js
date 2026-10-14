// llm.js: every LLM call goes through here.
// Gemini is tried first; when it is busy or failing, the same prompt goes to the other free providers
// (Groq, Cerebras, OpenRouter) that have an API key in .env. Model lists can be changed in .env.
import dotenv from 'dotenv';
dotenv.config();

const list = (value, fallback) =>
    String(value || fallback)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const PROVIDERS = {
    gemini: {
        name: 'Gemini',
        keyVar: 'GEMINI_API_KEY',
        models: [process.env.LLM_MODEL || 'gemini-3.8-flash', process.env.LLM_FALLBACK_MODEL || 'gemini-3.5-flash-lite'],
    },
    groq: {
        name: 'Groq',
        keyVar: 'GROQ_API_KEY',
        url: 'https://api.groq.com/openai/v1/chat/completions',
        models: list(process.env.GROQ_MODELS, 'qwen/qwen3.8-27b,openai/gpt-oss-120b,openai/gpt-oss-20b'),
    },
    cerebras: {
        name: 'Cerebras',
        keyVar: 'CEREBRAS_API_KEY',
        url: 'https://api.cerebras.ai/v1/chat/completions',
        // No defaults: Cerebras answers "402 Payment required" without a paid plan. Set CEREBRAS_MODELS to use it.
        models: list(process.env.CEREBRAS_MODELS, ''),
    },
    openrouter: {
        name: 'OpenRouter',
        keyVar: 'OPENROUTER_API_KEY',
        url: 'https://openrouter.ai/api/v1/chat/completions',
        // Only ":free" models cost nothing; the free list changes, see https://openrouter.ai/models?max_price=0
        models: list(
            process.env.OPENROUTER_MODELS,
            'nvidia/nemotron-3-super-120b-a12b:free,nvidia/nemotron-3-ultra-550b-a55b:free,google/gemma-4-31b-it:free'
        ),
    },
};

// "qwen/qwen3.8-27b" -> "qwen3.8-27b (Groq)"
const labelOf = (provider, model) => `${model.split('/').pop().replace(/:free$/, '')} (${PROVIDERS[provider].name})`;

// In fallback order: Gemini, then Groq, Cerebras, OpenRouter.
const MODELS = Object.entries(PROVIDERS).flatMap(([provider, p]) =>
    [...new Set(p.models)].map((model) => ({ id: `${provider}:${model}`, provider, model, label: labelOf(provider, model) }))
);

const keyOf = (m) => process.env[PROVIDERS[m.provider].keyVar];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REQUEST_TIMEOUT_MS = 90000;
// Models that can never work with the current keys (not offered, payment required, forbidden), with the reason.
// Filled by checkModels() at startup and by askLLM() when a provider refuses a model.
const blocked = new Map();
const usable = (m) => Boolean(keyOf(m)) && !blocked.has(m.id);

export function hasAnyLLM() {
    return MODELS.some(usable);
}

// For the model picker: every model, whether it can be used, and why not.
export function listModels() {
    return MODELS.map((m) => ({
        id: m.id,
        label: m.label,
        available: usable(m),
        note: !keyOf(m) ? `add ${PROVIDERS[m.provider].keyVar} to .env` : blocked.get(m.id) || '',
    }));
}

// Asks each provider which models it offers and blocks configured models that are not on the list
// (providers retire models). Never throws; a provider that can't be reached is left as is.
export async function checkModels() {
    await Promise.all(
        Object.entries(PROVIDERS).map(async ([provider, p]) => {
            const key = process.env[p.keyVar];
            const mine = MODELS.filter((m) => m.provider === provider);
            if (!key || mine.length === 0) return;
            try {
                let offered;
                if (provider === 'gemini') {
                    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000', {
                        headers: { 'x-goog-api-key': key },
                        signal: AbortSignal.timeout(15000),
                    });
                    if (!res.ok) return;
                    offered = new Set(((await res.json()).models || []).map((x) => x.name.replace(/^models\//, '')));
                } else {
                    const res = await fetch(p.url.replace('/chat/completions', '/models'), {
                        headers: { authorization: `Bearer ${key}` },
                        signal: AbortSignal.timeout(15000),
                    });
                    if (!res.ok) return;
                    offered = new Set(((await res.json()).data || []).map((x) => x.id));
                }
                for (const m of mine) {
                    if (!offered.has(m.model)) {
                        blocked.set(m.id, `not offered by ${p.name} any more`);
                        console.log(`[llm] ${m.label} is not offered by ${p.name} any more; it will be skipped.`);
                    }
                }
            } catch { }
        })
    );
}

class LLMError extends Error {
    constructor(message, status) {
        super(message);
        this.status = status;
    }
}

async function callModel(m, prompt, { json, temperature }) {
    const key = keyOf(m);
    let res;
    if (m.provider === 'gemini') {
        res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m.model}:generateContent`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
                contents: [{ role: 'user', parts: [{ text: prompt }] }],
                generationConfig: { temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
            }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } else {
        res = await fetch(PROVIDERS[m.provider].url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
            body: JSON.stringify({ model: m.model, temperature, messages: [{ role: 'user', content: prompt }] }),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    }
    if (!res.ok) {
        const raw = await res.text();
        let msg = raw;
        try {
            const j = JSON.parse(raw);
            msg = j.error?.message || j.message || raw;
        } catch { }
        throw new LLMError(`HTTP ${res.status}: ${String(msg).replace(/\s+/g, ' ').slice(0, 150)}`, res.status);
    }
    const data = await res.json();
    const text =
        m.provider === 'gemini'
            ? data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('')
            : data.choices?.[0]?.message?.content;
    if (!text) throw new LLMError('empty reply');
    return text;
}

// Reasoning models may wrap their answer in <think> blocks or ```json fences.
function parseJson(text) {
    const s = String(text).replace(/<think>[\s\S]*?<\/think>/gi, '');
    const start = s.indexOf('{');
    const end = s.lastIndexOf('}');
    if (start === -1 || end <= start) throw new LLMError(`unreadable reply: ${s.slice(0, 120)}`);
    try {
        return JSON.parse(s.slice(start, end + 1));
    } catch (e) {
        throw new LLMError(`invalid JSON: ${e.message}`);
    }
}

/**
 * Sends `prompt` to an LLM and returns { result, model } (result is parsed JSON when json=true).
 *   only:  a model id; use just that model (no fallback to others)
 *   first: a model id to try first, then the usual fallback order
 * Each model gets one attempt per round; there are two rounds, so a model that was only busy gets a second try.
 */
export async function askLLM(prompt, { json = true, temperature = 0, only, first } = {}) {
    let chain = MODELS.filter(usable);
    if (only) chain = chain.filter((m) => m.id === only);
    else if (first) chain.sort((a, b) => (b.id === first) - (a.id === first));
    if (chain.length === 0) {
        const vars = Object.values(PROVIDERS).map((p) => p.keyVar).join(', ');
        throw new Error(only ? `Model "${only}" is not available (${blocked.get(only) || 'missing API key'}).` : `No usable LLM. Add at least one of these keys to .env: ${vars}.`);
    }

    const errors = [];
    const dead = new Set(); // bad key / unknown model / bad request: retrying won't help
    for (let round = 1; round <= 2; round++) {
        for (const m of chain) {
            if (dead.has(m.id)) continue;
            try {
                const text = await callModel(m, prompt, { json, temperature });
                const result = json ? parseJson(text) : text;
                if (m !== chain[0] || round > 1) console.log(`[llm] answered by ${m.label}`);
                return { result, model: { id: m.id, label: m.label } };
            } catch (e) {
                const reason = e.name === 'TimeoutError' ? 'timed out' : e.message;
                errors.push(`${m.label}: ${reason}`);
                if ([400, 401, 402, 403, 404].includes(e.status)) dead.add(m.id);
                // Payment required / forbidden / unknown model: it will never work with this key.
                if ([402, 403, 404].includes(e.status)) {
                    blocked.set(m.id, `unavailable: HTTP ${e.status}`);
                    console.log(`[llm] ${m.label} refused with HTTP ${e.status}; it will be skipped from now on.`);
                }
                console.log(`[llm] ${m.label} failed (${reason.slice(0, 80)})${chain.length > 1 ? ', trying the next model...' : ''}`);
            }
        }
        if (round === 1 && dead.size < chain.length) await sleep(5000);
    }
    throw new Error(`No LLM could answer. ${[...new Set(errors)].slice(-3).join(' | ')}`);
}
