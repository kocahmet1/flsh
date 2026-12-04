/**
 * Pure-JavaScript MP3 frame parser, silence generator, ID3v2.3 tagger,
 * and lossless concatenator for OpenAI TTS (and standard MPEG Layer III) audio.
 *
 * Works identically in desktop/mobile browsers, Node.js/Jest, and React Native
 * without requiring FFmpeg, WebAssembly, or server-side processing.
 */

const MPEG1_LAYER3_BITRATES = [
  0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0,
];

const MPEG2_LAYER3_BITRATES = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0,
];

const SAMPLE_RATES_BY_VERSION = {
  0: [11025, 12000, 8000], // MPEG Version 2.5
  2: [22050, 24000, 16000], // MPEG Version 2
  3: [44100, 48000, 32000], // MPEG Version 1
};

function toUint8Array(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('Expected Uint8Array or ArrayBuffer for MP3 audio data');
}

function readAscii(bytes, offset, length) {
  if (offset < 0 || offset + length > bytes.length) return '';
  let out = '';
  for (let i = 0; i < length; i++) {
    out += String.fromCharCode(bytes[offset + i]);
  }
  return out;
}

/**
 * Skip one or more leading ID3v2 tags and return the byte offset where MPEG audio starts.
 */
export function skipId3v2Header(bytes) {
  let offset = 0;

  while (offset + 10 <= bytes.length) {
    if (
      bytes[offset] !== 0x49 || // 'I'
      bytes[offset + 1] !== 0x44 || // 'D'
      bytes[offset + 2] !== 0x33 // '3'
    ) {
      break;
    }

    const flags = bytes[offset + 5];
    const b6 = bytes[offset + 6];
    const b7 = bytes[offset + 7];
    const b8 = bytes[offset + 8];
    const b9 = bytes[offset + 9];

    // Synchsafe 28-bit integer validation
    if ((b6 & 0x80) !== 0 || (b7 & 0x80) !== 0 || (b8 & 0x80) !== 0 || (b9 & 0x80) !== 0) {
      break;
    }

    const tagSize = (b6 << 21) | (b7 << 14) | (b8 << 7) | b9;
    const footerSize = (flags & 0x10) !== 0 ? 10 : 0;
    const nextOffset = offset + 10 + tagSize + footerSize;

    if (nextOffset > bytes.length) {
      break;
    }

    offset = nextOffset;
  }

  return offset;
}

/**
 * Trim trailing ID3v1 and APEv2 metadata tags so they are not concatenated in the middle of a stream.
 */
export function findAudioEndOffset(bytes, startOffset = 0) {
  let end = bytes.length;

  // ID3v1 tag (last 128 bytes starting with "TAG")
  if (end - startOffset >= 128 && readAscii(bytes, end - 128, 3) === 'TAG') {
    end -= 128;
  }

  // APEv2 footer (last 32 bytes starting with "APETAGEX")
  if (end - startOffset >= 32 && readAscii(bytes, end - 32, 8) === 'APETAGEX') {
    const tagSize =
      bytes[end - 20] |
      (bytes[end - 19] << 8) |
      (bytes[end - 18] << 16) |
      (bytes[end - 17] << 24);
    const flags =
      bytes[end - 12] |
      (bytes[end - 11] << 8) |
      (bytes[end - 10] << 16) |
      (bytes[end - 9] << 24);
    const hasHeader = (flags & 0x80000000) !== 0;
    const totalApeBytes = tagSize + (hasHeader ? 32 : 0);

    if (totalApeBytes >= 32 && end - totalApeBytes >= startOffset) {
      end -= totalApeBytes;
    }
  }

  return end;
}

/**
 * Parse a 4-byte MPEG Layer III frame header at the given byte offset.
 * Returns null if the bytes do not form a valid MP3 frame header.
 */
