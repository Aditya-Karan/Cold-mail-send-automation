import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import { chromium } from 'playwright';
import { Parser } from 'json2csv';
import dotenv from 'dotenv';
import { resolveCompanySlug, getRoleKeywords, filterRelevantCandidates } from './resolveCompany.js';
import { clearCurrent, getExisting, saveContact, hasChanged, linkedinIdFromUrl } from './db.js';
import { registerMailMergeRoutes, navHtml, NAV_CSS } from './mailMerge.js';
import { checkModels } from './llm.js';

dotenv.config();
const app = new Hono();

// ==================== CONFIGURATION ZONE ====================
// Chrome must already be running via start-chrome.bat (remote debugging on this port)
const CDP_URL = 'http://127.0.0.1:9222';
const SEARCH_KEYWORDS = encodeURIComponent('"HR Manager" OR "Talent Acquisition" OR "Recruiter"');
const MAX_PER_COMPANY = 40;
// true: if the LLM check can't confirm a company, use the typed name as the slug (like the old script).
// false: skip that company instead.
const FALLBACK_TO_TYPED_SLUG = true;
// false: people already in the database under the same company are skipped WITHOUT opening their profile.
// true:  their profile is opened and emails re-read, and the row is only updated if something changed
//        (slower, and may use SalesQL credits, but catches changed emails).
const RECHECK_EXISTING = false;

// Roles shown in the dropdown. The first entry means "HR contacts only" (old behaviour).
// The user can also pick "Other..." and type any role.
const NO_ROLE = 'None (HR only)';
const OTHER_ROLE = 'Other...';
const ROLES = [
    NO_ROLE,
    'AI Scientist',
    'Machine Learning Engineer',
    'Data Scientist',
    'Data Engineer',
    'Software Engineer',
    'DevOps Engineer',
    'Cybersecurity Engineer',
    'Product Manager',
    'UX Designer',
    'Sales Manager',
    'Marketing Manager',
    'Finance Manager',
    'Operations Manager',
    OTHER_ROLE,
];

// People are found through LinkedIn's people search filtered to the company (currentCompany=<id>).
// The company "People" tab is not used: LinkedIn's newer UI drops its ?keywords= filter and uses
// auto-generated class names, so results are read generically from /in/ links instead.
const MAX_SEARCH_PAGES = 100;

// LinkedIn location filters (geoUrn ids). LinkedIn search cannot exclude a country, so "foreign" means
// the main hiring countries outside India.
const GEO_FILTERS = {
    india: { label: 'India', ids: ['102713980'] },
    foreign: {
        label: 'Non-India',
        ids: [
            '103644278', // United States
            '101165590', // United Kingdom
            '101174742', // Canada
            '101282230', // Germany
            '101452733', // Australia
            '102454443', // Singapore
            '104305776', // United Arab Emirates
            '105015875', // France
            '102890719', // Netherlands
            '104738515', // Ireland
            '101355337', // Japan
        ],
    },
};
// Options for the "Contact location" dropdown
const LOCATIONS = {
    india: 'Indian profiles',
    foreign: 'Non-Indian (foreign) profiles',
    both: 'Indian + Non-Indian (50% each)',
};

// SalesQL selectors: inspect the extension UI on a LinkedIn profile and adjust these.
// Playwright pierces open shadow DOM with plain CSS selectors.
// NOTE: the long class names in SalesQL (e.g. _3gSLY11QrL7FNsZevEwV) are auto-generated and can change,
// so we only use the stable ones: "sql-button", "contact-value", "value", "tag-text", plus the button text.
// The floating SalesQL handle on the right edge of the LinkedIn page. Clicking it opens the full sidebar.
// "data-v-step=0" plus the SalesQL logo image is stable; the long generated class names are not.
const SALESQL_LAUNCHER = "[data-v-step='0']:has(img[alt='SalesQL'])";
// The button that fetches contact data: "Reveal Info & Add" on most profiles, "Retrieve" on some.
const SALESQL_ACTION_BUTTON = 'button.sql-button';
const SALESQL_ACTION_TEXT = /reveal|retriev/i;
// Link to the person's LinkedIn profile inside the revealed SalesQL card. The name sits two levels
// above it, next to the headline. (innerText skips SalesQL's hidden tooltip duplicate of the name.)
const SALESQL_PROFILE_LINK = "a[target='_blank'][href*='linkedin.com/in/']";
const SALESQL_CONTACT_ROW = ".contact-value";
const SALESQL_VALUE = ".value";
const SALESQL_TAG = ".tag-text";
const SALESQL_VERIFY_ICON = ".sql-verification-icon";
// After "Reveal Info": max wait for the first email, then max extra wait for the remaining rows.
const SALESQL_FETCH_TIMEOUT_MS = 30000;
const SALESQL_SETTLE_MS = 15000;
// SalesQL's error message when a reveal fails ("We couldn't add the contact / Error adding profile...").
const SALESQL_ERROR_TEXT = /couldn.t add the contact|error adding profile/i;
const SALESQL_MAX_ATTEMPTS = 3;
// Shown by SalesQL once a reveal is complete ("Added to My First Folder").
const SALESQL_DONE_TEXT = /Added to /i;
// Shown by SalesQL when the (weekly) credits are used up: a "We couldn't add the contact / Not enough credits"
// message and a box with an "Upgrade plan" button. The box's text also sits hidden in the page beforehand,
// so only what is visible counts, and "Upgrade plan" only after a Reveal/Retrieve click.
const SALESQL_NO_CREDITS_TEXT = /not enough credits|used all your credits/i;
const SALESQL_UPGRADE_TEXT = 'Upgrade plan';

