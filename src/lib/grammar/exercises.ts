import type { CEFRLevel, GrammarEntity } from '@/types/models';
import type { UiLanguage } from '@/lib/i18n/languages';
import { grammarTitle } from '@/lib/content/titles';
import { normalizeGermanAnswer } from '@/lib/srs/engine';
import { hashString, seededRng } from '../utils/seededRng';

// Re-exported so existing importers keep one source of truth; the implementation
// lives in an alias-free module the Node-run audit scripts can also load.
export { hashString, seededRng };

/**
 * The القواعد section's production exercises (V21 Phase 4).
 *
 * Deterministic by construction: the exercises are GENERATED from the grammar
 * row itself (no per-exercise content to author, nothing to drift), the seeded
 * RNG makes them reproducible, and one wrong answer feeds the EXISTING mistake
 * bank + review queue — so a miss here is remembered by the tutor and comes
 * back in spaced review instead of vanishing.
 *
 * What an exercise never does: claim mastery from one answer. It reports the
 * verdict of THIS attempt; mastery stays the review engine's business.
 */

export type GrammarExerciseKind = 'fill' | 'reorder' | 'translate';

export interface GrammarExercise {
  kind: GrammarExerciseKind;
  /** Arabic prompt shown above the input. */
  promptAr: string;
  /** The full correct German sentence (the reveal / the standard for grading). */
  answerDe: string;
  /** 'fill': sentence with a gap. 'reorder': shuffled tokens. 'translate': Arabic. */
  displayDe?: string;
  displayAr?: string;
  /** 'reorder' only: the bank to click from, with 1–2 distractors from the row. */
  tokens?: string[];
  /** 'fill' only: the token(s) the gap wants, for the targeted reveal. */
  gapAnswer?: string;
}

