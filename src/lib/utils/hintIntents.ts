/**
 * Labels for the conversational move each hint makes, in the learner's language.
 *
 * The worker tags every hint with one of a closed set of intents
 * (`cloudflare-hints.js`); the labels live here so the same intent always reads
 * the same way in the hint sheet and nothing is hardcoded in the AI prompt.
 *
 * Arabic is the reference and the fallback: it is the shipped copy, unchanged.
 * A hint's own sentence and gloss come back from the model in the learner's
 * language, so a chip that stayed Arabic would be the one Arabic word left on an
 * English or Indonesian screen.
 */

import type { UiLanguage } from '@/lib/i18n/languages';

export const HINT_INTENT_LABELS: Record<string, Record<'ar' | 'en' | 'id', string>> = {
  answer: { ar: 'إجابة مباشرة', en: 'Direct answer', id: 'Jawaban langsung' },
  agree: { ar: 'اتفاق', en: 'Agree', id: 'Setuju' },
  disagree: { ar: 'اعتراض مهذّب', en: 'Polite disagreement', id: 'Bantahan sopan' },
  add_detail: { ar: 'تفصيل إضافي', en: 'Add detail', id: 'Tambah detail' },
  ask_followup: { ar: 'سؤال متابعة', en: 'Follow-up question', id: 'Pertanyaan lanjutan' },
  clarify: { ar: 'استفسار / لم أفهم', en: 'Ask / didn’t understand', id: 'Tanya / tidak paham' },
  express_uncertainty: { ar: 'عدم تأكد', en: 'Express uncertainty', id: 'Ragu-ragu' },
  deflect: { ar: 'تجنّب مهذّب', en: 'Polite deflection', id: 'Mengalihkan dengan sopan' },
};

export function hintIntentLabel(intent?: string | null, language: UiLanguage = 'ar'): string | null {
  if (!intent) return null;
  const labels = HINT_INTENT_LABELS[intent];
  if (!labels) return null;
  return labels[language] || labels.ar;
}
