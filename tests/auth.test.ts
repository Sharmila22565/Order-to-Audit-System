import bcrypt from 'bcryptjs';
import { describe, expect, it } from 'vitest';

describe('authentication password validation', () => {
  it('accepts the seeded password for the supplied hash', () => {
    const hash = bcrypt.hashSync('Admin@123', 12);
    expect(bcrypt.compareSync('Admin@123', hash)).toBe(true);
  });

  it('rejects an incorrect password', () => {
    const hash = bcrypt.hashSync('Admin@123', 12);
    expect(bcrypt.compareSync('wrong-password', hash)).toBe(false);
  });
});
