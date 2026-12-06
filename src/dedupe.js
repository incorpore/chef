'use strict';
/**
 * Deduplicação de receitas.
 *
 * Assinatura de cada receita (normalizada): título (sem acentos, pontuação, números e palavras genéricas),
 * ingredientes com quantidades em unidades equivalentes (xícara→240 ml, colher de sopa→15 ml, kg→g, l→ml…),
 * modo de preparo, tempos, rendimento e um SHA-256 do conteúdo normalizado.
 *
 * Comparação por pares → classe:
 *  - exata: mesmo conteúdo normalizado (título, ingredientes+quantidades, preparo, tempos e rendimento);
 *  - altamente_provavel: quase tudo igual (pontuação ≥ 0,85, ingredientes ≥ 0,85 e preparo ≥ 0,75);
 *  - suspeita: parecida (pontuação ≥ 0,65) — só para revisão, nunca removida automaticamente;
 *  - variacao_legitima: título parecido, conteúdo diferente — nunca removida.
 * O título sozinho nunca basta para remover.
 *
 * Remoção (remove): só admin, simula por padrão, backup recuperável (tabela + arquivo JSON), transação,
 * redirecionamentos 301 (slug e código antigos → principal), mescla de comentários/votos sem duplicar,
 * arquivos preservados, auditoria, idempotência. restore() desfaz a partir do backup.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const db = require('./db');
const u = require('./util');
const config = require('./config');

// ---------------- normalização ----------------
const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'com', 'e', 'a', 'o', 'as', 'os', 'em', 'na', 'no', 'nas', 'nos', 'para', 'ao', 'um', 'uma', 'receita', 'facil', 'caseiro', 'caseira', 'simples', 'rapido', 'rapida', 'tradicional', 'perfeito', 'perfeita', 'delicioso', 'deliciosa', 'gosto', 'picado', 'picada', 'picados', 'picadas', 'bem', 'mais', 'ou']);
const norm = (s) => u.stripAccents(String(s || '')).toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const tokens = (s) => norm(s).split(' ').filter((w) => w.length > 1 && !STOP.has(w) && !/^\d+$/.test(w));
const titleKey = (t) => tokens(t).sort().join(' ');
// Unidades equivalentes → base comum
const UNIT_BASE = { 'xícara': ['ml', 240], 'colher de sopa': ['ml', 15], 'colher de chá': ['ml', 5], 'colher de sobremesa': ['ml', 10], l: ['ml', 1000], ml: ['ml', 1], kg: ['g', 1000], g: ['g', 1], mg: ['g', 0.001], oz: ['g', 28.35], lb: ['g', 453.6], copo: ['ml', 200] };
function canonQty(i) {
  const q = Number(i.quantity);
  const unit = String(i.unit || '').trim();
  if (!Number.isFinite(q) || q <= 0) return unit ? `?${unit}` : '';
  const [b, f] = UNIT_BASE[unit] || [unit, 1];
  return `${Math.round(q * f * 100) / 100}${b}`;
}
const ingKey = (name) => tokens(name).slice(0, 2).sort().join(' ');
const jaccard = (a, b) => { if (!a.size && !b.size) return 1; if (!a.size || !b.size) return 0; let n = 0; for (const x of a) if (b.has(x)) n++; return n / (a.size + b.size - n); };
const bigrams = (s) => { const w = norm(s).split(' ').filter(Boolean); const out = new Set(); for (let i = 0; i < w.length - 1; i++) out.add(`${w[i]} ${w[i + 1]}`); if (w.length === 1) out.add(w[0]); return out; };

/** Assinatura normalizada (aceita a receita do banco já "hidratada" ou a entrada normalizada). */
function signature(r) {
  const ings = (r.ingredients || []).filter((i) => i && (i.name || i.raw));
  const ingTokens = new Set(ings.flatMap((i) => tokens(i.name || i.raw)));
  const qty = new Map();
  for (const i of ings) qty.set(ingKey(i.name || i.raw), canonQty(i));
  const ingSig = ings.map((i) => `${tokens(i.name || i.raw).sort().join(' ')}|${canonQty(i)}`).sort().join(';');
  const stepsText = (r.steps || []).map((st) => (typeof st === 'string' ? st : st.text)).join(' ');
  const t = { prep: Number(r.prep_minutes) || 0, cook: Number(r.cook_minutes) || 0, rest: Number(r.rest_minutes) || 0 };
  const servings = Number(r.servings) || 0;
  const tk = titleKey(r.title);
  const stepsNorm = norm(stepsText);
  const hash = crypto.createHash('sha256').update(JSON.stringify([tk, ingSig, stepsNorm, t, servings])).digest('hex');
  return { titleKey: tk, titleTokens: new Set(tk.split(' ').filter(Boolean)), ingTokens, qty, ingSig, stepsNorm, steps: bigrams(stepsText), times: t, servings, hash, nIng: ings.length };
}

