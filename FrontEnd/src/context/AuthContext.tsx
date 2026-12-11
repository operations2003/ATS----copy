'use client';

import React, { createContext, useContext, useState, useEffect } from 'react';
import { fetchApi, User, AuthResponse, UserRole, SubscriptionStatus } from '../lib/api';
import { atsStore } from '../lib/atsStore';

interface AuthContextType {
  user: User | null;
  token: string | null;
  subscription: SubscriptionStatus | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  signin: (email: string, password: string) => Promise<UserRole>;
  signup: (name: string, email: string, password: string, companyName?: string, role?: string) => Promise<UserRole>;
  googleSignin: () => Promise<void>;
  setRole: (role: UserRole) => void;
  logout: () => void;
  updatePassword: (newPassword: string, currentPassword: string) => Promise<void>;
}

interface AuthProviderProps {
  children: React.ReactNode;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const normalizeRole = (role?: string | null): UserRole => {
  if (role === 'SUPER_ADMIN') return 'SUPER_ADMIN';
  if (role === 'CLIENT_ADMIN') return 'CLIENT_ADMIN';
  if (role === 'ADMIN') return 'ADMIN';
  if (role === 'MANAGER') return 'MANAGER';
  if (role === 'TEAM_LEADER' || role === 'TEAM_LEAD') return 'TEAM_LEADER';
  if (role === 'RECRUITER') return 'RECRUITER';
  return (role as UserRole) || 'MEMBER';
};

export const AuthProvider: React.FC<AuthProviderProps> = ({ children }: AuthProviderProps) => {
  const [user, setUser] = useState<User | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);

  useEffect(() => {
    if (typeof window !== 'undefined') {
      // Clear any legacy insecure plaintext password storage keys left by older builds
      try {
        const legacyKeys: string[] = [];
        for (let i = 0; i < localStorage.length; i++) {
          const k = localStorage.key(i);
          if (
            k &&
            (k === 'tasknera_current_password' ||
              k === 'tasknera_credential_registry' ||
              k.startsWith('tasknera_user_pwd_'))
          ) {
            legacyKeys.push(k);
          }
        }
        legacyKeys.forEach((k) => localStorage.removeItem(k));
      } catch { }
    }

    const savedToken = localStorage.getItem('tasknera_token');
    if (!savedToken) {
      setIsLoading(false);
      return;
    }

    setToken(savedToken);

    const cachedEmail = (localStorage.getItem('tasknera_email') || '').trim();
    const cachedRole = normalizeRole(localStorage.getItem('tasknera_role'));
    const cachedName = localStorage.getItem('tasknera_name') || '';
    const cachedUserId = localStorage.getItem('tasknera_user_id') || 'cached';
    const cachedOrgId = localStorage.getItem('tasknera_organization_id') || undefined;
    const cachedAllowJdUpload = cachedRole === 'SUPER_ADMIN' ? true : localStorage.getItem('tasknera_allow_jd_upload') !== 'false';

    if (cachedEmail) {
      const cleanEmail = cachedEmail.toLowerCase().trim();
      setUser({
        id: cachedUserId,
        email: cleanEmail,
        name: cachedName || cleanEmail.split('@')[0],
        role: cachedRole,
        organizationId: cachedOrgId,
        allowJdUpload: cachedAllowJdUpload,
      });
    }

    const loadUser = async () => {
      try {
        const data = await fetchApi<{ user: User }>('/auth/me', {}, savedToken);
        if (data && data.user) {
          const cleanEmail = (data.user.email || '').toLowerCase().trim();
          const userRole = normalizeRole(data.user.role);
          const allowJd = userRole === 'SUPER_ADMIN' ? true : data.user.allowJdUpload !== false;

          localStorage.setItem('tasknera_allow_jd_upload', String(allowJd));
          const fullUser: User = {
            ...data.user,
            name: data.user.name || (cleanEmail ? cleanEmail.split('@')[0] : 'User'),
            role: userRole,
            allowJdUpload: allowJd,
            subscription: data.user.subscription,
          };
          setUser(fullUser);
          atsStore.ensureMember(fullUser);
          localStorage.setItem('tasknera_role', userRole);
          if (fullUser.id) localStorage.setItem('tasknera_user_id', fullUser.id);
          if (data.user.organizationId) localStorage.setItem('tasknera_organization_id', data.user.organizationId);
          if (fullUser.name) localStorage.setItem('tasknera_name', fullUser.name);
          if (data.user.email) localStorage.setItem('tasknera_email', data.user.email);
        } else {
          throw new Error('Invalid user profile returned');
        }
      } catch (err) {
        console.warn('[AuthContext] Session expired or invalid, clearing authentication state:', err);
        localStorage.removeItem('tasknera_token');
        localStorage.removeItem('tasknera_role');
        localStorage.removeItem('tasknera_email');
        localStorage.removeItem('tasknera_name');
        localStorage.removeItem('tasknera_user_id');
        localStorage.removeItem('tasknera_organization_id');
        localStorage.removeItem('tasknera_allow_jd_upload');
        setUser(null);
        setToken(null);
      } finally {
        setIsLoading(false);
      }
    };

    loadUser();
  }, []);

