import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { WS_URL, getToken, type Bid, type Lot, type Snapshot, type Team } from './api';

export interface Toast {
  id: number;
  kind: 'info' | 'good' | 'bad';
  text: string;
}

interface State {
  snap: Snapshot | null;
  bids: Bid[]; // newest first
}

type Action =
  | { type: 'snapshot'; snap: Snapshot }
  | { type: 'lot'; lot: Lot }
  | { type: 'bid'; bid: Bid }
  | { type: 'teams'; patch: (t: Team[]) => Team[] }
  | { type: 'auction_status'; status: Snapshot['auction']['status'] }
  | { type: 'online'; online: Snapshot['online'] }
  | { type: 'myTeam'; id: number };

function reducer(s: State, a: Action): State {
  if (a.type === 'snapshot') return { snap: a.snap, bids: a.snap.recentBids };
  if (!s.snap) return s;
  switch (a.type) {
    case 'lot': {
      // Version guard: events can arrive out of order across gateways; never go backwards.
      const lots = s.snap.lots.map((l) => (l.id === a.lot.id && a.lot.version >= l.version ? a.lot : l));
      return { ...s, snap: { ...s.snap, lots } };
    }
    case 'bid':
      if (s.bids.some((b) => b.idempotencyKey === a.bid.idempotencyKey)) return s;
      return { ...s, bids: [a.bid, ...s.bids].slice(0, 200) };
    case 'teams':
      return { ...s, snap: { ...s.snap, teams: a.patch(s.snap.teams) } };
    case 'auction_status':
      return { ...s, snap: { ...s.snap, auction: { ...s.snap.auction, status: a.status } } };
    case 'online':
      return { ...s, snap: { ...s.snap, online: a.online } };
    case 'myTeam':
      return { ...s, snap: { ...s.snap, myTeamId: a.id } };
  }
}

type Pending = { resolve: (r: any) => void; msg: any; tries: number; timer: number };

