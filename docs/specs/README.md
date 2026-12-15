# Drapeworks CRM — Implementation Specs

This folder contains one spec file per implementation phase. Each spec is **self-contained**: a fresh Claude Code session reading only that spec (plus the prototype HTML files it references) should be able to execute the phase end-to-end without further design questions.

## Project summary

Drapeworks is a curtain company in Singapore. This CRM gives:

- **Sales consultants** a mobile-friendly form to capture customer details and measurements on-site (rooms, windows, curtain/blind/mesh selections, photos)
- **Ops** a way to advance fulfilment status as orders move through logistics
- **Admins** control over the product catalogue (curtains, blinds, mesh), pricing, vendors and team users

A static HTML/Tailwind/Alpine.js prototype already exists at `docs/prototype/` covering 4 screens (orders dashboard, new consultation form, order detail with status timeline, and a fabric catalog screen since superseded by the Product section). The prototype is the source of truth for layout, data shape, and interactions. Implementation should mirror the prototype's UX 1:1 while moving to Next.js + Supabase.

## Stack (locked — applies to all phases)

| Area | Decision |
|---|---|
| Framework | Next.js 15+ App Router, TypeScript, Tailwind, `src/` directory |
| UI primitives | shadcn/ui |
| Forms | React Hook Form + Zod (discriminated unions for window variants) |
| Backend | Supabase (Postgres + Auth + Storage + RLS); Singapore region |
| Server access | `@supabase/ssr` for cookie-based RSC + Server Action clients |
| Roles | `consultant`, `ops`, `admin` |
| Order visibility | All authenticated users read all orders. Consultants edit only their own. Ops only advance status (cannot edit consultation data). Admins do everything. |
| Photos | Supabase Storage private bucket, signed upload URLs, client-side HEIC→JPEG via `heic2any` + compression via `browser-image-compression` |
| Money | Integer cents (SGD) |
| Deletes | No hard deletes; status toggle / archive only |
| Print spec sheet | Skip for v1 |
| Email notifications | None for v1 (only Supabase auth emails) |
| Hosting | Railway via multi-stage Dockerfile, Next.js `output: 'standalone'` |
| Customer dedup | v1 always creates new customer row; merge tool deferred |
| Catalogue | `curtain_series` → `curtain_types`, split by `product_line` (`curtain` \| `blind`); mesh has its own tables. Windows reference type **ids**, not codes — the Phase-3 fabric-code scheme was decommissioned in Phase 8. Labels are stored verbatim. |

## Theme

The prototype uses **deep teal** as the accent colour (`teal-600` / `#0d9488`). Status badges retain their semantic colours (purple/blue/indigo/emerald/green/slate per fulfilment stage). Don't reintroduce amber.

## Phases

> **Reordered 2026-05-29.** Auth is deferred to the end of the milestone. We build the feature set first, validate it in a live environment, then retrofit auth + admin user management as the final phase. File numbers are kept intact (so `phase-3-fabrics.md` is still `phase-3-fabrics.md`), but the execution order is no longer monotonic. See the **Execution override** block at the top of each phase-3..7 spec for the no-auth posture, and the **Deferred** banner at the top of `phase-2-auth.md` for what the final auth phase now covers.

**Execution order:**

```
1. Scaffold ──▶ 3. Fabrics ──▶ 4. Consultation ──▶ 5. Photos ──▶ 6. Orders Dashboard ──▶ 7. Polish ──▶ 2. Auth + Admin (retrofit)
```

