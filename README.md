# LinkedIn Lead Extractor & Cold Mail Automation

A local web app that finds HR and role-relevant contacts at target companies on LinkedIn, reveals their emails with the **SalesQL** Chrome extension, stores them in **Supabase**, and helps you send cold emails: it appends the leads to a **Google Sheet** for mail merge and drafts a personalized email template from your resume with free **LLMs** (Gemini, Groq, OpenRouter).

It drives **your own Chrome** (with your LinkedIn and SalesQL logins) through **Playwright** over the Chrome DevTools Protocol, so nothing has to log in again.

> [!WARNING]
> Automating LinkedIn is against LinkedIn's User Agreement and can get an account restricted. Use small volumes, at your own risk. SalesQL reveals use your SalesQL credits.

---

## ✨ Features

### Tab 1: Extract leads
- **Company resolution:** a typed name (e.g. `google`) is matched to the official LinkedIn company page by an LLM.
- **HR + role-relevant contacts:** pick a role (e.g. *AI Scientist*); an LLM generates matching LinkedIn titles (Head of AI, ML Engineer...) and filters out off-target people. A slider splits each company's quota between HR and role contacts (up to 40 per company).
- **Location filter:** Indian profiles, non-Indian profiles (US, UK, Canada, Germany, Australia, Singapore, UAE, France, Netherlands, Ireland, Japan), or 50% of each.
- **Robust search:** uses LinkedIn people search filtered by company and location, reads results without relying on LinkedIn's CSS class names, and pages through results.
- **SalesQL email reveal:** clicks *Reveal Info & Add* / *Retrieve*, waits for SalesQL to finish loading, retries when SalesQL reports *"We couldn't add the contact"*, and prefers the Work email.
- **No wasted credits:** people already in the database for that company are skipped without opening their profile.
- **Human-paced:** randomized delays between pages, profiles (8–15 s) and companies (15–25 s).
- **CSV export** of the latest run.

### Tab 2: Mail merge
- **Google Sheets export:** appends the latest run as `FirstName | Recipient | Company | Email Sent`, tidies names (`Dr. Jane Doe` → `Jane`, `AMAZON` → `Amazon`) and skips emails already in the sheet. A **Use previous link** button refills the last sheet you used.
- **AI email drafts:** upload your resume (PDF, DOCX or TXT), pick the role, and get a template with `{{FirstName}}` and `{{Company}}` placeholders, using only facts from your resume.
- **Model picker:** choose one or more free models to get one draft from each and pick the best; with nothing chosen, a random available model writes it.

### LLM layer
- Every LLM call goes through `llm.js`: **Gemini first**, then **Groq** and **OpenRouter** when Gemini is busy or out of quota (one attempt per model, two rounds).
- Models a provider no longer offers are disabled at startup; models that answer *payment required / forbidden / not found* (HTTP 402/403/404) are disabled after the first failure and shown greyed out in the picker.

---

## 📌 Project structure

