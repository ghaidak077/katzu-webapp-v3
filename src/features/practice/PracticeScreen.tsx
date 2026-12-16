import React, { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { db } from '@/lib/db/katzuDb';
import { enrolMistake, enrolSavedWord, enrolStudiedVocabulary, gradeReviewItem } from '@/lib/srs/store';
import { countDue, gradeCorrectionRetype, reviewRefId } from '@/lib/srs/engine';
import { useSpeechOutput } from '@/lib/speech/useSpeechOutput';
import { GermanText } from '@/components/common/GermanText';
import { KatzuMascot } from '@/components/common/KatzuMascot';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { Badge } from '@/components/ui/Badge';
import { Modal } from '@/components/ui/Modal';
import { triggerHaptic } from '@/lib/utils/haptics';
import { germanHeadword, germanNounPhrase } from '@/lib/utils/germanNoun';
import {
  BookOpen,
  Volume2,
  Bookmark,
  Search,
  Sparkles,
  RotateCcw,
  AlertCircle,
  HelpCircle,
  CheckCircle2,
  Headphones,
  ArrowLeft,
  Target,
  PenLine,
  MessagesSquare,
} from 'lucide-react';
import { arCount } from '@/lib/i18n/arabicCount';
import { CORRECTION_NOM, PRACTICE_DUE_NOM, PRACTICE_WORD_NOM } from '@/lib/i18n/countForms';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import { grammarTitle } from '@/lib/content/titles';
import { contentTranslation, grammarExample, grammarExplanation } from '@/lib/i18n/contentTranslation';
import type { ArabicCountForms } from '@/lib/i18n/arabicCount';
import type { UiStringKey } from '@/lib/i18n/strings';
import { buildWordBankFrom } from '@/lib/utils/wordBank';
import type { VocabularyEntity, GrammarEntity, MistakeEntity } from '@/types/models';

export interface PracticeScreenProps {
  onOpenListening?: () => void;
  onOpenWriting?: () => void;
  onOpenCoach?: () => void;
  onOpenAsk?: () => void;
  /** The review-due entry — the SAME helper the Journey hero uses. */
  onOpenReview?: () => void;
  /** The free B1 speaking mock, completing the 3x2 practice hub grid. */
  onOpenMock?: () => void;
}

export const PracticeScreen: React.FC<PracticeScreenProps> = ({ onOpenListening, onOpenWriting, onOpenCoach, onOpenAsk, onOpenReview, onOpenMock }) => {
  const { t, uiLanguage } = useLanguage();
  /**
   * Arabic picks the agreement form from the count; the other two languages take
   * a counted noun, so the sentence around it is one template per language.
   */
  const phrase = (count: number, forms: ArabicCountForms, unit: UiStringKey) =>
    uiLanguage === 'ar' ? arCount(count, forms) : t(unit, { count });
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  /**
   * V32: the screen opened with all 48 words as 48 tappable rows — 110 controls
   * measured on a 360px phone, with nothing saying which one to do. The list is
   * an archive you search, not a task you perform, so it now stays closed until
   * the learner asks for it, and the header says how many words are waiting.
   */
  const [browseWords, setBrowseWords] = useState(false);

  // Modals
  const [showFlashcards, setShowFlashcards] = useState(false);
  const [showGrammarModal, setShowGrammarModal] = useState(false);
  const [showMistakesModal, setShowMistakesModal] = useState(false);

  // Flashcards state
  const [flashcardIndex, setFlashcardIndex] = useState(0);
  const [isFlipped, setIsFlipped] = useState(false);

  // Mistake practice drill state (Rule 9)
  const [retypedMistakes, setRetypedMistakes] = useState<Record<number, string>>({});
  // "Answered correctly just now" — not "mastered". Mastery is the review store's
  // three consecutive good recalls (MASTERED_REPS); keeping one definition of the
  // word is why this set exists instead of a mastered one.
  const [correctMistakeIds, setCorrectMistakeIds] = useState<Set<number>>(new Set());

  const vocabulary = useLiveQuery(() => db.vocabulary.toArray()) || [];
  const savedWords = useLiveQuery(() => db.saved_words.toArray()) || [];
  const mistakes = useLiveQuery(() => db.mistakes.toArray()) || [];
  const grammarList = useLiveQuery(() => db.grammar.toArray()) || [];
  // The due count the lead card shows — read from the same review store the
  // Journey hero's countDue uses, so both screens answer identically.
  const reviewItems = useLiveQuery(() => db.review_items.toArray()) || [];
  const dueCount = countDue(reviewItems, Date.now());

  const { speak } = useSpeechOutput();

  const filteredVocab = vocabulary.filter((v) => {
    const matchesSearch =
      v.german.toLowerCase().includes(searchQuery.toLowerCase()) ||
      contentTranslation(v, uiLanguage).toLowerCase().includes(searchQuery.toLowerCase());
    if (selectedCategory === 'SAVED') {
      return matchesSearch && savedWords.some((sw) => sw.wordId === v.id);
    }
    return matchesSearch;
  });

  const toggleSaveWord = async (wordId: number) => {
    const exists = savedWords.some((sw) => sw.wordId === wordId);
    if (exists) {
      await db.saved_words.delete(wordId);
    } else {
      await db.saved_words.put({ wordId, savedAt: Date.now() });
      // Bookmarking is an explicit "I want to know this" — schedule it rather
      // than leaving it in a list the learner has to remember to open.
      await enrolSavedWord(wordId);
    }
  };

  /**
   * The mistake drill: retype the correction. Two defects lived here. The matcher
   * compared the strings exactly, so a correct full sentence written around the
   * corrected fragment was rejected (the same false negative the session debrief
   * had). And a single correct retype wrote `isMastered`, while the review engine
   * defines mastery as three consecutive good recalls (`MASTERED_REPS`) — two
   * definitions of one word, and this one was the wrong one.
   *
   * The retype now grades through the review store exactly as the debrief does:
   * `gradeCorrectionRetype` accepts the fragment inside a real sentence, and
   * `gradeReviewItem` owns `isMastered`, writing it to the mistake row only when
   * the item reaches `MASTERED_REPS`. The row is a live query, so it flips
   * reactively once the third good recall lands.
   */
  const handleValidateMistakeRetype = async (mistake: MistakeEntity & { id: number }) => {
    const answer = retypedMistakes[mistake.id] || '';
    if (gradeCorrectionRetype(mistake.corrected, answer) !== 'correct') {
      triggerHaptic('error');
      return;
    }

    triggerHaptic('success');
    setCorrectMistakeIds((prev) => new Set(prev).add(mistake.id));

    try {
      const reviewItem = await db.review_items
        .where('[kind+refId]')
        .equals(['mistake', reviewRefId('mistake', mistake.id)])
        .first();
      if (reviewItem) await gradeReviewItem(reviewItem, 'good');
      // Older mistakes predate the review queue; enrolling is idempotent.
      else await enrolMistake(mistake);
    } catch (err) {
      console.warn('Could not record the retyped correction:', err);
    }
  };

  const currentFlashcard = vocabulary[flashcardIndex];

  // Self-rating is what the card is for: it schedules the word in the same review
  // queue the rest of the app uses. Enrol first if this word has no review item yet.
  const rateFlashcard = async (card: VocabularyEntity | undefined, grade: 'again' | 'good') => {
    setIsFlipped(false);
    setFlashcardIndex((i) => (i + 1) % vocabulary.length);
    if (!card) return;
    try {
      const findItem = () =>
        db.review_items.where('[kind+refId]').equals(['vocab', reviewRefId('vocab', card.id)]).first();
      let item = await findItem();
      if (!item) {
        await enrolStudiedVocabulary([card]);
        item = await findItem();
      }
      if (item) await gradeReviewItem(item, grade);
    } catch (err) {
      console.warn('Could not record the flashcard rating:', err);
    }
  };

  return (
    <div className="kz-tab-scroll min-h-screen bg-black text-text-primary p-4 max-w-md mx-auto relative">
      {/* Top Header */}
      <div className="flex items-center justify-between mb-4">
        <div>
          <h2 className="text-xl font-bold font-arabic">{t('hub.title')}</h2>
          <p className="text-xs text-text-secondary">{t('practice.subtitle')}</p>
        </div>
        <KatzuMascot name="practice" className="w-12 h-12 object-contain" />
      </div>

      {/* Lead with ONE action (Screen 4.1): the review-due entry, the same
          countDue helper the Journey hero reads. A hub with no path now opens
          with the path. */}
      {onOpenReview && (
        <button
          onClick={() => {
            triggerHaptic('light');
            onOpenReview();
          }}
          data-testid="practice-review-card"
          className="w-full mb-4 p-4 rounded-2xl bg-surface-card border border-primary/40 shadow-kz-lavender flex items-center gap-3 text-start transition-colors pointer-hover:border-primary/70"
        >
          <div className="w-10 h-10 shrink-0 rounded-full bg-primary/20 text-primary flex items-center justify-center">
            <RotateCcw className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <span className="text-sm font-bold font-arabic block text-text-primary">{t('practice.dueToday')}</span>
            <span className="text-micro text-text-secondary font-arabic">
              {dueCount > 0
                ? t('practice.dueLine', { count: phrase(dueCount, PRACTICE_DUE_NOM, 'practice.dueUnit') })
                : t('practice.dueNone')}
            </span>
          </div>
          <ArrowLeft className="w-4 h-4 text-text-muted shrink-0" />
        </button>
      )}

      {/* Stats row (Screen 4.2): first chip is the DUE count; the vocabulary
          total moved into the vocabulary section title where it belongs. */}
      <div className="grid grid-cols-3 gap-2 mb-6">
        <Card className="p-3 text-center">
          <span className="text-micro text-text-secondary block">{t('practice.dueToday')}</span>
          <div className="text-lg font-bold font-german text-primary">{dueCount}</div>
        </Card>
        <Card className="p-3 text-center">
          <span className="text-micro text-text-secondary block">{t('practice.saved')}</span>
          <div className="text-lg font-bold font-german text-status-learning">{savedWords.length}</div>
        </Card>
        <Card className="p-3 text-center">
          <span className="text-micro text-text-secondary block">{t('practice.mistakesToFix')}</span>
          <div className="text-lg font-bold font-german text-status-error">{mistakes.length}</div>
        </Card>
      </div>

      {/* The coach comes first: knowing which pattern to fix is worth more than
          any single drill, and this bank is where the evidence already lives. */}
      <button
        onClick={() => {
          triggerHaptic('light');
          onOpenCoach?.();
        }}
        className="w-full mb-4 p-4 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex items-center gap-3 text-start transition-colors"
      >
        <div className="w-10 h-10 shrink-0 rounded-full bg-status-error/20 text-status-error flex items-center justify-center">
          <Target className="w-5 h-5" />
        </div>
        <div className="flex-1 min-w-0">
          <span className="text-sm font-bold font-arabic block">{t('practice.mistakeProfile')}</span>
          <span className="text-micro text-text-secondary font-arabic">
            {mistakes.length > 0
              ? t('practice.mistakePattern', { count: phrase(mistakes.length, CORRECTION_NOM, 'practice.mistakeUnit') })
              : t('practice.mistakePatternEmpty')}
          </span>
        </div>
        <ArrowLeft className="w-4 h-4 text-text-muted shrink-0" />
      </button>

      {/* Ask Katzu (V28 Stage 2A): a free-text tutor for anything German the learner
          is stuck on — translation, grammar, a word, a sentence, official German —
          followed by a short check. It sits beside the mistake bank because both
          turn "I don't understand" into something the learner owns. */}
      {onOpenAsk && (
        <button
          onClick={() => {
            triggerHaptic('light');
            onOpenAsk();
          }}
          className="w-full mb-4 p-4 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex items-center gap-3 text-start transition-colors"
        >
          <div className="w-10 h-10 shrink-0 rounded-full bg-primary/20 text-primary flex items-center justify-center">
            <HelpCircle className="w-5 h-5" />
          </div>
          <div className="flex-1 min-w-0">
            <span className="text-sm font-bold font-arabic block">{t('practice.askTitle')}</span>
            <span className="text-micro text-text-secondary font-arabic">
              {t('practice.askBody')}
            </span>
          </div>
          <ArrowLeft className="w-4 h-4 text-text-muted shrink-0" />
        </button>
      )}

      {/* Tool grid (Screen 4.3/4.4): the mistakes tile stayed but was RENAMED
          — it opens the retype DRILL modal, which is a different thing from the
          «ملف أخطائك» patterns card (verified: card → onOpenCoach aggregate
          view; tile → per-mistake retype modal), so the difference is now
          obvious: profile vs drill. Five tools → 3 columns, 24px icons,
          single-line labels, no orphan. */}
      <div className="grid grid-cols-3 gap-2 mb-6">
        <button
          onClick={() => {
            setFlashcardIndex(0);
            setIsFlipped(false);
            setShowFlashcards(true);
          }}
          className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-primary/20 text-primary flex items-center justify-center">
            <Sparkles className="w-6 h-6" />
          </div>
          <span className="text-xs font-bold font-arabic">{t('practice.flashcards')}</span>
        </button>

        <button
          onClick={() => setShowGrammarModal(true)}
          className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-status-learning/20 text-status-learning flex items-center justify-center">
            <BookOpen className="w-6 h-6" />
          </div>
          <span className="text-xs font-bold font-arabic">{t('practice.grammar')}</span>
        </button>

        <button
          onClick={() => setShowMistakesModal(true)}
          className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-status-error/20 text-status-error flex items-center justify-center">
            <AlertCircle className="w-6 h-6" />
          </div>
          <span className="text-xs font-bold font-arabic">{t('practice.mistakeDrill')}</span>
        </button>

        <button
          onClick={onOpenListening}
          className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
        >
          <div className="w-9 h-9 rounded-full bg-primary/20 text-primary flex items-center justify-center">
            <Headphones className="w-6 h-6" />
          </div>
          <span className="text-xs font-bold font-arabic">{t('practice.listening')}</span>
        </button>

        {onOpenWriting && (
          <button
            onClick={onOpenWriting}
            className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
          >
            <div className="w-9 h-9 rounded-full bg-status-learning/20 text-status-learning flex items-center justify-center">
              <PenLine className="w-6 h-6" />
            </div>
            <span className="text-xs font-bold font-arabic">{t('practice.writing')}</span>
          </button>
        )}

        {onOpenMock && (
          <button
            onClick={() => {
              triggerHaptic('light');
              onOpenMock();
            }}
            data-testid="practice-mock-tile"
            className="p-3 rounded-2xl bg-surface-card border border-border-subtle pointer-hover:border-primary/40 flex flex-col items-center gap-1.5 transition-colors"
          >
            <div className="w-9 h-9 rounded-full bg-primary/20 text-primary flex items-center justify-center">
              <MessagesSquare className="w-6 h-6" />
            </div>
            <span className="text-xs font-bold font-arabic">{t('practice.mock')}</span>
          </button>
        )}
      </div>

      {/* Search & Category Filter */}
      <div className="space-y-3 mb-6">
        <div className="relative">
          <Search className="w-4 h-4 text-text-muted absolute start-3.5 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            aria-label={t('practice.searchLabel')}
            placeholder={t('practice.searchPlaceholder')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full h-11 bg-surface-card border border-border-subtle focus:border-primary rounded-2xl ps-10 pe-4 text-base font-arabic"
          />
        </div>

        {/* Screen 4.5: the filters name STATES (الكل / المحفوظة) with their
            counts — «ابحث في الكل» read as an action and duplicated the search
            field above it. The vocabulary total moved into the section title. */}
        <div className="flex gap-2">
          <button
            onClick={() => {
              setSelectedCategory('ALL');
              setBrowseWords(true);
            }}
            className={`inline-flex min-h-touch items-center px-3 rounded-xl text-xs font-semibold transition-colors ${
              selectedCategory === 'ALL'
                ? 'bg-fill text-on-fill'
                : 'bg-surface-card text-text-secondary border border-border-subtle'
            }`}
          >
            {t('practice.filterAll')} ({vocabulary.length})
          </button>
          <button
            onClick={() => {
              setSelectedCategory('SAVED');
              setBrowseWords(true);
            }}
            className={`inline-flex min-h-touch items-center px-3 rounded-xl text-xs font-semibold transition-colors ${
              selectedCategory === 'SAVED'
                ? 'bg-status-learning text-black font-bold'
                : 'bg-surface-card text-text-secondary border border-border-subtle'
            }`}
          >
            {t('practice.filterSaved')} ({savedWords.length})
          </button>
        </div>
      </div>

      {/* Vocabulary bank — DEMOTED below the tools (Screen 4.5): it is an
          archive you search, not the screen's job. The title carries the total. */}
      {!browseWords ? (
        <div className="rounded-2xl border border-border-subtle bg-surface-card p-4 text-center">
          <p className="text-sm font-arabic font-bold text-text-primary">
            {t('practice.wordBank')} ({vocabulary.length})
          </p>
          <p className="mt-1 text-micro font-arabic leading-relaxed text-text-secondary">
            {t('practice.wordCount', { count: phrase(vocabulary.length, PRACTICE_WORD_NOM, 'practice.wordUnit') })}
          </p>
          <Button variant="secondary" size="md" className="mt-2.5" onClick={() => setBrowseWords(true)}>
            {t('practice.browseWords')}
          </Button>
        </div>
      ) : (
      <div className="space-y-2.5">
        {/* An empty result is the commonest dead end on this screen: a search
            that matches nothing, or a saved list on a learner who has not saved
            anything yet. Name the state and offer the way out of it. */}
        {filteredVocab.length === 0 && (
          <div className="rounded-2xl border border-border-subtle bg-surface-card p-6 text-center">
            <p className="text-sm font-arabic text-text-secondary">
              {searchQuery
                ? t('practice.emptySearch', { query: searchQuery })
                : selectedCategory === 'SAVED'
                  ? t('practice.emptySaved')
                  : t('practice.emptyNoContent')}
            </p>
            <Button
              variant="secondary"
              size="md"
              className="mt-3"
              onClick={() => {
                setSearchQuery('');
                setSelectedCategory('ALL');
                setBrowseWords(false);
              }}
            >
              {searchQuery || selectedCategory === 'SAVED' ? t('practice.showAllWords') : t('practice.retry')}
            </Button>
          </div>
        )}
        {filteredVocab.map((v) => {
          const isSaved = savedWords.some((sw) => sw.wordId === v.id);
          return (
            <div
              key={v.id}
              className="p-3.5 rounded-2xl bg-surface-card border border-border-subtle flex items-center justify-between"
            >
              <div>
                <div className="flex items-center gap-1.5 mb-1">
                  {v.article && (
                    <Badge
                      variant={
                        v.article === 'der' ? 'der' : v.article === 'die' ? 'die' : 'das'
                      }
                      size="sm"
                    >
                      {v.article}
                    </Badge>
                  )}
                  <GermanText className="text-sm font-bold text-text-primary">
                    {germanHeadword(v.german)}
                  </GermanText>
                </div>
                <div className="text-xs text-text-secondary font-arabic">{contentTranslation(v, uiLanguage)}</div>
              </div>

              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => toggleSaveWord(v.id)}
                  className={`p-2 rounded-full border transition-colors ${
                    isSaved
                      ? 'bg-status-learning/20 border-status-learning/40 text-status-learning'
                      : 'bg-surface-subtle border-border-subtle text-text-muted pointer-hover:text-text-primary'
                  }`}
                >
                  <Bookmark className="w-4 h-4 fill-current" />
                </button>
                <button
                  onClick={() => speak(germanNounPhrase(v.article, v.german))}
                  className="p-2 rounded-full bg-primary/20 text-primary pointer-hover:bg-primary/30"
                >
                  <Volume2 className="w-4 h-4" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
      )}

      {/* Flashcards Modal */}
      <Modal
        isOpen={showFlashcards}
        onClose={() => setShowFlashcards(false)}
        title={t('practice.flashcardsTitle')}
      >
        {currentFlashcard ? (
          <div className="space-y-6 py-2">
            <div
              role="button"
              tabIndex={0}
              aria-pressed={isFlipped}
              aria-label={isFlipped ? t('practice.cardMeaningSide') : t('practice.cardGermanSide')}
              onClick={() => setIsFlipped(!isFlipped)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  setIsFlipped(!isFlipped);
                }
              }}
              // `scale-[1.01]` on a 240px card is 1.2px of growth: perceptible, not
              // distracting. 1.02 was 4.8px, which reads as a misfire on the frame
              // before the tap lands. Tailwind 3.4 already gates `pointer-hover:` behind
              // `(pointer-hover: hover)`, so no pointer media query is needed, and
              // `motion-reduce` removes the movement while keeping the response.
              className="h-60 rounded-3xl bg-surface-hero border border-primary/40 shadow-glow-purple p-6 flex flex-col items-center justify-center text-center cursor-pointer select-none transition-transform duration-fast ease-out pointer-hover:scale-[1.01] motion-reduce:transform-none"
            >
              {!isFlipped ? (
                <>
                  <span className="text-micro text-primary font-bold mb-3 font-arabic">
                    {t('practice.cardGermanHint')}
                  </span>
                  {currentFlashcard.article && (
                    <Badge variant="primary" size="md" className="mb-2">
                      {currentFlashcard.article}
                    </Badge>
                  )}
                  <GermanText className="text-2xl font-bold text-text-primary">
                    {germanHeadword(currentFlashcard.german)}
                  </GermanText>
                  <span className="text-xs text-text-muted mt-3">{t('practice.cardTapToReveal')}</span>
                </>
              ) : (
                <>
                  <span className="text-micro text-status-success font-bold mb-3 font-arabic">
                    {t('practice.cardArabicMeaning')}
                  </span>
                  <div className="text-2xl font-bold font-arabic text-text-primary mb-2">
                    {contentTranslation(currentFlashcard, uiLanguage)}
                  </div>
                  <GermanText className="text-xs text-text-secondary italic">
                    {currentFlashcard.example_de}
                  </GermanText>
                </>
              )}
            </div>

            <div className="flex items-center justify-between text-xs text-text-muted">
              <span>{t('practice.cardOf', { index: flashcardIndex + 1, total: vocabulary.length })}</span>
              <button
                onClick={() => speak(germanNounPhrase(currentFlashcard.article, currentFlashcard.german))}
                className="flex items-center gap-1 text-primary pointer-hover:underline font-arabic"
              >
                <Volume2 className="w-4 h-4" /> {t('hub.listen')}
              </button>
            </div>

            <div className="flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                onClick={() => void rateFlashcard(currentFlashcard, 'again')}
              >
                {t('practice.needReview')}
              </Button>
              <Button
                className="flex-1"
                onClick={() => void rateFlashcard(currentFlashcard, 'good')}
              >
                {t('practice.knowIt')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-3 py-6 text-center">
            <p className="text-sm font-arabic text-text-secondary">
              {t('practice.noCards')}
            </p>
            <Button variant="secondary" size="md" onClick={() => setShowFlashcards(false)}>
              {t('practice.browseVocab')}
            </Button>
          </div>
        )}
      </Modal>

      {/* Grammar Sheet Modal */}
      <Modal
        isOpen={showGrammarModal}
        onClose={() => setShowGrammarModal(false)}
        title={t('hub.grammarTitle')}
      >
        <div className="space-y-4 py-2">
          {grammarList.map((g: GrammarEntity) => (
            <div key={g.id} className="p-4 rounded-2xl bg-surface-card border border-border-subtle space-y-1.5">
              <h4 className="text-sm font-bold font-arabic text-primary">{grammarTitle(g, uiLanguage)}</h4>
              <p className="text-xs text-text-secondary leading-relaxed">
                {grammarExplanation(g, uiLanguage)}
              </p>
              <div className="p-2 rounded-xl bg-surface-subtle text-xs">
                <GermanText className="font-bold text-text-primary block">{g.example_de}</GermanText>
                {grammarExample(g, uiLanguage) ? (
                  <span className="text-text-muted">{grammarExample(g, uiLanguage)}</span>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      </Modal>

      {/* Mistakes Bank Modal (Rule 9: Interactive Mistake Practice) */}
      <Modal
        isOpen={showMistakesModal}
        onClose={() => setShowMistakesModal(false)}
        title={t('practice.mistakesTitle')}
      >
        <div className="space-y-3 py-2">
          {mistakes.length === 0 ? (
            <div className="space-y-3 py-8 text-center">
              <p className="text-sm font-arabic text-text-muted">
                {t('practice.mistakesEmpty')}
              </p>
              <Button variant="secondary" size="md" onClick={() => setShowMistakesModal(false)}>
                {t('practice.backToTraining')}
              </Button>
            </div>
          ) : (
            mistakes.map((m: MistakeEntity) => {
              const mId = m.id || 0;
              const isMastered = !!m.isMastered;
              const isCorrect = correctMistakeIds.has(mId);

              return (
                <div
                  key={m.id}
                  className={`p-3.5 rounded-2xl border transition-colors space-y-2 ${
                    isMastered
                      ? 'bg-status-success/15 border-status-success/40'
                      : 'bg-surface-card border-border-subtle'
                  }`}
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-status-error line-through">
                      <GermanText>{m.original}</GermanText>
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        onClick={() => speak(m.corrected)}
                        className="p-1 rounded-lg bg-surface-subtle pointer-hover:bg-primary/20 text-primary transition-colors"
                        title={t('practice.listenCorrect')}
                      >
                        <Volume2 className="w-3.5 h-3.5" />
                      </button>
                      <span className="text-status-success font-bold">
                        <GermanText>{m.corrected}</GermanText>
                      </span>
                    </div>
                  </div>

                  <p className="text-micro text-text-secondary font-arabic">{m.grammarRule}</p>

                  {isMastered ? (
                    <div className="flex items-center gap-1.5 text-status-success text-xs font-bold font-arabic pt-1 border-t border-border-subtle/40">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t('practice.mastered')}
                    </div>
                  ) : isCorrect ? (
                    <div className="kz-pop flex items-center gap-1.5 text-status-success text-xs font-arabic pt-1 border-t border-border-subtle/40">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      {t('practice.correctNow')}
                    </div>
                  ) : (
                    <div className="flex gap-2 pt-1">
                      <input
                        type="text"
                        dir="ltr"
                        aria-label={t('practice.retypeLabel')}
                        placeholder={t('practice.retypePlaceholder')}
                        value={retypedMistakes[mId] || ''}
                        onChange={(e) =>
                          setRetypedMistakes({ ...retypedMistakes, [mId]: e.target.value })
                        }
                        className="flex-1 h-9 bg-surface-subtle border border-border-subtle focus:border-primary rounded-xl px-2.5 text-xs font-german"
                      />
                      <Button
                        size="sm"
                        onClick={() => handleValidateMistakeRetype({ ...m, id: mId })}
                        disabled={!(retypedMistakes[mId] || '').trim()}
                      >
                        {t('practice.fix')}
                      </Button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </Modal>
    </div>
  );
};
