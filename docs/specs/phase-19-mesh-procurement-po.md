# Phase 19 — Mesh Procurement PO (纱窗采购订单)

**Status:** revised after the 3B engineering, UI/UX and PM reviews; ready for implementation. 2026-12-14.
**Depends on:** Phase 11 (mesh product line), Phase 13B (manufacturing measurements), Phase 13C (procurement PO). Phase 18B has landed on `main` (`11000e1`), so migrations now run to `20261214111200`.
**Source documents:** `Mesh PO Sample_v2.xlsx` (Jason's Downloads; not committed). Tab **Mesh-Ref** is the rulebook. Tab **SkyBlue** gives the letterhead and footer. Where this spec and Mesh-Ref differ (for example Mesh-Ref O22's 200 mm / 500 mm drill figures), the decisions in §2 win.
**Mockup:** `docs/prototype/mesh-po.html`. Tab 1's amber "Mockup testing only" box is a testing aid, not a feature. The mockup pre-selects dropdown values for display only; the build starts every new input empty (D18).

---

## 1. Why

The PO loader refuses every mesh order (`src/lib/po/load.ts:97`), and the Manufacture page shows "Mesh vendor order… not on the document yet" in place of the PO list. Ops therefore type each mesh PO by hand into the SkyBlue spreadsheet, whose lookup formulas point at cells that are now empty (`'Mesh-Ref'!$B$4` and so on). This phase generates the mesh PO from the frozen manufacturing measurements, the same way curtains and blinds already work. It applies to new mesh orders only (D16).

## 2. Decisions taken with the user (2026-12-14)

| # | Decision |
|---|---|
| D1 | **Mesh-Ref is the source of truth.** SkyBlue's old lookup table (YXW26, code 42, YX55/68/80, 白色/黑色) is ignored. |
| D2 | **The table uses Mesh-Ref's 16 columns, in Mesh-Ref's order.** The letterhead, vendor and delivery blocks and the footer are SkyBlue's, which are the same as the curtain PO. |
| D3 | Four products; each fixes its own ID, mesh type and track (§4). |
| D4 | **Sizes are the frozen manufacturing sizes.** A horizontal inset takes 1.5 cm off the width; a vertical inset takes 1.5 cm off the height. The deduction shows on the Manufacture page, and the frozen figures include it. |
| D5 | **SQM is width × height, unrounded.** The sample's 1.85 × 1.3 prints `2.405`. |
| D6 | **Lock is 双面锁，居中 on every product**, regardless of draw. |
| D7 | **Opening has exactly four outputs** (§5.4). Single Top and Single Bottom are not supported for mesh yet. |
| D8 | **Drill holes apply to AirGuard and HomeGuard only.** Holes sit 300 mm from each end. **Spacing never exceeds 600 mm**: when the length doesn't divide evenly, a hole is added and the spacing shrinks (§6). The top track is installed Front or Upward, the bottom track Front or Downward, each chosen on the form. |
| D9 | **The support frame is AirGuard only**, chosen on the form. Remarks print 带幅框 / 不带护栏; AirGuard is the only product with remarks. With a support frame, both the tracks and the frame are drilled. The frame has its own direction inputs: top frame Front/Upward, bottom frame Front/Downward, side frames Front/Outward. |
| D10 | New form inputs: support frame and three frame directions (AirGuard); top and bottom track installation (AirGuard, HomeGuard); top-track and bottom-track concrete (AirGuard, HomeGuard); track 窄边/宽边 (2-in-1); door base 单面/双面 (MaxGuard, 2-in-1); invert/non-invert (2-in-1). **Concrete and invert are stored and shown on the order but not printed on the PO.** |
| D11 | The 2-in-1 Blinds value is an admin value, seeded `TBD`. **The PO prints `TBD` until the user supplies the value**; generation is not refused for it. |
| D12 | **Words and numbers are admin-configurable; formulas are code.** Product IDs, Chinese labels and the 300 / 600 / 1.5 cm figures are editable without a deploy. The hole-count formula, sentence assembly, SQM and the inset rule are code with tests. **The per-category capability flags are seeded and shown read-only in this phase.** |
| D13 | **Colours follow the sheet.** DB colour `Brown` prints `金属咖啡 Bronze`; the admin catalogue name stays `Brown`. |
| D14 | **Confirmation is the gate for PO inputs.** At `po_ready` the order is locked against edits (`isLocked`, `src/lib/status-flow.ts:64`, enforced at `src/lib/actions/mesh-orders.ts:365`), so a missing input must stop confirmation, not fail the PO afterwards. The form itself never blocks a save on site. |
| D16 | **New mesh orders only.** Existing mesh orders keep today's behaviour: no new inputs required, no inset deduction, no confirmation gate, no generated PO (ops hand-type), and the mesh exemption from needing a PO before "sent to vendor" stays. A per-order flag (§7.6) marks which orders use Phase 19. |
| D17 | **An uneven split is scaled to the manufacturing width.** Both leaves shrink proportionally, in whole centimetres, with the existing curtain helper `scaleDoubleDrawSplit` (`src/lib/manufacture/double-draw-split.ts:13`). |
| D18 | **No defaults on printed inputs.** Every new dropdown starts at "— Select —". Concrete checkboxes start unchecked; they are not printed. |

## 3. The document

One PDF per vendor, grouped by `mesh_categories.vendor_id` as curtains group by series vendor. `manufacture_pos.category = 'mesh'` is already allowed (migration `20260907120000_mesh_po_category`).

