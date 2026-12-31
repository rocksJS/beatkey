/*
 * BeatKey BPM detector.
 *
 * Pure JavaScript, no dependencies. Estimates the tempo of the audio stream
 * from an onset envelope (frame-energy flux) using autocorrelation with a
 * harmonic comb and a soft tempo prior. Designed for beats/EDM in the
 * 60–200 BPM range; runs locally on the same mono PCM stream as the key
 * detector.
 */

const FRAME_SIZE = 1024; // ~21 ms at 48 kHz
const HOP_SIZE = 512; // ~10.7 ms at 48 kHz
const HISTORY_SECONDS = 12;
const MIN_ANALYSIS_SECONDS = 3.6;
const UPDATE_INTERVAL_SECONDS = 0.5;
const MIN_BPM = 60;
const MAX_BPM = 200;
const PRIOR_CENTER_BPM = 128;
const PRIOR_SIGMA_OCTAVES = 0.85;
const MIN_ONSET_VARIANCE = 1e-9;
const MIN_BEST_SCORE = 0.18; // rejects near-flat envelopes (steady tones, noise)
const MAX_ONSET_SAMPLES = 960; // cap history to keep autocorrelation cheap

/**
 * Estimates BPM from an onset-strength envelope.
 *
 * @param {ArrayLike<number>} onsets onset strengths sampled at fixed hops
 * @param {number} hopSeconds seconds per onset sample
 * @param {{minBpm?: number, maxBpm?: number, minSeconds?: number}} [options]
 * @returns {null | {bpm: number, rawBpm: number, confidence: number, bestScore: number, runnerUpScore: number}}
 */
export function estimateBpmFromOnsets(onsets, hopSeconds, options = {}) {
  const minBpm = options.minBpm ?? MIN_BPM;
  const maxBpm = options.maxBpm ?? MAX_BPM;
  const minSeconds = options.minSeconds ?? MIN_ANALYSIS_SECONDS;
  const priorCenter = options.priorCenter ?? PRIOR_CENTER_BPM;
  const priorSigma = options.priorSigma ?? PRIOR_SIGMA_OCTAVES;
  const n = onsets?.length || 0;
  if (n < 16 || !(hopSeconds > 0)) return null;

  const seconds = n * hopSeconds;
  if (seconds < minSeconds) return null;

  // Mean-remove and normalise; trim to the most recent 10-12 seconds.
  const start = Math.max(0, n - MAX_ONSET_SAMPLES);
  const len = n - start;
  if (len * hopSeconds < minSeconds) return null;
  const x = new Float64Array(len);
  let mean = 0;
  for (let i = 0; i < len; i += 1) mean += onsets[start + i];
  mean /= len;
  let variance = 0;
  for (let i = 0; i < len; i += 1) {
    const v = onsets[start + i] - mean;
    x[i] = v;
    variance += v * v;
  }
  variance /= len;
  if (!(variance > MIN_ONSET_VARIANCE)) return null;

  // Normalised autocorrelation at a (possibly fractional) lag.  A linear
  // interpolation over integer lags keeps the tempo grid smooth.
  const maxLag = Math.floor(len / 2);
  const cache = new Float64Array(maxLag + 1).fill(NaN);
  const rInt = (lag) => {
    if (lag < 1) return 0;
    if (lag > maxLag) return 0;
    if (!Number.isNaN(cache[lag])) return cache[lag];
    let sum = 0;
    for (let i = lag; i < len; i += 1) sum += x[i] * x[i - lag];
    const value = sum / ((len - lag) * variance);
    cache[lag] = value;
    return value;
  };
  const r = (lag) => {
    if (lag < 1 || lag >= maxLag) return 0;
    const lo = Math.floor(lag);
    const hi = Math.min(maxLag, lo + 1);
    const f = lag - lo;
    return rInt(lo) * (1 - f) + rInt(hi) * f;
  };

  const evaluate = (bpm) => {
    const lag = 60 / (bpm * hopSeconds);
    if (lag < 2 || lag * 4 > maxLag) return -Infinity;
    // Harmonic comb: true beat period plus 2x, 3x and 4x multiples.
    let comb = r(lag);
    if (lag * 2 <= maxLag) comb += 0.5 * r(lag * 2);
    if (lag * 3 <= maxLag) comb += 0.33 * r(lag * 3);
    if (lag * 4 <= maxLag) comb += 0.25 * r(lag * 4);
    const octaves = Math.log2(bpm / priorCenter);
    const prior = Math.exp(-0.5 * (octaves / priorSigma) ** 2);
    return comb * prior;
  };

  // Search on a 0.5 BPM grid and refine around the best candidate.
  let bestBpm = 0;
  let bestScore = -Infinity;
  let scores = [];
  for (let bpm = minBpm; bpm <= maxBpm + 1e-9; bpm += 0.5) {
    const score = evaluate(bpm);
    scores.push({ bpm, score });
    if (score > bestScore) {
      bestScore = score;
      bestBpm = bpm;
    }
  }
  if (!(bestScore > MIN_BEST_SCORE) || bestBpm <= 0) return null;

  // Refine to 0.05 BPM around the coarse winner.
  let refinedBpm = bestBpm;
  let refinedScore = bestScore;
  for (let bpm = Math.max(minBpm, bestBpm - 1); bpm <= Math.min(maxBpm, bestBpm + 1) + 1e-9; bpm += 0.05) {
    const score = evaluate(bpm);
    if (score > refinedScore) {
      refinedScore = score;
      refinedBpm = bpm;
    }
  }

  // Runner-up: best candidate at least 4% away from the winner.
  let runnerUp = 0;
  for (const entry of scores) {
    if (Math.abs(entry.bpm - refinedBpm) / refinedBpm < 0.04) continue;
    if (entry.score > runnerUp) runnerUp = entry.score;
  }

  const bpmRounded = Math.round(refinedBpm);
  let confidence = refinedScore > 0 ? 1 - Math.max(0, runnerUp) / refinedScore : 0;
  if (!Number.isFinite(confidence)) confidence = 0;
  confidence = Math.max(0, Math.min(1, confidence));
  // More heard audio -> steadier estimate.
  const dataFactor = 0.55 + 0.45 * Math.min(1, seconds / 8);
  confidence *= dataFactor;

  return {
    bpm: bpmRounded,
    rawBpm: Math.round(refinedBpm * 100) / 100,
    confidence: Math.round(confidence * 1000) / 1000,
    bestScore: Math.round(refinedScore * 10000) / 10000,
    runnerUpScore: Math.round(Math.max(0, runnerUp) * 10000) / 10000,
  };
}

