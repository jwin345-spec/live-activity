/**
 * A channel is the unit of subscription. Every activity event belongs to exactly two
 * channels: its creator's channel and its drop's channel. Sequence numbers are scoped to a
 * channel, so a client watching `drop:x` never sees a gap caused by activity on `drop:y`.
 */
export type ChannelKind = 'creator' | 'drop';
export type ChannelId = `${ChannelKind}:${string}`;

/** Slug rules for creator and drop ids: lowercase, digits and dashes, 1 to 64 chars. */
export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const CHANNEL_PATTERN = /^(creator|drop):([a-z0-9][a-z0-9-]{0,63})$/;

export function isChannelId(value: string): value is ChannelId {
  return CHANNEL_PATTERN.test(value);
}

export function parseChannel(channel: ChannelId): { kind: ChannelKind; id: string } {
  const match = CHANNEL_PATTERN.exec(channel);
  if (!match) throw new Error(`invalid channel id: ${channel}`);
  return { kind: match[1] as ChannelKind, id: match[2] as string };
}

export function creatorChannel(creatorId: string): ChannelId {
  return `creator:${creatorId}`;
}

export function dropChannel(dropId: string): ChannelId {
  return `drop:${dropId}`;
}

/** The channels an event fans out to, in a stable order. */
export function channelsForEvent(event: { creatorId: string; dropId: string }): ChannelId[] {
  return [creatorChannel(event.creatorId), dropChannel(event.dropId)];
}
