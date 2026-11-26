import { Router } from 'express';
import { z } from 'zod';
import { authenticate, requireRole } from '../auth';
import { db } from '../db/database';
import {
  costPerUnitPaise, postStockMovement, recordAudit, roundRatio, stockBalance,
  toBaseQuantity, varianceBasisPoints, weightedAverageCostMicroPaise,
} from '../domain/inventory';

export const operations = Router();
operations.use(authenticate);

const adminRoles = ['FACTORY_ADMIN', 'OWNER'] as const;
const productionRoles = ['PRODUCTION_SUPERVISOR', 'FACTORY_ADMIN', 'OWNER'] as const;
const reportRoles = ['ACCOUNTANT_AUDITOR', 'PRODUCTION_SUPERVISOR', 'FACTORY_ADMIN', 'OWNER'] as const;

function runTransaction<T>(work: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function fail(response: Parameters<Parameters<typeof operations.get>[1]>[1], error: unknown): void {
  const message = error instanceof Error ? error.message : 'Unexpected operation error';
  response.status(message.startsWith('Insufficient stock:') ? 409 : 400).json({ error: message });
}

function requiredUserId(request: Parameters<Parameters<typeof operations.get>[1]>[0]): number {
  if (!request.user) throw new Error('Authentication required');
  return request.user.id;
}

function getId(table: string, code: string): number {
  const row = db.prepare(`SELECT id FROM ${table} WHERE code = ?`).get(code) as { id: number } | undefined;
  if (!row) throw new Error(`Unknown ${table} code ${code}`);
  return row.id;
}

function roundedTax(taxablePaise: number, rateBasisPoints: number): number {
  return Number(roundRatio(BigInt(taxablePaise) * BigInt(rateBasisPoints), 10000n));
}

function invoiceAmounts(
  taxablePaise: number,
  rateBasisPoints: number,
  localSale: boolean,
): { cgst: number; sgst: number; igst: number } {
  const tax = roundedTax(taxablePaise, rateBasisPoints);
  if (!localSale) return { cgst: 0, sgst: 0, igst: tax };
  const cgst = Number(roundRatio(BigInt(taxablePaise) * BigInt(Math.floor(rateBasisPoints / 2)), 10000n));
  return { cgst, sgst: tax - cgst, igst: 0 };
}

operations.get('/dashboard', (request, response) => {
  const today = new Date().toISOString().slice(0, 10);
  const isSalesman = request.user?.roles.includes('SALESMAN');
  const todayOrders = isSalesman
    ? db.prepare(`
        SELECT COUNT(*) AS count FROM salesman_orders o
        JOIN salesmen s ON s.id = o.salesman_id
        WHERE date(o.created_at) = date(?) AND s.user_id = ?
      `).get(today, requiredUserId(request)) as { count: number }
    : db.prepare(`
        SELECT COUNT(*) AS count FROM salesman_orders WHERE date(created_at) = date(?)
      `).get(today) as { count: number };
  const finishedGoods = db.prepare(`
    SELECT p.name, b.balance, p.base_unit_code AS unit
    FROM products p
    LEFT JOIN stock_balances b ON b.product_id = p.id
    WHERE p.active = 1
  `).all();
  const rawAndPackaging = isSalesman ? [] : db.prepare(`
    SELECT i.name, i.code, i.minimum_stock, i.base_unit_code AS unit,
      COALESCE(b.balance, 0) AS balance
    FROM items i
    LEFT JOIN stock_balances b ON b.item_id = i.id
    WHERE i.active = 1
  `).all();
  const openReceivables = isSalesman ? { amount_paise: 0 } : db.prepare(`
    SELECT COALESCE(SUM(i.total_paise - COALESCE(pay.paid, 0) - COALESCE(cn.credits, 0)), 0) AS amount_paise
    FROM invoices i
    LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS paid FROM payments GROUP BY invoice_id) pay ON pay.invoice_id = i.id
    LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS credits FROM credit_notes GROUP BY invoice_id) cn ON cn.invoice_id = i.id
    WHERE i.status = 'POSTED'
  `).get() as { amount_paise: number };
  const recentOrders = isSalesman
    ? db.prepare(`
        SELECT o.id, o.order_number, o.status, o.created_at, c.name AS customer
        FROM salesman_orders o JOIN customers c ON c.id = o.customer_id
        JOIN salesmen s ON s.id = o.salesman_id WHERE s.user_id = ?
        ORDER BY o.id DESC LIMIT 10
      `).all(requiredUserId(request))
    : db.prepare(`
        SELECT o.id, o.order_number, o.status, o.created_at, c.name AS customer
        FROM salesman_orders o JOIN customers c ON c.id = o.customer_id
        ORDER BY o.id DESC LIMIT 10
      `).all();
  const latestRun = db.prepare(`
    SELECT run_number, product_id, actual_good_output, planned_output, yield_variance_basis_points,
      cost_per_packet_paise, status
    FROM production_runs ORDER BY id DESC LIMIT 1
  `).get() ?? null;
  response.json({
    todayOrderCount: todayOrders.count,
    finishedGoods,
    rawAndPackaging,
    lowStock: rawAndPackaging.filter((row) => {
      const item = row as { minimum_stock: number; balance: number };
      return item.minimum_stock > 0 && item.balance <= item.minimum_stock;
    }),
    outstandingPaise: openReceivables.amount_paise,
    recentOrders,
    latestProductionRun: latestRun,
  });
});

operations.get('/masters', (request, response) => {
  response.json({
    products: db.prepare(`
      SELECT p.*, t.igst_basis_points AS gst_rate_basis_points FROM products p
      JOIN tax_rates t ON t.id = p.tax_rate_id WHERE p.active = 1 ORDER BY p.name
    `).all(),
    customers: db.prepare('SELECT id, code, name, customer_type, state FROM customers WHERE active = 1 ORDER BY name').all(),
    items: request.user?.roles.includes('SALESMAN') ? [] : db.prepare('SELECT id, code, name, item_type, base_unit_code, purchase_unit_code, weighted_average_cost_micro_paise FROM items WHERE active = 1 ORDER BY name').all(),
    suppliers: request.user?.roles.includes('SALESMAN') ? [] : db.prepare('SELECT id, code, name, state FROM suppliers WHERE active = 1 ORDER BY name').all(),
    boms: request.user?.roles.includes('SALESMAN') ? [] : db.prepare(`
      SELECT b.id, b.product_id, p.name AS product, b.batch_size, b.expected_output,
        b.tolerance_basis_points, i.name AS item, bl.standard_quantity, bl.unit_code
      FROM boms b JOIN products p ON p.id = b.product_id
      JOIN bom_lines bl ON bl.bom_id = b.id JOIN items i ON i.id = bl.item_id
      WHERE b.active = 1 ORDER BY i.name
    `).all(),
  });
});

operations.get('/stock', (request, response) => {
  response.json({
    items: request.user?.roles.includes('SALESMAN') ? [] : db.prepare(`
      SELECT i.id, i.code, i.name, i.item_type, i.base_unit_code AS unit, i.minimum_stock,
        COALESCE(b.balance, 0) AS balance, i.weighted_average_cost_micro_paise
      FROM items i LEFT JOIN stock_balances b ON b.item_id = i.id
      ORDER BY i.item_type, i.name
    `).all(),
    products: db.prepare(`
      SELECT p.id, p.code, p.name, p.base_unit_code AS unit, COALESCE(b.balance, 0) AS balance
      FROM products p LEFT JOIN stock_balances b ON b.product_id = p.id ORDER BY p.name
    `).all(),
  });
});

operations.get('/orders', (request, response) => {
  const isSalesman = request.user?.roles.includes('SALESMAN');
  const rows = isSalesman
    ? db.prepare(`
        SELECT o.*, c.name AS customer, c.state FROM salesman_orders o
        JOIN customers c ON c.id = o.customer_id JOIN salesmen s ON s.id = o.salesman_id
        WHERE s.user_id = ? ORDER BY o.id DESC
      `).all(requiredUserId(request))
    : db.prepare(`
        SELECT o.*, c.name AS customer, c.state FROM salesman_orders o
        JOIN customers c ON c.id = o.customer_id ORDER BY o.id DESC
      `).all();
  const lines = db.prepare(`
    SELECT l.*, p.name AS product, p.base_unit_code AS unit
    FROM salesman_order_lines l JOIN products p ON p.id = l.product_id WHERE l.order_id = ?
  `);
  response.json(rows.map((row) => {
    const order = row as { id: number };
    return { ...order, lines: lines.all(order.id) };
  }));
});

const orderSchema = z.object({
  customerId: z.number().int().positive(),
  lines: z.array(z.object({ productId: z.number().int().positive(), quantity: z.number().int().positive() })).min(1),
});

operations.post('/orders', requireRole('SALESMAN'), (request, response) => {
  const parsed = orderSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Order must include a customer and at least one product with quantity' });
    return;
  }
  try {
    const userId = requiredUserId(request);
    const salesman = db.prepare('SELECT id FROM salesmen WHERE user_id = ? AND active = 1').get(userId) as { id: number } | undefined;
    if (!salesman) throw new Error('No active salesman profile is assigned to this user');
    const created = runTransaction(() => {
      const customer = db.prepare('SELECT id FROM customers WHERE id = ? AND active = 1').get(parsed.data.customerId);
      if (!customer) throw new Error('Customer not found');
      const orderNumber = `SO-${Date.now()}`;
      const order = db.prepare(`
        INSERT INTO salesman_orders (order_number, salesman_id, customer_id, status, submitted_at)
        VALUES (?, ?, ?, 'SUBMITTED', datetime('now'))
      `).run(orderNumber, salesman.id, parsed.data.customerId);
      const orderId = Number(order.lastInsertRowid);
      const product = db.prepare(`
        SELECT p.id, p.selling_price_paise, t.igst_basis_points
        FROM products p JOIN tax_rates t ON t.id = p.tax_rate_id
        WHERE p.id = ? AND p.active = 1
      `);
      for (const line of parsed.data.lines) {
        const detail = product.get(line.productId) as
          | { id: number; selling_price_paise: number; igst_basis_points: number }
          | undefined;
        if (!detail) throw new Error(`Product ${line.productId} is inactive or unknown`);
        const taxable = line.quantity * detail.selling_price_paise;
        const tax = roundedTax(taxable, detail.igst_basis_points);
        db.prepare(`
          INSERT INTO salesman_order_lines (
            order_id, product_id, quantity, original_quantity, rate_paise,
            tax_rate_basis_points, line_tax_paise, line_total_paise
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(orderId, line.productId, line.quantity, line.quantity, detail.selling_price_paise,
          detail.igst_basis_points, tax, taxable + tax);
      }
      recordAudit(userId, 'ORDER_SUBMITTED', 'salesman_order', orderId, undefined, { orderNumber });
      return { id: orderId, orderNumber };
    });
    response.status(201).json(created);
  } catch (error) { fail(response, error); }
});

operations.post('/orders/:id/approve', requireRole(...adminRoles), (request, response) => {
  const userId = requiredUserId(request);
  try {
    const orderId = Number(request.params.id);
    const shortageLines = runTransaction(() => {
      const order = db.prepare('SELECT status FROM salesman_orders WHERE id = ?').get(orderId) as { status: string } | undefined;
      if (!order) throw new Error('Order not found');
      if (order.status !== 'SUBMITTED') throw new Error('Only submitted orders can be approved');
      const lines = db.prepare(`
        SELECT l.product_id, l.quantity, p.name FROM salesman_order_lines l
        JOIN products p ON p.id = l.product_id WHERE l.order_id = ?
      `).all(orderId) as { product_id: number; quantity: number; name: string }[];
      const shortage = lines.map((line) => ({
        product: line.name,
        available: stockBalance(undefined, line.product_id),
        requested: line.quantity,
      })).filter((line) => line.available < line.requested)
        .map((line) => ({ ...line, shortage: line.requested - line.available }));
      db.prepare(`
        UPDATE salesman_orders SET status = 'APPROVED', approved_by = ?, approved_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?
      `).run(userId, orderId);
      recordAudit(userId, 'ORDER_APPROVED', 'salesman_order', orderId, { status: 'SUBMITTED' }, { status: 'APPROVED' });
      return shortage;
    });
    response.json({ approved: true, shortages: shortageLines });
  } catch (error) { fail(response, error); }
});

operations.post('/orders/:id/reject', requireRole(...adminRoles), (request, response) => {
  const userId = requiredUserId(request);
  const reason = z.string().min(1).safeParse(request.body?.reason);
  if (!reason.success) {
    response.status(400).json({ error: 'A rejection reason is required' });
    return;
  }
  try {
    runTransaction(() => {
      const changed = db.prepare(`
        UPDATE salesman_orders SET status = 'REJECTED', rejected_reason = ?, updated_at = datetime('now')
        WHERE id = ? AND status = 'SUBMITTED'
      `).run(reason.data, Number(request.params.id));
      if (!changed.changes) throw new Error('Submitted order not found');
      recordAudit(userId, 'ORDER_REJECTED', 'salesman_order', Number(request.params.id), undefined, { reason: reason.data });
    });
    response.json({ rejected: true });
  } catch (error) { fail(response, error); }
});

operations.post('/orders/:id/invoice', requireRole(...adminRoles), (request, response) => {
  const userId = requiredUserId(request);
  try {
    const result = runTransaction(() => {
      const orderId = Number(request.params.id);
      const order = db.prepare(`
        SELECT o.status, o.customer_id, c.state FROM salesman_orders o
        JOIN customers c ON c.id = o.customer_id WHERE o.id = ?
      `).get(orderId) as { status: string; customer_id: number; state: string } | undefined;
      if (!order || order.status !== 'APPROVED') throw new Error('Only approved orders can be invoiced');
      const existing = db.prepare('SELECT id FROM invoices WHERE order_id = ? AND status = ?').get(orderId, 'POSTED');
      if (existing) throw new Error('An invoice is already posted for this order');
      const lines = db.prepare(`
        SELECT l.*, p.name, p.hsn_code, t.igst_basis_points
        FROM salesman_order_lines l JOIN products p ON p.id = l.product_id
        JOIN tax_rates t ON t.id = p.tax_rate_id WHERE l.order_id = ?
      `).all(orderId) as {
        id: number; product_id: number; quantity: number; rate_paise: number;
        name: string; hsn_code: string; igst_basis_points: number
      }[];
      const date = new Date().toISOString().slice(0, 10);
      const financialYearStart = Number(date.slice(5, 7)) >= 4 ? Number(date.slice(0, 4)) : Number(date.slice(0, 4)) - 1;
      const financialYear = `${financialYearStart}-${String(financialYearStart + 1).slice(-2)}`;
      const invoiceCount = (db.prepare(`
        SELECT COUNT(*) AS count FROM invoices WHERE invoice_number LIKE ?
      `).get(`INV/${financialYear}/%`) as { count: number }).count + 1;
      const invoiceNumber = `INV/${financialYear}/${String(invoiceCount).padStart(6, '0')}`;
      let taxableTotal = 0;
      let cgstTotal = 0;
      let sgstTotal = 0;
      let igstTotal = 0;
      const lineTax = lines.map((line) => {
        const taxable = line.quantity * line.rate_paise;
        const localSale = order.state === 'Tamil Nadu';
        const tax = invoiceAmounts(taxable, line.igst_basis_points, localSale);
        taxableTotal += taxable;
        cgstTotal += tax.cgst;
        sgstTotal += tax.sgst;
        igstTotal += tax.igst;
        return { ...line, taxable, ...tax };
      });
      const invoice = db.prepare(`
        INSERT INTO invoices (
          invoice_number, order_id, customer_id, invoice_date, place_of_supply_state,
          taxable_value_paise, cgst_paise, sgst_paise, igst_paise, total_paise, posted_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(invoiceNumber, orderId, order.customer_id, date, order.state,
        taxableTotal, cgstTotal, sgstTotal, igstTotal,
        taxableTotal + cgstTotal + sgstTotal + igstTotal, userId);
      const invoiceId = Number(invoice.lastInsertRowid);
      const addLine = db.prepare(`
        INSERT INTO invoice_lines (
          invoice_id, product_id, description, hsn_code, quantity, rate_paise,
          taxable_value_paise, gst_rate_basis_points, cgst_paise, sgst_paise, igst_paise, total_paise
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const line of lineTax) {
        addLine.run(invoiceId, line.product_id, line.name, line.hsn_code, line.quantity, line.rate_paise,
          line.taxable, line.igst_basis_points, line.cgst, line.sgst, line.igst,
          line.taxable + line.cgst + line.sgst + line.igst);
      }
      db.prepare("UPDATE salesman_orders SET status = 'INVOICED', updated_at = datetime('now') WHERE id = ?").run(orderId);
      recordAudit(userId, 'INVOICE_POSTED', 'invoice', invoiceId, undefined, { invoiceNumber, orderId });
      return { id: invoiceId, invoiceNumber, taxablePaise: taxableTotal, cgstPaise: cgstTotal, sgstPaise: sgstTotal, igstPaise: igstTotal, totalPaise: taxableTotal + cgstTotal + sgstTotal + igstTotal };
    });
    response.status(201).json(result);
  } catch (error) { fail(response, error); }
});

operations.get('/invoices', requireRole(...adminRoles, ...reportRoles), (_request, response) => {
  response.json(db.prepare(`
    SELECT i.*, c.name AS customer, c.state,
      COALESCE((
        SELECT SUM(l.quantity - COALESCE((
          SELECT SUM(dl.quantity) FROM dispatch_lines dl WHERE dl.invoice_line_id = l.id
        ), 0))
        FROM invoice_lines l WHERE l.invoice_id = i.id
      ), 0) AS remaining_quantity,
      COALESCE((
        SELECT SUM(CASE WHEN l.quantity - COALESCE((
          SELECT SUM(dl.quantity) FROM dispatch_lines dl WHERE dl.invoice_line_id = l.id
        ), 0) - COALESCE(b.balance, 0) > 0
          THEN l.quantity - COALESCE((
            SELECT SUM(dl.quantity) FROM dispatch_lines dl WHERE dl.invoice_line_id = l.id
          ), 0) - COALESCE(b.balance, 0) ELSE 0 END)
        FROM invoice_lines l LEFT JOIN stock_balances b ON b.product_id = l.product_id
        WHERE l.invoice_id = i.id
      ), 0) AS dispatch_shortage
    FROM invoices i
    JOIN customers c ON c.id = i.customer_id ORDER BY i.id DESC
  `).all());
});

operations.get('/invoices/:id', requireRole(...adminRoles, ...reportRoles), (request, response) => {
  const invoiceId = Number(request.params.id);
  const invoice = db.prepare(`
    SELECT i.*, c.name AS customer_name, c.address AS customer_address, c.gstin AS customer_gstin
    FROM invoices i JOIN customers c ON c.id = i.customer_id WHERE i.id = ?
  `).get(invoiceId);
  if (!invoice) {
    response.status(404).json({ error: 'Invoice not found' });
    return;
  }
  const lines = db.prepare(`
    SELECT l.*, COALESCE((
      SELECT SUM(dl.quantity) FROM dispatch_lines dl WHERE dl.invoice_line_id = l.id
    ), 0) AS dispatched_quantity, COALESCE(b.balance, 0) AS available_stock
    FROM invoice_lines l LEFT JOIN stock_balances b ON b.product_id = l.product_id
    WHERE l.invoice_id = ?
  `).all(invoiceId);
  response.json({ ...invoice as object, lines });
});

operations.post('/invoices/:id/dispatch', requireRole(...adminRoles), (request, response) => {
  const userId = requiredUserId(request);
  try {
    const requestedLines = z.array(z.object({
      invoiceLineId: z.number().int().positive(),
      quantity: z.number().int().positive(),
    })).optional().parse(request.body?.lines);
    const result = runTransaction(() => {
      const invoiceId = Number(request.params.id);
      const invoice = db.prepare('SELECT order_id, status FROM invoices WHERE id = ?').get(invoiceId) as
        { order_id: number | null; status: string } | undefined;
      if (!invoice || invoice.status !== 'POSTED') throw new Error('Posted invoice not found');
      const invoiceLines = db.prepare('SELECT id, product_id, quantity FROM invoice_lines WHERE invoice_id = ?').all(invoiceId) as
        { id: number; product_id: number; quantity: number }[];
      const alreadyDispatched = db.prepare(`
        SELECT dl.invoice_line_id, SUM(dl.quantity) AS quantity
        FROM dispatch_lines dl JOIN dispatches d ON d.id = dl.dispatch_id
        WHERE d.invoice_id = ? GROUP BY dl.invoice_line_id
      `).all(invoiceId) as { invoice_line_id: number; quantity: number }[];
      const dispatchedMap = new Map(alreadyDispatched.map((line) => [line.invoice_line_id, line.quantity]));
      const chosenLines = requestedLines ?? invoiceLines.map((line) => ({
        invoiceLineId: line.id,
        quantity: line.quantity - (dispatchedMap.get(line.id) ?? 0),
      })).filter((line) => line.quantity > 0);
      if (!chosenLines.length) throw new Error('Invoice has no remaining quantity to dispatch');
      const dispatchId = Number(db.prepare(`
        INSERT INTO dispatches (invoice_id, dispatch_date, created_by)
        VALUES (?, date('now'), ?)
      `).run(invoiceId, userId).lastInsertRowid);
      for (const requested of chosenLines) {
        const line = invoiceLines.find((candidate) => candidate.id === requested.invoiceLineId);
        if (!line) throw new Error('Dispatch line does not belong to this invoice');
        const previously = dispatchedMap.get(line.id) ?? 0;
        if (previously + requested.quantity > line.quantity) throw new Error('Dispatch quantity exceeds invoiced quantity');
        postStockMovement({
          productId: line.product_id, type: 'SALES_DISPATCH', quantity: requested.quantity,
          unitCode: 'packet', direction: 'OUT', sourceType: 'DISPATCH', sourceId: dispatchId, userId,
        });
        db.prepare(`
          INSERT INTO dispatch_lines (dispatch_id, invoice_line_id, product_id, quantity) VALUES (?, ?, ?, ?)
        `).run(dispatchId, line.id, line.product_id, requested.quantity);
      }
      const nowDispatched = db.prepare(`
        SELECT COALESCE(SUM(dl.quantity), 0) AS quantity
        FROM dispatch_lines dl JOIN dispatches d ON d.id = dl.dispatch_id WHERE d.invoice_id = ?
      `).get(invoiceId) as { quantity: number };
      const totalInvoiced = invoiceLines.reduce((sum, line) => sum + line.quantity, 0);
      db.prepare("UPDATE salesman_orders SET status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(nowDispatched.quantity >= totalInvoiced ? 'DISPATCHED' : 'PARTIALLY_DISPATCHED', invoice.order_id);
      recordAudit(userId, 'DISPATCH_POSTED', 'dispatch', dispatchId, undefined, { invoiceId, lines: chosenLines });
      return { dispatchId, dispatchedQuantity: chosenLines.reduce((sum, line) => sum + line.quantity, 0) };
    });
    response.status(201).json(result);
  } catch (error) { fail(response, error); }
});

const purchaseSchema = z.object({
  supplierId: z.number().int().positive(),
  purchaseDate: z.string().date().optional(),
  lines: z.array(z.object({
    itemId: z.number().int().positive(),
    quantity: z.number().positive(),
    unitCode: z.string(),
    ratePaise: z.number().int().nonnegative(),
  })).min(1),
});

operations.post('/purchases', requireRole(...productionRoles), (request, response) => {
  const parsed = purchaseSchema.safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Purchase requires a supplier and one or more valid material lines' });
    return;
  }
  try {
    const userId = requiredUserId(request);
    const result = runTransaction(() => {
      const supplier = db.prepare('SELECT id FROM suppliers WHERE id = ? AND active = 1').get(parsed.data.supplierId);
      if (!supplier) throw new Error('Supplier not found');
      const date = parsed.data.purchaseDate ?? new Date().toISOString().slice(0, 10);
      const purchaseNumber = `PUR-${Date.now()}`;
      const purchaseId = Number(db.prepare(`
        INSERT INTO purchases (purchase_number, supplier_id, purchase_date, created_by)
        VALUES (?, ?, ?, ?)
      `).run(purchaseNumber, parsed.data.supplierId, date, userId).lastInsertRowid);
      let subtotal = 0;
      for (const line of parsed.data.lines) {
        const item = db.prepare('SELECT base_unit_code, purchase_unit_code, weighted_average_cost_micro_paise FROM items WHERE id = ? AND active = 1')
          .get(line.itemId) as { base_unit_code: string; purchase_unit_code: string; weighted_average_cost_micro_paise: number } | undefined;
        if (!item) throw new Error(`Item ${line.itemId} not found`);
        const baseQuantity = toBaseQuantity(line.quantity, line.unitCode, item.base_unit_code);
        const oldQuantity = stockBalance(line.itemId);
        const lineTotalPaise = Math.round(line.quantity * line.ratePaise);
        const newAverage = weightedAverageCostMicroPaise(
          oldQuantity, item.weighted_average_cost_micro_paise, baseQuantity, lineTotalPaise,
        );
        subtotal += lineTotalPaise;
        db.prepare(`
          INSERT INTO purchase_lines (
            purchase_id, item_id, quantity, unit_code, purchase_rate_paise, line_total_paise
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(purchaseId, line.itemId, baseQuantity, item.base_unit_code, line.ratePaise, lineTotalPaise);
        postStockMovement({
          itemId: line.itemId, type: 'PURCHASE_RECEIPT', quantity: baseQuantity,
          unitCode: item.base_unit_code, direction: 'IN', sourceType: 'PURCHASE',
          sourceId: purchaseId, userId,
        });
        db.prepare(`
          UPDATE items SET weighted_average_cost_micro_paise = ?, weighted_average_cost_paise = ?
          WHERE id = ?
        `).run(newAverage, Math.round(newAverage / 1000000), line.itemId);
      }
      db.prepare(`
        UPDATE purchases SET subtotal_paise = ?, total_paise = ?, status = 'POSTED' WHERE id = ?
      `).run(subtotal, subtotal, purchaseId);
      recordAudit(userId, 'PURCHASE_POSTED', 'purchase', purchaseId, undefined, { purchaseNumber, subtotal });
      return { purchaseId, purchaseNumber, subtotalPaise: subtotal };
    });
    response.status(201).json(result);
  } catch (error) { fail(response, error); }
});

operations.get('/purchases', requireRole(...productionRoles, ...reportRoles), (_request, response) => {
  response.json(db.prepare(`
    SELECT p.*, s.name AS supplier FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
    ORDER BY p.id DESC
  `).all());
});

operations.post('/production-runs', requireRole(...productionRoles), (request, response) => {
  const parsed = z.object({
    productId: z.number().int().positive(),
    batchSize: z.number().int().positive().default(1),
    productionDate: z.string().date().optional(),
  }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Production run needs a product and positive batch size' });
    return;
  }
  try {
    const userId = requiredUserId(request);
    const result = runTransaction(() => {
      const bom = db.prepare('SELECT * FROM boms WHERE product_id = ? AND active = 1').get(parsed.data.productId) as
        { id: number; batch_size: number; expected_output: number; tolerance_basis_points: number } | undefined;
      if (!bom) throw new Error('No active BOM is configured for this product');
      const batchSize = parsed.data.batchSize;
      const plannedOutput = Math.round(bom.expected_output * batchSize / bom.batch_size);
      const runNumber = `RUN-${Date.now()}`;
      const runId = Number(db.prepare(`
        INSERT INTO production_runs (
          run_number, product_id, bom_id, batch_size, production_date, planned_output, created_by, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'IN_PROGRESS')
      `).run(runNumber, parsed.data.productId, bom.id, batchSize,
        parsed.data.productionDate ?? new Date().toISOString().slice(0, 10), plannedOutput, userId).lastInsertRowid);
      const bomLines = db.prepare(`
        SELECT bl.item_id, bl.standard_quantity, bl.unit_code, i.base_unit_code,
          i.weighted_average_cost_micro_paise, COALESCE(bl.tolerance_basis_points, b.tolerance_basis_points) AS tolerance
        FROM bom_lines bl JOIN items i ON i.id = bl.item_id
        JOIN boms b ON b.id = bl.bom_id WHERE bl.bom_id = ?
      `).all(bom.id) as {
        item_id: number; standard_quantity: number; unit_code: string; base_unit_code: string;
        weighted_average_cost_micro_paise: number; tolerance: number
      }[];
      const insert = db.prepare(`
        INSERT INTO production_run_materials (
          production_run_id, item_id, planned_quantity, actual_quantity, unit_code,
          valuation_rate_paise, tolerance_basis_points
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const line of bomLines) {
        const scaled = line.standard_quantity * batchSize / bom.batch_size;
        if (!Number.isSafeInteger(scaled)) throw new Error('Batch size creates a fractional BOM quantity');
        const plannedBase = toBaseQuantity(scaled, line.unit_code, line.base_unit_code);
        insert.run(runId, line.item_id, plannedBase, plannedBase, line.base_unit_code,
          line.weighted_average_cost_micro_paise, line.tolerance);
      }
      recordAudit(userId, 'PRODUCTION_STARTED', 'production_run', runId, undefined, { runNumber, plannedOutput });
      return { runId, runNumber, plannedOutput };
    });
    response.status(201).json(result);
  } catch (error) { fail(response, error); }
});

operations.get('/production-runs', requireRole(...productionRoles, ...reportRoles), (_request, response) => {
  response.json(db.prepare(`
    SELECT r.*, p.name AS product FROM production_runs r JOIN products p ON p.id = r.product_id
    ORDER BY r.id DESC
  `).all());
});

operations.get('/production-runs/:id', requireRole(...productionRoles, ...reportRoles), (request, response) => {
  const run = db.prepare(`
    SELECT r.*, p.name AS product FROM production_runs r JOIN products p ON p.id = r.product_id WHERE r.id = ?
  `).get(Number(request.params.id));
  if (!run) {
    response.status(404).json({ error: 'Production run not found' });
    return;
  }
  const materials = db.prepare(`
    SELECT m.*, i.name AS item, i.base_unit_code FROM production_run_materials m
    JOIN items i ON i.id = m.item_id WHERE m.production_run_id = ?
  `).all(Number(request.params.id));
  response.json({ ...run as object, materials });
});

operations.post('/production-runs/:id/complete', requireRole(...productionRoles), (request, response) => {
  const parsed = z.object({
    actualGoodOutput: z.number().int().positive(),
    damagedOutput: z.number().int().nonnegative().default(0),
    wastage: z.number().int().nonnegative().default(0),
    labourCostPaise: z.number().int().nonnegative().default(0),
    overheadCostPaise: z.number().int().nonnegative().default(0),
    materials: z.array(z.object({ itemId: z.number().int().positive(), actualQuantity: z.number().positive(), unitCode: z.string() })).optional(),
    returnedPackaging: z.array(z.object({ itemId: z.number().int().positive(), quantity: z.number().positive(), unitCode: z.string() })).optional(),
    remarks: z.string().optional(),
  }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Production completion values are invalid' });
    return;
  }
  try {
    const userId = requiredUserId(request);
    const result = runTransaction(() => {
      const runId = Number(request.params.id);
      const run = db.prepare(`
        SELECT r.*, b.tolerance_basis_points FROM production_runs r
        JOIN boms b ON b.id = r.bom_id WHERE r.id = ?
      `).get(runId) as
        { product_id: number; planned_output: number; status: string; tolerance_basis_points: number } | undefined;
      if (!run || run.status !== 'IN_PROGRESS') throw new Error('In-progress production run not found');
      const materials = db.prepare(`
        SELECT m.*, i.name, i.base_unit_code FROM production_run_materials m
        JOIN items i ON i.id = m.item_id WHERE m.production_run_id = ?
      `).all(runId) as {
        item_id: number; planned_quantity: number; actual_quantity: number; unit_code: string;
        valuation_rate_paise: number; tolerance_basis_points: number | null; name: string; base_unit_code: string
      }[];
      let materialCostMicroPaise = 0n;
      const actualByItem = new Map(parsed.data.materials?.map((line) => [line.itemId, line]));
      for (const material of materials) {
        const actualInput = actualByItem.get(material.item_id);
        const actualQuantity = actualInput
          ? toBaseQuantity(actualInput.actualQuantity, actualInput.unitCode, material.base_unit_code)
          : material.planned_quantity;
        const variance = varianceBasisPoints(actualQuantity, material.planned_quantity);
        db.prepare(`
          UPDATE production_run_materials
          SET actual_quantity = ?, variance_basis_points = ?, valuation_rate_paise = ?
          WHERE production_run_id = ? AND item_id = ?
        `).run(actualQuantity, variance, material.valuation_rate_paise, runId, material.item_id);
        postStockMovement({
          itemId: material.item_id, type: 'PRODUCTION_ISSUE', quantity: actualQuantity,
          unitCode: material.base_unit_code, direction: 'OUT', sourceType: 'PRODUCTION_RUN', sourceId: runId, userId,
        });
        materialCostMicroPaise += BigInt(actualQuantity) * BigInt(material.valuation_rate_paise);
      }
      for (const returned of parsed.data.returnedPackaging ?? []) {
        const item = db.prepare('SELECT base_unit_code FROM items WHERE id = ?').get(returned.itemId) as { base_unit_code: string } | undefined;
        if (!item) throw new Error(`Returned packaging item ${returned.itemId} was not found`);
        const quantity = toBaseQuantity(returned.quantity, returned.unitCode, item.base_unit_code);
        postStockMovement({
          itemId: returned.itemId, type: 'PRODUCTION_WASTE', quantity,
          unitCode: item.base_unit_code, direction: 'IN', sourceType: 'PRODUCTION_RUN', sourceId: runId,
          userId, remarks: 'Unused packaging returned to stock',
        });
      }
      const goodValueMicro = roundRatio(materialCostMicroPaise, 1000000n);
      const materialCostPaise = Number(goodValueMicro);
      const totalCostPaise = materialCostPaise + parsed.data.labourCostPaise + parsed.data.overheadCostPaise;
      const costPerPacketPaise = costPerUnitPaise(totalCostPaise, parsed.data.actualGoodOutput);
      const yieldVariance = varianceBasisPoints(parsed.data.actualGoodOutput, run.planned_output);
      postStockMovement({
        productId: run.product_id, type: 'PRODUCTION_OUTPUT', quantity: parsed.data.actualGoodOutput,
        unitCode: 'packet', direction: 'IN', sourceType: 'PRODUCTION_RUN', sourceId: runId, userId,
      });
      db.prepare(`
        UPDATE production_runs SET actual_good_output = ?, damaged_output = ?, wastage = ?,
          labour_cost_paise = ?, overhead_cost_paise = ?, material_cost_paise = ?,
          cost_per_packet_paise = ?, yield_variance_basis_points = ?, status = 'COMPLETED',
          remarks = ?, completed_by = ?, completed_at = datetime('now')
        WHERE id = ?
      `).run(parsed.data.actualGoodOutput, parsed.data.damagedOutput, parsed.data.wastage,
        parsed.data.labourCostPaise, parsed.data.overheadCostPaise, materialCostPaise,
        costPerPacketPaise, yieldVariance, parsed.data.remarks ?? null, userId, runId);
      recordAudit(userId, 'PRODUCTION_COMPLETED', 'production_run', runId, { status: 'IN_PROGRESS' },
        { actualGoodOutput: parsed.data.actualGoodOutput, materialCostPaise, costPerPacketPaise, yieldVariance });
      return {
        runId, plannedOutput: run.planned_output, actualGoodOutput: parsed.data.actualGoodOutput,
        yieldVarianceBasisPoints: yieldVariance, yieldVariancePercent: yieldVariance / 100,
        yieldFlagged: Math.abs(yieldVariance) > run.tolerance_basis_points,
        materialCostPaise, totalCostPaise, costPerPacketPaise,
        materials: materials.map((material) => {
          const current = db.prepare(`
            SELECT actual_quantity, variance_basis_points FROM production_run_materials
            WHERE production_run_id = ? AND item_id = ?
          `).get(runId, material.item_id) as { actual_quantity: number; variance_basis_points: number };
          return {
            item: material.name, planned: material.planned_quantity, actual: current.actual_quantity,
            varianceBasisPoints: current.variance_basis_points, variancePercent: current.variance_basis_points / 100,
            flagged: Math.abs(current.variance_basis_points) > (material.tolerance_basis_points ?? 300),
          };
        }),
      };
    });
    response.json(result);
  } catch (error) { fail(response, error); }
});

operations.post('/payments', requireRole(...adminRoles), (request, response) => {
  const parsed = z.object({
    invoiceId: z.number().int().positive(),
    amountPaise: z.number().int().positive(),
    paymentDate: z.string().date().optional(),
    paymentMethod: z.string().optional(),
    reference: z.string().optional(),
  }).safeParse(request.body);
  if (!parsed.success) {
    response.status(400).json({ error: 'Payment must include invoice and positive amount in paise' });
    return;
  }
  try {
    const userId = requiredUserId(request);
    const result = runTransaction(() => {
      const invoice = db.prepare('SELECT total_paise FROM invoices WHERE id = ? AND status = ?').get(parsed.data.invoiceId, 'POSTED') as
        { total_paise: number } | undefined;
      if (!invoice) throw new Error('Posted invoice not found');
      const settled = db.prepare(`
        SELECT COALESCE((SELECT SUM(amount_paise) FROM payments WHERE invoice_id = ?), 0) AS paid,
          COALESCE((SELECT SUM(amount_paise) FROM credit_notes WHERE invoice_id = ?), 0) AS credits
      `).get(parsed.data.invoiceId, parsed.data.invoiceId) as { paid: number; credits: number };
      const outstanding = invoice.total_paise - settled.paid - settled.credits;
      if (parsed.data.amountPaise > outstanding) throw new Error(`Payment exceeds outstanding balance of ${outstanding} paise`);
      const id = Number(db.prepare(`
        INSERT INTO payments (invoice_id, payment_date, amount_paise, payment_method, reference, created_by)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(parsed.data.invoiceId, parsed.data.paymentDate ?? new Date().toISOString().slice(0, 10),
        parsed.data.amountPaise, parsed.data.paymentMethod ?? null, parsed.data.reference ?? null, userId).lastInsertRowid);
      recordAudit(userId, 'PAYMENT_RECORDED', 'payment', id, undefined, parsed.data);
      return { paymentId: id, outstandingPaise: outstanding - parsed.data.amountPaise };
    });
    response.status(201).json(result);
  } catch (error) { fail(response, error); }
});

operations.get('/receivables', requireRole(...adminRoles, ...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT i.id AS invoice_id, i.invoice_number, i.invoice_date, c.name AS customer,
      i.total_paise - COALESCE(pay.paid, 0) - COALESCE(cn.credits, 0) AS outstanding_paise,
      CAST(julianday('now') - julianday(i.invoice_date) AS INTEGER) AS age_days,
      CASE
        WHEN julianday('now') - julianday(i.invoice_date) <= 30 THEN '0-30 days'
        WHEN julianday('now') - julianday(i.invoice_date) <= 60 THEN '31-60 days'
        WHEN julianday('now') - julianday(i.invoice_date) <= 90 THEN '61-90 days'
        ELSE 'Above 90 days'
      END AS ageing_bucket
    FROM invoices i JOIN customers c ON c.id = i.customer_id
    LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS paid FROM payments GROUP BY invoice_id) pay ON pay.invoice_id = i.id
    LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS credits FROM credit_notes GROUP BY invoice_id) cn ON cn.invoice_id = i.id
    WHERE i.status = 'POSTED' AND date(i.invoice_date) BETWEEN date(?) AND date(?)
      AND i.total_paise - COALESCE(pay.paid, 0) - COALESCE(cn.credits, 0) > 0
    ORDER BY i.invoice_date
  `).all(from, to));
});

operations.get('/reports/sales', requireRole(...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT i.invoice_number, i.invoice_date, c.name AS customer, c.state,
      l.description AS product, l.hsn_code, l.quantity, l.rate_paise, l.taxable_value_paise,
      l.cgst_paise, l.sgst_paise, l.igst_paise, l.total_paise
    FROM invoices i JOIN customers c ON c.id = i.customer_id
    JOIN invoice_lines l ON l.invoice_id = i.id
    WHERE i.status = 'POSTED' AND date(i.invoice_date) BETWEEN date(?) AND date(?)
    ORDER BY i.invoice_date, i.invoice_number
  `).all(from, to));
});

