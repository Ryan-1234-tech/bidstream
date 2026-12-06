export interface LotView {
  id: number;
  auctionId: number;
  lotOrder: number;
  playerName: string;
  role: string | null;
  basePrice: number;
  currentPrice: number;
  leadingTeamId: number | null;
  status: 'pending' | 'open' | 'sold' | 'unsold';
  opensAt: number | null; // epoch ms
  endsAt: number | null; // epoch ms
  soldPrice: number | null;
  version: number;
}

export interface BidView {
  lotId: number;
  teamId: number;
  amount: number;
  version: number;
  at: number; // epoch ms
  idempotencyKey: string;
}

export type RejectReason =
  | 'invalid'
  | 'not_found'
  | 'not_in_auction'
  | 'auction_not_live'
  | 'lot_closed'
  | 'not_open_yet'
  | 'already_leading'
  | 'too_low'
  | 'insufficient_purse'
  | 'rate_limited'
  | 'contention';

export type BidResult =
  | {
      ok: true;
      duplicate: boolean;
      auctionId: number;
      bid: BidView;
      /** Lot state after this bid. For duplicates: current state. */
      lot: LotView;
      prevLeaderTeamId: number | null;
    }
  | { ok: false; reason: RejectReason; minNext?: number; auctionId?: number };

export interface BidInput {
  lotId: number;
  userId: number;
  amount: number;
  idempotencyKey: string;
}

export interface BidEngine {
  name: string;
  place(input: BidInput): Promise<BidResult>;
  /** Freshest view of an open lot (from Redis when available). */
  liveLot(lotId: number): Promise<LotView | null>;
  /** Called after a lot opens (prime caches / arbiter state). */
  onLotOpened(lot: LotView): Promise<void>;
  /** Called after a lot closes; purses are the new values for changed teams. */
  onLotClosed(lot: LotView, purses: Record<number, number>): Promise<void>;
  /**
   * Redis engine only: atomically stop accepting bids for this lot and return the final state,
   * or 'extended' if the arbiter's timer is later than the database's.
   */
  finalize?(lotId: number): Promise<{ kind: 'final'; price: number; leader: number | null; version: number } | { kind: 'extended'; endsAt: number } | null>;
  start?(): void;
  stop?(): Promise<void>;
}
