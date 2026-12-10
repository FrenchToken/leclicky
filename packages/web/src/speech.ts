// Route full UI commands and explicitly dictated RDV questions to the interface.
const page =
  "(?:(?:la page|l'onglet|la rubrique|le dossier|la vue|l'écran) (?:des? |du |de la |de l'|de )?)?" +
  "(?:les |le |la |l'|mes |mon |ma )?" +
  "(?:accueil|carnet|dossier|synthèse(?: médecin)?|médecin|consultation|discussion|chat|documents?|mesures?|analyses?|bilans?|médicaments?|traitements?|rendez-vous|corps(?: 3d)?|chronologie|parcours|connexions?|portails?|connecteurs?|caméra|photo|ajouter|paramètres|profil|vidéo)";
const navigation = new RegExp(`^(?:ouvre(?:z)?|affiche(?:z)?|montre(?:z)?(?:-moi)?|va sur|allez sur|retour à) ${page}$`);
const appointment = "(?:(?:à |au |pour )?(?:(?:mon|le|ce) )?(?:prochain )?rendez-vous(?: (?:avec|du) [^?!;,:]+)?)";
const addRdvQuestion = new RegExp(`^ajoutez? (?:une|la|cette) question(?: (?:"[^"]+"|«[^»]+»))? ${appointment}(?:\\s*:\\s*\\S.*)?$`);
const markRdvQuestion = new RegExp(`^(?:(?:cochez?|décochez?) (?:la|cette) question|marquez? (?:la|cette) question comme (?:répondue|non répondue))(?: ${appointment})?$`);
const openDocument = /^(?:ouvre|affiche|montre)z?(?:-moi)? (?:(?:ce|le dernier|un) document|le document (?:"[^"]+"|«[^»]+»))$/;

// 44-byte silent PCM WAV to genuinely unlock <audio> playback inside an iOS Safari tap gesture.
const SILENT_WAV = 'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBIAAAABAAEARKwAAIhYAQACABAAAABkYXRhAgAAAAEA';
const MAX_TTS_CHUNK_CHARS = 750;
const TTS_COOLDOWN_MS = 15_000;

let sharedAudioEl: HTMLAudioElement | null = null;
let activeUtterance: SpeechSynthesisUtterance | null = null;
let synthPrimed = false;
let ttsCooldownUntil = 0;
let stopActiveSpeech: (() => void) | undefined;

export interface VerifiedSpeechOptions {
  onStart?: () => void;
  onEnd?: () => void;
  onBlocked?: (error?: unknown) => void;
  echoGuardTailMs?: number;
  onEchoGuardChange?: (active: boolean) => void;
}

export function stopVerifiedSpeech(): void {
  stopActiveSpeech?.();
}

function normalizeCommand(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/[’]/g, "'").trim()
    .replace(/[.!?]+$/, '').trim().replace(/\s+/g, ' ');
}

export function rdvReviewAction(text: string): 'add_question' | 'check_question' | undefined {
  const command = normalizeCommand(text);
  if (addRdvQuestion.test(command)) return 'add_question';
  if (markRdvQuestion.test(command)) return 'check_question';
}

