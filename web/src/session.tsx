import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { api } from './api.ts';
import type { User } from './api.ts';

interface SessionState {
  loading: boolean;
  user: User | null;
  registration: 'open' | 'invite';
  /** Whether this server can send email (share invites, password resets). */
  mail: boolean;
}

interface SessionValue extends SessionState {
  setUser: (user: User | null) => void;
  logout: () => Promise<void>;
}

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ loading: true, user: null, registration: 'open', mail: false });

  useEffect(() => {
    Promise.all([api.get<{ user: User | null }>('/auth/me'), api.get<{ registration: 'open' | 'invite'; mail?: boolean }>('/config')])
      .then(([me, config]) => setState({ loading: false, user: me.user, registration: config.registration, mail: Boolean(config.mail) }))
      .catch(() => setState((current) => ({ ...current, loading: false })));
  }, []);

  const setUser = useCallback((user: User | null) => setState((current) => ({ ...current, user })), []);
  const logout = useCallback(async () => {
    await api.post('/auth/logout');
    setUser(null);
  }, [setUser]);

  return <SessionContext.Provider value={{ ...state, setUser, logout }}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error('useSession must be used inside SessionProvider');
  return value;
}

/** The signed-in user; only call inside <RequireAuth>. */
export function useUser(): User {
  const { user } = useSession();
  if (!user) throw new Error('Not signed in');
  return user;
}

export function RequireAuth({ children }: { children: ReactNode }) {
  const { loading, user } = useSession();
  const location = useLocation();
  if (loading) return <div className="page-loading">Loading…</div>;
  if (!user) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  return <>{children}</>;
}
