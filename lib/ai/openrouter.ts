import OpenAI from 'openai';
import { fixMojibake } from '@/lib/text-sanitizer';
import {
  SYSTEM_PROMPT_QUESTION_GENERATOR,
  SYSTEM_PROMPT_PRESCRIPTION_EVALUATOR,
  SYSTEM_PROMPT_PLANTAO_GENERATOR,
  SYSTEM_PROMPT_ADVERSE_EVOLUTION,
  SYSTEM_PROMPT_GENERAL_FEEDBACK,
  SYSTEM_PROMPT_PLANTAO_FEEDBACK,
  SYSTEM_PROMPT_CUSTOM_CHAPTER_ANALYZER,
  SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR,
  SYSTEM_PROMPT_PRESCRIPTION_FORMATTER,
  SYSTEM_PROMPT_DISPUTE_VERIFIER,
  MCQ_DIFFICULTY_DISTRIBUTION_INSTRUCTIONS,
  buildBedEvaluationJsonTemplate,
} from './prompts';
import { AI_TASK_PROFILES, getModelCascade } from './model-router';
import { parsePrescriptionDrugs, formatDrugFactsForPrompt } from './drug-math-validator';
import type { AdverseErrorContext } from './adverse-trigger';

export interface CustomChapterAnalysisResult {
  title: string;
  sourceBook: string;
  sectionTitle: string;
  category: string;
  summary: string;
  cleanedContent: string;
  frequencyScore: number;
  importanceScore: number;
}

export interface QuestionOption {
  text: string;
}

export interface QuestionItem {
  id: number;
  type: 'multiple_choice' | 'prescription_complete' | 'prescription_immediate' | 'ventilator';
  chapterId: number | string;
  chapterTitle?: string;
  vignette: string;
  // Multiple choice fields
  options?: string[];
  correctOption?: number; // 0-indexed: 0=A, 1=B, 2=C, 3=D, 4=E
  explanation?: string;
  difficulty_tier?: 'standard' | 'advanced';
  question_subformat?: 'case_conduct' | 'direct_content' | 'diagnostic_criteria';
  bankQuestionId?: string;
  // Prescription fields (complete + immediate)
  promptText?: string;
  idealPrescription?: string;
  evaluationCriteria?: string[];
  // Ventilator fields
  ventilatorFields?: Record<string, string>;
  idealVentilator?: Record<string, string>;
  // Patient data (extracted for drug math validation)
  patientWeight?: number;
  isFromBank?: boolean;
  generatorModel?: string;
  bookEdition?: number;
}

export interface DisputedItem {
  item: string;
  concern?: string;
  proposedSeverity?: 'moderado' | 'critico';
}

export interface DeteriorationRisk {
  triggered: boolean;
  mechanism?: string;
  justification?: string;
}

export interface DisputeVerification {
  items: Array<{
    item: string;
    status: 'aceito_por_protocolo' | 'erro_confirmado' | 'inconclusivo';
    rationale?: string;
    sources?: string[];
  }>;
  model?: string;
  verifiedAt?: string;
}

export interface PrescriptionEvaluation {
  score: number;
  verdict: string;
  strengths: string[];
  improvements: string[];
  detailedFeedback: string;
  idealPrescription: string;
  errorTags?: Array<{
    competency: 'farmacologia' | 'diagnostico' | 'conduta' | 'ventilacao' | 'prescricao_geral';
    severity: 'critico' | 'moderado' | 'leve';
    description: string;
  }>;
  /** Itens que o avaliador pretendia punir como moderado/crítico, mas sem certeza — verificados com busca web. */
  disputedItems?: DisputedItem[];
  /** Único gatilho da evolução adversa (Q5). */
  deteriorationRisk?: DeteriorationRisk;
  /** Presente quando a avaliação passou pelo revisor com busca web. */
  verification?: DisputeVerification;
}

export { fixMojibake };

/**
 * Helper function to safely extract and parse JSON from AI model outputs wrapped in markdown codeblocks,
 * preambles, or postscript text.
 */
export function parseJsonFromMarkdown<T = any>(text: string): T {
  if (!text) {
    throw new Error('Resposta de texto da IA está vazia');
  }

  let cleaned = text.trim();

  // 1. Extract content inside markdown codeblock (```json ... ``` or ``` ... ```) if present anywhere in text
  const codeBlockMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (codeBlockMatch && codeBlockMatch[1]) {
    const candidate = codeBlockMatch[1].trim();
    try {
      return JSON.parse(candidate) as T;
    } catch {
      // If direct parse of codeblock failed, use candidate string for further bracket searching
      cleaned = candidate;
    }
  } else {
    // Strip leading/trailing codeblock markers if partial
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }

  // 2. Try direct JSON parse on cleaned text
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    // Proceed to bracket extraction
  }

  // 3. Extract JSON object or array payload if surrounded by preamble or trailing text
  const firstBracket = cleaned.search(/[\[\{]/);
  const lastBracket = Math.max(cleaned.lastIndexOf(']'), cleaned.lastIndexOf('}'));

  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const sliced = cleaned.slice(firstBracket, lastBracket + 1);
    try {
      return JSON.parse(sliced) as T;
    } catch {
      // If initial bracket slice failed (e.g., preamble or postscript had curly braces),
      // scan candidate bracket positions for valid JSON with a bounded attempt budget.
      let attempts = 0;
      const MAX_PARSE_ATTEMPTS = 25;
      for (let i = 0; i < cleaned.length && attempts < MAX_PARSE_ATTEMPTS; i++) {
        const char = cleaned[i];
        if (char === '{' || char === '[') {
          const closingChar = char === '{' ? '}' : ']';
          let endIdx = cleaned.lastIndexOf(closingChar);
          while (endIdx > i && attempts < MAX_PARSE_ATTEMPTS) {
            attempts++;
            const candidate = cleaned.slice(i, endIdx + 1);
            try {
              return JSON.parse(candidate) as T;
            } catch {
              endIdx = cleaned.lastIndexOf(closingChar, endIdx - 1);
            }
          }
        }
      }
    }
  }

  try {
    return JSON.parse(cleaned) as T;
  } catch (err: any) {
    console.error('[OpenRouter JSON Parse Error] Conteúdo bruto:', text, err);
    throw new Error(`Falha ao converter resposta da IA em JSON válido: ${err.message}`);
  }
}

/**
 * Normalizes question objects returned by AI models to handle format variations
 * (e.g. options as object {A:..., B:...} vs array, correct_answer string "B" vs correctOption index 1).
 */
