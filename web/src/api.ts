export const API_URL = (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/$/, '') ?? 'http://localhost:8080';
export const WS_URL = API_URL.replace(/^http/, 'ws') + '/ws';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

export function getToken() {
  return localStorage.getItem('bs_token');
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(API_URL + path, {
    method: opts.method ?? (opts.body ? 'POST' : 'GET'),
    headers: {
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? data.reason ?? 'error', data.message ?? data.reason ?? `Request failed (${res.status})`);
  return data as T;
}

// ---- wire types (mirror server) ----
export interface Lot {
  id: number;
  auctionId: number;
  lotOrder: number;
  playerName: string;
  role: string | null;
  basePrice: number;
  currentPrice: number;
  leadingTeamId: number | null;
  status: 'pending' | 'open' | 'sold' | 'unsold';
  opensAt: number | null;
  endsAt: number | null;
  soldPrice: number | null;
  version: number;
}
export interface Team {
  id: number;
  name: string;
  ownerId: number;
  ownerName: string;
  purseRemaining: number;
}
export interface Bid {
  lotId: number;
  teamId: number;
  amount: number;
  version: number;
  at: number;
  idempotencyKey: string;
}
export interface Auction {
  id: number;
  title: string;
  status: 'scheduled' | 'live' | 'ended';
  minIncrement: number;
  purse: number;
  lotDurationSecs: number;
  bidExtensionSecs: number;
  maxTeams: number;
  createdBy: number;
  creatorName: string;
}
export interface Snapshot {
  serverTime: number;
  auction: Auction;
  teams: Team[];
  lots: Lot[];
  recentBids: Bid[];
  online: { id: number; name: string }[];
  myTeamId: number | null;
  engine: string;
}
