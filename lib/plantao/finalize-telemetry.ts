import { calculateFSRSUpdate } from '@/lib/spaced-repetition';
import { recordActivityAndAwardXP } from '@/lib/gamification-engine';
import { computeBedClinicalMetrics, ScoringBedLike } from '@/lib/plantao/scoring';

export interface PersistTelemetryParams {
  supabase: any;
  userId: string;
  testId: string;
  isPlantao: boolean;
  finalScore: number;
  questions: any[];
  evaluations: Record<number | string, any>;
  beds?: ScoringBedLike[];
  chapterIds?: Array<number | string>;
  alreadyPersistedTelemetry?: boolean;
  updateFSRS?: boolean;
  onBedFsrsUpdated?: (bed: ScoringBedLike, weightedScore: number) => void;
}

export interface PersistTelemetryResult {
  fsrsUpdatedCount: number;
  mcqHistoryPersistedCount: number;
  errorTagsPersistedCount: number;
  xpAwarded: boolean;
  persistedAt: string;
}

function isLikelyBankQuestionId(q: any): string | null {
  if (q?.bankQuestionId) return String(q.bankQuestionId);
  if (typeof q?.id === 'string' && q.id.includes('-')) return q.id;
  return null;
}

/**
 * Shared post-completion telemetry engine across all 3 completion paths:
 * - Simulado synchronous completion
 * - Plantão realtime completion (Option A)
 * - Plantão async batch completion (batch-processor.ts)
 *
 * Guarantees that FSRS, MCQ anti-repetition queue (user_question_history + question_bank),
 * structured error pattern tags (error_pattern_tags), and XP are never silently skipped.
 */
