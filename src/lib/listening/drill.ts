import { normalizeGermanAnswer } from '@/lib/srs/engine';
import { germanNounPhrase } from '@/lib/utils/germanNoun';
import { contentTranslation, hasUsableTranslation } from '@/lib/i18n/contentTranslation';
import type { UiLanguage } from '@/lib/i18n/languages';
import type { CEFRLevel, StarterPhraseEntity, VocabularyEntity } from '@/types/models';

/**
 * Listening dictation: hear German, write it down.
 *
 * WHY DICTATION AND NOT "CHOOSE WHAT YOU HEARD"
 * Every other exercise in the app can be passed by recognising text on screen.
 * Dictation is the only one that cannot: the learner has to hold the sound in
 * working memory, segment it into words, and reconstruct the spelling. That is
 * the skill a learner actually needs in a Bürgeramt queue or on a phone call,
 * and it is the skill a multiple-choice question quietly trains away.
 *
 * The scoring is deliberately forgiving about spelling variants (ä = ae, ß = ss)
 * and strict about which words were heard, because mixing those two up teaches
 * the wrong lesson: it would penalise keyboard limitations and reward guessing.
 */

export const DRILL_SIZE = 8;
/** Share of the sentence's words that must land before it counts as close. */
const CLOSE_THRESHOLD = 0.7;

export type DrillKind = 'vocab' | 'phrase';

export interface DrillItem {
  /** Unique per source row, so one item is never drilled twice in a run. */
  id: string;
  kind: DrillKind;
  level: CEFRLevel;
  /** What is played aloud — never shown before the learner answers. */
  german: string;
  translationAr: string;
  sourceId: number;
  scenarioId?: string;
}

export type DictationVerdict = 'correct' | 'close' | 'wrong';

export interface DictationResult {
  verdict: DictationVerdict;
  matched: number;
  total: number;
  /** Expected words the learner did not produce, in their original spelling. */
  missedWords: string[];
}

/**
 * Pairs each word with its folded form, dropping only the words that carry no
 * letters or digits at all (a standalone dash, for example). Keeping the word and
 * its folded token TOGETHER is what makes the feedback name the right words:
 * folding the words into a separate, shorter list (with the empty ones removed)
 * shifted every word after a dropped token onto the next token, so a perfect
 * answer containing a dash was reported as 'close' with the last word "missed".
 */
function tokenPairs(text: string): Array<{ word: string; token: string }> {
  return String(text ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => ({ word, token: normalizeGermanAnswer(word) }))
    .filter((pair) => pair.token);
}

export function diffDictation(expected: string, actual: string): DictationResult {
  const expectedPairs = tokenPairs(expected);
  const remaining = tokenPairs(actual).map((pair) => pair.token);

  const missedWords: string[] = [];
  let matched = 0;

  for (const { word, token } of expectedPairs) {
    const position = remaining.indexOf(token);
    if (position >= 0) {
      matched += 1;
      remaining.splice(position, 1);
    } else {
      missedWords.push(word.replace(/[.,!?;:]+$/, ''));
    }
  }

  const total = expectedPairs.length;
  if (total === 0) return { verdict: 'wrong', matched: 0, total: 0, missedWords: [] };
  if (missedWords.length === 0) return { verdict: 'correct', matched, total, missedWords };

  const ratio = matched / total;
  return {
    verdict: ratio >= CLOSE_THRESHOLD ? 'close' : 'wrong',
    matched,
    total,
    missedWords,
  };
}

export interface DrillPool {
  vocabulary: VocabularyEntity[];
  phrases: StarterPhraseEntity[];
}

