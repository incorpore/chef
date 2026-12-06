/* Chef — Painel → Fotos das receitas → Padrão das imagens e marca-d'água (com prévia) */
(() => {
  'use strict';
  const { $, $$, toast, api } = window.Chef;
  const box = $('[data-img-std]');
  if (!box) return;
  const f = $('[data-img-std-form]', box);
  const img = $('[data-img-preview]', box);
  const KEYS = ['imgWatermark', 'imgWatermarkOpacity', 'imgWatermarkScale', 'imgWatermarkPosition', 'imgWatermarkMargin', 'imgWatermarkDiagonal', 'imgTargetWidth', 'imgTargetHeight', 'imgQuality', 'imgMaxInputMb'];
  const refreshPreview = () => { img.src = `/api/v1/imagens/previa-marca?t=${Date.now()}`; };
  const paintOut = () => $$('[data-out]', box).forEach((o) => { o.textContent = f[o.dataset.out].value; });
  const logoStatus = (v) => { $('[data-img-logo-status]', box).textContent = v === 'svg' ? 'Logo próprio (SVG) em uso.' : v ? 'Logo próprio (PNG) em uso.' : 'Marca padrão (chapéu de cozinheiro + JF).'; };
  async function load() {
    const s = await api('/settings');
    for (const k of KEYS) { if (f[k].type === 'checkbox') f[k].checked = !!s[k]; else f[k].value = s[k]; }
    logoStatus(s.imgWatermarkLogo);
    paintOut();
    refreshPreview();
  }
  const values = () => Object.fromEntries(KEYS.map((k) => [k, f[k].type === 'checkbox' ? f[k].checked : f[k].value]));
  let t = null;
  // Ajustes aparecem na prévia logo depois de mexer (salva sozinho após meio segundo)
  f.addEventListener('input', () => {
    paintOut();
    clearTimeout(t);
    t = setTimeout(async () => { try { await api('/settings', { method: 'PUT', body: values() }); refreshPreview(); } catch { /* o botão Salvar mostra o erro */ } }, 500);
  });
  f.addEventListener('submit', async (e) => {
    e.preventDefault();
    try { await api('/settings', { method: 'PUT', body: values() }); toast('✅ Salvo'); load(); } catch (err) { toast(`⚠️ ${err.message}`); }
  });
  $('[data-img-logo]', box).addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      if (/svg/.test(file.type) || /\.svg$/i.test(file.name)) {
        await api('/imagens/marca-logo', { method: 'PUT', body: { svg: await file.text() } });
      } else {
        const fd = new FormData();
        fd.append('files', file);
        const up = await api('/uploads', { method: 'POST', body: fd });
        await api('/settings', { method: 'PUT', body: { imgWatermarkLogo: up.files[0].url } });
      }
      toast('✅ Logo atualizado');
      load();
    } catch (err) { toast(`⚠️ ${err.message}`, 6000); } finally { e.target.value = ''; }
  });
  $('[data-img-logo-reset]', box).addEventListener('click', async () => { await api('/imagens/marca-logo', { method: 'DELETE' }); toast('Marca padrão restaurada'); load(); });
  load().catch((err) => toast(`⚠️ ${err.message}`));
})();
