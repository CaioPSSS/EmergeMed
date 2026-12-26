/**
 * AI Model Router and Task Profiles for EmergeMed (v4 — Dezembro/2026)
 *
 * Arquitetura Híbrida Padrão-Ouro:
 * - openai/gpt-6.2-sol ($2.00 in / $10.00 out sync | $1.00 / $5.00 batch):
 *   Autoridade clínica máxima (reasoning effort: 'medium') para geração de casos/MCQs,
 *   avaliação rigorosa de prescrições/ventilador, verificação de itens em disputa
 *   e síntese/aula final de Preceptoria (Passagem de Plantão Noturno).
 * - openai/gpt-6.1-terra ($1.00 in / $5.00 out sync | $0.50 / $2.50 batch):
 *   Contingência clínica de alta precisão.
 * - deepseek/deepseek-v4.1-flash-1017 ($0.045 in / $0.25 out sync | $0.035 / $0.149 batch):
 *   Fallback secundário econômico.
 * - xiaomi/mimo-v2.6-flash ($0.14 in / $0.28 out):
 *   Ultrarrápido (~1,8s, sem reasoning oculto) para ditado de voz e extração de PDF.
 */

export const AI_TASK_PROFILES = {
  // Geração de casos e testes: máxima fidelidade JSON, fisiopatologia e farmacologia da UPA
  CLINICAL_CORE: [
    'openai/gpt-6.2-sol',
    'openai/gpt-6.1-terra',
    'deepseek/deepseek-v4.1-flash-1017',
  ],

  // Avaliação de condutas, prescrições, ventilador e sequenciamento de leitos
  CLINICAL_EVALUATION: [
    'openai/gpt-6.2-sol',
    'openai/gpt-6.1-terra',
    'deepseek/deepseek-v4.1-flash-1017',
  ],

  // Síntese / aula de preceptoria (Preceptor Chefe v2 — GPT-6.2 Sol agrupado por leitos)
  CLINICAL_FEEDBACK: [
    'openai/gpt-6.2-sol',
    'openai/gpt-6.1-terra',
    'deepseek/deepseek-v4.1-flash-1017',
  ],

  // Extração e estruturação de capítulos de PDF / texto bruto
  DOCUMENT_EXTRACTION: [
    'xiaomi/mimo-v2.6-flash',
    'deepseek/deepseek-v4.1-flash-1017',
    'openai/gpt-6.2-sol',
  ],

  // Formatação rápida e padronização de prescrição ditada por voz
  PRESCRIPTION_FAST_FORMAT: [
    'xiaomi/mimo-v2.6-flash',
    'deepseek/deepseek-v4.1-flash-1017',
    'openai/gpt-6.2-sol',
  ],
} as const;

export type AITaskProfileKey = keyof typeof AI_TASK_PROFILES;

/**
 * Returns the cascade of models to try for a given task,
 * placing any user-selected model first if provided.
 */
export function getModelCascade(profile: AITaskProfileKey, userPreferredModel?: string): string[] {
  const profileModels = AI_TASK_PROFILES[profile] || AI_TASK_PROFILES.CLINICAL_CORE;
  if (!userPreferredModel) {
    return [...profileModels];
  }
  return Array.from(new Set([userPreferredModel, ...profileModels]));
}
