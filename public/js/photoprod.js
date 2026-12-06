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
})();