| File | What it does |
|---|---|
| [server.js](server.js) | [Hono](https://hono.dev/) web app on `http://localhost:3000`, the Extract page, LinkedIn search and SalesQL automation over CDP. |
| [llm.js](llm.js) | Multi-provider LLM client with failover (Gemini, Groq, OpenRouter, optional Cerebras). |
| [resolveCompany.js](resolveCompany.js) | LLM prompts: company page matching, role titles, relevance filtering. |
| [mailMerge.js](mailMerge.js) | Mail Merge page: Google Sheets API (service account JWT via `node:crypto`), resume parsing, multi-model drafts. |
| [db.js](db.js) | Supabase access: deduplication lookups, saving contacts, reading the latest run. |
| [schema.sql](schema.sql) | Supabase tables `contacts_total` and `contacts_current`. |
| [start-chrome.bat](start-chrome.bat) | Starts a separate Chrome profile (`C:\chrome-debug`) with remote debugging on port 9222. |
| [.env.example](.env.example) | All settings, with placeholders. |

---

## 🚀 Prerequisites

- **Windows** (for `start-chrome.bat`; on macOS/Linux start Chrome yourself with `--remote-debugging-port=9222 --user-data-dir=<folder>`)
- **Node.js 18+** and **Google Chrome**
- A **LinkedIn** account and the **SalesQL** extension with credits
- A free **Supabase** project
- At least one LLM key: **Gemini** ([AI Studio](https://aistudio.google.com/apikey)), **Groq** ([console](https://console.groq.com/keys)) or **OpenRouter** ([keys](https://openrouter.ai/keys))
- *(Optional, for Sheets export)* a **Google Cloud service account** with the Google Sheets API enabled

---

## 🛠️ Setup

### 1. Install

```bash
git clone https://github.com/Aditya-Karan/Cold-mail-send-automation.git
cd Cold-mail-send-automation
npm install
```

For Word (`.docx`) resumes in the Mail Merge tab, also run `npm install mammoth`.

### 2. Configure `.env`

```bash
cp .env.example .env      # Windows: copy .env.example .env
```

Fill in `.env` (see [.env.example](.env.example) for every option):

| Variable | Required | Notes |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_KEY` | yes | Use the **service_role** key (Supabase → Project Settings → API). |
| `GEMINI_API_KEY` | one LLM key | Primary model; `LLM_MODEL` / `LLM_FALLBACK_MODEL` choose the Gemini models. |
| `GROQ_API_KEY`, `OPENROUTER_API_KEY` | optional | Free fallbacks, also selectable in the Mail Merge picker. |
| `CEREBRAS_API_KEY` + `CEREBRAS_MODELS` | optional | Needs a paid Cerebras plan. |
| `GROQ_MODELS`, `OPENROUTER_MODELS` | optional | Comma-separated model lists, if a provider renames models. |
| `GOOGLE_SERVICE_ACCOUNT_FILE` | for Sheets | Path to the service account JSON key (or `GOOGLE_SERVICE_ACCOUNT_JSON` inline). |
| `GOOGLE_SHEET_ID`, `GOOGLE_SHEET_TAB` | optional | Pre-fill the sheet link and tab. |

> [!IMPORTANT]
> `.env` and all `*.json` files except `package.json` / `package-lock.json` are git-ignored. Keep your service account key and `.env` out of the repository.

### 3. Create the database tables

In the Supabase **SQL Editor**, run [schema.sql](schema.sql). It creates `contacts_total` (every contact ever extracted, keyed by LinkedIn ID) and `contacts_current` (the latest run), with Row Level Security on.

### 4. Set up Chrome once

Run `start-chrome.bat`. In the Chrome window that opens:
1. Log into **LinkedIn**.
2. Install **SalesQL** from the Chrome Web Store and sign in.

Logins are kept in `C:\chrome-debug`, so this is a one-time step.

### 5. (Optional) Google Sheets

Create a service account in Google Cloud, enable the **Google Sheets API**, download its JSON key, and share your sheet with the service account's `client_email` as **Editor**.

---

## 💻 Running

1. Close any earlier debug Chrome windows, then run `start-chrome.bat` and leave that window open.
2. Start the app:
   ```bash
   node server.js
   ```
3. Open **http://localhost:3000**.

### Extract leads
1. Enter company names separated by commas (e.g. `google, microsoft, stripe`).
2. Pick a role, or `None (HR only)`, or `Other...` to type one.
3. Pick the contact location.
4. Set contacts per company and the HR / role split.
5. Click **Launch Extraction Loop**, then **Download Final Company CSV** when done. Progress is printed in the terminal.

### Mail merge
1. **Preview latest run**, paste your Google Sheet link (or click **Use previous link**) and click **Append to Google Sheet**.
2. Upload your resume, pick the role and models, click **Generate draft**, choose a draft with **Use this draft**, edit it, and copy it into your mail merge tool.

---

## 📂 Output fields

| CSV field | Supabase column | Description |
|---|---|---|
| `Company` | `company` | Company name as typed (uppercase) |
| `Category` | `contact_category` | `HR` or `Relevant` |
| `Role` | `target_role` | Target role (for `Relevant`) |
| `FullName` | `full_name` | Contact's name |
| `LinkedInProfile` | `linkedin_profile` | Profile URL |
| `EmailAddress` | `email_address` | Primary email (Work preferred) |
| `EmailType` | `email_type` | SalesQL tag (`Work`, `Direct`...) |
| `EmailStatus` | `email_status` | `verified` / `unverified` |
| `AllEmails` | `all_emails` | All emails found, `;` separated |
| — | `linkedin_id` | LinkedIn profile handle (deduplication key) |
| — | `company_slug` | Resolved LinkedIn company slug |

---

## ⚠️ Troubleshooting

| Message / symptom | Fix |
|---|---|
| `Could not run. Is Chrome open via start-chrome.bat?` | Start Chrome with `start-chrome.bat`; port 9222 must be free. |
| `Could not find LinkedIn's company id` | Check the company name, or type its LinkedIn slug (the part after `/company/`). |
| `SalesQL extension did not load` / `sidebar did not open` | Make sure SalesQL is installed and signed in, in the `C:\chrome-debug` Chrome. |
| `SalesQL could not add <name> after 3 attempts` | An error on SalesQL's side for that profile; it is skipped. Report the profile URL to SalesQL support if it keeps happening. |
| `[llm] ... HTTP 429` / `503` | Quota or high demand; the next model is used automatically. |
| A model is greyed out in the picker | The provider refused it (402/403/404) or no longer offers it; set `GROQ_MODELS` / `OPENROUTER_MODELS` to other models. |
| `Google refused access (403)` | Share the sheet with the service account email as Editor and enable the Google Sheets API. |
| Word resumes fail | `npm install mammoth`, or upload a PDF. |
| `Could not read any text from that resume` | The PDF is a scanned image; upload a text PDF, DOCX or TXT. |

---

## 📄 Resume entry

**AI-Powered B2B Lead Generation & Cold Outreach Automation Platform**
*JavaScript, Node.js, Hono, Playwright, Chrome DevTools Protocol, Google Gemini, Groq, OpenRouter, Supabase, PostgreSQL, Google Sheets API, REST APIs*

- Built a **lead generation pipeline** in **Node.js** with **Playwright** and **CDP** to automate **LinkedIn** search with **geo-location filters** and extract work emails via **SalesQL**.
- Engineered a **multi-LLM failover** layer across **Gemini, Groq and OpenRouter** (8 models), cutting **rate-limit (HTTP 429)** recovery from ~30 s to **under 2 s**.
- Designed a **Supabase (PostgreSQL)** store with **deduplication** and a **Google Sheets API** mail merge using **Generative AI** to draft personalized emails from **PDF/DOCX** resumes.
