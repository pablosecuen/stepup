import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isValidEmailCode } from '../recovery-flow.ts';

test('accepts the eight-digit code configured in production and legacy six-digit codes', () => {
  for (const code of ['12345678', '00001234', '123456', ' 12345678 ']) assert.equal(isValidEmailCode(code), true, code);
});
test('rejects truncated, extra, nonnumeric and empty confirmation codes', () => {
  for (const code of ['', '12345', '1234567', '123456789', '1234abcd', '1234 678', null, undefined]) assert.equal(isValidEmailCode(code), false);
});