operations.get('/reports/gst', requireRole(...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT i.invoice_number, i.invoice_date, c.name AS customer, c.state AS place_of_supply,
      SUM(l.taxable_value_paise) AS taxable_value_paise, SUM(l.cgst_paise) AS cgst_paise,
      SUM(l.sgst_paise) AS sgst_paise, SUM(l.igst_paise) AS igst_paise,
      SUM(l.cgst_paise + l.sgst_paise + l.igst_paise) AS total_tax_paise
    FROM invoices i JOIN customers c ON c.id = i.customer_id
    JOIN invoice_lines l ON l.invoice_id = i.id
    WHERE i.status = 'POSTED' AND date(i.invoice_date) BETWEEN date(?) AND date(?)
    GROUP BY i.id ORDER BY i.invoice_date
  `).all(from, to));
});

operations.get('/reports/production', requireRole(...productionRoles, ...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT r.run_number, r.production_date, p.name AS product, r.planned_output, r.actual_good_output,
      r.damaged_output, r.wastage, r.yield_variance_basis_points, r.material_cost_paise,
      r.labour_cost_paise, r.overhead_cost_paise, r.cost_per_packet_paise
    FROM production_runs r JOIN products p ON p.id = r.product_id
    WHERE r.status = 'COMPLETED' AND date(r.production_date) BETWEEN date(?) AND date(?)
    ORDER BY r.production_date
  `).all(from, to));
});

