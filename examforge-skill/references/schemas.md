# ExamForge Schemas & Input Templates

## 1. Exam Generation Output Schema (`examResponseSchema`)
```json
{
  "totalQuestions": 10,
  "difficulty": "medium",
  "questions": [
    {
      "type": "mcq | short | long",
      "question": "Question text",
      "options": ["A) ...", "B) ...", "C) ...", "D) ..."],
      "correctAnswer": "A) ...",
      "answer": "Detailed model answer",
      "explanation": "Why this answer is correct based on source pages",
      "sourcePages": [1, 2]
    }
  ]
}
```
- **Proportional Allocation:** When multiple documents are provided, `examforge_cli.mjs` uses the **Largest Remainder Method** weighted by `word_count` so `sum(documentQuestions) === totalQuestions` and `mcq + short + long === totalQuestions`.

---

## 2. Study Planner Input Template (`--config planner_input.json`)
```json
{
  "title": "Finals Preparation",
  "dailyStudyHours": 3,
  "preferredDays": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
  "exams": [
    {
      "examName": "Physics Midterm",
      "subject": "Physics",
      "examDate": "2026-12-20",
      "testType": "Midterm",
      "difficultyLevel": "Medium",
      "syllabus": "Thermodynamics, Heat Engines, Entropy",
      "includedChapters": "Chapters 4-6"
    }
  ]
}
```

---

## 3. Lecture Intelligence Output Schema
```json
{
  "title": "Lecture Topic Title",
  "summary": "3-5 sentence overview",
  "transcript": [
    { "start": "00:00", "timestamp": "00:00", "speaker": "Teacher", "text": "..." }
  ],
  "raw_transcript": "Continuous transcript",
  "topics": [{ "topic": "...", "subtopics": ["..."], "summary": "..." }],
  "definitions": [{ "term": "...", "definition": "...", "timestamp": "MM:SS", "context": "..." }],
  "examples": [{ "concept": "...", "example": "...", "timestamp": "MM:SS" }],
  "formulas_and_concepts": [{ "concept": "...", "formula": "...", "explanation": "...", "key_points": ["..."] }],
  "questions_discussed": [{ "question": "...", "answer_or_discussion": "...", "timestamp": "MM:SS" }],
  "non_academic": [{ "category": "announcement | deadline | casual_talk | assignment", "text": "...", "timestamp": "MM:SS" }],
  "organized_notes": "Comprehensive Markdown study guide"
}
```