export function normalizeQuestionItem(q: any): QuestionItem {
  if (!q || typeof q !== 'object') return q;

  // 1. Sanitize vignette / question text
  if (q.vignette) q.vignette = fixMojibake(String(q.vignette));
  else if (q.question) q.vignette = fixMojibake(String(q.question));

  if (q.explanation) q.explanation = fixMojibake(String(q.explanation));
  if (q.promptText) q.promptText = fixMojibake(String(q.promptText));
  else if (q.conduct_prompt) q.promptText = fixMojibake(String(q.conduct_prompt));
  else if (q.question && q.vignette && q.question !== q.vignette) {
    q.promptText = fixMojibake(String(q.question));
  }

  if (q.idealPrescription) q.idealPrescription = fixMojibake(String(q.idealPrescription));
  else if (q.expectedAnswer) q.idealPrescription = fixMojibake(String(q.expectedAnswer));

  // 2. Normalize legacy 'prescription' type to 'prescription_immediate' or 'prescription_complete'
  if ((q as any).type === 'prescription') {
    (q as any).type =
      (q as any).prescriptionType === 'immediate'
        ? 'prescription_immediate'
        : 'prescription_complete';
  }

  // 3. Normalize options to string[]
  if (q.options) {
    if (Array.isArray(q.options)) {
      q.options = q.options.map((opt: any) => {
        if (typeof opt === 'string') {
          return fixMojibake(opt).replace(/^[A-E][\.\)]\s*/i, '');
        } else if (opt && typeof opt === 'object') {
          const textVal = opt.text || opt.label || Object.values(opt)[0] || String(opt);
          return fixMojibake(String(textVal)).replace(/^[A-E][\.\)]\s*/i, '');
        }
        return String(opt);
      });
    } else if (typeof q.options === 'object') {
      const keys = Object.keys(q.options).sort();
      q.options = keys.map((key) => {
        const val = q.options[key];
        return fixMojibake(String(val)).replace(/^[A-E][\.\)]\s*/i, '');
      });
    }
  }

  // 4. Normalize correctOption to 0-indexed number (0=A, 1=B, 2=C, 3=D, 4=E)
  let rawCorrect =
    q.correctOption !== undefined
      ? q.correctOption
      : q.correct_option !== undefined
      ? q.correct_option
      : q.correct_answer !== undefined
      ? q.correct_answer
      : q.correctAnswer;

  if (typeof rawCorrect === 'string') {
    const trimmed = rawCorrect.trim().toUpperCase();
    if (trimmed === 'A') q.correctOption = 0;
    else if (trimmed === 'B') q.correctOption = 1;
    else if (trimmed === 'C') q.correctOption = 2;
    else if (trimmed === 'D') q.correctOption = 3;
    else if (trimmed === 'E') q.correctOption = 4;
    else {
      const parsedNum = parseInt(trimmed, 10);
      if (!isNaN(parsedNum)) q.correctOption = parsedNum;
    }
  } else if (typeof rawCorrect === 'number') {
    q.correctOption = rawCorrect;
  }

  // 5. Extract patientWeight if present
  if (q.patientWeight !== undefined) {
    q.patientWeight = Number(q.patientWeight) || undefined;
  } else if (q.patient_weight !== undefined) {
    q.patientWeight = Number(q.patient_weight) || undefined;
  } else if (q.weight !== undefined) {
    q.patientWeight = Number(q.weight) || undefined;
  }

  // 6. Normalize difficulty_tier and question_subformat
  const rawTier = String(q.difficulty_tier || q.difficultyTier || q.difficulty || '').trim().toLowerCase();
  if (rawTier === 'advanced') {
    q.difficulty_tier = 'advanced';
  } else {
    q.difficulty_tier = 'standard';
  }

  const rawSubformat = String(q.question_subformat || q.questionSubformat || q.subformat || '').trim().toLowerCase();
  if (rawSubformat === 'direct_content') {
    q.question_subformat = 'direct_content';
  } else if (rawSubformat === 'diagnostic_criteria') {
    q.question_subformat = 'diagnostic_criteria';
  } else {
    q.question_subformat = 'case_conduct';
  }

  // 7. Preserve bankQuestionId
  if (q.bankQuestionId || q.bank_question_id) {
    q.bankQuestionId = String(q.bankQuestionId || q.bank_question_id);
  }

  return q as QuestionItem;
}

/**
 * Builds model-appropriate sampling/reasoning parameters for OpenRouter.
 * - OpenAI GPT-6 models do not advertise `temperature` in supported_parameters;
 *   they use `reasoning: { effort: 'medium' }` (proven optimal in our clinical A/B benchmark).
 * - DeepSeek V4.1 models accept both `temperature` and `reasoning`.
 * - Non-reasoning fast models (e.g. Xiaomi MiMo-V2.6 Flash) use only `temperature`.
 */
export function buildModelSamplingConfig(
  selectedModel: string,
  defaultTemperature: number,
  effort: 'low' | 'medium' | 'high' = 'medium'
): Record<string, any> {
  const m = (selectedModel || '').toLowerCase();
  if (m.startsWith('openai/gpt-6')) {
    return { reasoning: { effort } };
  }
  if (m.startsWith('deepseek/deepseek-v4.1')) {
    return { temperature: defaultTemperature, reasoning: { effort } };
  }
  return { temperature: defaultTemperature };
}

/**
 * Helper function for executing AI calls with exponential backoff retries per model
 * and multi-model fallback cascade across candidate models.
 */
export async function executeWithModelCascade<T>(
  models: string[],
  fn: (model: string) => Promise<T>,
  options: { maxRetriesPerModel?: number; initialDelayMs?: number } = {}
): Promise<T> {
  const maxRetries = options.maxRetriesPerModel ?? 1;
  const initialDelay = options.initialDelayMs ?? 400;

  // Filter out empty or duplicate model names
  const modelList = Array.from(new Set(models.filter(Boolean)));
  let lastError: any = null;

  for (const model of modelList) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        return await fn(model);
      } catch (err: any) {
        lastError = err;
        console.warn(`[OpenRouter Cascade] Tentativa ${attempt + 1}/${maxRetries + 1} com o modelo '${model}' falhou: ${err?.message || err}`);
        if (attempt < maxRetries) {
          const delay = initialDelay * Math.pow(2, attempt);
          await new Promise((res) => setTimeout(res, delay));
        }
      }
    }
    console.warn(`[OpenRouter Cascade] Modelo '${model}' esgotou todas as ${maxRetries + 1} tentativas. Alternando para o próximo modelo na cascata...`);
  }

  throw new Error(`Todos os modelos da cascata de IA falharam (${modelList.join(', ')}). Último erro: ${lastError?.message || lastError}`);
}

export function getOpenAIClient(userApiKey?: string) {
  const apiKey = userApiKey || process.env.OPENROUTER_API_KEY || '';
  return new OpenAI({
    baseURL: 'https://openrouter.ai/api/v1',
    apiKey: apiKey,
    defaultHeaders: {
      'HTTP-Referer': 'https://emergemed.vercel.app',
      'X-Title': 'EmergeMed',
    },
  });
}

// ============================================================================
// SHARED PROMPT & PAYLOAD BUILDERS (100% IDENTICAL FOR SYNC & BATCH)
// ============================================================================

export interface BuildQuestionsGenerationParams {
  chaptersInfo: { id: number; number: number; title: string; sectionTitle: string }[];
  chapterTexts?: Record<number, string>;
  count?: number;
  questionType?: 'multiple_choice' | 'prescription' | 'ventilator' | 'mixed';
  difficultyMix?: { standard: number; advanced: number };
  isPostChapter?: boolean;
}

export interface BuiltGenerationRequest {
  systemPrompt: string;
  userPrompt: string;
  messages: Array<{ role: 'system' | 'user'; content: string }>;
  temperature: number;
  max_tokens: number;
}

/**
 * Constrói exatamente o mesmo comando (system + user prompt + parâmetros) para
 * geração de questões (MCQs / mistas), usado tanto na geração síncrona na hora
 * (`generateQuestionsWithAI`) quanto no lote assíncrono noturno (`nightly-batch-pipeline`).
 */
export function buildQuestionsGenerationRequest({
  chaptersInfo,
  chapterTexts,
  count = 5,
  questionType = 'mixed',
  difficultyMix,
  isPostChapter,
}: BuildQuestionsGenerationParams): BuiltGenerationRequest {
  const chaptersPrompt = chaptersInfo
    .map((c) => `- Capítulo ${c.number}: ${c.title} (Seção: ${c.sectionTitle})`)
    .join('\n');

  let textContext = '';
  if (chapterTexts && Object.keys(chapterTexts).length > 0) {
    textContext =
      '\n\nTEXTO COMPLETO DOS CAPÍTULOS DO LIVRO (FONTE PRIMÁRIA OBRIGATÓRIA):\n' +
      Object.entries(chapterTexts)
        .filter(([, text]) => Boolean(text && text.trim()))
        .map(([id, text]) => {
          const cleaned = fixMojibake(text || '');
          return `--- TEXTO COMPLETO DO CAPÍTULO ${id} ---\n${cleaned}`;
        })
        .join('\n\n');
  }

  const typeDescriptions: Record<string, string> = {
    mixed:
      'mistas — inclua questões de múltipla escolha, prescrição completa (do dia), prescrição imediata (no momento) e configuração de ventilador mecânico (SOMENTE quando cabível para a patologia do caso)',
    multiple_choice: 'apenas múltipla escolha (A-E) com 5 alternativas',
    prescription:
      'apenas prescrições — alterne entre prescrição completa (prescription_complete) e prescrição imediata (prescription_immediate)',
    ventilator:
      'apenas configuração de ventilador mecânico (somente se a patologia justificar ventilação mecânica invasiva)',
  };

  let mcqDistributionContext = '';
  if (questionType === 'multiple_choice' && (difficultyMix || isPostChapter || count === 10)) {
    const stdCount = difficultyMix?.standard ?? Math.round(count * 0.6);
    const advCount = difficultyMix?.advanced ?? count - stdCount;
    mcqDistributionContext = `\n\n${MCQ_DIFFICULTY_DISTRIBUTION_INSTRUCTIONS}\nMETAS RÍGIDAS DESTA GERAÇÃO:\n- Exatamente ${stdCount} questões com "difficulty_tier": "standard"\n- Exatamente ${advCount} questões com "difficulty_tier": "advanced"\n- Distribuição equilibrada entre subformatos ("case_conduct", "direct_content", "diagnostic_criteria").\n`;
  }

  const userPrompt = `Gere ${count} questões clínicas de medicina de emergência para UPA sobre os seguintes capítulos:
${chaptersPrompt}
${textContext}
${mcqDistributionContext}
INSTRUÇÕES FUNDAMENTAIS:
1. O TEXTO COMPLETO DO CAPÍTULO FORNECIDO ACIMA É SUA FONTE PRIMÁRIA E OBRIGATÓRIA. Todas as questões devem ser derivadas de conceitos, dados, tabelas e protocolos presentes no capítulo.
2. Tipo de questões desejadas: ${typeDescriptions[questionType] || typeDescriptions.mixed}.
3. As questões devem ser DESAFIADORAS — nível de residência médica e prova de título.

Retorne ESTRITAMENTE uma array JSON com os objetos no formato especificado. Responda APENAS o JSON válido sem marcações markdown de código.`;

  // Scale max_tokens dynamically: ~900 tokens per question, minimum 6000, maximum 12000
  // (prevents reasoning truncation AND excessive OpenRouter upfront credit reservations)
  const calculatedMaxTokens = Math.min(12000, Math.max(6000, count * 900));

  return {
    systemPrompt: SYSTEM_PROMPT_QUESTION_GENERATOR,
    userPrompt,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT_QUESTION_GENERATOR },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.4,
    max_tokens: calculatedMaxTokens,
  };
}

