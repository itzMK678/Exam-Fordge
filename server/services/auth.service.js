import crypto from "crypto";
import jwt from "jsonwebtoken";
import { supabase } from "./supabase.service.js";
import { env } from "../config/env.js";

const JWT_SECRET = env.jwtSecret || process.env.JWT_SECRET;
const MAX_OTP_ATTEMPTS = 5;
const OTP_TTL_MS = 15 * 60 * 1000;

export const AUTH_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: process.env.NODE_ENV === "production" ? "none" : "lax",
  maxAge: 7 * 24 * 60 * 60 * 1000,
};

// In-memory fallback for password reset codes with expiry pruning & attempt limits
const resetCodesMemoryStore = new Map();

function pruneExpiredResetCodes() {
  const now = Date.now();
  for (const [email, entry] of resetCodesMemoryStore.entries()) {
    if (entry.used || now >= entry.expiresAt || entry.attempts >= MAX_OTP_ATTEMPTS) {
      resetCodesMemoryStore.delete(email);
    }
  }
}

/**
 * Generate a cryptographically secure 6-digit OTP.
 */
export function generateOtpCode() {
  return String(crypto.randomInt(100000, 1000000));
}

/**
 * Store a password reset OTP in memory (with pruning) and in Supabase if available.
 */
export async function storePasswordResetCode(normalizedEmail, code) {
  pruneExpiredResetCodes();
  const expiresAtIso = new Date(Date.now() + OTP_TTL_MS).toISOString();

  try {
    await supabase.from("password_reset_codes").insert({
      id: crypto.randomUUID(),
      email: normalizedEmail,
      code,
      expires_at: expiresAtIso,
      used: false,
      created_at: new Date().toISOString(),
    });
  } catch (dbErr) {
    console.warn("[Auth] password_reset_codes table notice (using memory):", dbErr.message);
  }

  resetCodesMemoryStore.set(normalizedEmail, {
    code,
    expiresAt: Date.now() + OTP_TTL_MS,
    used: false,
    attempts: 0,
  });
}

/**
 * Verify a password reset OTP with constant-time comparison and per-email brute-force protection.
 * Returns { valid: boolean, locked?: boolean }.
 */
export async function verifyPasswordResetCode(normalizedEmail, cleanCode) {
  pruneExpiredResetCodes();

  const memEntry = resetCodesMemoryStore.get(normalizedEmail);
  if (memEntry) {
    if (memEntry.attempts >= MAX_OTP_ATTEMPTS) {
      resetCodesMemoryStore.delete(normalizedEmail);
      return { valid: false, locked: true };
    }

    const expectedBuf = Buffer.from(String(memEntry.code));
    const actualBuf = Buffer.from(String(cleanCode));
    const isMatch =
      expectedBuf.length === actualBuf.length &&
      crypto.timingSafeEqual(expectedBuf, actualBuf);

    if (isMatch && !memEntry.used && Date.now() < memEntry.expiresAt) {
      memEntry.used = true;
      resetCodesMemoryStore.delete(normalizedEmail);
      return { valid: true };
    }

    memEntry.attempts += 1;
    if (memEntry.attempts >= MAX_OTP_ATTEMPTS) {
      resetCodesMemoryStore.delete(normalizedEmail);
      return { valid: false, locked: true };
    }
    return { valid: false };
  }

  const { data: dbCode } = await supabase
    .from("password_reset_codes")
    .select("*")
    .ilike("email", normalizedEmail)
    .eq("code", cleanCode)
    .eq("used", false)
    .gte("expires_at", new Date().toISOString())
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (dbCode) {
    await supabase
      .from("password_reset_codes")
      .update({ used: true })
      .eq("id", dbCode.id);
    return { valid: true };
  }

  return { valid: false };
}

/**
 * Sign a user JWT and attach the HTTP-only auth_token cookie.
 */
export function issueAuthCookie(res, user) {
  const token = jwt.sign(
    { id: user.id, email: user.email, name: user.name },
    JWT_SECRET,
    { expiresIn: "7d" }
  );
  res.cookie("auth_token", token, AUTH_COOKIE_OPTIONS);
  return token;
}

/**
 * Upsert an OAuth-authenticated user in public.users and issue an auth_token cookie.
 * Throws an error with statusCode=403 if the account is blocked.
 */
export async function upsertOAuthUserAndIssueCookie(res, { email, name, id }) {
  const { data: existingUser } = await supabase
    .from("users")
    .select("id, name, email, is_blocked")
    .ilike("email", email)
    .maybeSingle();

  if (existingUser?.is_blocked) {
    const err = new Error("Your account has been deactivated. Please contact support.");
    err.statusCode = 403;
    throw err;
  }

  let finalUser = null;
  if (!existingUser) {
    const newUserId = id || crypto.randomUUID();
    const newUser = {
      id: newUserId,
      name: name || email.split("@")[0] || "Student",
      email,
      password: "[managed_by_google_oauth]",
      is_blocked: false,
      last_active_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
    };
    await supabase.from("users").insert(newUser);
    finalUser = { id: newUserId, name: newUser.name, email };
  } else {
    await supabase
      .from("users")
      .update({ last_active_at: new Date().toISOString() })
      .eq("id", existingUser.id);
    finalUser = { id: existingUser.id, name: existingUser.name, email: existingUser.email };
  }

  issueAuthCookie(res, finalUser);
  return finalUser;
}
