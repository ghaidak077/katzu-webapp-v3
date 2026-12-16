import type { UiLanguage } from './languages.ts';

/**
 * The meaning of a content row in the language the learner reads.
 *
 * D1 content carries `translation_ar` (the reference language) and
 * `translation_en`; Indonesian rows may carry `translation_id` when a content
 * load brings one. Arabic screens read Arabic, English screens read English,
 * Indonesian screens read Indonesian (or English until Indonesian is authored —
 * never Arabic). Missing languages fall back to English, then Arabic.
 */
export interface TranslationRow {
  translation_ar?: string | null;
  translation_en?: string | null;
  translation_id?: string | null;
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