/**
 * Extrai e normaliza a lista de questões (QuestionItem[]) retornada pelo modelo
 * tanto no fluxo síncrono quanto na ingestão do lote noturno.
 */
export function parseQuestionsGenerationResponse(content: string): QuestionItem[] {
  const parsedRaw = parseJsonFromMarkdown<any>(content || '[]');
  let rawList: any[] = [];
  if (Array.isArray(parsedRaw)) {
    rawList = parsedRaw;
  } else if (parsedRaw && typeof parsedRaw === 'object') {
    if (Array.isArray(parsedRaw.questions)) rawList = parsedRaw.questions;
    else if (Array.isArray(parsedRaw.items)) rawList = parsedRaw.items;
    else if (Array.isArray(parsedRaw.data)) rawList = parsedRaw.data;
    else rawList = [parsedRaw];
  }
  return rawList.map((q) => normalizeQuestionItem(q));
}

export async function generateQuestionsWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  chaptersInfo,
  chapterTexts,
  count = 5,
  questionType = 'mixed',
  difficultyMix,
  isPostChapter,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  chaptersInfo: { id: number; number: number; title: string; sectionTitle: string }[];
  chapterTexts?: Record<number, string>;
  count?: number;
  questionType?: 'multiple_choice' | 'prescription' | 'ventilator' | 'mixed';
  difficultyMix?: { standard: number; advanced: number };
  isPostChapter?: boolean;
}): Promise<QuestionItem[]> {
  const openai = getOpenAIClient(apiKey);

  const built = buildQuestionsGenerationRequest({
    chaptersInfo,
    chapterTexts,
    count,
    questionType,
    difficultyMix,
    isPostChapter,
  });

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_CORE', model),
    fallbackModel,
  ])).filter(Boolean);

  return executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: built.messages,
      ...buildModelSamplingConfig(selectedModel, built.temperature),
      max_tokens: built.max_tokens,
    } as any);

    const finishReason = response.choices[0]?.finish_reason;
    if (finishReason === 'length') {
      throw new Error(`Geração de questões interrompida por limite de tokens (finish_reason=length) no modelo '${selectedModel}'.`);
    }

    const content = response.choices[0]?.message?.content || '[]';
    return parseQuestionsGenerationResponse(content);
  });
}

/**
 * Server tool de busca web do OpenRouter (substitui o plugin `web`, descontinuado).
 * Usado SOMENTE em chamadas síncronas de verificação de itens em disputa.
 * Não incluir em itens de Batch: plugins/variantes `:online`/engines orquestradas são rejeitados (HTTP 422).
 */
export const WEB_SEARCH_SERVER_TOOL = {
  type: 'openrouter:web_search',
  parameters: { engine: 'auto', max_results: 5, max_total_results: 15 },
} as const;

/** Limite de verificações com busca por leito/avaliação em lote (sem teto artificial restritivo para correções). */
export const MAX_DISPUTE_VERIFICATIONS_PER_RUN = 24;

const MAX_CHAPTER_CHARS_FOR_VERIFIER = 40000;

export function hasDisputedItems(evaluation?: Partial<PrescriptionEvaluation> | null): boolean {
  return (
    Array.isArray(evaluation?.disputedItems) &&
    evaluation!.disputedItems!.some((d) => d && typeof d.item === 'string' && d.item.trim().length > 0)
  );
}

function cleanSourceUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.searchParams.delete('utm_source');
    u.searchParams.delete('utm_medium');
    u.searchParams.delete('utm_campaign');
    return u.toString();
  } catch {
    return rawUrl.replace(/[?&]utm_source=[^&)\s]+/gi, '').replace(/\?$/, '');
  }
}

function stripInlineCitationsFromText(text: string): { cleaned: string; urls: string[] } {
  if (!text || typeof text !== 'string') return { cleaned: text || '', urls: [] };
  const extractedUrls: string[] = [];

  // Remove parenthetical markdown links like "([academic.oup.com](https://...))"
  let cleaned = text.replace(/\s*\(\[[^\]]+\]\((https?:\/\/[^\s\)]+)\)\)/gi, (_m, url) => {
    extractedUrls.push(cleanSourceUrl(url));
    return '';
  });

  // Remove inline markdown links that contain utm_source=openai
  cleaned = cleaned.replace(/\s*\[([^\]]+)\]\((https?:\/\/[^\s\)]*utm_source=openai[^\s\)]*)\)/gi, (_m, _label, url) => {
    extractedUrls.push(cleanSourceUrl(url));
    return '';
  });

  // Collapse stray spaces before punctuation
  cleaned = cleaned.replace(/ +([.,;:!?])/g, '$1').replace(/[ \t]{2,}/g, ' ').trim();

  return { cleaned, urls: extractedUrls };
}

function extractDesfechoLine(feedback: string): string | null {
  if (!feedback) return null;
  const lines = feedback.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 3)) {
    if (/(?:🟢|🟡|🔴)\s*DESFECHO:/i.test(line)) {
      return line;
    }
  }
  return null;
}

/**
 * Deterministically strips inline web-search citation links & utm_source=openai parameters
 * from dispute-verifier text fields (moving URLs into verification.items[].sources) and
 * ensures detailedFeedback always preserves a coherent DESFECHO header line.
 */
export function sanitizeDisputeVerifierEvaluation(
  revised: PrescriptionEvaluation,
  preliminary: PrescriptionEvaluation,
  extraCitations: string[] = []
): PrescriptionEvaluation {
  const harvestedUrls = new Set<string>(
    extraCitations.filter((u) => typeof u === 'string' && u.length > 0).map(cleanSourceUrl)
  );

  const cleanStr = (s: string | undefined): string => {
    const res = stripInlineCitationsFromText(s || '');
    res.urls.forEach((u) => harvestedUrls.add(u));
    return res.cleaned;
  };

  const cleanArr = (arr: any): string[] => {
    if (!Array.isArray(arr)) return [];
    return arr.map((item) => (typeof item === 'string' ? cleanStr(item) : String(item)));
  };

  const sanitizedStrengths = cleanArr(revised.strengths ?? preliminary.strengths);
  const sanitizedImprovements = cleanArr(revised.improvements ?? preliminary.improvements);
  const sanitizedIdeal = cleanStr(revised.idealPrescription || preliminary.idealPrescription);
  let sanitizedDetailed = cleanStr(revised.detailedFeedback || preliminary.detailedFeedback);

  // Preserve or derive DESFECHO header line if DisputeVerifier omitted it
  const hasDesfecho = Boolean(extractDesfechoLine(sanitizedDetailed));
  if (!hasDesfecho) {
    const prelimDesfecho = extractDesfechoLine(preliminary.detailedFeedback || '');
    const revisedTriggered = Boolean(revised.deteriorationRisk?.triggered);
    const prelimTriggered = Boolean(preliminary.deteriorationRisk?.triggered);
    const revisedScore = typeof revised.score === 'number' ? revised.score : 7;

    let desfechoLine: string;
    if (prelimDesfecho && revisedTriggered === prelimTriggered && ((revisedScore >= 7) === (preliminary.score >= 7))) {
      desfechoLine = prelimDesfecho;
    } else if (revisedTriggered && revisedScore < 5) {
      desfechoLine = '🔴 DESFECHO: Parada Cardiorrespiratória ou Desfecho Crítico Evitável';
    } else if (revisedTriggered || revisedScore < 7) {
      desfechoLine = '🟡 DESFECHO: Deterioração Fisiológica Reversível (exigiu medidas extras de resgate)';
    } else {
      desfechoLine = '🟢 DESFECHO: Paciente Estabilizado com Segurança';
    }

    sanitizedDetailed = `${desfechoLine}\n\n${sanitizedDetailed}`.trim();
  }

  const rawItems = Array.isArray(revised.verification?.items) ? revised.verification!.items : [];
  const allFallbackUrls = Array.from(harvestedUrls);
  const sanitizedItems = rawItems.map((it) => {
    const itemSources = Array.isArray(it.sources) && it.sources.length > 0
      ? Array.from(new Set(it.sources.filter((u) => typeof u === 'string' && u.length > 0).map(cleanSourceUrl)))
      : allFallbackUrls;
    return {
      ...it,
      item: cleanStr(it.item),
      rationale: it.rationale ? cleanStr(it.rationale) : undefined,
      sources: itemSources,
    };
  });

  return {
    ...preliminary,
    ...revised,
    verdict: fixMojibake(revised.verdict || preliminary.verdict),
    strengths: sanitizedStrengths,
    improvements: sanitizedImprovements,
    detailedFeedback: fixMojibake(sanitizedDetailed),
    idealPrescription: fixMojibake(sanitizedIdeal),
    disputedItems: [],
    verification: {
      items: sanitizedItems,
      model: revised.verification?.model,
      verifiedAt: revised.verification?.verifiedAt || new Date().toISOString(),
    },
  };
}

