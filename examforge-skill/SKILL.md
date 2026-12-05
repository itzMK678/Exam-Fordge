
name: ExamForge
description: AI-powered academic exam generator, document summarizer, RAG study tutor, multi-exam study planner, and lecture intelligence assistant. Use when a user wants to generate customized exams (MCQs, short-answer, long-answer) from PDF/DOCX study materials, summarize documents, discuss exam questions with an AI tutor, build/reschedule a multi-exam study timetable, or analyze recorded audio/video lectures.
---

# ExamForge

ExamForge is an AI-powered academic preparation platform built on **Google Gemini (`gemini-3.8-flash` primary, `gemini-3.5-flash-lite` fallback)**, **PyMuPDF / python-docx** document extraction, and proportional **Largest Remainder Method** question allocation.

This skill enables an AI agent to run ExamForge's core academic workflows **standalone via local scripts** (requiring only `GEMINI_API_KEY`, Python 3.10+, and Node.js 18+) or **connected to a hosted ExamForge backend** (Express + Supabase).

---

## 1. When to Activate This Skill

Activate **ExamForge** whenever the user asks to:
- Generate practice exams, quizzes, MCQs, short-answer, or long-answer questions from `.pdf` or `.docx` study materials.
- Summarize a textbook chapter, lecture slide deck, or study document.
- Discuss, explain, or tutor on a specific exam question using source-grounded context.
- Build a personalized multi-exam study schedule, map syllabus topics against study files, or reschedule missed study tasks.
- Transcribe and extract notes, topics, definitions, formulas, examples, and teacher-mentioned deadlines from recorded lectures (`.mp3`, `.wav`, `.m4a`, `.mp4`, `.webm`, `.mov`, `.aac`, `.ogg`).

---

## 2. Execution Modes & Prerequisites

### Mode A: Standalone Local Execution (Recommended for Agent Environments)
Runs directly using the scripts in `scripts/` without needing Supabase or a hosted Express server:
- **Runtime:** Node.js `>=18` (uses built-in `fetch`, zero npm dependencies required) and Python `>=3.10`.
- **Python packages:** `pymupdf>=1.24.0`, `python-docx>=1.1.0` (see `requirements.txt`).
- **Environment variable:** `GEMINI_API_KEY` (required). Optional: `GEMINI_GENERATION_MODEL` (default `gemini-3.8-flash`), `GEMINI_FALLBACK_MODEL` (default `gemini-3.5-flash-lite`).

### Mode B: Hosted ExamForge Backend (Optional)
If the user wants persistent user accounts, encrypted exam history, multi-user auth, or Supabase Storage:
- Requires an externally hosted ExamForge Express server, Python extraction worker, and Supabase project (see `references/hosted-api.md`).
- Agensi does **not** host or run the Express/Supabase backend automatically.

---

## 3. Agent Interaction & Information Gathering

Ask clarifying questions **only** when required parameters are missing. Use sensible defaults otherwise:

| Workflow | Required Input | Sensible Defaults (Do Not Over-Ask) |
|---|---|---|
| **Exam Generation** | Source `.pdf` / `.docx` file(s) | `totalQuestions=10`, `difficulty="medium"`, proportional mix (`50%` MCQ, `30%` short, `20%` long), `includeAnswers=true` |
| **Document Summary** | Source `.pdf` / `.docx` file | Concise structured Markdown summary with page references |
| **AI Question Tutor** | Question text + user's question/confusion | Grounded in extracted document context if available |
| **Study Planner** | Exam list (`name`, `subject`, `examDate`, `syllabus`) + optional docs | `dailyStudyHours=3`, all 7 days preferred |
| **Lecture Intelligence** | Audio/video file (`.mp3`, `.wav`, `.m4a`, `.mp4`) | Full transcript, notes, topics, definitions, formulas, announcements |

If `GEMINI_API_KEY` is missing from the environment, stop and ask the user to set `GEMINI_API_KEY` before running Gemini calls.

---

## 4. Step-by-Step Execution Workflows

### Workflow 1: Generate an Exam from PDF / DOCX
1. **Extract & chunk documents** (preserves page numbers for citations and creates 500-word chunks with 75-word overlap):
   ```bash
   python scripts/extract_document.py --files "path/to/notes.pdf" --out "/tmp/extracted.json"
   ```