| Order | Phase file | Deliverable |
|---|---|---|
| 1 | `phase-1-scaffold.md` | ✅ Next.js scaffold + Supabase project + Kysely migrator + Railway deploy with healthcheck |
| 2 | `phase-3-fabrics.md` | Fabric catalog CRUD (full vertical slice). **Superseded** — fabrics were replaced by the curtain-type catalogue in Phase 8 and the tables dropped. Kept for history. |
| 3 | `phase-4-consultation.md` | New consultation form + order creation (rooms/windows, no photos yet) |
| 4 | `phase-5-photos.md` | Per-room photo upload + display via Supabase Storage (service-role for now) |
| 5 | `phase-6-orders-dashboard.md` | Orders dashboard with stats/filters + status workflow (advance + notes) + edit |
| 6 | `phase-7-admin-polish.md` | Polish only — empty states, loading skeletons, mobile QA. (Admin user management migrates to the auth phase.) |
| 7 | `phase-2-auth.md` | **Auth retrofit (last)** — magic-link login, `(auth)`/`(app)` route groups, `lib/auth/*` helpers, RLS policies on every existing table, `requireRole/requireSession` insertion pass through every Server Action, admin user invite + role management UI. |
| 8 | `phase-8-curtain-types.md` + `phase-8b-series-index-page.md` | Digital curtain-type catalog (Day/Night taxonomy, photo uploads, series/index/page). |
| 9 | `phase-9-pricing-foundation.md` | **Pricing foundation** — vendors + per-curtain cost (RMB)/curated sale (SGD), global pricing assumptions + add-on price list. Data + admin UI only; calculator deferred to Phase 10. |
| 10 | `phase-10-promotions-combos.md` | **Promotions & combo pricing** — order-level promo (preset tier or custom %) + per-window combo bundle price (explicit pick, overrides sale). ✅ Implemented. |
| 11 | `phase-11-mesh-product-line.md` | **Mesh product line** — window mesh (AirGuard/PetGuard/MaxGuard) as a second product. `orders.product_line` discriminator + separate `mesh_panels` line items; priced per m² by category, rounded up per panel to 0.1 m², plus colour surcharge. ✅ Implemented. |
| 12 | `phase-12-product-section-and-blinds.md` | **Product section & blinds** — merges the Digital Catalogue and Mesh nav tabs into one **Product** section (Curtains / Blinds / Mesh), and makes blinds a real product: `curtain_series.product_line`, a third `blind` window variant, per-width pricing and the `handyman_blinds` install rate. **Implemented 2026-08-17**; catalogue seeded (420 blinds, 7 series) but unpriced, so blinds are not yet offered on consultations. |
| 13 | `phase-13-order-flow-and-manufacture.md` | **Order flow & manufacturing measurements** — renames `order_made` → `order_recorded` and inserts `deposit_received` + `sent_to_vendor`; adds an editable `order_reference`; adds per-product-line manufacturing allowances and a measured-vs-manufacturing reconciliation screen that freezes the dimensions sent to the vendor, locks the order, and costs COGS off them. **13A and 13B implemented and verified 2026-08-18**; 13C is now its own spec, below. |
| 13C | `phase-13c-procurement-po.md` | **Procurement PO (采购订单)** — generates the Chinese purchase order per vendor from the frozen manufacturing measurements, in metres, with fabric length or SQM derived. Written from three real POs in `resource/documents/`. **Implemented 2026-08-18; generation, storage upload, preview/regenerate dialogs and supersede all verified end-to-end 2026-08-22.** It generates today for orders whose rooms and vendors are labelled. The §8 open items are business data, not code: room types beyond Living Room / Master Bedroom / Bedroom have no Chinese name, and six of eight vendors have no `internal_ref` / `name_cn` / `phone`. Generation refuses by name when a label is missing, so the gap is loud rather than silent. |
| 14 | `phase-14-window-addons.md` | **Window add-ons & blinds-only toilets** — replaces the hard-coded `add_s_fold`/`add_slim_tracks` columns with an admin-maintained add-on list (`applies_to` scoping, auto-apply rules) joined to windows via `window_addons`, wires blinds up to add-ons for the first time (Blackout, plus Extra shipping forced over 200 cm width), and retires the toilet-curtain variant so a toilet window is a blind. **Implemented 2026-08-22** — 489 tests passing; verified E2E against the live database (quote, PO, manufacture grid, edit round-trip). |
| 15 | `phase-15-leads-and-appointments.md` | **Leads, Daily Queue & appointments** — ports Alan's 244-lead spreadsheet funnel engine into the CRM (three typed fields, six values derived at read time because every rule depends on `TODAY()`), adds the appointment record the sheet never had, syncs it to a shared Google Calendar, and closes the seam between a booking and `/orders/new`. **Implemented 2026-08-25** — 842 tests, including a 248-test parity suite that pins the engine to the spreadsheet's own cached formula output. Three spreadsheet bugs are ported deliberately so the two can be diffed; the pipeline-total bug is the one fixed. Calendar auth is an OAuth refresh token, not a service account — the Cloud org blocks service-account keys. Four E2E checks remain open (no-show rollback, the `ops` lockout, the Google-hang drill, and retiring the spreadsheet); see the spec's status block. |
| 17 | `phase-17-editable-quotations.md` | **Editable quotations until deposit** — a sent quotation stays editable until the deposit converts it to a Zoho invoice; edits update the same Zoho estimate in place (QT number never changes), refresh the PDF and write an append-only version snapshot. Confirm-sent happens once. Every quotation action returns readable errors instead of the production digest. Approved design 2026-09-24. |
| 18 | `phase-18-customer-hub-overhaul.md` | **Customer hub overhaul** — customers become the hub (one per person, matched by mobile or Telegram), one lead per customer with enquiry cycles (reopen), many jobs per lead, Quote vs Order split at deposit (ops see Orders only), lead stage derived from jobs by trigger, `order_quotations` as the only quote store, and payment records with balance tracking against the single Zoho invoice. Four slices 18A–18D, run one at a time by unattended sessions with rule-based data repair. Approved v4 2026-12-13; 18A–18C live 2026-12-15, 18D pending (no earlier than 2026-12-22). |
| 19 | `phase-19-mesh-procurement-po.md` | **Mesh procurement PO** — generates the mesh 采购订单 per vendor from frozen manufacturing sizes using the Mesh-Ref rulebook: 16 columns, product-fixed ID/mesh/track, inset deduction (−1.5 cm per inset axis) on the Manufacture page, drill-hole sentences for AirGuard/HomeGuard (300 mm ends, spacing never above 600 mm), and new panel inputs (support frame, drill faces, track width, door base, invert). New mesh orders only (per-order flag). Reviewed 2026-12-14; ready to build. |

