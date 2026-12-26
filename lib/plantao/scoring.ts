import { evaluationTriggersDeterioration } from '@/lib/ai/adverse-trigger';
import type { BedOutcome } from '@/lib/spaced-repetition';

export interface ScoringQuestionLike {
  id: number;
  type: string;
  chapterId?: number | string;
  chapterTitle?: string;
}

export interface ScoringBedLike {
  bedNumber: number;
  chapterId?: number;
  chapterTitle?: string;
  questionIds?: number[];
  bonusQuestionId?: number;
  hasAdverseEvolution?: boolean;
}

export interface BedClinicalMetrics {
  bedNumber: number;
  baseClinicalAvg: number;
  clinicalScore: number;
  mcqAvg: number;
  mcqCorrectCount: number;
  mcqTotalCount: number;
  q5Score: number | null;
  hasAdverseEvolution: boolean;
  minBaseStageScore: number;
  weightedScore: number;
  clinicalOutcome: BedOutcome;
}

export interface PlantaoShiftMetrics {
  finalScore: number;
  clinicalAvg: number;
  mcqAvg: number;
  bedMetrics: BedClinicalMetrics[];
  stabilizedCount: number;
  adverseCount: number;
  pendingAdjustmentsCount: number;
}

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function getNumericScore(entry: any): number | null {
  const s = entry?.score;
  if (typeof s === 'number' && !Number.isNaN(s) && Number.isFinite(s)) {
    return Math.max(0, Math.min(10, s));
  }
  return null;
}

/**
 * Determines the clinical outcome badge/status of a bed strictly from bedside
 * prescription performance and adverse evolution (Q5), NEVER polluted by theoretical MCQs.
 */
export function determineClinicalBedOutcome(params: {
  clinicalScore: number;
  minBaseStageScore: number;
  hasAdverseEvolution: boolean;
  q5Score: number | null;
}): BedOutcome {
  const { clinicalScore, minBaseStageScore, hasAdverseEvolution, q5Score } = params;

  if (
    (hasAdverseEvolution && q5Score !== null && q5Score < 6.0) ||
    minBaseStageScore < 4.5 ||
    clinicalScore < 5.0
  ) {
    return {
      type: 'complicacao_grave',
      label: 'Deterioração Crítica / UTI',
      color: 'red',
      message: 'Paciente evoluiu com instabilidade grave ou resgate insuficiente na Sala Vermelha.',
      triggersAdverseEvolution: true,
    };
  }

  if (hasAdverseEvolution) {
    return {
      type: 'complicacao_leve',
      label: 'Intercorrência Revertida',
      color: 'orange',
      message: 'Paciente sofreu deterioração evitável no plantão, mas foi estabilizado no resgate.',
      triggersAdverseEvolution: true,
    };
  }

  if (clinicalScore < 7.0 || minBaseStageScore < 6.0) {
    return {
      type: 'complicacao_leve',
      label: 'Conduta c/ Pendências',
      color: 'orange',
      message: 'Paciente sem colapso agudo documentado, porém prescrição exige correções importantes.',
      triggersAdverseEvolution: false,
    };
  }

  if (clinicalScore < 8.0 || minBaseStageScore < 7.0) {
    return {
      type: 'internacao',
      label: 'Estabilizado com Ajustes',
      color: 'yellow',
      message: 'Paciente em estabilização na Sala Vermelha, com ajustes finos de prescrição.',
      triggersAdverseEvolution: false,
    };
  }

  return {
    type: 'alta',
    label: 'Estabilizado / Regulação Segura',
    color: 'green',
    message: 'Paciente estabilizado com segurança na Sala Vermelha e pronto para seguimento.',
    triggersAdverseEvolution: false,
  };
}

/**
 * Computes clinical (prescriptions + Q5 partial mitigation), theoretical (MCQs),
 * and weighted (70% clinical / 30% MCQs) metrics for a single plantão bed.
 */
