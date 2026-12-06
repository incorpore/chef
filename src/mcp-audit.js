'use strict';
/**
 * Auditoria e limpeza de fotografias das receitas (MCP).
 *  - auditar_midias_receitas: quantas receitas têm capa, galeria e fotos nos passos (e o total de cada tipo).
 *  - limpar_fotos_receitas_lote: DESVINCULA fotos em massa (capa, galeria, passos), dentro de uma transação.
 *    Nunca exclui arquivos físicos, receitas, ingredientes, vídeos nem etapas de preparo: só esvazia os campos
 *    de foto. Simulação por padrão; idempotência por chave; auditoria; autor só mexe nas próprias receitas.
 */
const db = require('./db');
const u = require('./util');

const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });
const str = (description, extra = {}) => ({ type: 'string', description, ...extra });
const bool = (description, def) => ({ type: 'boolean', description, default: def });
const codesArr = (description) => ({ type: 'array', items: { type: 'string' }, description });
const normCode = (c) => u.normalizeCode(String(c || ''));

/** Receitas no alcance da pessoa (admin: todas; autor: as suas) com filtros opcionais. */
function scope(ctx, { status = 'any', categoria, somente_codigos } = {}) {
  const where = ['1=1'];
  const params = [];
  if (ctx.user?.role !== 'admin') { where.push('r.author_id = ?'); params.push(ctx.user?.id || 0); }
  if (status === 'published' || status === 'draft') { where.push('r.status = ?'); params.push(status); }
  if (categoria) { where.push('(c.slug = ? OR c.name = ? COLLATE NOCASE)'); params.push(categoria, categoria); }
  if (Array.isArray(somente_codigos) && somente_codigos.length) {
    const list = somente_codigos.slice(0, 5000).map(normCode);
    where.push(`r.code IN (${list.map(() => '?').join(',')})`);
    params.push(...list);
  }
  return db.get().prepare(`SELECT r.id, r.code, r.title, r.status, r.cover, r.images, r.steps, r.video FROM recipes r LEFT JOIN categories c ON c.id = r.category_id WHERE ${where.join(' AND ')} ORDER BY r.id`).all(...params);
}

function photosOf(r) {
  const images = u.safeJson(r.images, []).filter((i) => i && i.url);
  const steps = u.safeJson(r.steps, []);
  return { cover: r.cover ? 1 : 0, gallery: images.length, steps: steps.filter((s) => s && s.image).length, video: !!u.safeJson(r.video, null), images, stepList: steps };
}