## How to use a spec in a fresh chat

Start a new Claude Code session in this repo (`cd` to repo root first). Open the spec for the phase you want to execute, then prompt:

```
Read docs/specs/phase-N-<name>.md and implement it end-to-end.
```

Claude should:
1. Read the spec
2. Read the prototype HTML files it references
3. Read any code from previous phases that it needs to extend
4. Execute the implementation tasks in order
5. Run the verification steps before declaring done

If anything is genuinely ambiguous, the spec is incomplete — fix the spec rather than making up an answer.

## Conventions (apply to all phases)

### Repo / git
- Single `main` branch. Commit per logical unit of work (not per phase). Conventional commit prefixes (`feat:`, `fix:`, `refactor:`, `chore:`, `db:` for migrations).
- After each phase, push to Railway and verify the deploy.

### TypeScript
- `strict: true`. No `any` unless escaping into untyped library territory.
- Generate DB types after every migration: `npm run db:codegen` (writes `src/lib/db/schema.ts` via `kysely-codegen`).
- Import the Kysely DB type via `import type { DB } from '@/lib/db/schema'`.

### File naming
- kebab-case for files (`status-badge.tsx`, `consultation-form/`)
- PascalCase for React components
- camelCase for functions and variables
- SCREAMING_SNAKE for env vars

### Migrations
- Live in `data/migrations/` as TypeScript files using Kysely's migrator.
- Named `YYYYMMDDHHMMSS_descriptive_name.ts` (UTC). Export `up(db)` and `down(db)`. See `rules/data/migrations.md`.
- One migration = one logical change. Don't pile changes.
- Phase 1 creates `data/` and the first migration (`init_profiles`). Subsequent phases add their own migrations.
- After writing a migration: `npm run db:migrate` (applies via `data/migrate.ts` against `DATABASE_URL`, which points at the Supabase session pooler), then `npm run db:codegen`.

### Components
- **Default to React Server Components.** Add `'use client'` only when the subtree needs state, effects, or browser APIs.
- Keep Client subtrees small — pass data in, push handlers down.
- The consultation form is the canonical Client subtree (RHF `useFieldArray`).

### Server Actions
- Live in `src/lib/actions/<feature>.ts` with `'use server'` at file top.
- **During the no-auth window (Phases 3-7):** no `requireRole`/`requireSession` calls. Mutations run open. The auth retrofit phase inserts guards in a single pass.
- Validate inputs with the matching Zod schema before touching the DB.
- Query through the **Kysely** singleton (`src/lib/db/kysely.ts`), not the `@supabase/ssr` clients. The Supabase clients are reserved for auth, which doesn't exist yet.
- Throw on error (don't return error envelopes). Use `useFormState` on the client for form-level error display.
- Call `revalidatePath(...)` after mutations; don't return data that the page can re-fetch.

### Forbidden
- Storing money as floats or `numeric(_,2)` — always integer cents.
- Changing a series' `product_line` after creation — it retroactively reprices every window that references it.
- Hard deletes — use status toggles / archive flags.
- Offering a product with no sale price on the consultation form — it quotes at S$0 while still charging install.

### Critical references (every phase)

- `docs/prototype/consultation.html` — nested order→room→window data shape; toilet vs regular window variant
- `docs/prototype/order-detail.html` — 6-status flow keys + colour mapping + per-room photo layout
- `docs/prototype/fabrics.html` — fabric schema + seed data
- `docs/prototype/index.html` — orders list shape + responsive table-vs-cards pattern

When in doubt about UX, open the prototype file in a browser and look.
