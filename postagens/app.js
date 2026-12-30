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

function status(p) {
  const fixed = {
    scheduled: ['Programado', ''], publishing: ['Publicando…', ''], failed: ['Instagram falhou', 'bad'],
    uncertain: ['Confira o Instagram', 'bad'], late: ['Passou do horário', 'bad'],
  }[p.igStatus];
  if (fixed) return fixed;
  if (p.waSent && p.fbSent) return ['Tudo enviado', 'good'];
  if (p.waSent) return ['Falta o Facebook', 'todo'];
  if (p.fbSent) return ['Falta o WhatsApp', 'todo'];
  return ['Faltam WhatsApp e Facebook', 'todo'];
}

function row(p, extra) {
  const [text, cls] = status(p);
  return h('a', { className: `row ${cls}`, href: `#/post/${p.id}` },
    h('span', { className: 'time' }, p.time),
    h('span', { className: 'what' }, h('strong', {}, text), h('span', {}, extra || (p.photoId ? 'Foto da galeria' : 'Foto escolhida por você'))),
    h('img', { src: `/postagens/media/${p.image}`, alt: '', loading: 'lazy' }));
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
  const [d, { photos, perDay }] = await Promise.all([api('GET', '/day' + (day ? `?day=${day}` : '')), api('GET', '/photos')]);
  // Não apaga um aviso de foto com problema antes de a pessoa ler.
  if (mine !== view || dirty || document.querySelector('.drop li')) return;
  const now = `${d.now.day} ${d.now.time}`;
  const posts = [...d.posts];
  const rows = d.slots.filter(t => !posts.some(p => p.kind === 'slot' && p.time === t)).map(time => ({ time, empty: true })).concat(posts)
    .sort((a, b) => a.time.localeCompare(b.time))
    .map(x => {
      if (!x.empty) return row(x);
      if (`${d.day} ${x.time}` <= now) return h('div', { className: 'row past' }, h('span', { className: 'time' }, x.time), h('span', { className: 'what' }, 'Sem post'));
      return h('a', { className: 'row empty', href: `#/novo/${d.day}/${x.time}` }, h('span', { className: 'time' }, x.time), h('span', { className: 'what' }, h('strong', {}, 'Escolher foto')));
    });
  show(
    h('header', { className: 'days' },
      h('a', { href: `#/dia/${shift(d.day, -1)}`, 'aria-label': 'Dia anterior' }, '‹'),
      h('h1', {}, dayName(d.day, d.now.day)),
      h('a', { href: `#/dia/${shift(d.day, 1)}`, 'aria-label': 'Próximo dia' }, '›')),
    !photos.length && h('section', { className: 'start' }, h('h2', {}, 'Comece colocando as fotos'),
      h('p', {}, `Escolha todas de uma vez. O sistema separa ${perDay} diferentes por dia e programa os horários sozinho.`), uploader(mine)),
    (canPush ? Notification.permission === 'default' : isPhone) && h('a', { className: 'hint', href: '#/ajustes' }, 'Ative os avisos para ser lembrado em cada horário'),
    h('div', { className: 'rows' }, rows),
    d.day === d.now.day && h('a', { className: 'button secondary', href: '#/novo' }, 'Publicar algo agora'));
}

/* ---------- Criar ---------- */
function newScreen(_mine, day, time) {
  const id = crypto.randomUUID();
  const canvas = h('canvas', { className: 'art', role: 'img', 'aria-label': 'Prévia do story', hidden: true });
  const error = h('p', { className: 'error', role: 'alert' });
  const photo = h('input', { type: 'file', id: 'photo', accept: 'image/*', className: 'visually-hidden', onchange: async () => {
    const f = photo.files[0];
    if (!f) return;
    error.textContent = '';
    try {
      drawArt(canvas, await loadPhoto(f)); dirty = true;
      pick.textContent = 'Trocar foto'; pick.className = 'button secondary'; actions.hidden = canvas.hidden = false;
    } catch (e) { error.textContent = `${f.name} ${e.message}`; }
  } });
  const pick = h('label', { htmlFor: 'photo', className: 'button primary' }, 'Escolher foto');
  const save = async kind => {
    const { post } = await api('POST', '/posts', { id, kind, day, time, image: toBase64(canvas) });
    dirty = false;
    if (kind === 'slot') { toast(`Programado para as ${time}.`); go(`#/dia/${day}`); } else go(`#/post/${post.id}`);
  };
  const actions = h('div', { className: 'actions', hidden: true },
    time ? button(`Programar para ${time}`, 'primary', () => save('slot'), 'Programando…') : button('Publicar agora', 'primary', () => save('now'), 'Publicando…'));
  show(h('header', { className: 'back' }, h('a', { href: day ? `#/dia/${day}` : '#/', 'aria-label': 'Voltar' }, '‹'),
    h('h1', {}, time ? `Foto das ${time}` : 'Publicar agora')),
  h('div', { className: 'stage' }, canvas, photo, pick, error, actions));
}

