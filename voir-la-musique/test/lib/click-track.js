/*
 * A 16-bit mono WAV with a kick on every beat: something real for the page's file input to decode,
 * small enough to analyse in a second.
 */
'use strict';

const fs = require('fs');

function writeClickTrack(file, seconds, bpm) {
  const sampleRate = 44100;
  const n = Math.floor(seconds * sampleRate);
  const pcm = new Float32Array(n);
  const beat = 60 / bpm;
  for (let b = 0; b * beat < seconds - 0.3; b++) {
    const start = Math.floor(b * beat * sampleRate);
    let phase = 0;
    for (let i = 0; i < 0.25 * sampleRate && start + i < n; i++) {
      const t = i / sampleRate;
      phase += (2 * Math.PI * (48 + 100 * Math.exp(-t * 40))) / sampleRate;
      pcm[start + i] += Math.sin(phase) * Math.exp(-t * 14) * 0.8;
    }
  }
  const out = Buffer.alloc(44 + n * 2);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + n * 2, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, pcm[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, out);
}

module.exports = { writeClickTrack };
