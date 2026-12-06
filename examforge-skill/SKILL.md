---
name: ExamForge
description: AI-powered academic exam generator, document summarizer, RAG study tutor, multi-exam study planner (with smart rescheduling and study chat), and lecture intelligence assistant (including lecture-to-exam conversion). Use when a user wants to generate customized exams (MCQs, short-answer, long-answer) from PDF/DOCX study materials, summarize documents, discuss exam questions, build/reschedule a multi-exam study timetable, or analyze recorded audio/video lectures.
---

# ExamForge

ExamForge is an AI-powered academic preparation platform built on **Google Gemini (`gemini-3.8-flash` primary, `gemini-3.5-flash-lite` fallback)**, **PyMuPDF / python-docx** document extraction, and proportional **Largest Remainder Method** question allocation.

This skill enables an AI agent to run ExamForge's core academic workflows **standalone via local scripts** (requiring only `GEMINI_API_KEY`, Python 3.10+, and Node.js 18+) or **connected to a hosted ExamForge backend** (Express + Supabase).

---

## 1. When to Activate This Skill

Activate **ExamForge** whenever the user asks to:
- Generate practice exams, quizzes, MCQs, short-answer, or long-answer questions from `.pdf` or `.docx` study materials (`exam`).
- Summarize a textbook chapter, lecture slide deck, or study document (`summarize`).
- Discuss, explain, or tutor on a specific exam question using source-grounded context (`discuss`).
- Build a personalized multi-exam study schedule (`plan`), reschedule unfinished tasks (`reschedule`), or chat with an AI study-plan assistant (`study-chat`).
- Transcribe and extract notes, topics, definitions, formulas, examples, and teacher-mentioned deadlines from recorded lectures (`lecture`), or convert an analyzed lecture directly into a practice exam (`lecture-to-exam`).

---

## 2. Standalone vs. Hosted Backend Feature Matrix

| Feature | Standalone Skill Mode (`GEMINI_API_KEY` only) | Hosted ExamForge Backend (`Express + Supabase`) |
|---|---|---|
| PDF/DOCX Extraction & 500-word Chunking | **Yes** (`scripts/extract_document.py`) | Yes (Python FastAPI Worker) |
| AI Exam Generator (Largest Remainder + Schema) | **Yes** (`examforge_cli.mjs exam`) | Yes (`POST /api/exams/generate`) |
| Document Summarizer | **Yes** (`examforge_cli.mjs summarize`) | Yes (`POST /api/documents/summarize`) |
| AI Question Tutor (Discussion) | **Yes** (`examforge_cli.mjs discuss`) | Yes (`POST /api/exams/discuss`) |
| Multi-Exam Study Planner | **Yes** (`examforge_cli.mjs plan`) | Yes (`POST /api/study-planner`) |
| Smart Rescheduling of Missed Tasks | **Yes** (`examforge_cli.mjs reschedule`) | Yes (`POST /api/study-planner/:id/reschedule`) |
| AI Study Assistant Chat | **Yes** (`examforge_cli.mjs study-chat`) | Yes (`POST /api/study-planner/:id/chat`) |
| Lecture Intelligence (Audio/Video Analysis) | **Yes** (`examforge_cli.mjs lecture`) | Yes (`POST /api/lectures/process-storage`) |
| Lecture-to-Exam Conversion | **Yes** (`examforge_cli.mjs lecture-to-exam`) | Yes (`POST /api/lectures/:id/create-exam-session`) |
| User Auth (Email/Password, Google OAuth, OTP) | **No** (Requires hosted backend) | **Yes** (`/api/auth/*`) |
| AES-256-GCM Encrypted Exam/Chat History | **No** (Local JSON output only) | **Yes** (Supabase PostgreSQL) |
| Persistent `pgvector` Semantic Search | **No** (In-memory hybrid/keyword sampling) | **Yes** (`match_document_chunks` RPC) |
| Browser `FFmpeg.wasm` Auto-Split + Storage | **No** (Use local `ffmpeg` CLI if needed) | **Yes** (`LectureUploadCard.jsx` + Supabase) |
| Boss Admin Dashboard (`/boss`) | **No** (Requires hosted backend) | **Yes** (`/api/admin/*`) |

