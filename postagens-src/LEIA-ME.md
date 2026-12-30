# Postagens da Bella Maria

Área da equipe em `/postagens`, separada da raspadinha. A loja coloca as fotos todas juntas, e o sistema escolhe
5 para cada horário, todas do mesmo tema, 25 diferentes por dia. **O Instagram ainda é simulado.**

Foto marcada como vendida sai dos próximos posts e pode voltar. Foto de data especial só sai perto da data (`src/seasons.ts`) e volta no ano seguinte.

## Testar neste computador

Precisa do Node 24. Nesta pasta: `npm install` e `npm run teste`. Abra http://localhost:3210.
A senha de teste está em `.env.teste` e só vale aqui.

## Colocar no ar

1. `npm run segredos` cria a senha e as chaves em um arquivo na sua pasta de usuário. Nunca coloque esse arquivo no GitHub.
2. Na Vercel, projeto `bella-maria`, em Settings > Environment Variables, crie `POSTS_PASSWORD_HASH`, `POSTS_TOTP_SECRET` e `POSTS_KEY`.
3. Em Storage, crie um Blob **privado** e ligue ao projeto.
4. No Upstash, em QStash, copie as duas chaves de assinatura para `QSTASH_CURRENT_SIGNING_KEY` e `QSTASH_NEXT_SIGNING_KEY`.
   Crie um agendamento `*/5 * * * *`, método POST, sem conteúdo, para `https://bella-maria.vercel.app/postagens/api/clock`.
5. Em Settings > General, confira se a versão do Node é 24.
6. Envie para o GitHub. A Vercel publica sozinha.

Se `POSTS_KEY` for perdida, as fotos e os dados guardados não podem ser recuperados.

## Depois de mudar o código

`npm test`, `npm run check` e `npm run build`. O último refaz `api/postagens.mjs`, que é o arquivo executado na Vercel.

## Segurança

- Senha guardada só como resumo (scrypt) e código de 6 números que não vale duas vezes.
- Bloqueio de 15 minutos após 5 tentativas erradas; acesso vence em 30 dias; aviso a cada novo acesso.
- Dados e fotos cifrados (AES-256-GCM) antes de sair do sistema; fotos em área privada.
- O relógio só é aceito com assinatura válida.
- Pedidos vindos de outros sites são recusados.