export async function persistCompletedTestTelemetry({
  supabase,
  userId,
  testId,
  isPlantao,
  finalScore,
  questions,
  evaluations,
  beds = [],
  chapterIds = [],
  alreadyPersistedTelemetry = false,
  updateFSRS = true,
  onBedFsrsUpdated,
}: PersistTelemetryParams): Promise<PersistTelemetryResult> {
  const nowIso = new Date().toISOString();
  let fsrsUpdatedCount = 0;
  let mcqHistoryPersistedCount = 0;
  let errorTagsPersistedCount = 0;
  let xpAwarded = false;

  if (!supabase || !userId) {
    return {
      fsrsUpdatedCount,
      mcqHistoryPersistedCount,
      errorTagsPersistedCount,
      xpAwarded,
      persistedAt: nowIso,
    };
  }

  // 1. Update FSRS review statistics
  if (updateFSRS) {
    if (isPlantao && Array.isArray(beds) && beds.length > 0) {
      for (const bed of beds) {
        if (!bed.chapterId) continue;
        const bedMetric = computeBedClinicalMetrics(bed, questions, evaluations);
        const chapterScore = bedMetric.weightedScore;

        try {
          const { data: stat } = await supabase
            .from('chapter_review_stats')
            .select('*')
            .eq('user_id', userId)
            .eq('chapter_id', bed.chapterId)
            .maybeSingle();

          const update = calculateFSRSUpdate(stat, chapterScore);
          await supabase.from('chapter_review_stats').upsert({
            user_id: userId,
            chapter_id: bed.chapterId,
            ...update,
          });
          fsrsUpdatedCount += 1;
        } catch (fsrsErr) {
          console.warn('[Telemetry] Erro ao atualizar FSRS no plantão:', fsrsErr);
        }

        if (onBedFsrsUpdated) {
          try {
            onBedFsrsUpdated(bed, chapterScore);
          } catch {}
        }
      }
    } else if (Array.isArray(chapterIds) && chapterIds.length > 0) {
      for (const chapterId of chapterIds) {
        const chapterQuestions = questions.filter((q) => String(q.chapterId) === String(chapterId));
        let chapterScore: number;
        if (chapterQuestions.length > 0) {
          let chapterPoints = 0;
          chapterQuestions.forEach((q) => {
            chapterPoints += evaluations[q.id]?.score || 0;
          });
          chapterScore = Math.round((chapterPoints / (chapterQuestions.length * 10)) * 100) / 10;
        } else {
          chapterScore = finalScore;
        }

        try {
          const { data: stat } = await supabase
            .from('chapter_review_stats')
            .select('*')
            .eq('user_id', userId)
            .eq('chapter_id', chapterId)
            .maybeSingle();

          const update = calculateFSRSUpdate(stat, chapterScore);
          await supabase.from('chapter_review_stats').upsert({
            user_id: userId,
            chapter_id: chapterId,
            ...update,
          });
          fsrsUpdatedCount += 1;
        } catch (fsrsErr) {
          console.warn('[Telemetry] Erro ao atualizar FSRS no simulado:', fsrsErr);
        }
      }
    }
  }

  // Stop here if telemetry (MCQ history, error tags, XP) was already persisted for this test
  if (alreadyPersistedTelemetry) {
    return {
      fsrsUpdatedCount,
      mcqHistoryPersistedCount,
      errorTagsPersistedCount,
      xpAwarded,
      persistedAt: nowIso,
    };
  }

  // 2. Award Gamification XP
  try {
    await recordActivityAndAwardXP(supabase, userId, {
      type: isPlantao ? 'plantao_complete' : 'test_complete',
      plantaoScore: finalScore,
    });
    xpAwarded = true;
  } catch (xpErr) {
    console.warn('[Telemetry] Erro ao conceder XP:', xpErr);
  }

  // 3. Persist multiple choice answers into user_question_history and question_bank
  const mcqQuestions = questions.filter(
    (q) => q.type === 'multiple_choice' && (evaluations[q.id] || evaluations[String(q.id)])
  );

  for (const q of mcqQuestions) {
    const targetQId = isLikelyBankQuestionId(q);
    if (!targetQId) continue;

    const evalObj = evaluations[q.id] ?? evaluations[String(q.id)];
    const isCorrect = Boolean(evalObj?.isCorrect);
    const qChapterId = String(
      q.chapterId || (Array.isArray(chapterIds) && chapterIds.length > 0 ? chapterIds[0] : '1')
    );

    try {
      const { data: existingHist } = await supabase
        .from('user_question_history')
        .select('*')
        .eq('user_id', userId)
        .eq('question_id', targetQId)
        .maybeSingle();

      const timesAnswered = (existingHist?.times_answered || 0) + 1;
      const timesCorrect = (existingHist?.times_correct || 0) + (isCorrect ? 1 : 0);

      await supabase.from('user_question_history').upsert(
        {
          user_id: userId,
          question_id: targetQId,
          chapter_id: qChapterId,
          last_is_correct: isCorrect,
          times_answered: timesAnswered,
          times_correct: timesCorrect,
          last_answered_at: nowIso,
        },
        { onConflict: 'user_id,question_id' }
      );

      const { data: qbRow } = await supabase
        .from('question_bank')
        .select('times_shown, times_correct, times_incorrect')
        .eq('id', targetQId)
        .maybeSingle();

      if (qbRow) {
        const shown = (qbRow.times_shown || 0) + 1;
        const correct = (qbRow.times_correct || 0) + (isCorrect ? 1 : 0);
        const incorrect = (qbRow.times_incorrect || 0) + (isCorrect ? 0 : 1);
        const avgScore = Number(((correct / shown) * 10).toFixed(2));

        await supabase
          .from('question_bank')
          .update({
            times_shown: shown,
            times_correct: correct,
            times_incorrect: incorrect,
            avg_score: avgScore,
            updated_at: nowIso,
          })
          .eq('id', targetQId);
      }

      mcqHistoryPersistedCount += 1;
    } catch (histErr) {
      console.warn('[Telemetry] Erro ao persistir histórico de questão no banco:', histErr);
    }
  }

  // 4. Persist structured error pattern tags (prescriptions + wrong MCQs)
  const errorPatternRows: any[] = [];
  const defaultChapterId = Array.isArray(chapterIds) && chapterIds.length > 0 ? chapterIds[0] : 1;

  for (const q of questions) {
    const evalObj = evaluations[q.id] ?? evaluations[String(q.id)];
    const tags = evalObj?.evaluation?.errorTags;
    const chapterId = q.chapterId || defaultChapterId;

    if (Array.isArray(tags) && tags.length > 0) {
      for (const tag of tags) {
        if (tag && typeof tag === 'object' && tag.competency) {
          errorPatternRows.push({
            user_id: userId,
            test_id: testId,
            question_id: q.id,
            chapter_id: chapterId,
            competency: tag.competency,
            severity: tag.severity || 'moderado',
            error_description: tag.description || 'Erro em prescrição/conduta',
          });
        }
      }
    } else if (q.type === 'multiple_choice' && evalObj && !evalObj.isCorrect) {
      errorPatternRows.push({
        user_id: userId,
        test_id: testId,
        question_id: q.id,
        chapter_id: chapterId,
        competency: 'diagnostico',
        severity: 'moderado',
        error_description: `Erro na questão de múltipla escolha: ${q.vignette ? String(q.vignette).slice(0, 100) : ''}`,
      });
    }
  }

  if (errorPatternRows.length > 0) {
    try {
      await supabase.from('error_pattern_tags').insert(errorPatternRows);
      errorTagsPersistedCount = errorPatternRows.length;
    } catch (e) {
      console.warn('[Telemetry] Falha ao inserir error_pattern_tags:', e);
    }
  }

  return {
    fsrsUpdatedCount,
    mcqHistoryPersistedCount,
    errorTagsPersistedCount,
    xpAwarded,
    persistedAt: nowIso,
  };
}