function extractCitationUrls(message: any): string[] {
  const annotations = Array.isArray(message?.annotations) ? message.annotations : [];
  const urls = annotations
    .map((a: any) => a?.url_citation?.url || a?.url)
    .filter((u: any) => typeof u === 'string' && u.length > 0)
    .map((u: string) => cleanSourceUrl(u));
  return Array.from(new Set(urls));
}

/**
 * Revisa uma avaliação preliminar que contém `disputedItems`, usando busca web em diretrizes.
 * Se não houver disputa, devolve a avaliação intacta (sem custo). Em caso de falha, devolve a
 * avaliação preliminar (fail-open) para não bloquear o fluxo do aluno.
 */
export async function verifyDisputedEvaluationWithSearch({
  apiKey,
  model,
  fallbackModel,
  caseContext,
  userPrescription,
  chapterText,
  mathFactsText,
  evaluation,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  caseContext: string;
  userPrescription: string;
  chapterText?: string;
  mathFactsText?: string;
  evaluation: PrescriptionEvaluation;
}): Promise<PrescriptionEvaluation> {
  if (!hasDisputedItems(evaluation)) return evaluation;

  const openai = getOpenAIClient(apiKey);
  const chapter = fixMojibake(chapterText || '').slice(0, MAX_CHAPTER_CHARS_FOR_VERIFIER);
  const { verification: _previousVerification, ...preliminary } = evaluation;
  const disputed = (evaluation.disputedItems || []).filter((d) => d && d.item);

  const userPrompt = `CASO CLÍNICO (contexto completo):
${caseContext}

${mathFactsText ? `${mathFactsText}\n` : ''}CONDUTA / PRESCRIÇÃO DO MÉDICO AVALIADA:
${userPrescription}

AVALIAÇÃO PRELIMINAR (JSON):
${JSON.stringify(preliminary, null, 2)}

ITENS EM DISPUTA A VERIFICAR COM BUSCA:
${disputed
  .map(
    (d, i) =>
      `${i + 1}. ${d.item}${d.concern ? ` — dúvida: ${d.concern}` : ''}${d.proposedSeverity ? ` (gravidade proposta: ${d.proposedSeverity})` : ''}`
  )
  .join('\n')}
${chapter ? `\nTEXTO DO LIVRO DE REFERÊNCIA (referência principal, mas não exaustiva):\n${chapter}\n` : ''}
Pesquise cada item em disputa e retorne a avaliação revisada COMPLETA em JSON.`;

  const modelsCascade = Array.from(
    new Set([...getModelCascade('CLINICAL_EVALUATION', model), fallbackModel].filter(Boolean) as string[])
  );

  try {
    return await executeWithModelCascade(modelsCascade, async (selectedModel) => {
      const response = await openai.chat.completions.create({
        model: selectedModel,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT_DISPUTE_VERIFIER },
          { role: 'user', content: userPrompt },
        ],
        tools: [WEB_SEARCH_SERVER_TOOL],
        ...buildModelSamplingConfig(selectedModel, 0.2),
        max_tokens: 8000,
      } as any);

      const choice = response.choices[0];
      if (choice?.finish_reason === 'length') {
        throw new Error(`Verificação truncada por limite de tokens no modelo '${selectedModel}'.`);
      }

      const revised = parseJsonFromMarkdown<PrescriptionEvaluation>(choice?.message?.content || '{}');
      if (typeof revised.score !== 'number' || Number.isNaN(revised.score)) {
        throw new Error(`Verificação sem "score" numérico válido (modelo '${selectedModel}').`);
      }

      const citations = extractCitationUrls(choice?.message);
      const sanitized = sanitizeDisputeVerifierEvaluation(
        {
          ...revised,
          verification: {
            items: Array.isArray(revised.verification?.items) ? revised.verification!.items : [],
            model: selectedModel,
            verifiedAt: new Date().toISOString(),
          },
        },
        evaluation,
        citations
      );

      return sanitized;
    });
  } catch (err: any) {
    console.warn(`[DisputeVerifier] Verificação com busca falhou; mantendo avaliação preliminar: ${err?.message || err}`);
    return evaluation;
  }
}

/**
 * Verifica (com busca) todas as avaliações de um leito que tenham itens em disputa.
 */
export async function verifyDisputedBedEvaluations({
  apiKey,
  model,
  fallbackModel,
  evaluations,
  prescriptions,
  priorStageHistory = [],
  mathFactsText,
  chapterText,
  maxVerifications = MAX_DISPUTE_VERIFICATIONS_PER_RUN,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  evaluations: Record<number, PrescriptionEvaluation>;
  prescriptions: Array<{
    id: number;
    type?: string;
    vignette: string;
    userPrescription?: string;
    ventilatorData?: Record<string, string>;
    stageLabel?: string;
  }>;
  priorStageHistory?: Array<{
    id: number;
    stageLabel: string;
    vignette: string;
    userPrescription: string;
    score?: number;
    verdict?: string;
  }>;
  mathFactsText?: string;
  chapterText?: string;
  maxVerifications?: number;
}): Promise<Record<number, PrescriptionEvaluation>> {
  const describe = (p: (typeof prescriptions)[number]) =>
    p.type === 'ventilator' && p.ventilatorData
      ? Object.entries(p.ventilatorData).map(([k, v]) => `${k}: ${v || '(não preenchido)'}`).join('; ')
      : p.userPrescription || '(sem resposta)';

  const priorContext =
    priorStageHistory.length > 0
      ? priorStageHistory
          .map(
            (h) =>
              `${h.stageLabel} (questão ${h.id} — histórico já avaliado):\n${h.vignette}\nConduta anterior do médico: ${h.userPrescription}`
          )
          .join('\n\n') + '\n\n'
      : '';

  const caseContext =
    priorContext +
    prescriptions
      .map(
        (p, idx) =>
          `${p.stageLabel || `ETAPA ${idx + 1}`} (questão ${p.id}):\n${p.vignette}\nConduta do médico: ${describe(p)}`
      )
      .join('\n\n');

  const targets = prescriptions.filter((p) => hasDisputedItems(evaluations[p.id])).slice(0, maxVerifications);
  if (targets.length === 0) return evaluations;

  const result: Record<number, PrescriptionEvaluation> = { ...evaluations };
  await Promise.all(
    targets.map(async (p) => {
      result[p.id] = await verifyDisputedEvaluationWithSearch({
        apiKey,
        model,
        fallbackModel,
        caseContext,
        userPrescription: describe(p),
        chapterText,
        mathFactsText,
        evaluation: evaluations[p.id],
      });
    })
  );
  return result;
}

