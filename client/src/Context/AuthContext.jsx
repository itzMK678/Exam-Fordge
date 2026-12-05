import { useState, useEffect, useCallback } from "react";
import { AuthContext } from "./useAuth";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export function AuthProvider({ children }) {
  const [user, setUserState] = useState(() => {
    try {
      const saved = localStorage.getItem("examforge_user");
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const [loading, setLoading] = useState(true);

  const loadAuthUser = useCallback(async (signal) => {
    const res = await fetch(`${API_URL}/api/auth/me`, {
      method: "GET",
      credentials: "include",
      signal,
    });
    if (!res.ok) return { ok: false, user: null };
    const data = await res.json();
    return { ok: true, user: data.user || null };
  }, []);

  const checkAuth = useCallback(async () => {
    try {
      const result = await loadAuthUser();
      if (result.ok && result.user) {
        setUserState(result.user);
        try {
          localStorage.setItem("examforge_user", JSON.stringify(result.user));
        } catch (e) {
          console.warn("Failed to persist user:", e);
        }
      } else if (!result.ok) {
        setUserState(null);
        try {
          localStorage.removeItem("examforge_user");
        } catch {
          // ignore storage errors
        }
      }
    } catch (err) {
      console.warn("Auth verification network error:", err);
    } finally {
      setLoading(false);
    }
  }, [loadAuthUser]);

  useEffect(() => {
    const controller = new AbortController();
    loadAuthUser(controller.signal)
      .then((result) => {
        if (result.ok && result.user) {
          setUserState(result.user);
          try {
            localStorage.setItem("examforge_user", JSON.stringify(result.user));
          } catch (e) {
            console.warn("Failed to persist user:", e);
          }
        } else if (!result.ok) {
          setUserState(null);
          try {
            localStorage.removeItem("examforge_user");
          } catch {
            // ignore storage errors
          }
        }
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          console.warn("Auth verification network error:", err);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loadAuthUser]);

  const setUser = (userData) => {
    setUserState(userData);
    try {
      if (userData) {
        localStorage.setItem("examforge_user", JSON.stringify(userData));
      } else {
        localStorage.removeItem("examforge_user");
      }
    } catch (e) {
      console.warn("Failed to persist user in localStorage:", e);
    }
  };

  const logout = async () => {
    try {
      await fetch(`${API_URL}/api/auth/logout`, {
        method: "POST",
        credentials: "include",
      });
    } catch (err) {
      console.error("Logout request error:", err);
    } finally {
      setUserState(null);
      try {
        localStorage.removeItem("examforge_user");
      } catch {
        // ignore storage errors
      }
    }
  };

  return (
    <AuthContext.Provider
      value={{
        user,
        setUser,
        loading,
        logout,
        checkAuth,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
