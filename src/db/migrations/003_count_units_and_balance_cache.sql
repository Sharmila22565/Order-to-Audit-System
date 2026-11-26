UPDATE units SET dimension = 'COUNT', canonical_code = 'packet', base_multiplier = 1
WHERE code IN ('piece', 'packet');

UPDATE units SET dimension = 'COUNT', canonical_code = 'packet', base_multiplier = 20
WHERE code = 'carton';

INSERT INTO stock_balances (item_id, balance)
SELECT item_id, SUM(CASE direction WHEN 'IN' THEN quantity ELSE -quantity END)
FROM stock_ledger
WHERE item_id IS NOT NULL
GROUP BY item_id
ON CONFLICT(item_id) WHERE item_id IS NOT NULL
DO UPDATE SET balance = excluded.balance, updated_at = datetime('now');

INSERT INTO stock_balances (product_id, balance)
SELECT product_id, SUM(CASE direction WHEN 'IN' THEN quantity ELSE -quantity END)
FROM stock_ledger
WHERE product_id IS NOT NULL
GROUP BY product_id
ON CONFLICT(product_id) WHERE product_id IS NOT NULL
DO UPDATE SET balance = excluded.balance, updated_at = datetime('now');
