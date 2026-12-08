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
        [`${st.saldo_autorizacoes}/5`, 'Autorizações disponíveis (6 h)'],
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
      await loadEngine(act);
      $('[data-pp-errors]').innerHTML = rep.erros_recentes.map((e) => `<li><small>${esc(when(e.quando))}</small> — ${esc(e.detalhe || e.evento)}</li>`).join('') || '<li>Nenhum erro recente 🎉</li>';
    } catch (e) { toast(e.message); }
  }

  // ---------------------------------------------------------------- Motor 2.0
  const U = { awaiting_review: 'Aguardando avaliação', approved: 'Aprovada', publishing: 'Publicando', processing: 'Processando', generation_unknown: 'Geração desconhecida', awaiting_upload: 'Aguardando arquivo', receiving: 'Recebendo', reserved: 'Reservada', authorized: 'Autorizada', generating: 'Gerando', manual_review: 'Revisão manual', retry_wait: 'Nova tentativa', queued: 'Na fila' };
  const COMP = { gateway_mcp: 'Gateway MCP', registro_fornecedores: 'Fornecedores', fila_persistente: 'Fila persistente', ingestao_universal: 'Ingestão', armazenamento: 'Armazenamento', validacao_imagens: 'Validação de imagens', worker: 'Worker', publicacao: 'Publicação', recuperacao: 'Recuperação', monitoramento: 'Monitoramento' };
  const money = (c) => (Number(c || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  let providers = [];
  let awaiting = [];
  let limitsLoaded = false;

  async function loadEngine(act) {
    const [dg, pend, ops, prov, lim] = await Promise.all([
      api('/producao-fotos/diagnostico-universal'), api('/producao-fotos/pendencias?limite=30'), api('/producao-fotos/operacoes'),
      api('/producao-fotos/fornecedores'), limitsLoaded ? null : api('/producao-fotos/limites'),
    ]);
    const c = dg.componentes;
    $('[data-pp-comp]').innerHTML = Object.entries(COMP).map(([k, t]) => {
      const x = c[k] || {};
      const extra = k === 'worker' ? `${x.ativo ? 'rodando' : 'parado'} · ${x.operacoes_processadas} op. · heartbeat há ${x.heartbeat_ha_s ?? '—'} s`
        : k === 'fila_persistente' ? Object.entries(x.operacoes_por_estado || {}).map(([s, n]) => `${s}: ${n}`).join(' · ') || 'vazia'
          : k === 'registro_fornecedores' ? (x.ativos || []).join(', ') : k === 'recuperacao' ? `${x.geracoes_desconhecidas} desconhecida(s)` : '';
      return `<div class="${esc(x.estado || '')}"><b>${x.estado === 'ok' ? '✅' : '⚠️'} ${esc(t)}</b><br><small>${esc(extra)}</small></div>`;
    }).join('') + `<div><b>💰 Custos</b><br><small>hoje ${esc(money(dg.custos?.hoje_centavos))} · mês ${esc(money(dg.custos?.mes_centavos))}</small></div>`;
    $('[data-pp-next]').textContent = dg.proxima_acao_recomendada || '';

    awaiting = pend.grupos.aguardando_avaliacao || [];
    $('[data-pp-awaiting]').innerHTML = awaiting.map((p, i) => `<tr><td>${p.tentativa_id ? `<a href="/api/v1/producao-fotos/tentativas/${esc(p.tentativa_id)}/original" target="_blank" rel="noopener"><img src="/api/v1/producao-fotos/tentativas/${esc(p.tentativa_id)}/original" alt="" loading="lazy"></a>` : '—'}</td><td><b>#${esc(p.codigo_receita)}</b> ${esc(p.titulo)}<br><small>${esc(U[p.estado_universal] || p.estado_universal)}</small></td><td>${esc(p.fornecedor || '—')}</td><td><button class="btn btn-ghost btn-sm" data-pp-review-open="${i}">Avaliar</button></td></tr>`).join('') || '<tr><td colspan="4" class="empty">Nenhuma imagem aguardando avaliação</td></tr>';

    $('[data-pp-ops]').innerHTML = ops.items.slice(0, 40).map((o) => `<tr><td>${esc(o.kind)}<br><small>${esc(o.id)}</small></td><td>${esc(o.state)}<br><small>${esc(when(o.finished_at || o.next_run_at || o.created_at))}</small></td><td>${o.tries}/${o.max_tries}</td><td><small>${esc(o.error_code || '')}${o.error_message ? ` — ${esc(o.error_message)}` : ''}</small></td><td>${o.state === 'failed' && o.kind === 'publicar' ? `<button class="btn btn-ghost btn-sm" data-pp-op="reenviar" data-id="${esc(o.id)}">Reenviar</button>` : ''}${['queued', 'retry_wait'].includes(o.state) ? `<button class="btn btn-ghost btn-sm" data-pp-op="cancelar" data-id="${esc(o.id)}">Cancelar</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="5" class="empty">Nenhuma operação</td></tr>';

    providers = prov.items;
    const fails = Object.fromEntries((dg.fornecedores || []).map((p) => [p.id, p]));
    $('[data-pp-providers]').innerHTML = providers.map((p, i) => `<tr><td><b>${esc(p.nome)}</b><br><small>${esc(p.id)} · ${esc(p.tipo)}${p.pago ? ' · pago' : ''}</small></td><td>${esc(p.modalidade)}</td><td>${p.ativo ? (fails[p.id]?.utilizavel ? 'Ativo' : `Ativo, mas indisponível<br><small>${esc(fails[p.id]?.motivo || '')}</small>`) : 'Desligado'}${p.segredo_configurado ? '<br><small>🔑 chave configurada</small>' : ''}</td><td>${fails[p.id]?.falhas_7_dias ?? 0}</td><td><button class="btn btn-ghost btn-sm" data-pp-provider-open="${i}">Configurar</button></td></tr>`).join('');

    if (lim) {
      limitsLoaded = true;
      const T = { limite_global: 'Autorizações por janela', janela_horas: 'Janela (horas)', limite_por_conta: 'Por conta (0 = sem limite)', concorrencia: 'Gerações simultâneas', intervalo_minimo_min: 'Intervalo mínimo (min)', orcamento_diario_centavos: 'Orçamento diário (centavos)', orcamento_mensal_centavos: 'Orçamento mensal (centavos)', max_tentativas: 'Máximo de tentativas por receita', espera_avaliacao_h: 'Espera por avaliação (h)' };
      $('[data-pp-limits]').innerHTML = Object.keys(lim.padrao).map((k) => `<label class="field"><span>${esc(T[k] || k)}</span><input type="number" min="0" name="${esc(k)}" value="${esc(String(lim.limites[k] ?? lim.padrao[k]))}"></label>`).join('')
        + `<label class="field"><span>Fornecedor automático (vazio = desligado)</span><select name="automatico_fornecedor"><option value="">— desligado —</option>${providers.filter((p) => p.modalidade === 'integrado').map((p) => `<option value="${esc(p.id)}" ${lim.limites.automatico_fornecedor === p.id ? 'selected' : ''}>${esc(p.nome)}</option>`).join('')}</select></label>
        <div><button class="btn btn-primary">Salvar limites</button></div>`;
    }
    void act;
  }

  const rf = $('[data-pp-review-form]');
  const total = () => [...rf.querySelectorAll('input[name^="n_"]')].reduce((a, i) => a + (parseInt(i.value, 10) || 0), 0);
  rf.addEventListener('input', () => { $('[data-pp-total]').textContent = total(); });
  rf.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(rf);
    const notas = {};
    const rej = {};
    for (const [k, v] of f) { if (k.startsWith('n_')) notas[k.slice(2)] = parseInt(v, 10); if (k.startsWith('h_')) rej[k.slice(2)] = true; }
    try {
      const r = await api('/producao-fotos/avaliar-imagem', { method: 'POST', body: { tentativa_id: f.get('tentativa_id'), sha256_arquivo: f.get('sha256_arquivo'), notas, nota_total: total(), fidelidade_confirmada: f.get('fidelidade_confirmada') === 'on', rejeicoes_obrigatorias: rej, justificativa: f.get('justificativa'), solicitar_publicacao: true } });
      toast(r.estado === 'approved' || r.operacao_id ? 'Aprovada — o worker vai publicar' : `Registrada: ${r.resultado || r.estado}`);
      rf.hidden = true; rf.reset(); load();
    } catch (err) { toast(err.message); }
  });

  const pf = $('[data-pp-provider-form]');
  pf.addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = new FormData(pf);
    const body = {};
    for (const k of ['nome', 'endpoint', 'endpoint_consulta', 'modelo', 'resolucao', 'timeout_s', 'custo_por_imagem_centavos', 'custo_maximo_centavos', 'limite', 'janela_horas', 'parametros']) body[k] = f.get(k);
    for (const k of ['chave_api', 'segredo_webhook']) if (f.get(k)) body[k] = f.get(k);
    body.ativo = f.get('ativo') === 'on';
    if (!pf.querySelector('[data-pp-paid-only]').hidden) body.autorizar_custos = f.get('autorizar_custos') === 'on';
    try { await api(`/producao-fotos/fornecedores/${encodeURIComponent(f.get('id'))}`, { method: 'PUT', body }); toast('Fornecedor salvo'); pf.hidden = true; pf.reset(); load(); } catch (err) { toast(err.message); }
  });

  $('[data-pp-limits]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    try { await api('/producao-fotos/limites', { method: 'PUT', body }); toast('Limites salvos'); limitsLoaded = false; load(); } catch (err) { toast(err.message); }
  });

  $('[data-pp-attach]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const file = form.arquivo.files[0];
    if (!file) return;
    if (file.size > 20 * 1024 * 1024) { toast('Arquivo maior que 20 MB'); return; }
    const b64 = await new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = () => no(new Error('Não consegui ler o arquivo')); r.readAsDataURL(file); });
    try {
      const r = await api('/producao-fotos/anexar', { method: 'POST', body: { codigo_receita: form.codigo_receita.value.trim(), fonte: { tipo: 'base64', dados: b64, mime_type: file.type, nome_arquivo: file.name } } });
      toast(`Anexada a #${r.codigo_receita || form.codigo_receita.value} — agora avalie a imagem`); form.reset(); load();
    } catch (err) { toast(err.message); }
  });

  document.addEventListener('click', async (e) => {
    const ro = e.target.closest('[data-pp-review-open]');
    if (ro) {
      const p = awaiting[Number(ro.dataset.ppReviewOpen)];
      rf.reset(); rf.hidden = false;
      rf.tentativa_id.value = p.tentativa_id; rf.sha256_arquivo.value = p.sha256 || '';
      $('[data-pp-review-title]').textContent = `Avaliar #${p.codigo_receita} — ${p.titulo}`;
      $('[data-pp-total]').textContent = '0';
      rf.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (e.target.closest('[data-pp-review-cancel]')) { rf.hidden = true; return; }
    const po = e.target.closest('[data-pp-provider-open]');
    if (po) {
      const p = providers[Number(po.dataset.ppProviderOpen)];
      pf.reset(); pf.hidden = false;
      $('[data-pp-provider-title]').textContent = `${p.nome} (${p.tipo})`;
      pf.elements.id.value = p.id;
      for (const k of ['nome', 'endpoint', 'endpoint_consulta', 'modelo', 'resolucao', 'timeout_s', 'custo_por_imagem_centavos', 'custo_maximo_centavos']) if (pf[k]) pf[k].value = p[k] ?? '';
      pf.limite.value = p.limites?.limite ?? 0; pf.janela_horas.value = p.limites?.janela_horas ?? 6;
      pf.parametros.value = Object.keys(p.parametros || {}).length ? JSON.stringify(p.parametros, null, 2) : '';
      pf.ativo.checked = !!p.ativo; pf.autorizar_custos.checked = !!p.custo_autorizado;
      pf.querySelector('[data-pp-paid-only]').hidden = !p.pago;
      pf.chave_api.placeholder = p.segredo_configurado ? '•••••• (configurada)' : '';
      pf.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (e.target.closest('[data-pp-provider-cancel]')) { pf.hidden = true; return; }
    const op = e.target.closest('[data-pp-op]');
    if (op) {
      try { await api(`/producao-fotos/operacoes/${encodeURIComponent(op.dataset.id)}/${op.dataset.ppOp}`, { method: 'POST' }); toast('Feito'); load(); } catch (err) { toast(err.message); }
      return;
    }
    if (e.target.closest('[data-pp-reconcile]')) {
      try { const r = await api('/producao-fotos/reconciliar', { method: 'POST', body: { aplicar: true } }); toast(r.resumo || 'Reconciliação concluída'); load(); } catch (err) { toast(err.message); }
      return;
    }
  });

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
})();
