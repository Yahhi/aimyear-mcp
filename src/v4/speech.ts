/**
 * Ported unchanged from the idea-treasury branch (src/ideas/speech.ts).
 *
 * Server-side speech recognition for ideas spoken in the app (docs/ideas.md): Google Cloud
 * Speech-to-Text v1 (speech:recognize, up to one minute of audio), called as the Cloud Run
 * service account through the metadata server. No key is stored. The audio is sent once and
 * dropped: nothing of it is kept, logged or written anywhere.
 *
 * Needs, once, on the Google Cloud project (docs/ideas.md, "Turning on server recognition"):
 * the Speech-to-Text API enabled. The service account needs no extra role for v1 recognize.
 * Until then Google answers 403 and the app records on the device instead.
 */
import { GoogleAuth } from 'google-auth-library';

export class SpeechUnavailable extends Error { readonly code = 'speech_unavailable'; }
export class SpeechRefused extends Error { readonly code = 'speech_refused'; }

export interface SpeechToText {
  /** Whether a recognition can be tried now: false after Google said the API is off, for a while. */
  available(): Promise<boolean>;
  /** The words in the audio, '' when nothing was said. Throws SpeechUnavailable or SpeechRefused. */
  transcribe(audio: Buffer, mime: string, language: string): Promise<string>;
}

/** Formats the app may send. WAV carries its own sample rate and encoding in its header. */
export const SPEECH_TYPES: Record<string, string | null> = {
  'audio/wav': null, 'audio/x-wav': null, 'audio/wave': null, 'audio/vnd.wave': null,
  'audio/flac': 'FLAC', 'audio/x-flac': 'FLAC',
};
/** About one minute of 16 kHz mono 16-bit WAV, with room to spare; Google's sync limit is one minute. */
export const SPEECH_MAX_BYTES = 4 * 1024 * 1024;
const LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

/**
 * Google's recognizer, or null when AIMYEAR_SPEECH=off. SPEECH_ENDPOINT changes the host
 * (e.g. https://eu-speech.googleapis.com to keep the audio in the EU).
 */
export function googleSpeechFromEnv(env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = (...a) => fetch(...a)): SpeechToText | null {
  if (env.AIMYEAR_SPEECH === 'off') return null;
  const endpoint = (env.SPEECH_ENDPOINT ?? 'https://speech.googleapis.com').replace(/\/$/, '');
  const auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
  // After Google says the API is off (or no credentials), say "not available" for 10 minutes.
  let offUntil = 0;
  const off = (why: string) => { offUntil = Date.now() + 10 * 60000; console.error(`[speech] unavailable: ${why}`); };
  return {
    async available() { return Date.now() >= offUntil; },
    async transcribe(audio, mime, language) {
      if (Date.now() < offUntil) throw new SpeechUnavailable('Speech recognition on the server is off for now.');
      const type = mime.split(';')[0].trim().toLowerCase();
      if (!(type in SPEECH_TYPES)) throw new SpeechRefused(`Send WAV or FLAC audio, not ${type || 'an unknown type'}.`);
      if (!audio.length) throw new SpeechRefused('The recording is empty.');
      if (audio.length > SPEECH_MAX_BYTES) throw new SpeechRefused('The recording is too long: one minute at most.');
      const lang = LANG.test(language) ? language : 'en-US';
      let token: string | null | undefined;
      try { token = await auth.getAccessToken(); } catch (e) { off(`no Google credentials (${(e as Error).name})`); throw new SpeechUnavailable('Speech recognition on the server is not set up.'); }
      const encoding = SPEECH_TYPES[type];
      const r = await fetchFn(`${endpoint}/v1/speech:recognize`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { languageCode: lang, enableAutomaticPunctuation: true, ...(encoding ? { encoding } : {}) },
          audio: { content: audio.toString('base64') },
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (r.status === 403 || r.status === 401) {
        // SERVICE_DISABLED (the API is not enabled) or PERMISSION_DENIED: an owner's step, not the person's.
        const body = await r.text().catch(() => '');
        off(`Google answered ${r.status}${/SERVICE_DISABLED|has not been used|is disabled/i.test(body) ? ' (Speech-to-Text API not enabled)' : ''}`);
        throw new SpeechUnavailable('Speech recognition on the server is not turned on.');
      }
      if (r.status === 400) throw new SpeechRefused('The recording could not be read: send 16-bit WAV, one minute at most.');
      if (!r.ok) { console.error('[speech] Google answered', r.status); throw new SpeechUnavailable('Speech recognition failed on the server. Try again.'); }
      const j = await r.json() as { results?: { alternatives?: { transcript?: string }[] }[] };
      return (j.results ?? []).map(x => x.alternatives?.[0]?.transcript?.trim() ?? '').filter(Boolean).join(' ').trim();
    },
  };
}
