// resolveCompany.js
// 1) Finds the legitimate LinkedIn company page for a typed name (LinkedIn company search + LLM).
// 2) Asks the LLM which job titles are relevant for a chosen role (getRoleKeywords) and
//    which people in a list actually fit that role (filterRelevantCandidates).
// LLM calls go through llm.js: Gemini first, other free providers when Gemini is busy.
import { askLLM, hasAnyLLM } from './llm.js';

const MAX_CANDIDATES = 6;

// Scrape the top company results for a keyword from LinkedIn's company search page.
async function fetchCandidates(page, query) {
    const url = `https://www.linkedin.com/search/results/companies/?keywords=${encodeURIComponent(query)}`;
    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForTimeout(Math.random() * 2000 + 3000);
    // Let the result list render
    await page.mouse.wheel(0, 800);
    await page.waitForTimeout(1500);

    // Generic extraction (no fragile class names): every link to /company/<slug>, plus the text
    // of the result card that contains it (name, industry, location, followers, blurb).
    const raw = await page.evaluate(() => {
        const out = [];
        const seen = new Set();
        for (const a of document.querySelectorAll('a[href*="/company/"]')) {
            const m = a.href.match(/linkedin\.com\/company\/([^/?#]+)/);
            if (!m) continue;
            const slug = decodeURIComponent(m[1]);
            if (seen.has(slug)) continue;
            const card = a.closest('li') || a.parentElement?.parentElement;
            const text = (card?.innerText || a.innerText || '').replace(/\s+\n/g, '\n').trim();
            if (!text) continue; // skip logo-only/nav links with no card text
            seen.add(slug);
            out.push({ slug, text: text.slice(0, 400) });
        }
        return out;
    });
    return raw.slice(0, MAX_CANDIDATES);
}

async function pickCompany(typedName, candidates) {
    const list = candidates
        .map((c, i) => `[${i}] slug: ${c.slug}\n${c.text}`)
        .join('\n\n');

    const prompt = `I am building a B2B sales lead list of HR / Talent Acquisition contacts at real, established companies.
The user typed the company name: "${typedName}"

Below are the LinkedIn company search results for that name. Pick the ONE result that is the genuine, official LinkedIn page of the well-known operating company that the name most likely refers to.
Rules:
- Prefer the main/parent corporate page with real employees, a sensible industry, and a large follower count.
- Reject schools, showcase/product pages, regional duplicates, fan pages, individuals, tiny or empty pages, and unrelated companies that merely share a similar name.
- If none of the results is clearly the right company, choose null. Do not guess.

Results:
${list}

Reply with ONLY a JSON object: {"choice": <index number or null>, "reason": "<one short sentence>"}`;

    return (await askLLM(prompt)).result;
}

/**
 * Returns { slug, reason } for the verified company, or null if nothing legit was found.
 */
export async function resolveCompanySlug(page, typedName) {
    if (!hasAnyLLM()) {
        throw new Error('No LLM API key in your .env file.');
    }
    const candidates = await fetchCandidates(page, typedName);
    if (candidates.length === 0) {
        console.log(`[resolve] No LinkedIn company results for "${typedName}".`);
        return null;
    }

    const { choice, reason } = await pickCompany(typedName, candidates);
    if (choice === null || choice === undefined || !candidates[choice]) {
        console.log(`[resolve] "${typedName}": no confident match. ${reason || ''}`);
        return null;
    }
    const picked = candidates[choice];
    console.log(`[resolve] "${typedName}" -> ${picked.slug} (${reason})`);
    return { slug: picked.slug, reason };
}

// ---------- NEW: role-relevant contacts ----------

const keywordCache = new Map();

/**
 * Asks the LLM for the job titles of NON-HR people who are relevant to the chosen role
 * (e.g. "AI Scientist" -> Senior AI Scientist, Head of AI, CTO...). Used as LinkedIn people-search keywords.
 * Never throws: on any failure it falls back to just the role name.
 */
export async function getRoleKeywords(role) {
    if (keywordCache.has(role)) return keywordCache.get(role);
    let titles = [role];
    try {
        const prompt = `I am building a B2B outreach list. The target role is: "${role}".
List 6 to 8 LinkedIn job titles of people (NOT HR, recruiters or talent acquisition) who work in this field or lead it and would be the most relevant contacts for this role:
the role itself, senior/lead/principal variants, the managers and directors it reports into, and the relevant C-level or VP leader (e.g. CTO, Head of ...).
Keep each title short (1-4 words) and suitable as a LinkedIn people-search keyword.
Order the list by relevance, most relevant first, and mix levels so the first 4 already cover practitioners, senior people and a leader.
Reply with ONLY a JSON object: {"titles": ["...", "..."]}`;
        const out = (await askLLM(prompt)).result;
        const clean = (out.titles || [])
            .map((t) => String(t).replace(/["]/g, '').trim())
            .filter(Boolean)
            .slice(0, 8);
        if (clean.length > 0) titles = clean;
        console.log(`[role] "${role}" -> ${titles.join(' | ')}`);
    } catch (e) {
        console.error(`[role] Could not get titles for "${role}": ${e.message}. Using the role name only.`);
    }
    keywordCache.set(role, titles);
    return titles;
}

/**
 * From a batch of people-list cards ({name, text}), keeps only people who are relevant to the role
 * and are NOT HR/recruiting. Never throws: on failure the whole batch is kept.
 */
export async function filterRelevantCandidates(role, batch) {
    if (batch.length === 0) return batch;
    try {
        const list = batch.map((b, i) => `[${i}] ${b.text || b.name}`).join('\n\n');
        const prompt = `I am building a B2B outreach list for the role: "${role}".
Below are people from a company's LinkedIn People tab (name, headline, location).
Select the people who are genuinely relevant contacts for this role: practitioners, senior people, managers, directors or executives working in this field.
Exclude HR, recruiters, talent acquisition, sales/marketing staff and anyone unrelated to the role.

People:
${list}

Reply with ONLY a JSON object: {"relevant": [<index numbers>]}`;
        const out = (await askLLM(prompt)).result;
        const keep = new Set((out.relevant || []).map(Number));
        const kept = batch.filter((_, i) => keep.has(i));
        console.log(`[role] ${kept.length}/${batch.length} people judged relevant for "${role}".`);
        return kept;
    } catch (e) {
        console.error(`[role] Relevance check failed (${e.message}); keeping the whole batch.`);
        return batch;
    }
}