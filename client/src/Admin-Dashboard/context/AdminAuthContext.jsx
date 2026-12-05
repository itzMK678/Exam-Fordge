import { useState, useEffect, useCallback } from "react";
import { AdminAuthContext } from "./useAdminAuth";

const API_URL = import.meta.env.VITE_API_URL || "http://localhost:5000";

export function AdminAuthProvider({ children }) {
  const [admin, setAdmin] = useState(null);
  const [loading, setLoading] = useState(true);
  const [isSetupRequired, setIsSetupRequired] = useState(false);

  const loadAdminAuth = useCallback(async (signal) => {
    const setupRes = await fetch(`${API_URL}/api/admin/setup-status`, { signal });
    const setupData = await setupRes.json();

    if (setupRes.ok && setupData.isSetup === false) {
      return { isSetupRequired: true, admin: null };
    }

    const meRes = await fetch(`${API_URL}/api/admin/me`, {
      method: "GET",
      credentials: "include",
      signal,
    });

    if (meRes.ok) {
      const meData = await meRes.json();
      return { isSetupRequired: false, admin: meData.admin };
    }
    return { isSetupRequired: false, admin: null };
  }, []);

  const checkAdminAuth = useCallback(async () => {
    try {
      const res = await loadAdminAuth();
      setIsSetupRequired(res.isSetupRequired);
      setAdmin(res.admin);
    } catch (err) {
      console.warn("[AdminAuthContext] Check error:", err.message);
      setAdmin(null);
    } finally {
      setLoading(false);
    }
  }, [loadAdminAuth]);

  useEffect(() => {
    const controller = new AbortController();
    loadAdminAuth(controller.signal)
      .then((res) => {
        setIsSetupRequired(res.isSetupRequired);
        setAdmin(res.admin);
      })
      .catch((err) => {
        if (err.name !== "AbortError") {
          console.warn("[AdminAuthContext] Check error:", err.message);
          setAdmin(null);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loadAdminAuth]);

  const login = async (username, password) => {
    const res = await fetch(`${API_URL}/api/admin/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ username, password }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || "Admin login failed.");
    }

    setAdmin(data.admin);
    setIsSetupRequired(false);
    return data.admin;
  };

  const setupInitial = async (username, email, password) => {
    const res = await fetch(`${API_URL}/api/admin/setup`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ username, email, password }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || "Initial admin setup failed.");
    }

    setAdmin(data.admin);
    setIsSetupRequired(false);
    return data.admin;
  };

  const logout = async () => {
    try {
      await fetch(`${API_URL}/api/admin/logout`, {
        method: "POST",
        credentials: "include",
      });
    } catch (e) {
      console.warn("[Admin Logout] Error:", e.message);
    } finally {
      setAdmin(null);
    }
  };

  const updateCredentials = async ({ currentPassword, newUsername, newPassword, newEmail }) => {
    const res = await fetch(`${API_URL}/api/admin/credentials`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ currentPassword, newUsername, newPassword, newEmail }),
    });

    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.message || "Failed to update admin credentials.");
    }

    setAdmin(data.admin);
    return data.admin;
  };

  return (
    <AdminAuthContext.Provider
      value={{
        admin,
        loading,
        isSetupRequired,
        login,
        setupInitial,
        logout,
        updateCredentials,
        checkAdminAuth,
      }}
    >
      {children}
    </AdminAuthContext.Provider>
  );
}