function shuffle<T>(items: T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The sentence the exercises are built from: the row's example, else its rule. */
function sourceSentence(row: Pick<GrammarEntity, 'example_de' | 'rule_de'>): string {
  const sentence = (row.example_de || '').trim() || (row.rule_de || '').trim();
  return sentence.replace(/\s+/g, ' ');
}

const FILL_PROMPTS: Record<UiLanguage, string[]> = {
  ar: ['أكمل الفراغ بالكلمة الصحيحة:', 'ضع الكلمة المناسبة في الفراغ:'],
  en: ['Fill in the blank with the right word:', 'Put the right word in the gap:'],
  id: ['Isi bagian rumpang dengan kata yang tepat:', 'Letakkan kata yang tepat di bagian rumpang:'],
};
const TRANSLATE_PROMPTS: Record<UiLanguage, string[]> = {
  ar: ['ترجم إلى الألمانية:', 'كتبها بالألمانية:'],
  en: ['Translate into German:', 'Write it in German:'],
  id: ['Terjemahkan ke bahasa Jerman:', 'Tulis dalam bahasa Jerman:'],
};
const REORDER_PROMPT: Record<UiLanguage, string> = {
  ar: 'رتّب الكلمات لتكوين جملة صحيحة:',
  en: 'Put the words in order to make a correct sentence:',
  id: 'Susun kata-kata menjadi kalimat yang benar:',
};

/**
 * Builds 3 exercises for one grammar row: fill-the-gap, word-order, and
 * translate-from-the-learner-language. Every answer is the row's own German
 * sentence. Prompts and the translation cue are in `language`; when a grammar
 * row has no translation in that language, the third exercise becomes a second
 * gap-fill instead of showing Arabic on an English or Indonesian screen.
 */
export function buildGrammarExercises(
  row: Pick<
    GrammarEntity,
    'id' | 'example_de' | 'rule_de' | 'example_ar' | 'rule_ar' | 'example_en' | 'example_id' | 'explanation_en' | 'explanation_id'
  >,
  rng: () => number = seededRng(hashString(row.id)),
  language: UiLanguage = 'ar',
): GrammarExercise[] {
  const sentence = sourceSentence(row);
  if (!sentence) return [];
  const arabic = (row.example_ar || row.rule_ar || '').trim();
  const learnerCue =
    language === 'ar'
      ? arabic
      : language === 'en'
        ? (row.example_en || row.explanation_en || '').trim()
        : (row.example_id || row.example_en || row.explanation_id || row.explanation_en || '').trim();

  // ---- fill: the content word at the row's "watch-out" position is masked ----
  const words = sentence.split(' ');
  const fillIndex = Math.min(words.length - 1, Math.max(1, Math.floor(words.length / 2)));
  const gapAnswer = words[fillIndex];
  const fillPrompts = FILL_PROMPTS[language];
  const fill: GrammarExercise = {
    kind: 'fill',
    promptAr: fillPrompts[Math.floor(rng() * fillPrompts.length)],
    answerDe: sentence,
    displayDe: `${words.slice(0, fillIndex).join(' ')} ____ ${words.slice(fillIndex + 1).join(' ')}`,
    gapAnswer,
  };

  // ---- reorder: the sentence's own words plus one distractor from the row ----
  // The distractor must be a word the learner can tell does NOT belong: a word
  // from the row's own rule text that the sentence does not already use. The old
  // pool searched the SENTENCE for a word not in the sentence — a contradiction —
  // and its `" word "` substring test let the first and last words (and any word
  // before punctuation) through, so the "distractor" was usually a duplicate of a
  // word already in the bank.
  const sentenceTokens = new Set(
    sentence
      .split(' ')
      .map((word) => normalizeGermanAnswer(word))
      .filter(Boolean),
  );
  const rowWords = (row.rule_de || '')
    .split(/\s+/)
    .map((word) => word.replace(/[.,!?;:()]/g, ''))
    .filter((word) => word.length > 1);
  const distractor =
    rowWords.find((word) => !sentenceTokens.has(normalizeGermanAnswer(word))) ||
    // Every row word is already in the sentence, or the row has none: fall back to
    // a common word, still never one the sentence already contains.
    ['nicht', 'immer', 'sehr', 'auch'].find((word) => !sentenceTokens.has(word)) ||
    'nicht';
  const tokens = shuffle(
    [...sentence.split(' ').map((word) => word.replace(/[.,!?]/g, '')), distractor],
    rng,
  );
  const reorder: GrammarExercise = {
    kind: 'reorder',
    promptAr: REORDER_PROMPT[language],
    answerDe: sentence,
    tokens,
  };

  // No translation for this learner language yet: a second gap-fill on another
  // word of the same sentence keeps three honest exercises without Arabic.
  if (language !== 'ar' && !learnerCue) {
    const altIndex = words.length > 1 ? (fillIndex === 0 ? 1 : 0) : -1;
    if (altIndex < 0 || altIndex === fillIndex) return [fill, reorder];
    return [
      fill,
      reorder,
      {
        kind: 'fill',
        promptAr: fillPrompts[1],
        answerDe: sentence,
        displayDe: `${words.slice(0, altIndex).join(' ')} ____ ${words.slice(altIndex + 1).join(' ')}`,
        gapAnswer: words[altIndex],
      },
    ];
  }

  // ---- translate: learner language → German production, the hardest retrieval ----
  const translatePrompts = TRANSLATE_PROMPTS[language];
  const translate: GrammarExercise = {
    kind: 'translate',
    promptAr: learnerCue ? translatePrompts[Math.floor(rng() * translatePrompts.length)] : translatePrompts[0],
    answerDe: sentence,
    displayAr: learnerCue || undefined,
  };

  return [fill, reorder, translate];
}

/** Case-insensitive, punctuation-tolerant verdict for one attempt. */
export function gradeGrammarAttempt(exercise: GrammarExercise, given: string): 'correct' | 'close' | 'wrong' {
  const target = normalizeGermanAnswer(exercise.answerDe);
  const attempt = normalizeGermanAnswer(given);
  if (!attempt) return 'wrong';
  if (target === attempt) return 'correct';
  // One correct word off (a wrong article, a wrong ending) is 'close' — the
  // same distinction the review engine draws, so feedback words agree. A partial
  // answer is never 'close': a substring of the sentence (one word, or the first
  // few) is missing content, which the length check above already rejects.
  const targetWords = target.split(' ');
  const attemptWords = attempt.split(' ');
  if (targetWords.length === attemptWords.length) {
    const wrong = targetWords.filter((word, index) => word !== attemptWords[index]).length;
    if (wrong <= 1) return 'close';
  }
  return 'wrong';
}

/** The mistake row a wrong attempt produces (feeds the existing memory). */
export function grammarAttemptMistake(
  row: Pick<GrammarEntity, 'id' | 'title_ar' | 'rule_ar' | 'rule_de'> & Partial<Pick<GrammarEntity, 'title_en' | 'title_id' | 'rule_en' | 'rule_id'>>,
  exercise: GrammarExercise,
  given: string,
  language: UiLanguage = 'ar',
): { original: string; corrected: string; grammarRule: string; grammarId: string } {
  const title = grammarTitle(row, language);
  const rule =
    language === 'ar'
      ? row.rule_ar
      : (language === 'en' ? row.rule_en : row.rule_id || row.rule_en) || row.rule_de || row.rule_ar;
  return {
    original: given.trim() || exercise.displayDe || '—',
    corrected: exercise.answerDe,
    grammarRule: `${title} — ${rule}`,
    grammarId: row.id,
  };
}

/** Grouping key for the section's level tabs. */
export function grammarLevelSort(a: CEFRLevel, b: CEFRLevel): number {
  const order: CEFRLevel[] = ['A0', 'A1', 'A2', 'B1', 'B2'];
  return order.indexOf(a) - order.indexOf(b);
}
