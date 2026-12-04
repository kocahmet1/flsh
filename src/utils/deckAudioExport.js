import { Platform, Linking } from 'react-native';
import { ref as storageRef, uploadBytes, getDownloadURL, getMetadata } from 'firebase/storage';
import { ref as dbRef, update } from 'firebase/database';
import { auth, db, storage } from '../firebase/config';
import { isCloudEnabled } from '../repositories';
import { AUDIO_TYPES, cardHasAudio, mediaVersionKey } from './cardMedia';
import { cardKeyOf, loadCardMedia } from './cardMediaStore';
import { mergeMp3Segments } from './mp3Concat';

export const DECK_AUDIO_EXPORT_VERSION = 'v1';

export const DECK_AUDIO_PAUSES = {
  wordToDefinitionMs: 700,
  definitionToSentenceMs: 500,
  wordToSentenceMs: 700,
  betweenCardsMs: 1500,
  trailingSilenceMs: 400,
};

const FETCH_CONCURRENCY = 6;
const BASE64_LOOKUP = (() => {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const table = new Uint8Array(256);
  table.fill(255);
  for (let i = 0; i < chars.length; i++) {
    table[chars.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Decode a base64 string (with or without a data:audio/...;base64, prefix) into Uint8Array.
 */
export function base64ToUint8Array(input) {
  if (!input || typeof input !== 'string') {
    throw new Error('Invalid base64 audio input');
  }

  const stripped = input.includes(',') ? input.slice(input.indexOf(',') + 1) : input;
  const cleaned = stripped.replace(/\s+/g, '');

  if (typeof atob === 'function') {
    const binary = atob(cleaned);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  // Pure-JS fallback for environments without global atob
  const len = cleaned.length;
  let padding = 0;
  if (len >= 1 && cleaned[len - 1] === '=') padding += 1;
  if (len >= 2 && cleaned[len - 2] === '=') padding += 1;

  const byteLength = Math.floor((len * 3) / 4) - padding;
  const bytes = new Uint8Array(byteLength);
  let byteIndex = 0;

  for (let i = 0; i < len; i += 4) {
    const c1 = BASE64_LOOKUP[cleaned.charCodeAt(i)] ?? 0;
    const c2 = BASE64_LOOKUP[cleaned.charCodeAt(i + 1)] ?? 0;
    const c3 = cleaned[i + 2] === '=' ? 0 : (BASE64_LOOKUP[cleaned.charCodeAt(i + 2)] ?? 0);
    const c4 = cleaned[i + 3] === '=' ? 0 : (BASE64_LOOKUP[cleaned.charCodeAt(i + 3)] ?? 0);

    const triplet = (c1 << 18) | (c2 << 12) | (c3 << 6) | c4;
    if (byteIndex < byteLength) bytes[byteIndex++] = (triplet >> 16) & 0xff;
    if (byteIndex < byteLength) bytes[byteIndex++] = (triplet >> 8) & 0xff;
    if (byteIndex < byteLength) bytes[byteIndex++] = triplet & 0xff;
  }

  return bytes;
}

/**
 * Deterministic 64-bit hex fingerprint (dual FNV-1a) in pure JS.
 */
function hashString64(str) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;

  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);

    h2 ^= code ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }

  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;

  return (h1 >>> 0).toString(16).padStart(8, '0') + (h2 >>> 0).toString(16).padStart(8, '0');
}

function getNormalizedCards(deck) {
  if (!deck?.cards) return [];
  return Array.isArray(deck.cards) ? deck.cards : Object.values(deck.cards);
}

/**
 * Extract the ordered listening flow entries for a single card:
 * word -> definition -> sample sentence.
 * Supports both inline card fields and clips stored in the separate cardMedia node.
 */
export function getCardAudioEntries(card) {
  if (!card) return [];
  const entries = [];

  for (const type of AUDIO_TYPES) {
    if (!cardHasAudio(card, type)) continue;
    const url = card[`${type}AudioUrl`] || null;
    const data = card[`${type}AudioData`] || null;
    entries.push({
      type,
      url,
      data,
      isExternal: !url && !data,
    });
  }

  return entries;
}

/**
 * Inspect which cards in a deck will be included for the requested export mode ('all' | 'unknown').
 */
export function getExportScopeSummary(deck, mode = 'all') {
  const allCards = getNormalizedCards(deck);
  const scopeCards =
    mode === 'unknown' ? allCards.filter((card) => !card?.isKnown) : allCards;

  const cardsWithAudio = [];
  const cardsWithoutAudio = [];
  let totalClips = 0;

  for (const card of scopeCards) {
    const entries = getCardAudioEntries(card);
    if (entries.length > 0) {
      cardsWithAudio.push({ card, entries });
      totalClips += entries.length;
    } else {
      cardsWithoutAudio.push(card);
    }
  }

  const isSameAsAll = mode === 'all' || scopeCards.length === allCards.length;
  const effectiveMode = isSameAsAll ? 'all' : 'unknown';

  return {
    mode,
    effectiveMode,
    isSameAsAll,
    totalScopeCards: scopeCards.length,
    cardsWithAudio,
    cardsWithoutAudio,
    cardsWithAudioCount: cardsWithAudio.length,
    cardsWithoutAudioCount: cardsWithoutAudio.length,
    totalClips,
  };
}

/**
 * Fast fingerprint for potentially large base64 audio strings so signature computation
 * stays sub-millisecond even when a 50-card deck uses inline base64 fallback storage.
 */
function fingerprintInlinePayload(payload) {
  const len = payload.length;
  if (len <= 4096) {
    return `${len}:${hashString64(payload)}`;
  }

  const parts = [String(len), payload.slice(0, 512), payload.slice(len - 512)];
  const sampleCount = 32;
  const step = Math.floor((len - 1024) / sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const start = 512 + i * step;
    parts.push(payload.slice(start, start + 32));
  }
  return `${len}:${hashString64(parts.join('|'))}`;
}

/**
 * Compute a stable content signature for the exact sequence of audio clips to be merged.
 * Changes automatically whenever cards are added, removed, reordered, marked known/unknown
 * (in 'unknown' mode), or when any card's audio is regenerated.
 */
export function computeExportSignature(cardsWithAudio) {
  const parts = [
    DECK_AUDIO_EXPORT_VERSION,
    `${DECK_AUDIO_PAUSES.wordToDefinitionMs}-${DECK_AUDIO_PAUSES.definitionToSentenceMs}-${DECK_AUDIO_PAUSES.wordToSentenceMs}-${DECK_AUDIO_PAUSES.betweenCardsMs}-${DECK_AUDIO_PAUSES.trailingSilenceMs}`,
  ];

  for (const item of cardsWithAudio) {
    const entryKeys = item.entries.map((entry) => {
      if (entry.isExternal) {
        return `${entry.type}:ext:${cardKeyOf(item.card)}:${mediaVersionKey(item.card)}`;
      }
      if (entry.url && !entry.url.startsWith('data:')) {
        return `${entry.type}:u:${entry.url}`;
      }
      const inlinePayload = entry.data || entry.url || '';
      return `${entry.type}:d:${fingerprintInlinePayload(inlinePayload)}`;
    });
    parts.push(entryKeys.join(','));
  }

  return hashString64(parts.join('|'));
}

/**
 * Build a clean, readable MP3 filename for desktop and mobile downloads.
 */
export function buildMp3Filename(deckName, mode = 'all') {
  const rawName = String(deckName || 'vocab-deck').trim();
  const safeName = rawName
    .replace(/[\\/:*?"<>|]+/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');

  const base = safeName || 'vocab-deck';
  const suffix = mode === 'unknown' ? 'unknown-cards' : 'all-cards';
  return `${base}-${suffix}.mp3`;
}

function buildAsciiFilename(filename) {
  const turkishMap = {
    ç: 'c', Ç: 'C',
    ğ: 'g', Ğ: 'G',
    ı: 'i', İ: 'I',
    ö: 'o', Ö: 'O',
    ş: 's', Ş: 'S',
    ü: 'u', Ü: 'U',
  };

  const ascii = filename
    .replace(/[çÇğĞıİöÖşŞüÜ]/g, (ch) => turkishMap[ch] || ch)
    .normalize('NFKD')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/["\\;]/g, '')
    .trim();

  return ascii || 'deck-audio.mp3';
}

function buildContentDisposition(filename) {
  const asciiName = buildAsciiFilename(filename);
  const encodedUtf8 = encodeURIComponent(filename);
  return `attachment; filename="${asciiName}"; filename*=UTF-8''${encodedUtf8}`;
}

export function formatDuration(totalSeconds) {
  const seconds = Math.max(0, Math.round(Number(totalSeconds) || 0));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;

  if (hours > 0) {
    return `${hours}h ${minutes}m ${secs}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${String(secs).padStart(2, '0')}s`;
  }
  return `${secs}s`;
}

export function formatFileSize(bytes) {
  const num = Number(bytes) || 0;
  if (num < 1024) return `${num} B`;
  if (num < 1024 * 1024) return `${(num / 1024).toFixed(0)} KB`;
  return `${(num / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Determine the Firebase Storage paths used to cache a compiled deck MP3.
 * Uses the same 4-segment `audio/{deckId}/{folder}/{file}.mp3` hierarchy as card audio,
 * and shares the 'all' cache across forked copies via `forkedFrom.id` when available.
 */
export function getCompiledStoragePaths(deck, effectiveMode, signature) {
  const fileName = `${effectiveMode}_${signature}.mp3`;
  const ownDeckId = String(deck?.id || 'deck');
  const sharedSourceId =
    effectiveMode === 'all' && deck?.forkedFrom?.id ? String(deck.forkedFrom.id) : null;

  const primaryDeckId = sharedSourceId || ownDeckId;
  const primaryPath = `audio/${primaryDeckId}/compiled/${fileName}`;
  const fallbackPath = `audio/${ownDeckId}/compiled/${fileName}`;

  return {
    primaryPath,
    fallbackPath,
    hasSharedSource: Boolean(sharedSourceId && sharedSourceId !== ownDeckId),
  };
}

/**
 * Synchronously inspect the deck's cached MP3 status for a given mode ('all' | 'unknown').
 */
export function getCachedDeckAudioInfo(deck, mode = 'all') {
  const summary = getExportScopeSummary(deck, mode);
  if (summary.cardsWithAudioCount === 0) {
    return {
      summary,
      signature: null,
      isCached: false,
      cacheEntry: null,
    };
  }

  const signature = computeExportSignature(summary.cardsWithAudio);
  const compiledMap = deck?.compiledAudio || {};
  const candidates = summary.isSameAsAll
    ? [compiledMap[mode], compiledMap.all]
    : [compiledMap[mode]];

  const match = candidates.find(
    (entry) => entry && entry.signature === signature && typeof entry.url === 'string' && entry.url.length > 0
  );

  return {
    summary,
    signature,
    isCached: Boolean(match),
    cacheEntry: match || null,
  };
}

async function fetchRemoteAudioBytes(url, retries = 1) {
  let lastError = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} while downloading audio clip`);
      }
      const buffer = await response.arrayBuffer();
      return new Uint8Array(buffer);
    } catch (error) {
      lastError = error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
    }
  }

  throw lastError;
}

async function loadAudioEntryBytes(entry) {
  if (entry.data) {
    return base64ToUint8Array(entry.data);
  }
  if (entry.url) {
    if (entry.url.startsWith('data:')) {
      return base64ToUint8Array(entry.url);
    }
    return fetchRemoteAudioBytes(entry.url);
  }
  return null;
}

async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const currentIndex = nextIndex++;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const workerCount = Math.min(concurrency, items.length);
  const workers = [];
  for (let i = 0; i < workerCount; i++) {
    workers.push(runWorker());
  }

  await Promise.all(workers);
  return results;
}

