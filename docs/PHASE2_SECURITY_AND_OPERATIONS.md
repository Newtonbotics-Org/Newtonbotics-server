# NewtonBotics Phase 2 Security, Scalability & Operations Guide

## 1. Hosting & Free-Tier Constraints (₹0/month)
- **Backend:** Render Free (single Node.js instance, 512 MB RAM, sleeps after ~15 min inactivity; horizontal autoscaling is **BLOCKED BY FREE HOSTING**).
- **Admin & Frontend:** Cloudflare Workers Free (OpenNext).
- **Database:** MongoDB Atlas M0 Free.
- **Media / Email:** Cloudinary & Brevo HTTPS REST API.

## 2. CSRF Architecture
- **Express Backend (`Newtonbotics-server`):** Stateless `Authorization: Bearer <accessToken>` authentication only; does not read ambient auth cookies.
- **Next.js Frontend (`/api/auth/session`) & Admin (`/api/auth/session`, `/api/auth/logout`):** Ambient `HttpOnly`, `SameSite=Lax`, `Secure` (prod) cookies are protected by:
  1. `Sec-Fetch-Site !== 'cross-site'` and `Origin` vs `Host`/`X-Forwarded-Host` validation.
  2. HMAC-SHA256 signed double-submit CSRF tokens (`GET /api/auth/csrf` sets `HttpOnly` `nb_csrf_secret` / `nb_admin_csrf_secret` cookie and returns signed `X-CSRF-Token`).

## 3. CSP & Security Headers Rollout
- Both Admin and Frontend enforce `Content-Security-Policy: frame-ancestors 'self'` alongside `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy`, and `Strict-Transport-Security`.
- `Content-Security-Policy-Report-Only` is staged with `report-uri /api/csp-report` (rate-limited, query-stripped, zero PII).
- **Promotion Procedure:** Monitor `/api/csp-report` logs in staging/production for 7 days, resolve any legitimate violations, then promote `Content-Security-Policy-Report-Only` to `Content-Security-Policy`.

## 4. Refresh Token Rotation & Session Migration
- `RefreshSession` stores SHA-256 `tokenHash`, `familyId`, `consumedAt`, `revokedAt`, and TTL `expiresAt`.
- Single-use atomic consumption via `findOneAndUpdate`.
- **Replay vs Concurrent Tab Grace:** Reuse within 10s returns `409 REFRESH_CONCURRENT_CONFLICT` without revoking the family; reuse after 10s revokes the entire `familyId` (`401 REFRESH_TOKEN_REUSED`).
- **Legacy Session Migration:** Legacy JWT refresh tokens without a `RefreshSession` row are accepted once and rotated into `RefreshSession` unless `REQUIRE_PERSISTENT_REFRESH_SESSION=true`.
- **Rollback:** Set `REQUIRE_PERSISTENT_REFRESH_SESSION=false` (default) or redeploy previous image.

## 5. File Upload Policy Matrix
| Profile | Max Size | Allowed Formats | Validation |
|---|---|---|---|
| `profile_image` | 5 MB | `.jpg`, `.jpeg`, `.png`, `.webp` | Extension + MIME + magic bytes; rejects SVG/executables |
| `general_image` | 10 MB | `.jpg`, `.jpeg`, `.png`, `.webp` | Extension + MIME + magic bytes; rejects SVG/executables |
| `project_document` | 10 MB | `.pdf`, `.doc`, `.docx`, `.xls`, `.xlsx`, `.ppt`, `.pptx`, `.txt`, `.md` | Extension + MIME + `%PDF-`/ZIP magic bytes (`413`/`415`) |
| `fabrication_model` | 25 MB | `.stl`, `.obj`, `.3mf`, `.step`, `.stp` | Extension + MIME + binary/ASCII STL & OBJ structural checks |

## 6. Autoscaling Readiness & In-Process State Inventory
- **Persistent in MongoDB:** `RefreshSession`, `IdempotencyRecord`, `BudgetTransaction`, `FabricationOrder`.
- **Process-local (must move to Redis/MongoDB before multi-instance scaling):** `express-rate-limit` `MemoryStore` counters, `errorTracker` 60s fingerprint map, and `scheduleUnpaidOrderExpiryCleanup()` timer.

## 7. Cloudflare Free & Render Origin Protection
- **Cloudflare Free:** Enable Automatic DDoS, Free WAF Managed Rules, Bot Fight Mode, Always Use HTTPS, and custom rate-limiting rules on `/api/auth/*` and `/api/fabrication-orders`.
- **Render Origin Limitation:** Render Free exposes the default `*.onrender.com` URL publicly without mTLS or private VPC peering. Complete origin bypass isolation is not available on Render Free; mitigate by keeping strict rate limiting, Turnstile, and CORS on Express.

## 8. DDoS Incident Response Runbook
1. Inspect Cloudflare Security Events and Render request logs for top IPs/ASNs/paths.
2. Enable Cloudflare "Under Attack" or temporary Managed Challenge on abusive paths (avoid breaking `/health/ready` and webhooks).
3. Tighten `RATE_LIMIT_MAX_REQUESTS` / `AUTH_RATE_LIMIT_MAX_REQUESTS` env vars on Render if needed.
4. Monitor `/health/ready` and MongoDB Atlas connection count; restore normal thresholds after traffic subsides.

## 9. Production Rollout Checklist
1. Backup MongoDB Atlas & run `MONGODB_URI=... node scripts/ensureIndexes.js --dry-run`.
2. Run `MONGODB_URI=... node scripts/ensureIndexes.js` (builds `RefreshSession`, `IdempotencyRecord`, and compound indexes).
3. Deploy **Newtonbotics-server** to Render Free (`Health Check Path: /health/ready`).
4. Deploy **Newtonbotics-admin** and **Newtonbotics-frontend** to Cloudflare Workers Free.
