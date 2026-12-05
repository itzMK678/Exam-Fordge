import { supabase } from "./supabase.service.js";
import { env } from "../config/env.js";
import { generateQueryEmbedding } from "./gemini.service.js";

/**
 * Retrieve and assemble context chunks for a document.
 * Safely caps total words to prevent overflowing Gemini context limits.
 */
export async function retrieveContext({
  documentId,
  focusTopics = "",
  topK,
}) {
  if (!documentId) {
    throw new Error("Document ID is required.");
  }

  // --------------------------------------------------------
  // 1. Get document chunks ordered by chunk index
  // --------------------------------------------------------
  const { data: chunks, error } = await supabase
    .from("document_chunks")
    .select("document_id, page_number, chunk_index, content, word_count")
    .eq("document_id", documentId)
    .order("chunk_index", { ascending: true });

  if (error) {
    throw new Error(`Failed to retrieve document chunks: ${error.message}`);
  }

  if (!chunks || !chunks.length) {
    throw new Error("No chunks found for this document.");
  }

  // --------------------------------------------------------
  // 2. Filter / Sample chunks if document exceeds budget
  // --------------------------------------------------------
  let selectedChunks = chunks;
  const maxWords = env.maxRAGWords || 35000;

  const totalWords = chunks.reduce(
    (sum, c) => sum + (c.word_count || c.content.split(/\s+/).length),
    0
  );

  // If focusTopics are specified and document is large, prioritize chunks containing topic keywords
  const topicKeywords = focusTopics
    ? focusTopics
        .toLowerCase()
        .split(/[,\s]+/)
        .map((k) => k.trim())
        .filter((k) => k.length > 2)
    : [];

  if (totalWords > maxWords || (topK && chunks.length > topK)) {
    const limit = topK || Math.ceil(maxWords / (env.maxChunkWordCount || 500));

    // Attempt semantic vector search via pgvector RPC when focusTopics are provided
    const semanticScores = new Map();
    if (focusTopics && focusTopics.trim()) {
      try {
        const queryEmbedding = await generateQueryEmbedding(focusTopics);
        if (queryEmbedding) {
          const { data: vectorMatches, error: rpcError } = await supabase.rpc(
            "match_document_chunks",
            {
              p_document_id: documentId,
              p_query_embedding: queryEmbedding,
              p_match_count: limit,
            }
          );

          if (!rpcError && Array.isArray(vectorMatches)) {
            for (const match of vectorMatches) {
              semanticScores.set(match.chunk_index, Number(match.similarity) || 0);
            }
          }
        }
      } catch (vecErr) {
        console.warn("[RAG] Vector search fallback to keyword matching:", vecErr.message);
      }
    }

    // Hybrid scoring: combine semantic similarity (when available) + keyword match count
    const scored = chunks.map((chunk) => {
      const lower = chunk.content.toLowerCase();
      let keywordHits = 0;
      for (const kw of topicKeywords) {
        if (lower.includes(kw)) {
          keywordHits++;
        }
      }
      const vecScore = semanticScores.get(chunk.chunk_index) || 0;
      const hybridScore = vecScore * 10 + keywordHits;
      return { chunk, score: hybridScore };
    });

    if (topicKeywords.length > 0 || semanticScores.size > 0) {
      // Sort with highest hybrid score first, then preserve original reading flow
      scored.sort((a, b) => b.score - a.score);
      const topSelected = scored.slice(0, limit).map((s) => s.chunk);
      topSelected.sort((a, b) => a.chunk_index - b.chunk_index);
      selectedChunks = topSelected;
    } else {
      // Evenly sample chunks across the whole document so every section is covered
      const targetCount = limit;
      const step = chunks.length / targetCount;
      const sampled = [];
      for (let i = 0; i < targetCount && Math.floor(i * step) < chunks.length; i++) {
        sampled.push(chunks[Math.floor(i * step)]);
      }
      selectedChunks = sampled;
    }
  }

  // --------------------------------------------------------
  // 3. Build formatted context
  // --------------------------------------------------------
  const context = selectedChunks
    .map((chunk, index) => {
      return [
        `SOURCE ${index + 1}`,
        `Page: ${chunk.page_number}`,
        chunk.content,
      ].join("\n");
    })
    .join("\n\n");

  return {
    chunks: selectedChunks,
    context,
  };
}