// Apollo.io side panel (see tryApollo)
const APOLLO_PANEL_TEXT = /Contact information|isn.t linked to a contact in Apollo|Add to list/i;
const APOLLO_NOT_FOUND_TEXT = /isn.t linked to a contact in Apollo/i;
const APOLLO_LOAD_TIMEOUT_MS = 30000; // for the panel to open / switch to the new profile
const APOLLO_TOGGLE = 'button[aria-label="Toggle Apollo side panel"]'; // Apollo's button on LinkedIn pages
const APOLLO_MAX_TOGGLES = 3;
const APOLLO_FETCH_TIMEOUT_MS = 30000; // after clicking "Access email"

// Options for the "Email finder" dropdown
const FINDERS = {
    both: 'SalesQL → Apollo.io (Apollo when SalesQL finds nothing)',
    salesql: 'SalesQL only',
    apollo: 'Apollo.io only',
};
const SOURCE_SALESQL = 'SalesQL';
const SOURCE_APOLLO = 'Apollo.io';
// ============================================================

let globalExtractionResults = [];
let isRunning = false;
// Per-run state (only one run at a time, see isRunning)
let emailFinder = 'both'; // key of FINDERS
let salesqlOutOfCredits = false; // set when SalesQL runs out of credits
let stopReason = null; // set when the run cannot continue (SalesQL-only mode and no credits left)
let apolloMissingLogged = false;

// "Mail merge" tab (see mailMerge.js). It reuses the role list, minus the "HR only" entry.
registerMailMergeRoutes(app, { roles: ROLES.filter((r) => r !== NO_ROLE && r !== OTHER_ROLE), otherRole: OTHER_ROLE });

// ---------- People list helpers (list tab) ----------