export function conversationalReply(text: string): string | undefined {
  const command = normalizeCommand(text);
  if (/^(?:(?:bonjour|bonsoir|salut|coucou|all[oô]|hey|hello)[\s,]*)?(?:est-ce que )?(?:tu m'entends|vous m'entendez|ça marche|ca marche|t'es là|tu es là)$/.test(command)) {
    return 'Oui, je vous entends bien. Que voulez-vous regarder dans votre dossier ?';
  }
  if (/^(?:bonjour|bonsoir|salut|coucou|all[oô])(?:[\s,]+(?:ça va|ca va|comment vas-tu|comment allez-vous))?$/.test(command)) {
    return 'Bonjour ! Comment puis-je vous aider ?';
  }
  if (/^(?:merci|merci beaucoup|super merci|parfait merci)$/.test(command)) {
    return 'Avec plaisir.';
  }
  return undefined;
}

export function allowsDirectGuideResponse(text: string): boolean {
  const command = normalizeCommand(text);
  return Boolean(conversationalReply(text)) ||
    navigation.test(command) ||
    openDocument.test(command) ||
    /^(?:d'accord|ok|stop|arrête(?:z)?|répète(?:z)?|annule(?:z)?|page précédente|page suivante)$/.test(command) ||
    /^(?:défile(?:z)? vers le (?:haut|bas)|remonte(?:z)?|descend(?:ez|s)?|zoome(?:z)?(?: en (?:avant|arrière))?|dézoome(?:z)?|(?:active|désactive)(?:z)? le (?:stylo|mode dessin)|(?:surligne|pointe)(?:z)? (?:ce bouton|cette zone|ce titre))$/.test(command);
}

export const VERIFICATION_UNAVAILABLE = 'Non établi dans le dossier. La vérification est indisponible.';
export const NOT_FOUND_IN_RECORD = 'Je n’ai pas trouvé cette information dans votre dossier.';

/** Split arbitrary verified speech on sentence boundaries without dropping any text. */
export function splitSpeechChunks(text: string, maxChars = MAX_TTS_CHUNK_CHARS): string[] {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxChars) return [clean];
  const sentences = clean.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const chunks: string[] = [];
  let current = '';
  const flush = () => {
    const trimmed = current.trim();
    if (trimmed) chunks.push(trimmed);
    current = '';
  };
  for (const rawSentence of sentences) {
    const sentence = rawSentence.trim();
    if (!sentence) continue;
    if (sentence.length > maxChars) {
      flush();
      const words = sentence.split(/\s+/);
      let part = '';
      for (const word of words) {
        if (part && part.length + 1 + word.length > maxChars) {
          chunks.push(part);
          part = word;
        } else {
          part = part ? `${part} ${word}` : word;
        }
      }
      if (part) chunks.push(part);
      continue;
    }
    if (current && current.length + 1 + sentence.length > maxChars) {
      flush();
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  flush();
  return chunks;
}

function isTtsCoolingDown(): boolean {
  return Date.now() < ttsCooldownUntil;
}

function markTtsCooldown(): void {
  ttsCooldownUntil = Date.now() + TTS_COOLDOWN_MS;
}

/** Test helper to reset cooldown and audio element state cleanly. */
export function resetTtsCooldown(): void {
  ttsCooldownUntil = 0;
  synthPrimed = false;
  sharedAudioEl = null;
  activeUtterance = null;
}

function attachHiddenAudio(audio: HTMLAudioElement): void {
  if (typeof document === 'undefined' || !document.body || audio.isConnected) return;
  if (audio.style) audio.style.display = 'none';
  if (typeof document.body.appendChild === 'function') document.body.appendChild(audio);
  else document.body.append?.(audio);
}

function ensureAudioElement(): HTMLAudioElement | null {
  if (typeof document === 'undefined' || typeof HTMLAudioElement === 'undefined') return null;
  if (!sharedAudioEl) {
    const audio = document.createElement('audio');
    audio.setAttribute('playsinline', '');
    audio.setAttribute('webkit-playsinline', '');
    audio.setAttribute('autoplay', '');
    audio.preload = 'auto';
    audio.dataset.clinicalSpeech = 'audio';
    if (audio.style) audio.style.display = 'none';
    attachHiddenAudio(audio);
    sharedAudioEl = audio;
  } else {
    attachHiddenAudio(sharedAudioEl);
  }
  return sharedAudioEl;
}

/**
 * Call synchronously inside a user tap/click handler so iOS Safari allows
 * subsequent async audio and speechSynthesis playback.
 */
export function primeVerifiedAudio(): void {
  const audio = ensureAudioElement();
  if (audio) {
    attachHiddenAudio(audio);
    audio.muted = false;
    audio.volume = 1;
    if (audio.paused && typeof audio.play === 'function') {
      audio.src = SILENT_WAV;
      try {
        void audio.play().catch(() => {}).finally(() => {
          if (audio.src === SILENT_WAV) {
            audio.pause();
          }
        });
      } catch {
        // ignore
      }
    }
  }
  if (!synthPrimed && typeof document !== 'undefined' && typeof window !== 'undefined' && window.speechSynthesis && window.SpeechSynthesisUtterance) {
    try {
      const synth = window.speechSynthesis;
      if (!synth.speaking && !synth.pending) {
        const u = new window.SpeechSynthesisUtterance(' ');
        u.lang = 'fr-FR';
        u.volume = 0;
        activeUtterance = u;
        u.onend = u.onerror = () => {
          if (activeUtterance === u) activeUtterance = null;
        };
        synth.speak(u);
        synthPrimed = true;
      }
    } catch {
      // ignore
    }
  }
}

interface PlaybackEvents {
  playing: () => void;
  quiet: () => void;
  blocked: (error?: unknown) => void;
}

function speakWithBrowserSynth(text: string, signal: AbortSignal, events: PlaybackEvents): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  if (typeof window === 'undefined' || !window.speechSynthesis || !window.SpeechSynthesisUtterance) {
    events.blocked();
    return Promise.resolve();
  }
  return new Promise(resolve => {
    const synth = window.speechSynthesis;
    const utterance = new window.SpeechSynthesisUtterance(text);
    activeUtterance = utterance;
    let started = false;
    const finish = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      utterance.onstart = utterance.onend = utterance.onerror = null;
      if (activeUtterance === utterance) activeUtterance = null;
      if (started) events.quiet();
      resolve();
    };
    const cancel = () => {
      finish();
      synth.cancel();
    };
    const timeout = setTimeout(() => {
      if (!started) events.blocked(new Error('Speech synthesis did not start'));
      cancel();
    }, Math.max(15_000, text.length * 160));
    utterance.lang = 'fr-FR';
    utterance.onstart = () => { started = true; events.playing(); };
    utterance.onend = finish;
    utterance.onerror = event => {
      if (!signal.aborted) events.blocked(event.error);
      finish();
    };
    signal.addEventListener('abort', cancel, { once: true });
    try {
      synth.speak(utterance);
    } catch (error) {
      events.blocked(error);
      finish();
    }
  });
}

async function speakChunkWithServerAudio(chunk: string, signal: AbortSignal, events: PlaybackEvents): Promise<boolean> {
  const audio = ensureAudioElement();
  if (!audio || isTtsCoolingDown()) return false;
  let objectUrl: string | undefined;
  let srcUrl: string;
  try {
    const res = await fetch('/api/voice/speak', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: chunk, lang: 'fr', mode: 'token' }),
      signal,
    });
    if (signal.aborted) return true;
    if (res.status === 503) markTtsCooldown();
    if (!res.ok) return false;
    const contentType = res.headers.get('content-type') ?? '';
    if (contentType.includes('application/json')) {
      const data = (await res.json()) as { url?: unknown } | null;
      if (typeof data?.url !== 'string' || !data.url) return false;
      srcUrl = data.url;
    } else if (contentType.includes('audio')) {
      const blob = await res.blob();
      if (signal.aborted) return true;
      objectUrl = URL.createObjectURL(blob);
      srcUrl = objectUrl;
    } else return false;
  } catch { return signal.aborted; }
  if (signal.aborted) return true;

  return new Promise<boolean>(resolve => {
    let settled = false;
    let started = false;
    const finish = (played: boolean, stopAudio = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(startTimeout);
      clearTimeout(maxTimeout);
      signal.removeEventListener('abort', onAbort);
      audio.onplaying = audio.onended = audio.onerror = null;
      if (stopAudio) {
        audio.pause();
      }
      if (objectUrl) URL.revokeObjectURL(objectUrl);
      if (started) events.quiet();
      resolve(played);
    };
    const playing = () => {
      if (settled || started) return;
      clearTimeout(startTimeout);
      started = true;
      events.playing();
    };
    const refused = (error: unknown) => {
      if (settled || signal.aborted) return;
      events.blocked(error);
      finish(false, true);
    };
    const onAbort = () => finish(true, true);
    const startTimeout = setTimeout(() => finish(false, true), 10_000);
    const maxTimeout = setTimeout(() => finish(started, true), Math.max(20_000, chunk.length * 140));
    signal.addEventListener('abort', onAbort, { once: true });
    audio.onplaying = playing;
    audio.onended = () => finish(true);
    audio.onerror = () => {
      if (!signal.aborted) markTtsCooldown();
      finish(false, true);
    };
    audio.muted = false;
    audio.volume = 1;
    audio.src = srcUrl;
    try {
      void audio.play().then(playing, refused);
    } catch (error) { refused(error); }
  });
}