- **Page:** A4 **landscape** (16 columns do not fit on portrait). The table header repeats on every page.
- **Header and vendor/delivery blocks:** identical to the 13C document (`PoSettings`, `PoVendor`, `PoDelivery`, PO # = `order_reference`, CUST REF).
- **PO TYPE cell:** prints `MESH`. Today it falls through to `BLINDS` (`src/lib/po/document.tsx:301`).
- **Order Details block (窗帘款式 / 定型 / 褶皱 / 离地):** omitted; curtain-only.
- **Footer:** `以上是成品尺寸，等待供应商开单确认` / `Wait for Vendor confirmation & invoice`, plus `manufacture_pos.notes`.
- **No rail order:** `track-order.ts` is curtain-only.

### 3.1 Table columns (in this order)

| # | Header (printed) | Source |
|---|---|---|
| 1 | 房间 Room | §5.1 |
| 2 | 产品 Product | category `po_product_label` |
| 3 | 型号 ID | category `po_model_code` |
| 4 | 颜色 Color | colour `label_cn` |
| 5 | 平方米 SQM | §5.2 |
| 6 | 宽（米）Width (M) | §5.2 |
| 7 | 高（米）Height (M) | §5.2 |
| 8 | 网 Mesh Type | category `po_mesh_type_cn` |
| 9 | 遮光帘 Blinds | category `po_blinds_cn` |
| 10 | 轨道 Track Type | category `po_track_cn`, or the panel's choice (§5.3) |
| 11 | 纱门底座 Door | category `po_door_cn`, or the panel's choice (§5.3) |
| 12 | 锁 Lock Type | `mesh_po_labels.lock` |
| 13 | 开发 Opening | §5.4 |
| 14 | 窗型 Window Type | §5.5 |
| 15 | 孔位要求 Drill Holes | §6 |
| 16 | 备注 Remarks | §5.6 |

Headers are printed verbatim from Mesh-Ref row 20 (including 开发 for Opening), with two exceptions: 孔位要 → **孔位要求**, the complete word SkyBlue uses; and Mesh-Ref's double space in `窗型 Window  Type` becomes a single space. Every Mesh-Ref "N/A" prints `N/A`; a blank cell means Mesh-Ref left it blank.

### 3.2 PDF layout (verified failure mode)

A test render with the repo's react-pdf 4.6.1 and Noto Sans SC showed Chinese overflowing its cell (`双面锁，居中`, `配纱窗底轨，单面` overprint the next column) and Latin words hyphenated mid-word (`637-`/`mm`, `Home-Guard`, `Dou-ble Draw`). The document therefore uses:

- **Fixed per-column widths in points**; the drill-holes column is the widest.
- **Per-character CJK line breaking, with no hyphenation of Latin words.** `Font.registerHyphenationCallback` is global, so a curtain PO must be re-rendered afterwards to confirm it is unchanged.
- **One drill clause per line** in the drill cell, and tighter leading in the mesh table.
- **No-split rows**, so a row never breaks across a page. The worst case (five-clause AirGuard row) is about 235 pt tall, so about two fit on a page.

## 4. Product values (seed data)

| Category (DB name) | 产品 | 型号 ID | 网 | 遮光帘 | 轨道 | 纱门底座 | Drill | Form inputs |
|---|---|---|---|---|---|---|---|---|
| AirGuard | AirGuard | YX25 | PET 宠物 | N/A | 上下轨 | N/A | yes | track installation ×2, concrete ×2, support frame, frame directions ×3 |
| HomeGuard | HomeGuard | 纱门66 | PET 宠物 | N/A | 上下轨 | 配纱门下轨 | yes | track installation ×2, concrete ×2 |
| MaxGuard | MaxGuard | HM6812FW | GDF强力丝 | N/A | 窄边 | *(form)* | no | door base |
| MaxGuard 2-in-1 MeshBlind | MaxGuard 2-in-1 | HM7812FZ | GDF强力丝 | TBD | *(form)* | *(form)* | no | track, door base, invert |

The inactive categories `AirGuard 2in1` and `HomeGuard 2in1` get no PO configuration: they cannot be picked on a new order, and old orders are out of scope (D16).

**Colours** (`mesh_colours.label_cn`, printed verbatim): White → `肌肤白 White`; Black → `肌肤黑 Black`; Grey → `金属灰 Grey`; Brown → `金属咖啡 Bronze` (D13).

**Universal labels** (`mesh_po_labels`, key → seed):

| Key | Seed |
|---|---|
| `lock` | 双面锁，居中 |
| `opening_double` | 对开 Double Draw |
| `opening_single_left` | 右锁 Single Left |
| `opening_single_right` | 左锁 Single Right |
| `window_inset_horizontal` | 框内 Inset Left/Right |
| `window_inset_vertical` | 框内 Inset Top/Bottom |
| `window_outset` | 框外 Outset |
| `track_narrow` / `track_wide` | 窄边 / 宽边 |
| `door_single` / `door_double` | 配纱窗底轨，单面 / 配纱窗底轨，双面 |
| `remarks_support_frame` / `remarks_no_support_frame` | 带幅框 / 不带护栏 |

Single Left → 右锁 is deliberate (the lock sits opposite the draw); do not "fix" it. The admin screen carries the same warning (§9.3).

## 5. Formatting rules

### 5.1 Room

`{code}{n}-{name_cn}{n}`, plus `-{k}` when the room has more than one panel. This reproduces the sample's `BR1-次卧1`, `LR-客厅-1` / `LR-客厅-2` and `MB-主卧`.

- `code` and `name_cn` come from `room_type_labels` (already fully populated; Balcony is `BAL-阳台`).
- `n` is the order-wide room number from the existing `numberRooms` (`src/lib/po/build.ts`), omitted when the room type appears once.
- `k` is the panel's 1-based position within its room, omitted for a single panel.

### 5.2 Width, height, SQM

- **Width and height** are `mfg_width_cm / 100` and `mfg_height_cm / 100` from `manufacture_measurements` (the frozen figures). The loader never falls back to measured sizes.
- Printed **without trailing zeros**, as in the sample (`2.4`, `0.85`, `1.85`); a half-centimetre prints its third decimal (183.5 cm → `1.835`).
- **SQM** is computed in integer hundredths of a centimetre: `round(w_cm × 100) × round(h_cm × 100) / 10⁸`, printed unrounded without trailing zeros, at most 8 decimal places (185 × 130 → `2.405`).

### 5.3 Track and door base

When the category has a fixed value (`po_track_cn` / `po_door_cn` not null), it prints. When the category takes the choice from the form, the panel's `track_width` / `door_base` maps through `mesh_po_labels`. A stale choice on a panel whose category doesn't allow it is ignored.

### 5.4 Opening (four outputs only)

Mesh confirmation never stores a manufacturing split (`src/lib/actions/manufacture.ts:352-355`; the DB check in `20260903121000_confirmed_double_draw_split` forbids one). The loader derives it at PO time: `scaleDoubleDrawSplit(mfg_width_cm, panel.split_left_cm, panel.split_right_cm)` (D17).

| Condition | Prints |
|---|---|
| Double, and no measured split or scaled left = right | `opening_double` → 对开 Double Draw |
| Double, scaled left ≠ right | `左 {L}cm；右 {R}cm` (full-width `；`, values trimmed) |
| Single Left | `opening_single_left` → 右锁 Single Left |
| Single Right | `opening_single_right` → 左锁 Single Right |

Single Top / Single Bottom are blocked at confirmation (§8). Example: measured 64 + 124 on a 188 cm opening with a horizontal inset → manufacturing width 186.5 cm → `左 63cm；右 123.5cm`. The split format is code, not a label, because it contains numbers.

### 5.5 Window type

| Inset flags | Prints |
|---|---|
| Horizontal only | `window_inset_horizontal` |
| Vertical only | `window_inset_vertical` |
| Neither | `window_outset` |
| Both | both inset labels joined with `；` |

### 5.6 Remarks

AirGuard → `remarks_support_frame` or `remarks_no_support_frame` from `has_support_frame`. Every other product → blank.

## 6. Drill holes (AirGuard, HomeGuard)

Let `E = mesh_drill_edge_mm` (300) and `S0 = mesh_drill_spacing_mm` (600), both admin settings. For a length `L = round(cm × 10)` mm from the frozen manufacturing size:

```
refuse when L ≤ 2E                                  -- blocked at confirmation (§8)
holes   = max(2, ceil((L − 2E) / S0) + 1)
spacing = round((L − 2E) / (holes − 1))            -- whole mm, half up; never above S0
```

The end gap is always E. When the length doesn't divide evenly, a hole is added and the spacing shrinks.

| L (mm) | holes | spacing |
|---|---|---|
| 3000 | 5 | 600 |
| 2510 | 5 | 478 |
| 2400 | 4 | 600 |
| 1850 | 4 | 417 |
| 1835 (185 cm with horizontal inset) | 4 | 412 |
| 1790 | 3 | 595 |
| 1300 | 3 | 350 |
| 1200 | 2 | 600 |
| 1000 | 2 | 400 |
| 601 | 2 | 1 |
| 600 | — | refuse |

Every clause ends the same way: `{prefix}：孔数={holes}个，孔中心间距{spacing}mm，两端第一孔距杆端各{E}mm`. Clauses print one per line in the order below; in plain text they are joined by `；`.

**Tracks** (L = manufacturing width):

| Top track | Bottom track | Clauses |
|---|---|---|
| Front | Front | `上和下轨正面` (one clause) |
| Upward | Front | `上轨垂直向上`, then `下轨正面` |
| Front | Downward | `上轨正面`, then `下轨垂直向下` |
| Upward | Downward | `上轨垂直向上`, then `下轨垂直向下` |

**Support frame** (AirGuard with `has_support_frame`; printed after the track clauses):

| Frame part | Options | Prefix | L |
|---|---|---|---|
| Top frame | Front / Upward | `上幅框正面` / `上幅框垂直向上` | manufacturing width |
| Bottom frame | Front / Downward | `下幅框正面` / `下幅框垂直向下` | manufacturing width |
| Side frames | Front / Outward | `左右幅框正面` / `左右幅框向外侧` | manufacturing height |

Example, AirGuard 2400 × 1300 mm, all front, with a support frame:
```
上和下轨正面：孔数=4个，孔中心间距600mm，两端第一孔距杆端各300mm
上幅框正面：孔数=4个，孔中心间距600mm，两端第一孔距杆端各300mm
下幅框正面：孔数=4个，孔中心间距600mm，两端第一孔距杆端各300mm
左右幅框正面：孔数=3个，孔中心间距350mm，两端第一孔距杆端各300mm
```

MaxGuard and 2-in-1 print blank. The sentences are code (`src/lib/po/mesh-drill.ts`, pure); only E and S0 are configurable.

## 7. Data model (migrations)

Kysely TypeScript files under `data/migrations/`, timestamped after `20261214111200`.
- **Ordering:** `data/migrate.ts` uses the default ordered Migrator, so any later 18C/18D migration must sort after Phase 19's.
- **Codegen:** run `npm run db:codegen` afterwards, then re-apply the `order_shipments` narrowings it wipes.
- **Rollback:** every migration has a `down`. A `down` that drops data refuses when that data is in use: the `mesh_panels` down refuses if any new column is non-null; the `orders` down refuses if any order has `mesh_po_enabled = true`.

**7.1 `mesh_categories`: PO wording and capability flags**

```sql
alter table public.mesh_categories
  add column po_product_label text,          -- 'MaxGuard 2-in-1'
  add column po_model_code text,             -- 'YX25'
  add column po_mesh_type_cn text,           -- 'PET 宠物'
  add column po_blinds_cn text,              -- 'N/A' / 'TBD'
  add column po_track_cn text,               -- null = chosen on the form
  add column po_door_cn text,                -- null = chosen on the form ('N/A' is a value)
  add column drill_holes boolean not null default false,
  add column allows_support_frame boolean not null default false,
  add column allows_track_choice boolean not null default false,
  add column allows_door_choice boolean not null default false,
  add column allows_invert boolean not null default false,
  add constraint mesh_categories_track_source check (po_product_label is null or allows_track_choice = (po_track_cn is null)),
  add constraint mesh_categories_door_source  check (po_product_label is null or allows_door_choice  = (po_door_cn  is null)),
  add constraint mesh_categories_frame_needs_drill check (not allows_support_frame or drill_holes);
```

The data step seeds §4 by **exact category name** and asserts exactly four rows matched, following the `updateNamed` pattern in `20261210090000_mesh_category_draw_rules`. Per-category configuration (not a hard-coded enum) because category names are admin-editable and the `allows_sliding_door` / `allows_l_shape` flags already gate form inputs this way.

**7.2 `mesh_colours.label_cn text`**, seeded as in §4.

**7.3 `mesh_po_labels`**

```sql
create table public.mesh_po_labels (
  key text primary key check (key in (...§4 keys...)),
  label_cn text not null,
  updated_at timestamptz not null default now()
);
```

Seeded with §4. RLS policies (admin write, authenticated read) like `po_opening_labels`; server actions remain the real gate (`rules/data/rls.md`).

**7.4 Numbers**
- `procurement_settings`: add `mesh_drill_edge_mm integer not null default 300 check (> 0)` and `mesh_drill_spacing_mm integer not null default 600 check (> 0)`.
- `manufacture_allowances`: add `mfg_inset_deduction_cm double precision` (null on curtain and blind), seeded `1.5` on the `mesh` row. A length, like the other cm columns, not money. It needs its own validator because `allowanceSchema` is integer-only (`src/lib/validation/manufacture.ts:9-13`).
- **Not the same as `mesh_systems.inset_deduction_mm`** (default 5 mm, `src/lib/orders/mesh-system.ts:244, 316`): that is the track clearance used by the form's system/track calculation and is unchanged. The new `mfg_inset_deduction_cm` changes only the manufacturing size ordered.

**7.5 `mesh_panels`: new inputs**

```sql
alter table public.mesh_panels
  add column top_track_install text check (top_track_install in ('front','upward')),           -- AirGuard, HomeGuard
  add column bottom_track_install text check (bottom_track_install in ('front','downward')),  -- AirGuard, HomeGuard
  add column top_track_concrete boolean,                                                     -- AirGuard, HomeGuard; form only
  add column bottom_track_concrete boolean,                                                  -- AirGuard, HomeGuard; form only
  add column has_support_frame boolean,                                                      -- AirGuard
  add column frame_top_install text check (frame_top_install in ('front','upward')),         -- AirGuard + frame
  add column frame_bottom_install text check (frame_bottom_install in ('front','downward')),  -- AirGuard + frame
  add column frame_side_install text check (frame_side_install in ('front','outward')),      -- AirGuard + frame
  add column track_width text check (track_width in ('narrow','wide')),                      -- 2-in-1
  add column door_base text check (door_base in ('single','double')),                        -- MaxGuard, 2-in-1
  add column is_inverted boolean;                                                            -- 2-in-1, form only
```

Nullable; null means "not applicable or not yet chosen". No backfill (D16).

**7.6 `orders.mesh_po_enabled boolean not null default false`**

- Set `true` when a **new** mesh order is created (`createMeshOrder` and the mesh draft create path), once Run 10a ships. Never set on existing orders; never changed afterwards.
- Every Phase 19 behaviour checks it: inset deduction, confirmation gate, PO generation, mark-sent requirement. Because no order carries it until Run 10a deploys, every earlier run is safe to push to `main` on its own.

**Pre-flight:** before handing over `db:migrate`, the coordinator runs a read-only query confirming the four category names and four colour names.

## 8. Validation (orders with `mesh_po_enabled` only)

One function, `meshPoReadiness` (`src/lib/po/mesh-readiness.ts`), returns a panel's problems. It is called from three places so they can never disagree:

1. the Manufacture page's blocker list (`src/app/(app)/orders/[orderId]/manufacture/page.tsx`, built from about line 462) — without this, ops would see only a toast;
2. `checkConfirmPreconditions` (`src/lib/manufacture/preconditions.ts:71`), used by the confirm action;
3. `loadMeshPoInput`, as a refusal string, as in 13C.

It needs the effective manufacturing dimensions (including overrides) and E, so the Manufacture line and the confirm action load them.

**A. Missing panel inputs** — block confirmation; the consultant or an admin fixes them on the order:
- draw, category or colour not set (all optional in `src/lib/validation/mesh.ts`);
- draw is Single Top or Single Bottom;
- a drilled product is missing `top_track_install` or `bottom_track_install`;
- an AirGuard panel's `has_support_frame` is null;
- support frame Yes and any `frame_*_install` missing;
- a track-choice product's `track_width` is null;
- a door-choice product's `door_base` is null;
- a drilled length ≤ 2E (600 mm) — the measurement needs checking.

**B. Configuration gaps** — also block confirmation; an admin fixes them in Admin:
- the category has no PO configuration (`po_product_label` / `po_model_code`);
- the colour has no `label_cn`;
- a room type in the order has no `name_cn`, or `numberRooms` reports a problem.

**C. Existing 13C conditions**, checked at generation: no PO number, status before `po_ready`, letterhead missing, category without a vendor, no frozen measurement row.

**Who can fix what.** The order edit page is owner-consultant or admin only (`src/app/(app)/orders/[orderId]/edit/page.tsx:52, 101`).
- Admins and the owning consultant see A-blockers with "Fix on the order" (links to the edit page).
- Ops see "Ask {consultant name} or an admin to add {input}", following the pattern at `page.tsx:514-518`.
- B-blockers link admins to `/admin/product/mesh` or Admin → Procurement → PO labels; everyone else sees "Ask an admin…".
- Concrete and invert are never required (not on the PO).

**Mark sent to vendor.** For a flagged order, `markOrderSentToVendor` requires a current mesh PO, like curtains. The mesh exemption at `src/lib/actions/manufacture.ts:496` stays for old orders.

**Recovery after confirmation.** A wrong input found after confirming: an admin reverts the order to Deposit Received (`revertOrderStatus`, `src/lib/actions/status.ts:388`; blocked while an installation booking exists), the input is corrected on the order, ops reconfirm, and the PO regenerates and supersedes the old one. Amend covers measurements only. To reduce the need for this, the Manufacture page shows each panel's PO inputs read-only before confirming.

## 9. Code changes

### 9.1 Server and PO

| Area | Change |
|---|---|
| `src/lib/po/mesh-drill.ts` (new, pure) | Hole maths and sentences (§6). |
| `src/lib/po/mesh-build.ts` (new, pure) | Row formatter and `buildMeshPos(input) → { pos, problems }`: vendor grouping, §5 formatting, split scaling. Reuses an exported `numberRooms`. Mesh row/table types stay local until Run 3 widens the shared unions. |
| `src/lib/po/mesh-readiness.ts` (new, pure) | `meshPoReadiness` (§8 A and B). |
| `src/lib/po/load.ts` | Separate `loadMeshPoInput` export: panels joined to frozen `manufacture_measurements`, categories, colours, `mesh_po_labels`, settings, room labels. Unflagged orders keep the refusal at `:97`. |
| `src/lib/po/build.ts`, `src/lib/po/document.tsx`, `src/lib/po/render.ts` | `PoCategory` and `PoTable.columnSet` gain `'mesh'` (consumers at `document.tsx:178-183, 394`). Mesh table and §3.2 layout; PO TYPE prints `MESH`; hyphenation callback in `render.ts`. |
| `src/lib/po/file-name.ts` | Mesh file name. |
| `src/lib/actions/procurement.ts` | `generateOrderPos` dispatches on product line and flag. Admin save actions for `mesh_po_labels`, colour `label_cn` and drill settings, each starting with `requireRole(["admin"])` and Zod. |
| `src/lib/manufacture/load.ts` | Mesh lines carry `has_inset_*`, `mesh_po_enabled` and the PO inputs. |
| `src/lib/manufacture/allowance.ts` | `effectiveAllowance` takes the inset flags and the order flag; for a flagged mesh line it subtracts `mfg_inset_deduction_cm` from the width delta when inset horizontally and from the height delta when inset vertically. Callers: `page.tsx:498`, `src/lib/actions/manufacture.ts:214`, `preconditions.ts:137`. The `Allowance` type is unchanged, so `allowances-table.tsx` is unaffected. An override replaces the size and is not deducted again. |
| `src/lib/manufacture/preconditions.ts`, `src/lib/actions/manufacture.ts` | Wire in `meshPoReadiness`; require a mesh PO when marking a flagged order sent. |
| `src/lib/validation/mesh.ts`, `src/lib/orders/mesh-panel-values.ts`, `src/lib/actions/mesh-orders.ts` | 11 optional fields. `meshPanelValues` gains a category-flags argument and nulls every field the category doesn't allow, mirroring `windowValues`; update all callers (`mesh-orders.ts:140, 164, 253, 527, 687`). Order creation sets `mesh_po_enabled`. Do not copy `has_window`'s blank-to-true coercion (`mesh-panel-fields.tsx:334`): blank stays null. |
| `src/lib/orders/order-template.ts:332` | Templates do **not** carry the new inputs; a copied panel starts empty (D18). |

### 9.2 Consultation form

- The new inputs sit in one box titled **"Installation details"**, after Leaf split and before Special Notes, in plain slate chrome with a sub-heading; hidden when the category has no inputs.
- Each input shows only when its category flag allows it. Every select starts at "— Select —" (D18) and uses the panel's `INPUT_CLS`, at least 44 px tall on mobile.
- Frame-direction selects: `grid-cols-1 sm:grid-cols-3`, no nested bordered box.
- Option language is English, except track (窄边 thin / 宽边 thick) and door base (单面 / 双面), which carry the Chinese as agreed.
- Concrete inputs are checkboxes, matching Inset. Invert has no "not printed" hint; its hint says what inverting does.
- Files: `src/components/orders/mesh-form/mesh-panel-fields.tsx`, `index.tsx`, `mesh-room-card.tsx:81`. Category flags come from `src/lib/db/mesh-catalogue.ts` through `src/app/(app)/orders/new/page.tsx` and `src/app/(app)/orders/[orderId]/edit/page.tsx`. **The edit page's explicit panel select (`:231-250`) must add the new columns, or a re-save wipes them.**
- Saving the fix returns to order detail (unchanged behaviour).

### 9.3 Manufacture page, order detail, admin

**Manufacture page** (`src/app/(app)/orders/[orderId]/manufacture/page.tsx`, `src/components/manufacture/po-list.tsx`, `reconciliation-row.tsx`), for flagged orders:
- show the generate button (hidden for mesh at `:301, :357`);
- compute `poProblems` (forced empty at `:722`);
- render `PoList` with a mesh section instead of the "not on the document yet" note (`:819-835`; `po-list.tsx:447-493`).

Reconciliation grid:
- **Inset caption** under the allowance on whichever axis is affected, e.g. "Includes inset left & right (−1.5 cm)", in the existing `text-slate-400` tone. Today only height has a caption (`reconciliation-row.tsx:711`).
- **PO inputs** shown read-only per mesh panel before confirmation.
- **Blocker card** keeps the existing early return, replacing the grid.

**Order detail** (`src/lib/orders/load-room-summaries.ts`, `src/components/orders/mesh-room-summary-card.tsx`): shows the new choices including concrete and invert; on a flagged order, an empty required input shows amber "Not set — needed before manufacture".

**Admin.** Categories are edited in a small dialog (`src/components/mesh/mesh-categories-table.tsx:57-232`), so PO configuration gets its own section:
- **Purchase order section** on `/admin/product/mesh`: new `src/components/mesh/mesh-po-config-table.tsx` modelled on `mesh-draw-rules-table.tsx` — per-category summary row, Ready / Not set badge, edit dialog for the six wording fields. Track and Door are each one control ("Fixed text" / "Chosen on the form"). Capability flags read-only (D12).
- **Mesh section** in Admin → Procurement → PO labels (`po-labels-panel.tsx`), reusing `LabelRowFields`, `StatusBadge` and the single "Save labels" bar, with hints that the opening and remarks wording is intentional. Mesh colours' Chinese sits in the same section.
- **Drill numbers** in procurement settings (`procurement-settings-form.tsx`, `src/app/(app)/admin/procurement/page.tsx`).
- **Inset deduction** as a column on Product → Allowances (`allowances-table.tsx`, `src/app/(app)/admin/product/allowances/page.tsx:17`).

## 10. Tests

Pure Vitest tests in the node environment (as 13C), plus the integration and PDF checks below.

| Area | Cases |
|---|---|
| Golden rows | the sample's rows rebuilt cell by cell under this spec's rules, one per product |
| Drill count | every §6 row; boundaries 600 (refuse), 601, 1199/1200, 1799/1800; spacing never above 600; L from 2-dp cm (183.45 cm → 1835 mm) |
| Drill sentence | all four track combinations; §6 AirGuard example exactly; each frame prefix; side frames use height; HomeGuard never prints frame clauses; MaxGuard blank |
| Sizes | 240 → `2.4`; 85 → `0.85`; 183.5 → `1.835`; SQM 185 × 130 → `2.405`; 251 × 130 → `3.263`; 183.45 × 129.55 exact |
| Inset | horizontal 185 → 183.5; vertical touches height only; both; none; stacks on a non-zero mesh allowance; override not deducted again; **unflagged order gets no deduction** |
| Opening | four outputs; 64/124 at 186.5 → `左 63cm；右 123.5cm`; equal after scaling → 对开; integration: confirm → freeze → `loadMeshPoInput` prints the scaled split |
| Window type | horizontal / vertical / none / both |
| Room | `BR1-次卧1`; `LR-客厅-1`/`-2`; `MB-主卧` |
| Product columns | §4 per product; 2-in-1 track and door from the panel; HomeGuard door 配纱门下轨; 2-in-1 Blinds prints `TBD`; stale disallowed choice ignored |
| Lock / Remarks | 双面锁，居中 on all four; AirGuard 带幅框 / 不带护栏, others blank |
| Panel values | AirGuard → MaxGuard nulls AirGuard-only inputs; support frame No nulls frame installs; blank select stays null |
| Edit round trip | load edit form, save unchanged, all 11 inputs preserved |
| Readiness | each §8 A/B condition names its panel; page blockers, confirm and load return identical problems for one fixture; ops see "Ask…", admins see the link |
| Scope | an unflagged mesh order confirms with no gate, generates no PO, can be marked sent without one |
| Mark sent | a flagged mesh order without a current PO is refused |
| Loader | never falls back to measured sizes |
| Grouping | two vendors → two documents; one vendor → one |
| PDF | `renderPo` with no DB writes on a fixture of ≥ 6 rows including the worst case (both insets, split opening, five drill clauses) and a 2-in-1 row: no overflow, no stray hyphens, header repeated on page 2, every Chinese cell has glyphs. Re-render a curtain PO and confirm it is unchanged. |

**Live verification.** (1) The first new mesh order's PO is checked by Jason against a hand-typed SkyBlue PO before it is sent; then the first PO per product. (2) Role QA: ops see blockers, the consultant fixes, ops reconfirm. Single production DB, so no test orders; browser QA needs Jason's login.

## 10b. Delivery and rollout

- **Migrations are run by Jason.** Auto mode blocks `db:migrate` against production. The coordinator hands over the exact command after Run 1's code is accepted and the pre-flight query passes (§7.6), waits for confirmation, then runs `db:codegen`.
- **Push to `main` deploys.** Each run is committed only after `tsc`, its tests and lint pass. Every run before 10a is inert in production, because no order carries `mesh_po_enabled` until 10a ships.
- **Admin data before Run 10a ships** (owner: Jason or an admin): Chinese name and address for the two mesh vendors (today the PO would print the English name only, `document.tsx:325-331`); a check of the seeded labels and colours; the 2-in-1 Blinds value if known (otherwise `TBD` prints).
- **Tell ops** the date from which new mesh orders' frozen sizes include the inset deduction and the PO is generated. Old orders keep the hand-typed route.

## 11. Defaults (confirmed by the user, 2026-12-14)

1. **Both insets:** window type prints both labels joined by `；`.
2. **Short tracks:** a drilled length ≤ 600 mm blocks confirmation as a measurement to check.
3. **2-in-1 Blinds:** seeded `TBD` and printed until the user supplies the value.
4. **Panel suffix `-k`** only when a room has more than one panel.
5. **Concrete inputs** for the two drilled products (AirGuard, HomeGuard) only.

## 12. Out of scope

- Existing mesh orders (D16), including the 3 order_recorded panels on `AirGuard 2in1`.
- Single Top and Single Bottom on the PO.
- Printing invert or concrete.
- PO configuration for the `AirGuard 2in1` / `HomeGuard 2in1` legacy categories.
- Editing capability flags in Admin.
- Editing a PO after generation (as 13C: revert or amend, then regenerate).

## 13. Run plan

Each run is one file cluster of about 4 work items or 12 files at most (Devin workflow scope cap). Devin edits only the files listed for its run. Tests are new or extended `*.test.ts(x)` beside the source.

### 13.1 Census (step 1, re-checked at `11000e1`)

| What | Where (file:line) |
|---|---|
| `effectiveAllowance` callers | `src/app/(app)/orders/[orderId]/manufacture/page.tsx:498`, `src/lib/actions/manufacture.ts:214`, `src/lib/manufacture/preconditions.ts:137` |
| Confirm gate | `checkConfirmPreconditions` `preconditions.ts:71`; page blockers `page.tsx:~462`; mesh split refusal `preconditions.ts:199-200`; mesh split nulled `actions/manufacture.ts:352-355` |
| Mesh PO switched off | `src/lib/po/load.ts:97`; `page.tsx:301, 357, 722, 819-835`; `src/components/manufacture/po-list.tsx:447-493`; mark-sent exemption `actions/manufacture.ts:496`; PO TYPE `src/lib/po/document.tsx:301` |
| `meshPanelValues` callers (all `mesh_panels` writes) | `src/lib/actions/mesh-orders.ts:140, 164, 253, 527, 687`; lock check `:365` |
| `mesh_panels` readers that must add columns | edit form `src/app/(app)/orders/[orderId]/edit/page.tsx:231-250`; order detail `src/lib/orders/load-room-summaries.ts:137-167`; manufacture `src/lib/manufacture/load.ts:110-136` |
| `mesh_panels` readers left alone | `src/lib/pricing/order-quote.ts:601-628, 751-771`, `src/lib/logistics/load.ts:29-31`, `src/lib/fulfilment/load-installation-summary.ts:168`, `src/lib/invoices/service.ts:64`, `src/lib/actions/fulfilment.ts:310`; template `src/lib/orders/order-template.ts:332` (does not copy the new inputs) |
| `mesh_categories` / `mesh_colours` | loaders `src/lib/db/mesh-catalogue.ts:165, 213-235, 241, 265`; writes `src/lib/actions/mesh-catalogue.ts:47-157, 305-306`; category dialog `src/components/mesh/mesh-categories-table.tsx:57-232` |
| `PoCategory` / `columnSet` | `src/lib/po/build.ts:72, 198, 218-219, 272, 608, 660, 755-758`; `src/lib/po/document.tsx:178-183, 394` |
| PO generation entry points | `src/lib/actions/procurement.ts:440-458`; `src/lib/actions/manufacture.ts:44, 57, 430`; `po-list.tsx:26, 302`; `page.tsx:719` |
| Allowances | `src/lib/manufacture/load.ts:315`, `src/lib/actions/manufacture.ts:104-107`, `src/lib/validation/manufacture.ts:9-13`, `src/app/(app)/admin/product/allowances/page.tsx:17`, `src/components/manufacture/allowances-table.tsx` |
| `procurement_settings` | `src/lib/db/procurement.ts:109`, `src/lib/actions/procurement.ts:75-88`, `src/lib/validation/procurement.ts:77`, `src/lib/po/load.ts:115`, `src/lib/po/track-order-load.ts:26, 77` |
| PO label admin pattern | `src/components/procurement/po-labels-panel.tsx:65`, `src/lib/actions/procurement.ts:196-224`, `src/lib/db/procurement.ts:166`, `src/lib/validation/procurement.ts:141` |
| Existing inset clearance (unchanged) | `src/lib/orders/mesh-system.ts:244, 316` |

### 13.2 Runs

| Run | Work items | Files it may touch | Depends on | Estimate | First deliverable |
|---|---|---|---|---|---|
| **1. Migrations** | (a) `mesh_categories` columns, constraints, named seed; (b) `mesh_colours.label_cn`, `mesh_po_labels` + seed; (c) drill settings, `mfg_inset_deduction_cm`; (d) `mesh_panels` 11 columns, `orders.mesh_po_enabled` | 4–5 new files in `data/migrations/`; `src/lib/db/schema.ts` (coordinator, after Jason's `db:migrate` + `db:codegen`) | — | 35 min | migration (a) with name-match assertion and refusing `down` |
| **2. Pure PO logic** | (a) `mesh-drill.ts`; (b) `mesh-build.ts` with local types; (c) `mesh-readiness.ts`; (d) export `numberRooms` | `src/lib/po/mesh-drill.ts` (+test), `src/lib/po/mesh-build.ts` (+test), `src/lib/po/mesh-readiness.ts` (+test), `src/lib/po/build.ts` (export only) | — | 45 min | `mesh-drill.ts` passing the §6 table |
| **3. PO document** | (a) `loadMeshPoInput`; (b) widen `PoCategory`/`columnSet`, mesh table, §3.2 layout, PO TYPE; (c) file name; (d) `generateOrderPos` dispatch | `src/lib/po/load.ts` (+test), `src/lib/po/build.ts`, `src/lib/po/document.tsx`, `src/lib/po/render.ts` (hyphenation only), `src/lib/po/file-name.ts` (+test), `src/lib/actions/procurement.ts` (generate only) | 1, 2 | 60 min | `loadMeshPoInput` for a fixture; then the §10 PDF fixture |
| **4. Manufacture: frozen view + hand-off** | (a) generate button, `poProblems`, `PoList` mesh section for flagged orders; (b) mark-sent requires a mesh PO for flagged orders | `src/app/(app)/orders/[orderId]/manufacture/page.tsx`, `src/components/manufacture/po-list.tsx`, `src/lib/actions/manufacture.ts` (mark-sent only), `src/lib/actions/manufacture.test.ts` | 3 | 40 min | mark-sent refusal test |
| **5. Manufacture: inset deduction** | (a) load inset + order flags; (b) `effectiveAllowance` and 3 callers; (c) caption on both axes | `src/lib/manufacture/load.ts`, `src/lib/manufacture/allowance.ts` (+test), `src/lib/manufacture/preconditions.ts`, `src/lib/actions/manufacture.ts`, `src/app/(app)/orders/[orderId]/manufacture/page.tsx`, `src/components/manufacture/reconciliation-row.tsx` | 1; after 4 (shared files) | 45 min | `allowance.ts` with the §10 inset tests |
| **6. Manufacture: readiness gate** | (a) `meshPoReadiness` in `checkConfirmPreconditions`; (b) page blockers with role-aware links; (c) read-only PO inputs per panel | `src/lib/manufacture/preconditions.ts` (+test), `src/lib/manufacture/load.ts`, `src/app/(app)/orders/[orderId]/manufacture/page.tsx`, `src/components/manufacture/reconciliation-row.tsx`, `src/lib/actions/manufacture.ts` (confirm) | 2, 5 | 45 min | precondition test: page, confirm and load agree |
| **7. Admin: procurement** | (a) `mesh_po_labels` save + Zod; (b) colour `label_cn` save; (c) drill numbers on settings form; (d) Mesh section in PO labels | `src/lib/actions/procurement.ts` (save actions only), `src/lib/validation/procurement.ts`, `src/lib/db/procurement.ts`, `src/components/procurement/po-labels-panel.tsx`, `src/components/procurement/procurement-settings-form.tsx`, `src/app/(app)/admin/procurement/page.tsx` | 1; after 3 (shared file) | 40 min | `mesh_po_labels` save action with `requireRole(["admin"])` |
| **8. Admin: catalogue + allowances** | (a) PO config section and dialog; (b) save action + Zod; (c) inset deduction column, save, decimal validator | `src/components/mesh/mesh-po-config-table.tsx` (new), `src/app/(app)/admin/product/mesh/page.tsx`, `src/lib/actions/mesh-catalogue.ts`, `src/lib/validation/mesh-catalogue.ts` (+test), `src/lib/db/mesh-catalogue.ts` (`loadMeshCategories`), `src/components/manufacture/allowances-table.tsx`, `src/app/(app)/admin/product/allowances/page.tsx`, `src/lib/actions/manufacture.ts` (allowance save only), `src/lib/validation/manufacture.ts` | 1; after 6 (shared file) | 45 min | category PO save action + validation test |
| **9. Order display** | (a) order detail selects and shows the new inputs; (b) amber "Not set — needed before manufacture" on flagged orders | `src/lib/orders/load-room-summaries.ts`, `src/components/orders/mesh-room-summary-card.tsx` (+test) | 1 | 25 min | `load-room-summaries.ts` selecting the new columns |
| **10a. Form: server** | (a) Zod fields; (b) `meshPanelValues` with category flags and nulling; (c) all 5 callers + `mesh_po_enabled` on create; (d) template doesn't copy the inputs | `src/lib/validation/mesh.ts` (+test), `src/lib/orders/mesh-panel-values.ts` (+test), `src/lib/actions/mesh-orders.ts`, `src/lib/orders/order-template.ts` | 1, 8 (flags loader) | 45 min | `meshPanelValues` nulling tests |
| **10b. Form: UI** | (a) flags reach the form on new and edit; (b) edit page selects the new columns; (c) Installation details box | `src/lib/db/mesh-catalogue.ts` (form loader), `src/app/(app)/orders/new/page.tsx`, `src/app/(app)/orders/[orderId]/edit/page.tsx`, `src/components/orders/mesh-form/mesh-panel-fields.tsx`, `src/components/orders/mesh-form/index.tsx`, `src/components/orders/mesh-form/mesh-room-card.tsx` | 10a | 45 min | edit round-trip preserving the 11 inputs |

**Sequencing.**
- Runs 2 and 9 can run alongside others. Runs sharing a file run one after another: 4, 5, 6, 8 share `actions/manufacture.ts`; 4, 5, 6 share the Manufacture page; 3 and 7 share `actions/procurement.ts`.
- **Release order:** 1 → 2 → 3 → 4 → 5 → 6 → 7 → 8 → 9 → 10a + 10b. 10a and 10b ship together and last, because 10a sets `mesh_po_enabled`; until then every earlier run is inert in production.

**Not delegated.** The coordinator hands `db:migrate` to Jason after the pre-flight query; runs `db:codegen` and re-applies the shipment narrowings; runs the PDF render check (§10) and browser QA (needs Jason's login); and runs a step 8B specialist review after implementation.
