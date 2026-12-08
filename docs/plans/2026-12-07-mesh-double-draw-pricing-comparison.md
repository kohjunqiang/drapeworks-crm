# Mesh pricing: current vs proposed double-draw uplift

Status: **for review, nothing implemented.** Figures come from the live catalogue
(7 Dec 2026), run through the app's own `panelQuote` / `computeMeshQuote`.

## 1. How the calculator works today

Source: `src/lib/pricing/mesh-calculator.ts` (spec: `docs/specs/phase-11-mesh-product-line.md` §6).

For each panel:

```
measured area    = width × height
billable area    = max(measured area, minimum-per-leaf × leaves)    ← leaves = 2 on a double
rounded area     = billable area rounded UP to 0.1 m²
customer (SGD)   = rounded area × category sale rate  + colour surcharge + system double surcharge
vendor   (RMB)   = rounded area × category cost rate  + colour surcharge + system double surcharge
```

Order level: sum of panels, plus S$60 handyman per panel, then the category's order
minimum (AirGuard S$550 / HomeGuard S$600 / MaxGuard S$650). The cost side then adds freight,
10% other cost and 9% GST, and converts at 5.25 RMB per SGD.

What a double draw changes **today**:

| Lever | Effect today |
|---|---|
| Rate | None. Double is billed at the same per-m² rate as single. |
| Minimum area | Doubled. The per-leaf floor applies twice, e.g. MaxGuard on System 55 goes from 2.0 m² to 4.0 m². |
| Per-system double surcharge (flat, per panel) | The field exists in the database but is **empty for System 55/68/80**, so it adds S$0 / RMB 0. |
| Track system | A double resolves to a lighter system, which can lower the minimum. Example: a 300 cm HomeGuard is System 80 single but System 55 double. |

So today a double draw costs the customer more only when the doubled minimum is larger than the measured area.

Live rates:

| Category | Vendor | Sale S$/m² | Cost RMB/m² | Min per leaf (S55 / S68 / S80) | Active |
|---|---|---|---|---|---|
| AirGuard | ChengZhong | 200 | 178 | 1.0 / 1.0 / 1.0 m² | ✓ |
| HomeGuard | ChengZhong | 240 | 238 | 1.0 / 1.0 / 1.0 m² | ✓ |
| MaxGuard | HMER | 300 | 378 | 2.0 / 2.5 / 3.0 m² | ✓ |
| MaxGuard 2-in-1 MeshBlind | HMER | 330 | 470 | — none set — | ✓ |
| AirGuard 2in1 / HomeGuard 2in1 | ChengZhong | 210 / 240 | 178 / 208 | 1.0 m² | inactive |

## 2. New logic (as briefed)

```
Total SQM     = width × height as measured, rounded UP to 0.1 m²
single draw   = Total SQM × sale rate × 1
double draw   = Total SQM × sale rate × (1 + 60%)     ← HomeGuard and MaxGuard only
60%           = editable assumption on Pricing settings
vendor (RMB)  = what the vendor bills us: area × cost rate, with the vendor's per-leaf minimum
```

## 3. Side by side

| | Current | New |
|---|---|---|
| Customer area | max(measured, per-leaf minimum × leaves), rounded up to 0.1 m² | Measured area rounded up to 0.1 m². The minimum no longer applies to the customer price. |
| Single draw | rounded area × rate | Total SQM × rate |
| Double draw, HomeGuard / MaxGuard | rounded area × rate. Only the doubled minimum adds anything. | Total SQM × rate × 1.6 |
| Double draw, AirGuard (and other categories) | rounded area × rate | Total SQM × rate (×1) |
| The 60% | n/a | One editable assumption, e.g. `mesh_double_draw_uplift_bps = 6000` |
| Vendor cost (RMB) | rounded area (with the vendor minimum) × cost rate | **Unchanged.** The 60% never touches cost, and the vendor's per-leaf minimum stays on this side. |
| Install | S$60 per panel | Unchanged |
| Order minimum | S$550 / 600 / 650 | Unchanged |

## 4. Worked examples (one panel per order, sea freight, no colour surcharge)

Margin = 1 − net cost ÷ sale (after the order minimum). Net cost includes S$60 install and
S$76.19 flat sea freight.