async function lookupStorageCache(deck, effectiveMode, signature, summary) {
  if (!isCloudEnabled() || !storage) {
    return null;
  }

  const { primaryPath, fallbackPath } = getCompiledStoragePaths(deck, effectiveMode, signature);
  const pathsToCheck = primaryPath === fallbackPath ? [primaryPath] : [primaryPath, fallbackPath];

  for (const path of pathsToCheck) {
    try {
      const fileRef = storageRef(storage, path);
      const url = await getDownloadURL(fileRef);

      let fileSizeBytes = null;
      let durationSeconds = null;
      let cardCount = summary.cardsWithAudioCount;
      let clipCount = summary.totalClips;

      try {
        const meta = await getMetadata(fileRef);
        fileSizeBytes = meta?.size || null;
        if (meta?.customMetadata?.durationSeconds) {
          durationSeconds = Number(meta.customMetadata.durationSeconds) || null;
        }
        if (meta?.customMetadata?.cardCount) {
          cardCount = Number(meta.customMetadata.cardCount) || cardCount;
        }
        if (meta?.customMetadata?.clipCount) {
          clipCount = Number(meta.customMetadata.clipCount) || clipCount;
        }
      } catch {
        // Metadata read is optional
      }

      return {
        url,
        storagePath: path,
        signature,
        mode: effectiveMode,
        cardCount,
        totalDeckCards: summary.totalScopeCards,
        clipCount,
        durationSeconds,
        fileSizeBytes,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      // storage/object-not-found or permission error -> continue checking fallback / rebuild
      if (error?.code && error.code !== 'storage/object-not-found') {
        console.warn(`[deckAudioExport] Storage cache check skipped for ${path}:`, error.message);
      }
    }
  }

  return null;
}

async function saveCompiledCacheMetadata(deck, mode, isSameAsAll, cacheEntry) {
  if (!isCloudEnabled() || !db || !auth?.currentUser || !deck?.id) {
    return;
  }

  try {
    const uid = auth.currentUser.uid;
    const deckId = String(deck.id);
    const updates = {
      [`compiledAudio/${mode}`]: cacheEntry,
    };

    if (isSameAsAll && mode !== 'all') {
      updates['compiledAudio/all'] = cacheEntry;
    }

    const userDeckRef = dbRef(db, `users/${uid}/decks/${deckId}`);
    await update(userDeckRef, updates);

    // If this is a shared deck owned by the current user, also publish cache metadata publicly
    if (deck.isShared && deck.creatorId === uid) {
      try {
        const sharedDeckRef = dbRef(db, `decks/${deckId}`);
        await update(sharedDeckRef, updates);
      } catch (sharedErr) {
        console.warn('[deckAudioExport] Could not update shared deck cache metadata:', sharedErr.message);
      }
    }
  } catch (error) {
    console.warn('[deckAudioExport] Failed to save compiledAudio metadata to DB:', error.message);
  }
}

async function uploadCompiledMp3ToStorage(deck, effectiveMode, signature, filename, mergedResult, summary) {
  if (!isCloudEnabled() || !storage) {
    return null;
  }

  const { primaryPath, fallbackPath } = getCompiledStoragePaths(deck, effectiveMode, signature);
  const pathsToTry = primaryPath === fallbackPath ? [primaryPath] : [primaryPath, fallbackPath];
  const blob = new Blob([mergedResult.buffer], { type: 'audio/mpeg' });
  const metadata = {
    contentType: 'audio/mpeg',
    contentDisposition: buildContentDisposition(filename),
    cacheControl: 'public, max-age=31536000, immutable',
    customMetadata: {
      signature,
      mode: effectiveMode,
      cardCount: String(summary.cardsWithAudioCount),
      clipCount: String(mergedResult.audioClipCount),
      durationSeconds: String(Math.round(mergedResult.durationSeconds)),
    },
  };

  for (const path of pathsToTry) {
    try {
      const fileRef = storageRef(storage, path);
      await uploadBytes(fileRef, blob, metadata);
      const url = await getDownloadURL(fileRef);

      return {
        url,
        storagePath: path,
        signature,
        mode: effectiveMode,
        cardCount: summary.cardsWithAudioCount,
        totalDeckCards: summary.totalScopeCards,
        clipCount: mergedResult.audioClipCount,
        durationSeconds: Math.round(mergedResult.durationSeconds),
        fileSizeBytes: mergedResult.totalBytes,
        createdAt: new Date().toISOString(),
      };
    } catch (error) {
      console.warn(`[deckAudioExport] Upload failed for ${path}:`, error.message);
    }
  }

  return null;
}

/**
 * Synchronously trigger an anchor download click in web browsers.
 * Safe to invoke directly inside a click/press handler on strict mobile browsers (e.g. iOS Safari).
 */
export function clickDownloadLink(href, filename, isSameOrigin = true) {
  if (Platform.OS !== 'web' || typeof document === 'undefined' || !href) {
    return false;
  }

  const link = document.createElement('a');
  link.href = href;
  link.download = filename;
  link.rel = 'noopener noreferrer';
  if (!isSameOrigin) {
    link.target = '_blank';
  }
  link.style.display = 'none';

  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  return true;
}

/**
 * Trigger a real file download in desktop & mobile browsers (or open URL on native fallback).
 * Returns { objectUrl, blob, method } so the caller can reuse the Blob URL synchronously
 * for a "Save Again" tap and revoke it on modal close.
 */
export async function triggerMp3Download({ blob, downloadUrl, filename, existingObjectUrl = null }) {
  if (Platform.OS !== 'web' || typeof document === 'undefined') {
    if (downloadUrl) {
      await Linking.openURL(downloadUrl);
      return { objectUrl: null, blob: null, method: 'linking' };
    }
    throw new Error('MP3 download is supported in web browsers or when cloud caching is enabled.');
  }

  // Fast synchronous path when we already have a same-origin Object URL ready
  if (existingObjectUrl) {
    clickDownloadLink(existingObjectUrl, filename, true);
    return {
      objectUrl: existingObjectUrl,
      blob: blob || null,
      method: 'blob',
    };
  }

  let targetBlob = blob || null;
  let objectUrl = null;

  // For cached Firebase Storage URLs, fetch as a same-origin Blob so mobile/desktop browsers
  // honor the exact filename and trigger an actual download instead of opening a media tab.
  if (!targetBlob && downloadUrl) {
    try {
      const response = await fetch(downloadUrl);
      if (response.ok) {
        targetBlob = await response.blob();
      } else if (response.status === 404 || response.status === 410) {
        const staleError = new Error('Cached MP3 file was no longer found in cloud storage.');
        staleError.code = 'CACHE_STALE';
        throw staleError;
      }
    } catch (err) {
      if (err?.code === 'CACHE_STALE') {
        throw err;
      }
      console.warn('[deckAudioExport] Falling back to direct Storage URL download:', err.message);
    }
  }

  if (targetBlob && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
    objectUrl = URL.createObjectURL(targetBlob);
  }

  const href = objectUrl || downloadUrl;
  if (!href) {
    throw new Error('No downloadable MP3 source available.');
  }

  clickDownloadLink(href, filename, Boolean(objectUrl));

  return {
    objectUrl,
    blob: targetBlob,
    method: objectUrl ? 'blob' : 'direct_url',
  };
}

export function revokeDownloadObjectUrl(objectUrl) {
  if (objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Build (or fetch from Firebase Storage cache) a single continuous MP3 for a deck.
 * Flow per card: Word -> 700ms pause -> Definition -> 500ms pause -> Sample Sentence -> 1500ms pause -> Next Card.
 *
 * @param {Object} deck - Deck object with `id`, `name`, `cards`, optional `compiledAudio`, `forkedFrom`
 * @param {{
 *   mode?: 'all' | 'unknown',
 *   forceRebuild?: boolean,
 *   onProgress?: (progress: { stage: string, percent: number, message: string, current?: number, total?: number }) => void,
 * }} options
 */
export async function prepareDeckAudioMp3(deck, options = {}) {
  const { mode = 'all', forceRebuild = false, onProgress = null } = options;
  const report = (payload) => {
    if (typeof onProgress === 'function') {
      onProgress(payload);
    }
  };

  const { summary, signature, isCached, cacheEntry: dbCacheEntry } = getCachedDeckAudioInfo(deck, mode);

  if (summary.cardsWithAudioCount === 0) {
    const emptyMsg =
      mode === 'unknown'
        ? 'No unknown cards with audio found in this deck.'
        : 'No cards with audio found in this deck. Generate audio first.';
    throw new Error(emptyMsg);
  }

  const filename = buildMp3Filename(deck?.name, mode);

  // 1. Check DB-recorded cache and Firebase Storage cache (instant reuse across sessions & forked decks)
  if (!forceRebuild) {
    report({
      stage: 'checking_cache',
      percent: 10,
      message: 'Checking cloud cache...',
    });

    if (isCached && dbCacheEntry?.url) {
      report({
        stage: 'ready',
        percent: 100,
        message: 'Loaded cached MP3 from cloud!',
      });

      return {
        filename,
        mode,
        effectiveMode: summary.effectiveMode,
        signature,
        fromCache: true,
        cachedInCloud: true,
        downloadUrl: dbCacheEntry.url,
        blob: null,
        cardCount: dbCacheEntry.cardCount || summary.cardsWithAudioCount,
        totalScopeCards: summary.totalScopeCards,
        skippedCardsCount: summary.cardsWithoutAudioCount,
        clipCount: dbCacheEntry.clipCount || summary.totalClips,
        durationSeconds: dbCacheEntry.durationSeconds || null,
        fileSizeBytes: dbCacheEntry.fileSizeBytes || null,
        cacheEntry: dbCacheEntry,
      };
    }

    const storageHit = await lookupStorageCache(deck, summary.effectiveMode, signature, summary);
    if (storageHit?.url) {
      // Persist hit into user's deck DB metadata for zero-latency lookup next time
      void saveCompiledCacheMetadata(deck, mode, summary.isSameAsAll, storageHit);

      report({
        stage: 'ready',
        percent: 100,
        message: 'Found cached MP3 in cloud!',
      });

      return {
        filename,
        mode,
        effectiveMode: summary.effectiveMode,
        signature,
        fromCache: true,
        cachedInCloud: true,
        downloadUrl: storageHit.url,
        blob: null,
        cardCount: storageHit.cardCount || summary.cardsWithAudioCount,
        totalScopeCards: summary.totalScopeCards,
        skippedCardsCount: summary.cardsWithoutAudioCount,
        clipCount: storageHit.clipCount || summary.totalClips,
        durationSeconds: storageHit.durationSeconds || null,
        fileSizeBytes: storageHit.fileSizeBytes || null,
        cacheEntry: storageHit,
      };
    }
  }

  // 2. Cache miss: fetch all card audio clips with bounded concurrency
  const totalCards = summary.cardsWithAudioCount;
  let fetchedCards = 0;

  report({
    stage: 'fetching',
    current: 0,
    total: totalCards,
    percent: 15,
    message: `Loading card audio (0 / ${totalCards})...`,
  });

  const fetchedCardClips = await mapWithConcurrency(
    summary.cardsWithAudio,
    FETCH_CONCURRENCY,
    async (cardItem) => {
      const needsExternalMedia = cardItem.entries.some((entry) => entry.isExternal);
      const resolvedMedia = needsExternalMedia
        ? await loadCardMedia(deck?.id, cardItem.card)
        : null;

      const loadedEntries = [];
      for (const entry of cardItem.entries) {
        const sourceEntry =
          entry.isExternal && resolvedMedia
            ? {
                type: entry.type,
                url: resolvedMedia[`${entry.type}AudioUrl`] || null,
                data: resolvedMedia[`${entry.type}AudioData`] || null,
              }
            : entry;

        try {
          const bytes = await loadAudioEntryBytes(sourceEntry);
          if (bytes && bytes.length > 0) {
            loadedEntries.push({ type: entry.type, data: bytes });
          }
        } catch (err) {
          console.warn(
            `[deckAudioExport] Skipping ${entry.type} audio for "${cardItem.card?.front}":`,
            err.message
          );
        }
      }

      fetchedCards += 1;
      const fetchPercent = 15 + Math.round((fetchedCards / totalCards) * 60);
      report({
        stage: 'fetching',
        current: fetchedCards,
        total: totalCards,
        percent: fetchPercent,
        message: `Loading card audio (${fetchedCards} / ${totalCards})...`,
      });

      return {
        card: cardItem.card,
        clips: loadedEntries,
      };
    }
  );

  // 3. Assemble segments in listening order:
  //    Word -> 700ms -> Definition -> 500ms -> Sample Sentence -> 1500ms -> Next Card
  const segments = [];
  let includedCardsCount = 0;

  const nonEmptyCards = fetchedCardClips.filter((item) => item.clips.length > 0);
  if (nonEmptyCards.length === 0) {
    throw new Error(
      'Could not load any card audio files. Check your internet connection or Firebase Storage CORS settings.'
    );
  }

  for (let cardIdx = 0; cardIdx < nonEmptyCards.length; cardIdx++) {
    const { clips } = nonEmptyCards[cardIdx];
    includedCardsCount += 1;

    for (let clipIdx = 0; clipIdx < clips.length; clipIdx++) {
      const currentClip = clips[clipIdx];
      segments.push({ type: 'audio', data: currentClip.data });

      if (clipIdx < clips.length - 1) {
        const nextClip = clips[clipIdx + 1];
        let pauseMs = DECK_AUDIO_PAUSES.wordToDefinitionMs;
        if (currentClip.type === 'word' && nextClip.type === 'definition') {
          pauseMs = DECK_AUDIO_PAUSES.wordToDefinitionMs;
        } else if (currentClip.type === 'definition' && nextClip.type === 'sentence') {
          pauseMs = DECK_AUDIO_PAUSES.definitionToSentenceMs;
        } else if (currentClip.type === 'word' && nextClip.type === 'sentence') {
          pauseMs = DECK_AUDIO_PAUSES.wordToSentenceMs;
        }
        segments.push({ type: 'silence', durationMs: pauseMs });
      }
    }

    if (cardIdx < nonEmptyCards.length - 1) {
      segments.push({ type: 'silence', durationMs: DECK_AUDIO_PAUSES.betweenCardsMs });
    }
  }

  if (DECK_AUDIO_PAUSES.trailingSilenceMs > 0) {
    segments.push({ type: 'silence', durationMs: DECK_AUDIO_PAUSES.trailingSilenceMs });
  }

  // 4. Merge MP3 frames losslessly in memory
  report({
    stage: 'merging',
    percent: 80,
    message: 'Merging into a single MP3 file...',
  });

  const deckTitle = String(deck?.name || 'Vocab Deck').trim();
  const modeSuffix = mode === 'unknown' ? ' (Unknown Cards)' : ' (All Cards)';
  const merged = mergeMp3Segments(segments, {
    title: `${deckTitle}${modeSuffix}`,
    artist: 'Flashcards Audio',
    album: deckTitle,
  });

  const blob =
    typeof Blob !== 'undefined' ? new Blob([merged.buffer], { type: 'audio/mpeg' }) : null;

  // 5. Cache the compiled MP3 in Firebase Storage (only when all clips loaded cleanly; never blocks download)
  let uploadedCache = null;
  const allClipsLoaded = merged.audioClipCount === summary.totalClips;
  if (isCloudEnabled() && storage && allClipsLoaded) {
    report({
      stage: 'uploading',
      percent: 90,
      message: 'Caching MP3 in Firebase Storage...',
    });

    uploadedCache = await uploadCompiledMp3ToStorage(
      deck,
      summary.effectiveMode,
      signature,
      filename,
      merged,
      summary
    );

    if (uploadedCache) {
      await saveCompiledCacheMetadata(deck, mode, summary.isSameAsAll, uploadedCache);
    }
  } else if (!allClipsLoaded) {
    console.warn(
      `[deckAudioExport] Skipped cloud caching because ${summary.totalClips - merged.audioClipCount} clip(s) could not be loaded.`
    );
  }

  report({
    stage: 'ready',
    percent: 100,
    message: 'MP3 ready to download!',
  });

  return {
    filename,
    mode,
    effectiveMode: summary.effectiveMode,
    signature,
    fromCache: false,
    cachedInCloud: Boolean(uploadedCache),
    downloadUrl: uploadedCache?.url || null,
    blob,
    buffer: merged.buffer,
    cardCount: includedCardsCount,
    totalScopeCards: summary.totalScopeCards,
    skippedCardsCount: summary.totalScopeCards - includedCardsCount,
    clipCount: merged.audioClipCount,
    durationSeconds: Math.round(merged.durationSeconds),
    fileSizeBytes: merged.totalBytes,
    cacheEntry: uploadedCache,
  };
}
