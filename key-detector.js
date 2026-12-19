/*
 * BeatKey DSP core.
 *
 * Pure JavaScript, no dependencies. Used by the offscreen document in the
 * extension and directly by the Node test-suite.
 *
 * Pipeline:
 *   PCM -> Hann-windowed FFT -> spectral peaks -> tuning estimate
 *       -> harmonic pitch-class profile (chroma) -> key profiles -> key
 */

export const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const NOTE_NAMES_ASCII = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const NOTE_NAMES_RU = [
  'до', 'до-диез', 'ре', 'ре-диез', 'ми', 'фа',
  'фа-диез', 'соль', 'соль-диез', 'ля', 'ля-диез', 'си',
];

/** Camelot wheel number for each pitch class (C = 0 … B = 11). */
const CAMELOT_MAJOR = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
const CAMELOT_MINOR = [5, 12, 7, 2, 9, 4, 11, 6, 1, 8, 3, 10];

export const DIATONIC_MAJOR = [0, 2, 4, 5, 7, 9, 11];
export const DIATONIC_MINOR = [0, 2, 3, 5, 7, 8, 10];

// ---------------------------------------------------------------------------
// Key profiles
// ---------------------------------------------------------------------------

// Krumhansl & Kessler (1982)
export const KRUMHANSL_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
export const KRUMHANSL_MINOR = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

// Temperley (1999) / MIREX 2005
export const TEMPERLEY_MAJOR = [5.0, 2.0, 3.5, 2.0, 4.5, 4.0, 2.0, 4.5, 2.0, 3.5, 1.5, 4.0];
export const TEMPERLEY_MINOR = [5.0, 2.0, 3.5, 4.5, 2.0, 4.0, 2.0, 4.5, 3.5, 2.0, 1.5, 4.0];

// Shaath (2011), tuned for popular / electronic music
export const SHAATH_MAJOR = [6.6, 2.0, 3.5, 2.3, 4.6, 4.0, 2.5, 5.2, 2.4, 3.7, 2.3, 3.4];
export const SHAATH_MINOR = [6.5, 2.7, 3.5, 5.4, 2.6, 3.5, 2.5, 5.2, 4.0, 2.7, 4.3, 3.2];

// Faraldo et al. (2016), Electronic Dance Music corpus (EDMA)
export const EDMA_MAJOR = [1.0, 0.29, 0.5, 0.4, 0.6, 0.56, 0.32, 0.8, 0.31, 0.45, 0.42, 0.39];
export const EDMA_MINOR = [1.0, 0.31, 0.44, 0.58, 0.33, 0.49, 0.29, 0.78, 0.43, 0.29, 0.53, 0.32];

// Faraldo et al. (2017), gated Beatport profiles (BGate)
export const BGATE_MAJOR = [1.0, 0.0, 0.42, 0.0, 0.53, 0.37, 0.0, 0.77, 0.0, 0.38, 0.21, 0.3];
export const BGATE_MINOR = [1.0, 0.0, 0.36, 0.39, 0.0, 0.38, 0.0, 0.74, 0.27, 0.0, 0.42, 0.23];

/**
 * Turns a 12-tone key profile into a "polyphonic" profile: every note of the
 * tonic, subdominant and dominant triads contributes its first harmonics.
 * This mirrors the way chords appear in a spectral chroma and is the same
 * idea Essentia uses for its polyphonic key profiles.
 */
export function makePolyphonicProfile(profile, mode, harmonics = 4, slope = 0.6) {
  const out = new Float64Array(12);
  const triad = mode === 'major' ? [0, 4, 7] : [0, 3, 7];
  const chordRoots = [0, 5, 7]; // I, IV, V

  const addNote = (pitchClass, contribution) => {
    let weight = contribution;
    for (let h = 1; h <= harmonics; h += 1) {
      const pos = pitchClass + 12 * Math.log2(h);
      const before = Math.floor(pos);
      const frac = pos - before;
      const a = ((before % 12) + 12) % 12;
      const b = (a + 1) % 12;
      if (frac < 1e-9) {
        out[a] += weight;
      } else {
        // cos² interpolation, shared between the two neighbouring semitones
        const wb = Math.cos((Math.PI / 2) * frac) ** 2;
        const wa = Math.cos((Math.PI / 2) * (1 - frac)) ** 2;
        out[a] += weight * wb;
        out[b] += weight * wa;
      }
      weight *= slope;
    }
  };

  for (const root of chordRoots) {
    const contribution = profile[root];
    for (const interval of triad) addNote((root + interval) % 12, contribution);
  }

  const sum = out.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < 12; i += 1) out[i] /= sum;
  return out;
}

