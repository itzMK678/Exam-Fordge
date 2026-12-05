# Hosted ExamForge Backend Integration (Optional)

If you want to connect an AI agent to a **deployed ExamForge web backend** (for persistent user accounts, encrypted exam history, Supabase Storage, or Admin monitoring) instead of running in Standalone Local Mode, the external infrastructure below is required.

> **Note:** Agensi.io packages skills as static instructions + local scripts. It does **not** host Express servers, Python FastAPI workers, or Supabase databases for you.

## Required External Services (Hosted Mode Only)
1. **Express API Server** (`server/Api/Index.js`) — Node.js 22+, deployed on Vercel or a VPS.
2. **Python Extraction Worker** (`python-worker/App.py`) — FastAPI + PyMuPDF + python-docx, secured with `INTERNAL_WORKER_SECRET`.
3. **Supabase Project** — PostgreSQL (with `pgvector` extension via `supabase_migration.sql`) and private Storage buckets (`study-documents`, `lecture-recordings`).
4. **Google Gemini API** (`GEMINI_API_KEY`).

## Hosted REST API Endpoints
All user endpoints require an authenticated `auth_token` cookie or `Authorization: Bearer <jwt>` header:
- `POST /api/auth/login` / `POST /api/auth/signup`
- `POST /api/documents/upload-url` & `POST /api/documents/process-storage`
- `POST /api/documents/summarize`
- `POST /api/exams/generate`
- `POST /api/exams/discuss`
- `POST /api/history/exams` (AES-256-GCM encrypted exam persistence)
- `GET /api/lectures/config`, `POST /api/lectures/upload-url`, `POST /api/lectures/process-storage`
- `POST /api/study-planner` & `POST /api/study-planner/:id/reschedule`
