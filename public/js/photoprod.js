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
      root.innerHTML = `<p><span class="chip-state ${running ? '' : 'off'}">${running ? 'Em funcionamento' : st.estado_controlador === 'paused' ? 'Pausada' : 'Pausa automática por falhas'}</span> ${st.motivo ? esc(st.motivo) : ''}</p>
        ${st.alerta ? `<p class="hint">⚠️ ${esc(st.alerta)}</p>` : ''}
        <div class="bar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><i style="width:${Math.min(100, pct)}%"></i></div>
        <p><b>${st.receitas_com_fotografia}</b> de ${st.total_receitas} receitas com foto (${pct}%). Faltam ${st.receitas_pendentes}.</p>
        ${st.trabalhos_ativos.length ? `<p>Em andamento: <b>#${esc(st.trabalhos_ativos[0].recipe_code)}</b> ${esc(st.trabalhos_ativos[0].recipe_title)} — ${esc(label(st.trabalhos_ativos[0].state))} (reserva até ${esc(when(st.trabalhos_ativos[0].reserved_until))})</p>` : ''}`;
      $('[data-pp-stats]').innerHTML = [
        [`${st.saldo_autorizacoes}`, 'Autorizações disponíveis (janela)'],
        [st.saldo_autorizacoes ? 'agora' : when(st.proxima_autorizacao_disponivel), 'Próxima autorização'],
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
  async function loadEngine() {
    if (!$('[data-pe-stats]')) return;
    try {
      const [pend, ops, provs, conf, diag] = await Promise.all([api(`${V2}/pendentes`, { method: 'POST', body: { limite: 60 } }), api(`${V2}/operacoes?limite=30`), api(`${V2}/fornecedores`), api(`${V2}/configuracao`), api(`${V2}/diagnostico`)]);
      const g = pend.grupos;
      $('[data-pe-stats]').innerHTML = [[g.aguardando_arquivo, 'Aguardando arquivo'], [g.aguardando_avaliacao, 'Aguardando avaliação'], [g.processando + g.publicando, 'Processando / publicando'], [g.aguardando_geracao, 'Gerações autorizadas'], [g.nova_tentativa, 'Nova tentativa'], [g.revisao, 'Revisão / falhas'], [diag.componentes.limites.saldo, 'Autorizações disponíveis'], [diag.componentes.limites.saldo ? 'agora' : when(diag.componentes.limites.proxima_autorizacao_disponivel), 'Próxima liberação']]
        .map(([b, s2]) => `<div class="stat"><b>${esc(String(b ?? 0))}</b><span>${esc(s2)}</span></div>`).join('');
      const w = diag.componentes.worker;
      $('[data-pe-worker]').innerHTML = `Worker: <b>${w.neste_processo ? 'ativo' : 'parado'}</b> · último sinal há ${w.ultimo_heartbeat_segundos ?? '—'} s · ${w.processadas} operação(ões) processada(s)${w.leases_vencidos ? ` · ⚠️ ${w.leases_vencidos} lease(s) vencido(s)` : ''}${w.ultimo_erro ? ` · último erro: ${esc(w.ultimo_erro)}` : ''}<br><small>${esc(diag.proxima_acao_recomendada || '')}</small>`;
      $('[data-pe-pending]').innerHTML = pend.itens.map((j) => `<tr><td><b>#${esc(j.codigo_receita)}</b> ${esc(j.titulo)}<br><small>${esc(j.fornecedor || '')}</small></td><td>${esc(UST[j.estado] || j.estado)} <small>(${j.progresso}%)</small></td><td><small>${j.arquivo?.recebido ? `arquivo ${esc(j.arquivo.sha256.slice(0, 10))}…` : 'sem arquivo'}${j.avaliacao ? `<br>${esc(j.avaliacao.resultado)} ${j.avaliacao.nota_total}` : ''}</small></td><td><small>${j.operacao ? `${esc(j.operacao.tipo)}: ${esc(j.operacao.estado)}` : '—'}</small></td><td><small>${esc(j.proxima_acao)}</small>${j.estado === 'awaiting_review' && j.arquivo?.recebido ? `<br><button class="btn btn-ghost btn-sm" data-pe-review-open="${esc(j.trabalho_id)}">Ver e avaliar</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Nada pendente</td></tr>';
      pendingById = Object.fromEntries(pend.itens.map((j) => [j.trabalho_id, j]));
      $('[data-pe-ops]').innerHTML = ops.items.map((o) => `<tr><td><small>${esc(o.id)}</small><br>${esc(o.kind)}</td><td>#${esc(o.recipe_code || '')} ${esc(o.recipe_title || '')}</td><td>${esc(o.state)}</td><td>${o.runs}</td><td><small>${esc(o.error_code || '')} ${esc(o.error_message || '')}</small></td><td><small>${esc(when(o.created_at))}</small></td></tr>`).join('') || '<tr><td colspan="6" class="empty">Nenhuma operação ainda</td></tr>';
      $('[data-pe-providers]').innerHTML = provs.itens.map((p) => `<tr><td><b>${esc(p.id)}</b><br><small>${esc(p.nome)}</small></td><td>${esc(p.tipo)} / ${esc(p.modo)}${p.integracao_direta ? ' <small>(integração direta)</small>' : ''}</td><td>${p.ativo ? 'ativo' : 'desativado'}${p.pago ? `<br><small>pago — ${p.pago_autorizado_por ? 'autorizado' : 'NÃO autorizado'}</small>` : ''}</td><td><small>${p.limite_janela ? `${p.limite_janela} em ${p.janela_horas} h` : 'só o global'}${p.custo_centavos ? ` · ${p.custo_centavos}¢/geração` : ''}</small></td><td><small>${p.credencial_env ? `${esc(p.credencial_env)}: ${p.credencial_configurada ? 'definida' : 'NÃO definida'}` : '—'}</small></td></tr>`).join('');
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
    if (!e.target.closest('[data-pe-reconcile]')) return;
    try { const r = await api(`${V2}/reconciliar`, { method: 'POST' }); toast(`Reconciliado: ${r.operacoes_lease_vencido} operação(ões), ${r.reservas_expiradas} reserva(s)`); loadEngine(); } catch (err) { toast(err.message); }
  });
  loadEngine();
  setInterval(() => { if (!document.hidden) loadEngine(); }, 15000);
})();