function normalizeProfile(profile) {
  const sum = profile.reduce((a, b) => a + b, 0) || 1;
  return profile.map((v) => v / sum);
}

const PROFILE_SETS = [
  { name: 'edma', weight: 0.3, major: makePolyphonicProfile(EDMA_MAJOR, 'major'), minor: makePolyphonicProfile(EDMA_MINOR, 'minor') },
  { name: 'bgate', weight: 0.24, major: makePolyphonicProfile(BGATE_MAJOR, 'major'), minor: makePolyphonicProfile(BGATE_MINOR, 'minor') },
  { name: 'shaath', weight: 0.2, major: normalizeProfile(SHAATH_MAJOR), minor: normalizeProfile(SHAATH_MINOR) },
  { name: 'krumhansl', weight: 0.14, major: normalizeProfile(KRUMHANSL_MAJOR), minor: normalizeProfile(KRUMHANSL_MINOR) },
  { name: 'temperley', weight: 0.12, major: normalizeProfile(TEMPERLEY_MAJOR), minor: normalizeProfile(TEMPERLEY_MINOR) },
];

// ---------------------------------------------------------------------------
// Key naming helpers
// ---------------------------------------------------------------------------

export function camelotFor(tonic, mode) {
  const number = mode === 'major' ? CAMELOT_MAJOR[tonic] : CAMELOT_MINOR[tonic];
  return `${number}${mode === 'major' ? 'B' : 'A'}`;
}

export function describeKey(tonic, mode) {
  const t = ((tonic % 12) + 12) % 12;
  const note = NOTE_NAMES[t];
  const noteAscii = NOTE_NAMES_ASCII[t];
  return {
    tonic: t,
    mode,
    name: `${note} ${mode}`,
    nameAscii: `${noteAscii} ${mode}`,
    russian: `${NOTE_NAMES_RU[t]} ${mode === 'major' ? 'мажор' : 'минор'}`,
    short: `${noteAscii}${mode === 'minor' ? 'm' : ''}`,
    camelot: camelotFor(t, mode),
  };
}

// ---------------------------------------------------------------------------
// Correlation helpers
// ---------------------------------------------------------------------------

function pearson(a, b) {
  const n = 12;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) {
    ma += a[i];
    mb += b[i];
  }
  ma /= n;
  mb /= n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  const den = Math.sqrt(da * db);
  return den > 1e-12 ? num / den : 0;
}

/** Correlation between a chroma vector and a profile rotated to `tonic`. */
function rotatedCorrelation(chroma, profile, tonic) {
  const rotated = new Array(12);
  for (let i = 0; i < 12; i += 1) rotated[i] = profile[(i - tonic + 12) % 12];
  return pearson(chroma, rotated);
}

/**
 * Estimates the key from a 12-bin chroma vector.
 *
 * @param {ArrayLike<number>} chroma energy per pitch class (C, C#, D, …)
 * @param {{frames?: number, softness?: number}} [options]
 * @returns {null | {key: object, candidates: object[], scores: number[]}}
 */
