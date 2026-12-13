// lib/auth.tsx
"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useState, ReactNode } from "react";
import { SESSION_EXPIRED_EVENT } from "@/lib/api/rpc-client";

interface AuthUser {
  id: string;
  email: string;
  name: string | null;
  role: 'admin' | 'member';
  created_at: string;
}

interface AuthContextType {
  user: AuthUser | null;
  loading: boolean;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, name: string) => Promise<{ requireEmailVerification: boolean }>;
  verifyEmail: (email: string, otp: string) => Promise<void>;
  resendVerificationEmail: (email: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | null>(null);

// 上次确认过的登录用户（只存展示字段，不含任何凭据）。冷启动先用它渲染，
// /api/auth/session 在后台校验：服务端说没有会话就清掉并回登录页；
// 只是网络失败则保留，离线打开 PWA 也能看到外壳而不是被踢回登录页。
const USER_CACHE_KEY = 'worldcredit_session_user';

function readCachedUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(USER_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthUser> | null;
    return parsed && typeof parsed.id === 'string' && typeof parsed.email === 'string'
      ? (parsed as AuthUser)
      : null;
  } catch {
    return null;
  }
}

/** 后台校验回来的用户与缓存一致时沿用旧对象，避免依赖 [user] 的副作用重复执行。 */
function sameUser(a: AuthUser | null, b: AuthUser | null): boolean {
  return !!a && !!b && a.id === b.id && a.email === b.email && a.name === b.name && a.role === b.role && a.created_at === b.created_at;
}

function writeCachedUser(user: AuthUser | null) {
  try {
    if (user) localStorage.setItem(USER_CACHE_KEY, JSON.stringify(user));
    else localStorage.removeItem(USER_CACHE_KEY);
  } catch {
    // 隐私模式或配额满：缓存只是提速手段，失败不影响登录态
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const cached = readCachedUser();
    if (cached) {
      setUser(cached);
      setLoading(false);
    }
    const checkUser = async () => {
      try {
        const res = await fetch('/api/auth/session');
        const data = await res.json();
        if (cancelled) return;
        if (data?.user) {
          setUser(prev => (sameUser(prev, data.user) ? prev : data.user));
          writeCachedUser(data.user);
        } else if (res.ok) {
          setUser(null);
          writeCachedUser(null);
        }
      } catch (err) {
        console.error("Auth check failed:", err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    checkUser();
    return () => {
      cancelled = true;
    };
  }, []);

  // 任一 RPC 收到 401：会话已失效，清理后由路由守卫带回登录页
  useEffect(() => {
    const onExpired = () => {
      setUser(null);
      writeCachedUser(null);
    };
    window.addEventListener(SESSION_EXPIRED_EVENT, onExpired);
    return () => window.removeEventListener(SESSION_EXPIRED_EVENT, onExpired);
  }, []);

  const signIn = useCallback(async (email: string, password: string) => {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '登录失败');
    if (data?.user) {
      setUser(data.user);
      writeCachedUser(data.user);
    }
  }, []);

  const signUp = useCallback(async (email: string, password: string, name: string) => {
    const res = await fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '注册失败');
    if (data?.user) {
      setUser(data.user);
      writeCachedUser(data.user);
    }
    return { requireEmailVerification: false };
  }, []);

  const signOut = useCallback(async () => {
    writeCachedUser(null);
    await fetch('/api/auth/logout', { method: 'POST' });
    setUser(null);
  }, []);

  const verifyEmail = useCallback(async (_email: string, _otp: string) => {
    throw new Error('邮箱验证暂不支持，请直接登录');
  }, []);

  const resendVerificationEmail = useCallback(async (_email: string) => {
    throw new Error('邮箱验证暂不支持');
  }, []);

  const signInWithGoogle = useCallback(async () => {
    window.location.href = '/api/auth/google/start';
  }, []);

  const value = useMemo(
    () => ({ user, loading, signIn, signUp, verifyEmail, resendVerificationEmail, signInWithGoogle, signOut }),
    [user, loading, signIn, signUp, verifyEmail, resendVerificationEmail, signInWithGoogle, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
};