export async function evaluatePrescriptionWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  vignette,
  userPrescription,
  idealPrescription,
  evaluationCriteria,
  chapterText,
  questionType,
  ventilatorData,
  patientWeight,
  verifyDisputes = true,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  vignette: string;
  userPrescription: string;
  idealPrescription?: string;
  evaluationCriteria?: string[];
  chapterText?: string;
  questionType?: 'prescription_complete' | 'prescription_immediate' | 'ventilator';
  ventilatorData?: Record<string, string>;
  patientWeight?: number;
  /** Quando true (padrão), itens em disputa são revisados com busca web antes de devolver a avaliação. */
  verifyDisputes?: boolean;
}): Promise<PrescriptionEvaluation> {
  const openai = getOpenAIClient(apiKey);

  const cleanChapterText = fixMojibake(chapterText || '');

  const weightMatch = vignette.match(/(\d{2,3})\s*kg\b/i);
  const resolvedWeight =
    (typeof patientWeight === 'number' && patientWeight > 0 ? patientWeight : null) ||
    (weightMatch ? parseInt(weightMatch[1], 10) : 70);

  const mathFactsText =
    questionType !== 'ventilator' && userPrescription
      ? formatDrugFactsForPrompt(parsePrescriptionDrugs(userPrescription, resolvedWeight))
      : '';

  const typeLabel = questionType === 'ventilator'
    ? 'CONFIGURAÇÃO DE VENTILADOR MECÂNICO'
    : questionType === 'prescription_immediate'
    ? 'PRESCRIÇÃO IMEDIATA (NO MOMENTO)'
    : 'PRESCRIÇÃO COMPLETA (DO DIA)';

  const ventilatorSection = ventilatorData
    ? `\nPARÂMETROS DO VENTILADOR CONFIGURADOS PELO MÉDICO:\n${Object.entries(ventilatorData).map(([k, v]) => `- ${k}: ${v || '(não preenchido)'}`).join('\n')}\n`
    : '';

  const userPrompt = `Avalie a seguinte ${typeLabel} para um caso de emergência na UPA:

TIPO DE QUESTÃO: ${questionType || 'prescription_complete'}

${mathFactsText ? `${mathFactsText}\n` : ''}CASO CLÍNICO:
${vignette}

${questionType === 'ventilator' ? ventilatorSection : `PRESCRIÇÃO ESCRITA PELO MÉDICO:\n${userPrescription}\n`}
${idealPrescription ? `GABARITO / PRESCRIÇÃO DE REFERÊNCIA:\n${idealPrescription}\n` : ''}
${evaluationCriteria ? `CRITÉRIOS ESPERADOS:\n${evaluationCriteria.join('\n')}\n` : ''}
${cleanChapterText ? `TEXTO COMPLETO DE REFERÊNCIA DO LIVRO:\n${cleanChapterText}\n` : ''}

Retorne ESTRITAMENTE o JSON de avaliação conforme o formato exigido, sem markdown extra.`;

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_EVALUATION', model),
    fallbackModel,
  ])).filter(Boolean);

  const preliminary = await executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT_PRESCRIPTION_EVALUATOR },
        { role: 'user', content: userPrompt },
      ],
      ...buildModelSamplingConfig(selectedModel, 0.3),
      max_tokens: 8000,
    } as any);

    const finishReason = response.choices[0]?.finish_reason;
    const content = response.choices[0]?.message?.content || '{}';

    if (finishReason === 'length') {
      // Response was truncated before completing the JSON payload — never trust a partial
      // parse here, force the cascade to retry with a fresh attempt/model instead of silently
      // returning a malformed (and possibly score-less) evaluation.
      throw new Error(`Resposta da IA truncada por limite de tokens (finish_reason=length) no modelo '${selectedModel}'.`);
    }

    const result = parseJsonFromMarkdown<PrescriptionEvaluation>(content);

    if (typeof result.score !== 'number' || Number.isNaN(result.score)) {
      throw new Error(`Resposta da IA não contém um "score" numérico válido (modelo '${selectedModel}').`);
    }

    if (result.verdict) result.verdict = fixMojibake(result.verdict);
    if (result.detailedFeedback) result.detailedFeedback = fixMojibake(result.detailedFeedback);
    if (result.idealPrescription) result.idealPrescription = fixMojibake(result.idealPrescription);

    return result;
  });

  if (!verifyDisputes || !hasDisputedItems(preliminary)) return preliminary;

  const describedAnswer = questionType === 'ventilator' && ventilatorData
    ? Object.entries(ventilatorData).map(([k, v]) => `${k}: ${v || '(não preenchido)'}`).join('; ')
    : userPrescription;

  return verifyDisputedEvaluationWithSearch({
    apiKey,
    model,
    fallbackModel,
    caseContext: vignette,
    userPrescription: describedAnswer,
    chapterText,
    mathFactsText,
    evaluation: preliminary,
  });
}

export interface BuildPlantaoBedGenerationParams {
  bedNumber: number;
  chapterInfo: { id: number; number: number; title: string; sectionTitle: string };
  chapterText?: string;
  existingPhenotypes?: string[];
}

/**
 * Constrói exatamente o mesmo comando (system + user prompt + parâmetros) para
 * geração de casos clínicos de leito do Modo Plantão, usado tanto na geração
 * síncrona na hora (`generatePlantaoBedQuestionsWithAI`) quanto no lote assíncrono
 * noturno (`nightly-batch-pipeline`).
 */
export function buildPlantaoBedGenerationRequest({
  bedNumber,
  chapterInfo,
  chapterText,
  existingPhenotypes = [],
}: BuildPlantaoBedGenerationParams): BuiltGenerationRequest {
  const cleanText = fixMojibake(chapterText || '');

  let phenotypeContext = '';
  if (existingPhenotypes.length === 0) {
    phenotypeContext = `\nFOCO CLÍNICO DESTE LEITO: Apresentação clássica e mais frequente desta patologia na porta de emergência / sala vermelha da UPA (quadro típico de alta prevalência).\n`;
  } else if (existingPhenotypes.length === 1) {
    phenotypeContext = `\nFENÓTIPOS / CASOS CLÍNICOS ANTERIORES JÁ REGISTRADOS DESTE TEMA (EVITE REPETIR O MESMO QUADRO):\n${existingPhenotypes.map((p) => `- ${p}`).join('\n')}\nFOCO CLÍNICO DESTE LEITO: Apresentação clínica DIFERENCIADA para o paciente deste leito (variação de fenótipo, faixa etária, comorbidades ou gravidade), mantendo o rigor das condutas de emergência.\n`;
  } else {
    phenotypeContext = `\nFENÓTIPOS / CASOS CLÍNICOS ANTERIORES JÁ REGISTRADOS DESTE TEMA (EVITE REPETIR O MESMO QUADRO):\n${existingPhenotypes.map((p) => `- ${p}`).join('\n')}\nFOCO CLÍNICO DESTE LEITO: Apresentação DESAFIADORA, COMPLEXA ou ATÍPICA desta patologia (ex: choque refratário, comorbidades graves associadas, manifestação atípica ou armadilha diagnóstica de alto risco).\n`;
  }

  const userPrompt = `Crie a simulação completa para o LEITO ${bedNumber} (Capítulo ${chapterInfo.number}: ${chapterInfo.title} - Seção: ${chapterInfo.sectionTitle}).
${cleanText ? `\nTEXTO DE REFERÊNCIA DO LIVRO:\n${cleanText}\n` : ''}
${phenotypeContext}
Gere exatamente 2 etapas sequenciais focadas em conduta/prescrição formando o caso clínico contínuo para este paciente atendido no leito:
Etapa 1: Prescrição Imediata ("prescription_immediate") — Conduta imediata de resgate/estabilização na chegada aguda à Sala Vermelha.
Etapa 2: Prescrição de Manutenção ("prescription_complete") OU Configuração de Ventilador Mecânico ("ventilator", se cabível) — Evolução clínica com exames complementares e resposta à conduta inicial.

REGRA DE OURO ANTI-SPOILER: O diagnóstico NUNCA deve estar escrito de forma explícita nas vinhetas (é proibido 'Diagnóstico: ...', 'HD: ...' ou nomear a doença no texto). O médico deve interpretar o quadro e deduzir a hipótese diagnóstica.
CAMPO OBRIGATÓRIO: "patientWeight" em kg (número inteiro) em ambos os objetos para validação matemática de doses.

Retorne ESTRITAMENTE uma array JSON com os 2 objetos de questão no formato especificado. Sem explicações ou markdown adicional.`;

  return {
    systemPrompt: SYSTEM_PROMPT_PLANTAO_GENERATOR,
    userPrompt,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT_PLANTAO_GENERATOR },
      { role: 'user', content: userPrompt },
    ],
    temperature: 0.4,
    max_tokens: 8000,
  };
}

