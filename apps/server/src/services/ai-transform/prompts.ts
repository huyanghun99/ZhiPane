import type { AiMessage } from '@zhipane/ai';
import { AI_TRANSFORM_PROMPT_VERSION, type AiTransformAction, type AiTransformOptions } from '@zhipane/shared';

/**
 * Stable system prefix: provider prompt caching (where supported) benefits from
 * an unchanged prompt head. All dynamic text lives in the user message.
 */
export function transformSystemMessages(action: AiTransformAction): AiMessage[] {
  const marker = `[PROMPT_VERSION:${AI_TRANSFORM_PROMPT_VERSION}:${action}]`;
  const base = '你是一个严谨的文本处理助手。只输出用户要求的目标文本，不要添加解释、前言、引用标注或与任务无关的内容。保持原有换行、列表和代码块结构。';
  const specific: Record<AiTransformAction, string> = {
    polish: '润色时保持原意、事实与术语，让表达更流畅自然，不改变段落顺序。',
    translate: '翻译时：中文翻译成地道英文；其他语言翻译成流畅中文。保留数字、专有名词和术语一致性。',
    summarize: '总结时保留核心观点、关键数字、条件限制和结论，不引入原文没有的信息。',
    explain: '解释时用通俗易懂的语言说明含义，不添加原文没有的事实。',
    continue: '续写时只输出新增内容，不重复原文，保持风格、语气和主题一致。'
  };
  return [{ role: 'system', content: `${marker} ${base} ${specific[action]}` }];
}

function contextBlock(headingPath?: string[], before?: string, after?: string): string {
  const parts: string[] = [];
  if (headingPath?.length) parts.push(`标题路径：${headingPath.join(' / ')}`);
  if (before) parts.push(`相邻前文（仅供参考，禁止复述或改写）：\n${before}`);
  if (after) parts.push(`相邻后文（仅供参考，禁止重复）：\n${after}`);
  return parts.join('\n\n');
}

function glossaryBlock(options?: AiTransformOptions): string {
  if (!options?.glossary?.length) return '';
  return `\n\n术语表（必须保持一致）：\n${options.glossary.join('；')}`;
}

function wrap(text: string): string {
  return `"""\n${text}\n"""`;
}

export function directPrompt(action: AiTransformAction, text: string, options?: AiTransformOptions, headingPath?: string[], before?: string, after?: string): string {
  const instruction: Record<AiTransformAction, string> = {
    polish: '请润色下面的文本，只输出润色后的文本本身。',
    translate: '请翻译下面的文本，只输出译文本身。',
    summarize: `请用${options?.detail === 'detailed' ? '较详细' : '简洁'}的中文总结下面的文本，只输出总结本身。`,
    explain: '请用通俗易懂的中文解释下面的文本，只输出解释本身。',
    continue: '请在下面的文本之后继续写作，只输出新增内容，不要重复原文。'
  };
  const context = contextBlock(headingPath, before, after);
  return `${instruction[action]}${glossaryBlock(options)}${context ? `\n\n${context}` : ''}\n\n${wrap(text)}`;
}

export function segmentPrompt(
  action: 'polish' | 'translate' | 'summarize',
  text: string,
  headingPath: string[],
  options?: AiTransformOptions
): string {
  const instruction = action === 'summarize'
    ? `请用中文提炼这一段的核心观点、关键数字、条件限制与结论，只输出该段摘要（短句或要点）。${options?.detail === 'detailed' ? '尽量完整。' : ''}`
    : action === 'translate'
      ? '请翻译这一段。中文翻成英文，其他语言翻成中文；只输出本段译文。'
      : '请润色这一段，只输出本段润色结果。';
  const heading = headingPath.length ? `\n\n标题路径：${headingPath.join(' / ')}` : '';
  return `${instruction}${glossaryBlock(options)}${heading}\n\n${wrap(text)}`;
}

export function mergePrompt(summaries: string[], action: AiTransformAction, options?: AiTransformOptions): string {
  const numbered = summaries.map((s, i) => `[${i + 1}] ${s}`).join('\n\n');
  const instruction = action === 'summarize'
    ? `请把下面按顺序排列的分段摘要合并为一份完整总结：保留原文顺序、标题层级、核心观点、关键数字、条件限制和结论；去除重复，不遗漏章节；不要提及“分段摘要”。${options?.detail === 'brief' ? '保持简洁。' : ''}`
    : '请把下面按顺序排列的内容片段合并为完整结果，保留顺序与换行，不要输出额外说明。';
  return `${instruction}\n\n${numbered}`;
}
