import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useParams } from 'react-router-dom';
import { api, type Bid, type Lot, type Snapshot, type Team } from '../api';
import { useAuth } from '../auth';
import { fmt, LAKH } from '../money';
import { useAuctionRoom } from '../useAuctionRoom';

const REASONS: Record<string, string> = {
  too_low: 'Someone bid higher first. Try again at the new price',
  already_leading: "You're already the highest bidder",
  insufficient_purse: 'Not enough purse left for that bid',
  lot_closed: 'Bidding on this player has closed',
  not_open_yet: 'Bidding opens in a moment',
  not_in_auction: 'Join with a team to bid',
  auction_not_live: 'Auction is not live',
  rate_limited: 'Slow down: max 5 bids per second',
  contention: 'Too busy, please retry',
  timeout: 'No response from server. Check your connection',
  invalid: 'Invalid bid',
};

export default function Room() {
  const id = Number(useParams().id);
  const room = useAuctionRoom(id);
  const { snap, bids, conn, rtt, toasts, error } = room;
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick((x) => x + 1), 100);
    return () => clearInterval(t);
  }, []);
  const now = room.now();
  void tick;

  if (error) return <div className="card center">{error}</div>;
  if (!snap) return <div className="card center">Connecting to auction room… {conn === 'closed' && '(server waking up, retrying)'}</div>;

  const teamsById = new Map(snap.teams.map((t) => [t.id, t]));
  const current = snap.lots.find((l) => l.status === 'open') ?? null;
  const myTeam = snap.myTeamId ? teamsById.get(snap.myTeamId) ?? null : null;

  return (
    <div className="room">
      <div className="room-head">
        <div>
          <h1>{snap.auction.title}</h1>
          <div className="muted small">
            Room #{snap.auction.id} · hosted by {snap.auction.creatorName} · min raise {fmt(snap.auction.minIncrement)} · +{snap.auction.bidExtensionSecs}s per bid
          </div>
        </div>
        <div className="row gap">
          <span className={`status ${snap.auction.status}`}>{snap.auction.status}</span>
          <span className={`conn ${conn}`} title="WebSocket connection">
            ● {conn === 'open' ? `live${rtt != null ? ` · ${rtt}ms` : ''}` : conn}
          </span>
        </div>
      </div>

      <div className="room-grid">
        <div className="col-main">
          {snap.auction.status === 'scheduled' && <Waiting snap={snap} onJoined={room.setMyTeam} />}
          {snap.auction.status !== 'scheduled' && !myTeam && snap.auction.status !== 'ended' && <JoinBox snap={snap} onJoined={room.setMyTeam} compact />}
          {current && <Stage lot={current} snap={snap} now={now} teamsById={teamsById} myTeam={myTeam} onBid={room.bid} />}
          {snap.auction.status === 'live' && !current && <div className="card center muted">Next player coming up…</div>}
          {snap.auction.status === 'ended' && <div className="card center"><h2>🏁 Auction complete</h2><p className="muted">Final squads below.</p></div>}
          <Tabs snap={snap} bids={bids} teamsById={teamsById} />
        </div>
        <aside className="col-side">
          <TeamsPanel snap={snap} myTeamId={snap.myTeamId} />
          <OnlinePanel snap={snap} />
        </aside>
      </div>

      <div className="toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind}`}>
            {t.text}
          </div>
        ))}
      </div>
    </div>
  );
}

function Waiting({ snap, onJoined }: { snap: Snapshot; onJoined: (id: number) => void }) {
  const { user } = useAuth();
  const [err, setErr] = useState('');
  const isHost = user?.id === snap.auction.createdBy;
  const link = window.location.href;
  return (
    <div className="card">
      <h2>Waiting room</h2>
      <p className="muted">
        Share this link with team owners: <code className="copy" onClick={() => navigator.clipboard?.writeText(link)}>{link}</code> (click to copy)
      </p>
      <p>
        {snap.teams.length} / {snap.auction.maxTeams} teams joined · {snap.lots.length} players · purse {fmt(snap.auction.purse)} each
      </p>
      {!snap.myTeamId && <JoinBox snap={snap} onJoined={onJoined} />}
      {isHost && (
        <button
          className="btn primary"
          disabled={snap.teams.length < 1}
          onClick={() => api(`/api/auctions/${snap.auction.id}/start`, { method: 'POST', body: {} }).catch((e) => setErr(e.message))}
        >
          ▶ Start auction
        </button>
      )}
      {!isHost && <p className="muted">Waiting for {snap.auction.creatorName} to start…</p>}
      {err && <div className="error">{err}</div>}
    </div>
  );
}

