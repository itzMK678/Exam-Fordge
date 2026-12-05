import { supabase } from "./supabase.service.js";
import { generateEmbeddings } from "./gemini.service.js";

const INSERT_BATCH_SIZE = 100;
/**
 * Save document chunks in batched inserts with vector embeddings and rollback protection.
 */
export async function saveDocumentChunks(documentId, chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return [];
  }

  const contents = chunks.map((chunk) => String(chunk.content || "").trim());
  const embeddings = await generateEmbeddings(contents, "RETRIEVAL_DOCUMENT");

  const rows = chunks.map((chunk, idx) => {
    const row = {
      document_id: documentId,
      page_number: Number(chunk.page_number) || 1,
      chunk_index: Number(chunk.chunk_index) || 0,
      content: contents[idx],
      word_count: Number(chunk.word_count) || 0,
    };
    if (Array.isArray(embeddings[idx])) {
      row.embedding = embeddings[idx];
    }
    return row;
  });

  const allInserted = [];
  let includeEmbedding = rows.some((r) => Array.isArray(r.embedding));

  for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
    const batch = rows.slice(i, i + INSERT_BATCH_SIZE).map((r) => {
      if (includeEmbedding) return r;
      const { embedding, ...rest } = r;
      return rest;
    });

    let { data, error } = await supabase
      .from("document_chunks")
      .insert(batch)
      .select("id, chunk_index, page_number");

    // Backward compatibility if pgvector migration hasn't been applied yet
    if (error && includeEmbedding && error.message?.toLowerCase().includes("embedding")) {
      console.warn("[Vector Service] 'embedding' column not found in document_chunks; falling back to text-only insert.");
      includeEmbedding = false;
      const fallbackBatch = batch.map(({ embedding, ...rest }) => rest);
      const retry = await supabase
        .from("document_chunks")
        .insert(fallbackBatch)
        .select("id, chunk_index, page_number");
      data = retry.data;
      error = retry.error;
    }

    if (error) {
      // Clean up already inserted chunks from previous batches if one fails
      await deleteDocumentChunks(documentId).catch(() => {});
      throw new Error(
        `Failed to save document chunks (batch ${Math.floor(i / INSERT_BATCH_SIZE) + 1} of ${Math.ceil(rows.length / INSERT_BATCH_SIZE)}): ${error.message}`
      );
    }

    if (data) {
      allInserted.push(...data);
    }
  }

  return allInserted;
}

/**
 * Remove all chunks belonging to a document.
 */
export async function deleteDocumentChunks(documentId) {
  if (!documentId) return;

  const { error } = await supabase
    .from("document_chunks")
    .delete()
    .eq("document_id", documentId);

  if (error) {
    console.error(`Failed to delete chunks for document ${documentId}:`, error.message);
    throw new Error(`Failed to delete document chunks: ${error.message}`);
  }
}