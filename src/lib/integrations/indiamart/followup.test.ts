import { describe, expect, it } from 'vitest';
import { resolveIndiamartVariables } from './followup';

const lead = { sender_name: ' Asha   Rao ', sender_company: 'Rao\nTraders', product_name: 'Steel pipe', sender_city: null };
describe('resolveIndiamartVariables', () => {
  it('gives the values in the order of the template, on one line and cut to length', () => {
    expect(resolveIndiamartVariables({ 2: 'product', 1: 'first_name', 3: 'company' }, lead)).toEqual(['Asha', 'Steel pipe', 'Rao Traders']);
    expect(resolveIndiamartVariables({ 1: 'sender_name' }, lead)).toEqual(['Asha Rao']);
    expect(resolveIndiamartVariables({ 1: 'product' }, { ...lead, product_name: 'x'.repeat(1500) })![0]).toHaveLength(1000);
    expect(resolveIndiamartVariables({}, lead)).toEqual([]);
  });
  it('gives nothing when a value is empty, a number is skipped or the field is not one of ours', () => {
    expect(resolveIndiamartVariables({ 1: 'city' }, lead)).toBeNull();
    expect(resolveIndiamartVariables({ 1: 'first_name' }, { ...lead, sender_name: null })).toBeNull();
    expect(resolveIndiamartVariables({ 2: 'product' }, lead)).toBeNull();
    expect(resolveIndiamartVariables({ 1: 'sender_phone' }, lead)).toBeNull();
    expect(resolveIndiamartVariables('x', lead)).toBeNull();
  });
});