/** Compara duas assinaturas → componentes, pontuação, classe e motivos. */
function compare(A, B) {
  const t = jaccard(A.titleTokens, B.titleTokens);
  const i = jaccard(A.ingTokens, B.ingTokens);
  let matched = 0;
  let sameQty = 0;
  for (const [k, v] of A.qty) if (B.qty.has(k)) { matched++; if (B.qty.get(k) === v) sameQty++; }
  const q = matched ? sameQty / Math.max(A.qty.size, B.qty.size) : 0;
  const s = jaccard(A.steps, B.steps);
  const timesEq = A.times.prep === B.times.prep && A.times.cook === B.times.cook && A.times.rest === B.times.rest;
  const servEq = A.servings === B.servings;
  const score = Math.round((0.2 * t + 0.3 * i + 0.15 * q + 0.25 * s + 0.1 * ((timesEq ? 1 : 0) + (servEq ? 1 : 0)) / 2) * 1000) / 1000;
  const exact = A.hash === B.hash || (A.titleKey === B.titleKey && A.ingSig === B.ingSig && s >= 0.97 && timesEq && servEq);
  let classe = null;
  if (exact) classe = 'exata';
  else if (score >= 0.85 && i >= 0.85 && s >= 0.75) classe = 'altamente_provavel';
  else if (score >= 0.65 && (t >= 0.5 || i >= 0.75)) classe = 'suspeita';
  else if (t >= 0.6 || (A.titleKey && A.titleKey === B.titleKey)) classe = 'variacao_legitima';
  const motivos = [];
  if (A.hash === B.hash) motivos.push('conteúdo normalizado idêntico (mesmo hash)');
  if (A.titleKey === B.titleKey) motivos.push('mesmo título normalizado'); else motivos.push(`títulos ${Math.round(t * 100)}% parecidos`);
  motivos.push(A.ingSig === B.ingSig ? 'mesmos ingredientes e quantidades' : `ingredientes ${Math.round(i * 100)}% parecidos, quantidades ${Math.round(q * 100)}% iguais`);
  motivos.push(`modo de preparo ${Math.round(s * 100)}% parecido`);
  motivos.push(timesEq ? 'mesmos tempos' : 'tempos diferentes');
  motivos.push(servEq ? 'mesmo rendimento' : 'rendimento diferente');
  return { classe, pontuacao: score, componentes: { titulo: +t.toFixed(3), ingredientes: +i.toFixed(3), quantidades: +q.toFixed(3), preparo: +s.toFixed(3), tempos_iguais: timesEq, rendimento_igual: servEq }, motivos };
}