function levelItems(pool: DrillPool, level: CEFRLevel, usedIds: Set<string>, language: UiLanguage = 'ar'): DrillItem[] {
  const words: DrillItem[] = pool.vocabulary
    .filter((word) => word.level === level && !!word.german && hasUsableTranslation(word, language))
    .filter((word) => !usedIds.has(`vocab:${word.id}`))
    .map((word) => ({
      id: `vocab:${word.id}`,
      kind: 'vocab' as const,
      level,
      german: germanNounPhrase(word.article, word.german),
      translationAr: contentTranslation(word, language),
      sourceId: word.id,
      scenarioId: word.topic || undefined,
    }));

  const phrases: DrillItem[] = pool.phrases
    .filter((phrase) => phrase.level === level && !!phrase.german && hasUsableTranslation(phrase, language))
    .filter((phrase) => !usedIds.has(`phrase:${phrase.id}`))
    .map((phrase) => ({
      id: `phrase:${phrase.id}`,
      kind: 'phrase' as const,
      level,
      german: phrase.german,
      translationAr: contentTranslation(phrase, language),
      sourceId: phrase.id,
      scenarioId: phrase.scenario_id || undefined,
    }));

  return [...words, ...phrases];
}

/**
 * Sentences first: real listening is understanding a whole utterance, and a
 * single word is the easier half of it. Vocabulary fills the remainder so a
 * learner with few phrases still gets a full drill.
 */
export function buildDrillQueue(
  pool: DrillPool,
  level: CEFRLevel,
  count: number = DRILL_SIZE,
  rng: () => number = Math.random,
  usedIds: Set<string> = new Set(),
  language: UiLanguage = 'ar',
): DrillItem[] {
  const levels: CEFRLevel[] = [level, 'A1', 'A2', 'B1', 'B2'];
  const seen = new Set<string>(usedIds);
  const queue: DrillItem[] = [];

  for (const candidateLevel of levels) {
    if (queue.length >= count) break;
    const items = levelItems(pool, candidateLevel, seen, language);
    const sentences = shuffle(items.filter((item) => item.kind === 'phrase'), rng);
    const words = shuffle(items.filter((item) => item.kind === 'vocab'), rng);

    for (const item of sentences) {
      if (queue.length >= count) break;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      queue.push(item);
    }
    // Only top up with single words once the sentences of this level are used.
    for (const item of words) {
      if (queue.length >= count) break;
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      queue.push(item);
    }
  }

  return shuffle(queue, rng);
}

function shuffle<T>(items: T[], rng: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/** What a run's result means, in the learner's own terms. */
export function describeDrillResult(correct: number, total: number, language: UiLanguage = 'ar'): string {
  if (language === 'en') {
    if (total === 0) return 'We could not start the drill — there is no content yet.';
    const ratio = correct / total;
    if (ratio === 1) return 'You heard every sentence clearly. Your ear follows German well.';
    if (ratio >= 0.7) return 'You heard most sentences. What you missed was small words — that is normal at the start.';
    if (ratio >= 0.4) return 'You caught part of each sentence. We will play these sentences again until they are clear.';
    return 'German listening is fast at first. We added these sentences to your review — you will improve quickly.';
  }
  if (language === 'id') {
    if (total === 0) return 'Latihan tidak bisa dimulai — belum ada konten.';
    const ratio = correct / total;
    if (ratio === 1) return 'Kamu mendengar setiap kalimat dengan jelas. Telingamu sudah mengikuti bahasa Jerman dengan baik.';
    if (ratio >= 0.7) return 'Kamu mendengar sebagian besar kalimat. Yang terlewat adalah kata-kata kecil — itu wajar di awal.';
    if (ratio >= 0.4) return 'Kamu menangkap sebagian dari setiap kalimat. Kalimat ini akan kami ulang sampai jelas.';
    return 'Menyimak bahasa Jerman terasa cepat di awal. Kalimat ini kami tambahkan ke ulanganmu — kamu akan cepat membaik.';
  }
  if (total === 0) return 'لم نتمكن من تشغيل التدريب — لا يوجد محتوى بعد.';
  const ratio = correct / total;
  if (ratio === 1) return 'سمعت كل جملة بدقة. أذنك تتبع الألمانية جيداً.';
  if (ratio >= 0.7) return 'سمعت معظم الجمل. ما فاتك كان كلمات صغيرة — وهذا طبيعي في البداية.';
  if (ratio >= 0.4) return 'أمسكت جزءاً من كل جملة. سنعيد هذه الجمل عليك حتى تصبح واضحة.';
  return 'الاستماع للألمانية سريع في البداية. أعدنا هذه الجمل إلى مراجعتك — ستتحسن بسرعة.';
}
