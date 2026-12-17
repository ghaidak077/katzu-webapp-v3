import { describe, expect, it } from 'vitest';
import { INTRO_SCENARIO_ID, selectDailyMission, type ScenarioLevelIndex } from '../src/lib/mission/selectMission';
import {
  contentTranslation,
  grammarExample,
  grammarExplanation,
  hasUsableTranslation,
} from '../src/lib/i18n/contentTranslation';
import { generateQuizQuestions } from '../src/lib/utils/quizGenerator';
import type { StarterPhraseEntity, VocabularyEntity } from '../src/types/models';
import { describeDrillResult } from '../src/lib/listening/drill';
import { buildWeeklyRecap } from '../src/lib/journey/weeklyRecap';
import { expiryNoticeAr } from '../src/lib/entitlement/expiry';
import { correctionNoteAr } from '../src/lib/conversation/germanChecker';
import { voiceStartFailureMessageAr } from '../src/lib/audio/useVoiceCapture';
import { buildShareText } from '../src/lib/offers/share';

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

  it('gives Indonesian a glossary meaning when the row has no translation_id', () => {
    expect(
      contentTranslation({ translation_ar: 'قهوة', translation_en: 'Coffee', german: 'Kaffee' }, 'id'),
    ).toBe('kopi');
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

describe('grammar content in each UI language', () => {
  const row = {
    explanation_ar: 'شرح عربي',
    explanation_en: 'English explanation',
    explanation_id: '',
    rule_de: 'Deutsche Regel',
    example_ar: 'مثال عربي',
    example_en: 'English example',
    example_id: '',
  };

  it('reads the authored explanation in Arabic and English', () => {
    expect(grammarExplanation(row, 'ar')).toBe('شرح عربي');
    expect(grammarExplanation(row, 'en')).toBe('English explanation');
  });

  it('falls back to the German rule instead of Arabic when no translation exists', () => {
    const noEnglish = { ...row, explanation_en: '' };
    expect(grammarExplanation(noEnglish, 'en')).toBe('Deutsche Regel');
    expect(grammarExplanation(noEnglish, 'id')).toBe('Deutsche Regel');
  });

  it('returns the example translation only when the language has one', () => {
    expect(grammarExample(row, 'ar')).toBe('مثال عربي');
    expect(grammarExample(row, 'en')).toBe('English example');
    expect(grammarExample({ ...row, example_en: '' }, 'en')).toBe('');
  });
});

describe('shared helper text in each UI language', () => {
  const arabic = /[\u0600-\u06FF]/;

  it('describes a listening drill result in English and Indonesian', () => {
    for (const language of ['en', 'id'] as const) {
      for (const [correct, total] of [[0, 0], [8, 8], [6, 8], [4, 8], [1, 8]] as const) {
        const line = describeDrillResult(correct, total, language);
        expect(line.length).toBeGreaterThan(10);
        expect(line).not.toMatch(arabic);
      }
    }
    expect(describeDrillResult(8, 8, 'ar')).toMatch(arabic);
  });

  it('writes the weekly recap and expiry notice in English and Indonesian', () => {
    const now = Date.UTC(2026, 11, 16);
    const sessions = [
      { scenarioTitle: 'Im Café', durationSeconds: 600, timestamp: now - 1000, independentSentences: 2 },
      { scenarioTitle: 'Im Café', durationSeconds: 300, timestamp: now - 2000, independentSentences: 1 },
    ];
    for (const language of ['en', 'id'] as const) {
      const recap = buildWeeklyRecap(sessions, now, language);
      expect(recap.headlineAr).not.toMatch(arabic);
      expect(recap.headlineAr).toContain('2');
      expect(buildWeeklyRecap([], now, language).headlineAr).not.toMatch(arabic);
      const expiry = expiryNoticeAr(new Date(now + 3 * 86400000).toISOString(), true, now, language);
      expect(expiry).not.toBeNull();
      expect(expiry).not.toMatch(arabic);
      expect(expiry).toContain('3');
    }
    expect(buildWeeklyRecap(sessions, now, 'ar').headlineAr).toMatch(arabic);
    expect(expiryNoticeAr(new Date(now + 3 * 86400000).toISOString(), true, now, 'ar')).toMatch(arabic);
  });

  it('writes correction notes and voice errors in English and Indonesian', () => {
    for (const language of ['en', 'id'] as const) {
      expect(correctionNoteAr(1, language)).not.toMatch(arabic);
      expect(correctionNoteAr(3, language)).not.toMatch(arabic);
      for (const failure of ['denied', 'unsupported', 'empty', 'failed'] as const) {
        expect(voiceStartFailureMessageAr(failure, language)).not.toMatch(arabic);
      }
    }
  });

  it('builds share text in English and Indonesian', () => {
    for (const language of ['en', 'id'] as const) {
      const withScore = buildShareText({ appUrl: 'https://katzuai.com', estimate: 72, level: 'B1' }, language);
      const withoutScore = buildShareText({ appUrl: 'https://katzuai.com' }, language);
      expect(withScore).not.toMatch(arabic);
      expect(withScore).toContain('72');
      expect(withoutScore).not.toMatch(arabic);
    }
  });
});