function JoinBox({ snap, onJoined, compact }: { snap: Snapshot; onJoined: (id: number) => void; compact?: boolean }) {
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  async function join(e: FormEvent) {
    e.preventDefault();
    setErr('');
    try {
      const r = await api(`/api/auctions/${snap.auction.id}/join`, { body: { teamName: name } });
      onJoined(r.team.id);
    } catch (e: any) {
      setErr(e.message === 'already_joined' ? 'You already have a team here' : e.message);
    }
  }
  return (
    <form className={compact ? 'card row gap join' : 'row gap join'} onSubmit={join}>
      {compact && <span className="muted">Spectating.</span>}
      <input placeholder="Your team name" value={name} onChange={(e) => setName(e.target.value)} required maxLength={40} />
      <button className="btn">Join with a team</button>
      {err && <span className="error">{err}</span>}
    </form>
  );
}

function Stage({
  lot,
  snap,
  now,
  teamsById,
  myTeam,
  onBid,
}: {
  lot: Lot;
  snap: Snapshot;
  now: number;
  teamsById: Map<number, Team>;
  myTeam: Team | null;
  onBid: (lotId: number, amount: number) => Promise<any>;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [custom, setCustom] = useState('');
  const inc = snap.auction.minIncrement;
  const minNext = lot.leadingTeamId == null ? lot.currentPrice : lot.currentPrice + inc;
  const opensIn = lot.opensAt ? Math.max(0, lot.opensAt - now) : 0;
  const left = lot.endsAt ? Math.max(0, lot.endsAt - now) : 0;
  const total = (snap.auction.lotDurationSecs || 20) * 1000;
  const pct = Math.min(1, left / Math.max(total, left));
  const leader = lot.leadingTeamId ? teamsById.get(lot.leadingTeamId) : null;
  const iLead = myTeam && lot.leadingTeamId === myTeam.id;
  const canBid = !!myTeam && !iLead && opensIn === 0 && left > 0 && minNext <= myTeam.purseRemaining;

  useEffect(() => setMsg(null), [lot.id]);

  async function place(amount: number) {
    setBusy(true);
    setMsg(null);
    const r = await onBid(lot.id, amount);
    setBusy(false);
    setMsg(r.ok ? { ok: true, text: `Bid placed: ${fmt(amount)}` } : { ok: false, text: REASONS[r.reason] ?? r.reason });
  }

  return (
    <div className={`card stage ${left < 5000 && opensIn === 0 ? 'urgent' : ''}`}>
      <div className="stage-top">
        <div>
          <div className="muted small">
            Player {lot.lotOrder} of {snap.lots.length}
            {lot.role && ` · ${lot.role}`}
          </div>
          <h2 className="player">{lot.playerName}</h2>
          <div className="muted">Base price {fmt(lot.basePrice)}</div>
        </div>
        <Countdown pct={opensIn > 0 ? 1 : pct} secs={opensIn > 0 ? opensIn / 1000 : left / 1000} label={opensIn > 0 ? 'opens in' : 'left'} />
      </div>
      <div className="price-row">
        <div>
          <div className="muted small">{leader ? 'Current bid' : 'Opening at'}</div>
          <div key={lot.version} className="price flash">
            {fmt(lot.currentPrice)}
          </div>
        </div>
        <div className="leader">
          <div className="muted small">Leading</div>
          <div className={`leader-name ${iLead ? 'me' : ''}`}>{leader ? leader.name : 'No bids yet'}</div>
        </div>
      </div>
      {myTeam ? (
        <div className="bid-controls">
          <button className="btn primary big" disabled={!canBid || busy} onClick={() => place(minNext)}>
            {iLead ? "You're leading" : `Bid ${fmt(minNext)}`}
          </button>
          <button className="btn" disabled={!canBid || busy || minNext + inc > myTeam.purseRemaining} onClick={() => place(minNext + inc)}>
            +{fmt(inc)} more
          </button>
          <form
            className="row gap"
            onSubmit={(e) => {
              e.preventDefault();
              const v = Math.round(Number(custom) * LAKH);
              if (v > 0) place(v);
            }}
          >
            <input className="sm" type="number" step="any" min={0} placeholder="₹ lakhs" value={custom} onChange={(e) => setCustom(e.target.value)} />
            <button className="btn sm" disabled={!canBid || busy}>
              Bid
            </button>
          </form>
          <span className="muted small">Your purse: {fmt(myTeam.purseRemaining)}</span>
        </div>
      ) : (
        <p className="muted">You're spectating. Join with a team to bid.</p>
      )}
      {msg && <div className={msg.ok ? 'ok-msg' : 'error'}>{msg.text}</div>}
    </div>
  );
}

function Countdown({ pct, secs, label }: { pct: number; secs: number; label: string }) {
  const r = 34;
  const c = 2 * Math.PI * r;
  return (
    <div className="countdown">
      <svg width="88" height="88" viewBox="0 0 88 88">
        <circle cx="44" cy="44" r={r} className="ring-bg" />
        <circle cx="44" cy="44" r={r} className={`ring ${secs < 5 ? 'low' : ''}`} strokeDasharray={c} strokeDashoffset={c * (1 - pct)} />
      </svg>
      <div className="countdown-text">
        <strong>{secs.toFixed(secs < 10 ? 1 : 0)}</strong>
        <span>{label}</span>
      </div>
    </div>
  );
}

function TeamsPanel({ snap, myTeamId }: { snap: Snapshot; myTeamId: number | null }) {
  const onlineIds = new Set(snap.online.map((u) => u.id));
  const squadSize = (id: number) => snap.lots.filter((l) => l.status === 'sold' && l.leadingTeamId === id).length;
  return (
    <div className="card">
      <h3>Teams</h3>
      {snap.teams.length === 0 && <p className="muted small">No teams yet</p>}
      <ul className="teams">
        {snap.teams.map((t) => (
          <li key={t.id} className={t.id === myTeamId ? 'me' : ''}>
            <div className="row between">
              <span>
                <span className={`dot ${onlineIds.has(t.ownerId) ? 'on' : ''}`} /> {t.name}
              </span>
              <strong>{fmt(t.purseRemaining)}</strong>
            </div>
            <div className="bar">
              <div style={{ width: `${(t.purseRemaining / snap.auction.purse) * 100}%` }} />
            </div>
            <div className="muted small">
              {t.ownerName} · {squadSize(t.id)} players
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

function OnlinePanel({ snap }: { snap: Snapshot }) {
  return (
    <div className="card">
      <h3>Online · {snap.online.length}</h3>
      <div className="chips">
        {snap.online.map((u) => (
          <span key={u.id} className="chip">
            {u.name}
          </span>
        ))}
      </div>
    </div>
  );
}

function Tabs({ snap, bids, teamsById }: { snap: Snapshot; bids: Bid[]; teamsById: Map<number, Team> }) {
  const [tab, setTab] = useState<'bids' | 'squads' | 'players' | 'stats'>(snap.auction.status === 'ended' ? 'squads' : 'bids');
  const lotsById = useMemo(() => new Map(snap.lots.map((l) => [l.id, l])), [snap.lots]);
  return (
    <div className="card">
      <div className="tabs">
        {(['bids', 'squads', 'players', 'stats'] as const).map((t) => (
          <button key={t} className={tab === t ? 'active' : ''} onClick={() => setTab(t)}>
            {{ bids: 'Live bids', squads: 'Squads', players: 'Players', stats: 'Analytics' }[t]}
          </button>
        ))}
      </div>
      {tab === 'bids' && (
        <>
          <ul className="feed">
            {bids.length === 0 && <li className="muted">No bids yet</li>}
            {bids.map((b) => (
              <li key={b.idempotencyKey}>
                <span className="time">{new Date(b.at).toLocaleTimeString()}</span>
                <strong>{teamsById.get(b.teamId)?.name ?? `Team ${b.teamId}`}</strong>
                <span className="muted"> bid </span>
                <strong className="gold">{fmt(b.amount)}</strong>
                <span className="muted"> for {lotsById.get(b.lotId)?.playerName}</span>
              </li>
            ))}
          </ul>
          <FullHistory auctionId={snap.auction.id} />
        </>
      )}
      {tab === 'squads' && (
        <div className="squads">
          {snap.teams.map((t) => {
            const squad = snap.lots.filter((l) => l.status === 'sold' && l.leadingTeamId === t.id);
            const spent = squad.reduce((s, l) => s + (l.soldPrice ?? 0), 0);
            return (
              <div key={t.id} className="squad">
                <div className="row between">
                  <strong>{t.name}</strong>
                  <span className="muted small">
                    spent {fmt(spent)} · left {fmt(t.purseRemaining)}
                  </span>
                </div>
                {squad.length === 0 ? (
                  <div className="muted small">No players yet</div>
                ) : (
                  <ul>
                    {squad.map((l) => (
                      <li key={l.id} className="row between">
                        <span>
                          {l.playerName} <span className="muted small">{l.role}</span>
                        </span>
                        <span>{fmt(l.soldPrice)}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
      {tab === 'players' && (
        <table className="players">
          <thead>
            <tr>
              <th>#</th>
              <th>Player</th>
              <th>Base</th>
              <th>Status</th>
              <th>Price</th>
              <th>Team</th>
            </tr>
          </thead>
          <tbody>
            {snap.lots.map((l) => (
              <tr key={l.id} className={l.status}>
                <td>{l.lotOrder}</td>
                <td>
                  {l.playerName} <span className="muted small">{l.role}</span>
                </td>
                <td>{fmt(l.basePrice)}</td>
                <td>
                  <span className={`pill ${l.status}`}>{l.status}</span>
                </td>
                <td>{l.status === 'sold' ? fmt(l.soldPrice) : l.status === 'open' ? fmt(l.currentPrice) : '—'}</td>
                <td>{l.leadingTeamId ? teamsById.get(l.leadingTeamId)?.name : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {tab === 'stats' && <Stats auctionId={snap.auction.id} teamsById={teamsById} />}
    </div>
  );
}

function FullHistory({ auctionId }: { auctionId: number }) {
  const [rows, setRows] = useState<any[] | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (open) api(`/api/auctions/${auctionId}/bids?limit=500`).then((r) => setRows(r.bids));
  }, [open, auctionId]);
  return (
    <details onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className="muted small">Full bid history (from read replica)</summary>
      {rows && (
        <ul className="feed small">
          {rows.map((b) => (
            <li key={b.id}>
              <span className="time">{new Date(b.at).toLocaleTimeString()}</span> {b.teamName} → {fmt(b.amount)} for {b.playerName}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function Stats({ auctionId, teamsById }: { auctionId: number; teamsById: Map<number, Team> }) {
  const [s, setS] = useState<any>(null);
  useEffect(() => {
    const load = () => api(`/api/auctions/${auctionId}/analytics`).then(setS).catch(() => {});
    load();
    const t = setInterval(load, 2000);
    return () => clearInterval(t);
  }, [auctionId]);
  if (!s) return <p className="muted">Loading…</p>;
  const max = Math.max(1, ...s.bidsPerSecond.map((p: any) => p.n));
  return (
    <div className="stats">
      <p className="muted small">Computed by the analytics consumer from the event stream (eventually consistent).</p>
      <div className="kpis">
        <div>
          <span className="muted small">Total bids</span>
          <strong>{s.totalBids}</strong>
        </div>
        <div>
          <span className="muted small">Sold / unsold</span>
          <strong>
            {s.sold} / {s.unsold}
          </strong>
        </div>
        <div>
          <span className="muted small">Total spent</span>
          <strong>{fmt(s.totalSpent)}</strong>
        </div>
      </div>
      <div className="muted small">Bids per second (last 30s)</div>
      <div className="spark">
        {s.bidsPerSecond.map((p: any) => (
          <div key={p.t} title={`${p.n} bids`} style={{ height: `${(p.n / max) * 100}%` }} />
        ))}
      </div>
      <div className="muted small">Top spenders</div>
      <ol>
        {s.topSpenders.map((t: any) => (
          <li key={t.teamId}>
            {teamsById.get(t.teamId)?.name ?? t.teamId}: {fmt(t.spent)}
          </li>
        ))}
      </ol>
    </div>
  );
}