  const setRole = (newRole: UserRole) => {
    const isAdminUser = user?.role === 'SUPER_ADMIN' || user?.role === 'CLIENT_ADMIN' || user?.role === 'ADMIN';
    if ((newRole === 'ADMIN' || newRole === 'SUPER_ADMIN' || newRole === 'CLIENT_ADMIN') && !isAdminUser) {
      console.warn('[AuthContext] Access restricted: Only authorized administrators can assume administrative roles.');
      return;
    }
    const resolvedRole: UserRole = isAdminUser ? normalizeRole(newRole) : 'MEMBER';
    localStorage.setItem('tasknera_role', resolvedRole);
    setUser((prev) => {
      if (!prev) return null;
      const updated = { ...prev, role: resolvedRole };
      atsStore.ensureMember(updated);
      return updated;
    });
  };

  const signin = async (email: string, password: string): Promise<UserRole> => {
    const cleanEmail = email.trim().toLowerCase();

    const data = await fetchApi<AuthResponse>('/auth/signin', {
      method: 'POST',
      body: JSON.stringify({ email: cleanEmail, password }),
    });

    const userRole = normalizeRole(data.user?.role);
    const resolvedUserId = data.user?.id;
    const resolvedName = data.user?.name || cleanEmail.split('@')[0];
    const allowJd = userRole === 'SUPER_ADMIN' ? true : data.user?.allowJdUpload !== false;

    localStorage.setItem('tasknera_token', data.token);
    localStorage.setItem('tasknera_role', userRole);
    localStorage.setItem('tasknera_email', data.user?.email || cleanEmail);
    localStorage.setItem('tasknera_name', resolvedName);
    localStorage.setItem('tasknera_allow_jd_upload', String(allowJd));
    if (resolvedUserId) localStorage.setItem('tasknera_user_id', resolvedUserId);
    if (data.user?.organizationId) localStorage.setItem('tasknera_organization_id', data.user.organizationId);

    setToken(data.token);
    const signedUser: User = {
      ...data.user,
      id: resolvedUserId,
      name: resolvedName,
      role: userRole,
      allowJdUpload: allowJd,
      subscription: data.user?.subscription,
    };
    atsStore.clearAll();
    setUser(signedUser);
    atsStore.ensureMember(signedUser);
    return userRole;
  };

  const signup = async (
    name: string,
    email: string,
    password: string,
    companyName?: string,
    roleChoice?: string
  ): Promise<UserRole> => {
    const cleanEmail = email.trim().toLowerCase();

    const data = await fetchApi<AuthResponse>('/auth/signup', {
      method: 'POST',
      body: JSON.stringify({
        name: name.trim(),
        email: cleanEmail,
        password,
        companyName: companyName?.trim(),
        role: roleChoice,
      }),
    });

    const resolvedUserId = data.user?.id;
    const userRole = normalizeRole(data.user?.role || 'CLIENT_ADMIN');
    const resolvedName = data.user?.name || cleanEmail.split('@')[0];

    localStorage.setItem('tasknera_token', data.token);
    localStorage.setItem('tasknera_role', userRole);
    localStorage.setItem('tasknera_email', data.user?.email || cleanEmail);
    localStorage.setItem('tasknera_name', resolvedName);
    localStorage.setItem('tasknera_allow_jd_upload', 'true');
    if (resolvedUserId) localStorage.setItem('tasknera_user_id', resolvedUserId);
    if (data.user?.organizationId) localStorage.setItem('tasknera_organization_id', data.user.organizationId);

    setToken(data.token);
    const signedUser: User = {
      ...data.user,
      id: resolvedUserId,
      name: resolvedName,
      role: userRole,
      allowJdUpload: true,
      subscription: data.user?.subscription,
    };
    atsStore.clearAll();
    setUser(signedUser);
    atsStore.ensureMember(signedUser);
    return userRole;
  };

