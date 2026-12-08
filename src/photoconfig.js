'use strict';
/**
 * Configuração da produção fotográfica (limites, concorrência, orçamento, prazos), guardada no banco
 * (photo_engine_settings) e editável pelo painel ou pela API. Valores ausentes usam o padrão abaixo.
 * 2.1: nada aqui é cota de fornecedor. Cotas, pausas por falha, intervalo e concorrência de GERAÇÃO ficam na política de
 * cada fornecedor/conta (src/photopolicy.js). Aqui só ficam proteções de infraestrutura do próprio Chef, todas opcionais.
 */
const db = require('./db');

const DEFAULTS = {
  limite_global: 0, // teto de INFRAESTRUTURA (todas as integrações somadas) na janela; 0 = desligado. Não é cota de fornecedor
  janela_horas: 6,
  concorrencia: 10, // trabalhos ativos ao mesmo tempo (reservados, autorizados, gerando, aguardando avaliação, publicando)
  intervalo_minimo_segundos: 0, // entre duas autorizações de QUALQUER integração (proteção de infraestrutura; 0 = desligado)
  max_tentativas: 4, // gerações por receita antes de "failed" (proteção contra laço; não conta gerações liberadas)
  orcamento_diario_centavos: 0, // 0 = sem orçamento (só faz sentido com fornecedores pagos)
  orcamento_mensal_centavos: 0,
  limite_por_conta: 0, // autorizações por conta na janela (0 = sem limite próprio)
  reserva_minutos: 15, // reserva SEM autorização (obter_proxima_tarefa_fotografica)
  autorizacao_minutos: 45, // reserva depois de autorizar a geração
  recuperacao_horas: 24, // por quanto tempo uma imagem gerada ainda pode ser entregue sem nova geração
  worker_intervalo_ms: 2000,
  worker_lease_segundos: 120,
  operacao_max_execucoes: 6,
  consultas_sem_progresso: 30, // consultas ao fornecedor sem novidade antes de desistir (modo integrado)
};
const BOUNDS = {
  limite_global: [0, 1000], janela_horas: [1, 168], concorrencia: [1, 50], intervalo_minimo_segundos: [0, 86400], max_tentativas: [1, 50],
  orcamento_diario_centavos: [0, 1e9], orcamento_mensal_centavos: [0, 1e10], limite_por_conta: [0, 1000], reserva_minutos: [2, 240], autorizacao_minutos: [5, 720],
  recuperacao_horas: [1, 720], worker_intervalo_ms: [200, 600000], worker_lease_segundos: [15, 3600], operacao_max_execucoes: [1, 100], consultas_sem_progresso: [1, 10000],
};

let cache = null;
let cacheAt = 0;
function get() {
  if (cache && Date.now() - cacheAt < 2000) return cache;
  const out = { ...DEFAULTS };
  try {
    for (const r of db.get().prepare('SELECT key, value FROM photo_engine_settings').all()) if (r.key in DEFAULTS) out[r.key] = Number(r.value);
  } catch { /* tabela ainda não existe (antes da migração) */ }
  cache = out;
  cacheAt = Date.now();
  return out;
}
function set(patch, actor = '') {
  const d = db.get();
  const changed = {};
  for (const [k, v] of Object.entries(patch || {})) {
    if (!(k in DEFAULTS)) throw Object.assign(new Error(`Configuração desconhecida: ${k}`), { status: 400, code: 'configuracao_invalida', extra: { codigo_erro: 'configuracao_invalida' } });
    const n = Number(v);
    const [lo, hi] = BOUNDS[k];
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < lo || n > hi) throw Object.assign(new Error(`${k} deve ser um inteiro de ${lo} a ${hi}`), { status: 400, code: 'configuracao_invalida', extra: { codigo_erro: 'configuracao_invalida' } });
    d.prepare("INSERT INTO photo_engine_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at").run(k, String(n), String(actor).slice(0, 120));
    changed[k] = n;
  }
  cache = null;
  return changed;
}
const reset = () => { cache = null; };

module.exports = { get, set, reset, DEFAULTS, BOUNDS };