operations.get('/reports/purchases', requireRole(...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT p.purchase_number, p.purchase_date, s.name AS supplier, i.name AS item,
      pl.quantity, pl.unit_code, pl.purchase_rate_paise, pl.line_total_paise
    FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
    JOIN purchase_lines pl ON pl.purchase_id = p.id JOIN items i ON i.id = pl.item_id
    WHERE p.status = 'POSTED' AND date(p.purchase_date) BETWEEN date(?) AND date(?)
    ORDER BY p.purchase_date, p.purchase_number
  `).all(from, to));
});

operations.get('/reports/stock-ledger', requireRole(...productionRoles, ...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT l.*, COALESCE(i.name, p.name) AS name
    FROM stock_ledger l LEFT JOIN items i ON i.id = l.item_id
    LEFT JOIN products p ON p.id = l.product_id
    WHERE date(l.movement_at) BETWEEN date(?) AND date(?) ORDER BY l.id
  `).all(from, to));
});

operations.get('/reports/production-variance', requireRole(...productionRoles, ...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  response.json(db.prepare(`
    SELECT r.run_number, p.name AS product, i.name AS item, m.planned_quantity, m.actual_quantity,
      m.variance_basis_points, m.tolerance_basis_points,
      ABS(m.variance_basis_points) > COALESCE(m.tolerance_basis_points, 300) AS flagged
    FROM production_run_materials m JOIN production_runs r ON r.id = m.production_run_id
    JOIN products p ON p.id = r.product_id JOIN items i ON i.id = m.item_id
    WHERE r.status = 'COMPLETED' AND date(r.production_date) BETWEEN date(?) AND date(?)
    ORDER BY r.id, i.name
  `).all(from, to));
});