// LinkedIn's numeric company id, read from the "See all employees" style links on the company page.
async function getCompanyId(listPage, slug) {
    await listPage.goto(`https://www.linkedin.com/company/${slug}/`, { waitUntil: 'domcontentloaded' });
    await listPage.waitForTimeout(Math.random() * 2000 + 3000);
    return listPage.evaluate(() => {
        for (const a of document.querySelectorAll('a[href*="currentCompany"]')) {
            const m = decodeURIComponent(a.href).match(/currentCompany=\["?(\d+)/);
            if (m) return m[1];
        }
        return null;
    });
}

// `keywords` must already be URI-encoded. `geo` is a key of GEO_FILTERS.
async function openSearchPage(listPage, companyId, keywords, pageNum, geo) {
    const company = encodeURIComponent(JSON.stringify([companyId]));
    const geoParam = `&geoUrn=${encodeURIComponent(JSON.stringify(GEO_FILTERS[geo].ids))}`;
    const url = `https://www.linkedin.com/search/results/people/?keywords=${keywords}&currentCompany=${company}${geoParam}&origin=FACETED_SEARCH&page=${pageNum}`;
    await listPage.goto(url, { waitUntil: 'domcontentloaded' });
    await listPage.waitForTimeout(Math.random() * 3000 + 3000);
    // Results lazy-render as you scroll
    for (let i = 0; i < 3; i++) {
        await listPage.mouse.wheel(0, 1500);
        await listPage.waitForTimeout(800);
    }
}

async function hasResults(listPage) {
    return (await listPage.locator('main a[href*="/in/"]').count()) > 0;
}

// Returns candidates from the result cards currently on the page that we have not seen yet.
// `text` (card text: name, headline, location) is used by the LLM relevance filter.
async function collectNewCandidates(listPage, seen) {
    const cards = await listPage.evaluate(() => {
        const profileUrl = (a) => a.href.split('?')[0];
        const out = [];
        const done = new Set();
        for (const a of document.querySelectorAll('main a[href*="/in/"]')) {
            const url = profileUrl(a);
            if (done.has(url)) continue;
            // The card is the largest ancestor that still links to only this one person.
            let card = a;
            while (
                card.parentElement &&
                card.parentElement.tagName !== 'MAIN' &&
                new Set([...card.parentElement.querySelectorAll('a[href*="/in/"]')].map(profileUrl)).size === 1
            ) {
                card = card.parentElement;
            }
            const lines = card.innerText.split('\n').map((s) => s.trim()).filter(Boolean);
            // Name-only fragments are "mutual connection" links inside another person's card.
            if (lines.length < 3 || /mutual connection/i.test(lines[0])) continue;
            done.add(url);
            out.push({ url, lines });
        }
        return out;
    });

    const fresh = [];
    for (const { url, lines } of cards) {
        if (seen.has(url)) continue;
        seen.add(url);
        const name = lines[0].replace(/\s*[•·]\s*(1st|2nd|3rd\+?).*$/i, '').trim() || 'Unknown Lead';
        if (name.toLowerCase().includes('linkedin member')) continue; // hidden/out-of-network profile
        const id = linkedinIdFromUrl(url);
        if (!id) continue;
        fresh.push({ name, url, id, text: lines.join(' | ').slice(0, 300) });
    }
    return fresh;
}

// ---------- Per-contact extraction (profile tab) ----------

// Opens one profile in `p` and gets the emails with the chosen finder (emailFinder):
//   salesql: SalesQL only;  apollo: Apollo.io only;
//   both:    SalesQL first (until its credits run out this run), then Apollo.io when SalesQL finds nothing.
// Returns a result row, or null when no email was found.
async function extractContact(p, candidateName, fullProfileUrl, company) {
    await p.goto(fullProfileUrl, { waitUntil: 'domcontentloaded' });
    await p.waitForTimeout(Math.random() * 4000 + 4000);

    const useApollo = emailFinder !== 'salesql';
    let found = null;
    if (emailFinder !== 'apollo' && !salesqlOutOfCredits) {
        found = await trySalesQL(p, candidateName, company);
        if (!found && salesqlOutOfCredits) {
            if (useApollo) {
                console.log('SalesQL credits are used up: switching to Apollo.io for the rest of this run.');
            } else {
                stopReason = 'SalesQL credits are used up. Choose "Apollo.io only" or "SalesQL → Apollo.io" to continue.';
                console.log(stopReason);
                return null;
            }
        }
        if (!found && useApollo) console.log(`${candidateName}: no email from SalesQL.`);
    }
    if (!found && useApollo) found = await tryApollo(p, candidateName, company);
    if (!found) {
        console.log(`No email found for ${candidateName} (${company}) with ${FINDERS[emailFinder]}, skipping.`);
        return null;
    }

    const { emails, source } = found;
    let fullName = found.fullName || '';
    if (!fullName) {
        try {
            fullName = (await p.locator('h1').first().innerText({ timeout: 3000 })).trim();
        } catch { }
    }
    if (!fullName || fullName === 'Unknown Lead') fullName = candidateName;

    // Prefer the Work email as primary
    const primary = emails.find((e) => e.tag.toLowerCase() === 'work') || emails[0];
    console.log(`${candidateName}: ${emails.length} email(s) from ${source}.`);

    return {
        Company: company.toUpperCase(),
        FullName: fullName.trim(),
        LinkedInProfile: fullProfileUrl,
        EmailAddress: primary.email,
        EmailType: primary.tag,
        EmailStatus: primary.verified,
        AllEmails: emails.map((e) => `${e.email} (${e.tag || 'n/a'})`).join('; '),
        Source: source,
    };
}

// SalesQL on the open profile. Returns { source, emails: [{ email, tag, verified }], fullName } or null.
// Sets salesqlOutOfCredits when SalesQL says the credits are used up.
async function trySalesQL(p, candidateName, company) {
    const revealBtn = p.locator(SALESQL_ACTION_BUTTON).filter({ hasText: SALESQL_ACTION_TEXT }).first();
    const revealedProbe = p
        .locator(`${SALESQL_CONTACT_ROW} ${SALESQL_VALUE}`)
        .filter({ hasText: '@' })
        .first();
    // Out of credits: SalesQL shows "Not enough credits" and/or an "Upgrade plan" box (their hidden copies don't count)
    const upgradeProbe = p.getByText(SALESQL_UPGRADE_TEXT, { exact: true }).filter({ visible: true }).first();
    const noCredits = {
        isVisible: async () =>
            (await p.getByText(SALESQL_NO_CREDITS_TEXT).filter({ visible: true }).count().catch(() => 0)) > 0 ||
            (await upgradeProbe.isVisible().catch(() => false)),
    };

    // Step 1: open the SalesQL sidebar by clicking its floating handle.
    // On every new profile page the extension loads collapsed, so we must always click it.
    const launcher = p.locator(SALESQL_LAUNCHER).first();
    try {
        await launcher.waitFor({ state: 'visible', timeout: 20000 });
    } catch {
        console.log(`SalesQL extension did not load for ${candidateName}.`);
        return null;
    }

    try {
        await launcher.click();
        // Confirm the sidebar actually opened
        await Promise.race([
            revealBtn.waitFor({ state: 'visible', timeout: 10000 }),
            revealedProbe.waitFor({ state: 'visible', timeout: 10000 }),
            upgradeProbe.waitFor({ state: 'visible', timeout: 10000 }),
        ]);
    } catch {
        console.log(`SalesQL sidebar did not open for ${candidateName}, retrying...`);
        // Retry: the extension may have re-mounted its DOM
        try {
            const retryLauncher = p.locator(SALESQL_LAUNCHER).first();
            await retryLauncher.waitFor({ state: 'visible', timeout: 10000 });
            await retryLauncher.click();
            await Promise.race([
                revealBtn.waitFor({ state: 'visible', timeout: 10000 }),
                revealedProbe.waitFor({ state: 'visible', timeout: 10000 }),
                upgradeProbe.waitFor({ state: 'visible', timeout: 10000 }),
            ]);
        } catch {
            console.log(`SalesQL sidebar failed after retry for ${candidateName}.`);
            return null;
        }
    }

    // Step 2: click "Reveal Info & Add" / "Retrieve" until real emails show. A reveal can be followed by a
    // "Retrieve" button, so each distinct button label is clicked once. If the contact was revealed before,
    // there is no button and the emails are already shown.
    // SalesQL sometimes answers with a "We couldn't add the contact" error; then the same button is clicked
    // again after a pause, up to SALESQL_MAX_ATTEMPTS times.
    // Masked placeholders (j***@...) are not real emails yet.
    const rows = p.locator(SALESQL_CONTACT_ROW).filter({ hasText: /^[^*]*@[^*]*$/ });
    // SalesQL's error message does not go away by itself (and its close icon can't be clicked reliably),
    // so a new error is detected by the number of error messages on the page going up after a click.
    const errorMessages = p.getByText(SALESQL_ERROR_TEXT);
    const countErrors = () => errorMessages.count().catch(() => 0);

    const attempts = new Map(); // button label -> clicks (each label is clicked at most SALESQL_MAX_ATTEMPTS times)
    let lastLabel = null;
    let retryLabel = null; // label allowed to be clicked again after an error
    let errorsBeforeClick = null; // null: not watching (no click yet, or this click's error was already counted)
    let salesqlError = false;
    let deadline = Date.now() + SALESQL_FETCH_TIMEOUT_MS; // moved forward only by a click, so the loop always ends
    while ((await rows.count()) === 0 && Date.now() < deadline) {
        if (await noCredits.isVisible().catch(() => false)) {
            salesqlOutOfCredits = true;
            return null;
        }
        const errorsNow = errorsBeforeClick === null ? 0 : await countErrors();
        if (errorsBeforeClick !== null && errorsNow < errorsBeforeClick) errorsBeforeClick = errorsNow; // an old message went away
        if (errorsBeforeClick !== null && errorsNow > errorsBeforeClick) {
            errorsBeforeClick = null; // count this error once
            const tries = attempts.get(lastLabel) || 0;
            if (tries >= SALESQL_MAX_ATTEMPTS) {
                salesqlError = true;
                break;
            }
            console.log(`${candidateName}: SalesQL error "couldn't add the contact" (attempt ${tries}/${SALESQL_MAX_ATTEMPTS}), retrying...`);
            await p.waitForTimeout(3000 * tries);
            retryLabel = lastLabel;
            continue;
        }
        const visible = await revealBtn.isVisible().catch(() => false);
        const label = visible ? (await revealBtn.innerText().catch(() => '')).trim() : '';
        const clickable = label && (!attempts.has(label) || label === retryLabel);
        if (clickable && (await revealBtn.isEnabled().catch(() => false))) {
            attempts.set(label, (attempts.get(label) || 0) + 1);
            lastLabel = label;
            retryLabel = null;
            errorsBeforeClick = await countErrors();
            deadline = Date.now() + SALESQL_FETCH_TIMEOUT_MS;
            await revealBtn.click().catch(() => { });
            console.log(`${candidateName}: clicked SalesQL "${label}", waiting for emails...`);
            await p.waitForTimeout(1500);
            continue;
        }
        await p.waitForTimeout(500);
    }
    if ((await rows.count()) === 0) {
        if (await noCredits.isVisible().catch(() => false)) {
            salesqlOutOfCredits = true;
            return null;
        }
        if (salesqlError) {
            console.log(`SalesQL could not add ${candidateName} (${company}) after ${SALESQL_MAX_ATTEMPTS} attempts ("Error adding profile" is on SalesQL's side).`);
            return null;
        }
        const tried = attempts.size ? `after clicking ${[...attempts.keys()].map((l) => `"${l}"`).join(', ')}` : 'and no Reveal/Retrieve button was found';
        console.log(`SalesQL showed no email for ${candidateName} (${company}) within ${SALESQL_FETCH_TIMEOUT_MS / 1000}s ${tried}.`);
        return null;
    }
    // More rows (Work + Direct) can keep arriving. SalesQL shows "Added to <folder>" once the reveal is
    // complete; until then, keep waiting for the row count to stay unchanged for a while.
    const revealDone = p.getByText(SALESQL_DONE_TEXT).first();
    let lastCount = await rows.count();
    let stableFor = 0;
    for (let waited = 0; waited < SALESQL_SETTLE_MS; waited += 500) {
        const done = await revealDone.isVisible().catch(() => false);
        if (stableFor >= (done ? 1000 : 3000)) break;
        await p.waitForTimeout(500);
        const n = await rows.count();
        stableFor = n === lastCount ? stableFor + 500 : 0;
        lastCount = n;
    }

    // Read every email row (a person can have Work + Personal emails)
    const rowCount = await rows.count();
    const emails = [];
    for (let i = 0; i < rowCount; i++) {
        const row = rows.nth(i);
        const email = (await row.locator(SALESQL_VALUE).first().innerText()).trim();
        const tag = (await row.locator(SALESQL_TAG).first().innerText().catch(() => '')).trim();
        const iconClass = (await row.locator(SALESQL_VERIFY_ICON).first().getAttribute('class').catch(() => '')) || '';
        const verified = iconClass.includes('error') ? 'unverified' : 'verified';
        emails.push({ email, tag, verified });
    }

    if (emails.length === 0) {
        console.log(`No emails read from SalesQL for ${candidateName} (${company}).`);
        return null;
    }

    // The person's name as shown on the SalesQL card (falls back to LinkedIn's heading in extractContact)
    let fullName = '';
    try {
        const link = p.locator(SALESQL_PROFILE_LINK).filter({ has: p.locator('img') }).first();
        const cardText = await link.locator('xpath=../..').innerText({ timeout: 3000 });
        fullName = cardText.split('\n').map((s) => s.trim()).filter(Boolean)[0] || '';
    } catch { }
    return { source: SOURCE_SALESQL, emails, fullName };
}

// ---------- Apollo.io (Chrome side panel) ----------
// Apollo shows its UI in Chrome's side panel: an extension page (".../side-panel...html") whose content sits in
// an assets.apollo.io frame. The panel belongs to the tab it was opened in and follows that tab's navigation,
// so it is opened once in the profile tab with Apollo's own button on the LinkedIn page.
// Playwright does not see side panels opened after it connected, so the panel is read (and clicked) through
// Chrome's debugging endpoint directly.

// Runs `expression` in a Chrome debugging target (by its websocket URL) and returns the result value.
function cdpEvaluate(wsUrl, expression, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const timer = setTimeout(() => {
            try { ws.close(); } catch { }
            reject(new Error('debugging connection timed out'));
        }, timeoutMs);
        ws.onerror = () => {
            clearTimeout(timer);
            reject(new Error('debugging connection failed'));
        };
        ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
        ws.onmessage = (e) => {
            const msg = JSON.parse(e.data);
            if (msg.id !== 1) return;
            clearTimeout(timer);
            ws.close();
            resolve(msg.result?.result?.value);
        };
    });
}