export function computeBedClinicalMetrics(
  bed: ScoringBedLike,
  questions: ScoringQuestionLike[],
  results: Record<number | string, any>
): BedClinicalMetrics {
  const questionIds = Array.isArray(bed.questionIds) ? bed.questionIds : [];
  const baseQuestions = questions.filter((q) => questionIds.includes(q.id));
  const basePrescriptions = baseQuestions.filter((q) => q.type !== 'multiple_choice');
  const mcqs = baseQuestions.filter((q) => q.type === 'multiple_choice');

  const bonusQuestion =
    bed.bonusQuestionId !== undefined
      ? questions.find((q) => q.id === bed.bonusQuestionId)
      : undefined;

  const hasAdverseEvolution = Boolean(bed.bonusQuestionId || bed.hasAdverseEvolution);

  // Base clinical stage scores
  const rawStageEntries = basePrescriptions.map((q) => {
    const entry = results?.[q.id] ?? results?.[String(q.id)];
    const score = getNumericScore(entry) ?? 0;
    return {
      q,
      entry,
      rawScore: score,
      triggered: evaluationTriggersDeterioration(entry),
    };
  });

  const baseClinicalAvgRaw =
    rawStageEntries.length > 0
      ? rawStageEntries.reduce((acc, item) => acc + item.rawScore, 0) / rawStageEntries.length
      : 0;

  const minBaseStageScoreRaw =
    rawStageEntries.length > 0
      ? Math.min(...rawStageEntries.map((item) => item.rawScore))
      : 0;

  // Bonus Q5 score (if present and evaluated)
  const bonusEntry = bonusQuestion
    ? results?.[bonusQuestion.id] ?? results?.[String(bonusQuestion.id)]
    : undefined;
  const q5ScoreRaw = bonusQuestion ? getNumericScore(bonusEntry) : null;

  // Apply Q5 partial mitigation model (never inflates bed above 8.5 when adverse occurred)
  let clinicalScoreRaw = baseClinicalAvgRaw;

  if (q5ScoreRaw !== null && rawStageEntries.length > 0) {
    if (q5ScoreRaw >= 7.0) {
      const recoveryFactor = 0.4 * (q5ScoreRaw / 10);
      const anyExplicitTrigger = rawStageEntries.some((item) => item.triggered);

      // Select stage(s) responsible for the deterioration; fallback to lowest-scoring base stage
      let lowestIdx = 0;
      for (let i = 1; i < rawStageEntries.length; i++) {
        if (rawStageEntries[i].rawScore < rawStageEntries[lowestIdx].rawScore) {
          lowestIdx = i;
        }
      }

      const mitigatedScores = rawStageEntries.map((item, idx) => {
        const isTarget = anyExplicitTrigger ? item.triggered : idx === lowestIdx;
        if (!isTarget) return item.rawScore;
        const lostPoints = Math.max(0, 10 - item.rawScore);
        return item.rawScore + lostPoints * recoveryFactor;
      });

      const mitigatedAvg =
        mitigatedScores.reduce((acc, val) => acc + val, 0) / mitigatedScores.length;
      clinicalScoreRaw = Math.min(8.5, mitigatedAvg);
    } else if (q5ScoreRaw < 5.0) {
      const penalty = ((5.0 - q5ScoreRaw) / 5.0) * 1.5;
      clinicalScoreRaw = Math.max(0, baseClinicalAvgRaw - penalty);
    } else {
      // Borderline rescue (5.0 <= q5Score < 7.0): zero mitigation, no extra penalty
      clinicalScoreRaw = baseClinicalAvgRaw;
    }
  }

  // Theoretical MCQ metrics
  const mcqTotalCount = mcqs.length;
  let mcqCorrectCount = 0;
  let mcqPointsSum = 0;
  for (const q of mcqs) {
    const entry = results?.[q.id] ?? results?.[String(q.id)];
    const score = getNumericScore(entry) ?? 0;
    mcqPointsSum += score;
    if (entry?.isCorrect === true || score >= 10) {
      mcqCorrectCount += 1;
    }
  }
  const mcqAvgRaw = mcqTotalCount > 0 ? mcqPointsSum / mcqTotalCount : 0;

  // Weighted 70/30 score
  let weightedScoreRaw: number;
  if (rawStageEntries.length > 0 && mcqTotalCount > 0) {
    weightedScoreRaw = 0.7 * clinicalScoreRaw + 0.3 * mcqAvgRaw;
  } else if (rawStageEntries.length > 0) {
    weightedScoreRaw = clinicalScoreRaw;
  } else {
    weightedScoreRaw = mcqAvgRaw;
  }

  const clinicalOutcome = determineClinicalBedOutcome({
    clinicalScore: clinicalScoreRaw,
    minBaseStageScore: minBaseStageScoreRaw,
    hasAdverseEvolution,
    q5Score: q5ScoreRaw,
  });

  return {
    bedNumber: bed.bedNumber,
    baseClinicalAvg: round1(baseClinicalAvgRaw),
    clinicalScore: round1(clinicalScoreRaw),
    mcqAvg: round1(mcqAvgRaw),
    mcqCorrectCount,
    mcqTotalCount,
    q5Score: q5ScoreRaw !== null ? round1(q5ScoreRaw) : null,
    hasAdverseEvolution,
    minBaseStageScore: round1(minBaseStageScoreRaw),
    weightedScore: round1(weightedScoreRaw),
    clinicalOutcome,
  };
}