const TOOLS = [
  ['auditar_midias_receitas', 'user', 'Auditar fotos das receitas',
    'Conta receitas com capa, com fotos na galeria e com fotos nas etapas de preparo, e o total de fotografias de cada tipo (admin: todas as receitas; autor: as suas). Não altera nada.',
    { type: 'object', properties: { status: str('any (padrão), published ou draft', { enum: ['any', 'published', 'draft'] }), categoria: str('Slug ou nome da categoria (opcional)'), detalhar: bool('Incluir a lista de receitas com fotos (até 200)', false) }, additionalProperties: false },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (a, call, ctx) => {
      const rows = scope(ctx, a);
      const t = { receitas: rows.length, com_capa: 0, sem_capa: 0, com_galeria: 0, fotos_galeria: 0, com_fotos_passos: 0, fotos_passos: 0, com_alguma_foto: 0, sem_nenhuma_foto: 0, com_video: 0 };
      const detail = [];
      for (const r of rows) {
        const p = photosOf(r);
        t.com_capa += p.cover; t.sem_capa += p.cover ? 0 : 1;
        if (p.gallery) { t.com_galeria++; t.fotos_galeria += p.gallery; }
        if (p.steps) { t.com_fotos_passos++; t.fotos_passos += p.steps; }
        if (p.video) t.com_video++;
        if (p.cover || p.gallery || p.steps) { t.com_alguma_foto++; if (a.detalhar && detail.length < 200) detail.push({ codigo: r.code, titulo: r.title, capa: !!p.cover, galeria: p.gallery, fotos_passos: p.steps }); } else t.sem_nenhuma_foto++;
      }
      return {
        status: 'ok', alcance: ctx.user?.role === 'admin' ? 'todas as receitas' : 'suas receitas', filtros: { status: a.status || 'any', categoria: a.categoria || null },
        receitas: { total: t.receitas, com_capa: t.com_capa, sem_capa: t.sem_capa, com_galeria: t.com_galeria, com_fotos_nos_passos: t.com_fotos_passos, com_alguma_foto: t.com_alguma_foto, sem_nenhuma_foto: t.sem_nenhuma_foto, com_video: t.com_video },
        fotografias: { capas: t.com_capa, galeria: t.fotos_galeria, passos: t.fotos_passos, total: t.com_capa + t.fotos_galeria + t.fotos_passos },
        ...(a.detalhar ? { receitas_com_fotos: detail } : {}),
      };
    }, { structured: true }],

  ['limpar_fotos_receitas_lote', 'user', 'Desvincular fotos das receitas em massa',
    'Desvincula fotografias das receitas em massa (capa, galeria e/ou fotos das etapas), preservando as receitas listadas em preservar_codigos. NÃO apaga arquivos, receitas, ingredientes, vídeos nem etapas: só tira as fotos das receitas. Por padrão apenas SIMULA (simular: true) e mostra o que mudaria; para aplicar, confirme com a pessoa e envie simular: false com uma idempotency_key. Admin: todas as receitas; autor: só as suas.',
    { type: 'object', properties: {
      remover_capas: bool('Desvincular as capas', true),
      remover_galerias: bool('Desvincular as fotos da galeria', true),
      remover_fotos_passos: bool('Desvincular as fotos das etapas de preparo (as etapas continuam)', true),
      preservar_codigos: codesArr('Códigos de receitas que NÃO devem ser alteradas (ex.: ["KYM9J5"])'),
      somente_codigos: codesArr('Opcional: limitar a estas receitas'),
      status: str('any (padrão), published ou draft', { enum: ['any', 'published', 'draft'] }),
      categoria: str('Opcional: só uma categoria'),
      excluir_arquivos: bool('Sempre false: esta ferramenta nunca apaga arquivos (para apagar um arquivo, use excluir_arquivo)', false),
      preservar_videos: bool('Sempre true: vídeos nunca são removidos por esta ferramenta', true),
      simular: bool('true (padrão) = só mostra o que mudaria; false = aplica', true),
      idempotency_key: str('Chave desta limpeza (obrigatória para aplicar; repetir a chamada devolve o mesmo resultado)'),
    }, additionalProperties: false },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async (a, call, ctx) => {
      const { idemGet, idemSet } = require('./mcp-images');
      const tool = 'limpar_fotos_receitas_lote';
      if (a.excluir_arquivos === true) throw bad('Esta ferramenta não apaga arquivos físicos (só desvincula). Para apagar um arquivo específico, use excluir_arquivo.');
      if (a.preservar_videos === false) throw bad('Esta ferramenta não remove vídeos. Para tirar o vídeo de uma receita, use remover_video.');
      const want = { capa: a.remover_capas !== false, galeria: a.remover_galerias !== false, passos: a.remover_fotos_passos !== false };
      if (!want.capa && !want.galeria && !want.passos) throw bad('Nada a fazer: escolha remover_capas, remover_galerias e/ou remover_fotos_passos.');
      const simulate = a.simular !== false;
      if (!simulate) {
        if (!a.idempotency_key) throw bad('Para aplicar (simular: false), envie uma idempotency_key (ex.: "limpeza-2026-12-06").');
        const cached = idemGet(ctx, tool, a.idempotency_key);
        if (cached) return cached;
      }
      const preserve = new Set((a.preservar_codigos || []).map(normCode).filter(Boolean));
      const rows = scope(ctx, a);
      const found = new Set(rows.map((r) => r.code));
      const preservedHit = [...preserve].filter((c) => found.has(c));
      const preservedMissing = [...preserve].filter((c) => !found.has(c));
      const counts = { capas: 0, galeria: 0, passos: 0 };
      const afetadas = [];
      const falhas = [];
      const urls = [];
      const d = db.get();
      const work = () => {
        for (const r of rows) {
          if (preserve.has(r.code)) continue;
          const p = photosOf(r);
          const c = { capas: want.capa ? p.cover : 0, galeria: want.galeria ? p.gallery : 0, passos: want.passos ? p.steps : 0 };
          if (!c.capas && !c.galeria && !c.passos) continue;
          if (!simulate) {
            try {
              db.tx(() => { // um ponto de salvamento por receita: se uma falhar, só ela volta atrás
                const sets = [];
                const vals = [];
                if (c.capas) { sets.push("cover = ''", "cover_credit = ''", "cover_credit_url = ''"); urls.push(r.cover); }
                if (c.galeria) { sets.push("images = '[]'"); urls.push(...p.images.map((i) => i.url)); }
                if (c.passos) {
                  // só o campo "image" de cada etapa; texto, grupo e timer ficam exatamente iguais
                  sets.push('steps = ?');
                  vals.push(JSON.stringify(p.stepList.map((s) => (s && s.image ? (urls.push(s.image), { ...s, image: '' }) : s))));
                }
                sets.push("updated_at = datetime('now')");
                const ch = d.prepare(`UPDATE recipes SET ${sets.join(', ')} WHERE id = ?`).run(...vals, r.id).changes;
                if (ch !== 1) throw new Error('receita não encontrada ao gravar');
              });
            } catch (e) {
              falhas.push({ codigo: r.code, titulo: r.title, erro: String(e.message).slice(0, 200) });
              continue;
            }
          }
          counts.capas += c.capas; counts.galeria += c.galeria; counts.passos += c.passos;
          afetadas.push({ codigo: r.code, titulo: r.title, capa: !!c.capas, galeria: c.galeria, fotos_passos: c.passos });
        }
        // As imagens desvinculadas deixam de contar como "usadas na receita" (podem ser reutilizadas depois)
        if (!simulate && urls.length) {
          const upd = d.prepare("UPDATE media_files SET recipe_id = NULL, usage = '' WHERE url = ?");
          for (const url of new Set(urls)) upd.run(url);
        }
      };
      if (simulate) work(); else db.tx(work); // aplicar: tudo numa transação (com ponto de salvamento por receita)
      const result = {
        status: falhas.length ? (afetadas.length ? 'parcial' : 'erro') : 'ok', simulado: simulate,
        fotografias_desvinculadas: { capas: counts.capas, galeria: counts.galeria, passos: counts.passos, total: counts.capas + counts.galeria + counts.passos },
        receitas_afetadas: afetadas.length, receitas_preservadas: preservedHit, codigos_preservados_nao_encontrados: preservedMissing.length ? preservedMissing : undefined,
        falhas, arquivos_excluidos: 0, videos_removidos: 0, receitas_analisadas: rows.length,
        detalhes: afetadas.slice(0, 200),
        ...(simulate ? { proximo_passo: 'Nada foi alterado. Para aplicar, confirme com a pessoa e chame de novo com simular: false e uma idempotency_key.' } : { observacao: 'Os arquivos continuam guardados em /uploads; só deixaram de aparecer nas receitas.' }),
      };
      if (!simulate) {
        require('./cache').bump();
        ctx.audit?.('mcp.fotos.limpeza', `capas ${counts.capas}, galeria ${counts.galeria}, passos ${counts.passos}; ${afetadas.length} receitas; preservadas ${preservedHit.join(',') || '-'}`.slice(0, 300));
        idemSet(ctx, tool, a.idempotency_key, result);
      }
      return result;
    }, { structured: true }],
];

module.exports = { TOOLS };
