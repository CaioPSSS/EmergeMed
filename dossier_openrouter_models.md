# Dossiê Técnico: Modelos, Sistemas e Precificação OpenRouter
## EmergeMed — Guia Estratégico de Seleção de IA (v4 — Dezembro/2026 · 20ª Edição USP)

---

## 1. Visão Geral da Arquitetura de IA

O **EmergeMed** opera como um simulador e copiloto de alta fidelidade para treinamento em Medicina de Emergência (UPAs 24h e SAMU), agora ancorado integralmente na **20ª Edição do *Medicina de Emergência: Abordagem Prática* (HC-FMUSP)** — 114 capítulos otimizados em Markdown *verbatim* no Supabase (`chapter_contents`), além dos 4 capítulos personalizados (`1001..1004`).

### Princípios de Engenharia de IA (v4):
1. **Autoridade Clínica Máxima (`openai/gpt-6.2-sol`, `reasoning: { effort: 'medium' }`):** Toda geração de casos/MCQs, avaliação rigorosa de prescrições/ventilador, evolução adversa Q5 e verificação de itens em disputa roda no `GPT-6.2 Sol` (com fallback em `openai/gpt-6.1-terra`).
2. **Síntese/Aula Dedicada (`deepseek/deepseek-v4.1-flash-1017`):** A passagem de plantão e aula de preceptoria final (~51k tokens com os capítulos de referência) roda no `DeepSeek V4.1 Flash 1017`, recebendo como verdade autoritativa as notas, `errorTags`, `improvements`, justificativas e verificações web já decididas pelo `GPT-6.2 Sol`.
3. **Voz e Extração Sem Latência (`xiaomi/mimo-v2.6-flash`):** Pós-processamento de ditado de voz (~1,8s, sem tokens de pensamento ocultos) e análise de capítulos personalizados (`DOCUMENT_EXTRACTION`).
4. **Zero Single-Point-of-Failure (`executeWithModelCascade`):** Failover transparente entre modelos por perfil e `buildModelSamplingConfig` ajustado às capacidades reais de cada família (`reasoning.effort` no GPT-6, sem `temperature` não suportada).
5. **Busca Web Apenas Sob Dúvida (`openrouter:web_search`):** Disputas genuínas de protocolo continuam isoladas em `disputedItems` e revisadas sob demanda por chamada síncrona com `openrouter:web_search`.

---

## 2. Catálogo Oficial de Modelos (Dezembro/2026)

| Modelo OpenRouter | Perfil no Sistema | Contexto | Sync (In/Out 1M) | Batch (In/Out 1M) | Papel Clínico |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **`openai/gpt-6.2-sol`** | `CLINICAL_CORE`, `CLINICAL_EVALUATION` | 1.05M | **$2.00 / $10.00** | **$1.00 / $5.00** | **Padrão-Ouro Clínico:** Avaliação rigorosa (ventilador, diluições UPA, pluralidade de protocolos, cruzamento com REMUME), casos complexos/atípicos e MCQs `advanced` nível Prova de Título. |
| **`openai/gpt-6.1-terra`** | Fallback Clínico Primário | 1.05M | **$1.00 / $5.00** | **$0.50 / $2.50** | Contingência de alto raciocínio clínico pela metade do custo do Sol. |
| **`deepseek/deepseek-v4.1-flash-1017`** | `CLINICAL_FEEDBACK` | 1.05M | **$0.045 / $0.25** | **$0.035 / $0.149** | **Síntese & Aula de Preceptoria:** Transforma o julgamento autoritativo do `GPT-6.2 Sol` + capítulos da 20ª edição em passagem de plantão didática com custo mínimo. |
| **`xiaomi/mimo-v2.6-flash`** | `PRESCRIPTION_FAST_FORMAT`, `DOCUMENT_EXTRACTION` | 1.05M | **$0.14 / $0.28** | — | Ultrarrápido (~1,8s), sem reasoning oculto; preserva 100% das doses ditadas por voz e estrutura capítulos avulsos. |

---

## 3. Roteador de Tarefas (`lib/ai/model-router.ts`)

- **`CLINICAL_CORE`:** `openai/gpt-6.2-sol` → `openai/gpt-6.1-terra` → `deepseek/deepseek-v4.1-flash-1017`
- **`CLINICAL_EVALUATION`:** `openai/gpt-6.2-sol` → `openai/gpt-6.1-terra` → `deepseek/deepseek-v4.1-flash-1017`
- **`CLINICAL_FEEDBACK`:** `deepseek/deepseek-v4.1-flash-1017` → `deepseek/deepseek-v4.1-flash` → `openai/gpt-6.2-sol`
- **`DOCUMENT_EXTRACTION`:** `xiaomi/mimo-v2.6-flash` → `deepseek/deepseek-v4.1-flash-1017` → `openai/gpt-6.2-sol`
- **`PRESCRIPTION_FAST_FORMAT`:** `xiaomi/mimo-v2.6-flash` → `deepseek/deepseek-v4.1-flash-1017` → `openai/gpt-6.2-sol`

---

## 4. Pipeline de Regeneração Completa Gradual (Plano Suave)

- **Modelo em Lote (`nightly_generation`):** `openai/gpt-6.2-sol:batch` (`$1.00` prompt / `$5.00` completion por 1M tokens) com `reasoning: { effort: 'medium' }`.
- **Modelo de Síntese (`plantao_correction` Fase 2):** `deepseek/deepseek-v4.1-flash-1017:batch` (`$0.035` / `$0.149` por 1M tokens).
- **Hard Caps Institucionais (somente `nightly_generation`):**
  - **Teto Diário:** **$0.15 USD / dia**
  - **Teto Mensal:** **$4.50 USD / mês** (distribuído suavemente ao longo dos 30 dias)
- **Isenção de Correções de Plantão:** Correções de leitos e sínteses (`plantao_correction`) **não consomem nem são bloqueadas** pelos tetos noturnos.
- **Substituição Zero-Downtime e Paginação Corrigida:**
  - `scripts/nightly-batch-pipeline.ts` pagina integralmente `bed_case_bank` e `question_bank` via `.range()`, eliminando o antigo loop do limite de 1.000 linhas do PostgREST.
  - Apenas itens gerados com **`source: 'gpt-6.2-sol-20ed'`** (MCQs) e **`generatorModel: 'openai/gpt-6.2-sol'` + `bookEdition: 20`** (leitos) contam para a saturação das cotas (`6 leitos / 20 MCQs`).
  - A cada novo item ingerido, **1 item legado da 19ª edição é removido atomicamente**, priorizando manter questões presentes no histórico de erros do aluno até a substituição total.
  - Em tempo de execução (`generate-plantao` e `mcq-queue-service`), itens regenerados `gpt-6.2-sol-20ed` têm prioridade absoluta sobre os legados.

---

## 5. Precificação Dinâmica & Calibração de `max_tokens`

- **`MODEL_BATCH_PRICING_PER_M`** em `lib/ai/openrouter-batch.ts` calcula o custo real por slug do modelo (`gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `deepseek-v4.1-flash-1017`, `deepseek-v4.1-flash`), evitando subfaturamento no ledger.
- **`max_tokens` calibrado (`6.000–12.000`)** nas rotas síncronas e Batch evita tanto truncamento (`finish_reason = 'length'`) quanto bloqueio excessivo de reserva antecipada (`HTTP 402`) na carteira OpenRouter.