// ---------------- leitura das receitas (com cache de assinaturas) ----------------
const sigCache = new Map(); // id → { at, sig }
function loadAll() {
  const d = db.get();
  const rows = d.prepare(`SELECT r.*, (SELECT COUNT(*) FROM comments c WHERE c.recipe_id = r.id AND c.status = 'approved') AS n_comments,
    (SELECT COUNT(*) FROM comments c WHERE c.recipe_id = r.id AND c.status = 'approved' AND c.rating IS NOT NULL) AS n_ratings FROM recipes r ORDER BY r.id`).all();
  const alive = new Set();
  const out = rows.map((row) => {
    alive.add(row.id);
    let c = sigCache.get(row.id);
    if (!c || c.at !== row.updated_at) {
      const h = { ...row, ingredients: u.safeJson(row.ingredients, []), steps: u.safeJson(row.steps, []) };
      c = { at: row.updated_at, sig: signature(h) };
      sigCache.set(row.id, c);
    }
    return { row, sig: c.sig };
  });
  for (const id of sigCache.keys()) if (!alive.has(id)) sigCache.delete(id);
  return out;
}

/** Pontuação para escolher a receita principal (a mais completa, vista, avaliada, com SEO e foto, mais antiga). */
function principalScore(row) {
  const ings = u.safeJson(row.ingredients, []).length;
  const steps = u.safeJson(row.steps, []).length;
  const completude = Math.min(ings, 20) + Math.min(steps, 15) + (row.tips ? 3 : 0) + (row.description ? 2 : 0) + (row.story ? 2 : 0) + (row.nutrition ? 3 : 0)
    + ((row.prep_minutes || row.cook_minutes) ? 2 : 0) + (row.category_id ? 2 : 0) + (row.video ? 2 : 0);
  const vistas = Math.log10((row.views || 0) + 1) * 10;
  const interacoes = (row.n_comments || 0) * 3 + (row.n_ratings || 0) * 2 + (row.likes || 0);
  const seo = (row.seo_title ? 3 : 0) + (row.seo_description ? 3 : 0);
  const foto = (row.cover ? 8 : 0) + Math.min(u.safeJson(row.images, []).length, 5);
  const ageDays = row.published_at ? (Date.now() - Date.parse(row.published_at)) / 864e5 : 0;
  const antiguidade = Math.min(5, Math.max(0, ageDays / 365) * 2) + (row.status === 'published' ? 10 : 0);
  const total = completude + vistas + interacoes + seo + foto + antiguidade;
  return { total: Math.round(total * 10) / 10, completude, vistas: Math.round(vistas * 10) / 10, interacoes, seo, foto, antiguidade: Math.round(antiguidade * 10) / 10 };
}

const groupId = (ids) => `dup_${crypto.createHash('sha1').update([...ids].sort((a, b) => a - b).join(',')).digest('hex').slice(0, 10)}`;