export function parseMp3FrameHeader(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) {
    return null;
  }

  const b0 = bytes[offset];
  const b1 = bytes[offset + 1];
  const b2 = bytes[offset + 2];
  const b3 = bytes[offset + 3];

  // 11-bit frame sync (all 1s)
  if (b0 !== 0xff || (b1 & 0xe0) !== 0xe0) {
    return null;
  }

  const versionBits = (b1 >> 3) & 0x03;
  const layerBits = (b1 >> 1) & 0x03;
  const protectionBit = b1 & 0x01; // 1 = no CRC, 0 = 16-bit CRC follows header

  // Reject reserved version (1) and non-Layer-III frames
  if (versionBits === 1 || layerBits !== 1) {
    return null;
  }

  const bitrateIndex = (b2 >> 4) & 0x0f;
  const sampleRateIndex = (b2 >> 2) & 0x03;
  const paddingBit = (b2 >> 1) & 0x01;
  const channelMode = (b3 >> 6) & 0x03; // 3 = mono

  if (bitrateIndex === 0 || bitrateIndex === 15 || sampleRateIndex === 3) {
    return null;
  }

  const isMpeg1 = versionBits === 3;
  const bitrateKbps = isMpeg1
    ? MPEG1_LAYER3_BITRATES[bitrateIndex]
    : MPEG2_LAYER3_BITRATES[bitrateIndex];
  const sampleRate = SAMPLE_RATES_BY_VERSION[versionBits]?.[sampleRateIndex];

  if (!bitrateKbps || !sampleRate) {
    return null;
  }

  const samplesPerFrame = isMpeg1 ? 1152 : 576;
  const bitrateBps = bitrateKbps * 1000;
  const frameLength = Math.floor(((samplesPerFrame / 8) * bitrateBps) / sampleRate) + paddingBit;

  if (frameLength < 4) {
    return null;
  }

  return {
    versionBits,
    layerBits,
    protectionBit,
    bitrateIndex,
    bitrateKbps,
    bitrateBps,
    sampleRateIndex,
    sampleRate,
    paddingBit,
    channelMode,
    samplesPerFrame,
    frameLength,
    frameDurationMs: (samplesPerFrame / sampleRate) * 1000,
  };
}

/**
 * Detect Xing / Info / VBRI metadata frames so they are not copied into the merged audio stream.
 */
function isVbrMetadataFrame(bytes, offset, header) {
  const crcBytes = header.protectionBit === 0 ? 2 : 0;
  const isMono = header.channelMode === 3;
  const sideInfoSize = header.versionBits === 3 ? (isMono ? 17 : 32) : (isMono ? 9 : 17);

  const xingOffset = offset + 4 + crcBytes + sideInfoSize;
  if (xingOffset + 4 <= offset + header.frameLength) {
    const marker = readAscii(bytes, xingOffset, 4);
    if (marker === 'Xing' || marker === 'Info') {
      return true;
    }
  }

  const vbriOffset = offset + 4 + 32;
  if (vbriOffset + 4 <= offset + header.frameLength) {
    if (readAscii(bytes, vbriOffset, 4) === 'VBRI') {
      return true;
    }
  }

  return false;
}

/**
 * Extract valid MPEG Layer III audio frames from an MP3 buffer,
 * stripping ID3v2, ID3v1, APEv2, and Xing/Info/VBRI frames.
 */
export function extractMp3Frames(inputData) {
  const bytes = toUint8Array(inputData);
  const start = skipId3v2Header(bytes);
  const end = findAudioEndOffset(bytes, start);

  const chunks = [];
  let totalBytes = 0;
  let totalDurationMs = 0;
  let frameCount = 0;
  let format = null;

  let offset = start;
  let chunkStart = -1;
  let chunkEnd = -1;

  const flushChunk = () => {
    if (chunkStart >= 0 && chunkEnd > chunkStart) {
      chunks.push(bytes.subarray(chunkStart, chunkEnd));
      chunkStart = -1;
      chunkEnd = -1;
    }
  };

  while (offset + 4 <= end) {
    const header = parseMp3FrameHeader(bytes, offset);

    if (!header || offset + header.frameLength > end) {
      flushChunk();
      offset += 1;
      continue;
    }

    // When locking onto the very first frame (or after skipping junk), verify next boundary
    if (frameCount === 0 || chunkStart === -1) {
      const nextPos = offset + header.frameLength;
      if (nextPos < end) {
        const nextHeader = parseMp3FrameHeader(bytes, nextPos);
        if (
          !nextHeader ||
          nextHeader.versionBits !== header.versionBits ||
          nextHeader.sampleRateIndex !== header.sampleRateIndex
        ) {
          offset += 1;
          continue;
        }
      }
    }

    if (frameCount === 0 && isVbrMetadataFrame(bytes, offset, header)) {
      flushChunk();
      offset += header.frameLength;
      continue;
    }

    if (!format) {
      format = {
        versionBits: header.versionBits,
        layerBits: header.layerBits,
        bitrateIndex: header.bitrateIndex,
        bitrateKbps: header.bitrateKbps,
        bitrateBps: header.bitrateBps,
        sampleRateIndex: header.sampleRateIndex,
        sampleRate: header.sampleRate,
        channelMode: header.channelMode,
        samplesPerFrame: header.samplesPerFrame,
        frameDurationMs: header.frameDurationMs,
      };
    }

    if (chunkStart === -1) {
      chunkStart = offset;
      chunkEnd = offset + header.frameLength;
    } else if (chunkEnd === offset) {
      chunkEnd = offset + header.frameLength;
    } else {
      flushChunk();
      chunkStart = offset;
      chunkEnd = offset + header.frameLength;
    }

    totalBytes += header.frameLength;
    totalDurationMs += header.frameDurationMs;
    frameCount += 1;
    offset += header.frameLength;
  }

  flushChunk();

  return {
    chunks,
    totalBytes,
    totalDurationMs,
    frameCount,
    format,
  };
}

