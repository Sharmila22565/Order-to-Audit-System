import './seed-auth';
import { db } from './database';
import { postStockMovement } from '../domain/inventory';

const admin = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
const findId = (table: string, code: string): number => {
  const row = db.prepare(`SELECT id FROM ${table} WHERE code = ?`).get(code) as { id: number };
  return row.id;
};

db.exec('BEGIN');
try {
  const units = [
    ['g', 'Gram', 'MASS', 'g', 1],
    ['kg', 'Kilogram', 'MASS', 'g', 1000],
    ['ml', 'Millilitre', 'VOLUME', 'ml', 1],
    ['l', 'Litre', 'VOLUME', 'ml', 1000],
    ['piece', 'Piece', 'COUNT', 'piece', 1],
    ['packet', 'Packet', 'PACKET', 'packet', 1],
    ['carton', 'Carton', 'CARTON', 'carton', 1],
  ];
  const insertUnit = db.prepare(`
    INSERT OR IGNORE INTO units (code, name, dimension, canonical_code, base_multiplier)
    VALUES (?, ?, ?, ?, ?)
  `);
  for (const unit of units) insertUnit.run(...unit);

  db.prepare(`
    INSERT OR IGNORE INTO tax_rates (id, name, cgst_basis_points, sgst_basis_points, igst_basis_points)
    VALUES (1, 'GST 5%', 250, 250, 500)
  `).run();

  const addUser = db.prepare('SELECT id FROM users WHERE username = ?');
  const salesmanA = addUser.get('salesman-a') as { id: number };
  const salesmanB = addUser.get('salesman-b') as { id: number };
  db.prepare('INSERT OR IGNORE INTO salesmen (code, name, user_id) VALUES (?, ?, ?)').run('SALES-A', 'Salesman A', salesmanA.id);
  db.prepare('INSERT OR IGNORE INTO salesmen (code, name, user_id) VALUES (?, ?, ?)').run('SALES-B', 'Salesman B', salesmanB.id);

  db.prepare(`
    INSERT OR IGNORE INTO customers (code, name, customer_type, address, state, credit_limit_paise)
    VALUES ('RETAILER-A', 'Retailer A', 'RETAILER', 'Dummy address, Tamil Nadu', 'Tamil Nadu', 5000000)
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO customers (code, name, customer_type, address, state, credit_limit_paise)
    VALUES ('DISTRIBUTOR-B', 'Distributor B', 'DISTRIBUTOR', 'Dummy address, Karnataka', 'Karnataka', 10000000)
  `).run();
  db.prepare(`
    INSERT OR IGNORE INTO suppliers (code, name, state, address)
    VALUES ('SUP-FLOUR', 'Sample Flour Supplier', 'Tamil Nadu', 'Dummy supplier address')
  `).run();

  const itemRows = [
    ['FLOUR', 'Flour', 'RAW_MATERIAL', 'g', 'kg', 100000, 4200000, 4200],
    ['OIL', 'Cooking oil', 'RAW_MATERIAL', 'ml', 'l', 30000, 14000000, 14000],
    ['SPICE', 'Salt and spice mix', 'RAW_MATERIAL', 'g', 'kg', 5000, 20000000, 20000],
    ['POUCH', '200 g pouch', 'PACKAGING', 'piece', 'piece', 500, 250000000, 250],
    ['CARTON', 'Carton holding 20 packets', 'PACKAGING', 'carton', 'carton', 30, 1500000000, 1500],
  ] as const;
  const insertItem = db.prepare(`
    INSERT OR IGNORE INTO items (
      code, name, item_type, base_unit_code, purchase_unit_code, opening_stock,
      weighted_average_cost_paise, weighted_average_cost_micro_paise
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const [code, name, type, base, purchase, opening, microRate, legacyRate] of itemRows) {
    insertItem.run(code, name, type, base, purchase, opening, legacyRate, microRate);
  }

  db.prepare(`
    INSERT OR IGNORE INTO products (
      code, name, pack_size, hsn_code, tax_rate_id, selling_price_paise, base_unit_code, opening_stock
    ) VALUES ('MUR-200', 'Murukku 200 g', '200 g', '19059030', 1, 5000, 'packet', 50)
  `).run();

  db.prepare(`
    INSERT OR IGNORE INTO price_lists (id, name, effective_from, active)
    VALUES (1, 'Standard price list', date('now'), 1)
  `).run();
  const productId = findId('products', 'MUR-200');
  db.prepare(`
    INSERT OR IGNORE INTO price_list_lines (price_list_id, product_id, rate_paise)
    VALUES (1, ?, 5000)
  `).run(productId);

  const bomExists = db.prepare('SELECT id FROM boms WHERE product_id = ? AND active = 1').get(productId) as { id: number } | undefined;
  let bomId = bomExists?.id;
  if (!bomId) {
    const result = db.prepare(`
      INSERT INTO boms (product_id, name, batch_size, expected_output, tolerance_basis_points)
      VALUES (?, 'Murukku standard batch', 1, 200, 300)
    `).run(productId);
    bomId = Number(result.lastInsertRowid);
  }

  const bomLines = [
    ['FLOUR', 40000, 'g'],
    ['OIL', 10000, 'ml'],
    ['SPICE', 1200, 'g'],
    ['POUCH', 200, 'piece'],
    ['CARTON', 10, 'carton'],
  ] as const;
  const addBomLine = db.prepare(`
    INSERT OR IGNORE INTO bom_lines (bom_id, item_id, standard_quantity, unit_code)
    VALUES (?, ?, ?, ?)
  `);
  for (const [code, quantity, unit] of bomLines) addBomLine.run(bomId, findId('items', code), quantity, unit);

  for (const [code] of itemRows) {
    const itemId = findId('items', code);
    const hasOpening = db.prepare(`
      SELECT 1 FROM stock_ledger WHERE item_id = ? AND movement_type = 'OPENING_STOCK'
    `).get(itemId);
    if (!hasOpening) {
      const item = db.prepare('SELECT opening_stock, base_unit_code FROM items WHERE id = ?').get(itemId) as
        { opening_stock: number; base_unit_code: string };
      postStockMovement({
        itemId, type: 'OPENING_STOCK', quantity: item.opening_stock, unitCode: item.base_unit_code,
        direction: 'IN', sourceType: 'ITEM', sourceId: itemId, userId: admin.id, remarks: 'Seeded benchmark opening stock',
      });
    }
  }

  const hasProductOpening = db.prepare(`
    SELECT 1 FROM stock_ledger WHERE product_id = ? AND movement_type = 'OPENING_STOCK'
  `).get(productId);
  if (!hasProductOpening) {
    postStockMovement({
      productId, type: 'OPENING_STOCK', quantity: 50, unitCode: 'packet',
      direction: 'IN', sourceType: 'PRODUCT', sourceId: productId, userId: admin.id,
      remarks: 'Seeded benchmark opening stock',
    });
  }

  db.exec('COMMIT');
  console.log('Benchmark master data and opening stock seeded');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}
