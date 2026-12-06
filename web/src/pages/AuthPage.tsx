import { useState, type FormEvent } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api';
import { useAuth } from '../auth';

export default function AuthPage() {
  const [mode, setMode] = useState<'login' | 'register'>('register');
  const [email, setEmail] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const { signIn } = useAuth();
  const nav = useNavigate();
  const loc = useLocation() as { state?: { from?: string } };

  async function submit(e: FormEvent) {
    e.preventDefault();
    setErr('');
    setBusy(true);
    try {
      const r = await api(`/api/auth/${mode}`, { body: mode === 'register' ? { email, name, password } : { email, password } });
      signIn(r.token, r.user);
      nav(loc.state?.from ?? '/', { replace: true });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="auth-wrap">
      <section className="hero">
        <h1>
          Run a live player auction.
          <br />
          <span className="gold">Every bid, everywhere, instantly.</span>
        </h1>
        <p className="muted">
          Create an auction room, invite team owners with a fixed purse, and bid on players one by one. The countdown extends on every bid so nobody gets
          sniped, and the server guarantees no player is sold twice and no team overspends.
        </p>
        <ul className="feature-list">
          <li>⚡ Live price, leader, timer, purses and presence over WebSockets</li>
          <li>🛡️ Atomic bid arbitration + idempotent retries</li>
          <li>📜 Full bid history and squad sheets</li>
        </ul>
      </section>
      <form className="card auth-card" onSubmit={submit}>
        <div className="tabs">
          <button type="button" className={mode === 'register' ? 'active' : ''} onClick={() => setMode('register')}>
            Create account
          </button>
          <button type="button" className={mode === 'login' ? 'active' : ''} onClick={() => setMode('login')}>
            Sign in
          </button>
        </div>
        {mode === 'register' && (
          <label>
            Name
            <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} placeholder="Your name" />
          </label>
        )}
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required placeholder="you@example.com" />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required minLength={6} placeholder="At least 6 characters" />
        </label>
        {err && <div className="error">{err}</div>}
        <button className="btn primary" disabled={busy}>
          {busy ? 'Please wait…' : mode === 'register' ? 'Create account' : 'Sign in'}
        </button>
        <p className="muted small">Tip: open a second browser (or incognito window) with another account to bid against yourself.</p>
      </form>
    </div>
  );
}