/**
 * Computes shift-wide Plantão metrics using 70% clinical bedside prescriptions
 * (with Q5 partial mitigation) and 30% theoretical MCQs.
 */
export function computePlantaoShiftMetrics(
  questions: ScoringQuestionLike[],
  beds: ScoringBedLike[],
  results: Record<number | string, any>
): PlantaoShiftMetrics {
  const safeQuestions = Array.isArray(questions) ? questions : [];
  const safeBeds = Array.isArray(beds) ? beds : [];

  if (safeBeds.length > 0) {
    const bedMetrics = safeBeds.map((bed) =>
      computeBedClinicalMetrics(bed, safeQuestions, results)
    );

    const bedsWithPresc = bedMetrics.filter((m) =>
      safeQuestions.some(
        (q) =>
          (safeBeds.find((b) => b.bedNumber === m.bedNumber)?.questionIds || []).includes(q.id) &&
          q.type !== 'multiple_choice'
      )
    );
    const allMcqs = safeQuestions.filter((q) => q.type === 'multiple_choice');

    const clinicalAvgRaw =
      bedsWithPresc.length > 0
        ? bedsWithPresc.reduce((acc, m) => acc + m.clinicalScore, 0) / bedsWithPresc.length
        : 0;

    const mcqAvgRaw =
      allMcqs.length > 0
        ? allMcqs.reduce(
            (acc, q) => acc + (getNumericScore(results?.[q.id] ?? results?.[String(q.id)]) ?? 0),
            0
          ) / allMcqs.length
        : 0;

    let finalScoreRaw: number;
    if (bedsWithPresc.length > 0 && allMcqs.length > 0) {
      finalScoreRaw = 0.7 * clinicalAvgRaw + 0.3 * mcqAvgRaw;
    } else if (bedsWithPresc.length > 0) {
      finalScoreRaw = clinicalAvgRaw;
    } else {
      finalScoreRaw = mcqAvgRaw;
    }

    const stabilizedCount = bedMetrics.filter(
      (m) => !m.hasAdverseEvolution && m.clinicalOutcome.color === 'green'
    ).length;
    const adverseCount = bedMetrics.filter((m) => m.hasAdverseEvolution).length;
    const pendingAdjustmentsCount = bedMetrics.filter(
      (m) =>
        !m.hasAdverseEvolution &&
        (m.clinicalOutcome.color === 'yellow' || m.clinicalOutcome.color === 'orange')
    ).length;

    return {
      finalScore: round1(finalScoreRaw),
      clinicalAvg: round1(clinicalAvgRaw),
      mcqAvg: round1(mcqAvgRaw),
      bedMetrics,
      stabilizedCount,
      adverseCount,
      pendingAdjustmentsCount,
    };
  }

  // Fallback when beds metadata is absent
  const prescQs = safeQuestions.filter((q) => q.type !== 'multiple_choice');
  const mcqQs = safeQuestions.filter((q) => q.type === 'multiple_choice');

  const clinicalAvgRaw =
    prescQs.length > 0
      ? prescQs.reduce(
          (acc, q) => acc + (getNumericScore(results?.[q.id] ?? results?.[String(q.id)]) ?? 0),
          0
        ) / prescQs.length
      : 0;

  const mcqAvgRaw =
    mcqQs.length > 0
      ? mcqQs.reduce(
          (acc, q) => acc + (getNumericScore(results?.[q.id] ?? results?.[String(q.id)]) ?? 0),
          0
        ) / mcqQs.length
      : 0;

  let finalScoreRaw = 0;
  if (prescQs.length > 0 && mcqQs.length > 0) {
    finalScoreRaw = 0.7 * clinicalAvgRaw + 0.3 * mcqAvgRaw;
  } else if (prescQs.length > 0) {
    finalScoreRaw = clinicalAvgRaw;
  } else if (mcqQs.length > 0) {
    finalScoreRaw = mcqAvgRaw;
  }

  return {
    finalScore: round1(finalScoreRaw),
    clinicalAvg: round1(clinicalAvgRaw),
    mcqAvg: round1(mcqAvgRaw),
    bedMetrics: [],
    stabilizedCount: 0,
    adverseCount: 0,
    pendingAdjustmentsCount: 0,
  };
}