// Every open Apollo panel: [{ wsUrl, text }].
async function apolloPanels() {
    let targets = [];
    try {
        targets = await (await fetch(`${CDP_URL}/json/list`, { signal: AbortSignal.timeout(5000) })).json();
    } catch {
        return [];
    }
    const out = [];
    for (const t of targets) {
        if (!/assets\.apollo\.io|^chrome-extension:\/\/.*side-?panel/i.test(t.url)) continue;
        const wsUrl = t.webSocketDebuggerUrl || `${CDP_URL.replace(/^http/, 'ws')}/devtools/page/${t.id}`;
        const text = await cdpEvaluate(wsUrl, 'document.body ? document.body.innerText : ""').catch(() => '');
        if (APOLLO_PANEL_TEXT.test(text || '')) out.push({ wsUrl, text });
    }
    return out;
}

// Clicks Apollo's "Access email" button inside the panel. Returns true if it was found.
const CLICK_ACCESS_EMAIL = `(() => {
    const all = [...document.querySelectorAll('button, [role="button"], a, span, div')]
        .filter((el) => (el.innerText || '').trim() === 'Access email');
    if (all.length === 0) return false;
    const el = all[all.length - 1];
    (el.closest('button, [role="button"], a') || el).click();
    return true;
})()`;

// Emails listed under "Emails" (up to "Phone numbers"), each with the tag on the next line ("Work"...).
function apolloEmails(text) {
    const section = (text.match(/\bEmails\b([\s\S]*?)(?:\bPhone numbers\b|$)/) || [])[1] || '';
    const lines = section.split('\n').map((s) => s.trim()).filter(Boolean);
    const emails = [];
    lines.forEach((line, i) => {
        const m = line.match(/^[A-Z0-9._%+'-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i);
        if (!m || emails.some((e) => e.email.toLowerCase() === m[0].toLowerCase())) return;
        const next = lines[i + 1] || '';
        const tag = /^(work|personal|direct|other|home)$/i.test(next) ? next : '';
        emails.push({ email: m[0], tag, verified: 'unknown' });
    });
    return emails;
}

// Apollo on the open profile. Returns { source, emails } or null.
//   - no panel showing this person -> click Apollo's button on the page to open the side panel
//   - emails already listed (free)  -> read them
//   - "Access email" button         -> click it (uses an Apollo credit) and wait for the email
//   - "Unavailable" / "isn't linked to a contact in Apollo" -> null
async function tryApollo(p, candidateName, company) {
    await p.bringToFront(); // the panel button acts on the active tab
    const firstName = candidateName.split(/\s+/)[0].toLowerCase();
    const toggle = p.locator(APOLLO_TOGGLE).first();

    // Wait until a panel shows this person (not the previous profile) or says the profile is not in Apollo.
    // "Not linked" must be seen 3 times in a row, so a message left over from the previous profile is not trusted.
    // The button toggles the panel, so it is clicked at most APOLLO_MAX_TOGGLES times, 8s apart.
    let panel = null;
    let notFoundSeen = 0;
    let toggles = 0;
    let lastToggle = 0;
    const started = Date.now();
    const deadline = started + APOLLO_LOAD_TIMEOUT_MS;
    while (Date.now() < deadline) {
        const panels = await apolloPanels();
        panel = panels.find((x) => x.text.toLowerCase().includes(firstName) && /\bEmails\b/.test(x.text)) || null;
        if (panel) break;
        const notFound = panels.find((x) => APOLLO_NOT_FOUND_TEXT.test(x.text));
        notFoundSeen = notFound ? notFoundSeen + 1 : 0;
        if (notFoundSeen >= 3) {
            console.log(`Apollo.io: ${candidateName} is not in Apollo.`);
            return null;
        }
        const graceOver = panels.length === 0 || Date.now() - started > 4000; // let an open panel switch first
        if (!notFound && graceOver && toggles < APOLLO_MAX_TOGGLES && Date.now() - lastToggle > 8000
            && (await toggle.isVisible().catch(() => false))) {
            await toggle.click().catch(() => { });
            toggles++;
            lastToggle = Date.now();
            console.log(`${candidateName}: opening the Apollo.io side panel...`);
        }
        await p.waitForTimeout(1000);
    }
    if (!panel) {
        if (!(await toggle.isVisible().catch(() => false))) {
            if (!apolloMissingLogged) {
                console.log('Apollo.io button not found on the LinkedIn page: is the Apollo.io extension installed and signed in, in the debug Chrome?');
                apolloMissingLogged = true;
            }
        } else {
            console.log(`Apollo.io side panel did not show ${candidateName} within ${APOLLO_LOAD_TIMEOUT_MS / 1000}s.`);
        }
        return null;
    }

    let emails = apolloEmails(panel.text);
    if (emails.length === 0) {
        const clicked = await cdpEvaluate(panel.wsUrl, CLICK_ACCESS_EMAIL).catch(() => false);
        if (!clicked) {
            console.log(`Apollo.io has no email for ${candidateName}.`);
            return null;
        }
        console.log(`${candidateName}: clicked Apollo "Access email", waiting for the email...`);
        const until = Date.now() + APOLLO_FETCH_TIMEOUT_MS;
        while (emails.length === 0 && Date.now() < until) {
            await p.waitForTimeout(1000);
            const text = await cdpEvaluate(panel.wsUrl, 'document.body.innerText').catch(() => '');
            emails = apolloEmails(text || '');
        }
        if (emails.length === 0) {
            console.log(`Apollo.io showed no email for ${candidateName} after "Access email" (out of Apollo credits?).`);
            return null;
        }
    }
    return { source: SOURCE_APOLLO, emails };
}

// ---------- One extraction phase for one company ----------
// Pages through LinkedIn people search results for the company (quota counts only successful extractions).
//   category: 'HR' or 'Relevant'
//   role:     the role the user picked (stored with the contact)
//   keywordVariants: already URL-encoded keywords, longest query first
//   geo:      'india' or 'foreign' (see GEO_FILTERS)
//   useRelevanceFilter: true -> the LLM drops people who are not relevant to the role (and HR people)
//   handledIds: ids already extracted/handled for this company in an earlier phase (never repeated)
// Returns how many contacts were successfully extracted/updated.
async function runPhase({ page, profilePage, company, resolved, category, role, keywordVariants, geo, quota, useRelevanceFilter, handledIds }) {
    if (quota <= 0) return 0;
    const label = `${company} [${category}, ${GEO_FILTERS[geo].label}]`;

    await page.bringToFront();
    // keywordVariants goes from the longest query to shorter ones; a long OR query can return nothing.
    let keywords = null;
    for (let v = 0; v < keywordVariants.length; v++) {
        await openSearchPage(page, resolved.companyId, keywordVariants[v], 1, geo);
        if (await hasResults(page)) {
            keywords = keywordVariants[v];
            break;
        }
        if (v < keywordVariants.length - 1) console.log(`${label}: no results for this query, retrying with fewer titles...`);
    }
    if (!keywords) {
        console.log(`${label}: LinkedIn search returned no people. Got 0/${quota}.`);
        return 0;
    }

    const seen = new Set();
    let pageNum = 1;
    let successCount = 0;
    let processed = 0;
    let skipped = 0;

    while (successCount < quota && !stopReason) {
        await page.bringToFront();
        let batch = await collectNewCandidates(page, seen);

        if (batch.length === 0) {
            if (pageNum >= MAX_SEARCH_PAGES) {
                console.log(`${label}: reached the last search page. Got ${successCount}/${quota}.`);
                break;
            }
            pageNum++;
            console.log(`${label}: page used up (${successCount}/${quota}), opening results page ${pageNum}...`);
            await openSearchPage(page, resolved.companyId, keywords, pageNum, geo);
            if (!(await hasResults(page))) {
                console.log(`${label}: no more profiles available. Got ${successCount}/${quota}.`);
                break;
            }
            continue;
        }

        // Never repeat someone already handled in an earlier phase for this company
        batch = batch.filter((b) => !handledIds.has(b.id));

        // Relevant phase: let the LLM keep only on-role, non-HR people
        if (useRelevanceFilter && batch.length > 0) {
            batch = await filterRelevantCandidates(role, batch);
        }
        if (batch.length === 0) continue; // nothing usable in this batch; loop will expand the list

        // Which of these people are already in the database?
        let existing = new Map();
        try {
            existing = await getExisting(batch.map((b) => b.id));
        } catch (dbErr) {
            console.error(`DB: ${dbErr.message} (treating this batch as new)`);
        }
        console.log(`${label}: ${batch.length} candidate(s) in view (${existing.size} already in database)`);
        for (const { name: candidateName, url: fullProfileUrl, id } of batch) {
            if (successCount >= quota || stopReason) break;

            const known = existing.get(id);
            // Already stored under this company: skip without opening the profile.
            // Skipped people do NOT count toward the quota, so the loop keeps going for new ones.
            if (known && known.company_slug === resolved.slug && !RECHECK_EXISTING) {
                skipped++;
                handledIds.add(id);
                console.log(`${label}: ${candidateName} already in database, skipping (${skipped} skipped so far).`);
                continue;
            }

            processed++;
            try {
                await profilePage.bringToFront();
                const row = await extractContact(profilePage, candidateName, fullProfileUrl, company);
                if (row) {
                    row.LinkedInId = id;
                    row.CompanySlug = resolved.slug;
                    row.Category = category;
                    row.Role = category === 'Relevant' ? role : '';
                    handledIds.add(id);
                    if (known && !hasChanged(known, row)) {
                        skipped++;
                        console.log(`${label}: ${candidateName} unchanged, skipping (${skipped} skipped so far).`);
                    } else {
                        await saveContact(row); // new or changed: upsert into total + current
                        globalExtractionResults.push(row);
                        successCount++;
                        console.log(`${label}: ${known ? 'updated' : 'extracted'} ${successCount}/${quota} (${processed} opened, ${skipped} skipped)`);
                    }
                }
            } catch (leadErr) {
                console.error(`Error on ${candidateName} (${label}):`, leadErr.message);
            }
            // Pause between contacts within the same company
            await profilePage.waitForTimeout(Math.random() * 7000 + 8000);
        }
    }
    return successCount;
}

// Runs a phase for the chosen location. "both": Indian profiles get half the quota (rounded up),
// foreign profiles get the rest plus whatever the Indian half could not fill.
async function runPhaseForLocation(args, location) {
    if (location !== 'both') return runPhase({ ...args, geo: location });
    const indian = await runPhase({ ...args, geo: 'india', quota: Math.ceil(args.quota / 2) });
    if (args.quota - indian <= 0) return indian;
    await args.page.waitForTimeout(Math.random() * 3000 + 3000);
    return indian + (await runPhase({ ...args, geo: 'foreign', quota: args.quota - indian }));
}

app.get('/', (c) => {
    return c.html(`
    <!DOCTYPE html>
    <html>
    <head>
        <title>SalesQL Automation Hub</title>
        <style>
            ${NAV_CSS}
            body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; max-width: 600px; margin: 50px auto; padding: 20px; line-height: 1.6; }
            .card { border: 1px solid #e0e0e0; padding: 30px; border-radius: 8px; box-shadow: 0 4px 6px rgba(0,0,0,0.05); }
            button { background: #0073b1; color: white; border: none; padding: 12px 24px; font-size: 16px; border-radius: 4px; cursor: pointer; width: 100%; font-weight: bold; }
            button:hover { background: #005582; }
            button:disabled { background: #999; cursor: not-allowed; }
            textarea { width: 100%; height: 100px; margin-bottom: 20px; padding: 10px; border-radius: 4px; border: 1px solid #ccc; font-family: monospace; }
            select, input[type=text] { width: 100%; padding: 10px; margin-bottom: 20px; border-radius: 4px; border: 1px solid #ccc; font-size: 15px; box-sizing: border-box; }
            #status { margin-top: 20px; padding: 15px; border-radius: 4px; display: none; font-weight: bold; }
            .loading { background: #e1f5fe; color: #0288d1; }
            .split { background: #f5f5f5; border-radius: 4px; padding: 10px 14px; margin-bottom: 20px; font-size: 14px; }
            .success-box { background: #e8f5e9; color: #2e7d32; display: flex; flex-direction: column; gap: 10px; padding: 15px; border-radius: 4px; margin-top: 20px; }
            .download-btn { background: #2e7d32; text-decoration: none; text-align: center; color: white; padding: 10px; border-radius: 4px; font-weight: bold; display: inline-block; }
        </style>
    </head>
    <body>
        ${navHtml('extract')}
        <div class="card">
            <h2>🏢 SalesQL HR Lead Extractor</h2>
            <p>Make sure the Chrome started by <code>start-chrome.bat</code> is open and logged in. Enter company slugs, then run.</p>

            <label><strong>Target Company Slugs:</strong></label>
            <textarea id="companies">google, microsoft, stripe, airbnb, meta</textarea>

            <label><strong>Role you are targeting:</strong></label>
            <select id="role" onchange="onRoleChange()"></select>
            <input id="customRole" type="text" placeholder="Type the role (e.g. Robotics Engineer)" style="display:none;">

            <label><strong>Contact location:</strong></label>
            <select id="location">
                ${Object.entries(LOCATIONS).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}
            </select>

            <label><strong>Email finder (extension):</strong></label>
            <select id="finder">
                ${Object.entries(FINDERS).map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}
            </select>

            <label><strong>Contacts per company:</strong> <span id="perCompanyVal">1</span></label>
            <input id="perCompany" type="range" min="1" max="${MAX_PER_COMPANY}" value="1" style="width:100%; margin-bottom:20px;"
                   oninput="onTotalChange()">

            <div id="hrBlock">
                <label><strong>Of those, HR contacts:</strong> <span id="hrCountVal">1</span></label>
                <input id="hrCount" type="range" min="0" max="1" value="1" style="width:100%; margin-bottom:10px;"
                       oninput="updateSplit()">
                <div class="split" id="splitText"></div>
            </div>

            <button id="runBtn" onclick="triggerAutomation()">🚀 Launch Extraction Loop</button>
            <div id="status" class="loading">⚙️ Running in your open Chrome window...</div>

            <div id="downloadArea" style="display:none;" class="success-box">
                <span id="doneMsg">🎉 Extraction completed!</span>
                <a href="/download-csv" class="download-btn">📥 Download Final Company CSV</a>
            </div>
        </div>

        <script>
            var ROLES = ${JSON.stringify(ROLES)};
            var NO_ROLE = ${JSON.stringify(NO_ROLE)};
            var OTHER_ROLE = ${JSON.stringify(OTHER_ROLE)};

            var roleSel = document.getElementById('role');
            ROLES.forEach(function (r) {
                var o = document.createElement('option');
                o.value = r; o.textContent = r;
                roleSel.appendChild(o);
            });

            function currentRole() {
                var r = roleSel.value;
                if (r === OTHER_ROLE) return document.getElementById('customRole').value.trim();
                return r === NO_ROLE ? '' : r;
            }

            function onRoleChange() {
                document.getElementById('customRole').style.display = roleSel.value === OTHER_ROLE ? 'block' : 'none';
                // HR-only: every contact is HR, no split needed
                document.getElementById('hrBlock').style.display = roleSel.value === NO_ROLE ? 'none' : 'block';
                updateSplit();
            }

            function onTotalChange() {
                var total = parseInt(document.getElementById('perCompany').value, 10);
                document.getElementById('perCompanyVal').innerText = total;
                var hr = document.getElementById('hrCount');
                var prevMax = parseInt(hr.max, 10);
                var wasAll = parseInt(hr.value, 10) >= prevMax; // keep "all HR" when it was all HR
                hr.max = total;
                if (wasAll || parseInt(hr.value, 10) > total) hr.value = total;
                updateSplit();
            }

            function hrNow() {
                var total = parseInt(document.getElementById('perCompany').value, 10);
                if (roleSel.value === NO_ROLE) return total;
                return Math.min(parseInt(document.getElementById('hrCount').value, 10), total);
            }

            function updateSplit() {
                var total = parseInt(document.getElementById('perCompany').value, 10);
                var hr = hrNow();
                document.getElementById('hrCountVal').innerText = hr;
                document.getElementById('splitText').innerText =
                    hr + ' HR contact(s) + ' + (total - hr) + ' ' + (currentRole() || 'role-relevant') + ' contact(s) per company';
            }
            document.getElementById('customRole').addEventListener('input', updateSplit);
            onRoleChange();

            async function triggerAutomation() {
                var companies = document.getElementById('companies').value;
                var role = currentRole();
                var total = parseInt(document.getElementById('perCompany').value, 10);
                var hr = hrNow();
                if (roleSel.value === OTHER_ROLE && !role) { alert('Please type the role.'); return; }
                if (roleSel.value === NO_ROLE) { role = ''; hr = total; }

                document.getElementById('runBtn').disabled = true;
                document.getElementById('status').style.display = 'block';
                document.getElementById('downloadArea').style.display = 'none';

                try {
                    const response = await fetch('/run', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            companies: companies.split(',').map(c => c.trim()).filter(Boolean),
                            perCompany: total,
                            hrCount: hr,
                            role: role,
                            location: document.getElementById('location').value,
                            finder: document.getElementById('finder').value
                        })
                    });
                    const data = await response.json();
                    if (data.success) {
                        document.getElementById('doneMsg').innerText = (data.stopped ? '⚠️ Stopped early: ' + data.stopped + ' ' : '🎉 Done: ') + data.count + ' lead(s) extracted (' + data.hr + ' HR, ' + data.relevant + ' relevant).';
                        document.getElementById('downloadArea').style.display = 'flex';
                    } else {
                        alert(data.error || 'Extraction failed.');
                    }
                } catch (e) {
                    alert('Request failed: ' + e.message);
                } finally {
                    document.getElementById('status').style.display = 'none';
                    document.getElementById('runBtn').disabled = false;
                }
            }
        </script>
    </body>
    </html>
  `);
});

app.post('/run', async (c) => {
    if (isRunning) return c.json({ success: false, error: 'A run is already in progress.' }, 409);

    const body = await c.req.json();
    const targetCompanies = body.companies || [];
    const perCompany = Math.min(Math.max(parseInt(body.perCompany, 10) || 1, 1), MAX_PER_COMPANY);
    const role = String(body.role || '').trim();
    // No role chosen -> everything is HR (old behaviour). Otherwise split the quota.
    let hrQuota = role ? parseInt(body.hrCount, 10) : perCompany;
    if (Number.isNaN(hrQuota)) hrQuota = perCompany;
    hrQuota = Math.min(Math.max(hrQuota, 0), perCompany);
    const relevantQuota = role ? perCompany - hrQuota : 0;
    const location = LOCATIONS[body.location] ? body.location : 'india';
    emailFinder = FINDERS[body.finder] ? body.finder : 'both';
    stopReason = null;

    globalExtractionResults = [];
    isRunning = true;
    salesqlOutOfCredits = false;
    apolloMissingLogged = false;

    let browser;
    let page; // "list tab": company search + people list, stays on the people page
    let profilePage; // "profile tab": opens each profile for SalesQL / Apollo (Apollo's side panel opens in it)
    try {
        // "current" table only ever holds the contacts from this run
        try {
            await clearCurrent();
        } catch (dbErr) {
            console.error(`DB: ${dbErr.message} (continuing; "current" table may contain old rows)`);
        }

        // Titles to search for the chosen role (one LLM call, never throws; falls back to the role name)
        // Longest query first, then shorter ones in case LinkedIn rejects it (see runPhase).
        let roleKeywordVariants = [];
        if (relevantQuota > 0) {
            const titles = await getRoleKeywords(role);
            const build = (n) => encodeURIComponent(titles.slice(0, n).map((t) => `"${t}"`).join(' OR '));
            roleKeywordVariants = [...new Set([build(6), build(4), build(2)])];
        }
        console.log(`Plan per company: ${hrQuota} HR + ${relevantQuota} relevant${role ? ` (role: ${role})` : ''}, location: ${LOCATIONS[location]}, email finder: ${FINDERS[emailFinder]}`);

        console.log('🔌 Attaching to your running Chrome over CDP...');
        browser = await chromium.connectOverCDP(CDP_URL);

        // Reuse Chrome's existing default context: it holds your logins and extensions.
        const context = browser.contexts()[0];
        page = await context.newPage();
        profilePage = await context.newPage();

        for (const company of targetCompanies) {
            if (stopReason) break;
            await page.bringToFront();
            // Ask the LLM to find the legit company page. If that can't be done for any reason
            // (Gemini down, no search results, no confident match), fall back to the old behaviour:
            // use the typed name directly as the LinkedIn company slug.
            let resolved = null;
            try {
                resolved = await resolveCompanySlug(page, company);
            } catch (resolveErr) {
                console.error(`Company verification failed for "${company}": ${resolveErr.message}`);
            }
            if (!resolved) {
                if (!FALLBACK_TO_TYPED_SLUG) {
                    console.log(`Could not identify "${company}", skipping.`);
                    continue;
                }
                const fallbackSlug = company.trim().toLowerCase().replace(/\s+/g, '-');
                console.log(`Using typed name as slug for "${company}" -> ${fallbackSlug}`);
                resolved = { slug: fallbackSlug, reason: 'fallback to typed name' };
            }

            try {
                resolved.companyId = await getCompanyId(page, resolved.slug);
            } catch (idErr) {
                console.error(`Could not open the company page for "${company}": ${idErr.message}`);
            }
            if (!resolved.companyId) {
                console.log(`Could not find LinkedIn's company id for "${company}" (${resolved.slug}), skipping.`);
                continue;
            }
            console.log(`${company}: company id ${resolved.companyId}`);

            const handledIds = new Set(); // people already dealt with for this company (shared by both phases)

            // Phase 1: HR contacts (default)
            try {
                await runPhaseForLocation({
                    page, profilePage, company, resolved, role,
                    category: 'HR',
                    keywordVariants: [SEARCH_KEYWORDS],
                    quota: hrQuota,
                    useRelevanceFilter: false,
                    handledIds,
                }, location);
            } catch (err) {
                console.error(`Error processing HR contacts for ${company}:`, err.message);
            }

            // Phase 2: role-relevant, non-HR contacts
            if (relevantQuota > 0 && !stopReason) {
                if (hrQuota > 0) await page.waitForTimeout(Math.random() * 5000 + 5000);
                try {
                    await runPhaseForLocation({
                        page, profilePage, company, resolved, role,
                        category: 'Relevant',
                        keywordVariants: roleKeywordVariants,
                        quota: relevantQuota,
                        useRelevanceFilter: true,
                        handledIds,
                    }, location);
                } catch (err) {
                    console.error(`Error processing relevant contacts for ${company}:`, err.message);
                }
            }

            if (!stopReason) await page.waitForTimeout(Math.random() * 10000 + 15000);
        }

        const hrDone = globalExtractionResults.filter((r) => r.Category === 'HR').length;
        return c.json({
            success: true,
            count: globalExtractionResults.length,
            hr: hrDone,
            relevant: globalExtractionResults.length - hrDone,
            stopped: stopReason,
        });
    } catch (err) {
        console.error('Fatal error:', err.message);
        return c.json(
            { success: false, error: `Could not run. Is Chrome open via start-chrome.bat? (${err.message})` },
            500
        );
    } finally {
        isRunning = false;
        // Close only the tabs we opened; leave your Chrome running.
        try { if (profilePage) await profilePage.close(); } catch { }
        try { if (page) await page.close(); } catch { }
        // Disconnect Playwright without shutting down Chrome.
        try { if (browser) await browser.close(); } catch { }
    }
});

app.get('/download-csv', (c) => {
    if (globalExtractionResults.length === 0) return c.text('No data available to download.', 400);

    try {
        const parser = new Parser({ fields: ['Company', 'Category', 'Role', 'FullName', 'LinkedInProfile', 'EmailAddress', 'EmailType', 'EmailStatus', 'AllEmails', 'Source'] });
        const csvData = parser.parse(globalExtractionResults);

        c.header('Content-Type', 'text/csv');
        c.header('Content-Disposition', 'attachment; filename=extracted_hr_decision_makers.csv');
        return c.text(csvData);
    } catch (err) {
        return c.text('Failed to build CSV file.', 500);
    }
});

console.log('🌐 Local Web App active at: http://localhost:3000');
serve({ fetch: app.fetch, port: 3000 });
checkModels();