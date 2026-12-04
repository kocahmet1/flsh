import defaultDeckMedia from '../../data/default-deck-media.json';
import {
  createId3v2Tag,
  createSilentMp3Buffer,
  extractMp3Frames,
  mergeMp3Segments,
  skipId3v2Header,
} from '../mp3Concat';

const mockUploadBytes = jest.fn();
const mockGetDownloadURL = jest.fn();
const mockGetMetadata = jest.fn();
const mockStorageRef = jest.fn((_storage, path) => ({ fullPath: path }));
const mockDbRef = jest.fn((_db, path) => ({ path }));
const mockDbGet = jest.fn();
const mockDbUpdate = jest.fn();
let mockCloudEnabled = true;

jest.mock('react-native', () => ({
  Platform: { OS: 'web' },
  Linking: { openURL: jest.fn() },
}));

jest.mock('firebase/storage', () => ({
  ref: (...args) => mockStorageRef(...args),
  uploadBytes: (...args) => mockUploadBytes(...args),
  getDownloadURL: (...args) => mockGetDownloadURL(...args),
  getMetadata: (...args) => mockGetMetadata(...args),
}));

jest.mock('firebase/database', () => ({
  get: (...args) => mockDbGet(...args),
  ref: (...args) => mockDbRef(...args),
  update: (...args) => mockDbUpdate(...args),
}));

jest.mock('../../firebase/config', () => ({
  auth: { currentUser: { uid: 'student-123' } },
  db: { __mockDb: true },
  storage: { __mockStorage: true },
}));

jest.mock('../../repositories', () => ({
  isCloudEnabled: () => mockCloudEnabled,
}));

const {
  base64ToUint8Array,
  buildMp3Filename,
  computeExportSignature,
  formatDuration,
  formatFileSize,
  getCachedDeckAudioInfo,
  getCompiledStoragePaths,
  getExportScopeSummary,
  prepareDeckAudioMp3,
  triggerMp3Download,
} = require('../deckAudioExport');

function buildCardsFromDefaultMedia(count = 5) {
  const entries = Object.entries(defaultDeckMedia.cards).slice(0, count);
  return entries.map(([word, media], idx) => ({
    id: `card_${idx + 1}`,
    front: word,
    back: `Definition for ${word}`,
    sampleSentence: `Sample sentence for ${word}.`,
    isKnown: false,
    wordAudioUrl: media.audio.word,
    definitionAudioUrl: media.audio.definition,
    sentenceAudioUrl: media.audio.sentence,
  }));
}

