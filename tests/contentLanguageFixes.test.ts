import { describe, expect, it } from 'vitest';
import { INTRO_SCENARIO_ID, selectDailyMission, type ScenarioLevelIndex } from '../src/lib/mission/selectMission';
import { contentTranslation, hasUsableTranslation } from '../src/lib/i18n/contentTranslation';
import { generateQuizQuestions } from '../src/lib/utils/quizGenerator';
import type { StarterPhraseEntity, VocabularyEntity } from '../src/types/models';

const scenarios = [
  { id: INTRO_SCENARIO_ID, title_de: 'Am Flughafen', title_ar: 'في المطار', category: 'travel' },
  { id: 'first_greetings', title_de: 'Erste Wörter', title_ar: 'أول الكلمات', category: 'basics' },
  { id: 'cafe_order', title_de: 'Im Café', title_ar: 'في المقهى', category: 'daily_life' },
];
const levels: ScenarioLevelIndex = {
  [INTRO_SCENARIO_ID]: ['A1'],
  first_greetings: ['A1'],
  cafe_order: ['A1'],
};

describe('the Path recommendation drives the daily mission', () => {
  it('uses preferredScenarioId when the scene has content', () => {
    const plan = selectDailyMission({
      level: 'A1',
      scenarios,
      completedScenarioIds: [INTRO_SCENARIO_ID],
      scenarioLevels: levels,
      preferredScenarioId: 'first_greetings',
      now: new Date(2026, 8, 26).getTime(),
    });
    expect(plan.kind).toBe('daily');
    expect(plan.scenarioId).toBe('first_greetings');
  });

  it('keeps the arrival prologue ahead of the recommendation until it is met', () => {
    const plan = selectDailyMission({
      level: 'A1',
      scenarios,
      scenarioLevels: levels,
      preferredScenarioId: 'first_greetings',
      now: new Date(2026, 8, 26).getTime(),
    });
    expect(plan.kind).toBe('daily');
    expect(plan.scenarioId).toBe(INTRO_SCENARIO_ID);
  });
});

describe('content translation by UI language', () => {
  const row = { translation_ar: 'قهوة', translation_en: 'Coffee' };

  it('reads the row in the chosen language', () => {
    expect(contentTranslation(row, 'ar')).toBe('قهوة');
    expect(contentTranslation(row, 'en')).toBe('Coffee');
  });

  it('never shows Arabic to a non-Arabic learner', () => {
    const arabicOnly = { translation_ar: 'قهوة', translation_en: '' };
    expect(hasUsableTranslation(arabicOnly, 'en')).toBe(false);
    expect(hasUsableTranslation(arabicOnly, 'ar')).toBe(true);
  });

  it('builds English quiz options in English', () => {
    const vocab = [
      { id: 1, german: 'Kaffee', article: 'der', part_of_speech: 'Noun', translation_ar: 'قهوة', translation_en: 'Coffee', example_de: '', example_ar: '', topic: 'food', level: 'A1' },
      { id: 2, german: 'Tee', article: 'der', part_of_speech: 'Noun', translation_ar: 'شاي', translation_en: 'Tea', example_de: '', example_ar: '', topic: 'food', level: 'A1' },
      { id: 3, german: 'Wasser', article: 'das', part_of_speech: 'Noun', translation_ar: 'ماء', translation_en: 'Water', example_de: '', example_ar: '', topic: 'food', level: 'A1' },
      { id: 4, german: 'Brot', article: 'das', part_of_speech: 'Noun', translation_ar: 'خبز', translation_en: 'Bread', example_de: '', example_ar: '', topic: 'food', level: 'A1' },
    ] as VocabularyEntity[];
    const questions = generateQuizQuestions(vocab, [] as StarterPhraseEntity[], () => 0.4, 4, 'en');
    expect(questions.length).toBeGreaterThan(0);
    for (const question of questions) {
      expect(question.options.some((option) => /[\u0600-\u06FF]/.test(option))).toBe(false);
    }
  });
});
