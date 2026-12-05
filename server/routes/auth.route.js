import express from "express";
import bcrypt from "bcryptjs";
import crypto from "crypto";
import axios from "axios";
import { supabase } from "../services/supabase.service.js";
import { requireAuth } from "../middleware/auth.middleware.js";
import { authLimiter } from "../middleware/rateLimiter.middleware.js";
import { env } from "../config/env.js";
import { sendPasswordResetEmail } from "../services/email.service.js";
import {
  AUTH_COOKIE_OPTIONS as COOKIE_OPTIONS,
  generateOtpCode,
  storePasswordResetCode,
  verifyPasswordResetCode,
  issueAuthCookie,
  upsertOAuthUserAndIssueCookie,
} from "../services/auth.service.js";

const router = express.Router();
const JWT_SECRET = env.jwtSecret || process.env.JWT_SECRET;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ===================================================
// POST /api/auth/signup
// ===================================================
router.post("/signup", authLimiter, async (req, res) => {
  try {
    if (!JWT_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Server configuration error: JWT secret is not configured.",
      });
    }

    const { name, email, password } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({
        success: false,
        message: "Name, email, and password are required.",
      });
    }

    const trimmedName = String(name).trim();
    const normalizedEmail = String(email).trim().toLowerCase();

    if (trimmedName.length < 2 || trimmedName.length > 100) {
      return res.status(400).json({
        success: false,
        message: "Name must be between 2 and 100 characters.",
      });
    }

    if (!EMAIL_REGEX.test(normalizedEmail) || normalizedEmail.length > 255) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address.",
      });
    }

    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 8 characters long.",
      });
    }

    if (password.length > 72) {
      return res.status(400).json({
        success: false,
        message: "Password cannot exceed 72 characters.",
      });
    }

    // 1. Check if user already exists in public.users table (if table exists)
    const { data: existingPublicUser } = await supabase
      .from("users")
      .select("id, email")
      .ilike("email", normalizedEmail)
      .maybeSingle();

    if (existingPublicUser) {
      return res.status(409).json({
        success: false,
        message: "An account with this email already exists.",
      });
    }

    // 2. Generate a unique ID for each user
    const userId = crypto.randomUUID();

    // 3. Hash password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(password, salt);

    // 4. Save to public.users table in Supabase
    const { error: insertError } = await supabase.from("users").insert({
      id: userId,
      name: trimmedName,
      email: normalizedEmail,
      password: hashedPassword,
      created_at: new Date().toISOString(),
    });

    if (insertError) {
      if (insertError.code === "23505") {
        return res.status(409).json({
          success: false,
          message: "An account with this email already exists.",
        });
      }
      // If code is PGRST205 (table doesn't exist yet), we log and continue to Supabase Auth
      if (insertError.code !== "PGRST205") {
        console.error("Error inserting into public.users:", insertError);
      }
    }

    // 5. Also save in Supabase Auth (auth.users)
    const { error: authError } = await supabase.auth.admin.createUser({
      id: userId,
      email: normalizedEmail,
      password: password,
      user_metadata: { name: trimmedName },
      email_confirm: true,
    });

    if (authError) {
      const errMsg = authError.message?.toLowerCase() || "";
      if (errMsg.includes("already") || authError.code === "email_exists") {
        return res.status(409).json({
          success: false,
          message: "An account with this email already exists.",
        });
      }
    }

    // 6. Generate JWT token
    const token = jwt.sign(
      { id: userId, email: normalizedEmail, name: trimmedName },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    // 7. Send HTTP-Only Cookie
    res.cookie("auth_token", token, COOKIE_OPTIONS);

    return res.status(201).json({
      success: true,
      message: "Account created successfully.",
      user: { id: userId, name: trimmedName, email: normalizedEmail },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to create account.",
    });
  }
});

// ===================================================
// POST /api/auth/login
// ===================================================
router.post("/login", authLimiter, async (req, res) => {
  try {
    if (!JWT_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Server configuration error: JWT secret is not configured.",
      });
    }

    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({
        success: false,
        message: "Email and password are required.",
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

    if (!EMAIL_REGEX.test(normalizedEmail) || typeof password !== "string" || password.length > 72) {
      return res.status(401).json({
        success: false,
        message: "Invalid email or password.",
      });
    }

    let authenticatedUser = null;

    // 1. Try matching from public.users table in database
    const { data: dbUser } = await supabase
      .from("users")
      .select("id, name, email, password")
      .ilike("email", normalizedEmail)
      .maybeSingle();

    if (dbUser && dbUser.password) {
      const isMatch = await bcrypt.compare(password, dbUser.password);
      if (!isMatch) {
        return res.status(401).json({
          success: false,
          message: "Invalid email or password.",
        });
      }
      authenticatedUser = {
        id: dbUser.id,
        name: dbUser.name,
        email: dbUser.email,
      };
    } else {
      // 2. If not found in public.users, match against Supabase Auth (auth.users)
      const { data: authData, error: authError } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });

      if (authError || !authData?.user) {
        return res.status(401).json({
          success: false,
          message: "Invalid email or password.",
        });
      }

      authenticatedUser = {
        id: authData.user.id,
        name: authData.user.user_metadata?.name || normalizedEmail.split("@")[0],
        email: authData.user.email,
      };
    }

    // 3. Generate JWT token
    const token = jwt.sign(
      {
        id: authenticatedUser.id,
        email: authenticatedUser.email,
        name: authenticatedUser.name,
      },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    // 4. Send HTTP-Only Cookie
    res.cookie("auth_token", token, COOKIE_OPTIONS);

    return res.status(200).json({
      success: true,
      message: "Logged in successfully.",
      user: authenticatedUser,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Login failed.",
    });
  }
});

