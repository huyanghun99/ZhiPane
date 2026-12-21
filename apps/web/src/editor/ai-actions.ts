/**
 * UI metadata only. Operation instructions and prompts live on the server so
 * the editor never depends on RAG question-answering or ships prompt logic.
 */
export type AiActionKind = 'polish' | 'translate' | 'summarize' | 'explain' | 'continue';

export interface AiActionDef {
  kind: AiActionKind;
  label: string;
  icon: string;
  /** Whether replacing the source selection is a sensible primary action. */
  canReplace: boolean;
}

export const AI_ACTIONS: Record<AiActionKind, AiActionDef> = {
  polish: { kind: 'polish', label: '润色', icon: '✨', canReplace: true },
  translate: { kind: 'translate', label: '翻译', icon: '🌐', canReplace: true },
  summarize: { kind: 'summarize', label: '总结', icon: '📋', canReplace: false },
  explain: { kind: 'explain', label: '解释', icon: '💬', canReplace: false },
  continue: { kind: 'continue', label: '续写', icon: '✍️', canReplace: false }
};

/** Actions offered on a text selection in the bubble menu. */
export const BUBBLE_AI_ACTIONS: AiActionKind[] = ['polish', 'translate', 'summarize', 'explain'];
