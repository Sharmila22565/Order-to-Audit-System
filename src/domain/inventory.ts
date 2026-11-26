import { db } from '../db/database';

type Movement = {
  itemId?: number;
  productId?: number;
  type: string;
  quantity: number;
  unitCode: string;
  direction: 'IN' | 'OUT';
  sourceType: string;
  sourceId: number;
  userId: number;
  remarks?: string;
};

const conversionToCanonical: Record<string, { dimension: string; multiplier: number }> = {
  g: { dimension: 'MASS', multiplier: 1 },
  kg: { dimension: 'MASS', multiplier: 1000 },
  ml: { dimension: 'VOLUME', multiplier: 1 },
  l: { dimension: 'VOLUME', multiplier: 1000 },
  piece: { dimension: 'COUNT', multiplier: 1 },
  packet: { dimension: 'COUNT', multiplier: 1 },
  carton: { dimension: 'COUNT', multiplier: 20 },
};

export function toBaseQuantity(quantity: number, unitCode: string, baseUnitCode: string): number {
  if (!Number.isFinite(quantity) || quantity <= 0) throw new Error('Quantity must be greater than zero');
  const source = conversionToCanonical[unitCode];
  const target = conversionToCanonical[baseUnitCode];
  if (!source || !target || source.dimension !== target.dimension) {
    throw new Error(`Unsupported unit conversion: ${unitCode} to ${baseUnitCode}`);
  }
  const baseQuantity = quantity * source.multiplier / target.multiplier;
  if (!Number.isSafeInteger(baseQuantity)) {
    throw new Error(`Quantity cannot be represented as a whole ${baseUnitCode}`);
  }
  return baseQuantity;
}

export function stockBalance(itemId?: number, productId?: number): number {
  if ((itemId === undefined) === (productId === undefined)) {
    throw new Error('Specify exactly one stock item or finished product');
  }
  const column = itemId === undefined ? 'product_id' : 'item_id';
  const id = itemId ?? productId;
  if (id === undefined) throw new Error('Stock item was not specified');
  const row = db.prepare(`
    SELECT COALESCE(SUM(CASE direction WHEN 'IN' THEN quantity ELSE -quantity END), 0) AS balance
    FROM stock_ledger
    WHERE ${column} = ?
  `).get(id) as { balance: number };
  return row.balance;
}

export function postStockMovement(movement: Movement): void {
  const { itemId, productId, quantity, direction } = movement;
  if ((itemId === undefined) === (productId === undefined)) {
    throw new Error('A stock movement must reference exactly one item or product');
  }
  if (!Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new Error('Stock movement quantity must be a positive whole base-unit quantity');
  }

  const current = stockBalance(itemId, productId);
  if (direction === 'OUT' && current < quantity) {
    const shortage = quantity - current;
    throw new Error(`Insufficient stock: available ${current}, required ${quantity}, shortage ${shortage}`);
  }

  db.prepare(`
    INSERT INTO stock_ledger (
      item_id, product_id, movement_type, quantity, unit_code, direction,
      source_document_type, source_document_id, created_by, remarks
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    itemId ?? null,
    productId ?? null,
    movement.type,
    quantity,
    movement.unitCode,
    direction,
    movement.sourceType,
    movement.sourceId,
    movement.userId,
    movement.remarks ?? null,
  );
  const delta = direction === 'IN' ? quantity : -quantity;
  if (itemId !== undefined) {
    db.prepare(`
      INSERT INTO stock_balances (item_id, balance) VALUES (?, ?)
      ON CONFLICT(item_id) WHERE item_id IS NOT NULL
      DO UPDATE SET balance = stock_balances.balance + excluded.balance, updated_at = datetime('now')
    `).run(itemId, delta);
  } else if (productId !== undefined) {
    db.prepare(`
      INSERT INTO stock_balances (product_id, balance) VALUES (?, ?)
      ON CONFLICT(product_id) WHERE product_id IS NOT NULL
      DO UPDATE SET balance = stock_balances.balance + excluded.balance, updated_at = datetime('now')
    `).run(productId, delta);
  } else {
    throw new Error('Stock product was not specified');
  }
}

export function recordAudit(
  userId: number,
  action: string,
  entityType: string,
  entityId: number,
  oldValue?: unknown,
  newValue?: unknown,
): void {
  db.prepare(`
    INSERT INTO audit_log (user_id, action, entity_type, entity_id, old_value, new_value)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    userId,
    action,
    entityType,
    entityId,
    oldValue === undefined ? null : JSON.stringify(oldValue),
    newValue === undefined ? null : JSON.stringify(newValue),
  );
}

export function roundRatio(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error('Denominator must be positive');
  const sign = numerator < 0n ? -1n : 1n;
  const absolute = numerator < 0n ? -numerator : numerator;
  return sign * ((absolute + denominator / 2n) / denominator);
}

export function varianceBasisPoints(actual: number, planned: number): number {
  if (!Number.isSafeInteger(actual) || !Number.isSafeInteger(planned) || planned <= 0) {
    throw new Error('Variance requires safe integer quantities and a positive plan');
  }
  return Number(roundRatio(BigInt(actual - planned) * 10000n, BigInt(planned)));
}

export function weightedAverageCostMicroPaise(
  oldQuantity: number,
  oldCostMicroPaise: number,
  receivedQuantity: number,
  receivedCostPaise: number,
): number {
  const totalQuantity = oldQuantity + receivedQuantity;
  if (!Number.isSafeInteger(totalQuantity) || totalQuantity <= 0) throw new Error('Weighted average requires positive stock');
  const totalValue = BigInt(oldQuantity) * BigInt(oldCostMicroPaise) + BigInt(receivedCostPaise) * 1000000n;
  return Number(roundRatio(totalValue, BigInt(totalQuantity)));
}

export function costPerUnitPaise(totalCostPaise: number, goodOutput: number): number {
  if (!Number.isSafeInteger(totalCostPaise) || !Number.isSafeInteger(goodOutput) || goodOutput <= 0) {
    throw new Error('Cost per unit requires non-negative integer cost and positive output');
  }
  return Number(roundRatio(BigInt(totalCostPaise), BigInt(goodOutput)));
}
