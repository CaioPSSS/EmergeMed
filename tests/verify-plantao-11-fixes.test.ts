/**
 * Forensic Verification Suite for Plantão #11 Dossier Fixes (Phases 1 to 4)
 * Usage: npx tsx tests/verify-plantao-11-fixes.test.ts
 */
import assert from 'node:assert';
import { parsePrescriptionDrugs, formatDrugFactsForPrompt } from '../lib/ai/drug-math-validator';
import {
  computeBedClinicalMetrics,
  computePlantaoShiftMetrics,
  determineClinicalBedOutcome,
} from '../lib/plantao/scoring';
import { persistCompletedTestTelemetry } from '../lib/plantao/finalize-telemetry';
import { buildPlantaoPreceptorPromptPayload } from '../lib/plantao/feedback-builder';
import { sanitizeDisputeVerifierEvaluation, PrescriptionEvaluation } from '../lib/ai/openrouter';
import { AI_TASK_PROFILES } from '../lib/ai/model-router';
import {
  FEEDBACK_BATCH_MODEL,
  FEEDBACK_BATCH_PROVIDER_PREFERENCES,
  createFeedbackBatchItem,
} from '../lib/ai/openrouter-batch';
import {
  REMUME_MEDICATIONS_UPA,
  OSID_SOLUTIONS_REFERENCE_UPA,
  SYSTEM_PROMPT_QUESTION_GENERATOR,
  SYSTEM_PROMPT_PLANTAO_GENERATOR,
  SYSTEM_PROMPT_PRESCRIPTION_EVALUATOR,
  SYSTEM_PROMPT_ADVERSE_EVOLUTION,
  SYSTEM_PROMPT_GENERAL_FEEDBACK,
  SYSTEM_PROMPT_PLANTAO_FEEDBACK,
  SYSTEM_PROMPT_DISPUTE_VERIFIER,
  SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR,
  SYSTEM_PROMPT_PRESCRIPTION_FORMATTER,
} from '../lib/ai/prompts';

let passed = 0;
let failed = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  ✅ ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  ❌ ${name}: ${err.message}`);
  }
}

async function run() {
  console.log('\n═══════════════════════════════════════════════════════════');
  console.log('   FORENSIC VERIFICATION — PLANTÃO #11 FIXES (PHASES 1–4)  ');
  console.log('═══════════════════════════════════════════════════════════\n');

  // --- ENG-03: Q26 Preamble Hijack ---
  await test('ENG-03 (Q26): Preâmbulo em prosa não sequestra linha real Noradrenalina SP 25 mL/h', () => {
    const rx = `Durante primeira alíquota, iniciar noradrenalina de imediato e titular conforme meta de PAM 60-70 mmHg. Adquirir acesso venoso central o quanto antes.

