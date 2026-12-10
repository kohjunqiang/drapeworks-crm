# Mesh category draw rules — proposal

Status: proposal for review (2026-12-10). Builds on the double-draw uplift shipped in `86f82f1`.

## 1. Confirmed requirements

| Category | Double-draw surcharge | Single max | Double max | Over the limit | Sliding door | L shape |
|---|---|---|---|---|---|---|
| AirGuard | 0% | 1.5 m | 3 m | Blocked | No | No |
| HomeGuard | 60% | 3 m | 6 m | Blocked | Yes | Yes |
| MaxGuard | 60% | 3 m | 6 m | Allowed, flagged ("beyond priced range") | Yes | Yes |
| Any other category | 0% | none | none | — | Yes | Yes |

- Surcharge is configurable per category. Single draw never has one.
- Limits are on width, inclusive (300 cm is allowed, 300.1 cm is not). No height limit.
- Each leaf of a double draw must fit the single-draw max. The check uses the entered leaf split, or an even split if none is entered.
  For example, AirGuard at 2/3 + 1/3 tops out at 1.5 + 0.75 = 2.25 m.
- Sliding door and L shape are new panel inputs. An L shape is priced on its measured area with no extra charge.
- Blocking issues stop submit, but a draft can still be saved. A flag never blocks.
- The check uses the measured width, or the manufacturing width once confirmed.
- These do not change:
  - vendor cost
  - customer area rounding
  - the track-system bands
  - existing orders' prices

## 1a. Checked against the current calculator (`src/lib/pricing/mesh-calculator.ts`, `src/lib/orders/mesh-system.ts`)

- **Sale price is unchanged by construction.**
  - Today the sale is billed area × rate × (1 + uplift). The uplift is the global 60% when the category flag is on, and 0 otherwise.
  - Only HomeGuard and MaxGuard have the flag on, so moving to a per-category % with HomeGuard 60, MaxGuard 60 and every other category 0 gives every panel the same number.
  - Cost is untouched: the vendor minimum per leaf, colour cost and system double-draw cost stay as they are.
  - The per-category minimum order (AirGuard S$550, HomeGuard S$600, MaxGuard S$650, in `order-minimums.ts`) is untouched.
- **The leaf split does not affect price today.**
  - Price uses width × height only.
  - The track system is chosen from the total width and draw, not the split.
  - So the new leaf rule is validation only and changes no price.
- **A blocking width check already exists.**
  - The track-system bands (single up to 380 cm, double up to 760 cm) feed `meshSystemProblems`. This shows the red "System: Not possible" box on the form, and the mesh order actions reject it on submit. Drafts are exempt.
  - The new category rules should extend that same check, its messages and its draft exemption rather than add a second one.
- **MaxGuard above 3.8 m single or 7.6 m double (decided 2026-12-10).**
  - The track-system bands are global and stop at 380 / 760 cm, so today these widths are blocked as "Not possible".
  - Decision: the vendor decides the track system for these widths. They are therefore not blocked for a category whose over-limit setting is "allow and flag" (MaxGuard).
  - Instead the panel carries a note: "Track system to be decided by vendor — MaxGuard over 3.8 m single / 7.6 m double."
  - Categories set to block (AirGuard, HomeGuard) keep the existing "Not possible" block; their own limits are lower anyway.
  - **No system means:** the order page and installer page show "Track system: decided by vendor" in place of system, track length and drop.
  - **Vendor cost** has no vendor minimum area and no double-draw hardware cost for that panel. The quote card says so: "vendor cost excludes track hardware until the vendor confirms the system".
  - **Vendor PO:** mesh is not on the PO generator today. It stops with "mesh panels are not on the document yet". The note shows on the order's procurement/PO section next to that message, listing each affected panel. When mesh PO generation is built, the note goes onto the document line.

## 2. Finding that affects the rollout

Five existing AirGuard panels are single draws over 1.5 m (180–261 cm):

- one on DW-2026-0036
- four on DW-2026-0104

Both orders are `order_recorded`, so they are still editable. Under the new rule these panels could not be submitted again unchanged.

**Proposal:** a panel saved before the change keeps working until someone edits its category, width, draw, split, opening or L shape. Until then it shows an amber notice, for example "AirGuard is now limited to 1.5 m single draw — change to Double or HomeGuard". Once one of those is edited, the full rule applies.

## 3. Data model (one migration, additive)

`mesh_categories` — new columns:

| Column | Type | Default |
|---|---|---|
| `double_draw_surcharge_bps` | integer, check 0–100000 | 0 |
| `single_draw_max_cm` | integer, null = no limit | null |
| `double_draw_max_cm` | integer, null = no limit | null |
| `over_limit_action` | text: `block` or `warn` | `block` |
| `allows_sliding_door` | boolean | true |
| `allows_l_shape` | boolean | true |