/* ---------- Post ---------- */
const IG = {
  scheduled: 'Sai sozinho no horário', publishing: 'Publicando…', published: 'Publicado (simulado)',
  failed: 'Não saiu', uncertain: 'Não deu para confirmar se saiu. Olhe seus stories antes de reenviar.', late: 'O horário passou com o sistema parado',
};

async function postScreen(mine, id) {
  const { post: first } = await api('GET', `/posts/${id}`);
  // A imagem precisa estar pronta antes do toque: o iPhone só abre o menu de envio na hora do toque.
  const blob = await fetch(`/postagens/media/${first.image}`).then(r => (r.ok ? r.blob() : null)).catch(() => null);
  if (mine !== view) return;
  const file = blob && new File([blob], 'post-da-loja.jpg', { type: 'image/jpeg' });
  const canShare = !!file && !!navigator.canShare?.({ files: [file] });
  let post = first;

  const share = name => async () => {
    if (canShare) {
      try { await navigator.share({ files: [file] }); }
      catch (e) { if (e.name !== 'AbortError') throw new Error('O menu de envio não abriu. Use "Salvar imagem".'); }
    } else { save(); toast(`Imagem salva. Abra o ${name} e escolha essa imagem.`); }
  };
  const save = () => { if (!file) throw new Error('A imagem não carregou. Recarregue a página.');
    const url = URL.createObjectURL(file); h('a', { href: url, download: file.name }).click(); setTimeout(() => URL.revokeObjectURL(url), 10_000); };

  const update = (method, path, body) => async () => { ({ post } = await api(method, `/posts/${id}${path}`, body)); if (mine === view) render(); };
  const manual = (channel, name, key) => h('section', { className: 'channel' },
    h('div', {}, h('h2', {}, name), h('p', {}, post[key] ? 'Enviado' : 'Falta enviar')),
    !post[key] && button(`Enviar no ${name}`, 'primary', share(name), 'Abrindo…'),
    button(post[key] ? 'Desfazer' : 'Já enviei', 'quiet', update('POST', '/sent', { channel, sent: !post[key] })));

  function render() {
    const s = post.igStatus;
    const waiting = s === 'scheduled' || s === 'publishing';
    const again = { failed: 'Reenviar', uncertain: 'Reenviar', late: 'Publicar agora', scheduled: 'Publicar agora' }[s];
    show(h('header', { className: 'back' }, h('a', { href: `#/dia/${post.day}`, 'aria-label': 'Voltar' }, '‹'), h('h1', {}, `Post das ${post.time}`)),
      h('div', { className: 'detail' },
        h('img', { className: 'art', src: `/postagens/media/${post.image}`, alt: 'Arte do post' }),
        h('div', {},
          h('section', { className: 'channel' },
            h('div', {}, h('h2', {}, 'Instagram'), h('p', { className: ['failed', 'uncertain', 'late'].includes(s) ? 'error' : '' }, IG[s] + (s === 'failed' && post.igError ? `: ${post.igError}` : ''))),
            again && button(again, s === 'scheduled' ? 'quiet' : 'primary', update('POST', '/publish', {}), 'Publicando…')),
          !waiting && manual('whatsapp', 'WhatsApp', 'waSent'),
          !waiting && manual('facebook', 'Facebook', 'fbSent'),
          !waiting && canShare && h('p', { className: 'note' }, 'O iPhone abre um menu. Escolha nele o WhatsApp ou o Facebook.'),
          s === 'scheduled' && post.photoId && button('Trocar por outra foto', 'secondary', async () => { await api('POST', `/posts/${id}/swap`, {}); route(); }, 'Trocando…'),
          button('Salvar imagem', 'quiet', async () => save()),
          s !== 'publishing' && button(s === 'scheduled' ? 'Excluir post' : 'Excluir do histórico', 'quiet danger', async () => {
            if (!confirm(s === 'scheduled' ? 'Excluir este post? O horário fica vazio. A foto continua na galeria.' : 'Excluir do histórico? O que já foi publicado continua nas redes.')) return;
            await api('DELETE', `/posts/${id}`); go(`#/dia/${post.day}`);
          }))));
  }
  render();
  poll(async () => {
    if (post.igStatus !== 'scheduled' && post.igStatus !== 'publishing') return;
    const r = await api('GET', `/posts/${id}`);
    if (mine === view && r.post.igStatus !== post.igStatus) { post = r.post; render(); }
  });
}