export function estimateKeyFromChroma(chroma, options = {}) {
  const raw = Array.from(chroma, (v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = raw.reduce((a, b) => a + b, 0);
  if (!(total > 1e-12)) return null;

  // Square-root compression tames a single very loud pitch class (a sub-bass
  // or a piercing lead) without erasing quieter chord tones. Correlations are
  // scale-invariant, so only the balance between pitch classes matters here.
  const vec = raw.map((v) => Math.sqrt(v));

  let max = 0;
  for (const v of raw) if (v > max) max = v;
  if (max <= 0) return null;

  const frames = Math.max(1, options.frames ?? 6);
  const entries = [];

  for (let tonic = 0; tonic < 12; tonic += 1) {
    for (const mode of ['major', 'minor']) {
      let score = 0;
      for (const set of PROFILE_SETS) {
        const profile = mode === 'major' ? set.major : set.minor;
        score += set.weight * rotatedCorrelation(vec, profile, tonic);
      }
      entries.push({ ...describeKey(tonic, mode), score });
    }
  }

  entries.sort((a, b) => b.score - a.score);

  // Softmax over all 24 keys gives interpretable relative probabilities.
  const temperature = options.temperature ?? 0.055;
  const topScore = entries[0].score;
  const weights = entries.map((e) => Math.exp((e.score - topScore) / temperature));
  const weightSum = weights.reduce((a, b) => a + b, 0);
  entries.forEach((e, i) => {
    e.probability = weights[i] / weightSum;
  });

  // Confidence: separation from the runner-up, tempered by the amount of
  // audio we have actually heard. Early estimates are deliberately modest.
  const margin = Math.max(0, entries[0].score - entries[1].score);
  const separation = 1 - Math.exp(-margin / 0.04);
  // A 1–2 s estimate can still flip once the bass or chord changes; keep
  // early confidence modest and let it grow with the number of heard frames.
  const dataFactor = 0.52 + 0.43 * (1 - Math.exp(-Math.max(0, frames - 1) / 4.5));
  const spreadFactor = 0.55 + 0.45 * Math.min(1, entries[0].probability / 0.72);
  const confidence = Math.max(0.05, Math.min(0.96, (0.35 + 0.65 * separation) * dataFactor * spreadFactor));

  const candidates = entries.map((e) => ({
    ...e,
    probability: Math.round(e.probability * 1000) / 1000,
    score: Math.round(e.score * 10000) / 10000,
  }));

  return {
    key: {
      ...candidates[0],
      confidence: Math.round(confidence * 1000) / 1000,
    },
    candidates,
    scores: entries.map((e) => e.score),
  };
}

// ---------------------------------------------------------------------------
// FFT
// ---------------------------------------------------------------------------

const fftPlans = new Map();

function getFftPlan(size) {
  let plan = fftPlans.get(size);
  if (plan) return plan;

  const levels = Math.round(Math.log2(size));
  if (2 ** levels !== size) throw new Error(`FFT size must be a power of two, got ${size}`);

  const cos = new Float64Array(size / 2);
  const sin = new Float64Array(size / 2);
  for (let i = 0; i < size / 2; i += 1) {
    const angle = (-2 * Math.PI * i) / size;
    cos[i] = Math.cos(angle);
    sin[i] = Math.sin(angle);
  }

  const rev = new Uint32Array(size);
  for (let i = 0; i < size; i += 1) {
    let x = i;
    let r = 0;
    for (let j = 0; j < levels; j += 1) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }

  // Periodic Hann window (normalisation is irrelevant for chroma).
  const window = new Float64Array(size);
  for (let i = 0; i < size; i += 1) window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size);

  plan = { size, cos, sin, rev, window };
  fftPlans.set(size, plan);
  return plan;
}

function fftInPlace(re, im, plan) {
  const { size, cos, sin, rev } = plan;

  for (let i = 0; i < size; i += 1) {
    const j = rev[i];
    if (j > i) {
      const tr = re[i];
      re[i] = re[j];
      re[j] = tr;
      const ti = im[i];
      im[i] = im[j];
      im[j] = ti;
    }
  }

  for (let half = 1; half < size; half <<= 1) {
    const step = size / (half << 1);
    const block = half << 1;
    for (let start = 0; start < size; start += block) {
      for (let j = 0, k = 0; j < half; j += 1, k += step) {
        const c = cos[k];
        const s = sin[k];
        const a = start + j;
        const b = a + half;
        const tr = re[b] * c - im[b] * s;
        const ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Real-time detector
// ---------------------------------------------------------------------------

const MIN_FREQ = 50;
const MAX_FREQ = 3200;
const TUNING_BINS = 100; // one bin per cent, −50 … +49
const MAX_PEAKS = 84;

export class KeyDetector {
  /**
   * @param {object} [options]
   * @param {number} [options.sampleRate=48000]
   * @param {number} [options.minRms=0.0016] silence gate (≈ −56 dBFS)
   * @param {number} [options.aggregateHalfLife=20] seconds
   * @param {number} [options.tuningHalfLife=12] seconds
   */
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    this.minRms = options.minRms ?? 0.0016;
    this.aggregateTau = (options.aggregateHalfLife ?? 20) / Math.LN2;
    this.tuningTau = (options.tuningHalfLife ?? 12) / Math.LN2;
    this.minFrames = options.minFrames ?? 2;

    // A ~0.7 s analysis window gives sub-2 Hz bins even at 44.1/48 kHz.
    const target = this.sampleRate * 0.68;
    this.fftSize = 2 ** Math.round(Math.log2(Math.max(2048, target)));
    this.hopSize = Math.max(1, Math.round(this.sampleRate * 0.5));
    this.hopSeconds = this.hopSize / this.sampleRate;

    this.plan = getFftPlan(this.fftSize);
    this.kMin = Math.max(2, Math.ceil((MIN_FREQ * this.fftSize) / this.sampleRate));
    this.kMax = Math.min(this.fftSize / 2 - 3, Math.floor((MAX_FREQ * this.fftSize) / this.sampleRate));

    this.workRe = new Float64Array(this.fftSize);
    this.workIm = new Float64Array(this.fftSize);
    this.magnitude = new Float64Array(this.kMax + 3);

    this.reset();
  }

  reset() {
    this.pending = new Float32Array(this.fftSize);
    this.pendingLen = 0;
    this.totalSamples = 0;
    this.frames = 0;
    this.usableFrames = 0;
    this.aggregate = new Float64Array(12);
    this.tuningHist = new Float64Array(TUNING_BINS);
    this.tuningCents = 0;
    this.lastResult = null;
    this.signalSeconds = 0;
    this.lastRms = 0;
  }

  /**
   * Feeds mono PCM samples. Returns zero or more snapshots (one per analysed
   * hop, i.e. roughly twice per second).
   */
  push(samples) {
    const snapshots = [];
    if (!samples || samples.length === 0) return snapshots;

    let offset = 0;
    while (offset < samples.length) {
      const space = this.fftSize - this.pendingLen;
      const take = Math.min(space, samples.length - offset);
      this.pending.set(samples.subarray(offset, offset + take), this.pendingLen);
      this.pendingLen += take;
      offset += take;
      this.totalSamples += take;

      if (this.pendingLen === this.fftSize) {
        snapshots.push(this._analyseWindow());
        this.pending.copyWithin(0, this.hopSize);
        this.pendingLen = this.fftSize - this.hopSize;
      }
    }
    return snapshots;
  }

  _emptySnapshot(rms, signal) {
    const now = this.totalSamples / this.sampleRate;
    const res = this.lastResult;
    return {
      signal,
      rms,
      elapsed: now,
      frames: this.frames,
      usableFrames: this.usableFrames,
      analyzedSeconds: Math.round(this.usableFrames * this.hopSeconds * 10) / 10,
      tuning: this._tuningInfo(),
      key: res ? res.key : null,
      candidates: res ? res.candidates : [],
      chroma: this._displayChroma(),
    };
  }

  _tuningInfo() {
    const cents = Math.round(this.tuningCents * 10) / 10;
    return {
      cents,
      a4: Math.round(440 * 2 ** (this.tuningCents / 1200) * 100) / 100,
    };
  }

  _displayChroma() {
    let max = 0;
    for (let i = 0; i < 12; i += 1) if (this.aggregate[i] > max) max = this.aggregate[i];
    if (max <= 0) return null;
    const out = new Array(12);
    for (let i = 0; i < 12; i += 1) {
      // Mild gamma so quieter pitch classes stay visible in the tiny chart.
      out[i] = Math.round((this.aggregate[i] / max) ** 0.7 * 1000) / 1000;
    }
    return out;
  }

  _analyseWindow() {
    const frame = this.pending;
    const sr = this.sampleRate;
    const n = this.fftSize;
    const dt = this.hopSeconds;
    const aggDecay = Math.exp(-dt / this.aggregateTau);
    const tunDecay = Math.exp(-dt / this.tuningTau);

    // Aggregates fade even while the tab is silent, so stale material does
    // not haunt the estimate when playback resumes.
    for (let i = 0; i < 12; i += 1) this.aggregate[i] *= aggDecay;
    for (let i = 0; i < TUNING_BINS; i += 1) this.tuningHist[i] *= tunDecay;

    // Raw RMS over the whole window.
    let sumSq = 0;
    for (let i = 0; i < n; i += 1) {
      const v = frame[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / n);
    this.frames += 1;
    this.lastRms = rms;

    if (rms < this.minRms) {
      this._decayTiny();
      return this._emptySnapshot(rms, false);
    }

    // Window + FFT.
    const { window } = this.plan;
    const re = this.workRe;
    const im = this.workIm;
    for (let i = 0; i < n; i += 1) {
      re[i] = frame[i] * window[i];
      im[i] = 0;
    }
    fftInPlace(re, im, this.plan);

    const mag = this.magnitude;
    const kMax = this.kMax;
    for (let k = 0; k <= kMax + 1; k += 1) mag[k] = Math.hypot(re[k], im[k]);

    // Global statistics for peak selection and tonalness.
    let globalMax = 0;
    let sumMag = 0;
    let sumLog = 0;
    let count = 0;
    for (let k = this.kMin; k <= kMax; k += 1) {
      const m = mag[k];
      if (m > globalMax) globalMax = m;
      sumMag += m;
      sumLog += Math.log(m + 1e-12);
      count += 1;
    }
    if (!(globalMax > 1e-9)) return this._emptySnapshot(rms, true);

    const arithmeticMean = sumMag / count;
    const geometricMean = Math.exp(sumLog / count);
    const flatness = Math.min(1, geometricMean / (arithmeticMean + 1e-12));
    // 0 for noise-like spectra, 1 for clearly tonal ones.
    const tonal = Math.max(0, Math.min(1, (0.62 - flatness) / 0.48));

    // Peak picking. A Hann main lobe is several bins wide, so every partial
    // yields exactly one local maximum; noise yields many weak ones.
    const peaks = [];
    const threshold = globalMax * 0.022;
    for (let k = this.kMin; k <= kMax; k += 1) {
      const m = mag[k];
      if (!(m > mag[k - 1] && m >= mag[k + 1] && m > threshold)) continue;

      // Parabolic interpolation in the log-magnitude domain.
      const a = Math.log(mag[k - 1] + 1e-12);
      const b = Math.log(m + 1e-12);
      const c = Math.log(mag[k + 1] + 1e-12);
      const denom = a - 2 * b + c;
      let delta = denom !== 0 ? (0.5 * (a - c)) / denom : 0;
      if (delta > 0.5) delta = 0.5;
      else if (delta < -0.5) delta = -0.5;

      const freq = ((k + delta) * sr) / n;
      const amp = Math.exp(b - 0.25 * (a - c) * delta);

      // Local contrast: reject ripples that barely rise above their
      // neighbourhood (cymbals, distortion, noisy speech).
      let neighbourSum = 0;
      let neighbourCount = 0;
      for (let j = k - 7; j <= k + 7; j += 1) {
        if (j === k || j <= 0 || j >= mag.length) continue;
        neighbourSum += mag[j];
        neighbourCount += 1;
      }
      const localMean = neighbourSum / Math.max(1, neighbourCount);
      const prominence = amp - localMean * 1.05;
      if (prominence < amp * 0.22) continue;

      peaks.push({ freq, amp, prominence });
    }

    if (peaks.length === 0) {
      this._decayTiny();
      return this._emptySnapshot(rms, true);
    }

    peaks.sort((p, q) => q.prominence - p.prominence);
    if (peaks.length > MAX_PEAKS) peaks.length = MAX_PEAKS;
    const maxProminence = peaks[0].prominence;

    const localHist = new Float64Array(TUNING_BINS);
    let tuningWeight = 0;
    for (const peak of peaks) {
      if (peak.freq < 70 || peak.freq > 1600) continue;
      const midiRaw = 69 + 12 * Math.log2(peak.freq / 440);
      const dev = (midiRaw - Math.round(midiRaw)) * 100; // −50 … +50 cents
      const w = Math.sqrt(peak.prominence / maxProminence) * (220 / peak.freq) ** 0.15;
      const pos = dev + 50;
      const b0 = Math.floor(pos);
      const frac = pos - b0;
      localHist[((b0 % TUNING_BINS) + TUNING_BINS) % TUNING_BINS] += w * (1 - frac);
      localHist[(b0 + 1 + TUNING_BINS) % TUNING_BINS] += w * frac;
      tuningWeight += w;
    }
    if (tuningWeight > 0) {
      for (let i = 0; i < TUNING_BINS; i += 1) this.tuningHist[i] += localHist[i];
      this._updateTuning();
    }
    const tuningRatio = 2 ** (this.tuningCents / 1200);

    const chroma = new Float64Array(12);
    for (const peak of peaks) {
      const w = Math.sqrt(peak.prominence / maxProminence) * (110 / Math.max(peak.freq, 110)) ** 0.22;
      const midi = 69 + 12 * Math.log2(peak.freq / (440 * tuningRatio));
      const pc = ((Math.round(midi) % 12) + 12) % 12;
      chroma[pc] += w;
    }

    let chromaSum = 0;
    for (let i = 0; i < 12; i += 1) chromaSum += chroma[i];
    if (!(chromaSum > 0)) {
      this._decayTiny();
      return this._emptySnapshot(rms, true);
    }

    this.usableFrames += 1;
    this.signalSeconds += dt;
    const frameWeight = Math.sqrt(rms) * (0.3 + 0.7 * tonal);
    for (let i = 0; i < 12; i += 1) {
      this.aggregate[i] += (chroma[i] / chromaSum) * frameWeight;
    }

    if (this.usableFrames >= this.minFrames) {
      const result = estimateKeyFromChroma(this.aggregate, { frames: this.usableFrames });
      if (result) this.lastResult = result;
    }

    return this._emptySnapshot(rms, true);
  }

  _decayTiny() {
    let total = 0;
    for (let i = 0; i < 12; i += 1) total += this.aggregate[i];
    if (total < 1e-12) this.aggregate.fill(0);
    let tunTotal = 0;
    for (let i = 0; i < TUNING_BINS; i += 1) tunTotal += this.tuningHist[i];
    if (tunTotal < 1e-12) this.tuningHist.fill(0);
  }

  _updateTuning() {
    const hist = this.tuningHist;
    let total = 0;
    for (let i = 0; i < TUNING_BINS; i += 1) total += hist[i];
    if (!(total > 1e-9)) return;

    // Circular Gaussian smoothing (σ ≈ 3 cents).
    const sigma = 3;
    const radius = 9;
    let best = -1;
    let bestVal = -1;
    let prevVal = 0;
    let nextVal = 0;
    const smoothed = new Float64Array(TUNING_BINS);
    for (let i = 0; i < TUNING_BINS; i += 1) {
      let acc = 0;
      for (let j = -radius; j <= radius; j += 1) {
        acc += hist[(i + j + TUNING_BINS) % TUNING_BINS] * Math.exp(-(j * j) / (2 * sigma * sigma));
      }
      smoothed[i] = acc;
      if (acc > bestVal) {
        bestVal = acc;
        best = i;
      }
    }
    prevVal = smoothed[(best - 1 + TUNING_BINS) % TUNING_BINS];
    nextVal = smoothed[(best + 1) % TUNING_BINS];
    const denom = prevVal - 2 * bestVal + nextVal;
    let delta = denom !== 0 ? (0.5 * (prevVal - nextVal)) / denom : 0;
    if (delta > 0.5) delta = 0.5;
    else if (delta < -0.5) delta = -0.5;

    let cents = best + delta - 50;
    if (cents >= 50) cents -= 100;
    if (cents < -50) cents += 100;
    this.tuningCents = cents;
  }
}

// ---------------------------------------------------------------------------
// Demo / diagnostic helper (not used by the extension)
// ---------------------------------------------------------------------------

/**
 * Runs the detector over a fixed buffer as if it were arriving in real time.
 * Handy for tests and offline diagnostics.
 */
export function analyseBuffer(samples, sampleRate = 48000, options = {}) {
  const detector = new KeyDetector({ sampleRate, ...options });
  const block = 4096;
  let last = null;
  let snapshots = 0;
  for (let offset = 0; offset < samples.length; offset += block) {
    const chunk = samples.subarray(offset, Math.min(samples.length, offset + block));
    const snaps = detector.push(chunk);
    if (snaps.length) {
      last = snaps[snaps.length - 1];
      snapshots += snaps.length;
    }
  }
  return { snapshot: last, detector, snapshots };
}