/** Auditoria completa: grupos com principal recomendada e candidatas à remoção. */
function audit({ preservar = ['KYM9J5'], incluirVariacoes = true, limiteGrupos = 200 } = {}) {
  const all = loadAll();
  const preserve = new Set(preservar.map((c) => u.normalizeCode(c)));
  const byId = new Map(all.map((x) => [x.row.id, x]));
  const edges = [];
  const variacoes = [];
  // Comparação por pares com corte barato (título ou ingredientes precisam ter algo em comum)
  for (let a = 0; a < all.length; a++) {
    for (let b = a + 1; b < all.length; b++) {
      const A = all[a].sig;
      const B = all[b].sig;
      if (A.hash !== B.hash && jaccard(A.titleTokens, B.titleTokens) < 0.34 && jaccard(A.ingTokens, B.ingTokens) < 0.6) continue;
      const c = compare(A, B);
      if (!c.classe) continue;
      if (c.classe === 'variacao_legitima') variacoes.push({ a: all[a].row, b: all[b].row, c });
      else edges.push([all[a].row.id, all[b].row.id, c]);
    }
  }
  // Grupos: componentes conexos pelas ligações exata / provável / suspeita
  const parent = new Map();
  const find = (x) => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
  for (const [a, b] of edges) { if (!parent.has(a)) parent.set(a, a); if (!parent.has(b)) parent.set(b, b); parent.set(find(a), find(b)); }
  const comps = new Map();
  for (const id of parent.keys()) { const r = find(id); if (!comps.has(r)) comps.set(r, []); comps.get(r).push(id); }
  const grupos = [];
  for (const ids of comps.values()) {
    const members = ids.map((id) => byId.get(id));
    const scored = members.map((m) => ({ m, p: principalScore(m.row), preserved: preserve.has(m.row.code) }));
    // Principal: preservada primeiro; depois maior pontuação; empate → mais antiga
    scored.sort((x, y) => (y.preserved - x.preserved) || (y.p.total - x.p.total) || (x.m.row.id - y.m.row.id));
    const main = scored[0];
    const membros = scored.map((s) => {
      const rel = s === main ? null : compare(main.m.sig, s.m.sig);
      const classe = rel ? rel.classe || 'variacao_legitima' : 'principal';
      return {
        codigo: s.m.row.code, titulo: s.m.row.title, status: s.m.row.status, visualizacoes: s.m.row.views, tem_foto: !!s.m.row.cover, comentarios: s.m.row.n_comments,
        pontuacao_principal: s.p.total, preservada: s.preserved, classe, similaridade: rel ? rel.pontuacao : 1, componentes: rel?.componentes, motivos: rel?.motivos,
        candidata_remocao: !!rel && !s.preserved && (classe === 'exata' || classe === 'altamente_provavel'),
      };
    });
    const classes = membros.filter((x) => x.classe !== 'principal').map((x) => x.classe);
    const tipo = classes.includes('exata') ? 'exata' : classes.includes('altamente_provavel') ? 'altamente_provavel' : 'suspeita';
    grupos.push({
      grupo_id: groupId(ids), tipo, principal: { codigo: main.m.row.code, titulo: main.m.row.title, pontuacao: main.p, motivo: main.preserved ? 'preservada obrigatoriamente' : 'mais completa/relevante do grupo' },
      membros, candidatas_remocao_exatas: membros.filter((x) => x.candidata_remocao && x.classe === 'exata').map((x) => x.codigo),
      candidatas_remocao_provaveis: membros.filter((x) => x.candidata_remocao && x.classe === 'altamente_provavel').map((x) => x.codigo),
    });
  }
  const order = { exata: 0, altamente_provavel: 1, suspeita: 2 };
  grupos.sort((a, b) => order[a.tipo] - order[b.tipo] || b.membros.length - a.membros.length);
  return {
    receitas_analisadas: all.length,
    grupos_duplicados: grupos.length,
    duplicidades_exatas: grupos.reduce((n, g) => n + g.candidatas_remocao_exatas.length, 0),
    duplicidades_provaveis: grupos.reduce((n, g) => n + g.candidatas_remocao_provaveis.length, 0),
    suspeitas: grupos.reduce((n, g) => n + g.membros.filter((m) => m.classe === 'suspeita').length, 0),
    variacoes_legitimas: variacoes.length,
    grupos: grupos.slice(0, limiteGrupos),
    ...(incluirVariacoes ? { exemplos_variacoes_legitimas: variacoes.slice(0, 50).map((v) => ({ a: v.a.code, titulo_a: v.a.title, b: v.b.code, titulo_b: v.b.title, similaridade: v.c.pontuacao, motivos: v.c.motivos })) } : {}),
  };
}

/** Prevenção: compara uma receita nova (entrada já normalizada) com as existentes. */
function check(input, { excludeId = null } = {}) {
  const sig = signature(input);
  const exatas = [];
  const parecidas = [];
  for (const { row, sig: s } of loadAll()) {
    if (row.id === excludeId) continue;
    if (s.hash !== sig.hash && jaccard(s.titleTokens, sig.titleTokens) < 0.34 && jaccard(s.ingTokens, sig.ingTokens) < 0.6) continue;
    const c = compare(sig, s);
    const item = { codigo: row.code, titulo: row.title, url: `/receita/${row.slug}`, classe: c.classe, similaridade: c.pontuacao, motivos: c.motivos };
    if (c.classe === 'exata') exatas.push(item);
    else if (c.classe === 'altamente_provavel' || c.classe === 'suspeita') parecidas.push(item);
  }
  parecidas.sort((a, b) => b.similaridade - a.similaridade);
  return { exatas, parecidas: parecidas.slice(0, 5) };
}