describe('mp3Concat', () => {
  it('extracts every frame cleanly from real OpenAI TTS MP3 clips', () => {
    const firstWordUri = defaultDeckMedia.cards.colleague.audio.word;
    const rawBytes = base64ToUint8Array(firstWordUri);
    const extracted = extractMp3Frames(rawBytes);

    expect(extracted.frameCount).toBe(24);
    expect(extracted.totalBytes).toBe(rawBytes.length);
    expect(extracted.format).toMatchObject({
      versionBits: 2,
      layerBits: 1,
      bitrateKbps: 160,
      sampleRate: 24000,
      channelMode: 3,
      samplesPerFrame: 576,
    });
  });

  it('strips leading ID3v2 tags, trailing ID3v1 tags, and Xing frames before merging', () => {
    const rawBytes = base64ToUint8Array(defaultDeckMedia.cards.colleague.audio.word);
    const id3v2 = createId3v2Tag({ title: 'Old Title', artist: 'Old Artist' });

    // Create a fake Xing metadata frame matching MPEG-2 160kbps 24kHz mono (480 bytes)
    const xingFrame = new Uint8Array(480);
    xingFrame.set(rawBytes.subarray(0, 4), 0);
    // MPEG-2 mono side info is 9 bytes => Xing starts at 4 + 9 = 13
    xingFrame[13] = 'X'.charCodeAt(0);
    xingFrame[14] = 'i'.charCodeAt(0);
    xingFrame[15] = 'n'.charCodeAt(0);
    xingFrame[16] = 'g'.charCodeAt(0);

    // Trailing 128-byte ID3v1 tag
    const id3v1 = new Uint8Array(128);
    id3v1[0] = 'T'.charCodeAt(0);
    id3v1[1] = 'A'.charCodeAt(0);
    id3v1[2] = 'G'.charCodeAt(0);

    const wrapped = new Uint8Array(id3v2.length + xingFrame.length + rawBytes.length + id3v1.length);
    let pos = 0;
    wrapped.set(id3v2, pos);
    pos += id3v2.length;
    wrapped.set(xingFrame, pos);
    pos += xingFrame.length;
    wrapped.set(rawBytes, pos);
    pos += rawBytes.length;
    wrapped.set(id3v1, pos);

    const extracted = extractMp3Frames(wrapped);
    expect(extracted.frameCount).toBe(24);
    expect(extracted.totalBytes).toBe(rawBytes.length);
  });

  it('merges audio clips and silence pauses into a continuous valid MP3 with ID3v2.3 metadata', () => {
    const word = base64ToUint8Array(defaultDeckMedia.cards.colleague.audio.word);
    const def = base64ToUint8Array(defaultDeckMedia.cards.colleague.audio.definition);
    const sent = base64ToUint8Array(defaultDeckMedia.cards.colleague.audio.sentence);

    const merged = mergeMp3Segments(
      [
        { type: 'audio', data: word },
        { type: 'silence', durationMs: 700 },
        { type: 'audio', data: def },
        { type: 'silence', durationMs: 500 },
        { type: 'audio', data: sent },
        { type: 'silence', durationMs: 400 },
      ],
      {
        title: 'Türkçe Başlık — ŞĞÜİÖÇ',
        artist: 'Flashcards Audio',
        album: 'SAT Kelimeleri',
      }
    );

    expect(merged.audioClipCount).toBe(3);
    expect(merged.buffer[0]).toBe(0x49); // 'I'
    expect(merged.buffer[1]).toBe(0x44); // 'D'
    expect(merged.buffer[2]).toBe(0x33); // '3'

    const audioStart = skipId3v2Header(merged.buffer);
    expect(audioStart).toBeGreaterThan(10);

    // Re-parse the entire merged buffer to guarantee every single byte after ID3v2 is a valid MP3 frame
    const reparsed = extractMp3Frames(merged.buffer);
    expect(reparsed.frameCount).toBe(merged.totalFrames);
    expect(reparsed.totalBytes).toBe(merged.buffer.length - audioStart);

    // Check expected frame math:
    // word (24) + 700ms silence (29) + def (190) + 500ms silence (21) + sent (153) + 400ms silence (17) = 434 frames
    const silence700 = createSilentMp3Buffer(merged.format, 700);
    const silence500 = createSilentMp3Buffer(merged.format, 500);
    const silence400 = createSilentMp3Buffer(merged.format, 400);
    expect(merged.totalFrames).toBe(
      24 + silence700.frameCount + 190 + silence500.frameCount + 153 + silence400.frameCount
    );
  });
});

