import { NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { generateGeneralFeedbackWithAI } from '@/lib/ai/openrouter';
import { buildPlantaoPreceptorPromptPayload } from '@/lib/plantao/feedback-builder';

export async function POST(request: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
    } = await supabase.auth.getUser();

    if (!user) {
      return NextResponse.json({ error: 'Não autorizado' }, { status: 401 });
    }

    const { testId, overallScore, evaluationsSummary } = (await request.json()) as {
      testId: string;
      overallScore: number;
      evaluationsSummary: {
        questionId?: number;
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
    };

    if (!testId) {
      return NextResponse.json({ error: 'ID do teste ausente.' }, { status: 400 });
    }

    // 1. Fetch user AI settings
    const { data: settings } = await supabase
      .from('user_settings')
      .select('*')
      .eq('user_id', user.id)
      .single();

    const apiKey = settings?.openrouter_api_key || process.env.OPENROUTER_API_KEY;
    // Route to CLINICAL_FEEDBACK profile: openai/gpt-6.2-sol (Preceptor Chefe v2 agrupado por leitos)
    const feedbackModel = settings?.prescription_model || 'openai/gpt-6.2-sol';
    const fallbackModel = settings?.fallback_model || 'openai/gpt-6.1-terra';

    // 2. Fetch full test record for chapter texts, questions, answers, beds and authoritative results
    const { data: testRecord, error: testFetchErr } = await supabase
      .from('tests')
      .select('results, chapter_ids, mode, questions, answers, plantao_data, score, total_questions')
      .eq('id', testId)
      .eq('user_id', user.id)
      .single();

    if (testFetchErr || !testRecord) {
      return NextResponse.json({ error: 'Avaliação não encontrada.' }, { status: 404 });
    }

    const chapterTexts: Record<number, string> = {};
    if (testRecord?.chapter_ids && testRecord.chapter_ids.length > 0) {
      const { data: contents } = await supabase
        .from('chapter_contents')
        .select('chapter_id, content')
        .in('chapter_id', testRecord.chapter_ids);

      if (contents) {
        contents.forEach((c) => {
          chapterTexts[c.chapter_id] = c.content;
        });
      }
    }

    const hasBookContext = Object.keys(chapterTexts).length > 0;

    // Enrich summary items with GPT-6.2 Sol authoritative verdicts/errorTags/detailedFeedback stored in testRecord.results
    const storedResults: Record<string, any> = testRecord?.results || {};
    const enrichedSummary = (evaluationsSummary || []).map((item, idx) => {
      const qIdKey = item.questionId !== undefined ? String(item.questionId) : String(idx + 1);
      const res = storedResults[qIdKey];
      const ev = res?.evaluation || {};
      const verifStr =
        Array.isArray(ev.verification?.items) && ev.verification.items.length > 0
          ? ev.verification.items
              .map((v: any) => `${v.item}: ${v.status}${v.rationale ? ` (${v.rationale})` : ''}`)
              .join('; ')
          : undefined;
      return {
        ...item,
        improvements: item.improvements || (Array.isArray(ev.improvements) ? ev.improvements : undefined),
        detailedFeedback: item.detailedFeedback || ev.detailedFeedback || undefined,
        errorTags: item.errorTags || (Array.isArray(ev.errorTags) ? ev.errorTags : undefined),
        verificationSummary: item.verificationSummary || verifStr,
      };
    });

    // Build authoritative bed-grouped prompt for Plantão mode
    const isPlantaoMode = testRecord?.mode === 'plantao';
    const prebuiltPlantao =
      isPlantaoMode && Array.isArray(testRecord?.questions) && testRecord.questions.length > 0
        ? buildPlantaoPreceptorPromptPayload({
            testRecord,
            questions: testRecord.questions,
            evaluations: storedResults,
            overallScore,
            chapterTexts,
          })
        : null;

    // 3. Generate general feedback markdown via AI with full chapter texts and mode context
    // Apenas usar busca web se for estritamente necessário (ausência do texto do livro)
    const generalFeedback = await generateGeneralFeedbackWithAI({
      apiKey,
      model: feedbackModel,
      fallbackModel,
      overallScore: prebuiltPlantao ? prebuiltPlantao.effectiveScore : overallScore,
      totalQuestions: prebuiltPlantao ? prebuiltPlantao.questionsCount : enrichedSummary.length,
      evaluationsSummary: enrichedSummary,
      chapterTexts,
      mode: (testRecord?.mode as 'simulado' | 'plantao') || 'simulado',
      enableWebSearch: !hasBookContext,
      prebuiltUserPrompt: prebuiltPlantao?.userPrompt,
    });

    const updatedResults = {
      ...(testRecord?.results || {}),
      generalFeedback,
    };

    await supabase
      .from('tests')
      .update({ results: updatedResults })
      .eq('id', testId)
      .eq('user_id', user.id);

    return NextResponse.json({ generalFeedback });
  } catch (error: any) {
    console.error('Error generating general feedback:', error);
    return NextResponse.json(
      { error: error.message || 'Erro ao gerar feedback geral.' },
      { status: 500 }
    );
  }
}
