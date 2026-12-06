#!/usr/bin/env python3
"""
ExamForge Standalone Document Extractor & Chunker.
Extracts page-indexed text from PDF (.pdf) and Word (.docx) files and splits
each page into overlapping 500-word chunks (75-word overlap) for RAG workflows.
"""

import argparse
import json
import os
import re
import sys
from io import BytesIO
from pathlib import Path

WORDS_PER_LOGICAL_PAGE = 400
DEFAULT_CHUNK_SIZE = 500
DEFAULT_CHUNK_OVERLAP = 75


def extract_pdf(file_bytes: bytes) -> dict:
    try:
        import pymupdf as fitz
    except ImportError:
        try:
            import fitz
        except ImportError as exc:
            raise RuntimeError("Missing dependency 'pymupdf'. Install with: pip install pymupdf") from exc

    try:
        document = fitz.open(stream=file_bytes, filetype="pdf")
    except Exception as open_err:
        raise ValueError(f"Failed to open PDF document: {open_err}")

    try:
        if document.is_encrypted or document.needs_pass:
            raise ValueError(
                "The uploaded PDF is password-protected or encrypted. Please remove password protection."
            )
        if len(document) == 0:
            raise ValueError("The uploaded PDF contains no pages.")

        pages = []
        total_text_parts = []

        for index, page in enumerate(document):
            try:
                text = page.get_text("text") or ""
            except Exception:
                text = ""
            text = text.strip()
            pages.append({
                "page_number": index + 1,
                "content": text,
                "word_count": len(text.split()) if text else 0,
            })
            if text:
                total_text_parts.append(text)

        full_text = "\n".join(total_text_parts).strip()
        total_words = len(full_text.split()) if full_text else 0
        if total_words == 0:
            raise ValueError(
                "No selectable text found in this PDF. It appears to be scanned/image-only—use OCR first."
            )

        return {
            "page_count": len(pages),
            "word_count": total_words,
            "character_count": len(full_text),
            "pages": pages,
        }
    finally:
        document.close()


def extract_docx(file_bytes: bytes) -> dict:
    try:
        from docx import Document
        from docx.text.paragraph import Paragraph
        from docx.table import Table
    except ImportError as exc:
        raise RuntimeError("Missing dependency 'python-docx'. Install with: pip install python-docx") from exc

    try:
        document = Document(BytesIO(file_bytes))
    except Exception as docx_err:
        raise ValueError(f"Failed to read Word (.docx) document: {docx_err}")

    pages = []
    current_page_paragraphs = []
    current_page_words = 0
    page_number = 1

    def flush_page():
        nonlocal current_page_paragraphs, current_page_words, page_number
        if current_page_paragraphs:
            page_text = "\n".join(current_page_paragraphs).strip()
            if page_text:
                pages.append({
                    "page_number": page_number,
                    "content": page_text,
                    "word_count": len(page_text.split()),
                })
                page_number += 1
            current_page_paragraphs = []
            current_page_words = 0

    for child in document.element.body.iterchildren():
        tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag

        if tag == "p":
            paragraph = Paragraph(child, document)
            has_page_break = any(
                "w:br" in run._r.xml and 'w:type="page"' in run._r.xml
                for run in paragraph.runs
            )
            text = paragraph.text.strip()
            if text:
                p_words = len(text.split())
                if current_page_words + p_words > WORDS_PER_LOGICAL_PAGE and current_page_words > 0:
                    flush_page()
                current_page_paragraphs.append(text)
                current_page_words += p_words
            if has_page_break:
                flush_page()

        elif tag == "tbl":
            table = Table(child, document)
            rows_text = []
            for row in table.rows:
                cells = [c.text.strip() for c in row.cells if c.text.strip()]
                if cells:
                    deduped = []
                    for cell in cells:
                        if not deduped or cell != deduped[-1]:
                            deduped.append(cell)
                    rows_text.append(" | ".join(deduped))
            if rows_text:
                table_text = "\n".join(rows_text)
                t_words = len(table_text.split())
                if current_page_words + t_words > WORDS_PER_LOGICAL_PAGE and current_page_words > 0:
                    flush_page()
                current_page_paragraphs.append(table_text)
                current_page_words += t_words

    flush_page()
    all_content = "\n".join(p["content"] for p in pages if p["content"]).strip()
    total_words = sum(p["word_count"] for p in pages)
    if total_words == 0:
        raise ValueError("The uploaded Word (.docx) document contains no readable text.")

    return {
        "page_count": len(pages),
        "word_count": total_words,
        "character_count": len(all_content),
        "pages": pages,
    }


def normalize_text(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def chunk_pages(pages: list, chunk_size: int = DEFAULT_CHUNK_SIZE, overlap: int = DEFAULT_CHUNK_OVERLAP) -> list:
    step = chunk_size - overlap
    if step <= 0:
        raise ValueError("Chunk overlap must be smaller than chunk size.")

    chunks = []
    chunk_index = 0
    for page in pages:
        normalized = normalize_text(page.get("content", ""))
        if not normalized:
            continue
        words = normalized.split()
        if len(words) <= chunk_size:
            chunks.append({
                "page_number": page["page_number"],
                "chunk_index": chunk_index,
                "content": normalized,
                "word_count": len(words),
            })
            chunk_index += 1
            continue

        for start in range(0, len(words), step):
            slice_words = words[start : start + chunk_size]
            if not slice_words:
                break
            chunks.append({
                "page_number": page["page_number"],
                "chunk_index": chunk_index,
                "content": " ".join(slice_words),
                "word_count": len(slice_words),
            })
            chunk_index += 1
            if start + chunk_size >= len(words):
                break
    return chunks


def main():
    parser = argparse.ArgumentParser(description="Extract and chunk PDF/DOCX study materials for ExamForge.")
    parser.add_argument("--files", nargs="+", required=True, help="Paths to .pdf or .docx files")
    parser.add_argument("--out", help="Optional output JSON file path (prints to stdout if omitted)")
    args = parser.parse_args()

    documents = []
    for file_path_str in args.files:
        p = Path(file_path_str)
        if not p.is_file():
            print(f"Error: File not found: {file_path_str}", file=sys.stderr)
            sys.exit(1)

        ext = p.suffix.lower()
        file_bytes = p.read_bytes()
        if ext == ".pdf":
            extracted = extract_pdf(file_bytes)
        elif ext == ".docx":
            extracted = extract_docx(file_bytes)
        else:
            print(f"Error: Unsupported file type '{ext}'. Only .pdf and .docx are supported.", file=sys.stderr)
            sys.exit(1)

        chunks = chunk_pages(extracted["pages"])
        documents.append({
            "filename": p.name,
            "file_type": ext.lstrip("."),
            "page_count": extracted["page_count"],
            "word_count": extracted["word_count"],
            "character_count": extracted["character_count"],
            "chunks": chunks,
        })

    output = {"documents": documents}
    serialized = json.dumps(output, indent=2, ensure_ascii=False)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        Path(args.out).write_text(serialized, encoding="utf-8")
        print(f"Extracted {len(documents)} document(s) -> {args.out}")
    else:
        print(serialized)


if __name__ == "__main__":
    main()
