import test from 'node:test';
import assert from 'node:assert/strict';

import {
  KeyDetector,
  analyseBuffer,
  camelotFor,
  describeKey,
  estimateKeyFromChroma,
} from '../key-detector.js';
import { renderBeat, renderPad } from './synth.mjs';

const SR = 48000;

test('Camelot wheel: all 24 keys', () => {
  const major = ['8B', '3B', '10B', '5B', '12B', '7B', '2B', '9B', '4B', '11B', '6B', '1B'];
  const minor = ['5A', '12A', '7A', '2A', '9A', '4A', '11A', '6A', '1A', '8A', '3A', '10A'];
  for (let pc = 0; pc < 12; pc += 1) {
    assert.equal(camelotFor(pc, 'major'), major[pc]);
    assert.equal(camelotFor(pc, 'minor'), minor[pc]);
  }
});

test('describeKey formats names for the popup', () => {
  const key = describeKey(6, 'minor');
  assert.equal(key.name, 'F♯ minor');
  assert.equal(key.nameAscii, 'F# minor');
  assert.equal(key.russian, 'фа-диез минор');
  assert.equal(key.short, 'F#m');
  assert.equal(key.camelot, '11A');

  const flat = describeKey(10, 'major');
  assert.equal(flat.name, 'A♯ major');
  assert.equal(flat.russian, 'ля-диез мажор');
  assert.equal(flat.camelot, '6B');
});

test('silence produces heartbeats but no key', () => {
  const detector = new KeyDetector({ sampleRate: SR });
  const silence = new Float32Array(SR * 3);
  const snapshots = [];
  for (let offset = 0; offset < silence.length; offset += 4096) {
    snapshots.push(...detector.push(silence.subarray(offset, Math.min(silence.length, offset + 4096))));
  }
  assert.ok(snapshots.length >= 4, 'expected periodic heartbeats');
  const last = snapshots[snapshots.length - 1];
  assert.equal(last.signal, false);
  assert.equal(last.key, null);
  assert.equal(last.chroma, null);
  assert.equal(last.candidates.length, 0);
});

test('clean major and minor triads are identified', () => {
  const cMajor = analyseBuffer(renderPad([60, 64, 67], 3, SR, 0, 3), SR).snapshot;
  assert.equal(cMajor.key.name, 'C major');
  assert.equal(cMajor.key.camelot, '8B');
  assert.ok(cMajor.key.confidence > 0.6);
  assert.equal(cMajor.chroma.length, 12);
  assert.equal(cMajor.signal, true);

  const aMinor = analyseBuffer(renderPad([57, 60, 64], 3, SR, 0, 4), SR).snapshot;
  assert.equal(aMinor.key.name, 'A minor');
  assert.equal(aMinor.key.camelot, '8A');
  assert.ok(aMinor.key.confidence > 0.6);
});

test('detects off-standard tuning and still names the key', () => {
  for (const detune of [-35, -12, 0, 12, 25, 42]) {
    const { snapshot } = analyseBuffer(renderPad([60, 64, 67], 4, SR, detune, 2), SR);
    assert.equal(snapshot.key.name, 'C major', `detune ${detune} cents`);
    assert.ok(
      Math.abs(snapshot.tuning.cents - detune) < 3,
      `tuning ${snapshot.tuning.cents} should be close to ${detune}`,
    );
    const expectedA4 = 440 * 2 ** (detune / 1200);
    assert.ok(Math.abs(snapshot.tuning.a4 - expectedA4) < 0.8);
  }
});

test('I–IV–V–I beat is recognised in every key at 44.1 kHz', () => {
  for (const mode of ['major', 'minor']) {
    for (let tonic = 0; tonic < 12; tonic += 1) {
      const audio = renderBeat({
        tonic,
        mode,
        seconds: 8,
        bpm: 124,
        seed: 9,
        progression: [0, 3, 4, 0],
        sampleRate: 44100,
      });
      const { snapshot } = analyseBuffer(audio, 44100);
      const want = describeKey(tonic, mode);
      assert.equal(snapshot.key.name, want.name, `expected ${want.name}, got ${snapshot.key.name}`);
      assert.equal(snapshot.key.camelot, want.camelot);
    }
  }
});