export function useAuctionRoom(auctionId: number) {
  const [state, dispatch] = useReducer(reducer, { snap: null, bids: [] });
  const [conn, setConn] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [rtt, setRtt] = useState<number | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [error, setError] = useState<string | null>(null);
  const offset = useRef(0); // serverTime - clientTime
  const wsRef = useRef<WebSocket | null>(null);
  const pending = useRef(new Map<string, Pending>());
  const teamsRef = useRef<Team[]>([]);
  teamsRef.current = state.snap?.teams ?? [];

  const toast = useCallback((kind: Toast['kind'], text: string) => {
    const id = Math.random();
    setToasts((t) => [...t.slice(-3), { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 4500);
  }, []);

  useEffect(() => {
    let closedByUs = false;
    let retry = 0;
    let pingTimer: number | undefined;
    let reconnectTimer: number | undefined;

    const connect = () => {
      setConn('connecting');
      const ws = new WebSocket(WS_URL);
      wsRef.current = ws;
      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'hello', token: getToken(), auctionId }));
        const ping = () => ws.readyState === 1 && ws.send(JSON.stringify({ type: 'ping', t: Date.now() }));
        ping();
        pingTimer = window.setInterval(ping, 5000);
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        switch (m.type) {
          case 'snapshot':
            retry = 0;
            setConn('open');
            setError(null);
            offset.current = m.serverTime - Date.now();
            dispatch({ type: 'snapshot', snap: m });
            // Re-send any bids still awaiting a result over the new connection (same idempotency key).
            for (const p of pending.current.values()) ws.send(JSON.stringify(p.msg));
            break;
          case 'pong': {
            const now = Date.now();
            const r = now - m.t;
            setRtt(r);
            offset.current = m.serverTime + r / 2 - now;
            break;
          }
          case 'bid':
            dispatch({ type: 'lot', lot: m.lot });
            dispatch({ type: 'bid', bid: m.bid });
            break;
          case 'lot_opened':
            dispatch({ type: 'lot', lot: m.lot });
            dispatch({ type: 'auction_status', status: 'live' });
            break;
          case 'lot_closed': {
            dispatch({ type: 'lot', lot: m.lot });
            const purses: Record<string, number> = m.purses ?? {};
            dispatch({ type: 'teams', patch: (ts) => ts.map((t) => (purses[t.id] != null ? { ...t, purseRemaining: purses[t.id] } : t)) });
            const team = teamsRef.current.find((t) => t.id === m.lot.leadingTeamId);
            toast('info', m.lot.status === 'sold' ? `🔨 ${m.lot.playerName} SOLD to ${team?.name ?? 'a team'}` : `${m.lot.playerName} went unsold`);
            break;
          }
          case 'auction_started':
            dispatch({ type: 'auction_status', status: 'live' });
            break;
          case 'auction_ended':
            dispatch({ type: 'auction_status', status: 'ended' });
            toast('info', '🏁 Auction complete!');
            break;
          case 'team_joined':
            dispatch({ type: 'teams', patch: (ts) => (ts.some((t) => t.id === m.team.id) ? ts : [...ts, m.team]) });
            break;
          case 'presence':
            dispatch({ type: 'online', online: m.online });
            break;
          case 'notify':
            if (m.kind === 'outbid') {
              const by = teamsRef.current.find((t) => t.id === m.byTeamId);
              toast('bad', `You were outbid on ${m.playerName} by ${by?.name ?? 'another team'}`);
            } else if (m.kind === 'won') toast('good', `🎉 You won ${m.playerName}!`);
            break;
          case 'bid_result': {
            const p = pending.current.get(m.idempotencyKey);
            if (p) {
              clearTimeout(p.timer);
              pending.current.delete(m.idempotencyKey);
              p.resolve(m);
            }
            if (m.ok) dispatch({ type: 'lot', lot: m.lot });
            break;
          }
          case 'error':
            if (m.code === 'not_found') setError('Auction not found');
            break;
        }
      };
      ws.onclose = (ev) => {
        clearInterval(pingTimer);
        setConn('closed');
        if (closedByUs) return;
        if (ev.code === 4004) return setError('Auction not found');
        if (ev.code === 4001) return setError('Session expired, please sign in again');
        // Exponential backoff with jitter so a server restart doesn't cause a thundering herd.
        const delay = Math.min(10_000, 500 * 2 ** retry++) * (0.5 + Math.random());
        reconnectTimer = window.setTimeout(connect, delay);
      };
    };
    connect();
    return () => {
      closedByUs = true;
      clearInterval(pingTimer);
      clearTimeout(reconnectTimer);
      wsRef.current?.close();
    };
  }, [auctionId, toast]);

  /** Places a bid; retries with the same idempotency key if no answer, so a retry can never double-bid. */
  const bid = useCallback((lotId: number, amount: number): Promise<any> => {
    const idempotencyKey = crypto.randomUUID();
    const msg = { type: 'bid', lotId, amount, idempotencyKey };
    return new Promise((resolve) => {
      const attempt = (tries: number) => {
        const ws = wsRef.current;
        if (ws?.readyState === 1) ws.send(JSON.stringify(msg));
        const timer = window.setTimeout(() => {
          if (tries >= 3) {
            pending.current.delete(idempotencyKey);
            resolve({ ok: false, reason: 'timeout' });
          } else attempt(tries + 1);
        }, 3000);
        pending.current.set(idempotencyKey, { resolve, msg, tries, timer });
      };
      attempt(1);
    });
  }, []);

  const now = useCallback(() => Date.now() + offset.current, []);
  const setMyTeam = useCallback((id: number) => {
    dispatch({ type: 'myTeam', id });
    wsRef.current?.send(JSON.stringify({ type: 'resync' }));
  }, []);

  return { ...state, conn, rtt, toasts, error, bid, now, setMyTeam, toast };
}