> **Important:** Agensi.io does **not** host Express servers, Python FastAPI workers, or Supabase databases automatically. For Hosted Mode, deploy the backend externally and see `references/hosted-api.md`.

---

## 3. Prerequisites & Environment

- **Runtime:** Node.js `>=18` (uses built-in `fetch`; zero npm dependencies required) and Python `>=3.10`.
- **Python packages:** `pymupdf>=1.24.0`, `python-docx>=1.1.0` (`pip install -r requirements.txt`).
- **Environment variable:** `GEMINI_API_KEY` (required). Optional: `GEMINI_GENERATION_MODEL` (default `gemini-3.8-flash`), `GEMINI_FALLBACK_MODEL` (default `gemini-3.5-flash-lite`).

If `GEMINI_API_KEY` is missing, stop and ask the user to set it before running Gemini commands.

---

## 4. Agent Interaction & Sensible Defaults

Ask clarifying questions **only** when required inputs are missing:

| Workflow | Required Input | Sensible Defaults |
|---|---|---|
| `exam` | Source `.pdf` / `.docx` file(s) | `total=10`, `difficulty=medium`, `50%` MCQ / `30%` short / `20%` long |
| `summarize` | Source `.pdf` / `.docx` file(s) | Structured Markdown summary with page citations |
| `discuss` | `--question` + `--message` | Grounded in extracted doc if `--extracted` is provided |
| `plan` | `--config <planner_input.json>` | `dailyStudyHours=3`, all 7 days |
| `reschedule` | `--plan <study_plan.json>` | Keeps plan's `daily_study_hours` and `preferred_days` |
| `study-chat` | `--plan <study_plan.json>` + `--message` | Grounded in plan tasks + optional `--extracted` docs |
| `lecture` | `--file <audio_or_video>` | Full transcript, notes, topics, definitions, formulas, deadlines |
| `lecture-to-exam` | `--lecture <lecture_intelligence.json>` | `total=10`, `difficulty=medium`, `50%` MCQ / `30%` short / `20%` long |

---

## 5. Complete CLI Usage & Examples

### Workflow 1: Extract & Generate Exam (`exam`)
```bash
python scripts/extract_document.py --files "notes.pdf" "slides.docx" --out "/tmp/extracted.json"

node scripts/examforge_cli.mjs exam \
  --extracted "/tmp/extracted.json" \
  --total 10 --mcq 5 --short 3 --long 2 \
  --difficulty medium \
  --topics "Thermodynamics, Entropy" \
  --out "/tmp/exam.json"
```
**Validate before presenting:** Confirm `questions.length === total`, every MCQ has non-empty `options` and `correctAnswer`, and `sourcePages` matches actual pages in `extracted.json`.

### Workflow 2: Summarize Documents (`summarize`)
```bash
node scripts/examforge_cli.mjs summarize \
  --extracted "/tmp/extracted.json" \
  --out "/tmp/summary.md"
```

### Workflow 3: AI Question Tutor (`discuss`)
```bash
node scripts/examforge_cli.mjs discuss \
  --question "What is the Second Law of Thermodynamics?" \
  --answer "Entropy of an isolated system never decreases." \
  --message "Why does it forbid 100% efficient heat engines?" \
  --extracted "/tmp/extracted.json"
```

### Workflow 4: Study Planner, Smart Rescheduling & Study Chat (`plan`, `reschedule`, `study-chat`)
1. **Generate initial plan** (see `references/schemas.md` for `planner_input.json`):
   ```bash
   node scripts/examforge_cli.mjs plan \
     --config "/tmp/planner_input.json" \
     --extracted "/tmp/extracted.json" \
     --out "/tmp/study_plan.json"
   ```
2. **Reschedule unfinished tasks** (e.g., user missed days or changed daily hours):
   ```bash
   node scripts/examforge_cli.mjs reschedule \
     --plan "/tmp/study_plan.json" \
     --hours 4 \
     --days "Monday,Tuesday,Wednesday,Thursday,Friday" \
     --out "/tmp/rescheduled_plan.json"
   ```