export class BpmDetector {
  /**
   * @param {object} [options]
   * @param {number} [options.sampleRate=48000]
   */
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 48000;
    // Keep frame/hop durations ~21/10.7 ms at 48 kHz; scale by sample rate.
    this.hopSize = Math.max(64, Math.round((options.sampleRate || 48000) * (HOP_SIZE / 48000)));
    this.frameSize = this.hopSize * 2;
    this.hopSeconds = this.hopSize / this.sampleRate;
    this.maxFrames = Math.ceil(HISTORY_SECONDS / this.hopSeconds);
    this.updateEveryFrames = Math.max(1, Math.round(UPDATE_INTERVAL_SECONDS / this.hopSeconds));
    this.reset();
  }

  reset() {
    this.pending = new Float32Array(this.frameSize);
    this.pendingLen = 0;
    this.onsets = [];
    this.prevRms = 0;
    this.framesSinceUpdate = 0;
    this.frames = 0;
    this.lastResult = null;
    this.hasSignal = false;
  }

  /**
   * Feeds mono PCM samples. Returns the latest BPM estimate when it was
   * recomputed on this batch, otherwise null (use `lastResult` to read it).
   */
  push(samples) {
    if (!samples || samples.length === 0) return null;
    let updated = null;
    let offset = 0;
    while (offset < samples.length) {
      const space = this.frameSize - this.pendingLen;
      const take = Math.min(space, samples.length - offset);
      this.pending.set(samples.subarray(offset, offset + take), this.pendingLen);
      this.pendingLen += take;
      offset += take;

      if (this.pendingLen === this.frameSize) {
        updated = this._processFrame() || updated;
        this.pending.copyWithin(0, this.hopSize);
        this.pendingLen = this.frameSize - this.hopSize;
      }
    }
    return updated;
  }

  _processFrame() {
    const frame = this.pending;
    const n = this.frameSize;
    let sumSq = 0;
    for (let i = 0; i < n; i += 1) {
      const v = frame[i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / n);
    this.frames += 1;

    if (rms < 0.0008) {
      // Near-silence: keep history but do not feed noise into the envelope.
      this.prevRms = rms;
      return null;
    }
    this.hasSignal = true;

    // Onset strength: half-wave rectified rise of the amplitude envelope.
    const rise = Math.max(0, rms - this.prevRms);
    this.prevRms = rms * 0.6 + this.prevRms * 0.4;
    this.onsets.push(rise);
    if (this.onsets.length > this.maxFrames) this.onsets.shift();

    this.framesSinceUpdate += 1;
    if (this.framesSinceUpdate < this.updateEveryFrames) return null;
    this.framesSinceUpdate = 0;

    const estimate = estimateBpmFromOnsets(this.onsets, this.hopSeconds);
    if (estimate) {
      this.lastResult = estimate;
      return estimate;
    }
    return null;
  }
}