/**
 * Create a single spec-compliant silent MPEG Layer III frame matching the given audio format.
 * All side-info and main-data bytes are zeroed (main_data_begin = 0, part2_3_length = 0),
 * producing exact digital silence without corrupting the bit reservoir of adjacent frames.
 */
export function createSilentMp3Frame(format) {
  if (!format) {
    throw new Error('Cannot create silent MP3 frame without a reference format');
  }

  const { versionBits, bitrateIndex, bitrateBps, sampleRateIndex, sampleRate, channelMode, samplesPerFrame } =
    format;

  const frameLength = Math.floor(((samplesPerFrame / 8) * bitrateBps) / sampleRate);
  const frame = new Uint8Array(frameLength);

  // Header: sync (11 bits) | version (2) | Layer III (01) | no CRC (1)
  frame[0] = 0xff;
  frame[1] = 0xe0 | ((versionBits & 0x03) << 3) | (0x01 << 1) | 0x01;
  // bitrateIndex (4) | sampleRateIndex (2) | padding=0 (1) | private=0 (1)
  frame[2] = ((bitrateIndex & 0x0f) << 4) | ((sampleRateIndex & 0x03) << 2);
  // channelMode (2) | modeExt=0 (2) | copyright=0 (1) | original=1 (1) | emphasis=0 (2)
  frame[3] = ((channelMode & 0x03) << 6) | 0x04;

  // Remaining bytes stay 0x00 (main_data_begin=0, part2_3_length=0 => pure silence)
  return frame;
}

/**
 * Create a silent MP3 buffer of approximately `durationMs` milliseconds matching `format`.
 */
export function createSilentMp3Buffer(format, durationMs) {
  if (!durationMs || durationMs <= 0) {
    return {
      buffer: new Uint8Array(0),
      frameCount: 0,
      durationMs: 0,
    };
  }

  const singleFrame = createSilentMp3Frame(format);
  const frameCount = Math.max(1, Math.round(durationMs / format.frameDurationMs));
  const buffer = new Uint8Array(frameCount * singleFrame.length);

  for (let i = 0; i < frameCount; i++) {
    buffer.set(singleFrame, i * singleFrame.length);
  }

  return {
    buffer,
    frameCount,
    durationMs: frameCount * format.frameDurationMs,
  };
}

function encodeUtf16LeTextFrame(frameId, text) {
  const value = String(text || '').trim();
  if (!value) return null;

  // Encoding byte (0x01 = UTF-16 with BOM) + LE BOM (0xFF, 0xFE) + 2 bytes per code unit
  const payloadSize = 1 + 2 + value.length * 2;
  const frame = new Uint8Array(10 + payloadSize);

  // 4-char ASCII frame ID (e.g. TIT2)
  for (let i = 0; i < 4; i++) {
    frame[i] = frameId.charCodeAt(i);
  }

  // ID3v2.3 frame size: regular big-endian 32-bit unsigned integer
  frame[4] = (payloadSize >>> 24) & 0xff;
  frame[5] = (payloadSize >>> 16) & 0xff;
  frame[6] = (payloadSize >>> 8) & 0xff;
  frame[7] = payloadSize & 0xff;

  // Flags (0x00, 0x00)
  frame[8] = 0;
  frame[9] = 0;

  // Payload: UTF-16 LE with BOM
  frame[10] = 0x01;
  frame[11] = 0xff;
  frame[12] = 0xfe;

  for (let i = 0; i < value.length; i++) {
    const codeUnit = value.charCodeAt(i);
    frame[13 + i * 2] = codeUnit & 0xff;
    frame[13 + i * 2 + 1] = (codeUnit >>> 8) & 0xff;
  }

  return frame;
}

/**
 * Create a clean ID3v2.3 header tag with UTF-16 Unicode support (including Turkish characters).
 */
