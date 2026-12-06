import { pub, keys } from '../redis.js';
import { metrics } from './metrics.js';

/**
 * Every message fanned out to an auction room. Published once to Redis pub/sub,
 * delivered by every gateway to its own local sockets in that room.
 * `targetTeamId` restricts delivery to the sockets of one team (e.g. "you were outbid").
 */
export type RoomEvent = { type: string; auctionId: number; ts: number; targetTeamId?: number } & Record<string, unknown>;

export async function publish(auctionId: number, ev: { type: string; targetTeamId?: number } & Record<string, unknown>) {
  const msg = { ...ev, auctionId, ts: Date.now() };
  metrics.eventsPublished.inc({ type: ev.type });
  await pub.publish(keys.events(auctionId), JSON.stringify(msg));
}
