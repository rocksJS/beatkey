// Deterministic synthetic music generator used only by the test-suite.
// It renders chord progressions with separate chord, bass, melody and drum
// layers so the key detector can be exercised on something closer to a beat
// than a single sine wave.

const MAJOR_SCALE = [0, 2, 4, 5, 7, 9, 11];
const MINOR_SCALE = [0, 2, 3, 5, 7, 8, 10];

export const MAJOR_PROGRESSIONS = [
  [0, 4, 5, 3], // I  V  vi IV
  [0, 5, 3, 4], // I  vi IV V
  [1, 4, 0, 5], // ii V  I  vi
  [0, 3, 4, 0], // I  IV V  I
  [5, 3, 0, 4], // vi IV I  V
  [0, 3, 0, 4], // I  IV I  V
];

export const MINOR_PROGRESSIONS = [
  [0, 5, 2, 6], // i VI III VII
  [0, 3, 4, 0], // i iv v  i
  [0, 3, 6, 2], // i iv VII III
  [0, 2, 5, 4], // i III VI v
  [0, 5, 3, 4], // i VI iv v
  [0, 6, 5, 3], // i VII VI iv
];

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const midiToFreq = (m, detuneCents = 0) => 440 * 2 ** ((m - 69 + detuneCents / 100) / 12);

function addNote(out, sampleRate, startSec, endSec, freq, gain, harmonics, decay, rand, attack = 0.006, release = 0.04) {
  const start = Math.max(0, Math.floor(startSec * sampleRate));
  const end = Math.min(out.length, Math.floor(endSec * sampleRate));
  if (end <= start) return;
  const phases = [];
  for (let h = 0; h < harmonics; h += 1) phases.push(rand() * Math.PI * 2);
  const att = Math.max(1, Math.floor(attack * sampleRate));
  const rel = Math.max(1, Math.floor(release * sampleRate));
  const len = end - start;
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    let env = Math.exp(-t * decay);
    if (i < att) env *= i / att;
    const left = len - i;
    if (left < rel) env *= left / rel;
    let s = 0;
    for (let h = 1; h <= harmonics; h += 1) {
      const f = freq * h;
      if (f > sampleRate * 0.45) break;
      s += Math.sin(2 * Math.PI * f * t + phases[h - 1]) / h ** 1.15;
    }
    out[start + i] += s * gain * env;
  }
}

function addKick(out, sampleRate, startSec, gain) {
  const start = Math.max(0, Math.floor(startSec * sampleRate));
  const len = Math.min(out.length - start, Math.floor(0.28 * sampleRate));
  let phase = 0;
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const f = 45 + 85 * Math.exp(-t * 32);
    phase += (2 * Math.PI * f) / sampleRate;
    const env = Math.exp(-t * 11) * Math.min(1, i / 60);
    out[start + i] += Math.sin(phase) * env * gain;
  }
}

function addNoiseBurst(out, sampleRate, startSec, gain, decay, rand, highpass = false) {
  const start = Math.max(0, Math.floor(startSec * sampleRate));
  const len = Math.min(out.length - start, Math.floor(0.2 * sampleRate));
  let prev = 0;
  for (let i = 0; i < len; i += 1) {
    const t = i / sampleRate;
    const n = rand() * 2 - 1;
    const v = highpass ? n - prev : n;
    prev = n;
    const env = Math.exp(-t * decay) * Math.min(1, i / 30);
    out[start + i] += v * env * gain;
  }
}

/**
 * @param {object} opts
 * @param {number} opts.tonic 0..11, C = 0
 * @param {'major'|'minor'} opts.mode
 * @param {number[]} [opts.progression] scale degrees 0..6
 * @param {number} [opts.bpm=128]
 * @param {number} [opts.seconds=8]
 * @param {number} [opts.sampleRate=48000]
 * @param {number} [opts.detuneCents=0]
 * @param {boolean} [opts.drums=true]
 * @param {boolean} [opts.lead=true]
 * @param {boolean} [opts.introDrums=true]
 * @param {boolean} [opts.bass=true]
 * @param {boolean} [opts.harmonicMinorV=false]
 * @param {number} [opts.seed=1]
 * @param {number} [opts.melodyGain=0.055]
 * @param {number} [opts.chordGain=0.06]
 * @param {number} [opts.bassGain=0.16]
 */
