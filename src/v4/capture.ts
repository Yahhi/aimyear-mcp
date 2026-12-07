/**
 * Spoken ideas from the app (ported from the idea-treasury branch: src/ideas/service.ts,
 * speechStatus / transcribe / clean). The app records, the server recognizes the words
 * (src/v4/speech.ts) and fixes misheard ones from the person's aim, path and earlier ideas;
 * nothing is saved here: the app saves what the person confirms (remember).
 *
 * The cleanup runs on Haiku through Gate.reason (logged as reasoned:clean). A missing or
 * failing model, or an answer that is no longer the same idea, gives the text back as it came.
 */
import { VAULT_TEXT_MAX } from './gate/specs-path.js';
import { currentStages, stepsOf } from './path.js';
import type { V4Service } from './service.js';
import { SpeechUnavailable, type SpeechToText } from './speech.js';
import { isOpen } from './types.js';

export class CaptureError extends Error { readonly code = 'bad_request'; }

const CLEAN_TASK = `Speech recognition turned a person's spoken idea into text, and it may have misheard words: names of their products and projects, tools, jargon, or words that sound alike. "context" has their aim, their path and earlier ideas.
Fix only what was misheard, so the text says what they meant. Keep their words, their language and their meaning. Do not translate, summarize, shorten, explain or improve the style, and add nothing they did not say. Add punctuation and capital letters where they are missing.
If nothing seems misheard, return the text as it is. Answer {"text": "..."}.`;
const CLEAN_SCHEMA = { type: 'object', additionalProperties: false, required: ['text'], properties: { text: { type: 'string' } } };

export class V4Capture {
  constructor(private svc: V4Service, private speech: SpeechToText | null) {}

  /** GET /ideas/transcribe: whether the app should record for the server or recognize on the device. */
  async speechStatus() {
    const available = !!this.speech && await this.speech.available();
    return { available, max_seconds: 60, formats: ['audio/wav'], cleanup: !!this.svc.kit().gate.hasReviewer };
  }

  /** POST /ideas/transcribe: the words of a short recording. The audio is not kept. */
  async transcribe(audio: Buffer, mime: string, language: string) {
    if (!this.speech) throw new SpeechUnavailable('Speech recognition on the server is off.');
    const text = await this.speech.transcribe(audio, mime, language);
    return { text, speak: text ? 'Recognized.' : 'No words were heard. Try again, closer to the microphone, or type it.' };
  }

  /** POST /ideas/clean: misheard words fixed from the aim, the path and earlier ideas. Nothing is saved. */
  async clean(text: string, language?: string) {
    const said = (text ?? '').trim();
    if (!said) throw new CaptureError('Nothing to clean: the text is empty.');
    if (said.length > VAULT_TEXT_MAX) throw new CaptureError(`An idea is at most ${VAULT_TEXT_MAX} characters.`);
    const k = this.svc.kit();
    const as = (t: string, changed: boolean, cleaned: boolean) => ({ text: t, changed, cleaned, speak: changed ? 'Fixed a few words that were misheard. Check, then save.' : 'Check the words, then save.' });
    if (!k.gate.hasReviewer) return as(said, false, false);
    const [aim, path, vault] = await Promise.all([k.store.getAim(), k.store.getPath(), k.store.listVault()]);
    const context = {
      aim: aim ? { title: aim.title, metric: aim.metric ?? null, why: aim.why ?? '' } : null,
      tracks: path.tracks.map(t => t.title),
      stages: path.stages.filter(s => isOpen(s.status)).map(s => ({ title: s.title, current: currentStages(path).some(c => c.id === s.id), steps: stepsOf(path, s.id).slice(0, 8).map(x => x.title) })),
      ideas: vault.filter(v => v.kind !== 'note').sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 20).map(v => v.text.slice(0, 300)),
    };
    const out = await k.gate.reason({
      uid: k.store.uid, tool: 'ideas/clean', what: 'clean', tier: 'haiku', task: CLEAN_TASK,
      input: { context, language: language ?? null, recognized: said }, schema: CLEAN_SCHEMA,
      parse: j => (j && typeof (j as { text?: unknown }).text === 'string' ? (j as { text: string }).text : null),
    });
    const cleaned = (out ?? '').trim();
    // Same idea, other words fixed: never much shorter or longer than what was said.
    const plausible = cleaned && cleaned.length <= said.length * 1.6 + 40 && cleaned.length >= said.length * 0.5;
    if (!plausible) return as(said, false, false);
    return as(cleaned, cleaned !== said, true);
  }
}
