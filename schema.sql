-- Run this once in the Supabase SQL editor.
-- If your tables already exist, only the "ALTER TABLE ... ADD COLUMN" lines at the bottom are needed.

create table if not exists contacts_total (
    linkedin_id      text primary key,
    company          text,
    company_slug     text,
    full_name        text,
    linkedin_profile text,
    email_address    text,
    email_type       text,
    email_status     text,
    all_emails       text,
    contact_category text,                                -- 'HR' or 'Relevant'
    target_role      text,                                -- role chosen in the UI (for 'Relevant')
    created_at       timestamptz not null default now(),  -- first time this contact was extracted
    updated_at       timestamptz not null default now()   -- last time its details were written
);

create table if not exists contacts_current (
    linkedin_id      text primary key,
    company          text,
    company_slug     text,
    full_name        text,
    linkedin_profile text,
    email_address    text,
    email_type       text,
    email_status     text,
    all_emails       text,
    contact_category text,
    target_role      text,
    extracted_at     timestamptz not null default now()
);

-- The app uses the service_role key from your server's .env, which bypasses RLS.
-- Turning RLS on (with no policies) keeps the tables closed to the public anon key.
alter table contacts_total   enable row level security;
alter table contacts_current enable row level security;

-- ===== MIGRATION for tables created before the role feature (safe to run more than once) =====
alter table contacts_total   add column if not exists contact_category text;
alter table contacts_total   add column if not exists target_role      text;
alter table contacts_current add column if not exists contact_category text;
alter table contacts_current add column if not exists target_role      text;