Backfill by exact name, asserting exactly one row each:

| Category | Surcharge | Single max | Double max | Over limit | Sliding door | L shape |
|---|---|---|---|---|---|---|
| AirGuard | 0 | 150 | 300 | block | false | false |
| HomeGuard | 6000 | 300 | 600 | block | true | true |
| MaxGuard | 6000 | 300 | 600 | warn | true | true |

The 60% is copied from the current global setting, so live prices do not move.

`mesh_panels` — new columns:

| Column | Type | Default |
|---|---|---|
| `opening_type` | text: `window` or `sliding_door` | `window` |
| `is_l_shape` | boolean | false |

**Retired:** `pricing_assumptions.mesh_double_draw_uplift_bps` and `mesh_categories.double_draw_uplift`.

- The new code stops reading them.
- A follow-up migration drops them after the deploy. The deployed app reads them until the new code is live, so they cannot be dropped in the same migration.

## 4. Behaviour

### One rule function

`checkMeshPanel(panel, categoryRules, { grandfathered })` returns a list of issues, each `{ level: block | warn, message }`. It is a pure function and is used everywhere below, so the form, the server and the quote can never disagree.

| Check | Example message |
|---|---|
| Category not allowed for a sliding door | "AirGuard can't be used for a sliding door" |
| Category not allowed for an L shape | "AirGuard can't be used for an L shape" |
| Single draw over the single max | "AirGuard single draw is max 1.5 m — this is 2.30 m" |
| Double draw over the double max | "AirGuard double draw is max 3 m — this is 3.20 m" |
| A leaf over the single max | "Left leaf 2.00 m is over the 1.5 m leaf max" |
| Over the limit where the category is set to warn | "6.50 m is beyond MaxGuard's priced 6 m — confirm price with vendor" |

### Where it runs

- **Consultation form:** issues show under the panel's size hint as soon as they're entered. Blocks show red, flags amber.
  - The Category list greys out categories the panel can't use, with the reason shown, for example "AirGuard — not for sliding door".
- **Server actions** (create and update mesh order): reject block issues on submit, with the same messages. Drafts save regardless.
  - Grandfathering is decided on the server by comparing against the saved panel.
- **Quote card and order page:** list flags, such as MaxGuard over the priced range and grandfathered notices.
- **Manufacturing measurements:** re-run the check against the manufacturing width.
  - A new block stops the confirm.
  - A grandfathered panel only shows the notice.

### Surcharge label (added 2026-12-10)

- **Where it shows:** on every double-draw panel whose category has a surcharge above 0%, in three places:
  - the consultation form, next to the area line
  - the quote card
  - the order page
- **What it says:** a teal "Surcharge" badge with the % and the amount it added, for example `Surcharge +60% · S$432 included`. It replaces today's plain "· double draw +60%" text.
- **Why:** consultants can see the surcharge is already in the price and don't add it again by hand.
- **Amount:** the panel's sale with the surcharge minus the same panel without it, rounded to the cent. This is the same arithmetic the calculator uses, so the label and the total always agree.
- **When it doesn't show:**
  - single draw
  - a category at 0%, such as AirGuard
- **Never shown:** on the installer page or anything vendor-facing.

### Pricing

