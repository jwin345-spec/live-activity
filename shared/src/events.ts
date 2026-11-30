import { z } from 'zod';
import { SLUG_PATTERN } from './channels.js';

export const WALLET_PATTERN = /^0x[0-9a-fA-F]{40}$/;
export const MAX_QUANTITY = 10;

const slug = z.string().regex(SLUG_PATTERN);

export const clientRefSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);

export const actionKindSchema = z.enum(['mint', 'claim']);
export type ActionKind = z.infer<typeof actionKindSchema>;

export const failureReasonSchema = z.enum(['sold_out', 'wallet_limit', 'tx_reverted']);
export type FailureReason = z.infer<typeof failureReasonSchema>;

/** What a collector asks for. The server decides what actually happened. */
export const dropActionSchema = z.strictObject({
  kind: actionKindSchema,
  dropId: slug,
  wallet: z.string().regex(WALLET_PATTERN),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
});
export type DropAction = z.infer<typeof dropActionSchema>;

const eventBase = {
  id: z.string().min(1).max(64),
  creatorId: slug,
  dropId: slug,
  wallet: z.string().regex(WALLET_PATTERN),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
  /** Epoch milliseconds, assigned by the server. */
  at: z.number().int().nonnegative(),
  /** Supply left on the drop after this event was applied. */
  remaining: z.number().int().nonnegative(),
  /** Present when the event was caused by a client action; used to reconcile optimistic UI. */
  clientRef: clientRefSchema.optional(),
};

export const successEventSchema = z.strictObject({
  ...eventBase,
  kind: actionKindSchema,
});

export const failureEventSchema = z.strictObject({
  ...eventBase,
  kind: z.literal('failure'),
  attempted: actionKindSchema,
  reason: failureReasonSchema,
});

export const activityEventSchema = z.discriminatedUnion('kind', [
  successEventSchema,
  failureEventSchema,
]);

export type SuccessEvent = z.infer<typeof successEventSchema>;
export type FailureEvent = z.infer<typeof failureEventSchema>;
export type ActivityEvent = z.infer<typeof activityEventSchema>;
export type ActivityKind = ActivityEvent['kind'];