describe('deckAudioExport', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCloudEnabled = true;
    mockUploadBytes.mockResolvedValue({});
    mockGetDownloadURL.mockRejectedValue({ code: 'storage/object-not-found', message: 'Not found' });
    mockGetMetadata.mockResolvedValue({ size: 123456, customMetadata: {} });
    mockDbGet.mockResolvedValue({ val: () => null });
    mockDbUpdate.mockResolvedValue(undefined);
  });

  it('computes scope summaries and signatures accurately for all vs unknown cards', () => {
    const cards = buildCardsFromDefaultMedia(4);
    cards[0].isKnown = true;
    cards[3].wordAudioUrl = null;
    cards[3].definitionAudioUrl = null;
    cards[3].sentenceAudioUrl = null;

    const deck = { id: 'deck-1', name: 'SAT Set', cards };

    const allSummary = getExportScopeSummary(deck, 'all');
    expect(allSummary.totalScopeCards).toBe(4);
    expect(allSummary.cardsWithAudioCount).toBe(3);
    expect(allSummary.cardsWithoutAudioCount).toBe(1);
    expect(allSummary.effectiveMode).toBe('all');

    const unknownSummary = getExportScopeSummary(deck, 'unknown');
    expect(unknownSummary.totalScopeCards).toBe(3);
    expect(unknownSummary.cardsWithAudioCount).toBe(2);
    expect(unknownSummary.cardsWithoutAudioCount).toBe(1);
    expect(unknownSummary.effectiveMode).toBe('unknown');

    const sigAll = computeExportSignature(allSummary.cardsWithAudio);
    const sigUnknown = computeExportSignature(unknownSummary.cardsWithAudio);
    expect(sigAll).not.toBe(sigUnknown);

    // When all cards are unknown, unknown shares the exact same signature and effectiveMode as all
    cards[0].isKnown = false;
    const unknownWhenAllUnknown = getExportScopeSummary(deck, 'unknown');
    expect(unknownWhenAllUnknown.isSameAsAll).toBe(true);
    expect(unknownWhenAllUnknown.effectiveMode).toBe('all');
    expect(computeExportSignature(unknownWhenAllUnknown.cardsWithAudio)).toBe(sigAll);
  });

  it('builds clean filenames, durations, file sizes, and shared storage paths', () => {
    expect(buildMp3Filename('SAT Vocab: Week 1 / Core', 'all')).toBe('SAT-Vocab-Week-1-Core-all-cards.mp3');
    expect(buildMp3Filename('İngilizce Kelimeler', 'unknown')).toBe('İngilizce-Kelimeler-unknown-cards.mp3');
    expect(formatDuration(45)).toBe('45s');
    expect(formatDuration(754)).toBe('12m 34s');
    expect(formatDuration(3665)).toBe('1h 1m 5s');
    expect(formatFileSize(15 * 1024 * 1024)).toBe('15.0 MB');

    const forkedDeck = { id: 'student-deck-9', forkedFrom: { id: 'teacher-deck-1' } };
    expect(getCompiledStoragePaths(forkedDeck, 'all', 'abc123')).toEqual({
      primaryPath: 'audio/teacher-deck-1/compiled/all_abc123.mp3',
      fallbackPath: 'audio/student-deck-9/compiled/all_abc123.mp3',
      hasSharedSource: true,
    });
    expect(getCompiledStoragePaths(forkedDeck, 'unknown', 'def456')).toEqual({
      primaryPath: 'audio/student-deck-9/compiled/unknown_def456.mp3',
      fallbackPath: 'audio/student-deck-9/compiled/unknown_def456.mp3',
      hasSharedSource: false,
    });
  });

  it('merges all 50 real cards, uploads to Firebase Storage cache, and persists DB cache metadata', async () => {
    const cards = buildCardsFromDefaultMedia(50);
    const deck = { id: 'deck-50', name: 'SAT Vocab Starter Set', cards };

    // First lookup misses in Storage, then upload succeeds and getDownloadURL returns the cached URL
    mockGetDownloadURL
      .mockRejectedValueOnce({ code: 'storage/object-not-found', message: 'Not found' })
      .mockResolvedValueOnce('https://firebasestorage.googleapis.com/v0/b/test/o/compiled.mp3');

    const progressStages = [];
    const result = await prepareDeckAudioMp3(deck, {
      mode: 'all',
      onProgress: (p) => progressStages.push(p.stage),
    });

    expect(result.fromCache).toBe(false);
    expect(result.cachedInCloud).toBe(true);
    expect(result.cardCount).toBe(50);
    expect(result.clipCount).toBe(150);
    expect(result.durationSeconds).toBeGreaterThan(400); // ~8-9 minutes for 50 cards + pauses
    expect(result.fileSizeBytes).toBeGreaterThan(8_000_000);
    expect(result.downloadUrl).toBe('https://firebasestorage.googleapis.com/v0/b/test/o/compiled.mp3');

    // Verify merged buffer is 100% valid MP3 frames
    const reparsed = extractMp3Frames(result.buffer);
    const id3Offset = skipId3v2Header(result.buffer);
    expect(reparsed.totalBytes).toBe(result.buffer.length - id3Offset);

    // Verify Firebase Storage upload & Realtime DB cache metadata update
    expect(mockUploadBytes).toHaveBeenCalledTimes(1);
    const [, , uploadMetadata] = mockUploadBytes.mock.calls[0];
    expect(uploadMetadata.contentType).toBe('audio/mpeg');
    expect(uploadMetadata.contentDisposition).toContain('attachment;');
    expect(mockDbUpdate).toHaveBeenCalledTimes(1);
    expect(progressStages).toContain('checking_cache');
    expect(progressStages).toContain('fetching');
    expect(progressStages).toContain('merging');
    expect(progressStages).toContain('uploading');
    expect(progressStages[progressStages.length - 1]).toBe('ready');
  });

  it('returns instantly from DB cache when deck.compiledAudio signature matches', async () => {
    const cards = buildCardsFromDefaultMedia(3);
    const summary = getExportScopeSummary({ cards }, 'all');
    const signature = computeExportSignature(summary.cardsWithAudio);

    const deck = {
      id: 'deck-cached',
      name: 'Cached Deck',
      cards,
      compiledAudio: {
        all: {
          url: 'https://firebasestorage.googleapis.com/cached-all.mp3',
          signature,
          cardCount: 3,
          clipCount: 9,
          durationSeconds: 32,
          fileSizeBytes: 640000,
        },
      },
    };

    const cachedInfo = getCachedDeckAudioInfo(deck, 'all');
    expect(cachedInfo.isCached).toBe(true);

    const result = await prepareDeckAudioMp3(deck, { mode: 'all' });
    expect(result.fromCache).toBe(true);
    expect(result.downloadUrl).toBe('https://firebasestorage.googleapis.com/cached-all.mp3');
    expect(result.durationSeconds).toBe(32);
    expect(mockUploadBytes).not.toHaveBeenCalled();
    expect(mockGetDownloadURL).not.toHaveBeenCalled();
  });

  it('reuses shared Firebase Storage cache across forked student decks', async () => {
    const cards = buildCardsFromDefaultMedia(3);
    const deck = {
      id: 'student-fork-42',
      name: 'Teacher SAT Deck',
      forkedFrom: { id: 'teacher-master-1' },
      cards,
    };

    mockGetDownloadURL.mockResolvedValueOnce(
      'https://firebasestorage.googleapis.com/teacher-compiled.mp3'
    );
    mockGetMetadata.mockResolvedValueOnce({
      size: 550000,
      customMetadata: {
        durationSeconds: '28',
        cardCount: '3',
        clipCount: '9',
      },
    });

    const result = await prepareDeckAudioMp3(deck, { mode: 'all' });
    expect(result.fromCache).toBe(true);
    expect(result.downloadUrl).toBe('https://firebasestorage.googleapis.com/teacher-compiled.mp3');
    expect(result.durationSeconds).toBe(28);
    expect(result.fileSizeBytes).toBe(550000);
    expect(mockStorageRef).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringMatching(/^audio\/teacher-master-1\/compiled\/all_[0-9a-f]{16}\.mp3$/)
    );
    expect(mockUploadBytes).not.toHaveBeenCalled();
    expect(mockDbUpdate).toHaveBeenCalledTimes(1);
  });

  it('still delivers the merged MP3 even if Firebase Storage upload fails', async () => {
    const cards = buildCardsFromDefaultMedia(2);
    const deck = { id: 'deck-offline-upload', name: 'Resilient Deck', cards };

    mockUploadBytes.mockRejectedValue(new Error('storage/unauthorized'));

    const result = await prepareDeckAudioMp3(deck, { mode: 'all' });
    expect(result.fromCache).toBe(false);
    expect(result.cachedInCloud).toBe(false);
    expect(result.buffer.length).toBeGreaterThan(10000);
    expect(result.cardCount).toBe(2);
    expect(result.clipCount).toBe(6);
  });

  it('filters strictly to unknown cards in unknown mode', async () => {
    const cards = buildCardsFromDefaultMedia(4);
    cards[0].isKnown = true;
    cards[2].isKnown = true;
    const deck = { id: 'deck-unknown', name: 'Mixed Deck', cards };

    mockGetDownloadURL
      .mockRejectedValueOnce({ code: 'storage/object-not-found' })
      .mockResolvedValueOnce('https://firebasestorage.googleapis.com/unknown-only.mp3');

    const result = await prepareDeckAudioMp3(deck, { mode: 'unknown' });
    expect(result.mode).toBe('unknown');
    expect(result.cardCount).toBe(2);
    expect(result.clipCount).toBe(6);
    expect(result.filename).toBe('Mixed-Deck-unknown-cards.mp3');
  });

  it('loads and merges audio stored in the external cardMedia node', async () => {
    const colleagueAudio = defaultDeckMedia.cards.colleague.audio;
    const deck = {
      id: 'deck-ext-media',
      name: 'Separated Media Deck',
      cards: [
        {
          id: 'card_ext_1',
          _dbId: 'card_ext_1',
          front: 'colleague',
          back: 'iş arkadaşı',
          sampleSentence: 'She met her colleague.',
          isKnown: false,
          audioGeneratedAt: '2026-01-01T00:00:00.000Z',
          media: {
            wordAudioData: true,
            definitionAudioData: true,
            sentenceAudioData: true,
          },
        },
      ],
    };

    const summary = getExportScopeSummary(deck, 'all');
    expect(summary.cardsWithAudioCount).toBe(1);
    expect(summary.totalClips).toBe(3);

    mockDbGet.mockResolvedValueOnce({
      val: () => ({
        wordAudioData: colleagueAudio.word,
        definitionAudioData: colleagueAudio.definition,
        sentenceAudioData: colleagueAudio.sentence,
      }),
    });
    mockGetDownloadURL
      .mockRejectedValueOnce({ code: 'storage/object-not-found' })
      .mockResolvedValueOnce('https://firebasestorage.googleapis.com/ext-compiled.mp3');

    const result = await prepareDeckAudioMp3(deck, { mode: 'all' });
    expect(result.cardCount).toBe(1);
    expect(result.clipCount).toBe(3);
    expect(result.cachedInCloud).toBe(true);
    expect(mockDbRef).toHaveBeenCalledWith(
      expect.anything(),
      'users/student-123/cardMedia/deck-ext-media/card_ext_1'
    );

    const reparsed = extractMp3Frames(result.buffer);
    const id3Offset = skipId3v2Header(result.buffer);
    expect(reparsed.totalBytes).toBe(result.buffer.length - id3Offset);
  });

  it('signals CACHE_STALE when a cached Storage URL returns 404 during browser download', async () => {
    const originalFetch = global.fetch;
    const originalDocument = global.document;
    global.document = {
      createElement: jest.fn(),
      body: { appendChild: jest.fn(), removeChild: jest.fn() },
    };
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 });

    try {
      await expect(
        triggerMp3Download({
          blob: null,
          downloadUrl: 'https://firebasestorage.googleapis.com/deleted.mp3',
          filename: 'deck-all-cards.mp3',
        })
      ).rejects.toMatchObject({ code: 'CACHE_STALE' });
    } finally {
      global.fetch = originalFetch;
      global.document = originalDocument;
    }
  });
});