2. **Validate extraction**: Confirm `word_count > 0`. If the PDF is scanned/image-only or password-protected, `extract_document.py` exits non-zero with an actionable error—report it to the user and stop.
3. **Generate the exam** (uses ExamForge's Largest Remainder Method allocation + `examResponseSchema` JSON output):
   ```bash
   node scripts/examforge_cli.mjs exam \
     --extracted "/tmp/extracted.json" \
     --total 10 \
     --mcq 5 --short 3 --long 2 \
     --difficulty medium \
     --topics "Thermodynamics, Entropy" \
     --out "/tmp/exam.json"
   ```
4. **Validate output** before presenting:
   - Verify `questions.length === total`.
   - Verify every MCQ has non-empty `options` and a valid `correctAnswer`.
   - Verify `sourcePages` references actual page numbers from the extracted document.

### Workflow 2: Summarize a Document
1. Extract the document with `scripts/extract_document.py`.
2. Run:
   ```bash
   node scripts/examforge_cli.mjs summarize --extracted "/tmp/extracted.json"
   ```
3. Deliver the structured Markdown summary directly.

### Workflow 3: AI Question Tutor (Discussion)
Run a grounded explanation for any question:
```bash
node scripts/examforge_cli.mjs discuss \
  --question "What is the Second Law of Thermodynamics?" \
  --answer "Entropy of an isolated system never decreases." \
  --message "Why does it forbid 100% efficient heat engines?" \
  --extracted "/tmp/extracted.json"
```

### Workflow 4: Multi-Exam Study Planner
1. Optionally extract syllabus/study PDFs with `scripts/extract_document.py`.
2. Prepare a JSON config (see `references/schemas.md`) and run:
   ```bash
   node scripts/examforge_cli.mjs plan \
     --config "/tmp/planner_input.json" \
     --extracted "/tmp/extracted.json" \
     --out "/tmp/study_plan.json"
   ```

### Workflow 5: Lecture Intelligence (Audio / Video)
1. For large videos (`.mp4`, `.mov`, `.webm`) or `.wav` files, if `ffmpeg` is available locally, extract mono 64 kbps MP3 first to reduce upload size:
   ```bash
   ffmpeg -i "lecture.mp4" -vn -ac 1 -b:a 64k -f mp3 "/tmp/lecture.mp3"
   ```
2. Run lecture analysis (uploads to Gemini File API, polls until `ACTIVE`, and generates structured JSON):
   ```bash
   node scripts/examforge_cli.mjs lecture \
     --file "/tmp/lecture.mp3" \
     --out "/tmp/lecture_intelligence.json"
   ```

---

## 5. Error Handling & Edge Cases

- **Scanned / Encrypted PDF:** `extract_document.py` rejects image-only PDFs (0 selectable words) and encrypted PDFs. Ask the user to provide an OCR-processed or unlocked PDF.
- **Gemini `503` / `429` (High Demand / Rate Limit):** `examforge_cli.mjs` automatically retries up to 3 times per model with exponential backoff + jitter (respecting `Retry-After`), then falls back from `gemini-3.8-flash` to `gemini-3.5-flash-lite`.
- **Gemini `400` / `401` / `403` / `404`:** Permanent errors are not retried; surface the exact status/message (without exposing `GEMINI_API_KEY`).
- **Missing Python dependencies:** Run `pip install -r requirements.txt` if `fitz` (`pymupdf`) or `docx` (`python-docx`) is missing.

---

## 6. Output Formatting

- **Exams:** Present a clean Markdown exam paper grouped by section (MCQs, Short Answer, Long Answer). Include answers, explanations, and `Source: Page(s) ...` only when requested (or in a collapsible/separate Answer Key section).
- **Study Plans:** Present a Markdown table of daily sessions (`Date`, `Subject`, `Topic`, `Duration`, `Task Type`, `Source Pages`) plus missing-topic warnings.
- **Lectures:** Present `Summary`, `Topics`, `Key Definitions & Formulas`, `Teacher-Mentioned Deadlines/Announcements`, and `Organized Notes` with `[MM:SS]` timestamps.

---

## 7. Supporting Files

- `scripts/extract_document.py` — PDF/DOCX text extractor and 500-word/75-overlap chunker.
- `scripts/examforge_cli.mjs` — Standalone Node.js CLI for Exam Generation, Summarization, Tutor Discussion, Study Planning, and Lecture Intelligence.
- `references/schemas.md` — Exact JSON schemas, allocation rules, and input templates.
- `references/hosted-api.md` — Guide for connecting to a hosted ExamForge + Supabase backend.
- `requirements.txt` — Python dependencies (`pymupdf`, `python-docx`).
- `.env.example` — Required and optional environment variables.
