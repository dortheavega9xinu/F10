# F10 — Complete Backend & Deployment Setup Guide

This guide walks step-by-step through every service needed to run **F10** (`by Artic Lab`) smoothly in production (Vercel + Firebase + Cloudflare R2 + Meta Graph API) and locally.

---

## Architecture Overview

| Layer | Technology | Purpose |
| --- | --- | --- |
| Frontend | React 19 + Vite + Tailwind CSS | Workspace UI (`Post`, `Pages`, `Accounts`, `Analytics`, `Admin`) |
| Backend API | Express (`api/_metaApp.ts`) via Vercel Function (`api/index.ts`) | Verifies Firebase ID tokens, encrypts Meta tokens, signs R2 URLs, calls Meta Graph API |
| Auth & Database | Firebase Authentication + Cloud Firestore | User accounts, Facebook account/page metadata, tags, cached `pictureUrl`, encrypted token vault (`fbTokens`), Reel post logs |
| Video Storage | Cloudflare R2 (S3-compatible) | Direct browser-to-R2 presigned video uploads (up to 1 GB each, bypasses Vercel's 4.5 MB body limit) |
| Publishing | Meta Graph API `v21.0` | Syncs Pages/insights/profile pictures and pulls Reels from R2 via `file_url` |
| Hosting | Vercel (`vercel.json`) | Serves static `dist/` frontend and routes `/api/*` to serverless handler |

> **Important Security Note:** Raw Meta access tokens are **never** stored in `localStorage`, `sessionStorage`, or plaintext Firestore. The server encrypts them using **AES-256-GCM** (`TOKEN_ENCRYPTION_KEY`) before storing ciphertext in `users/{uid}/fbTokens/{accountId}`.

---

## Prerequisites

Create accounts on:
1. **GitHub** (to host your repository)
2. **Vercel** (free tier works for frontend + API routes)
3. **Firebase** (Auth + Cloud Firestore)
4. **Cloudflare** (R2 Object Storage — generous free tier with zero egress fees)
5. **Meta for Developers** (to generate Page-scoped Facebook access tokens)

---

## Step 1 — Firebase Setup

1. Open the [Firebase Console](https://console.firebase.google.com/) and select your project (or create a new one).
2. **Enable Authentication:**
   - Go to **Build → Authentication → Sign-in method**.
   - Enable **Email/Password** (and **Google** if needed).
3. **Add Authorized Domains (CRITICAL for custom domains):**
   - Go to **Authentication → Settings → Authorized domains**.
   - Add your production domain (e.g. `f10.articlab.org`) and any Vercel preview/production domains (`your-project.vercel.app`).
   - Quick link format:
     `https://console.firebase.google.com/project/<YOUR_PROJECT_ID>/authentication/settings`
4. **Verify Firestore Database:**
   - Check `firebase-applet-config.json` in the repo root.
   - Make sure `projectId` and `firestoreDatabaseId` match your actual Firebase project and database name (do **not** rely on `(default)` if using a named database).
5. **Deploy Security Rules:**
   - Whenever `firestore.rules` changes, deploy it via the Firebase CLI:
     ```bash
     npm install -g firebase-tools
     firebase login
     firebase deploy --only firestore:rules --project <YOUR_PROJECT_ID>
     ```
   - *(If deploying from AI Studio, rules are deployed automatically via the Firebase integration.)*
6. **Admin Access:**
   - Admin access is granted to a verified admin email configured in `firestore.rules` (`admin@articlab.org`) **or** by creating a document at `admins/{uid}` with `{ "granted": true }` via the Firebase Console.
   - Review and tighten `firestore.rules` before sharing your app publicly.

---

## Step 2 — Generate `TOKEN_ENCRYPTION_KEY`

This server-only secret encrypts and decrypts Meta access tokens across serverless instances on Vercel.

Generate a strong random key using **one** of these commands:

- **Node.js (works on Windows, macOS, Linux):**
  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
  ```
- **macOS / Linux (`openssl`):**
  ```bash
  openssl rand -base64 32
  ```

Save the generated string safely.

> **Warning:**
> - **Never** commit `TOKEN_ENCRYPTION_KEY` to GitHub.
> - **Do not change it randomly** after users connect accounts — changing the key will make previously encrypted tokens unreadable until users reconnect.

---

## Step 3 — Cloudflare R2 Setup (Bulk Video Uploads)

Because Vercel serverless functions limit HTTP request bodies to ~4.5 MB, F10 uploads Reels **directly from the browser to Cloudflare R2** using short-lived presigned URLs. Meta then pulls the video from R2 via `file_url`.

### 3.1 Create an R2 Bucket
1. Open the [Cloudflare Dashboard](https://dash.cloudflare.com/) → **R2 Object Storage**.
2. Click **Create bucket**.
3. Give it a lowercase name (example: `f10-reels`).
4. Leave region on **Automatic** and click **Create bucket**.

### 3.2 Get `R2_ACCOUNT_ID`
- On the main **R2 Object Storage** overview page (right sidebar under **Account Details**), copy your **Account ID** (32-character hex string).

### 3.3 Create an R2 API Token (Credentials)
1. In **R2 Object Storage**, click **Manage R2 API Tokens** → **Create API token**.
2. Set:
   - **Token name:** `f10-server`
   - **Permissions:** `Object Read & Write`
   - **Specify bucket(s):** Select your bucket (e.g. `f10-reels`) for least privilege
   - **TTL:** Forever (or your preferred rotation schedule)
3. Click **Create API Token**.
4. Immediately copy and save (shown **only once**):
   - **Access Key ID** → `R2_ACCESS_KEY_ID`
   - **Secret Access Key** → `R2_SECRET_ACCESS_KEY`

### 3.4 Configure Bucket CORS Policy (REQUIRED)
Without CORS, browser uploads to R2 fail immediately.
1. Open your bucket (`f10-reels`) → **Settings** → **CORS Policy** → **Add CORS policy**.
2. Paste this JSON (replace `https://f10.articlab.org` with your real domain; keep `localhost:3000` if testing locally):
   ```json
   [
     {
       "AllowedOrigins": [
         "https://f10.articlab.org",
         "http://localhost:3000"
       ],
       "AllowedMethods": [
         "PUT",
         "GET",
         "HEAD"
       ],
       "AllowedHeaders": [
         "content-type",
         "content-length",
         "x-amz-content-sha256",
         "x-amz-date",
         "authorization"
       ],
       "ExposeHeaders": [
         "ETag"
       ],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
3. Save changes.

### 3.5 Configure 1-Day Lifecycle Auto-Delete Rule (Recommended Safety Net)
F10 automatically deletes temporary videos from R2 right after every target Page succeeds. Adding a 1-day lifecycle rule guarantees abandoned or canceled uploads never pile up either.
1. Open your bucket → **Settings** → **Object lifecycle rules** → **Add rule**.
2. Set:
   - **Rule name:** `cleanup-temp-reels`
   - **Prefix:** `reels/`
   - **Delete uploaded objects after:** `1` day
3. Save the rule.

### 3.6 `R2_PUBLIC_BASE_URL` (Optional)
- **Leave it EMPTY** to keep your bucket completely private — F10's backend automatically generates a 1-hour signed GET URL for Meta to pull the video.
- Only set `R2_PUBLIC_BASE_URL` (e.g. `https://media.yourdomain.com`) if you intentionally attached a custom public domain or enabled `r2.dev`.

---

## Step 4 — Vercel Deployment & Environment Variables

1. Push your repository to **GitHub**.
2. Go to [Vercel](https://vercel.com/new) → **Import** your GitHub repository.
3. Vercel automatically uses the repo's `vercel.json`:
   - `outputDirectory`: `dist`
   - Routes `/api/*` → `/api/index`
   - Bundles `firebase-applet-config.json` into the serverless function
   - Routes all other paths to `index.html` (SPA fallback)
4. Go to **Project Settings → Environment Variables** and add:

| Variable | Required | Description / Example |
| --- | --- | --- |
| `TOKEN_ENCRYPTION_KEY` | **Yes** | Random 32-byte base64 key from Step 2 |
| `FIREBASE_PROJECT_ID` | Recommended | Your Firebase `projectId` (falls back to `firebase-applet-config.json`) |
| `R2_ACCOUNT_ID` | **Yes** | Cloudflare Account ID |
| `R2_ACCESS_KEY_ID` | **Yes** | R2 API Token Access Key ID |
| `R2_SECRET_ACCESS_KEY` | **Yes** | R2 API Token Secret Access Key |
| `R2_BUCKET_NAME` | **Yes** | R2 bucket name (e.g. `f10-reels`) |
| `R2_PUBLIC_BASE_URL` | Optional | Leave blank for private bucket (recommended) |
| `CRON_SECRET` | Recommended | Random secret to protect `GET /api/cron/photo-queue` and `GET /api/cron/reel-queue` (lets Vercel Cron or a free external cron drain queued **Image Post** and **Reel Schedule** batches with your browser closed) |

> **Apply to:** `Production` (and `Preview` if you use preview deployments).

> **Background Queues (Image Post & Slow Reel Schedule):** Queued photos (`images/`) and scheduled Reels (`reel-queue-media/`) stay safely in R2 for days until Facebook confirms each schedule, then auto-delete. To keep draining rate-limited batches 24/7 even when no browser tab is open, point a cron service at `GET https://<your-domain>/api/cron/photo-queue` (every 1–2 min) and `GET https://<your-domain>/api/cron/reel-queue` (every 2–5 min) with header `Authorization: Bearer <CRON_SECRET>`. *(Keep your R2 1-day lifecycle rule scoped strictly to `reels/` so queued `images/`, `reel-queue-media/`, `photo-jobs/`, and `reel-jobs/` are never deleted prematurely.)*

5. **Redeploy** from **Deployments → ... → Redeploy** after adding or changing any environment variable (env changes only take effect on a new deploy).
6. **Custom Domain (optional):**
   - Go to **Settings → Domains** → add `f10.articlab.org`.
   - Create the DNS record Vercel displays (`CNAME` or `A`) in your DNS provider (e.g. Cloudflare DNS).
   - If using Cloudflare DNS, start with DNS-only or Full (strict) SSL to avoid redirect loops.
   - Confirm the domain is also added under **Firebase Authorized Domains** (Step 1.3).

---

## Step 5 — Meta (Facebook) Access Token Setup

1. Open [Meta for Developers](https://developers.facebook.com/tools/explorer/) (or create a **System User** token in Meta Business Manager for long-term stability).
2. Ensure your token includes these permissions:
   - `pages_show_list` — list all managed Facebook Pages & fetch profile pictures
   - `pages_manage_posts` — publish Reels & save drafts
   - `pages_read_engagement` — read Page stats & engagement
   - `read_insights` — read 30-day reach/views metrics *(optional, unlocks Analytics)*
3. In F10, go to **Workspace → Accounts → Connect with Token**, paste the token, and click **Sync**.
   - F10 validates the token server-side, encrypts it with AES-256-GCM, and fetches all Pages + follower counts + cached `pictureUrl` in one pass.
   - If a token expires later, F10 hides the raw token field normally and shows a reconnect prompt **only** when Meta reports a token error.

---

## Step 6 — Verification Checklist

After deploying to Vercel, run through these checks once:

1. **API Health:** Open `https://<your-domain>/api/health` → must return HTTP `200` with `{"ok":true,...}`.
2. **Sign In:** Log in with an authorized account on your custom domain (no `auth/unauthorized-domain` error).
3. **Sync Facebook Account:** Go to **Accounts** → connect token → confirm Pages appear with profile pictures (no numeric Page IDs shown).
4. **Tag Pages:** Open **Pages** → add a single tag and a bulk tag → reload page → confirm tags persist immediately.
5. **Upload & Publish Test Reel:** Go to **Post** → drop 1 video → watch it upload directly to R2 → write caption → select a Page (notice tag filter + no auto-keyboard popup on search) → click final **Publish** button.
6. **Spam Shield Test:** Upload 2+ video/page targets → click **Publish X Posts** → confirm the always-on **Spam Shield Queue Active** banner appears with random order & countdowns over 10 minutes.
   - *Keep the browser tab open until the scheduled queue completes* (Vercel serverless functions cannot sleep 10 minutes in the background).

---

## Step 7 — Built-in Smart Caching & Automatic Storage Cleanup

F10 automatically minimizes API calls and keeps storage clean across all 3 layers:

- **Profile Picture Caching:** Page `pictureUrl` values are fetched **inside** the existing `/me/accounts` sync call (`0` extra API requests) and stored in Firestore + browser cache. Rendering Pages/Accounts/Analytics/Post makes **0 Meta API calls**.
- **10-Minute Browser Cache:** Non-sensitive workspace metadata (`accounts`, `pages`, `tags`, `pictureUrl`, masked token hints) is cached in `localStorage` for fast instant loads. Tokens are never cached there. Clicking **Refresh** or **Sync** forces fresh data.
- **Automatic Storage Hygiene:**
  - `localStorage` cache entries older than **24 hours**, corrupt, or from old versions are automatically removed on workspace load (and cleared on sign-out).
  - Firestore `reelPosts` logs are automatically pruned at most once every **24 hours** (keeps the newest **50** entries and removes entries older than **30 days**).
  - Cloudflare R2 temporary video files are deleted **immediately** once every selected Page for that video publishes successfully (kept only if a Page failed/canceled so **Retry failed** works without re-uploading), backed by the 1-day R2 lifecycle rule.

---

## Troubleshooting

| Symptom | Likely Cause | Fix |
| --- | --- | --- |
| `GET /api/health` returns `404` | `vercel.json` missing or old deploy | Confirm `vercel.json` is in repo root and redeploy |
| `GET /api/health` returns `500` | Serverless initialization error | Check Vercel **Deployments → Functions / Logs** for the exact error |
| `Server sync endpoint returned status 500` | Missing `TOKEN_ENCRYPTION_KEY` or wrong env vars | Add all required env vars in Vercel (Step 4) and **Redeploy** |
| R2 upload fails immediately in browser | Missing/wrong R2 CORS policy | Double-check lowercase JSON headers & exact origin domain in Step 3.4 (include `https://`) |
| `Cloudflare R2 not configured (missing: ...)` | One or more `R2_*` env vars missing | Add the exact missing variable name(s) listed in the banner and **Redeploy** |
| `auth/unauthorized-domain` on login | Custom domain not allowlisted in Firebase | Add your domain in Firebase **Authentication → Settings → Authorized domains** |
| Meta error `code 190` | Expired/invalid access token | Generate a fresh token (or System User token) and reconnect in **Accounts** |
| Meta error `code 10` / `200` | Missing permissions | Regenerate token with `pages_show_list`, `pages_manage_posts`, `pages_read_engagement` |
| Page profile pictures show initials | Pages were synced before `pictureUrl` caching existed (or CDN URL expired) | Click **Sync** once on the account in **Accounts** |
| Firestore offline timeout warning | Temporary network/proxy latency | Check internet connection; client retries automatically using long polling |

---

## Local Development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in your local values (never commit `.env`).
3. Start the full-stack dev server (Express API + Vite on port `3000`):
   ```bash
   npm run dev
   ```
4. Type-check & build before pushing:
   ```bash
   npm run lint
   npm run build
   ```
