import { createContext, useContext, useState, type ReactNode } from 'react';

export interface User {
  id: number;
  name: string;
  email: string;
}

interface AuthCtx {
  user: User | null;
  signIn: (token: string, user: User) => void;
  signOut: () => void;
}

const Ctx = createContext<AuthCtx>(null!);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(() => {
    const raw = localStorage.getItem('bs_user');
    return raw && localStorage.getItem('bs_token') ? JSON.parse(raw) : null;
  });
  const signIn = (token: string, u: User) => {
    localStorage.setItem('bs_token', token);
    localStorage.setItem('bs_user', JSON.stringify(u));
    setUser(u);
  };
  const signOut = () => {
    localStorage.removeItem('bs_token');
    localStorage.removeItem('bs_user');
    setUser(null);
  };
  return <Ctx.Provider value={{ user, signIn, signOut }}>{children}</Ctx.Provider>;
}

export const useAuth = () => useContext(Ctx);
