# NewtonBotics Backend Server

The REST API and MongoDB backend for the NewtonBotics website (`Newtonbotics-frontend`) and admin panel (`Newtonbotics-admin`).

## Architecture

- **Runtime**: Node.js (>= 18), Express, Mongoose (MongoDB).
- **Authentication**: JWT access/refresh tokens (`src/middleware/auth.js`).
- **Authorization**: Centralized server-side RBAC in `src/config/adminPermissions.js` and `src/middleware/auth.js`. Role checks always derive from the authenticated database user record, never from client-supplied role headers/fields.
- **Role normalization**: `inventory_management` is normalized to `inventory_manager`. Full-admin privileges apply strictly to `admin`, `lab_president`, and `lab_vice_president`. Unknown roles fail closed.

## Database Schema & Relationships

- `Equipment` (`src/models/Equipment.js`): General Lab inventory with `condition` (`new | good | needs_repair | damaged | decommissioned`), `safetyTag` (`none | lithium | high_voltage | chemical`), `unitValue`, `minQuantity`, standardized `location`, and embedded `checkoutSchema` (`requested | approved | rejected | checked_out | overdue | returned | damaged | lost`, `expectedReturnDate`, `returnCondition`, `extensionRequest`, `damageLossReport`, `overdueReminderSentAt`).
- `InventoryAudit` (`src/models/InventoryAudit.js`): Monthly physical count snapshots, variance percentage (`<= 3%` target), witness name, and audit history.
- `DecommissionRequest` (`src/models/DecommissionRequest.js`): Dual-approval workflow requiring both `inventory_manager` and `finance_manager` approvals before marking equipment `decommissioned`.
- `Reimbursement` (`src/models/Reimbursement.js`): Expense reimbursement lifecycle (`submitted -> manager_approved -> finance_approved -> paid | rejected`), bill URL, two-stage approvers, payment date/reference, and `daysOpen`/`daysToClose`.
- `ProjectRequest` (`src/models/ProjectRequest.js`): Includes `bomItems[]` referencing `Equipment` with live stock snapshots and `needsProcurement` flags.
- `ComponentRequest` & `InventoryTransfer`: Project component requests (`justification`, `projectBomRef`) and bidirectional transfer audit log (`to_project | to_general_lab`).

## Key API Endpoints

- **Inventory & Checkouts (`/api/inventory`)**
  - `GET /locations` — fixed storage locations and safety rules.
  - `GET /equipment` — public/member-sanitized catalogue (hides `unitValue` and internal checkout logs for non-admins; returns admin counts for authorized admins).
  - `POST /equipment/:id/request` — member checkout request (requires `expectedReturnDate` and safety acknowledgement when tagged; does not mutate stock).
  - `POST /checkouts/:checkoutId/approve|reject|issue` — Inventory Manager checkout queue actions (transactional stock deduction on `issue`).
  - `PUT /equipment/:id/return` — Inventory Manager return with mandatory `returnCondition` (restores stock or flags `damaged`/`needs_repair`).
  - `POST /checkouts/:checkoutId/extension`, `extension/review`, `damage-loss`, `remind`, `POST /checkouts/send-overdue-reminders` (3-day overdue reminder with deduplication).
  - `GET /damaged-lost`, `PATCH /checkouts/:checkoutId/recovery`, `GET|POST /audits`, `GET /decommission-requests`, `POST /equipment/:id/decommission-request`, `POST /decommission-requests/:id/approve|reject`.
- **Project Inventory & Component Requests (`/api/inventory`)**
  - `GET /transfers`, `POST /projects/:projectId/components/:componentId/return-to-lab`.
- **Reimbursements (`/api/reimbursements`)**
  - `GET /my`, `POST /`, `PUT /:id`, `DELETE /:id`, `POST /:id/resubmit` (member self-service, owner-scoped).
  - `GET /` (Finance Manager sees all; area managers see their area), `POST /:id/approve`, `POST /:id/reject`, `POST /:id/mark-paid`, `POST /:id/ledger-post` (`501` placeholder).

## Workflows & Integrity Rules

- **Stock & Approval Transactions**: Stock deductions, returns, project transfers, and dual-decommission updates execute inside MongoDB transactions where supported (with safe fallback for standalone MongoDB instances).
- **Reimbursement Rules**:
  - `<= ₹2,000`: Finance Manager approval only.
  - `> ₹2,000`: Area Manager approval first, then Finance Manager.
  - Self-approval is rejected (`403`); missing bill URL prevents submission/approval; only Finance Manager can mark `paid` with `paidDate` and `paymentReference`.

## Migration Instructions

Run the idempotent database migration script to backfill `condition`, `safetyTag`, `unitValue`, normalized storage locations, and sync indexes without altering historical records:

```bash
node scripts/migrate.js
```

## Environment Variables & Setup

Copy `env.example` to `.env` and configure `PORT`, `MONGODB_URI`, `JWT_SECRET`, `EMAIL_*` / SMTP settings, and `FRONTEND_URL` / `ADMIN_URL`.

## Testing & Startup Commands

```bash
# Install dependencies
npm install

# Run development server
npm run dev

# Run ESLint
npm run lint

# Run unit tests
npm run test:unit

# Run integration smoke tests
npm run test:smoke

# Start production server
npm start
```