| Panel | Measured → Total SQM | Current sale | New sale | Vendor bills us | Margin now → new |
|---|---|---|---|---|---|
| **Your example**: HomeGuard 3.0 × 1.0 m, single | 3.00 → 3.0 m² | S$720.00 | S$720.00 | RMB 714.00 | 58.6% → 58.6% |
| **Your example**: HomeGuard 3.0 × 1.0 m, double | 3.00 → 3.0 m² | S$720.00 | **S$1,152.00** | RMB 714.00 | 58.6% → 74.1% |
| HomeGuard 1.23 × 1.57 m, double | 1.9311 → 2.0 m² | S$480 → S$600 (order min) | S$768.00 | RMB 476.00 | 59.3% → 68.2% |
| HomeGuard 1.80 × 1.20 m, double | 2.16 → 2.2 m² | S$528 → S$600 (order min) | S$844.80 | RMB 523.60 | 57.5% → 69.8% |
| HomeGuard 0.80 × 0.90 m, double (small) | 0.72 → 0.8 m² | S$480 (2.0 m² min) → S$600 | S$307.20 → S$600 (order min) | RMB 476.00 (vendor min) | 59.3% → 59.3% |
| MaxGuard 3.0 × 1.0 m, single | 3.00 → 3.0 m² | S$900.00 | S$900.00 | RMB 1,134.00 | 56.3% → 56.3% |
| MaxGuard 3.0 × 1.0 m, double | 3.00 → 3.0 m² | S$1,200.00 (4.0 m² min) | **S$1,440.00** | RMB 1,512.00 (vendor min) | 60.1% → 66.7% |
| MaxGuard 3.6 × 1.5 m, double | 5.40 → 5.4 m² | S$1,620.00 | S$2,592.00 | RMB 2,041.20 | 63.0% → 76.9% |
| MaxGuard 1.4 × 1.2 m, double (small) | 1.68 → 1.7 m² | S$1,200.00 (4.0 m² min) | S$816.00 | RMB 1,512.00 (vendor min) | 60.1% → **41.3%** |
| AirGuard 3.0 × 1.0 m, double | 3.00 → 3.0 m² | S$600.00 | S$600.00 | RMB 534.00 | 57.1% → 57.1% |

What the table shows:

- Your 3 × 1 m HomeGuard works as written: S$720 single, S$1,152 double.
- Doubles above the vendor minimum gain 60%, so margins go up.
- Small MaxGuard doubles are the one case that goes the other way. We now charge the customer on the
  measured area, but HMER still bills us for its minimum (4 m² on System 55). A 1.4 × 1.2 m MaxGuard
  double drops from 60% to 41% margin. That is still above the 35% floor.
- On a one-panel order, small doubles often land on the order minimum (S$600 / S$650), which hides the
  change.

## 5. Vendor side: "billable to us"

Vendor cost is only ever modelled in COGS. Mesh is not on the PO document (`src/lib/po/load.ts` refuses
mesh orders). Under the new logic it stays:

```
vendor RMB = area (floored at the vendor's per-leaf minimum × leaves), rounded up to 0.1 m² × category cost rate
```

Once a manufacturing set is confirmed, the area comes from the manufacturing dimensions.

How it is kept correct:

1. **The 60% applies to the customer price only.** It goes on the sale line inside `panelQuote`, not on
   the shared area or the panel total. Otherwise the recorded vendor cost on doubles would also rise 60%.
2. **The vendor minimum stays on the cost side.** It is the supplier's own "2 × 2" table, so taking it off
   the customer price must not take it off what we record as owed to the vendor.
3. **Assumption:** the vendor charges nothing extra for a double, which is how the catalogue is
   configured today (the per-system double surcharge is empty). If ChengZhong or HMER do charge for the
   second roller-and-handle set, enter it in that per-system cost field and COGS picks it up.

## 6. How the brief is applied

- **"As per measured":** the customer is charged on measured SQM rounded up to 0.1 m². The per-leaf minimum stays only on the vendor cost.
- **HomeGuard & MaxGuard:** only those two categories, chosen by an on/off toggle per category in the mesh admin rather than by name. MaxGuard 2-in-1 MeshBlind and AirGuard are off. Switching a category on is a single toggle.
- **The 60% applies to area × rate only.** It doesn't touch the colour surcharge, install or the order minimum.
- **The flat per-system sale surcharge for doubles is retired**, so a double can't be charged twice. The cost-side field stays for vendor hardware.
- **Existing orders keep their saved price.** There are 9 orders with 29 double panels, all at `order_recorded` or later. The change applies to new quotes, and these orders must not raise a re-quote warning.
