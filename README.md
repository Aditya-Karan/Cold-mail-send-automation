# SalesQL LinkedIn Lead Extractor & Mail Merge Hub

An end-to-end B2B lead generation and cold outreach pipeline that discovers, verifies, and extracts verified HR and role-relevant decision-maker emails from LinkedIn using the **SalesQL Chrome Extension**, **Playwright over Chrome DevTools Protocol (CDP)**, **Google Gemini AI**, and **Supabase**. Includes a built-in **Mail Merge** suite to sync leads directly to Google Sheets and generate personalized cold outreach emails from your resume.

---

## ✨ Features

- **Automated SalesQL Extraction**: Connects to your active Chrome browser via CDP (`port 9222`) without needing to re-login to LinkedIn or SalesQL.
- **Dual-Category Targeting (HR + Relevant Roles)**:
  - Extract HR decision-makers (Talent Acquisition, Recruiters, HR Managers).
  - Extract role-specific peers & hiring managers (e.g. AI Scientists, Engineering Managers, Directors, CTOs).
  - Flexible split slider to choose exactly how many HR vs. Role-relevant contacts to pull per company.
- **AI Company & Role Intelligence (Gemini)**:
  - Resolves typed company names to official LinkedIn company slugs.
  - Dynamically determines real-world LinkedIn search titles for any chosen role.
  - Uses AI relevance filtering to discard off-target candidates from the role-relevant pool.
- **Persistent Database & Deduplication (Supabase)**:
  - `contacts_total`: Stores historical leads indexed by `linkedin_id` to prevent re-extracting the same person or burning SalesQL credits.
  - `contacts_current`: Tracks only the leads extracted during the most recent run.
- **Infinite Pagination & Accurate Quotas**: Scrolls candidate lists and clicks *"Show more results"*; skipped/duplicate profiles do not consume quota slots.
- **Integrated Mail Merge Hub**:
  - **Google Sheets Sync**: 1-click append from the latest run to Google Sheets (`FirstName` | `Recipient` | `Company` | `Email Sent`) using lightweight Google Service Account JWT auth.
  - **AI Cold Email Generator**: Upload a resume (PDF, Word DOCX, or TXT) and target role to generate tailored email drafts with `{{FirstName}}` and `{{Company}}` placeholders.

---

## 📌 Architecture & Key Files

