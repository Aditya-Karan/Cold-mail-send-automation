// db.js: Supabase storage for extracted contacts.
//   contacts_total   every contact ever extracted (upserted by linkedin_id)
//   contacts_current only the contacts extracted in the latest run (wiped at the start of each run)
import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config();

const { SUPABASE_URL, SUPABASE_SERVICE_KEY } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_KEY) {
    throw new Error('SUPABASE_URL and SUPABASE_SERVICE_KEY must be set in your .env file.');
}
const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

const TOTAL = 'contacts_total';
const CURRENT = 'contacts_current';

// The "LinkedIn ID" is the part after /in/ in the profile URL.
export function linkedinIdFromUrl(url) {
    const m = url.match(/\/in\/([^/?#]+)/);
    return m ? decodeURIComponent(m[1]) : null;
}

// Empty the "current" table at the start of a run.
export async function clearCurrent() {
    const { error } = await supabase.from(CURRENT).delete().neq('linkedin_id', '');
    if (error) throw new Error(`Could not clear ${CURRENT}: ${error.message}`);
}

// Look up which of these LinkedIn IDs are already in the total table. Returns Map(id -> row).
export async function getExisting(ids) {
    if (ids.length === 0) return new Map();
    const { data, error } = await supabase.from(TOTAL).select('*').in('linkedin_id', ids);
    if (error) throw new Error(`Could not read ${TOTAL}: ${error.message}`);
    return new Map(data.map((r) => [r.linkedin_id, r]));
}

// All contacts from the latest run (the "current" table), oldest first. Pages through Supabase's 1000-row limit.
export async function getCurrentContacts() {
    const out = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
            .from(CURRENT)
            .select('company, full_name, all_emails, extracted_at')
            .order('extracted_at', { ascending: true })
            .order('linkedin_id', { ascending: true })
            .range(from, from + PAGE - 1);
        if (error) throw new Error(`Could not read ${CURRENT}: ${error.message}`);
        out.push(...data);
        if (data.length < PAGE) break;
    }
    return out;
}

const normEmails = (s) => (s || '').split(';').map((x) => x.trim()).filter(Boolean).sort().join('; ');

// True if the freshly extracted row differs from what is stored.
export function hasChanged(existing, row) {
    return (
        existing.company_slug !== row.CompanySlug ||
        existing.email_address !== row.EmailAddress ||
        existing.email_type !== row.EmailType ||
        existing.email_status !== row.EmailStatus ||
        normEmails(existing.all_emails) !== normEmails(row.AllEmails)
    );
}

// Upsert into both tables. Never throws: a database hiccup should not kill a long run.
export async function saveContact(row) {
    const rec = {
        linkedin_id: row.LinkedInId,
        company: row.Company,
        company_slug: row.CompanySlug,
        full_name: row.FullName,
        linkedin_profile: row.LinkedInProfile,
        email_address: row.EmailAddress,
        email_type: row.EmailType,
        email_status: row.EmailStatus,
        all_emails: row.AllEmails,
        contact_category: row.Category || 'HR', // 'HR' or 'Relevant'
        target_role: row.Role || null,          // the role picked in the UI (for 'Relevant' contacts)
    };
    const now = new Date().toISOString();

    const t = await supabase.from(TOTAL).upsert({ ...rec, updated_at: now }, { onConflict: 'linkedin_id' });
    if (t.error) console.error(`DB: failed to save ${row.LinkedInId} to ${TOTAL}:`, t.error.message);

    const c = await supabase.from(CURRENT).upsert({ ...rec, extracted_at: now }, { onConflict: 'linkedin_id' });
    if (c.error) console.error(`DB: failed to save ${row.LinkedInId} to ${CURRENT}:`, c.error.message);
}