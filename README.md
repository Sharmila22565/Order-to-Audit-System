# Order-to-Audit System

A runnable, single-factory prototype for the benchmark snack-manufacturing workflow. It includes a mobile-friendly browser UI, Express API, SQLite relational database, role-based access, inventory ledger, BOM production, GST billing, dispatch, collections, and CSV reports.

## Run locally

Requirements: Node.js 22.13+ (Node 26 tested).

```bash
npm install
npm run migrate
npm run seed
npm run dev
```

Open **http://localhost:3000**. The seed uses dummy data only. It can be re-run safely. To use a non-default JWT signing key, set `JWT_SECRET` before starting the server.

To compile and run the test suite:

```bash
npm run build
npm test
```

The SQLite file is created at `data/order-to-audit.db` by default. Override with `DATABASE_PATH`.

## Technology

- Node.js + TypeScript and Express
- SQLite through Node's built-in `node:sqlite` API (no native addon/build-tool requirement)
- JWT authentication and bcrypt password hashes
- Vanilla responsive HTML/CSS/JavaScript served by Express
- Vitest for focused domain arithmetic tests

## Demo logins

| Role | Username | Password |
|---|---|---|
| Salesman | `salesman-a` | `Salesman@123` |
| Salesman | `salesman-b` | `Salesman@123` |
| Factory Admin | `admin` | `Admin@123` |
| Production Supervisor | `production` | `Production@123` |
| Accountant/Auditor | `auditor` | `Auditor@123` |
| Owner | `owner` | `Owner@123` |

Change seeded passwords and configure a strong `JWT_SECRET` before any non-demo deployment.

## Implemented

- Role-aware login and API authorization.
- Seeded benchmark product, BOM, customers, supplier, salesmen, raw materials, packaging, and opening stock.
- Unit conversion for kg/g, litre/ml, piece/packet, and carton/packet (20 packets/carton); incompatible conversions are rejected.
- Purchases increase stock and update weighted-average material valuation.
- Production run planned material issue from the BOM; actual issue, output, damaged quantity, returned unused packaging, material/yield variance flags, labour/overhead costing, and cost per good packet.
- Append-only stock ledger entries for opening stock, purchases, production issues/output, and dispatch. On-hand is reconciled from ledger movements; a balance table is maintained as a cache.
- Salesman order submission and own-order viewing.
- Admin approval with stock shortage warnings, posted GST invoices, browser print/save-as-PDF, dispatch (including partial dispatch), payment recording, and outstanding balances.
- Intra-state CGST/SGST split for Tamil Nadu; IGST for other states.
- Reports: sales register, GST outward supplies, purchase register, production and yield, planned-vs-actual consumption, stock ledger, and receivables; CSV export is available.
- Audit log records key order, invoice, purchase, production, dispatch, and payment actions.

## Browser pages

- Overview: current order count, outstanding, inventory alert and recent-order summaries.
- Orders: salesman order entry/history; admin order approval, rejection, invoice generation.
- Production & Purchases: receipts, BOM run start, completion and variance/cost summary.
- Inventory: raw materials, packaging, finished goods, and weighted-average valuation.
- Collections: payments and receivables ageing.
- Reports: date-filtered sales, GST, purchase, production, variance, stock-ledger and receivables reports with CSV download.

## API endpoints

All endpoints below except login and health require `Authorization: Bearer <JWT>`.

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | Health check |
| POST | `/api/auth/login` | Sign in |
| GET | `/api/auth/me` | Current user and roles |
| GET | `/api/dashboard` | Owner/admin overview |
| GET | `/api/masters` | Products, customers, items, suppliers, active BOM |
| GET | `/api/stock` | Current stock and valuation |
| GET/POST | `/api/orders` | View permitted orders / submit salesman order |
| POST | `/api/orders/:id/approve` | Admin approval and shortage response |
| POST | `/api/orders/:id/reject` | Admin rejection |
| POST | `/api/orders/:id/invoice` | Post tax invoice |
| GET | `/api/invoices` | Posted invoices and dispatch availability |
| GET | `/api/invoices/:id` | Invoice detail and print data |
| GET | `/api/benchmark` | Current benchmark stock, run, and latest-invoice summary |
| POST | `/api/invoices/:id/dispatch` | Dispatch invoice quantities; supports partial dispatch |
| GET/POST | `/api/purchases` | Purchase history / receive items |
| GET/POST | `/api/production-runs` | Production history / start BOM run |
| GET | `/api/production-runs/:id` | Run and material details |
| POST | `/api/production-runs/:id/complete` | Issue actual materials, output, costing, variances |
| POST | `/api/payments` | Record a payment against an invoice |
| GET | `/api/receivables` | Outstanding and ageing |
| GET | `/api/reports/sales` | Sales register |
| GET | `/api/reports/gst` | GST outward-supply detail |
| GET | `/api/reports/purchases` | Purchase register |
| GET | `/api/reports/production` | Production, yield and cost |
| GET | `/api/reports/production-variance` | Material variance |
| GET | `/api/reports/stock-ledger` | Stock movement history |
| GET | `/api/exports/:report.csv` | CSV for sales, GST, purchases, production, variance, stock, receivables |
| GET | `/api/audit-log` | Recent audit actions |

