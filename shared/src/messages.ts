import { z } from 'zod';
import { isChannelId, type ChannelId } from './channels.js';
import { activityEventSchema, clientRefSchema, dropActionSchema } from './events.js';
import { channelStateSchema } from './state.js';

/** Bump when a change to the wire format is not backwards compatible. */
export const PROTOCOL_VERSION = 1;

export const channelIdSchema = z
  .string()
  .refine(isChannelId, { message: 'expected "creator:<slug>" or "drop:<slug>"' })
  .transform((value) => value as ChannelId);

const seqSchema = z.number().int().nonnegative();

// ---------------------------------------------------------------- client -> server

export const clientMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('subscribe'), channel: channelIdSchema }),
  z.strictObject({ type: z.literal('unsubscribe'), channel: channelIdSchema }),
  /** Ask for a fresh snapshot, e.g. after detecting a sequence gap. */
  z.strictObject({
    type: z.literal('resync'),
    channel: channelIdSchema,
    lastSeq: seqSchema.optional(),
  }),
  /** A collector action. `clientRef` makes it idempotent and lets the UI reconcile it. */
  z.strictObject({
    type: z.literal('action'),
    clientRef: clientRefSchema,
    action: dropActionSchema,
  }),
]);

export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---------------------------------------------------------------- server -> client

export const errorCodeSchema = z.enum([
  'bad_json',
  'invalid_message',
  'not_subscribed',
  'too_many_subscriptions',
]);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

export const rejectCodeSchema = z.enum(['unknown_drop']);
export type RejectCode = z.infer<typeof rejectCodeSchema>;

export const serverMessageSchema = z.discriminatedUnion('type', [
  /** Sent once per connection, before anything else. */
  z.strictObject({
    type: z.literal('hello'),
    protocol: z.literal(PROTOCOL_VERSION),
    heartbeatMs: z.number().int().positive(),
  }),
  /** Full channel state as of `seq`. The next delta for this channel will carry `seq + 1`. */
  z.strictObject({
    type: z.literal('snapshot'),
    channel: channelIdSchema,
    seq: seqSchema,
    state: channelStateSchema,
  }),
  /** One event. `seq` increases by exactly one per event on a channel. */
  z.strictObject({
    type: z.literal('delta'),
    channel: channelIdSchema,
    seq: z.number().int().positive(),
    event: activityEventSchema,
  }),
  z.strictObject({ type: z.literal('unsubscribed'), channel: channelIdSchema }),
  /** The action was processed. `duplicate` means this clientRef had already been seen. */
  z.strictObject({
    type: z.literal('ack'),
    clientRef: clientRefSchema,
    eventId: z.string(),
    duplicate: z.boolean(),
  }),
  /** The action was refused before producing any event. */
  z.strictObject({
    type: z.literal('rejected'),
    clientRef: clientRefSchema,
    code: rejectCodeSchema,
    message: z.string(),
  }),
  z.strictObject({ type: z.literal('error'), code: errorCodeSchema, message: z.string() }),
  /** Application-level liveness signal; browsers cannot observe protocol-level pings. */
  z.strictObject({ type: z.literal('heartbeat'), at: z.number().int() }),
]);

export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type ServerMessageOf<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function summarize(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

function parseWith<T>(schema: z.ZodType<T>, raw: string): ParseResult<T> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'bad_json' };
  }
  const result = schema.safeParse(json);
  return result.success
    ? { ok: true, value: result.data }
    : { ok: false, error: summarize(result.error) };
}

export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  return parseWith(clientMessageSchema, raw);
}

export function parseServerMessage(raw: string): ParseResult<ServerMessage> {
  return parseWith(serverMessageSchema, raw);
}
