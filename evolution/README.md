# Evolution API com correção para mensagem de anúncio

Imagem oficial `evoapicloud/evolution-api:v2.3.8` com dois arquivos do Baileys
(7.0.0-rc.9) trocados. Nada mais muda: mesmo banco, mesmas variáveis, mesma
sessão do WhatsApp.

## O defeito

Parte das primeiras mensagens vindas de anúncio Click-to-WhatsApp (remetente
Android, cerca de 1/3 dos leads de anúncio da Sorrix em dez/2026) chega ao
aparelho vinculado sem conteúdo:

    <message from='…@lid' type='text' sender_pn='55…@s.whatsapp.net'>
      <url_number/>
      <unavailable/>
    </message>

O WhatsApp espera que o aparelho vinculado peça o conteúdo ao celular. O
Baileys 7.0.0-rc.9 só confirma e descarta: não há evento, não há webhook, o bot
nunca é chamado. O lead só aparece quando alguém responde pelo celular.

## A correção

Backport do comportamento do Baileys 7.2.0:

- `baileys/messages-recv.js`: ao receber o pacote vazio em conversa individual
  recebida (até 14 dias), pede o conteúdo ao celular (`requestPlaceholderResend`).
- `baileys/process-message.js`: quando o celular responde, devolve à mensagem o
  telefone que veio no pacote original (`remoteJidAlt`) antes de emitir.

`baileys+7.0.0-rc.9.patch` é a mesma correção no formato `patch-package`, já
somada ao patch oficial da 2.3.8, para quem montar o Evolution do código-fonte.

Depende do celular ligado e com internet: é ele que reenvia o conteúdo.

## Como conferir em produção

Com `LOG_BAILEYS=info` (ou mais detalhado) no serviço, cada caso gera:

    unavailable message, requesting placeholder resend from phone
    placeholder resend requested
    received placeholder resend

## Voltar atrás

Apontar o serviço de volta para a imagem `evoapicloud/evolution-api:v2.3.8`.

## Deploy no Railway

Serviço com origem neste repositório, diretório raiz `evolution`, e padrão de
observação `evolution/**` para não reiniciar o WhatsApp a cada commit do bot.