/**
 * Extrai e normaliza as 2 etapas do caso clínico de leito (QuestionItem[]) retornadas
 * pelo modelo tanto no fluxo síncrono quanto na ingestão do lote noturno.
 */
export function parsePlantaoBedGenerationResponse(
  content: string,
  chapterInfo: { id: number; title: string }
): QuestionItem[] {
  const parsedRaw = parseJsonFromMarkdown<any>(content || '[]');
  let rawList: any[] = [];
  if (Array.isArray(parsedRaw)) {
    rawList = parsedRaw;
  } else if (parsedRaw && typeof parsedRaw === 'object') {
    if (Array.isArray(parsedRaw.questions)) rawList = parsedRaw.questions;
    else if (Array.isArray(parsedRaw.items)) rawList = parsedRaw.items;
    else if (Array.isArray(parsedRaw.beds)) {
      const firstBed = parsedRaw.beds[0];
      rawList = Array.isArray(firstBed?.questions) ? firstBed.questions : parsedRaw.beds;
    } else if (Array.isArray(parsedRaw.data)) rawList = parsedRaw.data;
  }

  return rawList.map((q) => {
    const norm = normalizeQuestionItem(q);
    norm.chapterId = chapterInfo.id;
    norm.chapterTitle = chapterInfo.title;
    return norm;
  });
}

export async function generatePlantaoBedQuestionsWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  bedNumber,
  chapterInfo,
  chapterText,
  existingPhenotypes = [],
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  bedNumber: number;
  chapterInfo: { id: number; number: number; title: string; sectionTitle: string };
  chapterText?: string;
  existingPhenotypes?: string[];
}): Promise<QuestionItem[]> {
  const openai = getOpenAIClient(apiKey);
  const built = buildPlantaoBedGenerationRequest({
    bedNumber,
    chapterInfo,
    chapterText,
    existingPhenotypes,
  });

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_CORE', model),
    fallbackModel,
  ])).filter(Boolean);

  return executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: built.messages,
      ...buildModelSamplingConfig(selectedModel, built.temperature),
      max_tokens: built.max_tokens,
    } as any);

    const finishReason = response.choices[0]?.finish_reason;
    if (finishReason === 'length') {
      throw new Error(`Geração de leito interrompida por limite de tokens (finish_reason=length) no modelo '${selectedModel}'.`);
    }

    const content = response.choices[0]?.message?.content || '[]';
    return parsePlantaoBedGenerationResponse(content, chapterInfo);
  });
}

export async function evaluateBedSequenceWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  bedNumber,
  patientWeight,
  chapterTitle,
  chapterText,
  mcqResults = [],
  priorStageHistory = [],
  prescriptions = [],
  mathFactsText = '',
  verifyDisputes = true,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  bedNumber: number;
  patientWeight?: number;
  chapterTitle?: string;
  chapterText?: string;
  mcqResults?: Array<{
    id: number;
    vignette: string;
    userAnswer: string;
    isCorrect: boolean;
    explanation?: string;
  }>;
  priorStageHistory?: Array<{
    id: number;
    stageLabel: string;
    vignette: string;
    userPrescription: string;
    score?: number;
    verdict?: string;
  }>;
  prescriptions: Array<{
    id: number;
    type: 'prescription_complete' | 'prescription_immediate' | 'ventilator';
    vignette: string;
    userPrescription: string;
    idealPrescription?: string;
    evaluationCriteria?: string[];
    ventilatorData?: Record<string, string>;
    stageLabel?: string;
  }>;
  mathFactsText?: string;
  /** Quando true (padrão), itens em disputa são revisados com busca web antes de devolver as avaliações. */
  verifyDisputes?: boolean;
}): Promise<Record<number, PrescriptionEvaluation>> {
  const openai = getOpenAIClient(apiKey);
  const cleanChapterText = fixMojibake(chapterText || '');

  let mcqSection = '';
  if (mcqResults && mcqResults.length > 0) {
    mcqSection = `\n═══════════════════════════════════════════════════════════\nRESPOSTAS DO MÉDICO NAS 2 QUESTÕES DE MÚLTIPLA ESCOLHA COMPLEMENTARES:\n═══════════════════════════════════════════════════════════\n` +
      mcqResults.map((m, idx) => `
QUESTÃO ${idx + 1} (ID: ${m.id}) - Múltipla Escolha:
- Caso Clínico: ${m.vignette}
- Opção Escolhida pelo Médico: "${m.userAnswer}" (${m.isCorrect ? 'CORRETO ✅' : 'INCORRETO ❌'})
${m.explanation ? `- Gabarito / Justificativa: ${m.explanation}` : ''}
`).join('\n');
  }

  let historySection = '';
  if (priorStageHistory && priorStageHistory.length > 0) {
    historySection = `\n═══════════════════════════════════════════════════════════\nHISTÓRICO CRONOLÓGICO ANTERIOR DESTE LEITO (JÁ AVALIADO — APENAS CONTEXTO, NÃO REAVALIAR):\n═══════════════════════════════════════════════════════════\n` +
      priorStageHistory.map((h) => `
${h.stageLabel} (QUESTÃO ID: ${h.id})${typeof h.score === 'number' ? ` — Nota prévia: ${h.score}/10${h.verdict ? ` (${h.verdict})` : ''}` : ''}:
- Momento do caso: ${h.vignette}
- Conduta prescrita pelo médico anteriormente:
${h.userPrescription}
`).join('\n');
  }

  const prescriptionsSection = prescriptions.map((p, idx) => {
    const stageLabel = p.stageLabel || (idx === 0
      ? 'ETAPA 1: CONDUTA IMEDIATA DE RESGATE'
      : 'ETAPA 2: CONDUTA DE MANUTENÇÃO / RESGATE / VENTILAÇÃO');

    const typeLabel = p.type === 'ventilator'
      ? 'CONFIGURAÇÃO DE VENTILADOR MECÂNICO'
      : p.type === 'prescription_immediate'
      ? 'PRESCRIÇÃO IMEDIATA (NO MOMENTO)'
      : 'PRESCRIÇÃO COMPLETA (DO DIA)';

    const ventilatorContent = p.ventilatorData
      ? `\nPARÂMETROS DO VENTILADOR CONFIGURADOS PELO MÉDICO:\n${Object.entries(p.ventilatorData).map(([k, v]) => `- ${k}: ${v || '(não preenchido)'}`).join('\n')}\n`
      : '';

    return `
═══════════════════════════════════════════════════════════
${stageLabel} (QUESTÃO ID: ${p.id}) — ${typeLabel}:
═══════════════════════════════════════════════════════════
TIPO DE QUESTÃO: ${p.type}
CASO CLÍNICO / EVOLUÇÃO NO MOMENTO DESTA CONDUTA:
${p.vignette}

${p.type === 'ventilator' ? ventilatorContent : `PRESCRIÇÃO ESCRITA PELO MÉDICO:\n${p.userPrescription}\n`}
${p.idealPrescription ? `GABARITO / CONDUTA DE REFERÊNCIA:\n${p.idealPrescription}\n` : ''}
${p.evaluationCriteria && p.evaluationCriteria.length > 0 ? `CRITÉRIOS ESPERADOS:\n${p.evaluationCriteria.join('\n')}\n` : ''}
`;
  }).join('\n');

  const userPrompt = `Avalie as condutas prescritas para o LEITO ${bedNumber} ${chapterTitle ? `(Tema: ${chapterTitle})` : ''} ${patientWeight ? `| Peso do Paciente: ${patientWeight} kg` : ''}:

${mathFactsText ? `${mathFactsText}\n` : ''}
${historySection}
${mcqSection}
${prescriptionsSection}
${cleanChapterText ? `\n═══════════════════════════════════════════════════════════\nTEXTO COMPLETO DE REFERÊNCIA DO LIVRO:\n═══════════════════════════════════════════════════════════\n${cleanChapterText}\n` : ''}

INSTRUÇÃO FINAL:
Avalie CADA uma das ${prescriptions.length} prescrições acima levando em consideração o contexto cronológico do leito e os fatos matemáticos pré-calculados.
Retorne ESTRITAMENTE o JSON no formato:
${buildBedEvaluationJsonTemplate(prescriptions.map((p) => p.id))}`;

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_EVALUATION', model),
    fallbackModel,
  ])).filter(Boolean);

  const preliminary = await executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR },
        { role: 'user', content: userPrompt },
      ],
      ...buildModelSamplingConfig(selectedModel, 0.3),
      max_tokens: Math.min(12000, Math.max(6500, prescriptions.length * 3500)),
    } as any);

    const finishReason = response.choices[0]?.finish_reason;
    const content = response.choices[0]?.message?.content || '{}';

    if (finishReason === 'length') {
      throw new Error(`Resposta da IA truncada por limite de tokens (finish_reason=length) no modelo '${selectedModel}' ao avaliar leito.`);
    }

    const parsed = parseJsonFromMarkdown<any>(content);

    const rawEvals = (parsed && typeof parsed === 'object' && parsed.evaluations) ? parsed.evaluations : parsed;
    const finalEvaluations: Record<number, PrescriptionEvaluation> = {};

    if (rawEvals && typeof rawEvals === 'object') {
      for (const [key, val] of Object.entries(rawEvals)) {
        const qId = parseInt(key, 10);
        if (!isNaN(qId) && val && typeof val === 'object') {
          const evalObj = val as PrescriptionEvaluation;
          if (evalObj.verdict) evalObj.verdict = fixMojibake(evalObj.verdict);
          if (evalObj.detailedFeedback) evalObj.detailedFeedback = fixMojibake(evalObj.detailedFeedback);
          if (evalObj.idealPrescription) evalObj.idealPrescription = fixMojibake(evalObj.idealPrescription);
          finalEvaluations[qId] = evalObj;
        }
      }
    }

    // Validate that every requested prescription has a complete, valid evaluation with a numeric score.
    // If any prescription was omitted by the AI model or returned without a valid numeric score,
    // throw an error so the cascade can retry with the next model instead of masking failures with a fabricated score.
    for (const p of prescriptions) {
      const evalObj = finalEvaluations[p.id];
      if (!evalObj) {
        throw new Error(`Resposta da IA não contém avaliação para a questão/prescrição ID ${p.id} do leito ${bedNumber} (modelo '${selectedModel}').`);
      }
      if (typeof evalObj.score !== 'number' || Number.isNaN(evalObj.score)) {
        throw new Error(`Avaliação da questão ID ${p.id} do leito ${bedNumber} não possui um "score" numérico válido (modelo '${selectedModel}').`);
      }
    }

    return finalEvaluations;
  });

  if (!verifyDisputes) return preliminary;

  return verifyDisputedBedEvaluations({
    apiKey,
    model,
    fallbackModel,
    evaluations: preliminary,
    prescriptions,
    priorStageHistory,
    mathFactsText,
    chapterText,
  });
}

export async function generateAdverseEvolutionQuestionWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  bedNumber,
  chapterTitle,
  originalVignette,
  errorsContext,
  mathFactsText = '',
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  bedNumber: number;
  chapterTitle: string;
  originalVignette: string;
  errorsContext: AdverseErrorContext[];
  mathFactsText?: string;
}): Promise<QuestionItem | null> {
  const openai = getOpenAIClient(apiKey);

  const errorsSummary = errorsContext
    .map((err, i) => {
      const lines = [
        `Prescrição ${i + 1} (${err.questionType}):`,
        `- Momento do caso: ${err.vignette}`,
        `- Conduta do médico: "${err.userText}"`,
        `- Referência esperada: "${err.idealText || 'Conduta correta'}"`,
      ];
      if (err.errors && err.errors.length > 0) lines.push(`- Erros classificados pelo avaliador: ${err.errors.join('; ')}`);
      if (err.deteriorationMechanism) lines.push(`- Mecanismo de deterioração apontado: ${err.deteriorationMechanism}`);
      if (err.deteriorationJustification) lines.push(`- Justificativa do avaliador: ${err.deteriorationJustification}`);
      return lines.join('\n');
    })
    .join('\n\n');

  const userPrompt = `Avalie se cabe e, se couber, simule uma EVOLUÇÃO ADVERSA (Q5 BÔNUS DE COMPLICAÇÃO) para o LEITO ${bedNumber} (Tema: ${chapterTitle}).

CASO CLÍNICO ORIGINAL:
${originalVignette}

${mathFactsText ? `${mathFactsText}\nATENÇÃO RIGOROSA: Os valores acima são fatos matemáticos verificados. NUNCA invente uma complicação por "sobredose" ou "toxicidade" de uma droga se a dose calculada estiver DENTRO DA FAIXA terapêutica normal!\n` : ''}
ERROS COM RISCO DE DETERIORAÇÃO IDENTIFICADOS PELO AVALIADOR:
${errorsSummary}

Se o mecanismo for plausível, gere UMA única questão bônus obrigatoriamente do tipo "prescription_immediate" (conduta prática de resgate imediato à beira-leito, incluindo "patientWeight") em que o paciente descompensa devido a esses erros e exige conduta de emergência salvadora. Caso contrário, retorne {"noAdverseEvolution": true, "reason": "..."}.

Retorne ESTRITAMENTE JSON. Sem markdown extra.`;

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_CORE', model),
    fallbackModel,
  ])).filter(Boolean);

  return executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT_ADVERSE_EVOLUTION },
        { role: 'user', content: userPrompt },
      ],
      ...buildModelSamplingConfig(selectedModel, 0.5),
      max_tokens: 6000,
    } as any);

    const content = response.choices[0]?.message?.content || '{}';
    const parsedRaw = parseJsonFromMarkdown<any>(content);
    if (parsedRaw && typeof parsedRaw === 'object' && parsedRaw.noAdverseEvolution === true) {
      console.info(`[AdverseEvolution] Leito ${bedNumber}: complicação recusada pelo freio de bom senso — ${parsedRaw.reason || 'sem motivo informado'}`);
      return null;
    }
    return normalizeQuestionItem(parsedRaw);
  });
}

