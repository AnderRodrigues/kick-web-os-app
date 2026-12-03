# Stream para Kick — app para TVs LG webOS

[![CI](https://github.com/AnderRodrigues/kick-web-os-app/actions/workflows/ci.yml/badge.svg)](https://github.com/AnderRodrigues/kick-web-os-app/actions/workflows/ci.yml)

App não oficial, sem chat, para assistir à Kick em TVs LG com webOS. Você escolhe um canal e assiste à transmissão ao vivo ou às gravações públicas pelo player nativo da TV. O app e um pequeno serviço em JavaScript rodam na própria TV; nenhum computador ou proxy precisa ficar ligado.

A interface segue o idioma da TV: português do Brasil ou inglês (outros idiomas usam inglês).

Este repositório é um fork mantido para uso pessoal de [JirakJ/kick-web-os-app](https://github.com/JirakJ/kick-web-os-app), criado por Jakub Jirák.

## Funcionalidades

- Transmissões ao vivo e gravações públicas, com lista de gravações quando o canal está offline.
- Pesquisa de canais na Kick por nome, `@nome` ou link `kick.com/…`.
- Até 50 canais favoritos e 50 recentes, com selo **AO VIVO**.
- Continuar assistindo: posição de cada gravação salva na TV.
- Qualidade automática até 4K ou fixa, reconexão após queda de rede e ir para um tempo específico.
- Acessibilidade: texto grande e alto contraste.

Sem chat, login, vídeos privados, analytics ou verificação de atualizações. O app só se comunica com a Kick.

## Gerar o IPK

Requisitos: Node.js `^22.22.2`, `^24.15.0` ou `>=26` e npm 12. O `.nvmrc` seleciona o Node.js 22.

```sh
nvm install
nvm use
npm install --global npm@12.0.2
npm ci
npm test
npm run package
```

O resultado é `dist/com.anderrodrigues.kick_<versão>_all.ipk`, com o app (`com.anderrodrigues.kick`) e o serviço (`com.anderrodrigues.kick.service`), que precisam ser instalados juntos. O CI também gera o IPK e, quando existe `docs/releases/<versão>.md`, publica uma release com o arquivo e o `SHA256SUMS`. Se a primeira linha desse arquivo for um título (`# Correção na reconexão`), a release se chama `v<versão> — Correção na reconexão` e o restante vira a descrição; sem título, ela se chama `v<versão> — Stream para Kick`.

## Instalar na TV

Ative o Developer Mode na TV e instale o IPK com o [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop) ou com o `ares-install` do webOS CLI (já incluído nas dependências de desenvolvimento):

```sh
npx ares-install --device <nome-da-tv> dist/com.anderrodrigues.kick_<versão>_all.ipk
```

Atualizações usam o mesmo comando; como o ID do app não muda, favoritos e histórico são mantidos. Guarde o IPK anterior para poder voltar de versão.

## Testes

- `npm test`: testes do app, do serviço (incluindo Node.js 0.12, para TVs antigas) e das dependências de build.
- `npm run test:browser`: layout e acessibilidade no Chromium, nos dois idiomas, em 720p e 1080p e nos quatro modos de texto/contraste. Use `npx playwright install chromium` antes, se o navegador não estiver instalado.

## Estrutura e limites

- `app/`: HTML/CSS, navegação pelo controle remoto, player nativo e `i18n.js` com os textos da interface.
- `service/`: requisições HTTPS validadas para dados de canais, gravações públicas e qualidades HLS.
- `vendor/security/`: correções de segurança locais para ferramentas de build (detalhes em [vendor/security/README.md](vendor/security/README.md)); nada disso vai para a TV.

O serviço usa endpoints do site da Kick (`/api/v2/channels/{canal}`, `/videos` e `/api/search`), que não são uma API pública documentada e podem mudar. Só são aceitos hosts de mídia e miniaturas da Kick, a verificação TLS fica sempre ativa e os títulos são exibidos como texto. As respostas são limitadas a 1 MiB, 12 segundos e seis conexões simultâneas.

O ícone é descrito em [docs/icon-source.md](docs/icon-source.md). A fonte [Noto Emoji](app/fonts/README.md) é Copyright 2013 Google LLC, sob a [SIL OFL 1.1](app/fonts/OFL.txt).

Este projeto não é afiliado nem endossado pela Kick ou pela LG.