3. **Chat with the AI Study Assistant** about the active plan:
   ```bash
   node scripts/examforge_cli.mjs study-chat \
     --plan "/tmp/study_plan.json" \
     --extracted "/tmp/extracted.json" \
     --message "What should I prioritize before Friday's midterm?"
   ```

### Workflow 5: Lecture Intelligence & Lecture-to-Exam (`lecture`, `lecture-to-exam`)
1. **Analyze a lecture recording:**
   ```bash
   node scripts/examforge_cli.mjs lecture \
     --file "lecture.mp3" \
     --out "/tmp/lecture_intelligence.json"
   ```
2. **Convert the analyzed lecture into a practice exam:**
   ```bash
   node scripts/examforge_cli.mjs lecture-to-exam \
     --lecture "/tmp/lecture_intelligence.json" \
     --total 10 --mcq 6 --short 2 --long 2 \
     --difficulty medium \
     --out "/tmp/lecture_exam.json"
   ```

#### Audio Splitting Limitations & Alternatives
- **Standalone CLI behavior:** `examforge_cli.mjs lecture` reads the audio/video file into memory and uploads it directly to the Gemini File API (`POST /upload/v1beta/files`). Unlike the hosted web app's browser `FFmpeg.wasm` pipeline, the standalone Node CLI does **not** bundle FFmpeg or automatically split multi-hour files.
- **Limitation:** Very large raw video/WAV files (e.g., >500 MB–2 GB) can hit Node memory limits or upload timeouts.
- **Recommended Alternatives:**
  1. **Compress locally with `ffmpeg` first (recommended):** Convert video or WAV to 64 kbps mono MP3 before calling `lecture`:
     ```bash
     ffmpeg -i "lecture.mp4" -vn -ac 1 -b:a 64k -f mp3 "/tmp/lecture.mp3"
     ```
  2. **Split multi-hour recordings locally with `ffmpeg`:** Split into 30-minute segments (`1800`s) and run `lecture` on each segment in order:
     ```bash
     ffmpeg -i "/tmp/lecture.mp3" -f segment -segment_time 1800 -c copy "/tmp/part_%03d.mp3"
     ```
  3. **Use Hosted ExamForge Web App:** The hosted frontend automatically runs `FFmpeg.wasm` in the browser, splits audio above the Supabase bucket limit (50 MB default), and combines segment transcripts with cumulative `MM:SS` timestamp offsets on the backend.

---

## 6. Error Handling & Output Formatting

- **Scanned / Encrypted PDF:** `extract_document.py` exits non-zero with a clear error; ask the user for an OCR-processed or unlocked PDF.
- **Gemini `503` / `429`:** `examforge_cli.mjs` retries up to 3 times per model with exponential backoff + jitter (respecting `Retry-After`) and falls back from `gemini-3.8-flash` to `gemini-3.5-flash-lite`.
- **Gemini `400` / `401` / `403` / `404`:** Permanent errors fail fast without retrying; never expose `GEMINI_API_KEY`.
- **Output Formatting:** Present exams grouped by MCQ / Short / Long with an optional Answer Key and `Source: Page(s) ...`; present study plans as Markdown tables; present lectures with `Summary`, `Topics`, `Definitions & Formulas`, `Teacher-Mentioned Deadlines`, and `Organized Notes` with `[MM:SS]` timestamps.

---

## 7. Supporting Files

- `scripts/extract_document.py` — PDF/DOCX extractor & 500-word/75-overlap chunker.
- `scripts/examforge_cli.mjs` — Standalone CLI (`exam`, `summarize`, `discuss`, `plan`, `reschedule`, `study-chat`, `lecture`, `lecture-to-exam`, `--self-test`).
- `references/schemas.md` — Exact JSON schemas & input templates.
- `references/hosted-api.md` — Hosted Express + Supabase REST API integration guide.
- `requirements.txt` — Python dependencies (`pymupdf`, `python-docx`).
- `.env.example` — Environment variable template.
