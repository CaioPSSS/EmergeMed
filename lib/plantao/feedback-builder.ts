import { computeBedClinicalMetrics, computePlantaoShiftMetrics } from '@/lib/plantao/scoring';
import { evaluationTriggersDeterioration } from '@/lib/ai/adverse-trigger';
import { fixMojibake } from '@/lib/text-sanitizer';

export interface BuildPlantaoPreceptorPromptParams {
  testRecord: any;
  questions: any[];
  evaluations: Record<number | string, any>;
  overallScore?: number;
  chapterTexts?: Record<number, string>;
}

export interface BuiltPlantaoPreceptorPayload {
  effectiveScore: number;
  bedsCount: number;
  questionsCount: number;
  userPrompt: string;
  shiftMetrics: ReturnType<typeof computePlantaoShiftMetrics>;
}

function formatUserAnswer(q: any, res: any, rawAnswers: Record<any, any>): string {
  if (q.type === 'multiple_choice') {
    const chosenIdx =
      res?.userAnswer !== undefined ? res.userAnswer : rawAnswers?.[q.id] ?? rawAnswers?.[String(q.id)];
    if (typeof chosenIdx === 'number' && Array.isArray(q.options) && q.options[chosenIdx] !== undefined) {
      return `${String.fromCharCode(65 + chosenIdx)}) ${q.options[chosenIdx]}`;
    }
    if (typeof chosenIdx === 'string' && chosenIdx.trim()) {
      return chosenIdx;
    }
    return 'Não respondida';
  }
  if (typeof res?.userPrescription === 'string' && res.userPrescription.trim()) {
    return res.userPrescription;
  }
  const ans = rawAnswers?.[q.id] ?? rawAnswers?.[String(q.id)];
  if (ans && typeof ans === 'object') {
    return Object.entries(ans)
      .map(([k, v]) => `${k}: ${v || '(não preenchido)'}`)
      .join('\n');
  }
  return typeof ans === 'string' && ans.trim() ? ans : 'Sem resposta enviada';
}

function formatErrorTags(ev: any): string {
  if (!Array.isArray(ev?.errorTags) || ev.errorTags.length === 0) return '';
  return ev.errorTags
    .map((t: any) =>
      typeof t === 'string' ? t : `[${t.severity || 'moderado'}/${t.competency || 'conduta'}] ${t.description || ''}`
    )
    .filter(Boolean)
    .join('; ');
}

function formatVerificationSummary(ev: any): string {
  const items = ev?.verification?.items;
  if (!Array.isArray(items) || items.length === 0) return '';
  return items
    .map((v: any) => `${v.item}: ${v.status}${v.rationale ? ` (${v.rationale})` : ''}`)
    .join('; ');
}

