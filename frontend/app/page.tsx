'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { ApiError, API_BASE_URL, loginUser, registerCustomer } from '@/lib/api';
import type { PublicUser } from '@/lib/types';

export default function HomePage() {
  const router = useRouter();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [user, setUser] = useState<PublicUser | null>(null);
  const [trackOrderId, setTrackOrderId] = useState('');

  useEffect(() => {
    const rawUser = window.localStorage.getItem('tomato_user');
    if (rawUser) {
      try {
        setUser(JSON.parse(rawUser) as PublicUser);
      } catch {
        window.localStorage.removeItem('tomato_user');
      }
    }
  }, []);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const res =
        mode === 'login'
          ? await loginUser({ email, password })
          : await registerCustomer({ name, email, password });

      window.localStorage.setItem('tomato_token', res.token);
      window.localStorage.setItem('tomato_role', res.user.role);
      window.localStorage.setItem('tomato_user', JSON.stringify(res.user));
      setUser(res.user);
      setPassword('');
    } catch (err) {
      if (err instanceof ApiError) {
        setError(`${err.code}: ${err.message}`);
      } else {
        setError('Unexpected error occurred.');
      }
    } finally {
      setLoading(false);
    }
  }

  function handleLogout() {
    window.localStorage.removeItem('tomato_token');
    window.localStorage.removeItem('tomato_role');
    window.localStorage.removeItem('tomato_user');
    setUser(null);
  }

  function handleTrack(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = trackOrderId.trim();
    if (!trimmed) return;
    router.push(`/track/${encodeURIComponent(trimmed)}`);
  }

  return (
    <div className="grid gap-8 md:grid-cols-2">
      <section className="flex flex-col justify-center gap-4">
        <span className="inline-flex w-fit items-center rounded-full border border-rose-500/40 bg-rose-950/40 px-3 py-1 text-xs font-medium text-rose-300">
          PostgreSQL + PostGIS · pg-boss · SSE
        </span>
        <h1 className="text-4xl font-bold tracking-tight text-white">
          Tomato Live
        </h1>
        <p className="text-slate-300">
          Real-time food order dispatch and live rider tracking backend. Use the interactive{' '}
          <Link href="/demo" className="font-medium text-rose-400 underline hover:text-rose-300">
            Demo Console
          </Link>{' '}
          to spin up actors, trigger signed payments, dispatch riders, and watch live SSE ETA
          updates on OpenStreetMap.
        </p>
        <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 text-xs text-slate-400">
          <div className="font-medium text-slate-200">Connected API</div>
          <div className="mt-1 font-mono text-emerald-400">{API_BASE_URL}</div>
        </div>

        <form onSubmit={handleTrack} className="flex gap-2">
          <input
            type="text"
            value={trackOrderId}
            onChange={(e) => setTrackOrderId(e.target.value)}
            placeholder="Paste order UUID to track live..."
            className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-rose-500 focus:outline-none"
          />
          <button
            type="submit"
            className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-medium text-white hover:bg-slate-700"
          >
            Track
          </button>
        </form>
      </section>

      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-6 shadow-xl">
        {user ? (
          <div className="space-y-4">
            <h2 className="text-xl font-semibold text-white">Signed in</h2>
            <div className="rounded-lg border border-slate-800 bg-slate-950 p-4 text-sm">
              <div className="text-slate-400">Name</div>
              <div className="font-medium text-white">{user.name}</div>
              <div className="mt-2 text-slate-400">Email</div>
              <div className="font-mono text-slate-200">{user.email}</div>
              <div className="mt-2 text-slate-400">Role</div>
              <div className="inline-block rounded bg-emerald-500/20 px-2 py-0.5 text-xs font-semibold uppercase text-emerald-300">
                {user.role}
              </div>
            </div>
            <div className="flex gap-3">
              <Link
                href="/demo"
                className="flex-1 rounded-lg bg-rose-600 px-4 py-2 text-center text-sm font-medium text-white hover:bg-rose-500"
              >
                Open Demo Console
              </Link>
              <button
                type="button"
                onClick={handleLogout}
                className="rounded-lg border border-slate-700 px-4 py-2 text-sm text-slate-300 hover:bg-slate-800"
              >
                Sign out
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="mb-5 grid grid-cols-2 rounded-lg bg-slate-950 p-1">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError(null);
                }}
                className={[
                  'rounded-md py-2 text-sm font-medium transition',
                  mode === 'login' ? 'bg-rose-600 text-white' : 'text-slate-400 hover:text-white',
                ].join(' ')}
              >
                Login
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError(null);
                }}
                className={[
                  'rounded-md py-2 text-sm font-medium transition',
                  mode === 'register'
                    ? 'bg-rose-600 text-white'
                    : 'text-slate-400 hover:text-white',
                ].join(' ')}
              >
                Register
              </button>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              {mode === 'register' && (
                <div>
                  <label className="mb-1 block text-xs font-medium text-slate-300">Name</label>
                  <input
                    type="text"
                    required
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-rose-500 focus:outline-none"
                  />
                </div>
              )}

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Email</label>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-rose-500 focus:outline-none"
                />
              </div>

              <div>
                <label className="mb-1 block text-xs font-medium text-slate-300">Password</label>
                <input
                  type="password"
                  required
                  minLength={mode === 'register' ? 8 : 1}
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-rose-500 focus:outline-none"
                />
              </div>

              {error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">
                  {error}
                </div>
              )}

              <button
                type="submit"
                disabled={loading}
                className="w-full rounded-lg bg-rose-600 py-2.5 text-sm font-semibold text-white transition hover:bg-rose-500 disabled:opacity-50"
              >
                {loading ? 'Please wait...' : mode === 'login' ? 'Sign in' : 'Create customer account'}
              </button>
            </form>
          </>
        )}
      </section>
    </div>
  );
}
