import type { AiTransformAction, AiTransformOptions, AiTransformSource, AiTransformStrategy } from '@zhipane/shared';
import { buildTextPlan, type TextPlan } from '../../utils/ai-text-plan';
import {
  availableInputTokens, buildBudget, estimateTokens, headWithinBudget, tailWithinBudget, type TransformBudget
} from '../../utils/ai-token';
import { sha256 } from '../../utils/crypto';

export class PlanError extends Error {
  constructor(public readonly code: 'INPUT_TOO_LARGE' | 'EMPTY_INPUT', message: string) {
    super(message);
    this.name = 'PlanError';
  }
}

export interface PlannedPiece {
  index: number;
  key: string;
  text: string;
  headingPath: string[];
  type: string;
  estimatedTokens: number;
}

export interface TransformPlan {
  strategy: AiTransformStrategy;
  budget: TransformBudget;
  sourceFingerprint: string;
  estimatedInputTokens: number;
  pieces: PlannedPiece[];
  textPlan?: TextPlan;
  primaryText: string;
  headingPath?: string[];
  contextBefore?: string;
  contextAfter?: string;
  /** Final merge uses a separate, smaller prompt/input budget. */
  mergeTargetTokens: number;
}

export interface PlanInput {
  action: AiTransformAction;
  source: AiTransformSource;
  options?: AiTransformOptions;
  model: string;
  content?: { title?: string; contentJson?: unknown; textContent?: string };
}

/** Slash commands are UI syntax and must never enter a continuation prompt. */
function stripTrailingSlashCommand(text: string): string {
  return text
    .replace(/\/(?:总结|续写|润色|翻译|解释|summarize|continue|polish|translate|explain)[ \t]*$/u, '')
    .replace(/[ \t]+$/u, '');
}

function fingerprint(value: unknown): string {
  return sha256(JSON.stringify(value));
}

function assertLimits(tokens: number, pieces: number, budget: TransformBudget): void {
  if (pieces > budget.maxSegments) {
    throw new PlanError('INPUT_TOO_LARGE', `内容超过 ${budget.maxSegments} 段的处理上限，请选择章节或缩小范围。`);
  }
  if (tokens > budget.maxTotalInputTokens) {
    throw new PlanError('INPUT_TOO_LARGE', `内容超过单次操作约 ${budget.maxTotalInputTokens} tokens 的上限，请选择章节或缩小范围。`);
  }
}

function toPieces(plan: TextPlan): PlannedPiece[] {
  return plan.pieces.map((piece) => ({
    index: piece.index,
    key: piece.key,
    text: piece.text,
    headingPath: piece.headingPath,
    type: piece.type,
    estimatedTokens: piece.estimatedTokens
  }));
}

/** Single source of truth for strategy selection and token budgets. */
export function planTransform(input: PlanInput): TransformPlan {
  const budget = buildBudget(input.model);
  const available = availableInputTokens(input.action, budget);
  const directTarget = Math.min(budget.directTargetTokens, available);
  const segmentTarget = Math.min(budget.segmentTargetTokens, available);
  const mergeTarget = Math.min(segmentTarget, Math.max(512, Math.floor(available * 0.6)));
  const base = {
    budget,
    sourceFingerprint: fingerprint({ action: input.action, source: input.source, options: input.options }),
    mergeTargetTokens: mergeTarget
  };

  if (input.source.type === 'selection') {
    const text = input.source.text.trim();
    if (!text) throw new PlanError('EMPTY_INPUT', '选区内容为空。');
    const context = input.source.context;
    const contextText = [context?.headingPath?.join(' / '), context?.before, context?.after].filter(Boolean).join('\n');
    const inputTokens = estimateTokens(text) + estimateTokens(contextText);
    if (inputTokens <= directTarget) {
      return {
        ...base,
        strategy: 'direct',
        estimatedInputTokens: inputTokens,
        pieces: [],
        primaryText: text,
        headingPath: context?.headingPath,
        contextBefore: context?.before,
        contextAfter: context?.after
      };
    }
    if (input.action === 'explain') {
      throw new PlanError('INPUT_TOO_LARGE', '解释的选区过长，请缩小选区后再试。');
    }
    const plan = buildTextPlan({ textContent: text, maxPieceTokens: segmentTarget });
    assertLimits(plan.pieces.reduce((n, p) => n + p.estimatedTokens, 0), plan.pieces.length, budget);
    return {
      ...base,
      strategy: input.action === 'summarize' ? 'hierarchical-summary' : 'chunked-transform',
      estimatedInputTokens: inputTokens,
      pieces: toPieces(plan),
      textPlan: plan,
      primaryText: text,
      headingPath: context?.headingPath
    };
  }

  if (input.source.type === 'cursor') {
    const before = stripTrailingSlashCommand(input.source.before).trim();
    if (!before) throw new PlanError('EMPTY_INPUT', '光标前没有可续写的内容。');
    const boundedBefore = tailWithinBudget(before, Math.min(budget.continueContextTokens, available));
    const boundedAfter = headWithinBudget(input.source.after ?? '', Math.min(400, Math.floor(budget.continueContextTokens / 4)));
    return {
      ...base,
      strategy: 'direct',
      estimatedInputTokens: estimateTokens(boundedBefore) + estimateTokens(boundedAfter),
      pieces: [],
      primaryText: boundedBefore,
      headingPath: input.source.headingPath,
      contextAfter: boundedAfter
    };
  }

  // page / snapshot: server-owned full-document input.
  const content = input.content;
  if (!content) throw new PlanError('EMPTY_INPUT', '无法读取正文内容，请重新上传快照。');
  const plan = buildTextPlan({
    title: content.title,
    contentJson: content.contentJson,
    textContent: content.textContent,
    maxPieceTokens: segmentTarget
  });
  const total = plan.pieces.reduce((n, p) => n + p.estimatedTokens, 0);
  if (total === 0) throw new PlanError('EMPTY_INPUT', '正文为空，没有可总结的内容。');
  if (total <= directTarget && plan.pieces.length <= 1) {
    return {
      ...base,
      strategy: 'direct',
      estimatedInputTokens: total,
      pieces: [],
      textPlan: plan,
      primaryText: plan.normalizedText,
      headingPath: []
    };
  }
  assertLimits(total, plan.pieces.length, budget);
  return {
    ...base,
    strategy: 'hierarchical-summary',
    estimatedInputTokens: total,
    pieces: toPieces(plan),
    textPlan: plan,
    primaryText: plan.normalizedText
  };
}
