import { z } from 'zod';

const MAX_LENGTH = 254;
const addressSchema = z.email().max(MAX_LENGTH);

export type FeedbackContactParseResult =
  | { readonly ok: true; readonly value?: string }
  | { readonly ok: false };

export function parseFeedbackContact(raw: string): FeedbackContactParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: true };
  const parsed = addressSchema.safeParse(trimmed);
  return parsed.success ? { ok: true, value: parsed.data } : { ok: false };
}
