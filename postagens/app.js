import { drawArt, loadPhoto, toBase64 } from '/postagens/art.js';

const app = document.getElementById('app');
const nav = document.getElementById('nav');
let cleanup = () => {}, dirty = false, view = 0;

function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
  return el;
}

let toastTimer;
function toast(text) {
  const t = document.getElementById('toast');
  t.textContent = text; t.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('on'), 5000);
}

async function api(method, path, body) {
  let r;
  try {
    r = await fetch('/postagens/api' + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
  } catch { throw new Error('Sem conexão. Verifique a internet e tente de novo.'); }
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/login') { loginScreen(); throw new Error('Entre de novo com a senha.'); }
  if (!r.ok) throw new Error(data.error || 'Algo deu errado. Tente de novo.');
  return data;
}

/** Botão que trava enquanto trabalha, para evitar toque duplo. */
function button(label, cls, run, busy = 'Aguarde…') {
  const b = h('button', { type: 'button', className: cls, onclick: async () => {
    b.disabled = true; b.textContent = busy;
    try { await run(); } catch (e) { toast(e.message); }
    finally { b.disabled = false; b.textContent = label; }
  } }, label);
  return b;
}

const show = (...kids) => { app.replaceChildren(...kids.flat().filter(Boolean)); };
const go = hash => { if (location.hash === hash) route(); else location.hash = hash; };
const shift = (day, n) => { const d = new Date(day + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const dayName = (day, today) => {
  const date = new Date(day + 'T12:00:00Z').toLocaleDateString('pt-BR', { day: 'numeric', month: 'long', timeZone: 'UTC' });
  if (day === today) return `Hoje, ${date}`;
  if (day === shift(today, 1)) return `Amanhã, ${date}`;
  if (day === shift(today, -1)) return `Ontem, ${date}`;
  return date;
};

/** Junta os stories do mesmo horário. */
function groups(posts) {
  const map = new Map();
  for (const p of posts) map.set(p.grp, [...(map.get(p.grp) || []), p]);
  return [...map.values()];
}
const worst = posts => ['failed', 'uncertain', 'late', 'publishing', 'scheduled', 'published'].find(s => posts.some(p => p.igStatus === s));
const plural = n => (n === 1 ? '1 foto' : `${n} fotos`);

function status(posts) {
  const fixed = {
    scheduled: ['Programado', ''], publishing: ['Publicando…', ''], failed: ['Instagram falhou', 'bad'],
    uncertain: ['Confira o Instagram', 'bad'], late: ['Passou do horário', 'bad'],
  }[worst(posts)];
  if (fixed) return fixed;
  const { waSent, fbSent } = posts[0];
  if (waSent && fbSent) return ['Tudo enviado', 'good'];
  if (waSent) return ['Falta o Facebook', 'todo'];
  if (fbSent) return ['Falta o WhatsApp', 'todo'];
  return ['Faltam WhatsApp e Facebook', 'todo'];
}

function row(posts, extra) {
  const [text, cls] = status(posts), p = posts[0];
  return h('a', { className: `row ${cls}`, href: `#/post/${p.grp}` },
    h('span', { className: 'time' }, p.time),
    h('span', { className: 'what' }, h('strong', {}, text), h('span', {}, ([p.season, p.theme].filter(Boolean).map(x => `${x}, `).join('')) + (extra || plural(posts.length)))),
    h('span', { className: 'thumbs' }, posts.slice(0, 3).map(x => h('img', { src: `/postagens/media/${x.image}`, alt: '', loading: 'lazy' }))));
}

/* ---------- Entrar ---------- */
async function loginScreen() {
  cleanup(); cleanup = () => {}; view++; dirty = false; nav.hidden = true;
  const pass = h('input', { type: 'password', id: 'pass', autocomplete: 'current-password', required: true });
  const code = h('input', { id: 'code', inputMode: 'numeric', autocomplete: 'one-time-code', maxLength: 7, required: true });
  const err = h('p', { className: 'error', role: 'alert' });
  const mine = view;
  const { code: needsCode } = await api('GET', '/session').catch(() => ({ code: true }));
  if (mine !== view) return;
  show(h('form', { className: 'login', onsubmit: async e => {
    e.preventDefault(); err.textContent = '';
    try { await api('POST', '/login', { password: pass.value, code: needsCode ? code.value : undefined }); route(); } catch (x) { err.textContent = x.message; }
  } }, h('h1', {}, 'Bella Maria'), h('label', { htmlFor: 'pass' }, 'Senha'), pass,
    needsCode && [h('label', { htmlFor: 'code' }, 'Código de 6 números'), code, h('p', { className: 'note' }, 'Está no app Senhas do iPhone da loja.')], err, h('button', { className: 'primary' }, 'Entrar')));
}

/* ---------- Dia ---------- */
const isPhone = /iPhone|iPad/.test(navigator.userAgent);
const canPush = 'PushManager' in window && 'serviceWorker' in navigator && 'Notification' in window;

async function dayScreen(mine, day) {
  const [d, { photos, perDay, seasons }] = await Promise.all([api('GET', '/day' + (day ? `?day=${day}` : '')), api('GET', '/photos')]);
  // Não apaga um aviso de foto com problema antes de a pessoa ler.
  if (mine !== view || dirty || document.querySelector('.drop li')) return;
  const now = `${d.now.day} ${d.now.time}`;
  const rows = d.slots.filter(t => !d.posts.some(p => p.kind === 'slot' && p.time === t)).map(time => ({ time }))
    .concat(groups(d.posts).map(posts => ({ time: posts[0].time, posts })))
    .sort((a, b) => a.time.localeCompare(b.time))
    .map(x => {
      if (x.posts) return row(x.posts, x.posts[0].kind === 'slot' && x.posts.length < d.perSlot && worst(x.posts) === 'scheduled' ? `${x.posts.length} de ${d.perSlot} fotos` : '');
      if (`${d.day} ${x.time}` <= now) return h('div', { className: 'row past' }, h('span', { className: 'time' }, x.time), h('span', { className: 'what' }, 'Sem post'));
      return h('a', { className: 'row empty', href: `#/novo/${d.day}/${x.time}` }, h('span', { className: 'time' }, x.time), h('span', { className: 'what' }, h('strong', {}, 'Escolher fotos')));
    });
  show(
    h('header', { className: 'days' },
      h('a', { href: `#/dia/${shift(d.day, -1)}`, 'aria-label': 'Dia anterior' }, '‹'),
      h('h1', {}, dayName(d.day, d.now.day)),
      h('a', { href: `#/dia/${shift(d.day, 1)}`, 'aria-label': 'Próximo dia' }, '›')),
    !photos.length && h('section', { className: 'start' }, h('h2', {}, 'Comece colocando as fotos'),
      h('p', {}, `Escolha o tema e as fotos dele, um tema de cada vez. O sistema programa ${d.perSlot} do mesmo tema em cada horário, ${perDay} por dia.`), uploader(mine, photos, seasons)),
    (canPush ? Notification.permission === 'default' : isPhone) && h('a', { className: 'hint', href: '#/ajustes' }, 'Ative os avisos para ser lembrado em cada horário'),
    h('div', { className: 'rows' }, rows),
    d.day === d.now.day && h('a', { className: 'button secondary', href: '#/novo' }, 'Publicar algo agora'));
}

/* ---------- Criar ---------- */
const MAX = 5;
function newScreen(_mine, day, time) {
  const group = crypto.randomUUID();
  let chosen = [];
  const strip = h('div', { className: 'strip' });
  const error = h('p', { className: 'error', role: 'alert' });
  const input = h('input', { type: 'file', id: 'photo', accept: 'image/*', multiple: true, className: 'visually-hidden', onchange: async () => {
    const files = [...input.files];
    if (!files.length) return;
    error.textContent = files.length > MAX ? `São até ${MAX} fotos por vez. Usei as ${MAX} primeiras.` : '';
    const next = [];
    for (const f of files.slice(0, MAX)) {
      try {
        const canvas = h('canvas', { className: 'art', role: 'img', 'aria-label': f.name });
        drawArt(canvas, await loadPhoto(f)); next.push({ id: crypto.randomUUID(), canvas });
      } catch (e) { error.textContent += ` ${f.name}: ${e.message}`; }
    }
    input.value = '';
    if (!next.length) return;
    chosen = next; dirty = true; strip.replaceChildren(...chosen.map(c => c.canvas));
    pick.textContent = 'Trocar fotos'; pick.className = 'button secondary'; actions.hidden = false;
  } });
  const pick = h('label', { htmlFor: 'photo', className: 'button primary' }, 'Escolher fotos');
  const save = async kind => {
    // Se a conexão cair no meio, tocar de novo continua de onde parou, sem repetir.
    let grp;
    for (const c of chosen) ({ group: grp } = await api('POST', '/posts', { id: c.id, group, kind, day, time, image: toBase64(c.canvas) }));
    dirty = false;
    if (kind === 'slot') { toast(`Programado para as ${time}.`); return go(`#/dia/${day}`); }
    await api('POST', `/groups/${grp}/publish`, {});
    go(`#/post/${grp}`);
  };
  const actions = h('div', { className: 'actions', hidden: true },
    time ? button(`Programar para ${time}`, 'primary', () => save('slot'), 'Programando…') : button('Publicar agora', 'primary', () => save('now'), 'Publicando…'));
  show(h('header', { className: 'back' }, h('a', { href: day ? `#/dia/${day}` : '#/', 'aria-label': 'Voltar' }, '‹'),
    h('h1', {}, time ? `Fotos das ${time}` : 'Publicar agora')),
  h('p', { className: 'note' }, `Escolha até ${MAX} fotos.`),
  h('div', { className: 'stage' }, strip, input, pick, error, actions));
}

/* ---------- Post ---------- */
const IG = {
  scheduled: 'Sai sozinho no horário', publishing: 'Publicando…', published: 'Publicado (simulado)',
  failed: 'Não saiu', uncertain: 'Não deu para confirmar se saiu. Olhe seus stories antes de reenviar.', late: 'O horário passou com o sistema parado',
};

async function postScreen(mine, grp) {
  let { posts } = await api('GET', `/groups/${grp}`);
  // As imagens precisam estar prontas antes do toque: o iPhone só abre o menu de envio na hora do toque.
  let files = [];
  const load = async () => {
    files = (await Promise.all(posts.filter(p => !p.sold).map(async (p, i) => {
      const r = await fetch(`/postagens/media/${p.image}`).catch(() => null);
      return r?.ok ? new File([await r.blob()], `bella-maria-${i + 1}.jpg`, { type: 'image/jpeg' }) : null;
    }))).filter(Boolean);
  };
  await load();
  if (mine !== view) return;
  const left = () => posts.filter(p => !p.sold);
  const ready = () => { if (files.length < left().length) throw new Error('Nem todas as fotos carregaram. Recarregue a página.'); };
  const canShare = () => files.length > 0 && !!navigator.canShare?.({ files });

  const save = async () => {
    ready();
    for (const f of files) {
      const url = URL.createObjectURL(f);
      h('a', { href: url, download: f.name }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      await new Promise(r => setTimeout(r, 300));
    }
  };
  const share = name => async () => {
    ready();
    if (!canShare()) { await save(); return toast(`Fotos salvas. Abra o ${name} e escolha essas fotos.`); }
    try { await navigator.share({ files }); }
    catch (e) { if (e.name !== 'AbortError') throw new Error('O menu de envio não abriu. Use "Salvar fotos".'); }
  };
  const update = (method, path, body) => async () => { ({ posts } = await api(method, path, body)); if (mine === view) render(); };
  const manual = (channel, name, key) => {
    const sent = posts[0][key];
    return h('section', { className: 'channel' },
      h('div', {}, h('h2', {}, name), h('p', {}, sent ? 'Enviado' : left().length ? `Falta enviar ${plural(left().length)}` : 'As fotos deste post já foram vendidas')),
      !sent && left().length > 0 && button(`Enviar no ${name}`, 'primary', share(name), 'Abrindo…'),
      button(sent ? 'Desfazer' : 'Já enviei', 'quiet', update('POST', `/groups/${grp}/sent`, { channel, sent: !sent })));
  };

  const sell = async p => {
    if (!confirm('Marcar como vendido? A foto sai da galeria e dos próximos posts. O que já foi publicado continua nas redes.')) return;
    await api('POST', '/photos/edit', { ids: [p.photoId], sold: true });
    // Sem outra foto do tema, o post programado pode ter ficado vazio.
    const r = await api('GET', `/groups/${grp}`).catch(() => null);
    if (!r) return go(`#/dia/${p.day}`);
    posts = r.posts; await load();
    if (mine === view) { toast('Marcado como vendido.'); render(); }
  };

  function render() {
    const s = worst(posts), day = posts[0].day;
    const waiting = s === 'scheduled' || s === 'publishing';
    const again = { failed: 'Reenviar', uncertain: 'Reenviar', late: 'Publicar agora', scheduled: 'Publicar agora' }[s];
    const done = posts.filter(p => p.igStatus === 'published').length;
    const reason = s === 'failed' ? posts.find(p => p.igError)?.igError : '';
    show(h('header', { className: 'back' }, h('a', { href: `#/dia/${day}`, 'aria-label': 'Voltar' }, '‹'), h('h1', {}, `Post das ${posts[0].time}`)),
      (posts[0].theme || posts[0].season) && h('p', { className: 'note' }, [posts[0].season, posts[0].theme].filter(Boolean).join(', ')),
      h('div', { className: 'strip' }, posts.map((p, i) => h('figure', {},
        h('img', { className: 'art', src: `/postagens/media/${p.image}`, alt: `Foto ${i + 1}` }),
        p.igStatus === 'scheduled' && p.photoId && button('Trocar', 'quiet', async () => { ({ posts } = await api('POST', `/posts/${p.id}/swap`, {})); await load(); if (mine === view) render(); }, '…'),
        p.sold ? h('span', { className: 'soldtag' }, 'Vendido') : p.photoId && s !== 'publishing' && button('Vendido', 'quiet', () => sell(p), '…')))),
      h('section', { className: 'channel' },
        h('div', {}, h('h2', {}, 'Instagram'), h('p', { className: ['failed', 'uncertain', 'late'].includes(s) ? 'error' : '' },
          (done && done < posts.length ? `${done} de ${posts.length} publicadas. ` : '') + IG[s] + (reason ? `: ${reason}` : ''))),
        again && button(again, s === 'scheduled' ? 'quiet' : 'primary', update('POST', `/groups/${grp}/publish`, {}), 'Publicando…')),
      !waiting && manual('whatsapp', 'WhatsApp', 'waSent'),
      !waiting && manual('facebook', 'Facebook', 'fbSent'),
      !waiting && canShare() && h('p', { className: 'note hintline' }, 'O iPhone abre um menu. Escolha nele o WhatsApp ou o Facebook.'),
      h('div', { className: 'more' }, button('Salvar fotos', 'quiet', save),
        s !== 'publishing' && button(s === 'scheduled' ? 'Excluir post' : 'Excluir do histórico', 'quiet danger', async () => {
          if (!confirm(s === 'scheduled' ? 'Excluir este post? O horário fica vazio. As fotos continuam na galeria.' : 'Excluir do histórico? O que já foi publicado continua nas redes.')) return;
          await api('DELETE', `/groups/${grp}`); go(`#/dia/${day}`);
        })));
  }
  render();
  poll(async () => {
    if (!['scheduled', 'publishing'].includes(worst(posts))) return;
    const r = await api('GET', `/groups/${grp}`);
    if (mine === view && worst(r.posts) !== worst(posts)) { posts = r.posts; render(); }
  });
}

/* ---------- Fotos ---------- */
async function sha256(file) {
  const d = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Recebe várias fotos de uma vez, pelo botão ou arrastando. */
const THEMES = ['Chocolates', 'Roupas', 'Roupas de bebê', 'Luvas'];
const themeLabel = t => t || 'Sem tema';
/** Lista de temas com a opção de criar outro. */
function themePicker(id, photos) {
  const names = [...new Set([...THEMES, ...photos.map(p => p.theme).filter(Boolean)])].sort((a, b) => a.localeCompare(b, 'pt-BR'));
  const other = h('input', { maxLength: 30, placeholder: 'Nome do novo tema', 'aria-label': 'Nome do novo tema', hidden: true });
  const select = h('select', { id, onchange: () => { other.hidden = select.value !== '+'; if (!other.hidden) other.focus(); } },
    h('option', { value: '?' }, 'Escolha o tema'), names.map(n => h('option', { value: n }, n)), h('option', { value: '+' }, 'Criar outro tema…'), h('option', { value: '' }, 'Sem tema'));
  return { nodes: [select, other], read() {
    const v = select.value === '+' ? other.value.trim() : select.value;
    if (v === '?' || (select.value === '+' && !v)) throw new Error('Escolha o tema primeiro.');
    return v;
  } };
}

const br = day => day.split('-').reverse().slice(0, 2).join('/');
/** Quando a foto sai: o ano todo ou perto de uma data, que pode ser criada aqui mesmo. */
function seasonPicker(id, seasons) {
  const name = h('input', { maxLength: 30, placeholder: 'Nome da data', 'aria-label': 'Nome da data' });
  const date = h('input', { type: 'date', 'aria-label': 'Dia e mês' });
  const extra = h('div', { className: 'newdate', hidden: true }, name, date, h('p', { className: 'note' }, 'O ano não importa: ela se repete sempre.'));
  const select = h('select', { id, onchange: () => { extra.hidden = select.value !== '+'; if (!extra.hidden) name.focus(); } },
    h('option', { value: '' }, 'O ano todo'),
    [...seasons].sort((a, b) => a.date.localeCompare(b.date)).map(s => h('option', { value: s.id }, `Só perto de: ${s.name} (${br(s.date)})`)),
    h('option', { value: '+' }, 'Criar outra data…'));
  return { nodes: [select, extra], async read() {
    if (select.value !== '+') return select.value;
    if (!name.value.trim() || !date.value) throw new Error('Preencha o nome e o dia da data.');
    const made = await api('POST', '/seasons', { name: name.value, date: date.value.slice(5) });
    // Se algo falhar depois, tocar de novo não cria a data outra vez.
    select.append(h('option', { value: made.id }, name.value)); select.value = made.id; extra.hidden = true;
    return made.id;
  } };
}

function uploader(mine, existing, seasons) {
  const theme = themePicker('theme', existing);
  const when = seasonPicker('season', seasons);
  const progress = h('p', { className: 'note', role: 'status' });
  const problems = h('ul', { className: 'error', role: 'alert' });
  const input = h('input', { type: 'file', id: 'photo', accept: 'image/*', multiple: true, className: 'visually-hidden', onchange: () => add([...input.files]) });
  async function add(files) {
    if (!files.length || input.disabled) return;
    let name, season;
    try { name = theme.read(); season = await when.read(); } catch (e) { input.value = ''; problems.replaceChildren(h('li', {}, e.message)); return; }
    input.disabled = true; dirty = true; problems.replaceChildren();
    const canvas = document.createElement('canvas');
    let added = 0, repeated = 0;
    const known = new Set(existing.filter(p => !p.sold).map(p => p.source));
    // Abastecer o mês demora alguns minutos: mantém a tela acesa.
    const awake = await navigator.wakeLock?.request('screen').catch(() => null);
    for (const [i, f] of files.entries()) {
      progress.textContent = `Adicionando ${i + 1} de ${files.length}. Deixe esta tela aberta.`;
      try {
        const source = await sha256(f);
        if (known.has(source)) { repeated++; continue; }
        drawArt(canvas, await loadPhoto(f));
        (await api('POST', '/photos', { source, theme: name, season, image: toBase64(canvas) })).added ? added++ : repeated++;
      } catch (e) { problems.append(h('li', {}, `${f.name}: ${e.message}`)); }
    }
    awake?.release().catch(() => {});
    await api('POST', '/fill', {}).catch(() => {});
    dirty = false; input.disabled = false; input.value = '';
    const result = [`${added} ${added === 1 ? 'foto adicionada' : 'fotos adicionadas'}`, repeated && `${repeated} já ${repeated === 1 ? 'estava' : 'estavam'} na galeria`].filter(Boolean).join('. ') + '.';
    // Com problema, a tela fica como está para dar tempo de ler.
    progress.textContent = result;
    if (mine !== view || problems.children.length) return;
    toast(result); route();
  }
  return h('div', { className: 'drop', ondragover: e => { e.preventDefault(); }, ondrop: e => { e.preventDefault(); add([...e.dataTransfer.files]); } },
    h('label', { htmlFor: 'theme' }, 'Tema destas fotos'), theme.nodes, h('label', { htmlFor: 'season' }, 'Quando postar'), when.nodes, input, h('label', { htmlFor: 'photo', className: 'button primary' }, 'Adicionar fotos'), h('p', { className: 'note' }, 'No computador, também dá para arrastar as fotos até aqui.'), progress, problems);
}

async function photosScreen(mine) {
  const { photos, perDay, seasons } = await api('GET', '/photos');
  if (mine !== view) return;
  const usable = photos.filter(p => !p.sold && !p.season);
  const kept = photos.filter(p => !p.sold && p.season).length;
  const n = usable.length, days = Math.floor(n / perDay);
  const count = !n && !photos.length ? `O sistema usa ${perDay} fotos por dia, 5 do mesmo tema em cada horário. Para um mês sem repetir, são ${perDay * 30}.`
    : n < perDay ? `${plural(n)}. Um dia completo usa ${perDay}: ${perDay - n === 1 ? 'falta 1' : `faltam ${perDay - n}`}.`
    : `${n} fotos. Dá para ${days === 1 ? '1 dia' : `${days} dias`} sem repetir.`;
  const fresh = usable.filter(p => !p.lastUsed).length;
  const picked = new Set();
  const change = themePicker('newtheme', photos), changeWhen = seasonPicker('newseason', seasons);
  const barText = h('strong', {});
  const edit = body => async () => {
    await api('POST', '/photos/edit', { ids: [...picked], ...await body() });
    route();
  };
  const isSold = () => [...picked].some(id => photos.find(p => p.id === id)?.sold);
  const soldButton = button('Vendido', 'primary', () => edit(() => ({ sold: true }))(), 'Marcando…');
  const backButton = button('Voltar para a galeria', 'primary', () => edit(() => ({ sold: false }))(), 'Voltando…');
  const changes = h('details', {}, h('summary', {}, 'Mudar tema ou data'),
    h('label', { htmlFor: 'newtheme' }, 'Tema'), change.nodes, button('Mudar tema', 'secondary', edit(() => ({ theme: change.read() })), 'Mudando…'),
    h('label', { htmlFor: 'newseason' }, 'Quando postar'), changeWhen.nodes, button('Mudar data', 'secondary', edit(async () => ({ season: await changeWhen.read() })), 'Mudando…'));
  const bar = h('div', { className: 'pickbar', hidden: true }, barText, soldButton, backButton, changes,
    button('Excluir', 'quiet danger', async () => {
      if (!confirm(`Excluir ${plural(picked.size)} para sempre? Também saem dos posts programados.`)) return;
      await edit(() => ({ remove: true }))();
    }, 'Excluindo…'));
  const refresh = () => {
    bar.hidden = !picked.size; barText.textContent = picked.size === 1 ? '1 foto marcada' : `${picked.size} fotos marcadas`;
    soldButton.hidden = isSold(); backButton.hidden = !isSold(); changes.hidden = isSold();
  };
  const tile = p => h('li', {}, h('label', {},
    h('input', { type: 'checkbox', onchange: e => { e.target.checked ? picked.add(p.id) : picked.delete(p.id); refresh(); } }),
    h('img', { src: `/postagens/media/${p.image}`, alt: 'Foto da galeria', loading: 'lazy' }),
    h('span', {}, p.lastUsed ? `Dia ${br(p.lastUsed)}` : 'Nova')));
  const section = (name, note, list) => {
    const grid = h('ul', { className: 'gallery' });
    let shownTiles = 0;
    const more = h('button', { type: 'button', className: 'secondary', onclick: () => add() }, 'Mostrar mais');
    const add = () => { grid.append(...list.slice(shownTiles, shownTiles += 60).map(tile)); more.hidden = shownTiles >= list.length; };
    const all = h('button', { type: 'button', className: 'quiet', onclick: () => {
      while (shownTiles < list.length) add();
      const on = !list.every(p => picked.has(p.id));
      for (const p of list) on ? picked.add(p.id) : picked.delete(p.id);
      for (const c of grid.querySelectorAll('input')) c.checked = on;
      refresh();
    } }, 'Marcar todas');
    return h('details', { className: 'theme', ontoggle: () => { if (!shownTiles) add(); } }, h('summary', {}, h('strong', {}, name), ` ${plural(list.length)}`, note && h('span', { className: 'when' }, note)), all, grid, more);
  };
  const themes = [...new Set(photos.map(p => p.theme))].sort((a, b) => !a - !b || a.localeCompare(b, 'pt-BR'));
  const sections = themes.filter(t => usable.some(p => p.theme === t)).map(t => section(themeLabel(t), '', usable.filter(p => p.theme === t)));
  for (const s of [...seasons].sort((a, b) => a.date.localeCompare(b.date))) {
    const list = photos.filter(p => !p.sold && p.season === s.id);
    if (list.length) sections.push(section(s.name, s.active ? `Saindo até ${br(s.date)}` : `Guardadas. Saem de ${br(s.from)} a ${br(s.date)}`, list));
  }
  const sold = photos.filter(p => p.sold);
  if (sold.length) sections.push(section('Vendidos', 'Não saem mais. Marque para devolver à galeria.', sold));
  if (sections.length === 1) sections[0].open = true;
  show(h('h1', {}, 'Fotos'), h('p', { className: 'note' }, count + (n ? ` ${fresh === 1 ? '1 ainda não foi programada' : `${fresh} ainda não foram programadas`}.` : '') + (kept ? ` Mais ${plural(kept)} para datas especiais.` : '')), uploader(mine, photos, seasons), sections, bar);
}

/* ---------- Histórico ---------- */
async function historyScreen(mine) {
  const { posts } = await api('GET', '/history');
  if (mine !== view) return;
  const date = day => day.split('-').reverse().slice(0, 2).join('/');
  show(h('h1', {}, 'Histórico'), h('p', { className: 'note' }, 'Os posts ficam aqui por 45 dias.'),
    posts.length ? h('div', { className: 'rows' }, groups(posts).map(g => row(g, `${date(g[0].day)}, ${plural(g.length)}`))) : h('p', {}, 'O que você publicar aparece aqui.'));
}

/* ---------- Ajustes ---------- */
async function enablePush() {
  if (await Notification.requestPermission() !== 'granted') throw new Error('Os avisos estão bloqueados. Libere nos ajustes do aparelho.');
  const [{ key }, reg] = await Promise.all([api('GET', '/push/key'), navigator.serviceWorker.ready]);
  const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/'));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) })
    .catch(() => { throw new Error('Este aparelho não aceitou os avisos. Tente de novo.'); });
  await api('POST', '/push/subscribe', sub.toJSON());
  const { sent } = await api('POST', '/push/test', {});
  toast(sent ? 'Avisos ativados. Enviamos um de teste.' : 'O aviso de teste não saiu. Tente de novo.');
}

async function settingsScreen(mine) {
  const [{ slots }, { simulate }, { seasons }] = await Promise.all([api('GET', '/slots'), api('GET', '/day'), api('GET', '/seasons')]);
  if (mine !== view) return;
  const list = h('div', { className: 'slots' });
  const add = value => {
    const line = h('div', {}, h('input', { type: 'time', step: 300, value, required: true, 'aria-label': 'Horário' }),
      h('button', { type: 'button', className: 'quiet', onclick: () => line.remove() }, 'Remover'));
    list.append(line);
  };
  slots.forEach(add);
  const sim = (value, label) => h('label', {}, h('input', { type: 'radio', name: 'sim', checked: simulate === value,
    onchange: () => api('POST', '/simulate', { mode: value }).catch(e => toast(e.message)) }), h('span', {}, label));
  show(h('h1', {}, 'Ajustes'),
    h('section', {}, h('h2', {}, 'Avisos'),
      canPush ? [h('p', {}, 'Receba um aviso em cada horário neste aparelho.'), button('Ativar avisos', 'primary', enablePush, 'Ativando…')]
        : h('p', {}, 'No iPhone, abra este link no Safari, toque em Compartilhar e em "Adicionar à Tela de Início". Depois abra pelo ícone e volte aqui.')),
    h('section', {}, h('h2', {}, 'Horários dos posts'), list,
      h('div', { className: 'actions' }, h('button', { type: 'button', className: 'secondary', onclick: () => add('15:30') }, 'Adicionar horário'),
        button('Salvar horários', 'primary', async () => {
          await api('PUT', '/slots', { slots: [...list.querySelectorAll('input')].map(i => i.value) }); toast('Horários salvos.'); route();
        }))),
    h('section', {}, h('h2', {}, 'Datas especiais'), h('p', {}, 'Quantos dias antes as fotos de cada data começam a sair. Elas param no dia seguinte à data e voltam no próximo ano.'),
      h('div', { className: 'dates' }, [...seasons].sort((a, b) => a.date.localeCompare(b.date)).map(s => h('div', {},
        h('label', { htmlFor: `lead-${s.id}` }, s.name, h('span', {}, br(s.date))),
        h('input', { id: `lead-${s.id}`, type: 'number', min: 1, max: 120, value: s.lead, onchange: e => api('POST', '/seasons', { id: s.id, lead: Number(e.target.value) }).then(() => toast('Salvo.'), x => toast(x.message)) }),
        s.custom && button('Remover', 'quiet', async () => { await api('POST', '/seasons/remove', { id: s.id }); route(); })))),
      h('p', { className: 'note' }, 'Para criar outra data, use "Quando postar" ao adicionar fotos.')),
    h('section', {}, h('h2', {}, 'Segurança'), h('p', {}, 'Perdeu um celular ou recebeu um aviso de acesso que não foi seu? Saia de todos.'),
      h('div', { className: 'actions' }, button('Sair deste aparelho', 'secondary', async () => { await api('POST', '/logout', {}); loginScreen(); }, 'Saindo…'),
        button('Sair de todos os aparelhos', 'secondary', async () => {
          if (!confirm('Sair de todos os aparelhos? Todos terão que entrar de novo.')) return;
          await api('POST', '/logout', { all: true }); loginScreen();
        }, 'Saindo…'))),
    h('section', {}, h('h2', {}, 'Simular o Instagram'), h('p', {}, 'Para ver como o sistema reage a problemas.'),
      h('fieldset', { className: 'seg' }, h('legend', { className: 'visually-hidden' }, 'Resultado'), sim('ok', 'Publica'), sim('fail', 'Falha'), sim('uncertain', 'Sem resposta'))));
}

/* ---------- Rotas ---------- */
function poll(run) {
  const go = () => { if (!document.hidden) run().catch(() => {}); };
  const timer = setInterval(go, 15_000);
  document.addEventListener('visibilitychange', go);
  cleanup = () => { clearInterval(timer); document.removeEventListener('visibilitychange', go); };
}

let shown = location.hash;
async function route() {
  if (dirty && location.hash !== shown) {
    if (!confirm('Sair agora? O que não foi salvo se perde.')) { history.replaceState(null, '', shown || '#/'); return; }
  }
  dirty = false; shown = location.hash;
  document.querySelector('.drop ul')?.replaceChildren();
  cleanup(); cleanup = () => {};
  const mine = ++view;
  const [name = '', a, b] = location.hash.replace(/^#\/?/, '').split('/');
  nav.hidden = false;
  const tab = { fotos: '#/fotos', historico: '#/historico', ajustes: '#/ajustes' }[name] || '#/';
  for (const l of nav.children) l.toggleAttribute('aria-current', l.getAttribute('href') === tab);
  try {
    if (name === 'novo') newScreen(mine, a, b);
    else if (name === 'post') await postScreen(mine, a);
    else if (name === 'fotos') await photosScreen(mine);
    else if (name === 'historico') await historyScreen(mine);
    else if (name === 'ajustes') await settingsScreen(mine);
    else { await dayScreen(mine, a); if (mine === view) poll(() => dayScreen(mine, a)); }
    if (mine === view) scrollTo(0, 0);
  } catch (e) {
    if (mine === view) show(h('h1', {}, 'Não abriu'), h('p', {}, e.message), h('button', { className: 'primary', onclick: route }, 'Tentar de novo'));
  }
}
addEventListener('hashchange', route);
addEventListener('beforeunload', e => { if (dirty) e.preventDefault(); });
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/postagens/sw.js').catch(() => {});
  navigator.serviceWorker.addEventListener('message', e => { if (e.data?.hash) go(e.data.hash); });
}
route();