Report endpoints accept optional `from=YYYY-MM-DD` and `to=YYYY-MM-DD`.

## Role permissions

| Capability | Salesman | Factory Admin | Production Supervisor | Auditor | Owner |
|---|---:|---:|---:|---:|---:|
| Submit/view own orders | Yes | — | — | Read | Read |
| Approve/reject, invoice, dispatch, collect payments | No | Yes | No | No | Yes |
| Receive purchases and complete production | No | Yes | Yes | No | Yes |
| View stock | Yes | Yes | Yes | Yes | Yes |
| View reports | No | Yes | Yes | Read-only | Yes |
| View dashboard | Yes | Yes | Yes | Yes | Yes |

## Benchmark results

The benchmark was exercised end to end on a clean database through the running APIs. A fresh `npm run seed` loads the benchmark masters and opening balances; use this sequence to reproduce the transactions:

1. Sign in as `admin`. Under **Production & Purchases**, receive 60 kg flour at ₹45/kg.
2. Start one Murukku run. Enter actual use: flour 40 kg, oil 10.5 L, spice mix 1.2 kg, pouches 200, cartons 9; enter 188 good packets, 6 damaged, labour ₹1,200 and gas/power ₹600. Enter 6 unused pouches returned to reproduce the supplied expected pouch balance of 306.
3. Sign out and sign in as `salesman-a`. Submit 150 packets to Retailer A.
4. Sign in as `admin`; approve, invoice, dispatch and record ₹4,000 payment in **Collections**. Use **Print / Save PDF** from the invoice row if desired.
5. Sign in as `salesman-b`; submit 120 packets to Distributor B. As Admin, approve to see the 32-packet shortage and invoice to see the interstate IGST treatment. Dispatch is limited to available stock.

| Check | Result |
|---|---:|
| Flour on hand | 120 kg |
| Cooking oil on hand | 19.5 L |
| Pouches on hand | 306 pieces |
| Finished goods after Retailer A dispatch | 88 packets |
| Yield | 188 / 200; −6.00%, flagged |
| Oil issue variance | 10.5 L / 10 L; +5%, flagged |
| Retailer A invoice | ₹7,500 + ₹187.50 CGST + ₹187.50 SGST = ₹7,875 |
| Retailer A outstanding after ₹4,000 payment | ₹3,875 |
| Distributor B shortage | 32 packets |
| Distributor B IGST if invoiced | ₹300 |
| Cost per good packet | ₹31.22 |

### Costing and benchmark notes

Raw materials and packaging use moving weighted-average cost, maintained in integer micro-paise per canonical stock unit to avoid floating-point money calculations. Production material cost is actual issued quantity × weighted-average valuation; run cost adds labour and overhead, then divides by actual good output and rounds to the nearest paise. Flour's weighted average after the specified 60 kg purchase is ₹43.125/kg. Total run material cost is ₹4,070; total run cost is ₹5,870; ₹5,870 / 188 rounds to ₹31.22 per packet.

The supplied expected pouch balance of 306 is not consistent with treating all 6 damaged pouches as consumed: 500 opening − 200 issued = 300. To reproduce the requested expected balance, the demo treats those 6 as unused packaging returned to stock after issue. If they were actually damaged and unusable, the correct balance would be 300; production completion exposes returned packaging explicitly rather than silently changing the stock count.

Invoice/order numbers and records are generated from live demo activity. The first seeded demo run and invoice are generated by following the UI workflow; the seed itself supplies masters and opening balances.

## Data integrity and design

- Money: integer paise in persisted invoice, purchase, payment, and cost records.
- Stock quantity: integer canonical units (g, ml, piece, packet, or carton). Carton-to-packet conversion is explicitly 20:1.
- Stock source of truth: append-only `stock_ledger`; `stock_balances` is updated transactionally and can be reconciled from the ledger.
- Outbound stock movements reject negative stock.
- Posted invoices are not deleted; cancelling invoices should be represented with credit notes (credit-note UI/workflow is not yet implemented).
- Key operations are written to `audit_log`.
- Production cost is actual material consumption at moving weighted average + labour + overhead.

Schema and design details: [DESIGN-NOTE.md](./DESIGN-NOTE.md). Migrations are under `src/db/migrations/`; the benchmark master-data seed is `src/db/seed.ts`.

## Known gaps

- Direct PDF file generation, email/WhatsApp sharing, and report PDF export are not implemented. Invoices can be printed or saved as PDF through the browser print dialog.
- PWA/offline order synchronization is not implemented.
- UI for creating/editing master data and changing approved order price/quantity is not implemented.
- Sales returns, purchase returns, credit-note reversals, and production cancellation/reversal workflows are not implemented.
- The production completion form is prefilled with benchmark values for a quick demo; the API accepts actual quantities and costs for arbitrary runs.
- External production deployment, backups, HTTPS, password reset, and production secret management need configuration.