test('full synthetic beat: E minor, candidates and confidence are consistent', () => {
  const audio = renderBeat({
    tonic: 4,
    mode: 'minor',
    seconds: 8,
    bpm: 128,
    seed: 4,
    progression: [0, 3, 4, 0],
    sampleRate: SR,
  });
  const { snapshot } = analyseBuffer(audio, SR);
  assert.equal(snapshot.key.name, 'E minor');
  assert.equal(snapshot.key.camelot, '9A');
  assert.ok(snapshot.key.confidence >= 0.7 && snapshot.key.confidence <= 0.96);
  assert.equal(snapshot.candidates.length, 24);
  assert.equal(snapshot.candidates[0].name, snapshot.key.name);

  let probabilitySum = 0;
  for (let i = 0; i < snapshot.candidates.length; i += 1) {
    probabilitySum += snapshot.candidates[i].probability;
    if (i > 0) {
      assert.ok(snapshot.candidates[i - 1].score >= snapshot.candidates[i].score, 'sorted by score');
    }
  }
  assert.ok(Math.abs(probabilitySum - 1) < 0.05, `probabilities should sum to ~1, got ${probabilitySum}`);

  // Chroma display values are finite and normalised to the strongest pitch class.
  assert.equal(Math.max(...snapshot.chroma), 1);
  assert.ok(snapshot.chroma.every((v) => Number.isFinite(v) && v >= 0 && v <= 1));
});

test('first snapshot waits for a full window, key arrives on the second one', () => {
  const audio = renderPad([60, 64, 67], 3, SR, 0, 5);
  const detector = new KeyDetector({ sampleRate: SR });
  const events = [];
  let elapsed = 0;
  for (let offset = 0; offset < audio.length; offset += 1024) {
    const chunk = audio.subarray(offset, Math.min(audio.length, offset + 1024));
    elapsed += chunk.length / SR;
    for (const snap of detector.push(chunk)) {
      events.push({ at: elapsed, hasKey: Boolean(snap.key), frames: snap.frames });
    }
  }
  assert.ok(events.length >= 3);
  assert.ok(events[0].at > 0.65 && events[0].at < 0.8, `first window at ${events[0].at}`);
  assert.equal(events[0].hasKey, false, 'one window is not enough');
  assert.equal(events[1].hasKey, true, 'second overlapping window gives a key');
  assert.ok(events[1].at < 1.6);
});

test('reset clears aggregated history', () => {
  const detector = new KeyDetector({ sampleRate: SR });
  const audio = renderPad([60, 64, 67], 3, SR, 0, 6);
  detector.push(audio);
  assert.equal(detector.lastResult.key.name, 'C major');
  detector.reset();
  assert.equal(detector.lastResult, null);
  assert.equal(detector.usableFrames, 0);
  const snaps = detector.push(new Float32Array(SR * 2));
  const last = snaps[snaps.length - 1];
  assert.equal(last.key, null);
  assert.equal(last.signal, false);
});

test('confidence grows with more heard frames', () => {
  const audio = renderPad([60, 64, 67], 2, SR, 0, 7);
  const { detector } = analyseBuffer(audio, SR);
  const chroma = Array.from(detector.aggregate);
  const early = estimateKeyFromChroma(chroma, { frames: 2 });
  const late = estimateKeyFromChroma(chroma, { frames: 12 });
  assert.equal(early.key.name, 'C major');
  assert.equal(late.key.name, 'C major');
  assert.ok(late.key.confidence > early.key.confidence);
  assert.ok(early.key.confidence >= 0.05 && early.key.confidence <= 0.96);
});

test('estimateKeyFromChroma validates its input', () => {
  assert.equal(estimateKeyFromChroma(new Array(12).fill(0)), null);
  assert.equal(estimateKeyFromChroma(Array.from({ length: 12 }, () => NaN)), null);
  assert.equal(estimateKeyFromChroma(new Array(12).fill(-1)), null);

  const result = estimateKeyFromChroma([10, 0, 1, 0, 3, 2, 0, 4, 0, 1, 0, 1], { frames: 6 });
  assert.equal(result.candidates.length, 24);
  assert.equal(new Set(result.candidates.map((c) => c.camelot)).size, 24);
});

test('white noise does not crash and is never reported with high confidence', () => {
  let seed = 123456789;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const noise = new Float32Array(SR * 4);
  for (let i = 0; i < noise.length; i += 1) noise[i] = (rand() * 2 - 1) * 0.15;
  const { snapshot } = analyseBuffer(noise, SR);
  assert.equal(snapshot.signal, true);
  if (snapshot.key) {
    assert.ok(snapshot.key.confidence < 0.75, `noise confidence ${snapshot.key.confidence} should stay modest`);
  }
});