export async function generateGeneralFeedbackWithAI({
  apiKey,
  model = 'openai/gpt-6.2-sol',
  fallbackModel = 'openai/gpt-6.1-terra',
  overallScore,
  totalQuestions,
  evaluationsSummary,
  chapterTexts,
  mode = 'simulado',
  enableWebSearch = false,
  prebuiltUserPrompt,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  overallScore: number;
  totalQuestions: number;
  evaluationsSummary: {
    questionTitle: string;
    vignette: string;
    userAnswer: string;
    score: number;
    verdict?: string;
    strengths?: string[];
    improvements?: string[];
    detailedFeedback?: string;
    idealAnswer?: string;
    errorTags?: Array<{ competency: string; severity: string; description: string }>;
    verificationSummary?: string;
  }[];
  chapterTexts?: Record<number, string>;
  mode?: 'simulado' | 'plantao';
  enableWebSearch?: boolean;
  prebuiltUserPrompt?: string;
}): Promise<string> {
  const openai = getOpenAIClient(apiKey);

  const isPlantao = mode === 'plantao';
  let userPrompt = prebuiltUserPrompt || '';

  if (!userPrompt) {
    const summaryText = evaluationsSummary
      .map(
        (item, idx) => `
--- QUESTÃO ${idx + 1}: ${item.questionTitle} ---
- Pontuação / Veredito (Autoritativo — Avaliador Sênior): ${item.score}/10 ${item.verdict ? `(${item.verdict})` : ''}
- Caso Clínico Completo: ${item.vignette}
- Resposta do Médico: "${item.userAnswer}"
${item.idealAnswer ? `- Gabarito Esperado: "${item.idealAnswer}"` : ''}
${item.strengths && item.strengths.length > 0 ? `- Pontos Fortes Notados: ${item.strengths.join('; ')}` : ''}
${item.improvements && item.improvements.length > 0 ? `- Pontos de Melhoria Decididos: ${item.improvements.join('; ')}` : ''}
${item.errorTags && item.errorTags.length > 0 ? `- Error Tags: ${item.errorTags.map((t) => `[${t.severity}/${t.competency}] ${t.description}`).join('; ')}` : ''}
${item.detailedFeedback ? `- Análise Técnica do Avaliador Sênior (GPT-6.2 Sol): ${item.detailedFeedback}` : ''}
${item.verificationSummary ? `- Verificação Web de Itens em Disputa: ${item.verificationSummary}` : ''}
`
      )
      .join('\n');

    let bookContext = '';
    if (chapterTexts && Object.keys(chapterTexts).length > 0) {
      bookContext = '\n\nTEXTO DOS CAPÍTULOS DA 20ª EDIÇÃO (FONTE DIDÁTICA PARA EMBASAR A AULA — NÃO REAVALIE NEM ALTERE AS NOTAS E VEREDITOS DO AVALIADOR SÊNIOR):\n' +
        Object.entries(chapterTexts)
          .map(([id, text]) => `--- TEXTO DO CAPÍTULO ${id} ---\n${fixMojibake(text || '')}`)
          .join('\n\n');
    }

    userPrompt = `AVALIAÇÃO DE ${isPlantao ? 'PLANTÃO NOTURNO NA SALA VERMELHA DE UPA' : 'SIMULADO FINALIZADO'}:
Nota Final do Aluno: ${overallScore.toFixed(1)} / 10.0
Total de Questões: ${totalQuestions}

DESEMPENHO DETALHADO POR QUESTÃO / LEITO (ATENÇÃO: LEIA O CASO CLÍNICO COMPLETO DE CADA QUESTÃO, POIS VÁRIAS QUESTÕES DESCREVEM A EVOLUÇÃO DO PACIENTE APÓS TRATAMENTO INICIAL, COMO QUEDA DA GLICEMIA OU MELHORA DA PRESSÃO ARTERIAL):
${summaryText}
${bookContext}

REGRAS OBRIGATÓRIAS PARA O FEEDBACK GERAL:
1. Mantenha coerência com as avaliações individuais. Se uma questão foi avaliada como "Adequada" ou obteve boa nota, priorize a seção de pontos críticos para os erros reais cometidos nas questões com nota mais baixa. Caso queira abordar algum detalhe em questões com boa nota, mencione como sugestão de refinamento técnico, e não como falha grave.
2. Preste atenção estrita aos dados de EVOLUÇÃO da vinheta (ex: glicemia que já caiu para 285 mg/dL, PA que já subiu para 102/64 mmHg). NUNCA confunda parâmetros de admissão com a situação atual apresentada no momento da conduta.
3. Baseie as explicações nos protocolos e no texto dos capítulos do livro fornecidos acima.

${isPlantao ? 'Gere o Feedback de Passagem de Plantão Noturno em Markdown.' : 'Gere o Feedback Geral de Preceptoria em Markdown contendo Síntese Geral, Pontos Críticos e Recomendações de Estudo.'}

Responda diretamente em Markdown sem blocos de código JSON.`;
  }

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('CLINICAL_FEEDBACK', model),
    fallbackModel,
  ])).filter(Boolean);

  const systemPrompt = isPlantao ? SYSTEM_PROMPT_PLANTAO_FEEDBACK : SYSTEM_PROMPT_GENERAL_FEEDBACK;

  return executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const payload: any = {
      model: selectedModel,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      ...buildModelSamplingConfig(selectedModel, 0.4),
      max_tokens: 10000,
    };

    if (enableWebSearch) {
      payload.tools = [WEB_SEARCH_SERVER_TOOL];
    }

    const response = await openai.chat.completions.create(payload);

    const content = response.choices[0]?.message?.content || '';
    if (!content.trim()) {
      throw new Error(`Síntese vazia retornada pelo modelo '${selectedModel}'.`);
    }
    return fixMojibake(content.trim());
  });
}

/**
 * Analyzes, extracts structured medical metadata, and formats raw text pasted from any book chapter.
 */
export async function analyzeCustomChapterWithAI({
  apiKey,
  model = 'xiaomi/mimo-v2.6-flash',
  fallbackModel = 'deepseek/deepseek-v4.1-flash-1017',
  rawText,
  suggestedBookTitle,
}: {
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
  rawText: string;
  suggestedBookTitle?: string;
}): Promise<CustomChapterAnalysisResult> {
  const openai = getOpenAIClient(apiKey);

  const userPrompt = `Analise, extraia metadados e estruture o texto médico colado abaixo:
${suggestedBookTitle ? `LIVRO / FONTE SUGERIDA PELO USUÁRIO: "${suggestedBookTitle}"\n` : ''}
TEXTO MÉDICO BRUTO:
"""
${rawText}
"""

Retorne ESTRITAMENTE o JSON estruturado conforme as instruções do prompt de sistema.`;

  const modelsCascade = Array.from(new Set([
    ...getModelCascade('DOCUMENT_EXTRACTION', model),
    fallbackModel,
  ])).filter(Boolean);

  return executeWithModelCascade(modelsCascade, async (selectedModel) => {
    const response = await openai.chat.completions.create({
      model: selectedModel,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT_CUSTOM_CHAPTER_ANALYZER },
        { role: 'user', content: userPrompt },
      ],
      ...buildModelSamplingConfig(selectedModel, 0.2),
      max_tokens: 16000,
    } as any);

    const content = response.choices[0]?.message?.content || '';
    const parsed = parseJsonFromMarkdown<CustomChapterAnalysisResult>(content);
    return {
      title: fixMojibake(parsed.title || 'Capítulo Sem Título'),
      sourceBook: fixMojibake(parsed.sourceBook || suggestedBookTitle || 'Livro Personalizado'),
      sectionTitle: fixMojibake(parsed.sectionTitle || 'Capítulos Personalizados'),
      category: parsed.category || 'Geral',
      summary: fixMojibake(parsed.summary || ''),
      cleanedContent: fixMojibake(parsed.cleanedContent || rawText),
      frequencyScore: Math.min(10, Math.max(1, Number(parsed.frequencyScore) || 5.0)),
      importanceScore: Math.min(10, Math.max(1, Number(parsed.importanceScore) || 5.0)),
    };
  });
}

/**
 * Fast AI prescription formatter for voice dictation.
 * Formats unstructured voice transcripts or rough notes into emergency prescription format
 * while strictly preserving all doses, numbers, routes, flow rates, and medical terminology.
 */
export async function formatPrescriptionWithAI({
  rawText,
  apiKey,
  model = 'xiaomi/mimo-v2.6-flash',
  fallbackModel = 'deepseek/deepseek-v4.1-flash-1017',
}: {
  rawText: string;
  apiKey?: string;
  model?: string;
  fallbackModel?: string;
}): Promise<string> {
  if (!rawText || !rawText.trim()) return '';

  const openai = getOpenAIClient(apiKey);
  const modelsCascade = Array.from(new Set([
    ...getModelCascade('PRESCRIPTION_FAST_FORMAT', model),
    fallbackModel,
  ])).filter(Boolean);

  const userPrompt = `TEXTO MÉDICO DITADO / BRUTO:
"""
${rawText}
"""

Estruture este texto no formato padrão de prontuário de emergência médica da UPA/Sala Vermelha seguindo rigorosamente todas as regras do prompt de sistema:
- Preserve rigorosamente 100% de todas as doses, números, vias, vazões e aprazamentos.
- NUNCA corrija eventuais erros médicos.
- Organize os itens com numeração clara e quebras de linha limpas.
- Retorne apenas o texto da prescrição sem markdown de código ou preâmbulo.`;

  try {
    return await executeWithModelCascade(modelsCascade, async (selectedModel) => {
      const response = await openai.chat.completions.create({
        model: selectedModel,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT_PRESCRIPTION_FORMATTER },
          { role: 'user', content: userPrompt },
        ],
        ...buildModelSamplingConfig(selectedModel, 0.1),
        max_tokens: 2500,
      } as any);

      const message = response.choices[0]?.message;
      const rawContent = message?.content || (message as any)?.reasoning || (message as any)?.thought || '';
      let cleaned = (typeof rawContent === 'string' ? rawContent : '').trim();
      const codeBlockMatch = cleaned.match(/```(?:markdown|text)?\s*([\s\S]*?)\s*```/i);
      if (codeBlockMatch && codeBlockMatch[1]) {
        cleaned = codeBlockMatch[1].trim();
      } else {
        cleaned = cleaned
          .replace(/^```(?:markdown|text)?\s*/i, '')
          .replace(/\s*```$/i, '')
          .trim();
      }

      // Remove conversational preambles like "Aqui está a prescrição:"
      cleaned = cleaned
        .replace(/^(?:Aqui está|Segue|Prescrição formatada|Com base no ditado|Abaixo está)[^\n]*:\s*/i, '')
        .trim();

      if (!cleaned || cleaned.length < 5) {
        throw new Error(`Modelo '${selectedModel}' retornou resposta vazia.`);
      }

      return fixMojibake(cleaned);
    });
  } catch (error) {
    console.error('[formatPrescriptionWithAI] Falha em todos os modelos da cascata:', error);
    return fixMojibake(rawText);
  }
}