// ---------------- remoção com backup, redirecionamento e mescla ----------------
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

function backupDir() {
  const dir = path.join(config.dataDir, 'backups');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Remove (ou simula remover) as duplicadas.
 * opts: { simular=true, somenteExatas=true, preservar=['KYM9J5'], criarBackup=true, redirecionar=true, preservarArquivos=true,
 *         mesclar=true, gruposAprovados=null, user, audit }
 */
function remove(opts = {}) {
  const o = { simular: true, somenteExatas: true, preservar: ['KYM9J5'], criarBackup: true, redirecionar: true, preservarArquivos: true, mesclar: true, gruposAprovados: null, ...opts };
  if (o.criarBackup === false) throw bad('O backup é obrigatório antes de excluir receitas (criar_backup: true).');
  if (o.preservarArquivos === false) throw bad('Esta operação nunca apaga arquivos (preservar_arquivos: true).');
  const preserve = [...new Set(['KYM9J5', ...(o.preservar || [])].map((c) => u.normalizeCode(c)))]; // KYM9J5 sempre preservada
  const rep = audit({ preservar: preserve, incluirVariacoes: false, limiteGrupos: 100000 });
  const approved = Array.isArray(o.gruposAprovados) && o.gruposAprovados.length ? new Set(o.gruposAprovados) : null;
  const plan = [];
  for (const g of rep.grupos) {
    if (approved && !approved.has(g.grupo_id)) continue;
    const victims = g.membros.filter((m) => m.candidata_remocao && (m.classe === 'exata' || (!o.somenteExatas && m.classe === 'altamente_provavel')));
    if (victims.length) plan.push({ grupo_id: g.grupo_id, principal: g.principal.codigo, remover: victims.map((v) => ({ codigo: v.codigo, titulo: v.titulo, classe: v.classe, similaridade: v.similaridade })) });
  }
  const naoEncontrados = approved ? [...approved].filter((id) => !rep.grupos.some((g) => g.grupo_id === id)) : [];
  const summary = { grupos: plan.length, receitas_a_remover: plan.reduce((n, p) => n + p.remover.length, 0), preservadas: preserve, grupos_aprovados_nao_encontrados: naoEncontrados.length ? naoEncontrados : undefined };
  if (o.simular) return { simulado: true, ...summary, plano: plan };

  const batchId = `dedup_${new Date().toISOString().slice(0, 10)}_${crypto.randomBytes(4).toString('hex')}`;
  const d = db.get();
  const recipes = require('./recipes');
  const results = [];
  const falhas = [];
  const backupRows = [];
  db.tx(() => {
    for (const p of plan) {
      const main = d.prepare('SELECT * FROM recipes WHERE code = ?').get(p.principal);
      for (const v of p.remover) {
        try {
          db.tx(() => {
            const r = d.prepare('SELECT * FROM recipes WHERE code = ?').get(v.codigo);
            if (!r || !main || r.id === main.id) throw new Error('receita não encontrada');
            const data = {
              recipe: r,
              tags: d.prepare('SELECT tag FROM recipe_tags WHERE recipe_id = ?').all(r.id).map((x) => x.tag),
              products: d.prepare('SELECT product_id, position FROM recipe_products WHERE recipe_id = ?').all(r.id),
              slugs: d.prepare('SELECT slug FROM recipe_slugs WHERE recipe_id = ?').all(r.id).map((x) => x.slug),
              comments_moved: [], comments_dropped: [], votes_moved: [], votes_dropped: [],
              comments_all: d.prepare('SELECT * FROM comments WHERE recipe_id = ?').all(r.id),
              votes_all: d.prepare('SELECT * FROM recipe_votes WHERE recipe_id = ?').all(r.id),
              views_added: 0, cooked_added: 0, products_added: [],
              seo_changes: d.prepare('SELECT * FROM seo_changes WHERE recipe_id = ?').all(r.id),
              media: d.prepare('SELECT id FROM media_files WHERE recipe_id = ?').all(r.id).map((x) => x.id),
              campaigns: d.prepare('SELECT id FROM newsletter_campaigns WHERE recipe_id = ?').all(r.id).map((x) => x.id),
              redirect: !!o.redirecionar,
            };
            if (o.mesclar) {
              // Comentários: move os válidos; os repetidos (mesmo nome e texto) não entram duas vezes
              const mainComments = new Set(d.prepare('SELECT name, body FROM comments WHERE recipe_id = ?').all(main.id).map((c) => `${norm(c.name)}|${norm(c.body)}`));
              for (const c of data.comments_all) {
                const k = `${norm(c.name)}|${norm(c.body)}`;
                if (mainComments.has(k)) { data.comments_dropped.push(c.id); continue; }
                mainComments.add(k);
                d.prepare('UPDATE comments SET recipe_id = ? WHERE id = ?').run(main.id, c.id);
                data.comments_moved.push(c.id);
              }
              // Votos: a mesma pessoa não vota duas vezes na principal
              for (const vt of data.votes_all) {
                if (d.prepare('SELECT 1 FROM recipe_votes WHERE recipe_id = ? AND voter = ?').get(main.id, vt.voter)) { data.votes_dropped.push(vt.voter); continue; }
                d.prepare('UPDATE recipe_votes SET recipe_id = ? WHERE recipe_id = ? AND voter = ?').run(main.id, r.id, vt.voter);
                data.votes_moved.push(vt.voter);
              }
              data.views_added = r.views || 0;
              data.cooked_added = r.cooked || 0;
              d.prepare('UPDATE recipes SET views = views + ?, cooked = cooked + ? WHERE id = ?').run(data.views_added, data.cooked_added, main.id);
              for (const pr of data.products) {
                const ch = d.prepare('INSERT OR IGNORE INTO recipe_products (recipe_id, product_id, position) VALUES (?, ?, ?)').run(main.id, pr.product_id, pr.position).changes;
                if (ch) data.products_added.push(pr.product_id);
              }
              recount(main.id);
            }
            // Imagens e campanhas apontam para a principal (os arquivos ficam onde estão)
            d.prepare('UPDATE media_files SET recipe_id = ? WHERE recipe_id = ?').run(main.id, r.id);
            d.prepare('UPDATE newsletter_campaigns SET recipe_id = ? WHERE recipe_id = ?').run(main.id, r.id);
            if (o.redirecionar) {
              d.prepare('INSERT OR REPLACE INTO recipe_slugs (slug, recipe_id) VALUES (?, ?)').run(r.slug, main.id);
              d.prepare('UPDATE recipe_slugs SET recipe_id = ? WHERE recipe_id = ?').run(main.id, r.id);
              d.prepare('INSERT OR REPLACE INTO recipe_code_aliases (code, recipe_id) VALUES (?, ?)').run(r.code, main.id);
              d.prepare('UPDATE recipe_code_aliases SET recipe_id = ? WHERE recipe_id = ?').run(main.id, r.id);
            }
            const info = d.prepare('INSERT INTO recipe_backups (batch_id, recipe_id, code, slug, title, merged_into, merged_into_code, data, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(batchId, r.id, r.code, r.slug, r.title, main.id, main.code, JSON.stringify(data), o.user?.id || null);
            backupRows.push(Number(info.lastInsertRowid));
            recipes.remove(r.id); // FTS + receita (comentários/votos que não foram movidos estão no backup)
            results.push({ grupo_id: p.grupo_id, removida: r.code, titulo: r.title, mesclada_em: main.code, classe: v.classe, comentarios_transferidos: data.comments_moved.length, votos_transferidos: data.votes_moved.length, redirecionamento: o.redirecionar ? `/receita/${r.slug} → /receita/${main.slug}` : null });
          });
        } catch (e) {
          falhas.push({ codigo: v.codigo, erro: String(e.message).slice(0, 200) });
        }
      }
    }
  });
  // Cópia do backup também em arquivo (recuperável mesmo fora do banco)
  let arquivo = null;
  if (backupRows.length) {
    const rows = d.prepare(`SELECT * FROM recipe_backups WHERE id IN (${backupRows.map(() => '?').join(',')})`).all(...backupRows);
    arquivo = path.join(backupDir(), `${batchId}.json`);
    fs.writeFileSync(arquivo, JSON.stringify({ batch_id: batchId, created_at: new Date().toISOString(), rows }, null, 1), { mode: 0o600 });
  }
  require('./cache').bump();
  o.audit?.('receitas.deduplicar', `${batchId}: ${results.length} removidas, ${falhas.length} falhas; preservadas ${preserve.join(',')}`);
  return { simulado: false, lote_id: batchId, ...summary, removidas: results.length, resultados: results, falhas, backup: { registros: backupRows.length, arquivo: arquivo ? path.basename(arquivo) : null }, arquivos_excluidos: 0 };
}

function recount(id) {
  const d = db.get();
  const likes = d.prepare('SELECT COUNT(*) n FROM recipe_votes WHERE recipe_id = ? AND value = 1').get(id).n;
  const dislikes = d.prepare('SELECT COUNT(*) n FROM recipe_votes WHERE recipe_id = ? AND value = -1').get(id).n;
  d.prepare('UPDATE recipes SET likes = ?, dislikes = ? WHERE id = ?').run(likes, dislikes, id);
}

/** Restaura receitas removidas (por lote ou códigos) a partir do backup. */
function restore({ loteId = null, codigos = null, audit: auditFn } = {}) {
  const d = db.get();
  const where = ['restored_at IS NULL'];
  const params = [];
  if (loteId) { where.push('batch_id = ?'); params.push(loteId); }
  if (Array.isArray(codigos) && codigos.length) { const c = codigos.map((x) => u.normalizeCode(x)); where.push(`code IN (${c.map(() => '?').join(',')})`); params.push(...c); }
  if (params.length === 0) throw bad('Informe lote_id ou codigos');
  const rows = d.prepare(`SELECT * FROM recipe_backups WHERE ${where.join(' AND ')} ORDER BY id DESC`).all(...params);
  const restored = [];
  const falhas = [];
  const recipes = require('./recipes');
  db.tx(() => {
    for (const b of rows) {
      try {
        db.tx(() => {
          const data = JSON.parse(b.data);
          const r = data.recipe;
          if (d.prepare('SELECT 1 FROM recipes WHERE code = ? COLLATE NOCASE').get(r.code)) throw new Error(`o código ${r.code} já está em uso`);
          d.prepare('DELETE FROM recipe_code_aliases WHERE code = ?').run(r.code);
          // endereços: o slug e os antigos voltam para a receita restaurada
          d.prepare('DELETE FROM recipe_slugs WHERE slug = ?').run(r.slug);
          if (d.prepare('SELECT 1 FROM recipes WHERE slug = ?').get(r.slug)) throw new Error(`o endereço ${r.slug} já está em uso`);
          const idFree = !d.prepare('SELECT 1 FROM recipes WHERE id = ?').get(r.id);
          const cols = Object.keys(r).filter((k) => idFree || k !== 'id');
          const info = d.prepare(`INSERT INTO recipes (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((k) => r[k]));
          const id = idFree ? r.id : Number(info.lastInsertRowid);
          for (const t of data.tags) d.prepare('INSERT OR IGNORE INTO recipe_tags (recipe_id, tag) VALUES (?, ?)').run(id, t);
          for (const pr of data.products) d.prepare('INSERT OR IGNORE INTO recipe_products (recipe_id, product_id, position) VALUES (?, ?, ?)').run(id, pr.product_id, pr.position);
          for (const s of data.slugs) d.prepare('INSERT OR REPLACE INTO recipe_slugs (slug, recipe_id) VALUES (?, ?)').run(s, id);
          // interações voltam: movidas são devolvidas; descartadas/apagadas são recriadas a partir do backup
          const main = b.merged_into;
          for (const c of data.comments_all) {
            if (data.comments_moved.includes(c.id) && d.prepare('SELECT 1 FROM comments WHERE id = ?').get(c.id)) d.prepare('UPDATE comments SET recipe_id = ? WHERE id = ?').run(id, c.id);
            else if (!d.prepare('SELECT 1 FROM comments WHERE id = ?').get(c.id)) {
              const cc = { ...c, recipe_id: id };
              const k = Object.keys(cc);
              d.prepare(`INSERT INTO comments (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...k.map((x) => cc[x]));
            }
          }
          for (const v of data.votes_all) {
            if (data.votes_moved.includes(v.voter)) d.prepare('UPDATE recipe_votes SET recipe_id = ? WHERE recipe_id = ? AND voter = ?').run(id, main, v.voter);
            d.prepare('INSERT OR IGNORE INTO recipe_votes (recipe_id, voter, ip_hash, value, created_at) VALUES (?, ?, ?, ?, ?)').run(id, v.voter, v.ip_hash, v.value, v.created_at);
          }
          if (main && d.prepare('SELECT 1 FROM recipes WHERE id = ?').get(main)) {
            d.prepare('UPDATE recipes SET views = MAX(0, views - ?), cooked = MAX(0, cooked - ?) WHERE id = ?').run(data.views_added || 0, data.cooked_added || 0, main);
            for (const pid of data.products_added || []) d.prepare('DELETE FROM recipe_products WHERE recipe_id = ? AND product_id = ?').run(main, pid);
            recount(main);
          }
          for (const mid of data.media) d.prepare('UPDATE media_files SET recipe_id = ? WHERE id = ?').run(id, mid);
          for (const cid of data.campaigns) d.prepare('UPDATE newsletter_campaigns SET recipe_id = ? WHERE id = ?').run(id, cid);
          for (const sc of data.seo_changes) { const k = Object.keys(sc).filter((x) => x !== 'id'); d.prepare(`INSERT INTO seo_changes (${k.join(', ')}) VALUES (${k.map(() => '?').join(', ')})`).run(...k.map((x) => (x === 'recipe_id' ? id : sc[x]))); }
          recount(id);
          d.prepare("UPDATE recipe_backups SET restored_at = datetime('now') WHERE id = ?").run(b.id);
          restored.push({ codigo: r.code, titulo: r.title, id, lote_id: b.batch_id });
        });
      } catch (e) {
        falhas.push({ codigo: b.code, erro: String(e.message).slice(0, 200) });
      }
    }
  });
  for (const x of restored) require('./recipes').reindex(x.id);
  require('./cache').bump();
  auditFn?.('receitas.restaurar', `${restored.length} restauradas, ${falhas.length} falhas${loteId ? ` (lote ${loteId})` : ''}`);
  return { restauradas: restored.length, receitas: restored, falhas };
}

function backups(limit = 100) {
  return db.get().prepare('SELECT id, batch_id, code, title, merged_into_code, created_at, restored_at FROM recipe_backups ORDER BY id DESC LIMIT ?').all(limit);
}

/** Código antigo (de receita removida por duplicidade) → receita principal. */
function aliasTarget(code) {
  const r = db.get().prepare('SELECT recipe_id FROM recipe_code_aliases WHERE code = ?').get(u.normalizeCode(code));
  return r ? r.recipe_id : null;
}

module.exports = { signature, compare, audit, check, remove, restore, backups, aliasTarget, principalScore, titleKey };
