import test from 'node:test';
import assert from 'node:assert/strict';

import { BpmDetector, estimateBpmFromOnsets } from '../bpm-detector.js';
import { renderBeat } from './synth.mjs';

function runDetector(samples, sampleRate = 48000) {
  const detector = new BpmDetector({ sampleRate });
  for (let offset = 0; offset < samples.length; offset += 4096) {
    detector.push(samples.subarray(offset, Math.min(samples.length, offset + 4096)));
  }
  return detector;
}

test('estimateBpmFromOnsets finds the tempo on a regular pulse train', () => {
  const hop = 0.01;
  for (const bpm of [75, 90, 100, 128, 140, 150, 170]) {
    const onsets = new Float64Array(Math.round(10 / hop));
    const period = 60 / bpm;
    for (let t = period; t < 10; t += period) onsets[Math.round(t / hop)] = 1;
    const result = estimateBpmFromOnsets(onsets, hop);
    assert.ok(result, `expected an estimate for ${bpm} BPM`);
    assert.ok(Math.abs(result.bpm - bpm) <= 1, `expected ~${bpm}, got ${result.bpm}`);
    assert.ok(result.confidence > 0 && result.confidence <= 1);
  }
});

test('estimateBpmFromOnsets rejects too-short or silent input', () => {
  const hop = 0.01;
  assert.equal(estimateBpmFromOnsets([], hop), null);
  assert.equal(estimateBpmFromOnsets(new Float64Array(50), hop), null); // 0.5 s
  assert.equal(estimateBpmFromOnsets(new Float64Array(900), hop), null); // flat, no variance
  assert.equal(estimateBpmFromOnsets(new Float64Array(900).fill(0.5), hop), null);
  assert.equal(estimateBpmFromOnsets(null, hop), null);
  assert.equal(estimateBpmFromOnsets(new Float64Array(900).fill(1), 0), null);
});

test('rendered beats: BPM is detected within ±1 on synthetic tracks', () => {
  const cases = [90, 110, 128, 140, 150];
  for (const bpm of cases) {
    const audio = renderBeat({ tonic: 4, mode: 'minor', bpm, seconds: 8, seed: 3, drums: true, lead: true, sampleRate: 48000 });
    const detector = runDetector(audio);
    assert.ok(detector.lastResult, `no BPM result for ${bpm} BPM`);
    assert.ok(
      Math.abs(detector.lastResult.bpm - bpm) <= 1,
      `expected ~${bpm} BPM, got ${detector.lastResult.bpm} (raw ${detector.lastResult.rawBpm})`,
    );
    assert.ok(detector.lastResult.confidence >= 0 && detector.lastResult.confidence <= 1);
    assert.equal(detector.lastResult.bpm, Math.round(detector.lastResult.rawBpm));
  }
});

test('BPM detector waits for enough audio and then updates periodically', () => {
  const audio = renderBeat({ tonic: 0, mode: 'major', bpm: 128, seconds: 7, seed: 1, drums: true, lead: true, sampleRate: 48000 });
  const detector = new BpmDetector({ sampleRate: 48000 });
  const updates = [];
  let elapsed = 0;
  for (let offset = 0; offset < audio.length; offset += 4096) {
    const chunk = audio.subarray(offset, Math.min(audio.length, offset + 4096));
    elapsed += chunk.length / 48000;
    const update = detector.push(chunk);
    if (update) updates.push({ at: elapsed, bpm: update.bpm });
  }
  assert.ok(updates.length >= 3, `expected several updates, got ${updates.length}`);
  assert.ok(updates[0].at >= 3.6, `first BPM estimate came too early (${updates[0].at.toFixed(2)}s)`);
  assert.ok(updates[0].at < 4.5, `first BPM estimate came too late (${updates[0].at.toFixed(2)}s)`);
  const gap = updates[updates.length - 1].at - updates[updates.length - 2].at;
  assert.ok(gap > 0.3 && gap < 0.8, `expected ~0.5s between updates, got ${gap.toFixed(2)}s`);
  assert.ok(Math.abs(detector.lastResult.bpm - 128) <= 1, `got ${detector.lastResult.bpm}`);
});

test('silence and a steady sine wave do not produce a BPM', () => {
  const silence = runDetector(new Float32Array(48000 * 5));
  assert.equal(silence.lastResult, null);
  assert.equal(silence.hasSignal, false);

  const tone = new Float32Array(48000 * 5);
  for (let i = 0; i < tone.length; i += 1) tone[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.2;
  const toneDetector = runDetector(tone);
  assert.equal(toneDetector.lastResult, null);
});

test('reset clears BPM history', () => {
  const audio = renderBeat({ tonic: 0, mode: 'major', bpm: 128, seconds: 7, seed: 1, sampleRate: 48000 });
  const detector = runDetector(audio);
  assert.ok(detector.lastResult);
  detector.reset();
  assert.equal(detector.lastResult, null);
  assert.equal(detector.onsets.length, 0);
  assert.equal(detector.frames, 0);
  const after = detector.push(new Float32Array(48000 * 4));
  assert.equal(after, null);
  assert.equal(detector.lastResult, null);
});