export function createId3v2Tag({ title, artist, album } = {}) {
  const frames = [
    encodeUtf16LeTextFrame('TIT2', title),
    encodeUtf16LeTextFrame('TPE1', artist),
    encodeUtf16LeTextFrame('TALB', album),
  ].filter(Boolean);

  if (frames.length === 0) {
    return new Uint8Array(0);
  }

  const bodySize = frames.reduce((sum, frame) => sum + frame.length, 0);
  const tag = new Uint8Array(10 + bodySize);

  // Header: "ID3", version 2.3.0, flags 0
  tag[0] = 0x49; // 'I'
  tag[1] = 0x44; // 'D'
  tag[2] = 0x33; // '3'
  tag[3] = 0x03; // v2.3
  tag[4] = 0x00;
  tag[5] = 0x00;

  // Synchsafe 28-bit size
  tag[6] = (bodySize >>> 21) & 0x7f;
  tag[7] = (bodySize >>> 14) & 0x7f;
  tag[8] = (bodySize >>> 7) & 0x7f;
  tag[9] = bodySize & 0x7f;

  let offset = 10;
  for (const frame of frames) {
    tag.set(frame, offset);
    offset += frame.length;
  }

  return tag;
}

/**
 * Concatenate an ordered sequence of audio buffers and silence pauses into a single valid MP3.
 *
 * @param {Array<{ type: 'audio', data: Uint8Array|ArrayBuffer } | { type: 'silence', durationMs: number }>} segments
 * @param {{ title?: string, artist?: string, album?: string }} metadata
 * @returns {{
 *   buffer: Uint8Array,
 *   totalBytes: number,
 *   durationSeconds: number,
 *   totalFrames: number,
 *   audioClipCount: number,
 *   format: Object,
 * }}
 */
export function mergeMp3Segments(segments, metadata = {}) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error('No audio segments provided to merge');
  }

  let referenceFormat = null;
  let audioClipCount = 0;
  const parsedSegments = [];

  for (const segment of segments) {
    if (!segment) continue;

    if (segment.type === 'audio' && segment.data) {
      const extracted = extractMp3Frames(segment.data);
      if (extracted.frameCount > 0) {
        if (!referenceFormat && extracted.format) {
          referenceFormat = extracted.format;
        }
        audioClipCount += 1;
        parsedSegments.push({ type: 'audio', extracted });
      }
    } else if (segment.type === 'silence' && segment.durationMs > 0) {
      parsedSegments.push({ type: 'silence', durationMs: segment.durationMs });
    }
  }

  if (!referenceFormat || audioClipCount === 0) {
    throw new Error('No valid MP3 audio frames found to merge');
  }

  // Pre-build silence buffers once per distinct pause duration
  const silenceCache = new Map();
  const getSilence = (durationMs) => {
    const key = Math.round(durationMs);
    if (!silenceCache.has(key)) {
      silenceCache.set(key, createSilentMp3Buffer(referenceFormat, key));
    }
    return silenceCache.get(key);
  };

  const id3Tag = createId3v2Tag(metadata);

  let totalBytes = id3Tag.length;
  let totalDurationMs = 0;
  let totalFrames = 0;

  for (const item of parsedSegments) {
    if (item.type === 'audio') {
      totalBytes += item.extracted.totalBytes;
      totalDurationMs += item.extracted.totalDurationMs;
      totalFrames += item.extracted.frameCount;
    } else if (item.type === 'silence') {
      const silence = getSilence(item.durationMs);
      totalBytes += silence.buffer.length;
      totalDurationMs += silence.durationMs;
      totalFrames += silence.frameCount;
    }
  }

  const output = new Uint8Array(totalBytes);
  let writeOffset = 0;

  if (id3Tag.length > 0) {
    output.set(id3Tag, writeOffset);
    writeOffset += id3Tag.length;
  }

  for (const item of parsedSegments) {
    if (item.type === 'audio') {
      for (const chunk of item.extracted.chunks) {
        output.set(chunk, writeOffset);
        writeOffset += chunk.length;
      }
    } else if (item.type === 'silence') {
      const silence = getSilence(item.durationMs);
      if (silence.buffer.length > 0) {
        output.set(silence.buffer, writeOffset);
        writeOffset += silence.buffer.length;
      }
    }
  }

  return {
    buffer: output,
    totalBytes: output.length,
    durationSeconds: totalDurationMs / 1000,
    totalFrames,
    audioClipCount,
    format: referenceFormat,
  };
}
