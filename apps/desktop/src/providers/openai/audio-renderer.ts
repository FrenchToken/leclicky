// Hidden audio-only renderer for OpenAI Realtime over WebRTC (SPEC §H, D8, D9).
// Runs in a browser context with Chromium AEC3; the real API key never enters this renderer —
// main mints an ephemeral client secret and sends only that secret over IPC.voice.toAudio.

import { IPC } from '../../shared/ipc-channels';
import '../../shared/renderer-api';
import {
  RealtimeEventMapper,
  buildSendTextEvents,
  buildSessionUpdateEvent,
  buildSpeakAckEvent,
  buildStopTalkingEvents,
  buildToolOutputEvents,
  buildWebRtcInterruptEvents,
  type AudioFromRendererMessage,
  type AudioToRendererMessage,
  type RealtimeClientEvent,
} from './events';

interface ActiveSession {
  pc: RTCPeerConnection;
  dc: RTCDataChannel;
  stream: MediaStream;
  audioEl: HTMLAudioElement;
  mode: 'toggle' | 'hands-free';
  mapper: RealtimeEventMapper;
}

let active: ActiveSession | null = null;

function postToMain(msg: AudioFromRendererMessage): void {
  window.openclicky.send(IPC.voice.fromAudio, msg);
}

function sendDataChannelEvents(dc: RTCDataChannel, events: RealtimeClientEvent[]): void {
  if (dc.readyState !== 'open') return;
  for (const ev of events) {
    dc.send(JSON.stringify(ev));
  }
}

function teardown(): void {
  if (!active) return;
  const session = active;
  active = null;
  try {
    session.dc.close();
  } catch {
    // ignore close errors
  }
  try {
    session.pc.close();
  } catch {
    // ignore close errors
  }
  for (const track of session.stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // ignore stop errors
    }
  }
  session.audioEl.srcObject = null;
  session.audioEl.remove();
}

async function handleConnect(msg: Extract<AudioToRendererMessage, { type: 'connect' }>): Promise<void> {
  teardown();

  const mapper = new RealtimeEventMapper();
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch (err) {
    const message = `Microphone access failed: ${(err as Error).message}`;
    postToMain({
      type: 'voice-event',
      event: { type: 'error', code: 'mic_error', message, recoverable: false, tsMs: Date.now() },
    });
    postToMain({ type: 'connect-result', ok: false, error: message });
    return;
  }

  const pc = new RTCPeerConnection();
  const audioEl = document.createElement('audio');
  audioEl.autoplay = true;
  document.body.appendChild(audioEl);

  pc.ontrack = (event) => {
    const [remoteStream] = event.streams;
    if (remoteStream) audioEl.srcObject = remoteStream;
  };

  // In toggle mode, mute mic tracks until startTalking() is called.
  const startEnabled = msg.mode === 'hands-free';
  for (const track of stream.getAudioTracks()) {
    track.enabled = startEnabled;
    pc.addTrack(track, stream);
  }

  const dc = pc.createDataChannel('oai-events');
  active = { pc, dc, stream, audioEl, mode: msg.mode, mapper };

  dc.addEventListener('open', () => {
    sendDataChannelEvents(dc, [
      buildSessionUpdateEvent({
        instructions: msg.instructions,
        mode: msg.mode,
        voice: msg.voice,
        tools: msg.tools,
      }),
    ]);
  });

  dc.addEventListener('message', (event) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(String(event.data));
    } catch {
      return;
    }
    const mapped = mapper.map(parsed);
    for (const voiceEvent of mapped) {
      postToMain({ type: 'voice-event', event: voiceEvent });
    }
  });

  dc.addEventListener('error', () => {
    postToMain({
      type: 'voice-event',
      event: {
        type: 'error',
        code: 'datachannel_error',
        message: 'OpenAI Realtime data channel error',
        recoverable: true,
        tsMs: Date.now(),
      },
    });
  });

  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    const res = await fetch(msg.callsUrl, {
      method: 'POST',
      body: offer.sdp,
      headers: {
        Authorization: `Bearer ${msg.clientSecret}`,
        'Content-Type': 'application/sdp',
      },
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`SDP exchange failed (${res.status}): ${detail.slice(0, 200)}`);
    }

    const answerSdp = await res.text();
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp });
    postToMain({ type: 'connect-result', ok: true });
  } catch (err) {
    teardown();
    const message = (err as Error).message || 'WebRTC connection failed';
    postToMain({
      type: 'voice-event',
      event: { type: 'error', code: 'webrtc_error', message, recoverable: true, tsMs: Date.now() },
    });
    postToMain({ type: 'connect-result', ok: false, error: message });
  }
}

function setMicEnabled(enabled: boolean): void {
  if (!active) return;
  for (const track of active.stream.getAudioTracks()) {
    track.enabled = enabled;
  }
}

window.openclicky.on(IPC.voice.toAudio, (raw) => {
  if (!raw || typeof raw !== 'object') return;
  const msg = raw as AudioToRendererMessage;

  switch (msg.type) {
    case 'connect':
      void handleConnect(msg);
      break;

    case 'disconnect':
      teardown();
      break;

    case 'start-talking':
      setMicEnabled(true);
      break;

    case 'stop-talking':
      if (!active) break;
      if (active.mode === 'toggle') {
        setMicEnabled(false);
        sendDataChannelEvents(active.dc, buildStopTalkingEvents());
      }
      break;

    case 'tool-output':
      if (!active) break;
      sendDataChannelEvents(
        active.dc,
        buildToolOutputEvents(msg.callId, msg.output, msg.triggerResponse ?? true),
      );
      break;

    case 'send-text':
      if (!active) break;
      sendDataChannelEvents(active.dc, buildSendTextEvents(msg.text));
      break;

    case 'speak-ack': {
      if (!active) break;
      const state = active.mapper.getState();
      if (!state.responseActive && !state.audioPlaying) {
        sendDataChannelEvents(active.dc, [buildSpeakAckEvent(msg.text)]);
      }
      break;
    }

    case 'interrupt': {
      if (!active) break;
      // D9: WebRTC manual interrupt sends response.cancel + output_audio_buffer.clear only;
      // never conversation.item.truncate on WebRTC.
      const state = active.mapper.getState();
      const events = buildWebRtcInterruptEvents({
        responseActive: state.responseActive,
        audioPlaying: state.audioPlaying,
      });
      sendDataChannelEvents(active.dc, events);
      break;
    }
  }
});

window.openclicky.send(IPC.voice.audioReady);
