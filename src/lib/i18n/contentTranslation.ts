import type { UiLanguage } from './languages.ts';
import { lookupWord } from '../vocabulary/wordGloss';

/**
 * The meaning of a content row in the language the learner reads.
 *
 * D1 content carries `translation_ar` (the reference language) and
 * `translation_en`; Indonesian rows may carry `translation_id` when a content
 * load brings one. Arabic screens read Arabic, English screens read English,
 * Indonesian screens read Indonesian: first the row's own `translation_id`,
 * then the shipped glossary (`wordGloss.ts` — one Indonesian meaning per
 * German word, built offline), then English, and only last Arabic.
 * Missing languages fall back to English, then Arabic.
 */
export interface TranslationRow {
  translation_ar?: string | null;
  translation_en?: string | null;
  translation_id?: string | null;
  /** The German headword, used to reach the shipped Indonesian glossary. */
  german?: string | null;
}

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

export function contentTranslation(
  row: TranslationRow | null | undefined,
  language: UiLanguage = 'ar',
): string {
  const ar = String(row?.translation_ar ?? '').trim();
  if (language === 'ar') return ar;
  const localised = language === 'en' ? row?.translation_en : row?.translation_id;
  if (typeof localised === 'string' && localised.trim()) return localised.trim();
  if (language === 'id' && row?.german) {
    const gloss = lookupWord(row.german, 'id');
    if (gloss?.meaning) return gloss.meaning;
  }
  const en = String(row?.translation_en ?? '').trim();
  return en || ar;
}

/**
 * Whether a row has a meaning a learner in `language` can read. The Arabic
 * reference must contain Arabic script; the other languages must not be Arabic
 * (an un-authored row is skipped instead of showing Arabic in an English quiz).
 */
export function hasUsableTranslation(
  row: TranslationRow | null | undefined,
  language: UiLanguage = 'ar',
): boolean {
  const value = contentTranslation(row, language);
  if (!value) return false;
  return language === 'ar' ? ARABIC_SCRIPT.test(value) : !ARABIC_SCRIPT.test(value);
}

/**
 * A grammar row's explanation in the learner's language.
 *
 * D1 grammar rows carry `explanation_ar` and (for newer rows) `explanation_en`;
 * Indonesian reads `explanation_id`, then English. When no authored explanation
 * exists in the learner's language the German rule (`rule_de`, the target
 * language) is shown — never an Arabic paragraph on an English or Indonesian
 * screen. Arabic is the last resort only when nothing else exists.
 */
export interface GrammarTranslationRow {
  explanation_ar?: string | null;
  explanation_en?: string | null;
  explanation_id?: string | null;
  rule_de?: string | null;
  example_ar?: string | null;
  example_en?: string | null;
  example_id?: string | null;
}

export function grammarExplanation(
  row: GrammarTranslationRow | null | undefined,
  language: UiLanguage = 'ar',
): string {
  const ar = String(row?.explanation_ar ?? '').trim();
  if (language === 'ar') return ar;
  const localised = language === 'en' ? row?.explanation_en : row?.explanation_id;
  if (typeof localised === 'string' && localised.trim()) return localised.trim();
  const en = String(row?.explanation_en ?? '').trim();
  if (en) return en;
  const rule = String(row?.rule_de ?? '').trim();
  return rule || ar;
}

/** The example sentence's translation in the learner's language (may be empty). */
export function grammarExample(
  row: GrammarTranslationRow | null | undefined,
  language: UiLanguage = 'ar',
): string {
  if (language === 'ar') return String(row?.example_ar ?? '').trim();
  const localised = language === 'en' ? row?.example_en : row?.example_id;
  if (typeof localised === 'string' && localised.trim()) return localised.trim();
  return String(row?.example_en ?? '').trim();
}
