import { describe, expect, it } from 'vitest';

import { parseFeedbackContact } from '#/utils/feedback-contact';

describe('parseFeedbackContact', () => {
  it.each(['', '   ', '\t\n'])('takes %j as no address given', (raw) => {
    expect(parseFeedbackContact(raw)).toEqual({ ok: true });
  });

  it.each([
    ['me@example.com', 'me@example.com'],
    ['  user+test@example.com  ', 'user+test@example.com'],
    ['First.Last@Mail.Example.co.uk', 'First.Last@Mail.Example.co.uk'],
  ])('accepts %j as %j', (raw, value) => {
    expect(parseFeedbackContact(raw)).toEqual({ ok: true, value });
  });

  it.each([
    'not-an-email',
    '@example.com',
    'me@',
    'me@localhost',
    'me @example.com',
    'a..b@example.com',
    'me@example.com, you@example.com',
    '用户@example.com',
    '😀@example.com',
  ])('refuses %j', (raw) => {
    expect(parseFeedbackContact(raw)).toEqual({ ok: false });
  });

  it('accepts at most 254 characters', () => {
    const addressOf = (length: number): string => `${'a'.repeat(length - '@example.com'.length)}@example.com`;
    expect(parseFeedbackContact(addressOf(254))).toEqual({ ok: true, value: addressOf(254) });
    expect(parseFeedbackContact(addressOf(255))).toEqual({ ok: false });
    expect(parseFeedbackContact(` ${addressOf(254)} `)).toEqual({ ok: true, value: addressOf(254) });
  });
});