// ===================================================
// POST /api/auth/logout
// ===================================================
router.post("/logout", (req, res) => {
  res.clearCookie("auth_token", {
    ...COOKIE_OPTIONS,
    maxAge: 0,
  });

  return res.status(200).json({
    success: true,
    message: "Logged out successfully.",
  });
});

// ===================================================
// GET /api/auth/me (Verify cookie / session state)
// ===================================================
router.get("/me", requireAuth, (req, res) => {
  res.json({
    success: true,
    user: req.user,
  });
});

// ===================================================
// GET /api/auth/google/config (Public config for Google Auth)
// ===================================================
router.get("/google/config", (req, res) => {
  res.json({
    success: true,
    clientId: process.env.GOOGLE_CLIENT_ID || "",
  });
});

// ===================================================
// GET /api/auth/google (Initiates Google OAuth)
// ===================================================
router.get("/google", async (req, res) => {
  try {
    const frontendUrl = env.corsOrigin || "http://localhost:5173";
    const clientId = process.env.GOOGLE_CLIENT_ID;

    // 1. If GOOGLE_CLIENT_ID is provided, use direct Google OAuth2
    if (clientId) {
      const redirectUri = `${frontendUrl}/auth/callback`;
      const googleAuthUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      googleAuthUrl.searchParams.set("client_id", clientId);
      googleAuthUrl.searchParams.set("redirect_uri", redirectUri);
      googleAuthUrl.searchParams.set("response_type", "code");
      googleAuthUrl.searchParams.set("scope", "openid email profile");
      googleAuthUrl.searchParams.set("access_type", "offline");
      googleAuthUrl.searchParams.set("prompt", "select_account");

      if (req.query.format === "json") {
        return res.json({ success: true, url: googleAuthUrl.toString(), directGoogle: true });
      }
      return res.redirect(googleAuthUrl.toString());
    }

    // 2. Otherwise fallback to Supabase OAuth
    const { data, error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: `${frontendUrl}/auth/callback`,
        queryParams: {
          access_type: "offline",
          prompt: "consent",
        },
      },
    });

    if (error) throw error;

    if (req.query.format === "json") {
      return res.json({ success: true, url: data.url, directGoogle: false });
    }

    return res.redirect(data.url);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to initialize Google Sign-In.",
    });
  }
});

// ===================================================
// POST /api/auth/google-code (Direct Google Auth code exchange)
// ===================================================
router.post("/google-code", async (req, res) => {
  try {
    if (!JWT_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Server configuration error: JWT secret is not configured.",
      });
    }

    const { code, redirect_uri } = req.body;
    if (!code) {
      return res.status(400).json({
        success: false,
        message: "Authorization code is required.",
      });
    }

    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const frontendUrl = env.corsOrigin || "http://localhost:5173";
    const callbackUri = redirect_uri || `${frontendUrl}/auth/callback`;

    if (!clientId || !clientSecret) {
      return res.status(500).json({
        success: false,
        message: "Google OAuth credentials not configured on server.",
      });
    }

    // 1. Exchange code for tokens with Google
    const tokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: callbackUri,
        grant_type: "authorization_code",
      }).toString(),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }
    );

    const { access_token } = tokenRes.data;

    // 2. Fetch user profile from Google
    const userRes = await axios.get("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    const googleUser = userRes.data;
    const email = String(googleUser.email || "").toLowerCase().trim();
    const name = googleUser.name || email.split("@")[0] || "Student";
    const googleId = googleUser.sub;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Unable to retrieve email from Google profile.",
      });
    }

    // 3. Upsert user in public.users & issue JWT cookie
    const finalUser = await upsertOAuthUserAndIssueCookie(res, { email, name });

    return res.json({
      success: true,
      message: "Signed in with Google successfully.",
      user: finalUser,
    });
  } catch (error) {
    console.error("[Google Code Exchange Error]:", error.response?.data || error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.response?.data?.error_description || error.message || "Google authentication failed.",
    });
  }
});