function formatPrescriptionBlock(
  stageTitle: string,
  q: any,
  res: any,
  rawAnswers: Record<any, any>
): string {
  const ev = res?.evaluation || {};
  const scoreVal = typeof res?.score === 'number' ? res.score.toFixed(1) : 'N/A';
  const verdictStr = ev.verdict ? ` (${ev.verdict})` : '';
  const deteriorationFlag = evaluationTriggersDeterioration(res) ? ' [GATILHO DE DETERIORAÇÃO: SIM]' : '';
  const strengthsStr = Array.isArray(ev.strengths) && ev.strengths.length > 0 ? ev.strengths.join('; ') : '';
  const impStr = Array.isArray(ev.improvements) && ev.improvements.length > 0 ? ev.improvements.join('; ') : '';
  const errTagsStr = formatErrorTags(ev);
  const verifStr = formatVerificationSummary(ev);
  const idealStr = ev.idealPrescription || q.idealPrescription || '';

  return [
    `  ▸ ${stageTitle} (Q${q.id} | ${q.type}): Nota ${scoreVal}/10${verdictStr}${deteriorationFlag}`,
    `    • Cenário Clínico: ${fixMojibake(q.vignette || '')}`,
    `    • Conduta Prescrita pelo Médico:\n${fixMojibake(formatUserAnswer(q, res, rawAnswers))}`,
    strengthsStr ? `    • Pontos Fortes (Autoritativo): ${fixMojibake(strengthsStr)}` : '',
    impStr ? `    • Pontos de Melhoria Decididos (Autoritativo): ${fixMojibake(impStr)}` : '',
    errTagsStr ? `    • Error Tags (Autoritativo): ${fixMojibake(errTagsStr)}` : '',
    ev.detailedFeedback ? `    • Análise Técnica do Avaliador Sênior: ${fixMojibake(ev.detailedFeedback)}` : '',
    verifStr ? `    • Verificação Web em Diretrizes: ${fixMojibake(verifStr)}` : '',
    idealStr ? `    • Conduta de Referência (Gabarito Nota 10): ${fixMojibake(idealStr)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function formatMcqBlock(label: string, q: any, res: any, rawAnswers: Record<any, any>): string {
  const isCorrect = res?.isCorrect === true || (typeof res?.score === 'number' && res.score >= 10);
  const correctIdx = typeof q.correctOption === 'number' ? q.correctOption : -1;
  const correctText =
    correctIdx >= 0 && Array.isArray(q.options) && q.options[correctIdx] !== undefined
      ? `${String.fromCharCode(65 + correctIdx)}) ${q.options[correctIdx]}`
      : 'N/D';
  const chosenText = formatUserAnswer(q, res, rawAnswers);

  return [
    `  ▸ ${label} (Q${q.id}): ${isCorrect ? '10.0/10 ✅ CORRETA' : '0.0/10 ❌ INCORRETA'}`,
    `    • Caso Teórico: ${fixMojibake(q.vignette || '')}`,
    `    • Alternativa Marcada: ${fixMojibake(chosenText)}`,
    !isCorrect ? `    • Alternativa Correta: ${fixMojibake(correctText)}` : '',
    !isCorrect && q.explanation ? `    • Justificativa do Gabarito: ${fixMojibake(q.explanation)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Builds the authoritative, bed-grouped preceptorship feedback payload shared identically
 * by both synchronous (/api/generate-feedback) and batch (dispatchPlantaoFeedbackBatch) paths.
 *
 * Always enriches from testRecord.results + questions + plantao_data.beds so errorTags,
 * improvements, detailedFeedback, and web verifications are never lost post-Q5.
 */
export function buildPlantaoPreceptorPromptPayload({
  testRecord,
  questions,
  evaluations,
  overallScore,
  chapterTexts = {},
}: BuildPlantaoPreceptorPromptParams): BuiltPlantaoPreceptorPayload {
  const safeQuestions = Array.isArray(questions) ? questions : [];
  const plantaoData = testRecord?.plantao_data || {};
  const beds: any[] = Array.isArray(plantaoData.beds) ? plantaoData.beds : [];
  const rawAnswers: Record<any, any> = testRecord?.answers || {};

  const shiftMetrics = computePlantaoShiftMetrics(safeQuestions, beds, evaluations || {});
  const effectiveScore =
    typeof overallScore === 'number' && !Number.isNaN(overallScore) && overallScore > 0
      ? overallScore
      : shiftMetrics.finalScore;

  const bedBlocks: string[] = [];

  if (beds.length > 0) {
    beds.forEach((bed: any) => {
      const bedMetric = shiftMetrics.bedMetrics.find((m) => m.bedNumber === bed.bedNumber);
      const qIds: number[] = Array.isArray(bed.questionIds) ? bed.questionIds : [];
      const baseQs = safeQuestions.filter((q) => qIds.includes(q.id));
      const prescQs = baseQs.filter((q) => q.type !== 'multiple_choice');
      const mcqQs = baseQs.filter((q) => q.type === 'multiple_choice');
      const bonusQ =
        bed.bonusQuestionId !== undefined
          ? safeQuestions.find((q) => q.id === bed.bonusQuestionId)
          : undefined;

      const weight =
        baseQs.find((q) => q.patientWeight)?.patientWeight ||
        bed.patientWeight ||
        null;

      const bedNumStr = String(bed.bedNumber).padStart(2, '0');
      const headerLine = `=== LEITO ${bedNumStr} — Cap. ${bed.chapterId || ''}: ${bed.chapterTitle || 'Tema Clínico'}${weight ? ` | Peso: ${weight} kg` : ''} ===`;
      const metricsLine = bedMetric
        ? `Desfecho Clínico do Leito: ${bedMetric.clinicalOutcome.label} | Conduta Clínica Beira-Leito: ${bedMetric.clinicalScore.toFixed(1)}/10 (Bruta: ${bedMetric.baseClinicalAvg.toFixed(1)}/10${bedMetric.q5Score !== null ? `, Resgate Q5: ${bedMetric.q5Score.toFixed(1)}/10` : ''}) | MCQs Teóricas: ${bedMetric.mcqCorrectCount}/${bedMetric.mcqTotalCount} (${bedMetric.mcqAvg.toFixed(1)}/10) | Nota Ponderada (70/30): ${bedMetric.weightedScore.toFixed(1)}/10`
        : '';

      const stageBlocks = prescQs.map((q, idx) => {
        const stageTitle =
          idx === 0
            ? 'Etapa 1 — Conduta Imediata de Resgate'
            : idx === 1
            ? 'Etapa 2 — Conduta de Manutenção / Ventilação'
            : `Etapa ${idx + 1} — Prescrição`;
        const res = evaluations?.[q.id] ?? evaluations?.[String(q.id)] ?? {};
        return formatPrescriptionBlock(stageTitle, q, res, rawAnswers);
      });

      if (bonusQ) {
        const bonusRes = evaluations?.[bonusQ.id] ?? evaluations?.[String(bonusQ.id)] ?? {};
        stageBlocks.push(
          formatPrescriptionBlock('Evolução Adversa (Intercorrência no Plantão — Resgate Q5 Bônus)', bonusQ, bonusRes, rawAnswers)
        );
      }

      const mcqBlocks = mcqQs.map((q, idx) => {
        const res = evaluations?.[q.id] ?? evaluations?.[String(q.id)] ?? {};
        return formatMcqBlock(`MCQ ${idx + 1}/${mcqQs.length}`, q, res, rawAnswers);
      });

      const sections = [
        headerLine,
        metricsLine,
        '',
        '--- Linha do Tempo Clínica do Paciente deste Leito ---',
        stageBlocks.length > 0 ? stageBlocks.join('\n\n') : '  (Sem prescrições registradas)',
      ];

      if (mcqBlocks.length > 0) {
        sections.push(
          '',
          '--- Questões Teóricas Complementares do Capítulo (Casos Independentes do Paciente do Leito) ---',
          mcqBlocks.join('\n\n')
        );
      }

      bedBlocks.push(sections.join('\n'));
    });
  } else {
    // Fallback grouping when beds metadata is missing
    const lines = safeQuestions.map((q, idx) => {
      const res = evaluations?.[q.id] ?? evaluations?.[String(q.id)] ?? {};
      if (q.type === 'multiple_choice') {
        return formatMcqBlock(`Questão ${idx + 1}`, q, res, rawAnswers);
      }
      return formatPrescriptionBlock(`Questão ${idx + 1} (${q.chapterTitle || ''})`, q, res, rawAnswers);
    });
    bedBlocks.push(lines.join('\n\n'));
  }

  let bookContext = '';
  const chapterEntries = Object.entries(chapterTexts).filter(([, t]) => Boolean(t && t.trim()));
  if (chapterEntries.length > 0) {
    bookContext =
      '\n\nTEXTO DOS CAPÍTULOS DA 20ª EDIÇÃO (FONTE DIDÁTICA PARA EMBASAR A AULA — NÃO REAVALIE NEM ALTERE AS NOTAS E VEREDITOS DO AVALIADOR SÊNIOR):\n' +
      chapterEntries
        .map(([id, text]) => `--- TEXTO DO CAPÍTULO ${id} ---\n${fixMojibake(text || '')}`)
        .join('\n\n');
  }

  const totalBedsLabel = beds.length > 0 ? `${beds.length} pacientes/leitos reais` : `${safeQuestions.length} itens`;
  const userPrompt = `PASSAGEM DE PLANTÃO NOTURNO — SALA VERMELHA DA UPA

RESUMO EXECUTIVO DOS INDICADORES:
- Total de Leitos Reais Atendidos na Sala Vermelha: ${totalBedsLabel} (NÃO confunda o número de condutas avaliadas com o número de leitos!)
- Total de Condutas/Questões Avaliadas: ${safeQuestions.length}
- Leitos Estabilizados sem Intercorrência: ${shiftMetrics.stabilizedCount} | Com Ajustes/Pendências: ${shiftMetrics.pendingAdjustmentsCount} | Com Evolução Adversa (Q5): ${shiftMetrics.adverseCount}
- Nota Final Ponderada (70% Conduta Clínica / 30% Domínio Teórico): ${effectiveScore.toFixed(1)} / 10.0
  • Média Clínica Beira-Leito (com mitigação parcial Q5): ${shiftMetrics.clinicalAvg.toFixed(1)} / 10.0
  • Média Teórica (MCQs): ${shiftMetrics.mcqAvg.toFixed(1)} / 10.0

AUDITORIA INTEGRAL AGRUPADA POR LEITO:
${bedBlocks.join('\n\n')}
${bookContext}

REGRAS OBRIGATÓRIAS PARA A AULA DE PASSAGEM DE PLANTÃO:
1. Trate cada LEITO (Leito 01 a Leito ${String(beds.length || 1).padStart(2, '0')}) como UM único paciente acompanhado longitudinalmente (Etapa 1 → Etapa 2 → Evolução Adversa Q5, se houver). As MCQs são questões teóricas independentes sobre o mesmo capítulo — nunca atribua erro de MCQ como deterioração do paciente do leito.
2. Analise TRANSVERSALMENTE todas as prescrições do plantonista em busca de hábitos/vieses repetidos entre leitos diferentes (ex.: copy-paste de escalas automáticas de insulina SC, dieta oral em paciente sem proteção de via aérea, repetição de dose de ataque, opioide em choque/dengue, gatilhos condicionais tardios em emergências tempo-dependentes, omissão de tempos de rechecagem ou erro de equivalência entre corticoides).
3. Mantenha coerência absoluta com as notas e vereditos autoritativos do avaliador sênior. Não invente novos erros nem contradiga notas atribuídas.
4. Para CADA MCQ errada, escreva uma remediação fisiopatológica completa (mecanismo do distrator vs gabarito), sem resumos telegráficos.
5. Utilize apenas cabeçalhos \`##\` e \`###\` (evite \`####\`, \`#####\` ou \`######\`).

Gere o Feedback de Passagem de Plantão Noturno diretamente em Markdown, sem blocos JSON.`;

  return {
    effectiveScore,
    bedsCount: beds.length,
    questionsCount: safeQuestions.length,
    userPrompt,
    shiftMetrics,
  };
}