1. Noradrenalina SP, EV em acesso periférico inicialmente, em BIC a 25 ml/h, inicialmente titulando conforme meta de PAM 60-70 mmHg.`;
    const calcs = parsePrescriptionDrugs(rx, 75);
    assert.strictEqual(calcs.length, 1, `Esperado 1 cálculo, obteve ${calcs.length}`);
    const nora = calcs[0];
    assert.strictEqual(nora.calculable, true);
    assert.strictEqual(nora.flowRate_mlPerH, 25);
    assert.strictEqual(nora.totalVolumeMl, 250);
    assert.strictEqual(Number(nora.finalConcentration_mcgPerMl.toFixed(2)), 16.0);
    assert.strictEqual(nora.dosePerKgPerTimeUnit, 0.089);
    assert.strictEqual(nora.isWithinRange, true);
    assert.ok(nora.osidSolutionLabel?.includes('SP'), 'Deve reconhecer rótulo OSID SP');
    assert.ok(
      nora.warnings.every((w) => !w.includes('não especificada')),
      'Não deve emitir falso alerta de vazão/diluição ausente'
    );
  });

  // --- ENG-04: Q18 OSID 2x concentrada (64mcg/ml) ---
  await test('ENG-04 (Q18): Noradrenalina 2x concentrada (64mcg/ml) a 25 mL/h = 0.356 mcg/kg/min', () => {
    const rx = `3. Noradrenalina 2x concentrada (64mcg/ml), EV em acesso central, em BIC a 25 ml/h, contínuo.`;
    const calcs = parsePrescriptionDrugs(rx, 75);
    assert.strictEqual(calcs.length, 1);
    const nora = calcs[0];
    assert.strictEqual(nora.calculable, true);
    assert.strictEqual(nora.numberOfAmpoles, 4);
    assert.strictEqual(nora.totalVolumeMl, 250);
    assert.strictEqual(Number(nora.finalConcentration_mcgPerMl.toFixed(2)), 64.0);
    assert.strictEqual(nora.dosePerKgPerTimeUnit, 0.356);
    assert.strictEqual(nora.isWithinRange, true);
    assert.ok(nora.osidSolutionLabel?.toLowerCase().includes('2x concentrada'));
    assert.ok(nora.warnings.some((w) => w.includes('sem penalidade')));
  });

  // --- ENG-05: Q1/Q2 Polarizing Solution ---
  await test('ENG-05 (Q1/Q2): Solução polarizante (Insulina 10 UI + SG50% 100 mL no momento) não vira BIC CAD/EHH', () => {
    const rx = `Prescrição imediata:
