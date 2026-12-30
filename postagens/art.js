export const W = 1080, H = 1920;

export function loadPhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error(/\.hei[cf]$/i.test(file.name)
      ? 'está no formato do iPhone (HEIC), que este navegador não abre. Adicione pelo próprio iPhone.' : 'não abriu. Escolha outra.')); };
    img.src = url;
  });
}

function place(ctx, img, cover, w = W, h = H) {
  const scale = (cover ? Math.max : Math.min)(w / img.naturalWidth, h / img.naturalHeight);
  const iw = img.naturalWidth * scale, ih = img.naturalHeight * scale;
  ctx.drawImage(img, (w - iw) / 2, (h - ih) / 2, iw, ih);
}

/** Só a foto, inteira. A sobra do formato vertical recebe a própria foto desfocada. */
export function drawArt(canvas, img) {
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');
  // Reduzir e ampliar desfoca o fundo sem depender de filtros do navegador.
  const small = document.createElement('canvas');
  small.width = 27; small.height = 48;
  place(small.getContext('2d'), img, true, 27, 48);
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(small, 0, 0, W, H);
  place(ctx, img, false);
}

export const toBase64 = canvas => canvas.toDataURL('image/jpeg', 0.88).split(',')[1];