operations.get('/audit-log', requireRole(...adminRoles, ...reportRoles), (_request, response) => {
  response.json(db.prepare(`
    SELECT a.*, u.username FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 500
  `).all());
});

operations.get('/exports/:report.csv', requireRole(...reportRoles), (request, response) => {
  const from = String(request.query.from ?? '1900-01-01');
  const to = String(request.query.to ?? '2999-12-31');
  const report = String(request.params.report);
  let data: Record<string, unknown>[] | null = null;
  if (report === 'sales') {
    data = db.prepare(`
        SELECT i.invoice_number, i.invoice_date, c.name AS customer, l.description AS product,
          l.quantity, l.taxable_value_paise, l.cgst_paise, l.sgst_paise, l.igst_paise, l.total_paise
        FROM invoices i JOIN customers c ON c.id = i.customer_id JOIN invoice_lines l ON l.invoice_id = i.id
        WHERE date(i.invoice_date) BETWEEN date(?) AND date(?) ORDER BY i.invoice_date
      `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'gst') {
    data = db.prepare(`
        SELECT i.invoice_number, i.invoice_date, c.name AS customer, c.state,
          SUM(l.taxable_value_paise) AS taxable_value_paise, SUM(l.cgst_paise) AS cgst_paise,
          SUM(l.sgst_paise) AS sgst_paise, SUM(l.igst_paise) AS igst_paise
        FROM invoices i JOIN customers c ON c.id = i.customer_id JOIN invoice_lines l ON l.invoice_id = i.id
        WHERE date(i.invoice_date) BETWEEN date(?) AND date(?) GROUP BY i.id ORDER BY i.invoice_date
      `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'stock') {
    data = db.prepare(`
          SELECT l.movement_at, COALESCE(i.name, p.name) AS item, l.movement_type, l.direction,
            l.quantity, l.unit_code, l.source_document_type, l.source_document_id
          FROM stock_ledger l LEFT JOIN items i ON i.id = l.item_id LEFT JOIN products p ON p.id = l.product_id
          WHERE date(l.movement_at) BETWEEN date(?) AND date(?) ORDER BY l.id
        `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'production') {
    data = db.prepare(`
        SELECT r.run_number, r.production_date, p.name AS product, r.planned_output, r.actual_good_output,
          r.damaged_output, r.wastage, r.yield_variance_basis_points, r.material_cost_paise,
          r.labour_cost_paise, r.overhead_cost_paise, r.cost_per_packet_paise
        FROM production_runs r JOIN products p ON p.id = r.product_id
        WHERE r.status = 'COMPLETED' AND date(r.production_date) BETWEEN date(?) AND date(?)
        ORDER BY r.production_date
      `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'variance') {
    data = db.prepare(`
        SELECT r.run_number, p.name AS product, i.name AS item, m.planned_quantity, m.actual_quantity,
          m.variance_basis_points, m.tolerance_basis_points
        FROM production_run_materials m JOIN production_runs r ON r.id = m.production_run_id
        JOIN products p ON p.id = r.product_id JOIN items i ON i.id = m.item_id
        WHERE r.status = 'COMPLETED' AND date(r.production_date) BETWEEN date(?) AND date(?)
        ORDER BY r.production_date, i.name
      `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'purchases') {
    data = db.prepare(`
        SELECT p.purchase_number, p.purchase_date, s.name AS supplier, i.name AS item,
          pl.quantity, pl.unit_code, pl.purchase_rate_paise, pl.line_total_paise
        FROM purchases p JOIN suppliers s ON s.id = p.supplier_id
        JOIN purchase_lines pl ON pl.purchase_id = p.id JOIN items i ON i.id = pl.item_id
        WHERE p.status = 'POSTED' AND date(p.purchase_date) BETWEEN date(?) AND date(?)
        ORDER BY p.purchase_date
      `).all(from, to) as Record<string, unknown>[];
  } else if (report === 'receivables') {
    data = db.prepare(`
        SELECT i.invoice_number, i.invoice_date, c.name AS customer,
          i.total_paise - COALESCE(pay.paid, 0) - COALESCE(cn.credits, 0) AS outstanding_paise
        FROM invoices i JOIN customers c ON c.id = i.customer_id
        LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS paid FROM payments GROUP BY invoice_id) pay ON pay.invoice_id = i.id
        LEFT JOIN (SELECT invoice_id, SUM(amount_paise) AS credits FROM credit_notes GROUP BY invoice_id) cn ON cn.invoice_id = i.id
        WHERE i.status = 'POSTED' AND date(i.invoice_date) BETWEEN date(?) AND date(?)
        ORDER BY i.invoice_date
      `).all(from, to) as Record<string, unknown>[];
  }
  if (!data) {
    response.status(404).json({ error: 'Supported CSV exports are sales and stock' });
    return;
  }
  const keys = data.length ? Object.keys(data[0]) : [];
  const escape = (value: unknown) => `"${String(value ?? '').replace(/"/g, '""')}"`;
  const csv = [keys.map(escape).join(','), ...data.map((row) => keys.map((key) => escape(row[key])).join(','))].join('\r\n');
  response.type('text/csv').set('Content-Disposition', `attachment; filename="${report}.csv"`).send(csv);
});

operations.get('/benchmark', requireRole(...adminRoles, ...reportRoles, ...productionRoles), (_request, response) => {
  const item = (code: string) => {
    const id = getId('items', code);
    return stockBalance(id);
  };
  const productId = getId('products', 'MUR-200');
  const latest = db.prepare(`
    SELECT r.*, p.name AS product FROM production_runs r JOIN products p ON p.id = r.product_id
    WHERE r.status = 'COMPLETED' ORDER BY r.id DESC LIMIT 1
  `).get() as { actual_good_output: number; planned_output: number; yield_variance_basis_points: number; cost_per_packet_paise: number } | undefined;
  const invoice = db.prepare(`
    SELECT i.*, c.code FROM invoices i JOIN customers c ON c.id = i.customer_id
    ORDER BY i.id DESC LIMIT 1
  `).get() as { id: number; total_paise: number; taxable_value_paise: number; cgst_paise: number; sgst_paise: number; igst_paise: number; code: string } | undefined;
  const paid = invoice ? (db.prepare('SELECT COALESCE(SUM(amount_paise), 0) AS paid FROM payments WHERE invoice_id = ?').get(invoice.id) as { paid: number }).paid : 0;
  response.json({
    stock: {
      flourGrams: item('FLOUR'), oilMillilitres: item('OIL'), pouches: item('POUCH'),
      finishedPackets: stockBalance(undefined, productId),
    },
    latestProduction: latest ? {
      expected: latest.planned_output, actual: latest.actual_good_output,
      yieldVariancePercent: latest.yield_variance_basis_points / 100,
      costPerPacketPaise: latest.cost_per_packet_paise,
    } : null,
    latestInvoice: invoice ? {
      customer: invoice.code, taxablePaise: invoice.taxable_value_paise,
      cgstPaise: invoice.cgst_paise, sgstPaise: invoice.sgst_paise,
      igstPaise: invoice.igst_paise, totalPaise: invoice.total_paise,
      outstandingPaise: invoice.total_paise - paid,
    } : null,
  });
});

