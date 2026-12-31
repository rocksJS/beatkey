/*
 * BeatKey offscreen document.
 *
 * Receives a tab-capture stream id from the service worker, connects the
 * captured audio back to the speakers (tabCapture mutes the tab by default),
 * taps it into an AudioWorklet and runs the key detector on the samples.
 * Nothing leaves the browser.
 */

import { KeyDetector } from './key-detector.js';
import { BpmDetector } from './bpm-detector.js';

let session = null;
let captureCounter = 0;

function safeDisconnect(node) {
  try {
    node?.disconnect();
  } catch {
    // already disconnected
  }
}

async function teardown() {
  const s = session;
  session = null;
  captureCounter += 1;
  if (!s) return;

  try {
    s.track.onended = null;
  } catch {
    // ignore
  }
  if (s.worklet) {
    try {
      s.worklet.port.onmessage = null;
      s.worklet.port.postMessage({ type: 'stop' });
      s.worklet.port.close();
    } catch {
      // ignore
    }
  }
  safeDisconnect(s.source);
  safeDisconnect(s.worklet);
  safeDisconnect(s.silentGain);
  try {
    s.stream.getTracks().forEach((track) => track.stop());
  } catch {
    // ignore
  }
  try {
    await s.ctx.close();
  } catch {
    // ignore
  }
}

function emit(s, snapshot) {
  try {
    chrome.runtime
      .sendMessage({
        target: 'background',
        type: 'analysis',
        sessionId: s.sessionId,
        snapshot,
      })
      .catch(() => {});
  } catch {
    // Extension context invalidated (e.g. extension reloaded).
  }
}

function handleSamples(s, samples) {
  if (!s || session !== s || s.blocked) return;
  let snapshots;
  try {
    if (s.bpmDetector) {
      const bpmUpdate = s.bpmDetector.push(samples);
      if (bpmUpdate) s.latestBpm = bpmUpdate;
    }
    snapshots = s.detector.push(samples);
  } catch (error) {
    console.error('[BeatKey] detector error:', error);
    return;
  }
  if (snapshots.length > 0) {
    const snapshot = snapshots[snapshots.length - 1];
    const bpm = s.latestBpm || (s.bpmDetector ? s.bpmDetector.lastResult : null);
    emit(s, bpm ? { ...snapshot, bpm } : snapshot);
  }
}

async function startCapture({ sessionId, streamId, blocked }) {
  // One clean capture at a time.
  await teardown();
  const token = ++captureCounter;

  let stream = null;
  let ctx = null;
  let source = null;
  let worklet = null;
  let silentGain = null;

  const abort = async () => {
    safeDisconnect(source);
    safeDisconnect(worklet);
    safeDisconnect(silentGain);
    try {
      stream?.getTracks().forEach((track) => track.stop());
    } catch {
      // ignore
    }
    try {
      await ctx?.close();
    } catch {
      // ignore
    }
  };

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId,
        },
      },
      video: false,
    });
    if (token !== captureCounter) {
      stream.getTracks().forEach((track) => track.stop());
      throw new Error('Capture was superseded');
    }

    const track = stream.getAudioTracks()[0];
    if (!track) throw new Error('Captured stream has no audio track');

    ctx = new AudioContext({ latencyHint: 'interactive' });
    source = ctx.createMediaStreamSource(stream);

    // tabCapture suppresses local playback; route the captured audio back to
    // the speakers so the user keeps hearing the video.
    source.connect(ctx.destination);

    await ctx.audioWorklet.addModule(chrome.runtime.getURL('audio-worklet.js'));
    if (token !== captureCounter) {
      await abort();
      throw new Error('Capture was superseded');
    }

    worklet = new AudioWorkletNode(ctx, 'beatkey-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 2,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { batchSize: 4096 },
    });
    silentGain = ctx.createGain();
    silentGain.gain.value = 0;

    const detector = new KeyDetector({ sampleRate: ctx.sampleRate });
    const bpmDetector = new BpmDetector({ sampleRate: ctx.sampleRate });
    const s = {
      token,
      sessionId,
      ctx,
      stream,
      track,
      source,
      worklet,
      silentGain,
      detector,
      bpmDetector,
      latestBpm: null,
      blocked: Boolean(blocked),
    };

    session = s;
    worklet.port.onmessage = (event) => {
      if (event.data?.type === 'samples') handleSamples(s, event.data.samples);
    };

    source.connect(worklet);
    worklet.connect(silentGain);
    silentGain.connect(ctx.destination);

    track.addEventListener('ended', () => {
      if (session !== s) return;
      try {
        chrome.runtime
          .sendMessage({ target: 'background', type: 'capture-ended', sessionId: s.sessionId })
          .catch(() => {});
      } catch {
        // ignore
      }
    });

    await ctx.resume();
    if (token !== captureCounter) {
      await abort();
      throw new Error('Capture was superseded');
    }

    return { ok: true, sampleRate: ctx.sampleRate };
  } catch (error) {
    if (session && session.token === token) {
      await teardown();
    } else {
      await abort();
    }
    throw error;
  }
}

async function handleMessage(message) {
  if (!message || message.target !== 'offscreen') return undefined;

  switch (message.type) {
    case 'start': {
      try {
        return await startCapture(message);
      } catch (error) {
        return { ok: false, error: `${error?.name || 'Error'}: ${error?.message || error}` };
      }
    }
    case 'stop': {
      await teardown();
      return { ok: true };
    }
    case 'reset': {
      if (session && message.sessionId === session.sessionId) {
        session.detector.reset();
        session.bpmDetector?.reset();
        session.latestBpm = null;
        session.blocked = false;
      }
      return { ok: true };
    }
    case 'set-blocked': {
      if (session && message.sessionId === session.sessionId) {
        const blocked = Boolean(message.blocked);
        if (blocked !== session.blocked) {
          session.blocked = blocked;
          if (blocked) {
            session.detector.reset();
            session.bpmDetector?.reset();
            session.latestBpm = null;
          }
        }
      }
      return { ok: true };
    }
    default:
      return { ok: false, error: `Unknown offscreen message: ${message.type}` };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return undefined;
  handleMessage(message)
    .then((response) => sendResponse(response))
    .catch((error) => sendResponse({ ok: false, error: String(error?.message || error) }));
  return true; // keep the channel open for the async response
});
