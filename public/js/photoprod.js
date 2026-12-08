// Painel → Produção de fotos (somente leitura + pausa, retomada, recuperação e intervenções na fila)
(() => {
  const { $, esc, toast, api } = window.Chef;
  const root = $('[data-pp-state]');
  if (!root) return;
  const when = (s) => (s ? new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`).toLocaleString('pt-BR') : '—');
  const STATE = { completed: 'Publicada', published: 'Publicada', approved: 'Aprovada', rejected: 'Reprovada', failed: 'Falhou', unknown: 'Desconhecido', interrupted: 'Interrompida', authorized: 'Autorizada', generating: 'Gerando', generated: 'Gerada', uploading: 'Publicando', pending: 'Na fila', retry_wait: 'Aguardando nova tentativa', manual_review: 'Revisão manual', blocked: 'Bloqueada', skipped: 'Pulada', reserved: 'Reservada', generation_authorized: 'Autorizada', validating: 'Avaliando' };
  const label = (s) => STATE[s] || s;
  const filter = $('[data-pp-filter]');

  async function load() {
    try {
      const [st, rep, tent, review, blocked, jobs] = await Promise.all([
        api('/producao-fotos/status'), api('/producao-fotos/relatorio?dias=14'), api('/producao-fotos/tentativas?limite=30'),
        api('/producao-fotos/trabalhos?estado=manual_review'), api('/producao-fotos/trabalhos?estado=blocked'),
        api(`/producao-fotos/trabalhos?limite=60${filter.estado.value ? `&estado=${encodeURIComponent(filter.estado.value)}` : ''}`),
      ]);
      const running = st.estado_controlador === 'running';
      $('[data-pp-pause]').hidden = !running;
      $('[data-pp-resume]').hidden = running;
      const pct = rep.progresso.percentual;
      root.innerHTML = `<p><span class="chip-state ${running ? '' : 'off'}">${running ? 'Em funcionamento' : st.estado_controlador === 'paused' ? 'Pausa de manutenção (todos os fornecedores)' : 'Pausa automática (versão anterior)'}</span> ${st.motivo ? esc(st.motivo) : ''}</p>
        ${st.alerta ? `<p class="hint">⚠️ ${esc(st.alerta)}</p>` : ''}
        <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, pct)}%"></i></div>
        <p><b>${st.receitas_com_fotografia}</b> de ${st.total_receitas} receitas com foto (${pct}%). Faltam ${st.receitas_pendentes}.</p>
        ${st.trabalhos_ativos.length ? `<p>Em andamento: <b>#${esc(st.trabalhos_ativos[0].recipe_code)}</b> ${esc(st.trabalhos_ativos[0].recipe_title)} — ${esc(label(st.trabalhos_ativos[0].state))} (reserva até ${esc(when(st.trabalhos_ativos[0].reserved_until))})</p>` : ''}`;
      $('[data-pp-stats]').innerHTML = [
        [`${st.saldo_autorizacoes ?? '∞'}`, 'ChatGPT: autorizações disponíveis'],
        [st.saldo_autorizacoes !== 0 ? 'agora' : when(st.proxima_autorizacao_disponivel), 'ChatGPT: próxima autorização'],
        [`${(st.fornecedores || []).filter((p) => p.disponivel_para_gerar).length}/${(st.fornecedores || []).filter((p) => p.ativo).length}`, 'Fornecedores disponíveis'],
        [rep.hoje, 'Fotos publicadas hoje'],
        [`${rep.taxa_sucesso}%`, 'Taxa de sucesso'],
        [rep.avaliacoes.aprovadas, 'Avaliações aprovadas'],
        [rep.avaliacoes.reprovadas, 'Avaliações reprovadas'],
        [rep.avaliacoes.nota_media ?? '—', 'Nota média'],
        [st.revisao_manual + st.trabalhos_bloqueados, 'Revisão manual / bloqueadas'],
      ].map(([b, s]) => `<div class="stat"><b>${esc(String(b))}</b><span>${esc(s)}</span></div>`).join('');
      const act = (j, list) => list.map(([a, t]) => `<button class="btn btn-ghost btn-sm" data-pp-act="${a}" data-id="${esc(j.id)}">${t}</button>`).join(' ');
      $('[data-pp-review]').innerHTML = [...review.items, ...blocked.items].map((j) => `<tr><td><b>#${esc(j.recipe_code)}</b> ${esc(j.recipe_title)}</td><td>${esc(label(j.state))}</td><td><small>${esc(j.last_error || '—')}</small></td><td>${j.state === 'blocked' ? act(j, [['desbloquear', 'Desbloquear'], ['pular', 'Pular']]) : act(j, [['liberar', 'Voltar para a fila'], ['bloquear', 'Bloquear'], ['pular', 'Pular']])}</td></tr>`).join('') || '<tr><td colspan="4" class="empty">Nada para revisar</td></tr>';
      $('[data-pp-attempts]').innerHTML = tent.items.map((t) => `<tr><td>${t.cover_url ? `<a href="${esc(t.cover_url)}" target="_blank" rel="noopener"><img src="${esc(t.cover_url)}" alt="" loading="lazy"></a>` : (t.has_original && t.origin !== 'legado' ? `<a href="/api/v1/producao-fotos/tentativas/${esc(t.id)}/original" target="_blank" rel="noopener">original</a>` : '—')}</td><td><b>#${esc(t.recipe_code)}</b> ${esc(t.recipe_title || '')}<br><small>${esc(t.origin)}</small></td><td>${esc(label(t.state))}${t.error_code ? `<br><small>${esc(t.error_code)}</small>` : ''}${t.rejection_reason ? `<br><small>${esc(t.rejection_reason)}</small>` : ''}</td><td>${t.total ?? t.visual_score ?? '—'}</td><td><small>${esc(when(t.authorized_at))}</small></td></tr>`).join('') || '<tr><td colspan="5" class="empty">Nenhuma tentativa ainda</td></tr>';
      $('[data-pp-jobs]').innerHTML = jobs.items.map((j) => `<tr><td><b>#${esc(j.recipe_code)}</b> ${esc(j.recipe_title)}</td><td>${esc(label(j.state))}${j.last_error ? `<br><small>${esc(j.last_error)}</small>` : ''}</td><td>${j.attempts}</td><td><small>${esc(when(j.updated_at))}</small></td><td>${['pending', 'retry_wait'].includes(j.state) ? act(j, [['bloquear', 'Bloquear']]) : j.state === 'failed' ? act(j, [['reabrir', 'Reabrir']]) : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Fila vazia (os trabalhos são criados quando o ChatGPT pede a próxima foto)</td></tr>';
      $('[data-pp-errors]').innerHTML = rep.erros_recentes.map((e) => `<li><small>${esc(when(e.quando))}</small> — ${esc(e.detalhe || e.evento)}</li>`).join('') || '<li>Nenhum erro recente 🎉</li>';
    } catch (e) { toast(e.message); }
  }

  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-pp-act]');
    try {
      if (b) { await api(`/producao-fotos/trabalhos/${encodeURIComponent(b.dataset.id)}/acao`, { method: 'POST', body: { acao: b.dataset.ppAct } }); toast('Feito'); return load(); }
      if (e.target.closest('[data-pp-pause]')) { const motivo = prompt('Motivo da pausa (opcional):') ?? null; if (motivo === null) return; await api('/producao-fotos/pausar', { method: 'POST', body: { motivo } }); toast('Produção pausada'); return load(); }
      if (e.target.closest('[data-pp-resume]')) { await api('/producao-fotos/retomar', { method: 'POST' }); toast('Produção retomada'); return load(); }
      if (e.target.closest('[data-pp-recover]')) { const r = await api('/producao-fotos/recuperar', { method: 'POST' }); toast(`${r.reservas_expiradas} recuperado(s), ${r.puladas} pulado(s)`); return load(); }
    } catch (err) { toast(err.message); }
  });
  filter.addEventListener('change', load);
  load();
  setInterval(() => { if (!document.hidden) load(); }, 30000);

  // ---------------- motor universal (v2)
  const V2 = '/producao-fotos/v2';
  const UST = { queued: 'Na fila', reserved: 'Reservada', authorized: 'Autorizada', generating: 'Gerando', awaiting_upload: 'Aguardando arquivo', generation_unknown: 'Geração desconhecida', receiving: 'Recebendo', received: 'Recebida', awaiting_review: 'Aguardando avaliação', approved: 'Aprovada', rejected: 'Reprovada', processing: 'Processando', publishing: 'Publicando', published: 'Publicada', retry_wait: 'Nova tentativa', failed: 'Falhou', expired: 'Expirada', cancelled: 'Cancelada', manual_review: 'Revisão manual' };
  let pendingById = {};
  let providersById = {};
  const POLICY_NUM = ['limite_geracoes', 'janela_horas', 'intervalo_minimo_segundos', 'concorrencia', 'custo_centavos', 'orcamento_diario_centavos', 'orcamento_mensal_centavos', 'falhas_para_pausar', 'pausa_minutos'];
  const POLICY_BOOL = ['ativo', 'cota_ativa', 'protecao_falhas'];
  async function loadEngine() {
    if (!$('[data-pe-stats]')) return;
    try {
      const [pend, ops, provs, conf, diag] = await Promise.all([api(`${V2}/pendentes`, { method: 'POST', body: { limite: 60 } }), api(`${V2}/operacoes?limite=30`), api(`${V2}/fornecedores-status`), api(`${V2}/configuracao`), api(`${V2}/diagnostico`)]);
      const g = pend.grupos;
      $('[data-pe-stats]').innerHTML = [[g.aguardando_arquivo, 'Aguardando arquivo'], [g.aguardando_avaliacao, 'Aguardando avaliação'], [g.processando + g.publicando, 'Processando / publicando'], [g.aguardando_geracao, 'Gerações autorizadas'], [g.nova_tentativa, 'Nova tentativa'], [g.revisao, 'Revisão / falhas'], [diag.componentes.registro_fornecedores.disponiveis_para_gerar, 'Fornecedores disponíveis'], [provs.itens.reduce((a, p) => a + (p.contadores_7_dias.publicadas || 0), 0), 'Publicadas (7 dias)']]
        .map(([b, s2]) => `<div class="stat"><b>${esc(String(b ?? 0))}</b><span>${esc(s2)}</span></div>`).join('');
      const w = diag.componentes.worker;
      $('[data-pe-worker]').innerHTML = `Worker: <b>${w.neste_processo ? 'ativo' : 'parado'}</b> · último sinal há ${w.ultimo_heartbeat_segundos ?? '—'} s · ${w.processadas} operação(ões) processada(s)${w.leases_vencidos ? ` · ⚠️ ${w.leases_vencidos} lease(s) vencido(s)` : ''}${w.ultimo_erro ? ` · último erro: ${esc(w.ultimo_erro)}` : ''}<br><small>${esc(diag.proxima_acao_recomendada || '')}</small>`;
      $('[data-pe-pending]').innerHTML = pend.itens.map((j) => `<tr><td><b>#${esc(j.codigo_receita)}</b> ${esc(j.titulo)}<br><small>${esc(j.fornecedor || '')}</small></td><td>${esc(UST[j.estado] || j.estado)} <small>(${j.progresso}%)</small></td><td><small>${j.arquivo?.recebido ? `arquivo ${esc(j.arquivo.sha256.slice(0, 10))}…` : 'sem arquivo'}${j.avaliacao ? `<br>${esc(j.avaliacao.resultado)} ${j.avaliacao.nota_total}` : ''}</small></td><td><small>${j.operacao ? `${esc(j.operacao.tipo)}: ${esc(j.operacao.estado)}` : '—'}</small></td><td><small>${esc(j.proxima_acao)}</small>${j.estado === 'awaiting_review' && j.arquivo?.recebido ? `<br><button class="btn btn-ghost btn-sm" data-pe-review-open="${esc(j.trabalho_id)}">Ver e avaliar</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Nada pendente</td></tr>';
      pendingById = Object.fromEntries(pend.itens.map((j) => [j.trabalho_id, j]));
      $('[data-pe-ops]').innerHTML = ops.items.map((o) => `<tr><td><small>${esc(o.id)}</small><br>${esc(o.kind)}</td><td>#${esc(o.recipe_code || '')} ${esc(o.recipe_title || '')}</td><td>${esc(o.state)}</td><td>${o.runs}</td><td><small>${esc(o.error_code || '')} ${esc(o.error_message || '')}</small></td><td><small>${esc(when(o.created_at))}</small></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Nenhuma operação ainda</td></tr>';
      providersById = Object.fromEntries(provs.itens.map((p) => [p.id, p]));
      const CIR = { CLOSED: 'normal', OPEN: 'em pausa preventiva', HALF_OPEN: 'tentativa de teste', DISABLED: 'proteção desligada' };
      $('[data-pe-providers]').innerHTML = provs.itens.map((p) => {
        const pol = p.politica; const c = p.contadores_7_dias;
        const sit = !p.ativo ? 'desativado' : p.pausa_administrativa ? `pausado pelo administrador${p.pausa_administrativa.motivo ? `: ${esc(p.pausa_administrativa.motivo)}` : ''}${p.pausa_administrativa.ate ? ` (até ${esc(when(p.pausa_administrativa.ate))})` : ''}` : `${esc(p.circuito.estado)} — ${esc(CIR[p.circuito.estado] || '')}${p.circuito.ate ? ` até ${esc(when(p.circuito.ate))}` : ''}`;
        const cota = p.cota.ativa === false ? 'sem cota artificial' : `${p.cota.usadas}/${p.cota.limite} em ${p.cota.janela_horas} h${p.cota.grupo ? ` (grupo ${esc(p.cota.grupo)})` : ''}`;
        return `<tr><td><b>${esc(p.id)}</b><br><small>${esc(p.nome)} · ${esc(pol.modalidade)}${p.credencial_configurada === false ? ' · ⚠️ credencial não definida' : ''}</small></td>
          <td>${p.disponivel_para_gerar ? '✅ ' : '⛔ '}${sit}${p.ultima_falha ? `<br><small>última falha: ${esc(p.ultima_falha.codigo)} (${esc(p.ultima_falha.tipo)}) ${esc(when(p.ultima_falha.quando))} · ${p.circuito.falhas_seguidas} seguida(s)</small>` : ''}</td>
          <td><small>${cota}${pol.intervalo_minimo_segundos ? ` · intervalo ${pol.intervalo_minimo_segundos} s` : ''}${pol.concorrencia ? ` · concorrência ${pol.concorrencia}` : ''}<br>${pol.protecao_falhas ? `pausa ${pol.pausa_minutos} min após ${pol.falhas_para_pausar} falhas (${esc(pol.recuperacao.replace('_', ' '))})` : 'sem pausa por falhas'} · ${esc(pol.contabilizacao.replaceAll('_', ' '))}</small></td>
          <td><small>${c.autorizacoes} autorizações · ${c.geracoes_efetivas} geradas · ${c.falhas} falhas (${c.nao_iniciadas} não iniciadas, ${c.liberadas} liberadas) · ${c.resultado_desconhecido} desconhecidas · ${c.imagens_recebidas} recebidas · ${c.publicadas} publicadas${c.custo_conhecido_centavos ? ` · ${c.custo_conhecido_centavos}¢` : ''}${c.tempo_medio_segundos != null ? ` · ${Math.round(c.tempo_medio_segundos / 60)} min em média` : ''}</small></td>
          <td>${p.pausa_administrativa || p.circuito.estado === 'OPEN' || p.circuito.estado === 'HALF_OPEN' ? `<button class="btn btn-ghost btn-sm" data-pe-prov-resume="${esc(p.id)}">Retomar</button>` : `<button class="btn btn-ghost btn-sm" data-pe-prov-pause="${esc(p.id)}">Pausar</button>`} <button class="btn btn-ghost btn-sm" data-pe-prov-edit="${esc(p.id)}">Política</button></td></tr>`;
      }).join('');
      const form = $('[data-pe-settings]');
      if (!form.dataset.ready) {
        form.dataset.ready = '1';
        form.innerHTML = `${Object.entries(conf.configuracao).map(([k, v]) => `<label class="field"><span>${esc(k.replaceAll('_', ' '))}</span><input name="${esc(k)}" type="number" value="${esc(String(v))}" min="${conf.limites_aceitos[k][0]}" max="${conf.limites_aceitos[k][1]}"></label>`).join('')}<div><button class="btn btn-primary">Salvar limites</button></div>`;
      }
    } catch (e) { toast(e.message); }
  }
  document.addEventListener('submit', async (e) => {
    const f = e.target;
    try {
      if (f.matches('[data-pe-review]')) { // avaliação independente de uma imagem já recebida (vinculada ao SHA-256 do arquivo)
        e.preventDefault();
        const notas = Object.fromEntries(['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'].map((k) => [k, Number(f[`n_${k}`].value)]));
        const rejeicoes = Object.fromEntries([...f.querySelectorAll('input[name^="h_"]')].filter((i) => i.checked).map((i) => [i.name.slice(2), true]));
        const ids = { trabalho_id: f.trabalho_id.value, tentativa_id: f.tentativa_id.value };
        const r = await api(`${V2}/avaliacao`, { method: 'POST', body: { ...ids, avaliador: 'independente', arquivo_sha256: f.arquivo_sha256.value, notas, nota_total: Object.values(notas).reduce((a, n) => a + n, 0), fidelidade_confirmada: f.fidelidade_confirmada.checked, rejeicoes_obrigatorias: rejeicoes, justificativa: f.justificativa.value, idempotency_key: `painel-aval-${ids.tentativa_id}` } });
        if (r.estado === 'approved') { await api(`${V2}/publicar`, { method: 'POST', body: { ...ids, idempotency_key: `painel-pub-${ids.tentativa_id}` } }); toast('Aprovada: o worker vai publicar'); } else toast(`Avaliação registrada: ${UST[r.estado] || r.estado}`);
        f.hidden = true; f.reset(); return loadEngine();
      }
      if (f.matches('[data-pe-policy]')) {
        e.preventDefault();
        const body = { grupo_cota: f.grupo_cota.value.trim(), recuperacao: f.recuperacao.value, contabilizacao: f.contabilizacao.value, cliente_identificado_por: f.cliente_identificado_por.value.trim() };
        for (const k of POLICY_NUM) body[k] = Number(f[k].value || 0);
        for (const k of POLICY_BOOL) body[k] = f[k].checked;
        const r = await api(`${V2}/fornecedores/${encodeURIComponent(f.id.value)}/politica`, { method: 'PUT', body });
        toast(`Política salva (${Object.keys(r.alteracoes).length} alteração(ões))`); f.hidden = true; return loadEngine();
      }
      if (f.matches('[data-pe-settings]')) {
        e.preventDefault();
        const body = Object.fromEntries([...new FormData(f)].map(([k, v]) => [k, Number(v)]));
        await api(`${V2}/configuracao`, { method: 'PUT', body }); toast('Limites salvos'); return loadEngine();
      }
      if (f.matches('[data-pe-provider]')) {
        e.preventDefault();
        let body; try { body = JSON.parse(f.json.value); } catch { return toast('JSON inválido'); }
        await api(`${V2}/fornecedores`, { method: 'POST', body }); toast('Fornecedor salvo'); return loadEngine();
      }
      if (f.matches('[data-pe-manual]')) {
        e.preventDefault();
        const file = f.foto.files[0];
        if (!file) return toast('Escolha a foto');
        const dados = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = no; r.readAsDataURL(file); });
        const notas = Object.fromEntries(['fidelidade', 'realismo', 'texturas', 'aparencia_apetitosa', 'iluminacao', 'composicao', 'ausencia_artefatos'].map((k) => [k, Number(f[`n_${k}`].value)]));
        const total = Object.values(notas).reduce((s2, n) => s2 + n, 0);
        const r = await api(`${V2}/manual`, { method: 'POST', body: { codigo_receita: f.codigo_receita.value.trim(), fonte: { tipo: 'base64', dados }, avaliacao: { notas, nota_total: total, fidelidade_confirmada: f.fidelidade_confirmada.checked, rejeicoes_obrigatorias: {}, justificativa: f.justificativa.value } } });
        toast(r.avaliacao?.resultado === 'aprovada' ? 'Foto aprovada: o worker vai publicar' : `Foto registrada (${UST[r.estado] || r.estado})`);
        f.reset(); return loadEngine();
      }
    } catch (err) { toast(err.message); }
  });
  document.addEventListener('click', (e) => {
    const f = $('[data-pe-review]');
    if (e.target.closest('[data-pe-review-cancel]')) { f.hidden = true; return; }
    const b = e.target.closest('[data-pe-review-open]');
    if (!b) return;
    const j = pendingById[b.dataset.peReviewOpen];
    if (!j) return;
    f.reset(); f.hidden = false;
    f.trabalho_id.value = j.trabalho_id; f.tentativa_id.value = j.tentativa_id; f.arquivo_sha256.value = j.arquivo.sha256;
    $('[data-pe-review-title]').textContent = `Avaliar #${j.codigo_receita} — ${j.titulo}`;
    const src = `/api/v1/producao-fotos/tentativas/${encodeURIComponent(j.tentativa_id)}/original`;
    $('[data-pe-review-img]').src = src; $('[data-pe-review-link]').href = src;
    f.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  document.addEventListener('click', async (e) => {
    const pause = e.target.closest('[data-pe-prov-pause]');
    const resume = e.target.closest('[data-pe-prov-resume]');
    const edit = e.target.closest('[data-pe-prov-edit]');
    const f = $('[data-pe-policy]');
    if (e.target.closest('[data-pe-policy-cancel]')) { f.hidden = true; return; }
    try {
      if (pause) {
        const motivo = prompt(`Pausar SÓ o fornecedor ${pause.dataset.peProvPause}? Os demais e o recebimento de imagens continuam. Motivo (opcional):`, '');
        if (motivo === null) return;
        await api(`${V2}/fornecedores/${encodeURIComponent(pause.dataset.peProvPause)}/pausar`, { method: 'POST', body: { motivo } }); toast('Fornecedor pausado'); return loadEngine();
      }
      if (resume) { await api(`${V2}/fornecedores/${encodeURIComponent(resume.dataset.peProvResume)}/retomar`, { method: 'POST' }); toast('Fornecedor retomado'); return loadEngine(); }
      if (edit) {
        const p = providersById[edit.dataset.peProvEdit];
        if (!p) return;
        const pol = p.politica;
        f.hidden = false; f.id.value = p.id;
        $('[data-pe-policy-title]').textContent = `Política de ${p.id} — ${p.nome}`;
        for (const k of POLICY_NUM) f[k].value = pol[k] ?? 0;
        for (const k of POLICY_BOOL) f[k].checked = !!pol[k];
        f.grupo_cota.value = pol.grupo_cota || ''; f.recuperacao.value = pol.recuperacao; f.contabilizacao.value = pol.contabilizacao; f.cliente_identificado_por.value = pol.cliente_identificado_por || '';
        f.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (err) { toast(err.message); }
  });
  document.addEventListener('click', async (e) => {
    if (!e.target.closest('[data-pe-reconcile]')) return;
    try { const r = await api(`${V2}/reconciliar`, { method: 'POST' }); toast(`Reconciliado: ${r.operacoes_lease_vencido} operação(ões), ${r.reservas_expiradas} reserva(s)`); loadEngine(); } catch (err) { toast(err.message); }
  });
  loadEngine();
  setInterval(() => { if (!document.hidden) loadEngine(); }, 15000);
})();
