import { env } from '../env';

/** Conservative, model-aware budget planning. Never assumes a huge context. */
export interface TransformBudget {
  contextWindowTokens: number;
  maxOutputTokens: number;
  systemOverheadTokens: number;
  safetyMarginTokens: number;
  directTargetTokens: number;
  segmentTargetTokens: number;
  continueContextTokens: number;
  maxSegments: number;
  maxCalls: number;
  maxTotalInputTokens: number;
  concurrency: number;
  concurrencyPerUser: number;
  totalTimeoutMs: number;
}

interface ModelRule {
  pattern: RegExp;
  context: number;
  output: number;
}

// Only models whose rough capabilities are well known get a larger window.
// Anything unrecognised falls back to a deliberately small conservative value.
const MODEL_RULES: ModelRule[] = [
  { pattern: /(gpt-4o|gpt-4\.1|o[1345](-|$)|\bclaude[-_]?[34]|gemini[-_]?[23]|deepseek[-_]?(v3|r1)|qwen3|longcat)/i, context: 128_000, output: 8192 },
  { pattern: /(gpt-4-turbo|qwen[-_]?max|glm[-_]?4)/i, context: 32_000, output: 4096 },
  { pattern: /(gpt-3\.5|qwen2|llama3|mistral)/i, context: 8192, output: 2048 }
];

const UNKNOWN_CONTEXT = 8192;
const UNKNOWN_OUTPUT = 2048;

export function modelWindow(model: string): { context: number; output: number; known: boolean } {
  const name = (model || '').trim();
  for (const rule of MODEL_RULES) {
    if (rule.pattern.test(name)) return { context: rule.context, output: rule.output, known: true };
  }
  return { context: UNKNOWN_CONTEXT, output: UNKNOWN_OUTPUT, known: false };
}

export function buildBudget(model: string): TransformBudget {
  const window = modelWindow(model);
  return {
    contextWindowTokens: env.AI_TRANSFORM_MODEL_CONTEXT_TOKENS ?? window.context,
    maxOutputTokens: env.AI_TRANSFORM_MODEL_OUTPUT_TOKENS ?? window.output,
    systemOverheadTokens: 600,
    safetyMarginTokens: 512,
    directTargetTokens: env.AI_TRANSFORM_DIRECT_TARGET_TOKENS,
    segmentTargetTokens: env.AI_TRANSFORM_SEGMENT_TARGET_TOKENS,
    continueContextTokens: env.AI_TRANSFORM_CONTINUE_CONTEXT_TOKENS,
    maxSegments: env.AI_TRANSFORM_MAX_SEGMENTS,
    maxCalls: env.AI_TRANSFORM_MAX_CALLS,
    maxTotalInputTokens: env.AI_TRANSFORM_MAX_TOTAL_INPUT_TOKENS,
    concurrency: env.AI_TRANSFORM_CONCURRENCY,
    concurrencyPerUser: env.AI_TRANSFORM_CONCURRENCY_PER_USER,
    totalTimeoutMs: env.AI_TRANSFORM_TOTAL_TIMEOUT_MS
  };
}

/**
 * CJK characters cost far more than 0.25 tokens in most tokenizers. Use a
 * deliberately conservative mixed-script estimate when no exact tokenizer is
 * available; actual usage is recorded separately when the provider reports it.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let tokens = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0x4e00 && code <= 0x9fff) tokens += 1.5;
    else if (code >= 0x3400 && code <= 0x4dbf) tokens += 1.5;
    else if (code >= 0xac00 && code <= 0xd7af) tokens += 1.5;
    else if (code >= 0xff01 && code <= 0xff60) tokens += 1;
    else if (/\s/.test(ch)) tokens += 0.25;
    else if (/[0-9]/.test(ch)) tokens += 0.4;
    else if (/[a-zA-Z]/.test(ch)) tokens += 0.3;
    else tokens += 0.7;
  }
  return Math.ceil(tokens);
}

export function outputReserveTokens(action: string, budget: TransformBudget): number {
  // Translation and polish frequently expand (especially zh <-> en).
  const factor = action === 'polish' || action === 'translate' ? 2 : 1;
  const wanted = budget.maxOutputTokens * factor;
  return Math.min(wanted, Math.floor(budget.contextWindowTokens * 0.5));
}

export function availableInputTokens(action: string, budget: TransformBudget): number {
  const left = budget.contextWindowTokens
    - outputReserveTokens(action, budget)
    - budget.systemOverheadTokens
    - budget.safetyMarginTokens;
  return Math.max(256, Math.floor(left));
}

/** Keep the last N characters that fit the budget (cursor continuation only). */
export function tailWithinBudget(text: string, tokenLimit: number): string {
  if (estimateTokens(text) <= tokenLimit) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(-mid)) <= tokenLimit) low = mid;
    else high = mid - 1;
  }
  return text.slice(-low);
}

/** Keep the first N characters that fit the budget. */
export function headWithinBudget(text: string, tokenLimit: number): string {
  if (estimateTokens(text) <= tokenLimit) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (estimateTokens(text.slice(0, mid)) <= tokenLimit) low = mid;
    else high = mid - 1;
  }
  return text.slice(0, low);
}