/** Display the exact text first. Keep the echo guard tied to actual audio on either playback path. */
export async function playVerifiedText(
  text: string, signal: AbortSignal, display?: (text: string) => void, options: VerifiedSpeechOptions = {},
): Promise<void> {
  if (signal.aborted) return;
  stopVerifiedSpeech();
  const controller = new AbortController();
  let started = false;
  let ended = false;
  let guarded = false;
  let blocked = false;
  let tail: ReturnType<typeof setTimeout> | undefined;
  const detach = () => {
    signal.removeEventListener('abort', stop);
    if (stopActiveSpeech === stop) stopActiveSpeech = undefined;
  };
  const release = () => {
    clearTimeout(tail);
    if (guarded) {
      guarded = false;
      options.onEchoGuardChange?.(false);
    }
    if (ended) detach();
  };
  const end = () => {
    if (ended) return;
    ended = true;
    if (started) options.onEnd?.();
    if (!guarded) detach();
  };
  const stop = () => {
    controller.abort();
    release();
    end();
  };
  const events: PlaybackEvents = {
    playing() {
      if (controller.signal.aborted) return;
      clearTimeout(tail);
      if (!guarded) {
        guarded = true;
        options.onEchoGuardChange?.(true);
      }
      if (!started && !controller.signal.aborted) {
        started = true;
        options.onStart?.();
      }
    },
    quiet() {
      if (!guarded || controller.signal.aborted) return;
      clearTimeout(tail);
      const ms = options.echoGuardTailMs ?? 350;
      if (ms > 0) tail = setTimeout(release, ms);
      else release();
    },
    blocked(error) {
      if (blocked || controller.signal.aborted) return;
      blocked = true;
      options.onBlocked?.(error);
    },
  };
  stopActiveSpeech = stop;
  signal.addEventListener('abort', stop, { once: true });
  try {
    display?.(text);
    if (!text.trim() || controller.signal.aborted) return;
    if (typeof document === 'undefined' || typeof HTMLAudioElement === 'undefined' || isTtsCoolingDown()) {
      await speakWithBrowserSynth(text, controller.signal, events);
      return;
    }
    const chunks = splitSpeechChunks(text);
    for (const chunk of chunks) {
      if (controller.signal.aborted) break;
      const played = await speakChunkWithServerAudio(chunk, controller.signal, events);
      if (!played) await speakWithBrowserSynth(chunks.length === 1 ? text : chunk, controller.signal, events);
    }
  } finally { end(); }
}
