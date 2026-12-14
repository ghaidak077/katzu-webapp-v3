import React from 'react';
import { GermanText } from '@/components/common/GermanText';
import { hintIntentLabel } from '@/lib/utils/hintIntents';
import { useLanguage } from '@/lib/i18n/LanguageProvider';
import type { ContextualHint } from '@/types/models';

export interface HintOptionProps {
  hint: ContextualHint;
  onUse: () => void;
  /** The default-visible suggestion renders slightly stronger than the rest. */
  primary?: boolean;
}

/**
 * One suggestion in the hint sheet. The intent chip is what makes the options
 * legible as *different moves* rather than four phrasings of one idea.
 */
export const HintOption: React.FC<HintOptionProps> = ({ hint, onUse, primary = false }) => {
  const { uiLanguage } = useLanguage();
  const label = hintIntentLabel(hint.intent, uiLanguage);
  return (
    <button
      onClick={onUse}
      className={`w-full px-3 py-2 rounded-2xl bg-surface-card border text-xs font-semibold text-start transition-colors flex flex-col gap-1 ${
        primary ? 'border-primary/40 pointer-hover:border-primary/70' : 'border-border-subtle pointer-hover:border-primary/40'
      }`}
    >
      {label && (
        <span className="text-micro px-2 py-0.5 rounded-full bg-primary/15 text-primary font-arabic self-start">
          {label}
        </span>
      )}
      <GermanText className="text-primary font-bold">{hint.german}</GermanText>
      <span
        dir={uiLanguage === 'ar' ? 'rtl' : 'ltr'}
        className={`text-micro text-text-muted ${uiLanguage === 'ar' ? 'font-arabic' : 'font-sans'}`}
      >
        {hint.arabic}
      </span>
    </button>
  );
};
