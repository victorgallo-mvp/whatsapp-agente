# Evolution API 2.3.8 oficial + correção no Baileys para mensagem de anúncio.
# Ver evolution/README.md. Não trocar a versão da imagem sem refazer os dois
# arquivos de baileys/: o build confere a impressão digital dos originais e
# FALHA se a imagem tiver mudado, em vez de sobrescrever às cegas.
FROM evoapicloud/evolution-api:v2.3.8

COPY baileys/messages-recv.js   /tmp/patch/messages-recv.js
COPY baileys/process-message.js /tmp/patch/process-message.js

RUN set -e; \
    B=/evolution/node_modules/baileys; \
    grep -q '"version": "7.0.0-rc.9"' $B/package.json; \
    echo "6f0148825dc15dd904ecb3834d6302fb780990df02364d69f59784a03b44f36f  $B/lib/Socket/messages-recv.js" | sha256sum -c -; \
    echo "91007a4b85a49198bf50d063d34a54d645c6bab6430b4f54eed5443c69fe4981  $B/lib/Utils/process-message.js" | sha256sum -c -; \
    cp /tmp/patch/messages-recv.js   $B/lib/Socket/messages-recv.js; \
    cp /tmp/patch/process-message.js $B/lib/Utils/process-message.js; \
    echo "21fcc1233dc1556965dc1ea7626c1e5156a710e0c98f2618c137d0dfd29a7912  $B/lib/Socket/messages-recv.js" | sha256sum -c -; \
    echo "d11092c90773c255aa1b749135ee2802c4ea4126dd848774da33cbfc56dc7a46  $B/lib/Utils/process-message.js" | sha256sum -c -; \
    node --check $B/lib/Socket/messages-recv.js; \
    node --check $B/lib/Utils/process-message.js; \
    rm -rf /tmp/patch
