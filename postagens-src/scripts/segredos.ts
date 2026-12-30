// Gera as chaves do sistema. Rode você mesmo; nada é enviado para a internet.
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { base32, hashPassword } from '../src/secure.ts';

const file = join(homedir(), 'bella-maria-segredos.txt');
if (existsSync(file)) { console.error(`Já existe: ${file}\nApague ou guarde esse arquivo antes de gerar outro.`); process.exit(1); }
if (!process.stdin.isTTY) { console.error('Rode este comando em um terminal.'); process.exit(1); }

function ask(label: string): Promise<string> {
  process.stdout.write(label);
  process.stdin.setRawMode(true); process.stdin.resume(); process.stdin.setEncoding('utf8');
  return new Promise(done => {
    let text = '';
    const read = (chunk: string) => {
      for (const c of chunk) {
        if (c === '\u0003') process.exit(1);
        if (c === '\r' || c === '\n') { process.stdin.off('data', read); process.stdin.setRawMode(false); process.stdin.pause(); console.log(); return done(text); }
        if (c === '\b' || c === '\u007f') text = text.slice(0, -1); else text += c;
      }
    };
    process.stdin.on('data', read);
  });
}
const password = await ask('Crie a senha da loja (12 letras ou mais; ela não aparece na tela): ');
if (password.length < 12) { console.error('Senha curta demais. Use pelo menos 12 letras.'); process.exit(1); }
if (await ask('Repita a senha: ') !== password) { console.error('As senhas não são iguais.'); process.exit(1); }

const totp = base32(randomBytes(20));
writeFileSync(file, `NÃO COMPARTILHE ESTE ARQUIVO. Apague depois de configurar.

1) Na Vercel, em Settings > Environment Variables, crie:

POSTS_PASSWORD_HASH=${hashPassword(password)}
POSTS_TOTP_SECRET=${totp}
POSTS_KEY=${randomBytes(32).toString('base64')}

2) No iPhone, no app Senhas, em Códigos, adicione a chave de configuração:

${totp}
`, { mode: 0o600 });
console.log(`Pronto. Abra: ${file}`);