// ===================================================
// GET /api/auth/google/callback (Direct backend redirect callback)
// ===================================================
router.get("/google/callback", async (req, res) => {
  const { code, error } = req.query;
  const frontendUrl = env.corsOrigin || "http://localhost:5173";

  if (error || !code) {
    return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(error || "Google authorization was cancelled")}`);
  }

  try {
    const clientId = process.env.GOOGLE_CLIENT_ID;
    const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
    const redirectUri = `${req.protocol}://${req.get("host")}/api/auth/google/callback`;

    const tokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: "authorization_code",
      }).toString(),
      {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }
    );

    const { access_token } = tokenRes.data;
    const userRes = await axios.get("https://www.googleapis.com/oauth2/v3/userinfo", {
      headers: { Authorization: `Bearer ${access_token}` },
    });

    const googleUser = userRes.data;
    const email = String(googleUser.email || "").toLowerCase().trim();
    const name = googleUser.name || email.split("@")[0] || "Student";

    await upsertOAuthUserAndIssueCookie(res, { email, name });
    return res.redirect(`${frontendUrl}/work`);
  } catch (err) {
    console.error("[Google Backend Callback Error]:", err.response?.data || err.message);
    if (err.statusCode === 403) {
      return res.redirect(`${frontendUrl}/login?error=account_deactivated`);
    }
    return res.redirect(`${frontendUrl}/login?error=${encodeURIComponent(err.message || "Google login failed")}`);
  }
});

// ===================================================
// POST /api/auth/google-session (Callback exchange)
// ===================================================
router.post("/google-session", async (req, res) => {
  try {
    if (!JWT_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Server configuration error: JWT secret is not configured.",
      });
    }

    const { access_token } = req.body;
    if (!access_token || typeof access_token !== "string") {
      return res.status(401).json({
        success: false,
        message: "A valid Google/Supabase access token is required.",
      });
    }

    const { data: authUser, error } = await supabase.auth.getUser(access_token);
    if (error || !authUser?.user?.email) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired OAuth access token.",
      });
    }

    const userEmail = authUser.user.email.toLowerCase().trim();
    const userName =
      authUser.user.user_metadata?.full_name ||
      authUser.user.user_metadata?.name ||
      userEmail.split("@")[0];
    const userId = authUser.user.id;

    const finalUser = await upsertOAuthUserAndIssueCookie(res, {
      email: userEmail,
      name: userName,
      id: userId,
    });

    return res.json({
      success: true,
      message: "Signed in with Google successfully.",
      user: finalUser,
    });
  } catch (error) {
    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Google authentication failed.",
    });
  }
});

// ===================================================
// POST /api/auth/forgot-password (Send 6-digit code to Gmail)
// ===================================================
router.post("/forgot-password", authLimiter, async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Please enter your email address.",
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();

    // Look up user name if exists
    let userName = "Student";
    const { data: dbUser } = await supabase
      .from("users")
      .select("name, email")
      .ilike("email", normalizedEmail)
      .maybeSingle();

    if (dbUser?.name) userName = dbUser.name;

    // Generate cryptographically secure 6-digit OTP code (100000 - 999999)
    const code = generateOtpCode();
    await storePasswordResetCode(normalizedEmail, code);

    // Send email via Gmail/SMTP
    await sendPasswordResetEmail({
      toEmail: normalizedEmail,
      code,
      userName,
    });

    return res.json({
      success: true,
      message: `A 6-digit verification code has been sent to ${normalizedEmail}.`,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to process password recovery.",
    });
  }
});

// ===================================================
// POST /api/auth/reset-password (Verify code & set new password)
// ===================================================
router.post("/reset-password", authLimiter, async (req, res) => {
  try {
    const { email, code, newPassword } = req.body;

    if (!email || !code || !newPassword) {
      return res.status(400).json({
        success: false,
        message: "Email, 6-digit verification code, and new password are required.",
      });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const cleanCode = String(code).trim();

    if (newPassword.length < 8) {
      return res.status(400).json({
        success: false,
        message: "Password must be at least 8 characters long.",
      });
    }

    // 1. Verify code with per-email brute-force protection
    const verification = await verifyPasswordResetCode(normalizedEmail, cleanCode);

    if (verification.locked) {
      return res.status(429).json({
        success: false,
        message: "Too many invalid verification attempts. Please request a new code.",
      });
    }

    if (!verification.valid) {
      return res.status(400).json({
        success: false,
        message: "Invalid or expired verification code. Please request a new code.",
      });
    }

    // 2. Hash new password
    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    // 3. Update in public.users
    const { data: updatedUser } = await supabase
      .from("users")
      .update({
        password: hashedPassword,
        last_active_at: new Date().toISOString(),
      })
      .ilike("email", normalizedEmail)
      .select("id, name, email")
      .maybeSingle();

    if (!updatedUser) {
      return res.status(404).json({
        success: false,
        message: "No account found with this email address.",
      });
    }

    // 4. Update in Supabase Auth if user exists there
    try {
      await supabase.auth.admin.updateUserById(updatedUser.id, {
        password: newPassword,
      });
    } catch (authErr) {
      console.warn("[Auth] Notice updating Supabase auth password:", authErr.message);
    }

    // 5. Generate session token for auto-login
    issueAuthCookie(res, updatedUser);

    return res.json({
      success: true,
      message: "Password has been successfully reset. You are now logged in.",
      user: updatedUser,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || "Failed to reset password.",
    });
  }
});

export default router;