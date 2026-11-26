# Order-to-Audit — Data and Calculation Design

## Relational model

```text
users ── user_roles ── roles
  └── audit_log
customers ── salesman_orders ── salesman_order_lines ── products ── tax_rates
                       └── invoices ── invoice_lines ── dispatches ── dispatch_lines
                                      ├── payments
                                      └── credit_notes
suppliers ── purchases ── purchase_lines ── items ── stock_ledger
products ── boms ── bom_lines ── items
    └── production_runs ── production_run_materials ── items
```

User-role and document-line relations are explicit. Invoices and stock entries are never removed as part of normal application flows. Critical actions write old/new values to `audit_log`.

## Stock ledger and units

`stock_ledger` is the auditable source of truth. It stores item/product, signed direction, integer quantity, unit, source document type/ID, user, timestamp, and movement type. A movement and its `stock_balances` cache update occur in the same SQLite transaction. Balance queries are also derivable by summing ledger directions; outbound movements reject negative stock.

Quantities use canonical integer units: grams, millilitres, eaches, packets, and cartons. Mass and volume conversions are exact at 1000:1. Count conversions use an explicit factor: 1 piece = 1 packet and 1 carton = 20 packets. Cross-dimension conversions are rejected.

## BOM, variance, and costing

Planned material quantities are scaled from the selected active BOM and converted into each item's base unit. At run completion, actual quantities are normalized to that same base unit and compared with planned quantities:

```text
variance basis points = round((actual − planned) × 10,000 / planned)
```

Tolerance defaults to 300 basis points (3%). Yield variance uses actual good output versus planned output and the same tolerance.

Opening valuation and purchase receipts use moving weighted-average cost. To preserve fractional paise-per-small-unit rates without floating-point money, the item stores micro-paise per canonical unit. Material cost rounds the sum of actual quantity × unit valuation to paise. Labour and overhead are added, and total production cost is divided by actual good output, rounded to the nearest paise.

## GST and benchmark note

Taxable line amounts are integer paise. GST is stored in basis points. A Tamil Nadu customer receives CGST/SGST; a customer in another state receives IGST. For a 5% rate, the demo tax split is 2.5% + 2.5% locally and 5% IGST interstate.

The requested pouch closing figure of 306 assumes six pouches are returned unused after 200 were issued. If the six are instead damaged and unusable, physical closing stock is 300. The demo records the six as explicit returned packaging to match the supplied expected figure; see the benchmark explanation in the README.