| File | Description |
|---|---|
| **[start-chrome.bat](file:///d:/javascript/Proj-2/start-chrome.bat)** | Launches an isolated Chrome instance with remote debugging on port `9222` and persistent user profile at `C:\chrome-debug`. |
| **[server.js](file:///d:/javascript/Proj-2/server.js)** | Main [Hono](https://hono.dev/) server hosting the web app (`http://localhost:3000`), CDP controller across two tabs, and orchestration engine. |
| **[resolveCompany.js](file:///d:/javascript/Proj-2/resolveCompany.js)** | Google Gemini integration for company slug resolution, role keywords generation, and relevance filtering. |
| **[db.js](file:///d:/javascript/Proj-2/db.js)** | Supabase database layer for checking existing leads, upserting contacts, and fetching latest run results. |
| **[schema.sql](file:///d:/javascript/Proj-2/schema.sql)** | Supabase SQL schema defining `contacts_total` and `contacts_current` with Row Level Security (RLS) and migration queries. |
| **[mailMerge.js](file:///d:/javascript/Proj-2/mailMerge.js)** | Mail merge backend: Google Sheets API integration (pure `node:crypto`) and Gemini resume-tailored email drafting. |

---

## 🚀 Prerequisites

1. **Operating System**: Windows (required for `start-chrome.bat`)
2. **Node.js**: v18.0.0 or higher
3. **Google Chrome**: Installed on your system
4. **LinkedIn Account**: Active account (logged in inside the debug Chrome window)
5. **SalesQL Extension**: Installed in the debug Chrome instance with available credits
6. **Google Gemini API Key**: For AI company resolution, candidate filtering, and email generation
7. **Supabase Project**: Free database instance
8. *(Optional)* **Google Cloud Service Account**: For syncing leads to Google Sheets

---

## 🛠️ Installation & Setup

### 1. Clone & Install Dependencies

```bash
git clone https://github.com/ARox2005/LinkedIn-Email-Finder.git
cd LinkedIn-Email-Finder
npm install
```

> [!NOTE]
> If you plan to upload Word resumes (`.docx`) in the Mail Merge tab, install the optional `mammoth` parser:
> ```bash
> npm install mammoth
> ```

### 2. Configure Environment Variables

Copy [.env.example](file:///d:/javascript/Proj-2/.env.example) to `.env`:

```env
# Google Gemini
GEMINI_API_KEY=your_gemini_api_key_here
LLM_MODEL=gemini-3.8-flash
LLM_FALLBACK_MODEL=gemini-2.5-flash-lite

# Supabase
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_KEY=your_supabase_service_role_secret_key

# (Optional) Google Sheets Service Account for Mail Merge
GOOGLE_SERVICE_ACCOUNT_FILE=path/to/service-account.json
# Or inline JSON:
# GOOGLE_SERVICE_ACCOUNT_JSON={"type":"service_account",...}
```

> [!IMPORTANT]
> Use the **`service_role`** secret key for `SUPABASE_SERVICE_KEY` (Supabase Dashboard > Settings > API) so the backend can bypass Row Level Security to insert records.

### 3. Setup Supabase Database

1. Navigate to the **SQL Editor** in your [Supabase Dashboard](https://supabase.com/dashboard).
2. Open and run the statements in [schema.sql](file:///d:/javascript/Proj-2/schema.sql).
3. This creates:
   - `contacts_total`: Lifetime database of leads.
   - `contacts_current`: Leads from the current run.
   - Adds `contact_category` (`HR` or `Relevant`) and `target_role` columns.

### 4. First-Time Chrome & SalesQL Setup

Run the batch script:
```cmd
start-chrome.bat
```

In the Chrome window that opens:
1. Log into your **[LinkedIn](https://www.linkedin.com)** account.
2. Install the **SalesQL** extension from the Chrome Web Store.
3. Open the SalesQL extension icon and sign in.
4. *All logins are permanently saved in `C:\chrome-debug`. You only need to do this once.*

---

## 💻 Running the Application

### Step 1: Start Chrome in Debug Mode
Ensure any existing instances of the debug Chrome are closed, then run:
```cmd
start-chrome.bat
```
*(Leave this Chrome window open during automation).*

### Step 2: Start the Web App
```bash
node server.js
```
The application will be live at **`http://localhost:3000`**.

---

## 🖥️ Using the Web Hub

### Tab 1: Extract Leads (`/`)

1. **Target Company Slugs**: Enter company names or slugs separated by commas (e.g. `google, microsoft, stripe, airbnb, meta`).
2. **Role you are targeting**:
   - Choose `None (HR only)` to extract recruiters and HR managers only.
   - Choose a specific role (e.g. `AI Scientist`, `Software Engineer`, `Product Manager`) or pick `Other...` to enter a custom role.
3. **Contacts per company & Split Slider**:
   - Set the total quota (up to 40 per company).
   - Adjust the split between **HR contacts** and **Role-relevant contacts**.
4. Click **🚀 Launch Extraction Loop**.
5. Once complete, click **📥 Download Final Company CSV** to download `extracted_hr_decision_makers.csv`.

---

### Tab 2: Mail Merge (`/mail-merge`)

1. **Google Sheets Export**:
   - Previews clean rows from the latest extraction: `FirstName`, `Recipient`, `Company`.
   - Cleans names (removes Dr./Prof., trims commas) and tidies company names (e.g. `AMAZON` → `Amazon`).
   - Paste your Google Sheet URL or ID and click **Append to Google Sheet**.
   - Automatically skips contacts whose emails already exist in the sheet.
   - *(Note: Share your Google Sheet with the Service Account email as Editor).*
2. **AI Cold Outreach Draft Generator**:
   - Upload your Resume (`.pdf`, `.docx`, `.txt`).
   - Choose your target role and optionally supply your resume/portfolio link.
   - Add custom notes (e.g. "Focus on distributed systems").
   - Click **Generate Draft with Gemini** to generate:
     - Optimized Subject Line.
     - Email body populated with `{{FirstName}}` and `{{Company}}` tags.
     - 3–5 bullet points highlighting relevant achievements extracted strictly from your resume.

---

## 📂 Output Data Schema

Exported CSV files and Supabase records include the following fields:

| Field | Supabase Column | Description |
|---|---|---|
| `Company` | `company` | Company name (uppercase) |
| `Category` | `contact_category` | `HR` or `Relevant` |
| `Role` | `target_role` | Target role (if `Relevant`) |
| `FullName` | `full_name` | Contact's full name |
| `LinkedInProfile` | `linkedin_profile` | Direct URL to LinkedIn profile |
| `EmailAddress` | `email_address` | Primary email (Work email preferred) |
| `EmailType` | `email_type` | Email tag (`work`, `personal`) |
| `EmailStatus` | `email_status` | Verification state (`verified` / `unverified`) |
| `AllEmails` | `all_emails` | Semicolon-delimited list of all found emails |
| `LinkedInId` | `linkedin_id` | Unique LinkedIn profile handle |
| `CompanySlug` | `company_slug` | Resolved LinkedIn company slug |

---

## ⚠️ Troubleshooting & Tips

- **`Could not run. Is Chrome open via start-chrome.bat?`**: Ensure Chrome was launched via `start-chrome.bat` and port `9222` is not blocked by another process.
- **`SalesQL sidebar did not open`**: Confirm that the SalesQL extension is enabled and logged in within the `C:\chrome-debug` browser.
- **`Google refused access (403)`**: Share the Google Sheet with the `client_email` listed in your Google service account JSON as an **Editor**, and enable the Google Sheets API in Google Cloud Console.
- **Word (.docx) resumes fail in Mail Merge**: Run `npm install mammoth` to enable Word document parsing.
- **LinkedIn Rate Limiting**: The system includes built-in randomized delays between profiles (8–15s) and companies (15–25s) to protect your account.
