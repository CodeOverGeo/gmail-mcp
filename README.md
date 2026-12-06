# Gmail Multi-Account MCP Server

A remote [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server running on **Cloudflare Workers** that gives Claude isolated access to multiple Gmail inboxes: **search, read, label, and draft, never send**.

Built for day-to-day personal and professional inbox triage across desktop and mobile without granting an AI client unrestricted mail-sending, archiving, or cross-inbox access. See [spec.md](spec.md) for the full design and threat model.

## Key Security & Architecture Decisions

- **Strict Per-Account Isolation:** Every MCP tool requires an explicit `account` alias (`"personal" | "professional"`). No tool operates across both accounts in a single call, and a revoked grant on one inbox degrades gracefully (`ACCOUNT_NEEDS_RELINK`) without blocking the other.
- **Draft-Only, Non-Destructive Guardrails:**
  - **No send path exists:** `drafts.send` and `messages.send` are never called anywhere in the codebase. `create_draft` writes threaded RFC 2822 replies (`In-Reply-To`, `References`, `Reply-To` precedence) into Gmail Drafts for human review.
  - **No destructive label changes:** `modify_labels` rejects `TRASH`, `SPAM`, and removing `INBOX` (`LABEL_NOT_ALLOWED`) so mail cannot be silently archived or deleted.
- **Prompt-Injection Sanitizer (`src/sanitize.ts`):** Email bodies and snippets are untrusted input. Before returning text to the model, the server:
  1. Drops `<script>`, `<style>`, comments, `[hidden]` elements, and inline-styled hidden text (`display:none`, `visibility:hidden`, `opacity:0`, `font-size:0`, `max-height:0`).
  2. Builds thread snippets from the sanitized body rather than Gmail's raw `snippet` field (which includes hidden DOM text).
  3. Strips zero-width and bidirectional Unicode control characters (`U+200B` to `U+200F`, `U+202A` to `U+202E`, `U+2060` to `U+2069`, `U+FEFF`).
  4. Wraps every message in `<untrusted_email account="..." message_id="...">...</untrusted_email>` while escaping literal closing tags.
- **Two Separate OAuth Flows:**
  1. **Client Login (`workers-oauth-provider`):** Authenticates the MCP client via Google (`openid email` only) against an email allowlist, returning a generic `403` that never reveals the allowlist.
  2. **Per-Inbox Linking (`/link/:alias`):** Single-use 10-minute KV `state` token + strict ID-token email match against the configured address for that alias before storing anything.
- **AES-256-GCM Token Encryption at Rest (`src/crypto.ts`):** Refresh tokens and short-lived cached access tokens are encrypted with Web Crypto (`AES-GCM`, 256-bit key in Worker secrets) before being written to Workers KV.
- **Zero-Content Logging:** Observability redacts query strings (`redact_query_string: true`) and logs only timestamp, tool name, account alias, upstream HTTP status, duration, and error code.

## MCP Tools

| Tool | Purpose |
|---|---|
| `list_accounts` | Reports link health (`ok`, `needs_relink`, `not_linked`) and relink URL per inbox alias |
| `search_threads` | Runs Gmail search queries and returns sanitized snippets, labels, and pagination tokens |
| `get_thread` | Returns ordered, sanitized messages in a thread with attachment metadata (never attachment bytes) |
| `get_attachment` | Fetches and returns sanitized text content for a single text-based attachment on a message (`.txt`, `.csv`, `.md`, `.json`, `.xml`, `.yaml`, `.log`, `.tsv`, or `text/*`; 5 MB raw limit), wrapped in `<untrusted_email>` tags |
| `find_awaiting_reply` | Filters recent inbox threads to real people awaiting a reply (excludes own replies, `List-Unsubscribe`, `Auto-Submitted`, and `noreply` senders; flags SES/SendGrid/Mailchimp transactional mail rather than dropping recruiters or clinics) |
| `list_drafts` | Lists drafts in one inbox with recipients, subject, date, sanitized snippets, and pagination tokens |
| `get_draft` | Returns a single draft with headers, attachment metadata (never attachment bytes), `gmail_url`, and sanitized body wrapped in `<untrusted_email>` tags |
| `create_draft` | Creates a threaded reply draft (including reply-all) or standalone draft in the selected account's Drafts folder, with optional Cc, Bcc, and Google Drive file attachments (up to 10 files, 15 MB total; optionally from another linked account via `drive_account`) |
| `update_draft` | Updates an existing draft's body, recipients (`to`, `cc`, `bcc`), subject, or Google Drive file attachments (up to 10 files, 15 MB total; optionally from another linked account via `drive_account`) without sending. Preserves existing attachments by default (`keep_existing_attachments: true`, appending any `drive_file_ids`); pass `keep_existing_attachments: false` to replace or clear them |
| `list_labels` | Lists user labels plus allowed system labels (`STARRED`, `UNREAD`, `IMPORTANT`) for one inbox |
| `create_label` | Creates a new user label in one inbox (refuses reserved system names; label deletion is not supported) |
| `modify_labels` | Adds or removes user labels plus `STARRED`, `UNREAD`, and `IMPORTANT` |

## Tech Stack

- **Runtime:** Cloudflare Workers (stateless `createMcpHandler` via `agents` + `@modelcontextprotocol/server`, `hono`)
- **Auth & Crypto:** `@cloudflare/workers-oauth-provider`, Web Crypto `AES-GCM`
- **Validation:** `zod`
- **Testing:** `vitest` + `@cloudflare/vitest-plugin` running inside the Workers runtime (`miniflare`)

## Local Development & Testing

```bash
npm ci
npm test             # Run Vitest suite in the Cloudflare Workers runtime
npm run type-check   # TypeScript strict check
npm run cf-typegen   # Regenerate worker-configuration.d.ts from wrangler.jsonc
npm run dev          # Start local Worker on http://localhost:8788
```

## Deploying Your Own Instance

`wrangler.jsonc` ships with placeholder emails (`alex.personal@example.com`, `alex.work@example.com`), domain (`mcp.example.com`), and KV namespace IDs. Keep your real deployment settings in a gitignored `wrangler.local.jsonc`:

1. Copy `wrangler.jsonc` to `wrangler.local.jsonc` (already in `.gitignore`) and fill in your KV namespace IDs (`OAUTH_KV`, `TOKENS_KV`), custom domain, `PUBLIC_BASE_URL`, `ALLOWED_LOGIN_EMAILS`, and `ACCOUNTS`.
2. Enable the **Gmail API** and **Google Drive API** in Google Cloud, provision Google OAuth credentials (`openid`, `email`, `https://www.googleapis.com/auth/gmail.modify`, `https://www.googleapis.com/auth/drive.readonly`), and set Worker secrets:
   ```bash
   npx wrangler secret put GOOGLE_CLIENT_ID -c wrangler.local.jsonc
   npx wrangler secret put GOOGLE_CLIENT_SECRET -c wrangler.local.jsonc
   npx wrangler secret put COOKIE_ENCRYPTION_KEY -c wrangler.local.jsonc
   npx wrangler secret put TOKEN_ENCRYPTION_KEY -c wrangler.local.jsonc
   ```
3. Deploy with your local config:
   ```bash
   npm run deploy:local
   ```
4. Visit `/link/personal` and `/link/professional` to authorize each inbox, then connect Claude to `https://<your-domain>/mcp`.