  const googleSignin = async (): Promise<void> => {
    return new Promise((resolve, reject) => {
      const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
      if (!clientId) {
        reject(new Error('Google Client ID is not configured'));
        return;
      }

      const loadGIS = (): Promise<void> => {
        return new Promise((res) => {
          if (typeof window !== 'undefined' && (window as any).google?.accounts?.id) {
            res();
            return;
          }
          const script = document.createElement('script');
          script.src = 'https://accounts.google.com/gsi/client';
          script.async = true;
          script.defer = true;
          script.onload = () => res();
          script.onerror = () => res();
          document.head.appendChild(script);
        });
      };

      loadGIS().then(() => {
        const google = (window as any).google;
        if (!google?.accounts?.id) {
          reject(new Error('Google Identity Services failed to load'));
          return;
        }

        google.accounts.id.initialize({
          client_id: clientId,
          callback: async (response: { credential: string }) => {
            try {
              const idToken = response.credential;
              if (!idToken) throw new Error('No credential received from Google');

              const data = await fetchApi<AuthResponse>('/auth/google', {
                method: 'POST',
                body: JSON.stringify({ idToken }),
              });

              const userRole = normalizeRole(data.user?.role || 'CLIENT_ADMIN');
              const resolvedUserId = data.user?.id || `usr-google-${Date.now()}`;

              localStorage.setItem('tasknera_token', data.token);
              localStorage.setItem('tasknera_role', userRole);
              localStorage.setItem('tasknera_email', data.user?.email || '');
              localStorage.setItem('tasknera_name', data.user?.name || '');
              localStorage.setItem('tasknera_user_id', resolvedUserId);
              if (data.user?.organizationId) {
                localStorage.setItem('tasknera_organization_id', data.user.organizationId);
              }
              if (data.user?.avatarUrl) {
                localStorage.setItem('tasknera_avatar', data.user.avatarUrl);
              }

              setToken(data.token);
              const fullUser: User = {
                ...data.user,
                id: resolvedUserId,
                role: userRole,
                subscription: data.user?.subscription,
              };
              setUser(fullUser);

              google.accounts.id.cancel();
              resolve();
            } catch (err) {
              reject(err instanceof Error ? err : new Error('Google authentication failed'));
            }
          },
          auto_select: false,
          cancel_on_tap_outside: true,
        });

        google.accounts.id.prompt((notification: any) => {
          if (notification.isNotDisplayed() || notification.isSkippedMoment()) {
            const tempDiv = document.createElement('div');
            tempDiv.style.display = 'none';
            document.body.appendChild(tempDiv);
            google.accounts.id.renderButton(tempDiv, {
              type: 'standard',
              shape: 'rectangular',
              theme: 'outline',
              size: 'large',
            });
            const btn = tempDiv.querySelector('[role="button"], button, div[tabindex]') as HTMLElement | null;
            if (btn) {
              btn.click();
            } else {
              document.body.removeChild(tempDiv);
              reject(new Error('Google sign-in popup could not be opened. Please try again.'));
            }
          }
        });
      });
    });
  };

  const updatePassword = async (newPassword: string, currentPassword: string): Promise<void> => {
    if (!user?.email || !token) {
      throw new Error('You must be signed in to update your password.');
    }

    if (!currentPassword || currentPassword.trim().length === 0) {
      throw new Error('Please enter your current password.');
    }

    if (!newPassword || newPassword.length < 8) {
      throw new Error('New password must be at least 8 characters long.');
    }

    await fetchApi(
      '/auth/change-password',
      {
        method: 'PATCH',
        body: JSON.stringify({ currentPassword, newPassword }),
      },
      token
    );
  };

  const logout = (): void => {
    atsStore.clearAll();
    if (typeof window !== 'undefined') {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (
          key &&
          (key.startsWith('tasknera_') ||
            key.startsWith('candidates_') ||
            key.startsWith('job_') ||
            key.includes('pool') ||
            key.includes('eval'))
        ) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach((k) => localStorage.removeItem(k));
      sessionStorage.clear();
    }
    setToken(null);
    setUser(null);
    if (typeof window !== 'undefined') {
      window.location.href = '/home';
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        token,
        subscription: user?.subscription || null,
        isAuthenticated: !!user,
        isLoading,
        signin,
        signup,
        googleSignin,
        setRole,
        logout,
        updatePassword,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = (): AuthContextType => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