export function renderBeat(opts) {
  const {
    tonic,
    mode,
    bpm = 128,
    seconds = 8,
    sampleRate = 48000,
    detuneCents = 0,
    drums = true,
    lead = true,
    introDrums = true,
    bass = true,
    harmonicMinorV = false,
    seed = 1,
    melodyGain = 0.055,
    chordGain = 0.06,
    bassGain = 0.16,
    progression: customProgression,
  } = opts;

  const progressions = mode === 'major' ? MAJOR_PROGRESSIONS : MINOR_PROGRESSIONS;
  const progression = customProgression || progressions[Math.abs(seed * 7 + tonic) % progressions.length];
  const scale = mode === 'major' ? MAJOR_SCALE : MINOR_SCALE;
  const rand = mulberry32(seed * 7919 + tonic * 131 + (mode === 'major' ? 17 : 53));
  const n = Math.floor(seconds * sampleRate);
  const out = new Float32Array(n);
  const beat = 60 / bpm;
  const bar = beat * 4;

  // A short drum pickup before the harmony starts. Real beats rarely begin
  // with a clean downbeat, and it checks that drum noise does not leak in.
  const pickup = introDrums ? Math.min(0.75, seconds * 0.12) : 0;
  let step = Math.floor(pickup / bar);
  for (let t = 0; t < seconds - bar * 0.2; t += bar, step += 1) {
    const degree = progression[step % progression.length];
    const chordStart = Math.max(pickup, t);
    const chordEnd = Math.min(seconds, t + bar - 0.015);
    if (chordEnd <= chordStart) continue;

    // Build a diatonic triad on the scale degree.
    const rootPc = scale[degree % 7];
    const thirdPc = scale[(degree + 2) % 7];
    const fifthPc = scale[(degree + 4) % 7];
    let triad = [rootPc, thirdPc, fifthPc].map((pc) => 60 + ((tonic + pc) % 12));

    // Optionally raise the third of the dominant chord (harmonic minor V).
    const isDominant = degree === 4;
    if (harmonicMinorV && mode === 'minor' && isDominant) {
      const root = triad[0];
      triad = [root, root + 4, root + 7];
    }

    for (let sub = 0; sub < 4; sub += 1) {
      const subStart = t + sub * beat;
      if (subStart < pickup) continue;
      // Chords are retriggered in a syncopated rhythm, not held as a pad.
      const strum = sub === 1.5 ? 0.5 * beat : 0;
      for (let v = 0; v < triad.length; v += 1) {
        const midi = triad[v] + (sub === 2 ? 12 : 0);
        addNote(
          out, sampleRate, subStart + strum + v * 0.006, Math.min(seconds, subStart + beat * 1.05),
          midiToFreq(midi, detuneCents), chordGain * (0.75 + 0.25 * rand()), 8, 2.8, rand, 0.006, 0.05,
        );
      }
      if (bass) {
        const bassMidi = 36 + ((tonic + rootPc) % 12);
        addNote(
          out, sampleRate, subStart, Math.min(seconds, subStart + beat * 0.92),
          midiToFreq(bassMidi, detuneCents), bassGain * (sub === 0 ? 1 : 0.72), 5, 3.0, rand, 0.008, 0.04,
        );
      }
    }

    // Simple melodic line in the same scale, with some rests.
    if (lead) {
      let idx = (degree + 2) % 7;
      for (let b = 0; b < 8; b += 1) {
        if (rand() < 0.3) continue;
        const noteStart = t + b * (beat / 2);
        if (noteStart < pickup) continue;
        if (rand() < 0.55) idx += rand() < 0.5 ? 1 : -1;
        idx = Math.max(0, Math.min(13, idx));
        const pc = scale[idx % 7] + 12 * Math.floor(idx / 7);
        const midi = 72 + ((tonic + pc) % 12) + (rand() < 0.2 ? 12 : 0);
        addNote(
          out, sampleRate, noteStart, Math.min(seconds, noteStart + beat * 0.52),
          midiToFreq(midi, detuneCents), melodyGain * (0.7 + 0.3 * rand()), 4, 5.0, rand, 0.01, 0.05,
        );
      }
    }
  }

  // Drums on top, including during the pickup and tail.
  if (drums) {
    const beatCount = Math.floor(seconds / beat);
    for (let b = 0; b < beatCount; b += 1) {
      const t = b * beat;
      if (b % 4 === 0 || b % 4 === 2) addKick(out, sampleRate, t, 0.34);
      if (b % 4 === 1 || b % 4 === 3) addNoiseBurst(out, sampleRate, t, 0.16, 19, rand, false);
      for (let e = 0; e < 2; e += 1) {
        addNoiseBurst(out, sampleRate, t + e * beat * 0.5, e === 0 ? 0.06 : 0.085, 55, rand, true);
      }
    }
  }

  // Normalise to a peak around 0.88 and add gentle soft clipping.
  let peak = 0;
  for (let i = 0; i < n; i += 1) if (Math.abs(out[i]) > peak) peak = Math.abs(out[i]);
  const g = peak > 0 ? 0.9 / peak : 1;
  for (let i = 0; i < n; i += 1) out[i] = Math.tanh(out[i] * g * 1.1) / Math.tanh(1.1);
  return out;
}

/** Simple additive chord pad (for tuning / chroma sanity checks). */
export function renderPad(notes, seconds = 4, sampleRate = 48000, detuneCents = 0, seed = 1) {
  const n = Math.floor(seconds * sampleRate);
  const out = new Float32Array(n);
  const rand = mulberry32(seed);
  for (const midi of notes) {
    addNote(out, sampleRate, 0, seconds, midiToFreq(midi, detuneCents), 0.22, 8, 0.18, rand, 0.02, 0.05);
  }
  return out;
}

export function midiFreq(midi, detuneCents = 0) {
  return midiToFreq(midi, detuneCents);
}
