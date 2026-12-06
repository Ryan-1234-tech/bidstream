import { useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { croresToPaise, fmt, lakhsToPaise } from '../money';
import { SAMPLE_PLAYERS } from '../samplePlayers';

interface AuctionRow {
  id: number;
  title: string;
  status: string;
  purse: number;
  creatorName: string;
  teamCount: number;
  lotCount: number;
  mine: boolean;
}

export default function Lobby() {
  const [rows, setRows] = useState<AuctionRow[] | null>(null);
  const [err, setErr] = useState('');
  const [joinId, setJoinId] = useState('');
  const nav = useNavigate();

  useEffect(() => {
    api<{ auctions: AuctionRow[] }>('/api/auctions')
      .then((r) => setRows(r.auctions))
      .catch((e) => setErr(e.message));
  }, []);

  return (
    <div className="lobby">
      <div className="lobby-main">
        <section className="card">
          <div className="row between">
            <h2>Auction rooms</h2>
            <form
              className="row gap"
              onSubmit={(e) => {
                e.preventDefault();
                const id = joinId.trim().match(/(\d+)\/?$/)?.[1];
                if (id) nav(`/a/${id}`);
              }}
            >
              <input className="sm" placeholder="Room ID or link" value={joinId} onChange={(e) => setJoinId(e.target.value)} />
              <button className="btn sm">Go</button>
            </form>
          </div>
          {err && <div className="error">{err}</div>}
          {!rows && !err && <p className="muted">Loading… (the free-tier server may take ~50s to wake up)</p>}
          {rows?.length === 0 && <p className="muted">No rooms yet. Create the first one →</p>}
          <ul className="auction-list">
            {rows?.map((a) => (
              <li key={a.id}>
                <Link to={`/a/${a.id}`}>
                  <div>
                    <strong>{a.title}</strong>
                    {a.mine && <span className="tag">mine</span>}
                    <div className="muted small">
                      #{a.id} · by {a.creatorName} · {a.teamCount} teams · {a.lotCount} players · purse {fmt(a.purse)}
                    </div>
                  </div>
                  <span className={`status ${a.status}`}>{a.status}</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <CreateAuction />
    </div>
  );
}

function CreateAuction() {
  const [title, setTitle] = useState('Mega Auction 2026');
  const [purseCr, setPurseCr] = useState(100);
  const [incL, setIncL] = useState(20);
  const [dur, setDur] = useState(20);
  const [ext, setExt] = useState(10);
  const [maxTeams, setMaxTeams] = useState(10);
  const [teamName, setTeamName] = useState('');
  const [players, setPlayers] = useState(SAMPLE_PLAYERS);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const nav = useNavigate();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr('');
    const parsed = players
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const parts = l.split(',').map((s) => s.trim());
        const base = Number(parts[parts.length - 1]);
        const name = parts[0];
        const role = parts.length >= 3 ? parts[1] : undefined;
        if (!name || !Number.isFinite(base) || base <= 0) throw new Error(`Can't parse "${l}". Use: Name, Role, BasePriceInLakhs`);
        return { name, role, basePrice: lakhsToPaise(base) };
      });
    setBusy(true);
    try {
      const r = await api<{ id: number }>('/api/auctions', {
        body: {
          title,
          purse: croresToPaise(purseCr),
          minIncrement: lakhsToPaise(incL),
          lotDurationSecs: dur,
          bidExtensionSecs: ext,
          maxTeams,
          teamName: teamName.trim() || undefined,
          players: parsed,
        },
      });
      nav(`/a/${r.id}`);
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card create" onSubmit={(e) => submit(e).catch((x) => setErr(x.message))}>
      <h2>Create an auction</h2>
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={100} />
      </label>
      <div className="grid2">
        <label>
          Purse per team (₹ Cr)
          <input type="number" min={1} step="any" value={purseCr} onChange={(e) => setPurseCr(+e.target.value)} required />
        </label>
        <label>
          Min increment (₹ L)
          <input type="number" min={0.05} step="any" value={incL} onChange={(e) => setIncL(+e.target.value)} required />
        </label>
        <label>
          Time per player (s)
          <input type="number" min={5} max={600} value={dur} onChange={(e) => setDur(+e.target.value)} required />
        </label>
        <label>
          Extend on bid (s)
          <input type="number" min={1} max={120} value={ext} onChange={(e) => setExt(+e.target.value)} required />
        </label>
        <label>
          Max teams
          <input type="number" min={2} max={50} value={maxTeams} onChange={(e) => setMaxTeams(+e.target.value)} required />
        </label>
        <label>
          Your team (optional)
          <input value={teamName} onChange={(e) => setTeamName(e.target.value)} maxLength={40} placeholder="e.g. Mumbai Mavericks" />
        </label>
      </div>
      <label>
        Players <span className="muted small">(one per line: Name, Role, Base price in lakhs)</span>
        <textarea rows={8} value={players} onChange={(e) => setPlayers(e.target.value)} />
      </label>
      {err && <div className="error">{err}</div>}
      <button className="btn primary" disabled={busy}>
        {busy ? 'Creating…' : 'Create room'}
      </button>
    </form>
  );
}