- **Sale:** billed area × rate × (1 + the category's surcharge %) when the draw is Double.
- **Removed:** the global uplift and the per-category on/off flag.
- **Existing orders:** the same three categories keep the same numbers. The acceptance check asserts every mesh order's live price is identical before and after, so no re-baseline is needed.

## 5. Settings UI

A new **Draw rules** section on Admin → Product → Mesh, below Categories.

- **Table:** one row per active category, with these columns:
  - Category
  - Double surcharge
  - Single max
  - Double max
  - Over limit
  - Sliding door
  - L shape
  - Edit
- **Edit dialog:** each row's Edit button opens a dialog with these fields:
  - Double-draw surcharge (%)
  - Single-draw max width (m, blank = no limit)
  - Double-draw max width (m, blank = no limit)
  - Over the limit: block / allow and flag
  - Can be used for sliding door
  - Can be used for L shape
- **Derived line in the dialog:** shown live and not editable, for example "Each leaf ≤ 1.5 m · even split up to 3 m · 2/3 + 1/3 split up to 2.25 m".
- **Rules:**
  - Admin only. The save action starts with `requireRole(["admin"])`.
  - Validated with Zod: surcharge 0–1000%, widths positive, double max ≥ single max.
- **Removed from the old screens:**
  - "Mesh double draw uplift" in Pricing settings
  - the "Double +uplift" checkbox and badge on categories

## 6. Rollout

1. Implement and test: the rule function, actions, form, admin screen, quote and order display, and manufacturing check.
2. Rehearse the migration in a rolled-back transaction. Then Jason runs `npm run db:migrate`.
3. Push to main, which deploys.
4. Verify in the browser:
   - a settings save persists after reload
   - a blocked AirGuard sliding door can't be submitted
   - the MaxGuard flag appears on the quote
   - a grandfathered order still saves
5. Later: run the follow-up migration that drops the two retired columns.

## 7. Acceptance scenarios

1. **Pricing:** HomeGuard 300 × 100 Double = 3.0 m² × rate × 1.6. AirGuard 300 × 100 Double = 3.0 m² × rate, with no surcharge.
2. **Settings:** changing HomeGuard's surcharge to 50% in Draw rules reprices a new HomeGuard double and leaves MaxGuard at 60%.
3. **AirGuard limits:**
   - AirGuard single 151 cm is blocked.
   - AirGuard single 150 cm is allowed.
   - AirGuard double 300 cm with an even split is allowed.
   - AirGuard double 225 cm split 150 / 75 is allowed.
   - AirGuard double 240 cm split 160 / 80 is blocked (leaf).
4. **Opening and L shape:** AirGuard with a sliding door or an L shape is blocked. HomeGuard and MaxGuard with either are allowed.
5. **HomeGuard limits:** HomeGuard single 301 cm is blocked, and double 601 cm is blocked.
6. **MaxGuard over the priced range:** MaxGuard single 350 cm or double 650 cm saves and is priced at the normal rate. A flag shows on the form, the quote card and the order page.
7. **Draft:** a draft with a blocked panel saves, and the same order can't be submitted.
8. **Grandfathered panel:** DW-2026-0104's 239.6 cm AirGuard single saves unchanged with an amber notice. Changing its width to 240 cm makes it blocked.
9. **Live prices:** every existing mesh order's live price is identical before and after the migration.
10. **Manufacturing:** a manufacturing width that pushes a non-grandfathered AirGuard panel over 150 cm blocks the confirm.
11. **Surcharge label:** a HomeGuard 300 × 100 Double shows "Surcharge +60% · S$… included" on the form, the quote card and the order page. The amount equals the price difference against 0%. An AirGuard double or any single draw shows no label.

## Amendments adopted after review

- A1 Grandfathering = persisted mesh_panels.draw_rules_exempt (migration sets true for all existing rows). updateMeshOrder (inside trx after forUpdate; assertBuildable moves in) writes exempt = saved.exempt && six fields unchanged (category, width, draw, splits, opening, L shape; compare normalised meshPanelValues; saved panels scoped by rooms.order_id). Unknown id -> full rules. Template copy never carries exempt. Form gets per-panel saved snapshot via edit page for the client pre-check.
- A2 resolveMeshSystem gains status "vendor-decides" for a warn category beyond the bands; all not-possible consumers updated (meshSystemProblems, mesh-panel-fields red box, quick-quote unbuildable_mesh, load-room-summaries/card/install). Cost arithmetic unchanged (0 floor / 0 hardware when unresolved) + flag for quote-card message. Quick-quote runs the same category rule check (blocks as issues).
- A3 over_limit_action=warn downgrades width AND leaf checks; sliding-door and L-shape always block.
- A4 Manufacturing re-check in checkConfirmPreconditions with category/draw/splits/opening/L/exempt loaded via manufacture/load.ts; leaf at mfg = scaleDoubleDrawSplit(mfgWidth,...) or even split. Same check applied to amendManufactureMeasurements.
- A5 Migration 20261210090000_mesh_category_draw_rules.ts: additive; surcharge derived from global bps where flag; asserts HomeGuard/MaxGuard 6000 & others 0; by-name limits/flags with 1-row asserts; check constraints; down(). New code stops reading AND writing old columns; schema.ts hand-edited, retired columns stay typed. db:migrate runs from the worktree.
- A6 Badge amount exported from mesh-calculator.ts sharing panelQuote's sale expression (per panel, pre-discount, pre-minimum).
- A7 Keep export name doubleDrawUpliftBps (rebaseline script feature-detects it). Update listed tests.
- A8 Acceptance additions (see handoff). Optional adopted: leaf = max(L, R, width-L, width-R) when entered; rules loader doesn't filter is_active; doc note on tightening limits.
- A9 (Jason 2026-12-10: "changes will be reflected on the pricing calculator as well as the order form"): /pricing-calculator (src/components/pricing-calculator/*, src/lib/pricing/quick-quote.ts) gets: per-category surcharge pricing (automatic via shared calculator), the Surcharge badge per mesh row, Opening (window/sliding door) + L shape inputs on mesh rows, and the same category rule check (even split — calculator has no leaf-split input). Blocks -> severity "error" issues (like unbuildable_mesh); flags + vendor note -> new non-blocking severity "warning" rendered but not suppressing totals.