1. Gluconato de cálcio 10% 20 ml, EV, no momento.
2. Insulina regular 10 UI, diluir em 100 ml de SG50%, EV, no momento e repetir ACM.
3. SG50% 100 ml, para diluir insulina regular 10 UI.`;
    const calcs = parsePrescriptionDrugs(rx, 72);
    assert.strictEqual(calcs.length, 0, `Esperado 0 bombas contínuas, obteve ${calcs.length}`);
  });

  // --- ENG-05: Q21 Hypothetical adrenaline ---
  await test('ENG-05 (Q21): Frase condicional "considerar adrenalina EV se em piora" não vira BIC', () => {
    const rx = `Se não houver resposta em 1 hora, iremos prosseguir com medidas para evitar hiperinsuflação dinâmica, como quetamina e fentanil, considerar VNI para evitar fadiga respiratória, e repetir medidas já realizadas de salbutamol, ipatrópio e magnésio e considerar adrenalina EV se em piora`;
    const calcs = parsePrescriptionDrugs(rx, 72);
    assert.strictEqual(calcs.length, 0, `Esperado 0 bombas contínuas, obteve ${calcs.length}`);
  });

  // --- Q10 Fenitoína ---
  await test('OSID Extensão (Q10): Fenitoína 1400 mg em 250 mL SF 0,9% a 500 mL/h = 46.67 mg/min', () => {
    const rx = `3. Fenitoína 250mg/5ml, diluir 28 ml em 222 ml SF0,9% (1400 mg), correr EV em BIC a 500 ml/h - Fenitoína ataque`;
    const calcs = parsePrescriptionDrugs(rx, 70);
    assert.strictEqual(calcs.length, 1);
    const f = calcs[0];
    assert.strictEqual(f.calculable, true);
    assert.strictEqual(f.totalVolumeMl, 250);
    assert.strictEqual(Number(f.finalConcentration_mcgPerMl.toFixed(2)), 5.6);
    assert.strictEqual(Number(f.dosePerTimeUnit?.toFixed(2)), 46.67);
    assert.strictEqual(f.isWithinRange, true);
  });

  // --- ENG-06: Stage Context + Firewall ---
  await test('ENG-06: formatDrugFactsForPrompt inclui stageContext e Regra de Invisibilidade', () => {
    const calcs = parsePrescriptionDrugs('1. Noradrenalina SP, EV em BIC a 25 ml/h', 75);
    calcs[0].stageContext = 'ETAPA 1 (Q26)';
    const formatted = formatDrugFactsForPrompt(calcs);
    assert.ok(formatted.includes('FATOS MATEMÁTICOS PRÉ-CALCULADOS'));
    assert.ok(formatted.includes('[ETAPA 1 (Q26)]'));
    assert.ok(formatted.includes('REGRA DE INVISIBILIDADE'));
    assert.ok(formatted.includes('NÃO aplique desconto de nota pela diluição'));
  });

  // --- ENG-02 & ENG-10: Scoring 70/30, Leito 02 & Q5 Partial Mitigation ---
  await test('ENG-02 (Leito 02 Dengue): MCQs zeradas não transformam paciente estabilizado em "Deterioração Grave / UTI"', () => {
    const bed = { bedNumber: 2, chapterId: 50, chapterTitle: 'Dengue', questionIds: [5, 6, 7, 8] };
    const qs = [
      { id: 5, type: 'prescription_immediate' },
      { id: 6, type: 'prescription_complete' },
      { id: 7, type: 'multiple_choice' },
      { id: 8, type: 'multiple_choice' },
    ];
    const results = {
      5: { score: 8.5, evaluation: { deteriorationRisk: { triggered: false } } },
      6: { score: 8.4, evaluation: { deteriorationRisk: { triggered: false } } },
      7: { score: 0, isCorrect: false },
      8: { score: 0, isCorrect: false },
    };
    const m = computeBedClinicalMetrics(bed, qs, results);
    assert.strictEqual(m.clinicalScore, 8.5);
    assert.strictEqual(m.mcqCorrectCount, 0);
    assert.strictEqual(m.mcqTotalCount, 2);
    assert.strictEqual(m.weightedScore, 5.9); // 0.7 * 8.45 + 0.3 * 0 = 5.915 -> 5.9
    assert.strictEqual(m.clinicalOutcome.color, 'green');
    assert.strictEqual(m.clinicalOutcome.label, 'Estabilizado / Regulação Segura');
  });

  await test('ENG-10 (Leito 05 Choque): Q5 bônus mitiga parcialmente a etapa gatilho e mantém outcome orange', () => {
    const bed = {
      bedNumber: 5,
      chapterId: 1001,
      chapterTitle: 'Choque',
      questionIds: [17, 18, 19, 20],
      bonusQuestionId: 26,
      hasAdverseEvolution: true,
    };
    const qs = [
      { id: 17, type: 'prescription_immediate' },
      { id: 18, type: 'prescription_complete' },
      { id: 19, type: 'multiple_choice' },
      { id: 20, type: 'multiple_choice' },
      { id: 26, type: 'prescription_immediate' },
    ];
    const results = {
      17: { score: 6.0, evaluation: { deteriorationRisk: { triggered: true } } },
      18: { score: 7.4, evaluation: { deteriorationRisk: { triggered: false } } },
      19: { score: 10, isCorrect: true },
      20: { score: 10, isCorrect: true },
      26: { score: 8.5, evaluation: { deteriorationRisk: { triggered: false } } },
    };
    const m = computeBedClinicalMetrics(bed, qs, results);
    // base avg = 6.7; recovery = 0.4 * 0.85 * (10 - 6) = 1.36 -> Q17 mitigated = 7.36 -> avg = 7.38 -> 7.4
    assert.strictEqual(m.baseClinicalAvg, 6.7);
    assert.strictEqual(m.clinicalScore, 7.4);
    assert.ok(m.clinicalScore <= 8.5, 'Teto de 8.5 respeitado quando houve complicação');
    assert.strictEqual(m.clinicalOutcome.color, 'orange');
    assert.strictEqual(m.clinicalOutcome.label, 'Intercorrência Revertida');
    // 0.7 * 7.38 + 0.3 * 10 = 8.166 -> 8.2
    assert.strictEqual(m.weightedScore, 8.2);
  });

  await test('ENG-10 (Falha no Resgate Q5 < 5.0): aplica penalidade adicional e marca red', () => {
    const bed = { bedNumber: 1, questionIds: [1, 2], bonusQuestionId: 9, hasAdverseEvolution: true };
    const qs = [
      { id: 1, type: 'prescription_immediate' },
      { id: 2, type: 'prescription_complete' },
      { id: 9, type: 'prescription_immediate' },
    ];
    const results = {
      1: { score: 6.0, evaluation: { deteriorationRisk: { triggered: true } } },
      2: { score: 7.0, evaluation: { deteriorationRisk: { triggered: false } } },
      9: { score: 3.0, evaluation: { deteriorationRisk: { triggered: true } } },
    };
    const m = computeBedClinicalMetrics(bed, qs, results);
    assert.ok(m.clinicalScore < m.baseClinicalAvg, 'Falha no resgate deve reduzir nota clínica');
    assert.strictEqual(m.clinicalOutcome.color, 'red');
  });

  await test('Outcome: Sem Q5 com nota clínica >= 8.0 usa label hospitalar correto (não "Alta Hospitalar")', () => {
    const o = determineClinicalBedOutcome({
      clinicalScore: 8.5,
      minBaseStageScore: 8.0,
      hasAdverseEvolution: false,
      q5Score: null,
    });
    assert.strictEqual(o.color, 'green');
    assert.ok(!o.label.toLowerCase().includes('alta hospitalar'));
  });

  // --- ENG-07: DisputeVerifier Sanitizer ---
  await test('ENG-07 (Q14): sanitizeDisputeVerifierEvaluation remove URLs inline/?utm_source e restaura DESFECHO', () => {
    const prelim: PrescriptionEvaluation = {
      score: 5.5,
      verdict: 'Requer Ajustes',
      strengths: ['Boa indicação de TRE'],
      improvements: ['Substituir hidrocortisona'],
      detailedFeedback: '🟡 DESFECHO: Deterioração Fisiológica Reversível (exigiu medidas extras de resgate)\n\nAnálise inicial.',
      idealPrescription: 'TRE PSV 6/PEEP 5',
      deteriorationRisk: { triggered: false },
    };
    const revised: PrescriptionEvaluation = {
      score: 5.4,
      verdict: 'Requer Ajustes',
      strengths: ['Considerou cuff-leak.'],
      improvements: [
        'Prescrever TRE por 30–60 min. ([academic.oup.com](https://academic.oup.com/ajrccm/article/195/1/115/8498923?utm_source=openai))',
      ],
      detailedFeedback:
        'O paciente está estável sob VM. ([academic.oup.com](https://academic.oup.com/ajrccm/article/195/1/120/8498933?utm_source=openai))',
      idealPrescription:
        '1. Realizar TRE em PSV 6. ([academic.oup.com](https://academic.oup.com/ajrccm/article/195/1/115/8498923?utm_source=openai))',
      deteriorationRisk: { triggered: false },
      verification: {
        items: [
          {
            item: 'Hidrocortisona 20 mg 4/4h',
            status: 'erro_confirmado',
            rationale: 'Potência 5x inferior à metilprednisolona. ([goldcopd.org](https://goldcopd.org/report?utm_source=openai))',
            sources: ['https://academic.oup.com/ajrccm/article/195/1/120/8498933?utm_source=openai'],
          },
        ],
      },
    };
    const out = sanitizeDisputeVerifierEvaluation(revised, prelim);
    assert.ok(out.detailedFeedback.startsWith('🟡 DESFECHO:'), 'Deve restaurar cabeçalho DESFECHO');
    assert.ok(!out.improvements[0].includes('utm_source'), 'Não pode sobrar utm_source em improvements');
    assert.ok(!out.improvements[0].includes('academic.oup.com'), 'Não pode sobrar link markdown em improvements');
    assert.ok(!out.idealPrescription.includes('academic.oup.com'), 'Não pode sobrar link markdown em idealPrescription');
    assert.ok(!out.detailedFeedback.includes('academic.oup.com'), 'Não pode sobrar link markdown em detailedFeedback');
    assert.ok(
      out.verification!.items[0].sources!.every((u) => !u.includes('utm_source')),
      'URLs em verification.items[].sources devem estar limpas'
    );
  });

  // --- ENG-08 & Model Upgrade: Preceptor Chefe v2 in GPT-6.2 Sol ---
  await test('Preceptor Chefe v2: CLINICAL_FEEDBACK e Batch usam openai/gpt-6.2-sol sem provider restriction DeepSeek', () => {
    assert.strictEqual(AI_TASK_PROFILES.CLINICAL_FEEDBACK[0], 'openai/gpt-6.2-sol');
    assert.strictEqual(FEEDBACK_BATCH_MODEL, 'openai/gpt-6.2-sol:batch');
    assert.strictEqual(FEEDBACK_BATCH_PROVIDER_PREFERENCES, undefined);
    const item = createFeedbackBatchItem({
      testId: 'test-uuid-1234',
      overallScore: 7.8,
      systemPrompt: SYSTEM_PROMPT_PLANTAO_FEEDBACK,
      userPrompt: 'Prompt teste',
    });
    assert.strictEqual(item.body.model, 'openai/gpt-6.2-sol:batch');
    assert.strictEqual(item.body.temperature, undefined, 'GPT-6 não deve receber temperature');
    assert.deepStrictEqual(item.body.reasoning, { effort: 'medium' });
  });

  await test('ENG-08: buildPlantaoPreceptorPromptPayload agrupa por leitos reais e preserva errorTags/improvements', () => {
    const questions = [
      { id: 1, type: 'prescription_immediate', chapterId: 81, chapterTitle: 'Hipercalemia', vignette: 'K 7.5', patientWeight: 72 },
      { id: 2, type: 'prescription_complete', chapterId: 81, chapterTitle: 'Hipercalemia', vignette: 'K 6.8', patientWeight: 72 },
      { id: 3, type: 'multiple_choice', chapterId: 81, vignette: 'Hemólise', options: ['A', 'B', 'C'], correctOption: 2, explanation: 'Cardioproteção primeiro.' },
      { id: 4, type: 'prescription_immediate', chapterId: 81, chapterTitle: 'COMPLICAÇÃO', vignette: 'HGT 38', patientWeight: 72 },
      { id: 5, type: 'prescription_immediate', chapterId: 50, chapterTitle: 'Dengue', vignette: 'Grupo C', patientWeight: 70 },
      { id: 6, type: 'multiple_choice', chapterId: 50, vignette: 'Choque + Hct 33%', options: ['CH', 'Plaquetas'], correctOption: 0, explanation: 'Concentrado de hemácias.' },
    ];
    const beds = [
      { bedNumber: 1, chapterId: 81, chapterTitle: 'Hipercalemia', questionIds: [1, 2, 3], bonusQuestionId: 4, hasAdverseEvolution: true },
      { bedNumber: 2, chapterId: 50, chapterTitle: 'Dengue', questionIds: [5, 6] },
    ];
    const evaluations = {
      1: { score: 7.8, userPrescription: 'Calcio 20ml', evaluation: { verdict: 'Adequado', improvements: ['HGT 6h'], errorTags: [{ competency: 'farmacologia', severity: 'moderado', description: 'Vigilância glicêmica curta' }] } },
      2: { score: 6.8, userPrescription: 'Insulina 10 UI + SC', evaluation: { verdict: 'Requer Ajustes', improvements: ['Remover SC automática'], deteriorationRisk: { triggered: true } } },
      3: { score: 10, isCorrect: true, userAnswer: 2 },
      4: { score: 8.5, userPrescription: 'Glicose 50% 60 ml', evaluation: { verdict: 'Adequado' } },
      5: { score: 8.5, userPrescription: 'SRL 700ml', evaluation: { verdict: 'Adequado' } },
      6: { score: 0, isCorrect: false, userAnswer: 1 },
    };
    const built = buildPlantaoPreceptorPromptPayload({
      testRecord: { plantao_data: { beds }, answers: { 3: 2, 6: 1 } },
      questions,
      evaluations,
    });
    assert.strictEqual(built.bedsCount, 2);
    assert.ok(built.userPrompt.includes('2 pacientes/leitos reais'));
    assert.ok(built.userPrompt.includes('=== LEITO 01'));
    assert.ok(built.userPrompt.includes('=== LEITO 02'));
    assert.ok(built.userPrompt.includes('Vigilância glicêmica curta'), 'ErrorTags preservadas');
    assert.ok(built.userPrompt.includes('Remover SC automática'), 'Improvements preservados');
    assert.ok(built.userPrompt.includes('Evolução Adversa (Intercorrência no Plantão — Resgate Q5 Bônus)'));
    assert.ok(built.userPrompt.includes('Concentrado de hemácias.'), 'Explicação de MCQ errada incluída');
    assert.ok(built.userPrompt.includes('Desfecho Clínico do Leito: Estabilizado / Regulação Segura'));
  });

  // --- ENG-01: Unified Telemetry Persistence ---
  await test('ENG-01: persistCompletedTestTelemetry grava FSRS, user_question_history, question_bank e error_pattern_tags', async () => {
    const ops: Record<string, any[]> = {
      chapter_review_stats: [],
      user_question_history: [],
      question_bank: [],
      error_pattern_tags: [],
    };
    const mockSupabase: any = {
      from: (table: string) => ({
        select: () => ({
          eq: () => ({
            eq: () => ({
              maybeSingle: async () => ({ data: null, error: null }),
            }),
            maybeSingle: async () =>
              table === 'question_bank'
                ? { data: { times_shown: 2, times_correct: 1, times_incorrect: 1 }, error: null }
                : { data: null, error: null },
          }),
        }),
        upsert: async (row: any) => {
          ops[table] = ops[table] || [];
          ops[table].push(row);
          return { error: null };
        },
        update: (row: any) => ({
          eq: async () => {
            ops[table] = ops[table] || [];
            ops[table].push(row);
            return { error: null };
          },
        }),
        insert: async (rows: any) => {
          ops[table] = ops[table] || [];
          ops[table].push(...(Array.isArray(rows) ? rows : [rows]));
          return { error: null };
        },
      }),
    };

    const res = await persistCompletedTestTelemetry({
      supabase: mockSupabase,
      userId: 'user-test',
      testId: 'test-plantao-11',
      isPlantao: true,
      finalScore: 7.5,
      questions: [
        {
          id: 1,
          type: 'prescription_immediate',
          chapterId: 81,
          vignette: 'Hipercalemia',
        },
        {
          id: 2,
          type: 'multiple_choice',
          chapterId: 81,
          bankQuestionId: 'uuid-mcq-4',
          vignette: 'Baixo peso 46 kg',
        },
      ],
      evaluations: {
        1: {
          score: 6.8,
          evaluation: {
            errorTags: [{ competency: 'farmacologia', severity: 'moderado', description: 'HGT 6/6h' }],
          },
        },
        2: { score: 0, isCorrect: false },
      },
      beds: [{ bedNumber: 1, chapterId: 81, questionIds: [1, 2] }],
      alreadyPersistedTelemetry: false,
    });

    assert.strictEqual(res.fsrsUpdatedCount, 1);
    assert.strictEqual(res.mcqHistoryPersistedCount, 1);
    assert.strictEqual(res.errorTagsPersistedCount, 2); // 1 prescription tag + 1 wrong MCQ tag
    assert.strictEqual(ops.user_question_history.length, 1);
    assert.strictEqual(ops.question_bank.length, 1);
    assert.strictEqual(ops.error_pattern_tags.length, 2);
  });

  // --- Prompts Assertions ---
  await test('Prompts: Regras OSID, REMUME, DESFECHO, anti-UTM e 5 seções do Preceptor Chefe presentes', () => {
    assert.ok(SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR.includes('ZERO DESCONTO DE NOTA'));
    assert.ok(SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR.includes('FIREWALL DE BASTIDORES'));
    assert.ok(SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR.includes('REMUME UPA'));
    assert.ok(SYSTEM_PROMPT_DISPUTE_VERIFIER.includes('PROIBIÇÃO DE LINKS INLINE'));
    assert.ok(SYSTEM_PROMPT_DISPUTE_VERIFIER.includes('DESFECHO'));
    assert.ok(SYSTEM_PROMPT_PLANTAO_FEEDBACK.includes('Diagnóstico de Padrões Cognitivos'));
    assert.ok(SYSTEM_PROMPT_PLANTAO_FEEDBACK.includes('Remediação Fisiopatológica das Lacunas Teóricas'));
  });

  await test('Prompts Blindagem Integral: REMUME+OSID injetados nos 3 avaliadores, sem Diazepam em flush nem NaCl 50%', () => {
    // 1. REMUME synchronized with OSID table
    assert.ok(REMUME_MEDICATIONS_UPA.includes('Dexmedetomidina'));
    assert.ok(REMUME_MEDICATIONS_UPA.includes('0,150mg/mL'));
    assert.ok(REMUME_MEDICATIONS_UPA.includes('Cisatracúrio'));
    assert.ok(OSID_SOLUTIONS_REFERENCE_UPA.includes('64 mcg/mL'));

    // 2. All 3 clinical evaluators receive BOTH REMUME and OSID tables
    for (const [name, promptText] of [
      ['PRESCRIPTION_EVALUATOR', SYSTEM_PROMPT_PRESCRIPTION_EVALUATOR],
      ['BED_SEQUENCE_EVALUATOR', SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR],
      ['DISPUTE_VERIFIER', SYSTEM_PROMPT_DISPUTE_VERIFIER],
    ] as const) {
      assert.ok(promptText.includes('LISTA DE MEDICAMENTOS E APRESENTAÇÕES DISPONÍVEIS'), `${name} deve conter REMUME`);
      assert.ok(promptText.includes('TABELA INSTITUCIONAL DE SOLUÇÕES PADRONIZADAS (OSID'), `${name} deve conter OSID`);
      assert.ok(promptText.includes('DESFECHO:'), `${name} deve exigir linha inicial DESFECHO:`);
    }

    // 3. No pharmacological bugs or diagnostic spoilers in generator / formatter few-shots
    assert.ok(!SYSTEM_PROMPT_QUESTION_GENERATOR.includes('Diazepam 10mg IV em flush'), 'Diazepam jamais em flush');
    assert.ok(!SYSTEM_PROMPT_QUESTION_GENERATOR.includes('Diazepam 10mg (2mL) IV em flush'), 'Diazepam jamais em flush');
    assert.ok(!SYSTEM_PROMPT_QUESTION_GENERATOR.includes('Diagnóstico: Sepse de foco urinário'), 'Sem spoiler diagnóstico na vinheta');
    assert.ok(!SYSTEM_PROMPT_PRESCRIPTION_FORMATTER.includes('NaCl 50%'), 'Sem NaCl 50% inexistente');
    assert.ok(SYSTEM_PROMPT_PRESCRIPTION_FORMATTER.includes('Noradrenalina SP'), 'Dicionário STT inclui Noradrenalina SP');

    // 4. Stage 2 pre-generated vignette coherence & Adverse Q5 strict prescription_immediate
    assert.ok(SYSTEM_PROMPT_BED_SEQUENCE_EVALUATOR.includes('PREVALÊNCIA DOS DADOS DOCUMENTADOS NA VINHETA DA ETAPA 2'));
    assert.ok(SYSTEM_PROMPT_ADVERSE_EVOLUTION.includes('SEMPRE do tipo "prescription_immediate"'));
    assert.ok(SYSTEM_PROMPT_ADVERSE_EVOLUTION.includes('"patientWeight"'));
    assert.ok(SYSTEM_PROMPT_GENERAL_FEEDBACK.includes('PROIBIDO usar'));
    assert.ok(SYSTEM_PROMPT_PLANTAO_GENERATOR.includes('CEGAMENTO DIAGNÓSTICO (ANTI-SPOILER)'));
  });

  console.log('\n═══════════════════════════════════════════════════════════');
  console.log(`TOTAL: ${passed + failed} | PASSED: ${passed} | FAILED: ${failed}`);
  console.log('═══════════════════════════════════════════════════════════\n');
  if (failed > 0) process.exit(1);
}

run().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