/* ---------- Fotos ---------- */
async function sha256(file) {
  const d = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/** Recebe várias fotos de uma vez, pelo botão ou arrastando. */
function uploader(mine) {
  const progress = h('p', { className: 'note', role: 'status' });
  const problems = h('ul', { className: 'error', role: 'alert' });
  const input = h('input', { type: 'file', id: 'photo', accept: 'image/*', multiple: true, className: 'visually-hidden', onchange: () => add([...input.files]) });
  async function add(files) {
    if (!files.length || input.disabled) return;
    input.disabled = true; dirty = true; problems.replaceChildren();
    const canvas = document.createElement('canvas');
    let added = 0, repeated = 0;
    for (const [i, f] of files.entries()) {
      progress.textContent = `Adicionando ${i + 1} de ${files.length}…`;
      try {
        drawArt(canvas, await loadPhoto(f));
        (await api('POST', '/photos', { source: await sha256(f), image: toBase64(canvas) })).added ? added++ : repeated++;
      } catch (e) { problems.append(h('li', {}, `${f.name}: ${e.message}`)); }
    }
    await api('POST', '/fill', {}).catch(() => {});
    dirty = false; input.disabled = false; input.value = '';
    const result = [`${added} ${added === 1 ? 'foto adicionada' : 'fotos adicionadas'}`, repeated && `${repeated} já ${repeated === 1 ? 'estava' : 'estavam'} na galeria`].filter(Boolean).join('. ') + '.';
    // Com problema, a tela fica como está para dar tempo de ler.
    progress.textContent = result;
    if (mine !== view || problems.children.length) return;
    toast(result); route();
  }
  return h('div', { className: 'drop', ondragover: e => { e.preventDefault(); }, ondrop: e => { e.preventDefault(); add([...e.dataTransfer.files]); } },
    input, h('label', { htmlFor: 'photo', className: 'button primary' }, 'Adicionar fotos'), h('p', { className: 'note' }, 'No computador, também dá para arrastar as fotos até aqui.'), progress, problems);
}

async function photosScreen(mine) {
  const { photos, perDay } = await api('GET', '/photos');
  if (mine !== view) return;
  const n = photos.length, days = Math.floor(n / perDay);
  const count = !n ? `O sistema escolhe ${perDay} fotos diferentes por dia, uma para cada horário.`
    : n < perDay ? `${n === 1 ? '1 foto' : `${n} fotos`}. São ${perDay} horários por dia: ${perDay - n === 1 ? 'falta 1' : `faltam ${perDay - n}`}.`
    : `${n} fotos. Dá para ${days === 1 ? '1 dia' : `${days} dias`} sem repetir.`;
  show(h('h1', {}, 'Fotos'), h('p', { className: 'note' }, count), uploader(mine),
    h('ul', { className: 'gallery' }, photos.map(p => h('li', {}, h('img', { src: `/postagens/media/${p.image}`, alt: '', loading: 'lazy' }),
      h('span', {}, p.lastUsed ? p.lastUsed.split('-').reverse().slice(0, 2).join('/') : 'Nova'),
      button('Excluir', 'quiet', async () => {
        if (!confirm('Excluir esta foto da galeria? Ela também sai dos posts programados.')) return;
        await api('DELETE', `/photos/${p.id}`); route();
      })))));
}

/* ---------- Histórico ---------- */
async function historyScreen(mine) {
  const { posts } = await api('GET', '/history');
  if (mine !== view) return;
  const date = day => day.split('-').reverse().slice(0, 2).join('/');
  show(h('h1', {}, 'Histórico'), h('p', { className: 'note' }, 'Os posts ficam aqui por 90 dias.'),
    posts.length ? h('div', { className: 'rows' }, posts.map(p => row(p, date(p.day)))) : h('p', {}, 'O que você publicar aparece aqui.'));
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
  const [{ slots }, { simulate }] = await Promise.all([api('GET', '/slots'), api('GET', '/day')]);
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
