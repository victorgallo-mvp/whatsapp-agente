require("dotenv").config();
const express    = require("express");
const axios      = require("axios");
const nodemailer = require("nodemailer");
const { Pool }   = require("pg");
const cron       = require("node-cron");
const path       = require("path");
const fs         = require("fs");

const app = express();
app.use(express.json({ limit: "25mb" })); // áudio em base64 estoura o padrão de 100kb
app.use(express.static(path.join(__dirname, "public")));

const ANTHROPIC_API_KEY  = process.env.ANTHROPIC_API_KEY;
const EVOLUTION_URL      = (process.env.EVOLUTION_URL || "").replace(/\/$/, "");
const EVOLUTION_API_KEY  = process.env.EVOLUTION_API_KEY  || "";
// O padrão é o próprio slug do cliente, que é a convenção de todos os números no
// ar (protasio/protasio, beto/beto, sorrix/sorrix). Antes o padrão era
// "comunynk-olivia", a instância da Olivia (Viltrum) — que foi removida em
// 20/12/2026. Um deploy novo que esquecesse esta variável apontaria para uma
// instância inexistente e falharia com erro do Evolution, sem dizer o porquê.
const EVOLUTION_INSTANCE = process.env.EVOLUTION_INSTANCE || process.env.CLIENT_SLUG || "";
const PORT               = process.env.PORT || 3000;

// Google Calendar (configurar depois)
const GOOGLE_CALENDAR_ENABLED = process.env.GOOGLE_CALENDAR_ENABLED === "true";
const GOOGLE_CLIENT_ID        = process.env.GOOGLE_CLIENT_ID        || "";
const GOOGLE_CLIENT_SECRET    = process.env.GOOGLE_CLIENT_SECRET    || "";
const GOOGLE_CALENDAR_ID      = process.env.GOOGLE_CALENDAR_ID      || "";
const GOOGLE_REDIRECT_URI     = process.env.GOOGLE_REDIRECT_URI     || "";
const GOOGLE_REFRESH_TOKEN    = process.env.GOOGLE_REFRESH_TOKEN    || "";

const VOYAGE_API_KEY = process.env.VOYAGE_API_KEY || "";
const GROQ_API_KEY   = process.env.GROQ_API_KEY   || "";

// Identificador do cliente/tenant ativo na base de conhecimento (knowledge_base.client_id).
// Segue o mesmo CLIENT_SLUG do deploy por padrão — um env var só decide config, prompt e
// filtro de conhecimento juntos. Registros de outros clientes continuam no banco (se o
// mesmo Postgres for compartilhado), só não são retornados pela busca.
const CLIENT_ID = process.env.CLIENT_ID || process.env.CLIENT_SLUG || "";

const NOTIFICACOES = {
  whatsapp_responsavel: process.env.WHATSAPP_RESPONSAVEL || "PREENCHA_AQUI",
  email_responsavel:    process.env.EMAIL_RESPONSAVEL    || "PREENCHA_AQUI",
  gmail_remetente:      process.env.GMAIL_REMETENTE      || "PREENCHA_AQUI",
  gmail_senha_app:      process.env.GMAIL_SENHA_APP      || "PREENCHA_AQUI",
  // JID do grupo da empresa (termina em @g.us). Opcional: sem ele, notificação
  // vai só pro responsável. Descubra o JID com GET /admin/grupos.
  grupo_empresa:        process.env.GRUPO_EMPRESA        || "",
};

// Cada cliente é um arquivo em clients/<slug>.js (mesmo motor, prompt e config
// isolados por deploy). CLIENT_SLUG decide qual carregar — default "viltrum"
// pra não quebrar o deploy atual se a env var não for setada.
// Recebe e registra, sem responder. Ver o bloco MODO OBSERVAÇÃO no /webhook.
const MODO_OBSERVACAO = process.env.MODO_OBSERVACAO === "true";
const observados = [];

async function registrarObservacao(raw, body, foneBody) {
  try {
    const k = raw?.data?.key || {};
    const conhecido = foneBody
      ? await db.query(`SELECT nome FROM contatos_conhecidos WHERE phone = $1`, [foneBody])
      : { rows: [] };
    const reg = {
      em: new Date().toISOString(),
      sentido: body.fromMe ? "ATENDENTE -> paciente" : "paciente -> clinica",
      remoteJid_sufixo: (String(k.remoteJid || "").match(/@.+$/) || ["(sem @)"])[0],
      addressingMode: k.addressingMode || "(ausente)",
      tem_remoteJidAlt: !!k.remoteJidAlt,
      tem_senderPn: !!k.senderPn,
      telefone_resolvido: foneBody ? foneBody.slice(0, 4) + "***" + foneBody.slice(-2) : "(vazio)",
      digitos: foneBody.length,
      parece_telefone: foneBody.length >= 12 && foneBody.length <= 13,
      casou_contato_conhecido: !!conhecido.rows[0],
    };
    observados.unshift(reg);
    observados.length = Math.min(observados.length, 40);
    console.log("[OBSERVACAO]", reg.sentido, "| sufixo:", reg.remoteJid_sufixo,
                "| modo:", reg.addressingMode, "| alt:", reg.tem_remoteJidAlt,
                "| digitos:", reg.digitos, "| parece telefone:", reg.parece_telefone,
                "| casou conhecido:", reg.casou_contato_conhecido);
  } catch (err) {
    console.error("[OBSERVACAO] falha ao registrar:", err.message);
  }
}

// SEM PADRÃO, DE PROPÓSITO. O padrão era "viltrum", o primeiro cliente do
// projeto — e `clients/viltrum.js` ainda existe. Um deploy que esquecesse esta
// variável subia INTEIRO como a Olivia da Viltrum: prompt dela, nome dela,
// knowledge_base dela, e nenhum erro. Boot que sobe com o agente errado é pior
// que boot que não sobe, porque ninguém vai olhar. A Olivia foi desativada em
// 20/12/2026; o arquivo fica para histórico, mas não é mais destino de ninguém.
const CLIENT_SLUG = process.env.CLIENT_SLUG || "";
if (!CLIENT_SLUG) {
  console.error("CLIENT_SLUG não está definido. Defina com o slug do cliente (ex.: protasio, beto, sorrix, trailland) — é ele que decide prompt, config e base de conhecimento deste deploy.");
  process.exit(1);
}
let AGENT_CONFIG;
try {
  AGENT_CONFIG = require(`./clients/${CLIENT_SLUG}`);
} catch (err) {
  console.error(`CLIENT_SLUG="${CLIENT_SLUG}" não corresponde a nenhum arquivo em clients/. Confira o nome (o Linux diferencia maiúscula de minúscula).`);
  console.error(err.message);
  process.exit(1);
}

// Atalhos usados nas notificações/e-mails — antes o nome da empresa vinha
// cravado no texto ("Viltrum"), o que fazia todo deploy de outro cliente
// mandar notificação assinada com o nome errado.
// Funil padrão — o que estava cravado no HTML do painel. Quem não declara
// `kanban` no config continua com exatamente isto, rótulo, cor e tag.
const KANBAN_PADRAO = {
  colunas: [
    { key: "novo",           titulo: "Novo Lead",       cor: "h-novo" },
    { key: "em_atendimento", titulo: "Em Atendimento",  cor: "h-atend" },
    { key: "orcamento",      titulo: "Orçamento",       cor: "h-orc" },
    { key: "visita",         titulo: "Visita Agendada", cor: "h-visita" },
  ],
  tags: {
    LEAD_CAPTURADO:    "orcamento",
    LEAD_QUALIFICADO:  "orcamento",
    VISITA_SOLICITADA: "visita",
  },
};

const EMPRESA = AGENT_CONFIG.company;
const AGENTE  = AGENT_CONFIG.name;

const artes = {};

// ─── POSTGRES ─────────────────────────────────────────────────────────────────
const db = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

async function initDb() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS mensagens (
      id         SERIAL PRIMARY KEY,
      user_id    TEXT NOT NULL,
      role       TEXT NOT NULL,
      content    TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_mensagens_user_id ON mensagens (user_id, created_at)`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS clientes (
      phone      TEXT PRIMARY KEY,
      nome       TEXT,
      empresa    TEXT,
      endereco   TEXT,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE clientes ADD COLUMN IF NOT EXISTS endereco TEXT`);

  await db.query(`
    CREATE TABLE IF NOT EXISTS leads (
      phone               TEXT PRIMARY KEY,
      nome                TEXT,
      empresa             TEXT,
      endereco            TEXT,
      stage               TEXT DEFAULT 'novo',
      profile             JSONB DEFAULT '{}',
      last_summary        TEXT,
      total_interactions  INT DEFAULT 0,
      last_interaction_at TIMESTAMPTZ,
      profile_updated_at  TIMESTAMPTZ,
      created_at          TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS arte_url TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS arte_raw_msg JSONB`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS olivia_ativa BOOLEAN DEFAULT TRUE`);
  // Em qual contagem de interação o resumo foi feito pela última vez — é o que
  // permite refazer a cada N mensagens, e não só a cada 24h.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS resumo_ate_interacao INT DEFAULT 0`);
  // Anúncio que originou o lead. Quem clica em "Enviar mensagem" num anúncio do
  // Meta chega com o conteúdo do anúncio anexado à primeira mensagem, e 23% das
  // conversas da TrailLand entram por aí. Sem guardar, a informação some depois
  // do primeiro turno e o agente atende no escuro alguém que já disse o que quer.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS anuncio_origem TEXT`);
  // Identificadores de atribuição do clique. Separados do texto de propósito:
  // o texto serve para humano ler, o id e o ctwa_clid servem para cruzar com o
  // Meta e chegar em custo por lead por anúncio.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS anuncio_id TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS anuncio_ctwa_clid TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS anuncio_url TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS anuncio_fonte TEXT`);
  // Triagem estruturada (ver AGENT_CONFIG.qualificacao e atualizarQualificacao).
  // Separada de "profile" porque aquele é texto livre do resumidor e esta é
  // enum por campo: é o que permite pontuar e ordenar sem reler a conversa.
  // score e temperatura ficam em coluna própria pra ordenar e filtrar em SQL.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS qualificacao JSONB DEFAULT '{}'`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS score INT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS temperatura TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS qualificacao_updated_at TIMESTAMPTZ`);
  // Fila de atendimento humano. `passado_em` é quando a IA entregou o lead e
  // `assumido_em`/`assumido_por` é quando alguém pegou. A diferença entre os
  // dois é o tempo de resposta, que é o número que decide se o lead quente
  // está sendo atendido rápido — e hoje ninguém mede, então ninguém sabe.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS passado_em TIMESTAMPTZ`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS assumido_por TEXT`);
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS assumido_em TIMESTAMPTZ`);
  // Marca que o grupo já foi cobrado por este lead, pra cobrança não virar spam
  // a cada rodada. Um aviso que repete de 5 em 5 minutos é um aviso que a
  // equipe aprende a ignorar, e aí deixa de ser aviso.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS escalado_em TIMESTAMPTZ`);
  // Quem já falava com a loja antes da IA. A conversa continua sendo gravada,
  // porque cliente antigo que volta para comprar outra moto É lead e descobrir
  // isso depende de ter o histórico — mas ele não entra na fila por padrão.
  // Num número com 5.994 contatos conhecidos, sem esta marca o painel vira o
  // WhatsApp inteiro da loja em vez da fila de leads.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS contato_conhecido BOOLEAN DEFAULT FALSE`);

  // Migra dados existentes da tabela clientes
  await db.query(`
    INSERT INTO leads (phone, nome, empresa, endereco)
    SELECT phone, nome, empresa, endereco FROM clientes
    ON CONFLICT (phone) DO NOTHING
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS visitas (
      id               SERIAL PRIMARY KEY,
      user_id          TEXT NOT NULL,
      dados            TEXT NOT NULL,
      data_visita      DATE,
      horario          TEXT,
      lembrete_enviado BOOLEAN DEFAULT FALSE,
      cancelado        BOOLEAN DEFAULT FALSE,
      created_at       TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`ALTER TABLE visitas ADD COLUMN IF NOT EXISTS cancelado BOOLEAN DEFAULT FALSE`);

  // pgvector e base de conhecimento (opcional — requer extensão vector no Postgres)
  try {
    await db.query("CREATE EXTENSION IF NOT EXISTS vector");
    await db.query(`
      CREATE TABLE IF NOT EXISTS knowledge_base (
        id          SERIAL PRIMARY KEY,
        client_id   TEXT NOT NULL,
        source_type TEXT NOT NULL,
        content     TEXT NOT NULL,
        context     TEXT,
        embedding   vector(512),
        metadata    JSONB DEFAULT '{}',
        created_at  TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await db.query(`
      CREATE INDEX IF NOT EXISTS idx_knowledge_embedding
      ON knowledge_base USING hnsw (embedding vector_cosine_ops)
    `);
    console.log("[pgvector] Extensao e tabela knowledge_base prontas.");
  } catch (err) {
    console.warn("[pgvector] Nao disponivel — RAG desativado:", err.message);
  }

  // Conversas de teste do playground. Tabela separada de propósito: não polui
  // "mensagens"/"leads" nem o dashboard com tráfego de teste, mas fica gravada.
  // Antes o histórico vivia só em memória e todo deploy apagava — justo o
  // material que a gente usa pra achar defeito de comportamento.
  await db.query(`
    CREATE TABLE IF NOT EXISTS playground_mensagens (
      id          SERIAL PRIMARY KEY,
      session_id  TEXT NOT NULL,
      client_slug TEXT NOT NULL,
      role        TEXT NOT NULL,
      content     TEXT NOT NULL,
      rag_usado   JSONB DEFAULT '[]',
      tags        JSONB DEFAULT '[]',
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_playground_sessao ON playground_mensagens (session_id, created_at)`);

  // Contatos que já conversavam com este número antes da IA entrar. Serve pra
  // não atender quem já tem relação com o dono: contato pessoal, fornecedor,
  // cliente antigo que ele mesmo atende. Populado uma vez na instalação, a
  // partir das conversas que a instância do Evolution já tem.
  await db.query(`
    CREATE TABLE IF NOT EXISTS contatos_conhecidos (
      phone       TEXT PRIMARY KEY,
      nome        TEXT,
      origem      TEXT DEFAULT 'retrato_instalacao',
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  // Unidade que a pessoa escolheu no catálogo da loja. Fica FORA de
  // `qualificacao`, e isso é o ponto: o catálogo manda modelo, ano, km e preço
  // num texto de molde fixo, e quando esse texto passava pelo extrator ele
  // reescrevia com as próprias palavras — "HONDA BROS 160" virou "Broz 160",
  // "YAMAHA FZ15 ABS" virou "YAMAHA FZ15 2026", e em 2 de 13 leads a ficha
  // ficou VAZIA, com o vendedor recebendo "interesse: não informado" para quem
  // tinha escolhido uma unidade de R$ 62.990.
  //
  // Dado de molde fixo é lido por regra, não interpretado por modelo. Testado
  // nas 15 mensagens que já chegaram: 15 de 15 extraídas, zero erro.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS unidade_catalogo JSONB`);

  // Ids das unidades cujas fotos já foram enviadas nesta conversa. Guardado no
  // banco e não em memória de propósito: em memória, cada deploy reenviaria a
  // mesma foto para quem já recebeu, e nesta semana teve oito deploys.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS fotos_enviadas JSONB DEFAULT '[]'::jsonb`);
  // Áudios gravados já enviados nesta conversa. Mesma ideia de fotos_enviadas:
  // o áudio de localização é um só e mandar duas vezes soa automático.
  await db.query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS audios_enviados JSONB DEFAULT '[]'::jsonb`);

  // Tradução entre o código interno do WhatsApp (@lid) e o telefone.
  //
  // Por que no banco e não na memória: a tradução vivia num Map, e Map morre em
  // cada deploy. Em 03/12/2026 subiram cinco deploys — cinco vezes a tradução
  // foi zerada e o sistema teve que redescobrir tudo perguntando ao Evolution,
  // que responde conforme o pedaço de histórico que vem na amostra. Resultado:
  // a MESMA pessoa resolve numa hora e não resolve na outra, e cada falha abre
  // uma segunda pasta para ela. Guardado aqui, a tradução é aprendida uma vez e
  // vale para sempre — a pasta de cada pessoa passa a ser determinística.
  await db.query(`
    CREATE TABLE IF NOT EXISTS lid_telefone (
      lid         TEXT PRIMARY KEY,
      phone       TEXT NOT NULL,
      created_at  TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await db.query(`CREATE INDEX IF NOT EXISTS idx_lid_telefone_phone ON lid_telefone (phone)`);

  console.log("Banco de dados pronto.");
}

async function getHistory(userId) {
  const res = await db.query(
    `SELECT role, content FROM mensagens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 35`,
    [userId]
  );
  return res.rows.reverse();
}

async function getLead(phone) {
  const res = await db.query(
    `SELECT nome, empresa, endereco, stage, profile, last_summary, total_interactions, olivia_ativa,
            anuncio_origem, anuncio_id, anuncio_fonte, qualificacao, score, temperatura,
            unidade_catalogo
       FROM leads WHERE phone = $1`,
    [phone]
  );
  return res.rows[0] || null;
}

async function upsertLead(phone, { nome, empresa, endereco, stage } = {}) {
  await db.query(
    `INSERT INTO leads (phone, nome, empresa, endereco, stage, last_interaction_at, total_interactions)
     VALUES ($1, $2, $3, $4, COALESCE($5, 'novo'), NOW(), 1)
     ON CONFLICT (phone) DO UPDATE SET
       nome                = COALESCE($2, leads.nome),
       empresa             = COALESCE($3, leads.empresa),
       endereco            = COALESCE($4, leads.endereco),
       stage               = COALESCE($5, leads.stage),
       last_interaction_at = NOW(),
       total_interactions  = leads.total_interactions + 1`,
    [phone, nome || null, empresa || null, endereco || null, stage || null]
  );
  broadcastSSE("leads_update", { phone });
}

async function addToHistory(userId, role, content) {
  const res = await db.query(
    `INSERT INTO mensagens (user_id, role, content) VALUES ($1, $2, $3) RETURNING created_at`,
    [userId, role, content]
  );
  broadcastSSE("message", { phone: userId, role, content, created_at: res.rows[0]?.created_at });
}

async function salvarArteRaw(phone, rawMsg) {
  await db.query(
    `INSERT INTO leads (phone, arte_raw_msg) VALUES ($1, $2)
     ON CONFLICT (phone) DO UPDATE SET arte_raw_msg = $2`,
    [phone, JSON.stringify(rawMsg)]
  );
}

// Núcleo da transcrição, separado do WhatsApp de propósito: o mesmo caminho
// serve pro áudio que chega pela Evolution e pro endpoint de teste. Testar a
// transcrição sem depender de mandar áudio por WhatsApp é o que permite validar
// o pipeline antes de migrar de provedor.
async function transcreverBuffer(buffer, mimetype = "audio/ogg", nomeArquivo = "audio.ogg") {
  const FormData = require("form-data");
  const form = new FormData();
  form.append("file", buffer, { filename: nomeArquivo, contentType: mimetype });
  form.append("model", "whisper-large-v3");
  form.append("language", "pt");
  form.append("response_format", "text");

  const r = await axios.post(
    "https://api.groq.com/openai/v1/audio/transcriptions",
    form,
    { headers: { ...form.getHeaders(), Authorization: `Bearer ${GROQ_API_KEY}` }, maxBodyLength: Infinity }
  );
  return typeof r.data === "string" ? r.data.trim() : (r.data?.text || "").trim();
}

async function transcreverAudio(rawMsg) {
  const { base64, mimetype } = await obterBase64Midia(rawMsg);
  return transcreverBuffer(Buffer.from(base64, "base64"), mimetype || "audio/ogg");
}

async function obterBase64Midia(rawMsg) {
  const r = await axios.post(
    `${EVOLUTION_URL}/chat/getBase64FromMediaMessage/${EVOLUTION_INSTANCE}`,
    { message: rawMsg, convertToMp4: false },
    { headers: EVOLUTION_HEADERS() }
  );
  return { base64: r.data.base64, mimetype: r.data.mimetype || "image/jpeg" };
}

async function encaminharArteParaOperador(phone, rawMsg, caption) {
  if (NOTIFICACOES.whatsapp_responsavel === "PREENCHA_AQUI") return;
  try {
    const lead = await getLead(phone);
    const nome = lead?.nome || phone;
    const captionText = `Arte/referência de ${nome} (${phone})` + (caption ? `\n"${caption}"` : "");
    const { base64, mimetype } = await obterBase64Midia(rawMsg);
    await axios.post(
      `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
      { number: destinoWpp(NOTIFICACOES.whatsapp_responsavel), mediatype: "image", media: base64, mimetype, caption: captionText },
      { headers: EVOLUTION_HEADERS() }
    );
    console.log("[ARTE] Encaminhada para operador de:", phone);
  } catch (err) {
    console.error("[ARTE] Erro ao encaminhar arte para operador:", err.response?.data || err.message);
  }
}

// Foto de moto para avaliação de troca, encaminhada ao grupo que avalia. A IA
// pede as fotos e diz que mandou para avaliação; sem isto, a frase é mentira e
// a foto morre na conversa.
//
// DOIS FILTROS, E O SEGUNDO É DE SEGURANÇA. Só vai se a visão reconheceu uma
// moto E se troca está na mesa. O filtro da moto não é só relevância: com a
// ficha de financiamento pedindo CPF e documento, cliente manda print de RG e
// de comprovante, e isso não pode cair num grupo com quatro pessoas.
async function encaminharFotoAvaliacao(phone, rawMsg, caption, descricaoVisao) {
  const grupo = AGENT_CONFIG.grupoAvaliacao;
  if (!grupo || !rawMsg) return;
  try {
    const pareceMoto = /\bmoto|motocicleta|motoneta|scooter|guid[ãa]o|tanque|od[ôo]metro|pain[ée]l\b/i.test(descricaoVisao || "");
    if (!pareceMoto) return;

    const lead = await getLead(phone);
    const q    = lead?.qualificacao?.campos || {};
    const hist = (await getHistory(phone)).slice(-8).map(m => m.content).join(" ");
    const temTroca = q.tem_troca === "sim" || !!q.moto_troca || /\btroca\b|dar na troca|dou minha moto/i.test(hist);
    if (!temTroca) return;

    const linhas = [
      `AVALIAÇÃO DE TROCA — ${lead?.nome || "sem nome"} (${formatarTelefoneWA(phone)})`,
      q.moto_troca ? `Moto: ${q.moto_troca}` : null,
      q.modelo     ? `Quer levar: ${q.modelo}` : null,
      q.cidade     ? `Cidade: ${q.cidade}` : null,
      caption      ? `Legenda: "${caption}"` : null,
      `Conversa: https://wa.me/${formatarTelefoneWA(phone).replace(/\D/g, "")}`,
    ].filter(Boolean);

    const { base64, mimetype } = await obterBase64Midia(rawMsg);
    await axios.post(
      `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
      { number: grupo, mediatype: "image", media: base64, mimetype, caption: linhas.join("\n") },
      { headers: EVOLUTION_HEADERS() }
    );
    console.log("[AVALIACAO] Foto encaminhada ao grupo para:", phone);
  } catch (err) {
    console.error("[AVALIACAO] Erro ao encaminhar foto:", err.response?.data || err.message);
  }
}

// ─── VISÃO: ANÁLISE DE IMAGENS COM CLAUDE ────────────────────────────────────
// Recebe o rawMsg, NÃO a URL. A mídia do WhatsApp trafega criptografada: baixar
// a url direto devolve bytes cifrados, que a API de visão rejeita. O resultado
// era silencioso — a função devolvia null, a descrição ficava vazia e a IA
// recebia só "[o cliente enviou uma imagem]", sem nada dentro. Rodou assim por
// semanas: 37 imagens em produção, zero analisadas, nenhum erro no caminho.
// Descriptografar é o que getBase64FromMediaMessage faz, e é o que os fluxos de
// áudio e de relay já usavam.
async function analisarImagem(rawMsg) {
  try {
    const { base64, mimetype } = await obterBase64Midia(rawMsg);
    if (!base64) { console.error("[VISION] getBase64FromMediaMessage nao devolveu base64"); return null; }
    const mediaType = (mimetype || "image/jpeg").split(";")[0].trim();
    const tiposSuportados = ["image/jpeg", "image/png", "image/gif", "image/webp"];
    if (!tiposSuportados.includes(mediaType)) { console.error("[VISION] tipo nao suportado:", mediaType); return null; }

    const res = await axios.post(
      "https://api.anthropic.com/v1/messages",
      {
        model:      "claude-haiku-4-5-20251001",
        max_tokens: 300,
        messages:   [{
          role:    "user",
          content: [
            { type: "image", source: { type: "base64", media_type: mediaType, data: base64 } },
            { type: "text",  text: `Descreva esta imagem para a equipe de ${EMPRESA}, em até 4 linhas, de forma objetiva.

Se for comprovante de pagamento ou transferência (PIX, TED, depósito), transcreva literalmente o que está visível: valor, data e hora, nome do pagador, nome do favorecido, instituição e identificador da transação. Não conclua se o pagamento é verdadeiro nem se o dinheiro entrou — isso não se verifica por imagem. Apenas transcreva o que está escrito e diga se algum desses campos não aparece.

Se for outro tipo de imagem (foto de veículo, documento, print de conversa, local), diga o que é e o que aparece de relevante.

Responda em português.` }
          ]
        }]
      },
      {
        headers: {
          "x-api-key":         ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type":      "application/json",
        },
      }
    );
    return res.data.content?.[0]?.text || null;
  } catch (err) {
    console.error("[VISION] Erro ao analisar imagem:", err.response?.data || err.message);
    return null;
  }
}

// ─── BRAIN: RAG + PERFIL DE LEAD ─────────────────────────────────────────────
async function gerarEmbedding(texto) {
  const res = await axios.post(
    "https://api.voyageai.com/v1/embeddings",
    { model: "voyage-3-lite", input: [texto] },
    { headers: { Authorization: "Bearer " + VOYAGE_API_KEY, "Content-Type": "application/json" } }
  );
  return res.data.data[0].embedding;
}

// Threshold calibrado empiricamente com voyage-3-lite: match direto de contexto
// salvo fica em ~0.5-0.55, relacionado mas genérico em ~0.35-0.45, irrelevante
// tende a ficar abaixo de ~0.31. 0.35 pega objeção real (mesmo com frase curta e
// coloquial) com margem seguindo abaixo do que aparece pra pergunta fora do
// escopo da base. Reajustar se a base crescer muito ou mudar de embedding model
// — vale reauditar com /admin/knowledge/search?minSim=0 de tempos em tempos.
// Confere se todo valor em R$ que a IA citou existe de fato na tabela do prompt.
// Alucinação de dígito em preço é o erro mais caro deste sistema: num teste a IA
// cotou R$ 27.490 numa moto de R$ 17.490, dez mil reais de diferença, sem nada
// no sistema percebendo. Aqui não bloqueia a resposta, mas deixa rastro no log e
// aparece no playground, que é o que permite pegar antes de virar rotina.
function conferirPrecos(texto, instrucoes) {
  const daTabela = new Set((instrucoes.match(/R\$ ?[\d.]+/g) || []).map(v => v.replace(/[^\d]/g, "")));
  if (daTabela.size === 0) return [];
  const citados = (texto.match(/R\$ ?[\d.]+/g) || []).map(v => v.replace(/[^\d]/g, ""));
  // valores curtos são troco de conversa (ex: "R$ 50"), não cotação de máquina
  return [...new Set(citados.filter(v => v.length >= 4 && !daTabela.has(v)))];
}

// Gera a resposta e, se aparecer valor em R$ que não existe na tabela, tenta de
// novo uma vez. Validar preço DENTRO do modelo não funciona: quando eu mandei
// ela "conferir o valor antes de mandar", a conferência saiu no texto pro
// cliente, em inglês ("Wait, let me re-check the price"). O único lugar onde
// essa checagem funciona é aqui fora, depois da resposta pronta.
async function gerarRespostaValidada(payload, instrucoes) {
  let resposta = await chamarClaude(payload);
  let texto    = resposta.data.content?.[0]?.text || "";

  const suspeitos = conferirPrecos(texto, instrucoes);
  if (suspeitos.length) {
    console.warn("[PRECO][SUSPEITO] regenerando. valores fora da tabela:", suspeitos.join(", "));
    const segunda = await chamarClaude(payload);
    const texto2  = segunda.data.content?.[0]?.text || "";
    const ainda   = conferirPrecos(texto2, instrucoes);
    if (ainda.length) {
      console.error("[PRECO][PERSISTE] segunda tentativa também citou valor fora da tabela:", ainda.join(", "));
    }
    // fica com a segunda se ela estiver limpa; senão devolve a primeira mesmo,
    // já logada, em vez de deixar o cliente sem resposta
    if (!ainda.length) { resposta = segunda; texto = texto2; }
  }
  return { resposta, texto, suspeitos };
}

function normalizarTexto(s) {
  return (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
}

// Cliente escreve como fala, não como a gente catalogou: quem procura a 270 FI
// digita "270 fi" ou "fi 270" com a mesma naturalidade. Sem aceitar a ordem
// invertida, "queria saber da fi 270" não casava com nenhum termo, o filtro
// descartava a ficha e a IA respondia "confirmo e retorno" sobre dado indexado.
// Só inverte termo de duas palavras — é onde a troca acontece na prática.
function formasDoTermo(termo) {
  const t = normalizarTexto(termo).trim();
  const partes = t.split(/\s+/).filter(Boolean);
  return partes.length === 2 ? [t, `${partes[1]} ${partes[0]}`] : [t];
}

function textoMencionaTermo(textoNormalizado, termo) {
  return formasDoTermo(termo).some(f => textoNormalizado.includes(f));
}

// Termos de escopo cadastrados no conhecimento do cliente (metadata.termos).
// Cacheado porque muda pouco e seria uma consulta a cada mensagem recebida.
const escopoTermosCache = new Map(); // clientId -> { termos, ts }
const ESCOPO_TTL_MS = 10 * 60 * 1000;

async function termosDeEscopo(clientId) {
  const cache = escopoTermosCache.get(clientId);
  if (cache && Date.now() - cache.ts < ESCOPO_TTL_MS) return cache.termos;
  try {
    const res = await db.query(
      `SELECT DISTINCT jsonb_array_elements_text(metadata->'termos') AS termo
       FROM knowledge_base
       WHERE client_id = $1 AND metadata ? 'termos'`,
      [clientId]
    );
    // Mais longo primeiro: numa conversa que citou "250 rxi-r", queremos casar
    // com ele e não com o "250 rxi" que está contido dentro dele.
    const termos = res.rows.map(r => r.termo).sort((a, b) => b.length - a.length);
    escopoTermosCache.set(clientId, { termos, ts: Date.now() });
    return termos;
  } catch (err) {
    console.error("[RAG] Erro ao carregar termos de escopo:", err.message);
    return [];
  }
}

// Qual produto a conversa está tratando. Varre o histórico do mais recente pro
// mais antigo, então trocar de assunto no meio da conversa funciona: passa a
// valer o último citado.
// Varre a conversa INTEIRA, incluindo o que a IA disse. Quem citou o produto não
// importa para saber do que se está falando: quando ela recomenda um modelo e o
// cliente responde "por favor" ou "essa mesmo", o assunto é o modelo que ela
// nomeou. Olhar só o cliente fazia a busca sair sem modelo justamente nesse
// caso, e ela pedia pra confirmar spec de ficha que estava indexada.
//
// Isso é diferente do texto da query (montarQueryRAG), que segue usando só
// mensagens do cliente: lá a fala da IA enviesaria a busca pro que ela já disse.
function assuntoDaConversa(historico, termos) {
  if (!termos || termos.length === 0) return null;
  const msgs = historico || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const texto = normalizarTexto(msgs[i].content);
    const achado = termos.find(t => textoMencionaTermo(texto, t));
    if (achado) return achado;
  }
  return null;
}

// Monta a query de busca a partir das últimas mensagens DO CLIENTE (o histórico
// recebido já inclui a mensagem atual). Só mensagens do cliente entram: incluir
// as respostas da IA enviesaria a busca pro que ela já disse.
//
// O "assunto" é o que conserta conversa longa. Sem ele, o nome do modelo saía da
// janela depois de duas ou três trocas e o filtro de escopo — corretamente —
// descartava a ficha, porque a pergunta não citava produto nenhum. Resultado: a
// IA dizia "confirmo e retorno" sobre dado que estava indexado. Com o assunto
// grudado na query, a conversa continua sabendo do que se trata.
function montarQueryRAG(historico, janela = 3, assunto = null) {
  const base = (historico || [])
    .filter(m => m.role === "user")
    .slice(-janela)
    .map(m => m.content)
    .join(" ");
  const precisaAssunto = assunto && !normalizarTexto(base).includes(normalizarTexto(assunto));
  return (precisaAssunto ? assunto + " " + base : base).slice(0, 1000);
}

// Barreira contra contaminação entre modelos. Busca por similaridade não sabe
// que "MXF 270 FI" e "Wolf 550" são produtos diferentes: perguntar a spec de um
// recuperava a ficha do outro acima do threshold, e o modelo podia atribuir
// peso/potência do produto errado ao cliente. Isso piora conforme a base cresce.
//
// Entradas com metadata.termos só sobrevivem se a query mencionar de fato aquele
// produto. Entradas sem termos (script de objeção, institucional) passam sempre,
// porque não são específicas de um item.
//
// metadata.excluir resolve o caso do nome de um modelo ser prefixo de outro:
// "250 rxi" está inteiro dentro de "250 rxi-r", e "300 tsx" dentro de "300 tsx-r".
// Sem exclusão, perguntar da versão -R traria também a ficha da versão base, que
// tem componentes e preço diferentes. Se a query casar com algo em excluir, a
// entrada cai mesmo que um termo tenha batido.
// Pergunta comparativa precisa das duas fichas por definição. Sem isto, o
// mecanismo que separa variante base da versão -R trabalhava contra: cliente
// perguntou "qual a diferença dela pra 300" depois de falar da 300 TSX-R, e a
// ficha da 300 TSX foi descartada, porque "300" sozinho não é termo cadastrado
// (não pode ser, colide com XWOLF 300). Falar do modelo só pelo número é o
// normal do cliente, então na comparação a exclusão é suspensa.
const MARCAS_COMPARACAO = ["diferenca", "diferencas", "diferente", "compar", "versus", " vs ",
                            "melhor que", "entre a ", "entre o ", "qual das", "qual dos"];

function ehComparacao(queryNormalizada) {
  return MARCAS_COMPARACAO.some(m => queryNormalizada.includes(m));
}

function filtrarPorEscopo(rows, queryText) {
  const q = normalizarTexto(queryText);
  const comparando = ehComparacao(q);
  const mantidos = [];
  const descartados = [];
  for (const r of rows) {
    const termos = r.metadata?.termos;
    if (!Array.isArray(termos) || termos.length === 0) { mantidos.push(r); continue; }

    // Apaga do texto as ocorrências das variantes a excluir ANTES de testar os
    // termos, em vez de descartar a entrada de cara. Assim "250 rxi-r" deixa de
    // contar como menção à "250 rxi" — mas numa pergunta comparativa ("a 250 rxi
    // e a rxi-r") o "250 rxi" que sobra ainda casa, e as duas fichas vêm, que é
    // o certo pra comparar. Descartar direto fazia a comparação perder a base.
    let alvo = q;
    const excluir = comparando ? null : r.metadata?.excluir;
    if (Array.isArray(excluir)) {
      for (const t of excluir) {
        for (const forma of formasDoTermo(t)) alvo = alvo.split(forma).join(" ");
      }
    }
    if (termos.some(t => textoMencionaTermo(alvo, t))) mantidos.push(r);
    else descartados.push(r.metadata?.escopo || termos[0]);
  }
  if (descartados.length) {
    console.log("[RAG] descartado por escopo:", descartados.join(", "));
  }
  // Sinal de alerta: a busca por similaridade achou candidatos, e o filtro
  // derrubou TODOS. Ou o cliente perguntou de produto que não temos ficha
  // (esperado), ou ele escreveu o nome de um jeito que a gente não previu —
  // que foi a causa dos três últimos bugs de "confirmo e retorno" sobre dado
  // indexado. Logar isso é o que troca "esperar o cliente reportar" por
  // "aparece no log". Vale varrer periodicamente atrás de formas novas.
  if (rows.length > 0 && mantidos.length === 0) {
    console.warn("[RAG][ESCOPO-ZERO] nenhum resultado sobreviveu. query:", queryText.slice(0, 120),
                 "| candidatos descartados:", descartados.join(", "));
  }
  return mantidos;
}

// strict = true propaga o erro em vez de devolver lista vazia. No atendimento
// real queremos degradar em silêncio (melhor responder sem conhecimento do que
// não responder), mas no diagnóstico isso escondia falha de API disfarçada de
// "nada encontrado" — e leva a conclusão errada sobre a qualidade da base.
async function buscarConhecimento(mensagem, topK = 4, minSimilarity = 0.35, clientId = CLIENT_ID, strict = false) {
  if (!VOYAGE_API_KEY) {
    if (strict) throw new Error("VOYAGE_API_KEY não configurado");
    return [];
  }
  try {
    let emb;
    try {
      emb = await gerarEmbedding(mensagem);
    } catch (err) {
      // Retry — o Voyage free tier rate-limita fácil e uma falha aqui fazia a
      // Olivia responder sem nenhum contexto de conhecimento, em silêncio.
      await new Promise(r => setTimeout(r, 1500));
      emb = await gerarEmbedding(mensagem);
    }
    const embStr = "[" + emb.join(",") + "]";
    // Busca com folga (topK * 3) porque o filtro de escopo abaixo pode descartar
    // resultados — sem a folga, uma ficha de outro modelo ocupando o topo faria
    // a resposta certa ficar de fora do limite.
    const res    = await db.query(
      `SELECT content, context, source_type, metadata,
              1 - (embedding <=> $1::vector) AS similarity
       FROM knowledge_base
       WHERE client_id = $3
         AND 1 - (embedding <=> $1::vector) >= $4
       ORDER BY similarity DESC
       LIMIT $2`,
      [embStr, topK * 3, clientId, minSimilarity]
    );
    return filtrarPorEscopo(res.rows, mensagem).slice(0, topK);
  } catch (err) {
    // Loga distinto de "0 resultados": aqui a busca FALHOU, não é ausência de
    // conhecimento relevante. Sem essa distinção não dá pra saber se a base
    // está ruim ou se a API de embedding está caindo.
    console.error("[RAG][FALHA] Busca não executada:", err.response?.data?.error || err.message);
    if (strict) throw err;
    return [];
  }
}

async function atualizarPerfilLead(phone) {
  try {
    const history = await getHistory(phone);
    if (history.length < 3) return;
    const conversa = history.map(m => m.role + ": " + m.content).join("\n");

    // O que já se sabia deste cliente. Sem isso a memória de longo prazo era uma
    // ilusão: o operador || do JSONB SUBSTITUI a chave, então cada resumo novo
    // apagava o anterior. Quem contou na segunda-feira que mora em Contagem
    // sumia do registro na quarta. Agora o resumidor recebe o registro atual e
    // mescla, em vez de sobrescrever às cegas.
    const anterior = await db.query(`SELECT profile FROM leads WHERE phone = $1`, [phone]);
    const perfilAtual = anterior.rows[0]?.profile || {};
    const temHistorico = Object.keys(perfilAtual).length > 0;
    const blocoAnterior = temHistorico
      ? `\n\nREGISTRO ATUAL DESTE CLIENTE (de conversas anteriores):\n${JSON.stringify(perfilAtual, null, 2)}\n\n` +
        `Atualize esse registro com o que a conversa abaixo acrescenta. Regras da mesclagem:\n` +
        `- Carregue adiante o que continua valendo, mesmo que a conversa nova não repita.\n` +
        `- Corrija o que a conversa nova contradiz — o mais recente vence.\n` +
        `- Remova de pendencias o que já foi resolvido.\n` +
        `- Não duplique o mesmo fato escrito de outro jeito.`
      : "";

    const res = await chamarClaude({
      model:      "claude-haiku-4-5-20251001",
      max_tokens: 700,
      system:     `Você analisa conversas de atendimento da ${EMPRESA} e extrai um registro estruturado em JSON. Seja literal: registre o que foi dito, não o que você supõe.`,
      messages:   [{ role: "user", content: `Extraia da conversa, em JSON:
{
  "fatos": "dados objetivos que o cliente informou ou que foram confirmados: nome, produto de interesse, cidade, valores citados, datas. Só o que está escrito na conversa.",
  "compromissos": "o que a atendente afirmou ou prometeu ao cliente: preços informados, prazos, especificações passadas, encaminhamentos. Isso existe para ela não se contradizer depois.",
  "pendencias": "o que ficou em aberto e precisa de retorno",
  "inferencias": "leitura de intenção ou perfil. Isto é hipótese, não fato — marque como tal e não invente sinal que a conversa não dá.",
  "produto_interesse": "produto ou plano específico, se houver",
  "resumo": "duas ou três frases, orientado a decisão e pendência, não narrativo"
}

Não escreva "o cliente disse X e a atendente respondeu Y". Registre o estado atual: o que se sabe, o que foi prometido, o que falta.${blocoAnterior}

Conversa:
${conversa}` }],
    });
    const texto     = res.data.content?.[0]?.text || "";
    const jsonMatch = texto.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const jsonLimpo = jsonMatch[0].replace(/[\r\n]+/g, " ").replace(/,\s*}/g, "}");
      const perfil = JSON.parse(jsonLimpo);
      await db.query(
        `UPDATE leads SET profile = profile || $2, last_summary = $3,
                profile_updated_at = NOW(), resumo_ate_interacao = total_interactions
         WHERE phone = $1`,
        [phone, JSON.stringify(perfil), perfil.resumo || null]
      );
      console.log("[BRAIN] Perfil atualizado para:", phone);
    }
  } catch (err) {
    console.error("[BRAIN] Erro ao atualizar perfil:", err.message);
  }
}

// A cada quantas interações o resumo é refeito. O gatilho era só de 24h, o que
// tornava o resumo inútil DENTRO de uma conversa: quem falava 30 mensagens
// seguidas nunca via o resumo atualizar, e o que saía da janela de histórico se
// perdia de vez. Agora conta interação também.
const INTERACOES_POR_RESUMO = 8;

async function verificarAtualizacaoPerfil(phone) {
  try {
    const res = await db.query(
      `SELECT profile_updated_at, total_interactions, resumo_ate_interacao FROM leads WHERE phone = $1`,
      [phone]
    );
    if (!res.rows[0]) return;
    const { profile_updated_at, total_interactions, resumo_ate_interacao } = res.rows[0];
    if (total_interactions < 3) return;

    const desdeUltimoResumo = total_interactions - (resumo_ate_interacao || 0);
    const ultimaAtt         = profile_updated_at ? new Date(profile_updated_at).getTime() : 0;
    const VINTE_QUATRO_H    = 24 * 60 * 60 * 1000;

    if (desdeUltimoResumo >= INTERACOES_POR_RESUMO || Date.now() - ultimaAtt >= VINTE_QUATRO_H) {
      atualizarPerfilLead(phone); // fire and forget
    }
  } catch (err) {
    console.error("[BRAIN] Erro ao verificar perfil:", err.message);
  }
}

// ─── QUALIFICAÇÃO ESTRUTURADA DO LEAD ────────────────────────────────────────
// Só existe quando o cliente declara AGENT_CONFIG.qualificacao: um dicionário
// de campos (com as opções válidas de cada um) e uma função pontuar(campos)
// que devolve score, temperatura, motivos e o que falta perguntar. O servidor
// não conhece o negócio: extrai o que o cliente pede e pontua com a régua dele.
//
// Separado de atualizarPerfilLead de propósito. Aquele é texto livre pra IA
// lembrar do cliente; este é enum por campo, que é o que permite ordenar uma
// fila sem reler conversa. Roda a cada turno e MESCLA com o que já se sabia:
// a pessoa conta a forma de pagamento numa mensagem e a CNH três depois, e o
// lead que some no meio precisa aparecer no painel com o que já disse.
function normalizarOpcao(v) {
  return String(v).toLowerCase().trim()
    .normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[\s-]+/g, "_");
}

// O trecho citado pelo extrator tem que existir na fala do cliente. Sem esta
// trava o Haiku preenchia por ausência: "tem CB 500 aí?" virava cnh=nao,
// entrada=nao na primeira mensagem, e como a mesclagem
// carrega o valor adiante, "sem habilitação" grudava no lead até o fim. Pedir
// a citação e conferir tira a dedução do caminho (LICOES-DE-PROMPT, item 1).
// Confere por palavras, não por substring exata: o modelo às vezes aparta ou
// corrige acento ao citar.
function trechoConfere(trecho, textoCliente) {
  const palavras = normalizarTexto(String(trecho || "")).split(/[^a-z0-9]+/).filter(w => w.length >= 3);
  if (!palavras.length) return false;
  const achadas = palavras.filter(w => textoCliente.includes(w)).length;
  return achadas / palavras.length >= 0.6;
}

async function extrairQualificacao(config, history, anterior = {}) {
  const q = config.qualificacao;
  if (!q || !history || history.length < 2) return null;

  const conversa     = history.map(m => (m.role === "user" ? "cliente" : "atendente") + ": " + m.content).join("\n");
  const textoCliente = normalizarTexto(history.filter(m => m.role === "user").map(m => m.content).join(" "));
  const descricao    = Object.entries(q.campos).map(([k, c]) => c.opcoes
    ? `  "${k}": {"valor": "uma de: ${c.opcoes.join(" | ")}, ou null", "trecho": "as palavras do cliente que justificam"}  // ${c.desc}`
    : `  "${k}": "texto curto ou null"  // ${c.desc}`
  ).join(",\n");
  const conhecido = Object.keys(anterior).length
    ? `\n\nO QUE JÁ FOI EXTRAÍDO DESTA MESMA CONVERSA ANTES:\n${JSON.stringify(anterior)}\n` +
      `Mantenha o que continua valendo. Se a conversa contradisser, o mais recente vence. Devolva a ficha completa, não só o que mudou.`
    : "";

  const res = await chamarClaude({
    model:      "claude-haiku-4-5-20251001",
    max_tokens: 900,
    system:     `Você lê conversas de atendimento da ${config.company} e preenche uma ficha em JSON.\n` +
                `null é a resposta padrão de todo campo. Você só preenche quando o CLIENTE disse aquilo com palavras, e copia o trecho dele. ` +
                `Não deduza por ausência: quem não falou de CNH não é "nao", quem não falou de renda não é "sem_comprovante", quem não falou de entrada não é "nao". ` +
                `O que a atendente perguntou, ofereceu ou supôs não conta. A atendente se chama ${config.name}: isso nunca é o nome do cliente. ` +
                `Quando o campo lista opções, o valor é exatamente uma delas.`,
    messages:   [{ role: "user", content:
      `Campos da ficha:\n{\n${descricao}\n}${conhecido}\n\nConversa:\n${conversa}\n\nResponda só com o JSON, sem comentários.` }],
  });
  const texto = res.data.content?.[0]?.text || "";
  const m = texto.match(/\{[\s\S]*\}/);
  if (!m) return null;
  let extraido;
  try { extraido = JSON.parse(m[0]); } catch { return null; }

  const campos = { ...anterior };
  for (const [k, c] of Object.entries(q.campos)) {
    const bruto = extraido[k];
    if (bruto === null || bruto === undefined || bruto === "" || bruto === "null") continue;
    if (c.opcoes) {
      const valor  = normalizarOpcao(typeof bruto === "object" ? bruto.valor : bruto);
      const trecho = typeof bruto === "object" ? bruto.trecho : "";
      if (!c.opcoes.includes(valor) || valor === "null") continue;   // fora da lista não entra
      if (!trechoConfere(trecho, textoCliente)) {
        console.log(`[QUALIFICACAO] descartado ${k}=${valor}: trecho não confere (${JSON.stringify(trecho).slice(0, 60)})`);
        continue;
      }
      campos[k] = valor;
    } else {
      const v = String(typeof bruto === "object" ? bruto.valor || "" : bruto).trim();
      if (!v || v === "null") continue;
      // Texto livre marcado com `conferir` precisa estar na fala do cliente.
      // Sem isso o nome da atendente virou nome do lead ("nome=Bia").
      if (c.conferir && !trechoConfere(v, textoCliente)) {
        console.log(`[QUALIFICACAO] descartado ${k}=${JSON.stringify(v).slice(0, 60)}: não está na fala do cliente`);
        continue;
      }
      campos[k] = v.length > 300 ? v.slice(0, 300).replace(/\s+\S*$/, "") : v;
    }
  }
  return campos;
}

// Ficha legível, com os rótulos e valores do cliente. Vai na notificação, no
// bloco de contexto do prompt e no playground.
function fichaQualificacao(campos = {}, separador = "\n", config = AGENT_CONFIG) {
  const q = config.qualificacao || {};
  const rot = q.rotulos || {}, val = q.valores || {};
  return Object.keys(q.campos || {})
    .filter(k => campos[k] && k !== "observacoes")
    .map(k => `${rot[k] || k}: ${val[campos[k]] || campos[k]}`)
    .join(separador);
}

// Extrai, pontua e grava. Chamada a cada turno (fire and forget) e de forma
// síncrona no handler de LEAD_QUALIFICADO, pra notificação sair com a ficha
// final. Devolve o registro gravado, ou null se não havia o que gravar.
async function atualizarQualificacao(phone, { forcar = false } = {}) {
  if (!AGENT_CONFIG.qualificacao) return null;
  try {
    const atual = (await db.query(`SELECT qualificacao, olivia_ativa FROM leads WHERE phone = $1`, [phone])).rows[0];
    // Depois da passagem quem fala é o vendedor. O que ele combina não é dado
    // do cliente e não deve mexer na nota.
    if (!forcar && atual?.olivia_ativa === false) return null;
    const anterior = atual?.qualificacao?.campos || {};
    const campos   = await extrairQualificacao(AGENT_CONFIG, await getHistory(phone), anterior);
    if (!campos) return null;
    const nota     = AGENT_CONFIG.qualificacao.pontuar(campos);
    const registro = { campos, motivos: nota.motivos, faltando: nota.faltando };
    await db.query(
      `UPDATE leads SET qualificacao = $2, score = $3, temperatura = $4, qualificacao_updated_at = NOW(),
                        nome = COALESCE(nome, $5)
       WHERE phone = $1`,
      [phone, JSON.stringify(registro), nota.score, nota.temperatura, campos.nome || null]
    );
    broadcastSSE("leads_update", { phone });
    console.log("[QUALIFICACAO]", phone, "|", nota.temperatura, nota.score, "|", nota.motivos.join("; ") || "sem motivos");
    return { ...registro, score: nota.score, temperatura: nota.temperatura };
  } catch (err) {
    console.error("[QUALIFICACAO] erro:", err.message);
    return null;
  }
}

// ─── RELAY DO RESPONSÁVEL ────────────────────────────────────────────────────
async function processarMensagemResponsavel(body) {
  const texto = body.text?.message || body.image?.caption || body.document?.caption || "";

  // Tenta extrair o telefone do cliente por dois caminhos
  let clientePhone = null;

  // Caminho 1: prefixo @55... no início da mensagem
  const matchPrefixo = texto.match(/^@(\d+)\s*([\s\S]*)/);
  if (matchPrefixo) {
    clientePhone = matchPrefixo[1];
  }

  console.log("[RELAY] clientePhone extraido:", clientePhone, "| texto:", texto, "| tipo:", body.image ? "imagem" : body.document ? "documento" : "texto");

  if (!clientePhone) {
    await sendZAPIMessage(
      NOTIFICACOES.whatsapp_responsavel,
      "Não consegui identificar o cliente destino.\n\nInicie a mensagem com @55DDD99999999 seguido do texto.\nExemplo: @5511999998888 Segue o orçamento."
    );
    return;
  }

  const intro = "Segue uma mensagem da nossa equipe:";
  const conteudo = matchPrefixo ? matchPrefixo[2].trim() : texto.trim();

  try {
    if ((body.image?.imageUrl || body.document?.documentUrl) && body.rawMsg) {
      const { base64, mimetype } = await obterBase64Midia(body.rawMsg);
      const mediaType   = body.image ? "image" : "document";
      const captionText = intro + (conteudo ? "\n" + conteudo : "");
      const payload     = { number: destinoWpp(clientePhone), mediatype: mediaType, media: base64, mimetype, caption: captionText };
      if (body.document) payload.fileName = body.document.fileName || "documento.pdf";
      await axios.post(
        `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
        payload,
        { headers: EVOLUTION_HEADERS() }
      );
      console.log("[RELAY] Midia encaminhada via getBase64FromMediaMessage para:", clientePhone);
    } else if (conteudo) {
      await sendZAPIMessage(clientePhone, intro + "\n\n" + conteudo);
    } else {
      await sendZAPIMessage(NOTIFICACOES.whatsapp_responsavel, "Mensagem vazia. Nada foi enviado.");
      return;
    }

    let registroHistorico;
    if (body.image?.imageUrl) {
      registroHistorico = "[RELAY:ARTE] A equipe enviou uma arte para avaliação." + (conteudo ? " " + conteudo : "");
    } else if (body.document?.documentUrl) {
      registroHistorico = "[RELAY:DOCUMENTO] A equipe enviou um documento: " + (body.document.fileName || "documento.pdf") + (conteudo ? " — " + conteudo : "");
    } else {
      registroHistorico = "[RELAY:MENSAGEM] " + conteudo;
    }
    await addToHistory(clientePhone, "assistant", registroHistorico);

    console.log("[RELAY] Mensagem encaminhada para cliente:", clientePhone);
    await sendZAPIMessage(NOTIFICACOES.whatsapp_responsavel, "Mensagem encaminhada para " + clientePhone + ".");
  } catch (err) {
    console.error("Erro no relay:", JSON.stringify(err.response?.data || err.message));
    await sendZAPIMessage(NOTIFICACOES.whatsapp_responsavel, "Erro ao encaminhar a mensagem. Tente novamente.");
  }
}

// ─── SSE (PUSH PARA DASHBOARD) ───────────────────────────────────────────────
const sseClients = new Set();

function broadcastSSE(type, data) {
  const payload = `data: ${JSON.stringify({ type, ...data })}\n\n`;
  sseClients.forEach(res => {
    try { res.write(payload); } catch { sseClients.delete(res); }
  });
}

// ─── DEBOUNCE DE MENSAGENS ───────────────────────────────────────────────────
const pendingMessages   = {};
const lastResponseTime  = {};
const processingUsers   = new Set();
// Quanto esperar depois da ÚLTIMA mensagem antes de responder. O timer
// reinicia a cada mensagem nova, então o valor é o tamanho do silêncio que
// conta como "o cliente terminou de falar", não um atraso fixo.
//
// Por cliente porque o ritmo muda: na Protásio o cliente manda "opa", "blz?",
// "to procurando uma moto" em mensagens separadas, e com 5s saíam duas
// respostas desconexas — a segunda repetindo a pergunta da primeira. 8s cobre
// mais a rajada, ao custo de a conversa de mensagem única ficar 3s mais lenta.
//
// O ideal seria esperar enquanto o cliente está digitando ou gravando áudio,
// mas o Evolution 2.3.7 não expõe rota para assinar presença: existe só
// chat/sendPresence, que serve para MOSTRAR "digitando" a ele. PRESENCE_UPDATE
// está no enum de eventos do webhook, mas sem o subscribe do Baileys não há
// garantia de que chega. Se um dia chegar, é aqui que entra.
const DEBOUNCE_MS       = AGENT_CONFIG.debounceMs || 5000;
const POST_RESPONSE_MS  = 5000;

// Idade a partir da qual a mensagem do cliente deixa de ser tratada como
// "chegou agora". Toda reconexão do WhatsApp despeja de uma vez a fila que
// ficou pendurada: em 03/12 a instância da Protásio reconectou 30 vezes num dia
// e as mensagens chegaram em rajadas a cada ~50 minutos, uma conversa inteira
// gravada no mesmo segundo.
//
// Passar desta idade NÃO cala a IA — só manda ela conferir antes de falar. A
// primeira versão disto era um corte cego: mensagem velha não era respondida,
// ponto. Está errado. Se ninguém humano continuou a conversa, não existe quem
// atropelar, e responder atrasado é melhor que deixar o cliente sem resposta.
// Quem decide é a pergunta do `humanoFalouDepois` abaixo.
const IDADE_MAXIMA_MS   = (AGENT_CONFIG.idadeMaximaMin || 10) * 60 * 1000;

// "Digitando..." enquanto a janela de debounce corre. Com 15 segundos de espera
// — que é o que a Protásio pediu para conseguir ler a rajada inteira antes de
// responder — o silêncio fica longo demais e a pessoa acha que ninguém viu a
// mensagem. O indicador resolve isso e ainda reforça que do outro lado tem
// gente. Ele expira sozinho em poucos segundos no WhatsApp, então é reenviado
// a cada 4s até a resposta sair.
const digitando = {};   // userId -> intervalo

async function mostrarDigitando(userId) {
  if (!AGENT_CONFIG.mostrarDigitando) return;
  if (digitando[userId]) return;
  // Lead com a IA pausada não pode ver "digitando": quem responde ali é gente,
  // no tempo dela, e o indicador prometeria uma resposta que não vem da IA.
  try {
    const lead = await getLead(userId);
    if (lead?.olivia_ativa === false) return;
  } catch { /* se a consulta falhar, mostra mesmo assim: errar para o lado de parecer vivo */ }
  const enviar = async () => {
    try {
      await axios.post(
        `${EVOLUTION_URL}/chat/sendPresence/${EVOLUTION_INSTANCE}`,
        { number: destinoWpp(userId), presence: "composing", delay: 4000 },
        { headers: EVOLUTION_HEADERS() }
      );
    } catch (err) {
      // Indicador é enfeite: se falhar, a resposta continua saindo normalmente.
      console.warn("[PRESENCE] falhou:", err.response?.status || err.message);
      pararDigitando(userId);
    }
  };
  if (digitando[userId]) return;   // outra rajada ligou enquanto a consulta corria
  enviar();
  digitando[userId] = setInterval(enviar, 4000);
}

function pararDigitando(userId) {
  if (!digitando[userId]) return;
  clearInterval(digitando[userId]);
  delete digitando[userId];
}

function enfileirarMensagem(userId, item) {
  if (!pendingMessages[userId]) {
    pendingMessages[userId] = { timer: null, items: [] };
  }
  pendingMessages[userId].items.push(item);
  clearTimeout(pendingMessages[userId].timer);
  mostrarDigitando(userId).catch(() => {});

  const sinceLastResponse = Date.now() - (lastResponseTime[userId] || 0);
  const emProcessamento   = processingUsers.has(userId);
  const delay = (sinceLastResponse < POST_RESPONSE_MS || emProcessamento)
    ? Math.max(POST_RESPONSE_MS - sinceLastResponse, 0) + DEBOUNCE_MS
    : DEBOUNCE_MS;

  pendingMessages[userId].timer = setTimeout(
    () => processarMensagensPendentes(userId),
    delay
  );
}

// Marca o prompt de sistema como cacheável. Ele é 97% dos tokens de entrada de
// toda chamada (13 mil tokens, contra ~500 de histórico) e é idêntico entre
// mensagens: só muda quando sai deploy. Sem isso a gente paga o preço cheio por
// ele em cada mensagem de cada cliente.
// A leitura do cache custa 10% e a escrita 125%, então compensa a partir da
// segunda chamada dentro da janela. Como o mesmo prompt serve todos os leads em
// atendimento, na prática é quase sempre leitura.
// O campo system precisa virar array de blocos para aceitar cache_control; em
// string simples a API ignora silenciosamente e continua cobrando cheio.
function comCachePrompt(payload) {
  if (!payload?.system || typeof payload.system !== "string") return payload;
  return {
    ...payload,
    system: [{ type: "text", text: payload.system, cache_control: { type: "ephemeral", ttl: "1h" } }],
  };
}

async function chamarClaude(payload, tentativa = 1) {
  try {
    const r = await axios.post(
      "https://api.anthropic.com/v1/messages",
      comCachePrompt(payload),
      {
        headers: {
          "x-api-key":         ANTHROPIC_API_KEY,
          "anthropic-version": "2023-06-01",
          "Content-Type":      "application/json",
        },
      }
    );
    // Sem esse log não há como saber se o cache está pegando: a API não
    // reclama quando o cache_control é ignorado, ela só cobra o preço cheio.
    // "leu" alto e "escreveu" zero é o estado saudável.
    const u = r.data?.usage;
    if (u) {
      // O detalhamento por TTL confirma que a entrada foi gravada como 1h e não
      // como 5min: sem ele, "escreveu cache" sozinho não diz qual janela valeu.
      const cc = u.cache_creation || {};
      const janela = cc.ephemeral_1h_input_tokens ? " (1h)" : cc.ephemeral_5m_input_tokens ? " (5min)" : "";
      console.log("[TOKENS] entrada:", u.input_tokens,
                  "| escreveu cache:", (u.cache_creation_input_tokens ?? 0) + janela,
                  "| leu cache:", u.cache_read_input_tokens ?? 0,
                  "| saida:", u.output_tokens);
    }
    return r;
  } catch (err) {
    const tipo = err.response?.data?.error?.type;
    if (tipo === "overloaded_error" && tentativa < 4) {
      const delay = tentativa * 3000;
      console.log(`[CLAUDE] Sobrecarga — tentativa ${tentativa}/3, aguardando ${delay / 1000}s...`);
      await new Promise(r => setTimeout(r, delay));
      return chamarClaude(payload, tentativa + 1);
    }
    throw err;
  }
}

async function processarMensagensPendentes(userId) {
  if (processingUsers.has(userId)) {
    // Já há um processamento em andamento — reagenda as mensagens pendentes
    const existing = pendingMessages[userId];
    if (existing) {
      clearTimeout(existing.timer);
      existing.timer = setTimeout(() => processarMensagensPendentes(userId), DEBOUNCE_MS);
    }
    return;
  }

  const pending = pendingMessages[userId];
  if (!pending) { pararDigitando(userId); return; }
  delete pendingMessages[userId];

  processingUsers.add(userId);
  try {
    for (const item of pending.items) {
      await addToHistory(userId, "user", item.content);
    }

    const mensagemAtual = pending.items.map(i => i.content).join(" ");
    const KEYWORDS_AGENDA = ["visita", "horário", "horario", "agendar", "disponível", "disponivel", "agenda", "data"];
    const ehAgendamento   = KEYWORDS_AGENDA.some(k => mensagemAtual.toLowerCase().includes(k));

    // A checagem de pausa vem ANTES do RAG de propósito. Estava depois, e como a
    // maior parte das conversas está com um vendedor humano, a gente gerava o
    // embedding no Voyage e rodava a busca vetorial para descartar tudo na linha
    // seguinte. A mensagem do cliente continua sendo gravada acima, que é o que
    // importa para o histórico quando a IA voltar.
    const lead = await getLead(userId);
    if (lead?.olivia_ativa === false) {
      console.log("[OLIVIA] Desativada para:", userId);
      return;
    }

    // REDE DE SEGURANÇA: a conversa manda mais que o sinalizador.
    //
    // O silêncio da IA dependia de um único campo (`olivia_ativa`) que precisa
    // ter sido GRAVADO com sucesso. Quando a gravação não acontece, não havia
    // segunda linha de defesa — e ela não acontece em três situações reais:
    // o lead ainda não existe na tabela, o `upsertLead` falhou e só logou, ou a
    // mensagem da atendente chegou com um código que não deu para traduzir e
    // foi descartada antes de pausar nada.
    //
    // Em 03/12/2026 isso apareceu duas vezes, as duas por conversa recuperada
    // sem registro de lead. A segunda foi numa venda fechada, com financiamento
    // aprovado e contrato assinado: a IA se apresentou do zero e a Dani teve que
    // explicar ao cliente, por áudio, que "ela está em treinamento".
    //
    // A resposta já estava na conversa: as mensagens da Dani estavam ali, no
    // histórico, visíveis. Era só olhar. Isto olha.
    //
    // Não precisa de lista de exceção para a saudação automática do WhatsApp
    // Business: ela foi desativada no aparelho em 03/12/2026, e os 16 leads que
    // a têm no histórico já estão todos com a IA desligada — conferido antes de
    // escrever isto. Se algum dia voltar a existir automação saindo do número,
    // ela entra aqui como exceção declarada, nunca por adivinhação.
    const falaDaLoja = await db.query(
      `SELECT content FROM mensagens
        WHERE user_id = $1 AND role = 'assistant' AND content LIKE '[DIRETO]%'
        ORDER BY created_at DESC LIMIT 1`,
      [userId]
    ).catch(() => ({ rows: [] }));
    if (falaDaLoja.rows.length) {
      const trecho = String(falaDaLoja.rows[0].content).replace(/^\[DIRETO\]\s*/, "").replace(/\s+/g, " ").slice(0, 60);
      console.log("[OLIVIA] Tem gente da loja nesta conversa — IA não fala. Última fala:", trecho);
      // Alinha o sinalizador com a realidade, para o painel mostrar certo e
      // para a próxima mensagem sair na primeira checagem, sem esta consulta.
      await db.query(
        `UPDATE leads SET olivia_ativa = FALSE, assumido_em = COALESCE(assumido_em, NOW()) WHERE phone = $1`,
        [userId]
      ).catch(() => {});
      pararDigitando(userId);
      return;
    }

    // Rajada composta só de mensagem velha: provavelmente é fila de reconexão.
    // Não é motivo para calar — é motivo para conferir. Pergunta ao WhatsApp se
    // alguém respondeu este chat do celular depois da última mensagem do
    // cliente. Se respondeu, a conversa já tem dono e a IA sai de cena. Se não
    // respondeu, ela atende normalmente, mesmo atrasada: o cliente está lá
    // esperando e não existe ninguém para atropelar.
    //
    // Se qualquer item da rajada for recente, a pessoa está escrevendo agora e
    // nem vale a consulta — responde direto, com o contexto inteiro, inclusive
    // o que veio atrasado.
    if (pending.items.length && pending.items.every(i => i.antiga)) {
      const tsMaisNovo = Math.max(...pending.items.map(i => i.ts || 0));
      try {
        const falaHumana = await humanoFalouDepois(userId, tsMaisNovo);
        if (falaHumana) {
          const quando = new Date(Number(falaHumana.messageTimestamp) * 1000).toISOString();
          console.log("[OLIVIA] Fila de reconexão e a atendente já respondeu em", quando, "— IA sai de cena:", userId);
          // Deixa o lead no estado em que ele já está de fato. Sem isto a
          // consulta se repetiria em cada mensagem da mesma fila.
          await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]).catch(() => {});
          pararDigitando(userId);
          return;
        }
        console.log("[OLIVIA] Fila de reconexão, mas ninguém respondeu este chat — atendendo mesmo atrasado:", userId);
      } catch (err) {
        // Sem resposta do Evolution não há como saber, e também não haveria como
        // enviar: a mesma API que falhou aqui é a que entrega a mensagem. Calar
        // é o lado seguro, e a mensagem do cliente já está no histórico acima.
        console.error("[OLIVIA] Não deu para conferir se a atendente respondeu (", err.response?.status || err.message, ") — calando por segurança:", userId);
        pararDigitando(userId);
        return;
      }
    }

    // getHistory já traz a mensagem atual (foi gravada logo acima), então a
    // query sai daqui direto — antes ela era concatenada de novo, duplicando a
    // mensagem e deixando só UMA anterior de contexto real.
    const historico = await getHistory(userId);
    const KB_ID     = AGENT_CONFIG.knowledgeClientId || CLIENT_ID;
    const assunto   = assuntoDaConversa(historico, await termosDeEscopo(KB_ID));
    const queryText = montarQueryRAG(historico, 3, assunto);
    if (assunto) console.log("[RAG] assunto da conversa:", assunto);

    const [knowledge, slots] = await Promise.all([
      buscarConhecimento(queryText, 4, 0.35, KB_ID),
      ehAgendamento ? buscarSlotsDisponiveis(5) : Promise.resolve(null),
    ]);

    if (knowledge.length > 0) {
      console.log("[RAG] " + knowledge.length + " resultado(s) para:", queryText.substring(0, 60));
    }
    if (slots) {
      console.log("[CALENDAR] Slots injetados:", slots.map(s => s.data + " " + s.horarios.join("/")).join(" | "));
    }

    // Estoque: procura o que a pessoa acabou de pedir. Se a mensagem atual não
    // nomeia moto, cai na que já se sabe da ficha — é o caso de "e quanto
    // custa?" duas mensagens depois de "quero uma XRE".
    let estoque = null;
    if (AGENT_CONFIG.buscarNoEstoque && estoqueCache.motos.length) {
      estoque = AGENT_CONFIG.buscarNoEstoque(mensagemAtual, estoqueCache.motos);
      if (!estoque && lead?.qualificacao?.campos?.modelo) {
        estoque = AGENT_CONFIG.buscarNoEstoque(lead.qualificacao.campos.modelo, estoqueCache.motos);
      }
      if (estoque) {
        console.log("[ESTOQUE] \"" + estoque.termo + "\" ->",
          estoque.naoTem ? "não tem" : estoque.unidades.length + " unidade(s)" + (estoque.exato === false ? " (ALTERNATIVA, pediu " + estoque.pediu + ")" : ""));
      }
    }

    const blocos  = promptEmBlocos(AGENT_CONFIG.instructions, { lead, knowledge, slots, estoque });
    const sistema = blocos.map(b => b.text).join("");   // conferirPrecos precisa do texto
    const { texto: reply } = await gerarRespostaValidada({
      model:      "claude-sonnet-4-6",
      max_tokens: 1000,
      system:     blocos,
      messages:   mensagensComData(historico),
    }, sistema);
    if (!reply) return;

    // Segunda checagem de pausa, agora encostada no envio. A primeira acontece
    // antes do RAG e do modelo, e entre as duas passam uns 20 a 25 segundos
    // (debounce de 15s mais a geração). É exatamente nessa janela que a
    // atendente abre a conversa no celular e responde: a pausa dela chega com a
    // resposta da IA já pronta na mão, e a IA mandava mesmo assim.
    //
    // Fica antes do addToHistory de propósito. Abortar depois de gravar deixaria
    // no banco uma fala que o cliente nunca recebeu, que é pior do que o bug:
    // envenena o contexto das próximas respostas e mente no painel.
    const leadAgora = await getLead(userId);
    if (leadAgora?.olivia_ativa === false) {
      console.log("[OLIVIA] Pausada durante a geração — resposta descartada sem enviar:", userId);
      pararDigitando(userId);
      return;
    }

    await addToHistory(userId, "assistant", reply);
    const conflito = await verificarGatilhos(reply, userId);

    const replyLimpo = reply
      .replace(/\[LEAD_CAPTURADO\].*/g, "")
      .replace(/\[VISITA_SOLICITADA\].*/g, "")
      .replace(/\[ARTE_APROVADA\].*/g, "")
      .replace(/\[ARTE_REVISAO\].*/g, "")
      .replace(/\[ORCAMENTO_APROVADO\].*/g, "")
      .replace(/\[VISITA_REAGENDADA\].*/g, "")
      .replace(/\[VISITA_CANCELADA\].*/g, "")
      .replace(/\[PRECISA_SUPORTE\].*/g, "")
      .replace(/\[TRANSFERIR_ATENDENTE\].*/g, "")
      // Sem `.*` de propósito: esta tag não carrega carga nenhuma e costuma vir
      // no meio ou no fim da frase. Com `.*` ela levaria o resto do texto dela.
      .replace(/\s*\[AUDIO_LOCALIZACAO\]\s*/g, " ")
      .replace(/\[CONSULTAR_TIME\].*/g, "")
      .replace(/\[COMPROVANTE_RECEBIDO\].*/g, "")
      .replace(/\[AGENDAMENTO_SOLICITADO\].*/g, "")
      .replace(/\[VENDA_FECHADA\].*/g, "")
      .replace(/\[LEAD_QUALIFICADO\].*/g, "")
      .trim();

    // Resposta composta só de tag some inteira ao limpar os marcadores. Sem
    // esta guarda mandaríamos mensagem vazia pro cliente, que no WhatsApp é
    // silêncio no melhor caso e erro de envio no pior.
    const precosSuspeitos = conferirPrecos(replyLimpo, AGENT_CONFIG.instructions);
    if (precosSuspeitos.length) {
      console.warn("[PRECO][SUSPEITO] valor citado que não está na tabela:",
                   precosSuspeitos.map(v => "R$ " + v).join(", "), "| resposta:", replyLimpo.slice(0, 160));
    }

    if (!conflito && !replyLimpo) {
      console.warn("[OLIVIA] Resposta ficou vazia após remover tags. Original:", reply.slice(0, 200));
    }
    if (!conflito && replyLimpo) {
      console.log("[OLIVIA RESPONDE] " + replyLimpo);
      await sendZAPIMessage(userId, replyLimpo);
      lastResponseTime[userId] = Date.now();
    }

    // Foto vai DEPOIS do texto: ela descreve a moto e a imagem chega em
    // seguida, na ordem em que uma pessoa mandaria.
    if (!conflito && replyLimpo) await enviarFotoUnidade(userId, estoque);

    // Áudio de localização, pela tag. Mesma ordem da foto: o texto curto dela
    // vai primeiro e o áudio chega em seguida, como alguém que escreve "deixa
    // eu te explicar" e manda um áudio.
    if (!conflito && reply.includes("[AUDIO_LOCALIZACAO]")) await enviarAudioLocalizacao(userId);

    // PROMESSA DE RETORNO LIGA O RELÓGIO DA FILA.
    //
    // O prompt já manda: no instante em que a frase promete retorno, a tag de
    // passagem tem que vir na mesma mensagem. Medido em 04/12/2026: de 9
    // promessas no dia, 5 saíram sem tag, e 4 dessas NUNCA passaram em momento
    // nenhum depois. Num desses casos o cliente respondeu e ficou esperando 7
    // horas e meia.
    //
    // E a cobrança de lead parado — que existe e funciona — não pegava nada
    // disso, porque a consulta dela começa em `passado_em IS NOT NULL`, e
    // `passado_em` só é escrito quando a tag dispara. Ou seja: o alarme nunca
    // soube que tinha gente esperando. Não foi falha do alarme.
    //
    // Então a promessa passa a escrever o mesmo campo que a tag escreve. Daí o
    // que já está construído roda sozinho: a cobrança vê o lead, respeita o
    // teto da temperatura (quente 15 min, morno 120, frio 480) e avisa o grupo
    // só se ninguém pegou. Nada de aviso imediato — 9 por dia na hora viraria
    // ruído, e grupo ruidoso ninguém lê.
    //
    // A lista é a MESMA que o prompt enumera como compromisso, e de propósito
    // NÃO inclui "deixa comigo" nem "vou atrás disso", que o prompt separa como
    // jeito de falar sem promessa — foram 13 mensagens assim no mesmo dia, e
    // nenhuma deve ligar relógio.
    const PROMESSA_RETORNO = /\b(j[áa]\s+te\s+(falo|retorno|aviso|digo)|te\s+retorno\s+com|te\s+aviso\s+(assim|quando)|j[áa]\s+encaminho|j[áa]\s+te\s+mando\s+o\s+(valor|resultado))/i;
    const emitiuTag = /\[(LEAD_QUALIFICADO|LEAD_CAPTURADO|PRECISA_SUPORTE|TRANSFERIR_ATENDENTE|CONSULTAR_TIME|AGENDAMENTO_SOLICITADO|VISITA_SOLICITADA|VENDA_FECHADA)\]/.test(reply);
    if (replyLimpo && !emitiuTag && PROMESSA_RETORNO.test(replyLimpo)) {
      const r = await db.query(
        `UPDATE leads SET passado_em = NOW()
          WHERE phone = $1 AND passado_em IS NULL AND assumido_em IS NULL AND assumido_por IS NULL`,
        [userId]
      ).catch(err => { console.error("[PROMESSA] Falha ao ligar o relógio:", err.message); return { rowCount: 0 }; });
      if (r.rowCount > 0) {
        console.log("[PROMESSA] Prometeu retorno sem passar — lead entrou na fila de cobrança:", userId);
        broadcastSSE("leads_update", { phone: userId });
      }
    }

    // Confirmação formal do agendamento. Sai depois da fala dela, de propósito:
    // ela fecha o horário na conversa e o bloco formal chega em seguida, como
    // registro com endereço e ponto de referência. Roda mesmo se `replyLimpo`
    // ficou vazio — a confirmação não pode depender de a resposta ter texto.
    const posResposta = filaPosResposta.get(userId);
    if (posResposta) {
      filaPosResposta.delete(userId);
      try {
        await sendZAPIMessage(userId, posResposta.texto);
        await addToHistory(userId, "assistant", posResposta.texto);
        console.log("[CONFIRMACAO] enviada ao paciente:", userId);
      } catch (err) {
        // Falha aqui é grave e silenciosa: o grupo já foi avisado de que o
        // paciente recebeu a confirmação, e ele não recebeu. Avisa de novo.
        console.error("[CONFIRMACAO] FALHA ao enviar:", err.response?.data || err.message);
        notificarResponsavel(
          `FALHA no envio da confirmação — ${posResposta.nome}`,
          `A confirmação de agendamento NÃO chegou ao paciente ${posResposta.nome}.\n\n` +
          `Mande a mensagem abaixo manualmente:\n\n${posResposta.texto}\n\n` +
          `Abrir conversa: https://wa.me/${formatarTelefoneWA(userId)}`
        ).catch(() => {});
      }
    }

    // Atualiza contagem de interações e verifica se perfil precisa de update
    upsertLead(userId, {}).catch(err => console.error("[PROCESSAMENTO] upsertLead erro:", err.message));
    verificarAtualizacaoPerfil(userId);
    atualizarQualificacao(userId);
  } catch (err) {
    console.error("Erro ao processar mensagens:", err.response?.data || err.message);
  } finally {
    processingUsers.delete(userId);
    pararDigitando(userId);
  }
}

// ─── WEBHOOK EVOLUTION API ───────────────────────────────────────────────────
const AUTO_REPLY_PATTERNS = [
  "agradecemos sua mensagem",
  "não estamos disponíveis",
  "nao estamos disponiveis",
  "entraremos em contato assim que",
  "fora do horário de atendimento",
  "fora do horario de atendimento",
  "horário de atendimento",
  "horario de atendimento",
  "resposta automática",
  "resposta automatica",
  "mensagem automática",
  "mensagem automatica",
  "atendimento automático",
  "atendimento automatico",
];

function ehRespostaAutomatica(texto) {
  const lower = (texto || "").toLowerCase();
  return AUTO_REPLY_PATTERNS.some(p => lower.includes(p));
}

// Nome que o modelo escreveu na linha de passagem, validado antes de virar
// dado. A linha e texto livre, e numa conversa sem nome ele preenche o campo
// com o que estiver por perto: saiu "Nome: 11:00 (apelido informado)" — um
// horario — e saiu "Fabio Floro Oliveira Santos", o nome do formulario colado
// no nome que a pessoa deu. Nome errado vai para a simulacao do banco, entao
// isso e dado, e dado a gente valida.
//
// Duas checagens, as duas baratas:
//   1. nome nao tem digito, nem cara de hora ou data;
//   2. o nome precisa ter sido ESCRITO PELO CLIENTE em algum momento. O que o
//      modelo montou sozinho nao passa.
function nomePlausivel(valor) {
  const v = String(valor || "").trim();
  if (v.length < 2 || v.length > 60) return false;
  if (/\d/.test(v)) return false;
  if (/^(sim|n[ãa]o|ok|oi|ol[áa]|bom dia|boa tarde|boa noite|cliente|apelido)$/i.test(v)) return false;
  return /\p{L}{2,}/u.test(v);
}

async function nomeValidado(valor, phone) {
  const v = String(valor || "").trim();
  if (!nomePlausivel(v)) {
    if (v) console.log(`[NOME] Descartado por formato: "${v}" (${phone})`);
    return null;
  }
  try {
    const achou = async texto => (await db.query(
      `SELECT 1 FROM mensagens WHERE user_id = $1 AND role = 'user' AND content ILIKE $2 LIMIT 1`,
      [phone, "%" + texto + "%"]
    )).rowCount > 0;
    if (await achou(v)) return v;
    // Pode ser nome composto montado pelo modelo. So aceita se ao menos o
    // primeiro nome tiver saido da boca do cliente.
    if (await achou(v.split(/\s+/)[0])) return v;
    console.log(`[NOME] Descartado, o cliente nunca escreveu: "${v}" (${phone})`);
    return null;
  } catch (err) {
    console.error("[NOME] Falha ao validar:", err.message);
    return v;   // na duvida, nao perde o dado
  }
}

// Anúncio de origem (click-to-WhatsApp). O Meta anexa o conteúdo do anúncio na
// primeira mensagem, em contextInfo.externalAdReply: título, corpo e link do
// post. É o que diz QUAL produto a pessoa estava vendo quando resolveu chamar.
function extrairAnuncio(data, msg) {
  const ci = data.contextInfo
    || msg.extendedTextMessage?.contextInfo
    || msg.imageMessage?.contextInfo
    || null;
  const ad = ci?.externalAdReply;
  if (!ad) return null;
  // O título é quase sempre o rótulo do botão do anúncio, não o nome do
  // anúncio: nas 24 mensagens de tráfego da Sorrix ele veio "Converse conosco"
  // em TODAS. Como esse texto vai para o prompt, mandá-lo é gastar contexto
  // dizendo nada e ainda arriscar a IA tratar "Converse conosco" como o
  // produto anunciado. O conteúdo real está no body.
  const BOTOES = ["converse conosco", "enviar mensagem", "saiba mais", "fale conosco",
                  "chamar no whatsapp", "enviar mensagem no whatsapp", "contact us", "send message"];
  const tituloBruto = (ad.title || "").trim();
  const titulo = BOTOES.includes(tituloBruto.toLowerCase()) ? "" : tituloBruto;
  const corpo  = (ad.body  || "").trim();
  // sourceId e ctwaClid são o que permite ligar o lead ao anúncio no Meta e
  // calcular custo por lead. O texto do anúncio identifica para humano ler, mas
  // não casa com nada do outro lado. Vinham no payload desde sempre e estavam
  // sendo descartados.
  const id   = String(ad.sourceId || "").trim();
  const clid = String(ad.ctwaClid || ci.ctwaClid || "").trim();
  if (!titulo && !corpo && !id && !clid) return null;
  // O corpo do anúncio é peça de marketing e vem longo, com emoji e chamada.
  // Cortar evita que ele domine o contexto e ainda preserva o que interessa,
  // que é produto, preço e condição, sempre no começo.
  return {
    titulo: titulo.slice(0, 200),
    corpo:  corpo.slice(0, 900),
    url:    (ad.sourceUrl || "").slice(0, 300),
    id,
    clid:   clid.slice(0, 255),
    // sourceApp é o canal de verdade (instagram, facebook) e estava sendo
    // descartado: 22 das 24 mensagens de tráfego da Sorrix vieram do Instagram
    // e a gente registrava só "FB_Ads", que é o mesmo para os dois. Sem o
    // canal não há como comparar criativo de Instagram com o de Facebook.
    fonte:  [ad.sourceApp, ci.conversionSource || ad.sourceType].filter(Boolean).join("/").slice(0, 40),
  };
}

function parseWebhookBody(raw) {
  if (!raw.data?.key) return raw;
  const data = raw.data;
  const key  = data.key;
  const msg  = data.message || {};
  // O WhatsApp está migrando identificador para @lid (key.addressingMode
  // "lid"). Nesse modo o remoteJid NÃO é telefone: é um id interno de 14 a 15
  // dígitos, tipo 149491051135088@lid. O número real vem em remoteJidAlt.
  //
  // Sem tratar isso, tudo que é indexado por telefone quebra de uma vez: o
  // lead é gravado com o LID, o link wa.me não abre, o envio vai pro lugar
  // errado, e o contato nunca casa com contatos_conhecidos — ou seja, a IA
  // responderia justamente o paciente em atendimento que a gente quis proteger.
  // Visto na instalação da Sorrix: 27 de 29 chats vinham como @lid.
  const jidBruto = key.remoteJid || "";
  const ehLid    = jidBruto.endsWith("@lid");
  const jid      = ehLid
    ? (key.remoteJidAlt || key.senderPn || key.participantPn || jidBruto)
    : jidBruto;
  if (ehLid && jid === jidBruto) {
    console.warn("[LID] remoteJid veio como @lid e não há remoteJidAlt. Indexando pelo LID:", jidBruto);
  }
  const phone = jid.replace(/@s\.whatsapp\.net$/, "").replace(/@g\.us$/, "").replace(/@lid$/, "");

  const imageMsg = msg.imageMessage;
  const docMsg   = msg.documentMessage
                || msg.documentWithCaptionMessage?.message?.documentMessage;
  const audioMsg = msg.audioMessage;

  // Extração de texto — cobre mensagens diretas, encaminhadas e templates
  
  const textoRaw = msg.conversation
    || msg.extendedTextMessage?.text
    || msg.ephemeralMessage?.message?.conversation
    || msg.ephemeralMessage?.message?.extendedTextMessage?.text
    || msg.viewOnceMessage?.message?.extendedTextMessage?.text
    || null;

  if (!textoRaw && !imageMsg && !docMsg && !audioMsg && !msg.videoMessage && !msg.stickerMessage) {
    const tipos = Object.keys(msg).join(",");
    if (tipos) console.log("[WEBHOOK] Tipo de mensagem nao mapeado:", tipos);
  }

  return {
    phone,
    fromMe:      key.fromMe  || false,
    // Horário em que o WhatsApp registrou a mensagem, em segundos. É a única
    // forma de saber se ela é de agora ou se veio da fila que o WhatsApp
    // despeja a cada reconexão. Pode faltar em tipos exóticos — nesse caso
    // fica null e o fluxo trata como mensagem nova, que é o comportamento
    // antigo.
    timestamp:   Number(data.messageTimestamp) || null,
    isGroup:     jid.endsWith("@g.us"),
    isForwarded: !!(data.contextInfo?.isForwarded || msg.extendedTextMessage?.contextInfo?.isForwarded),
    anuncio:     extrairAnuncio(data, msg),
    text:        textoRaw ? { message: textoRaw } : null,
    image:       imageMsg ? { imageUrl: imageMsg.url, caption: imageMsg.caption || "" } : null,
    document:    docMsg   ? { documentUrl: docMsg.url, fileName: docMsg.fileName || "documento.pdf", caption: docMsg.caption || "" } : null,
    audio:       audioMsg ? { audioUrl: audioMsg.url, ptt: audioMsg.ptt || false } : null,
    video:       msg.videoMessage    || null,
    sticker:     msg.stickerMessage  || null,
    contact:     msg.contactMessage  || null,
    location:    msg.locationMessage || null,
    rawMsg:      { key, message: msg },
  };
}

app.post("/webhook", async (req, res) => {
  // Responde o 200 imediatamente e processa depois: o Evolution reenvia o
  // webhook se demorar, e transcrever áudio ou chamar o modelo leva segundos.
  // Como a resposta já saiu aqui, NENHUM ponto abaixo pode mexer em `res` —
  // fazer isso lança "Cannot set headers after they are sent" e cai no catch
  // genérico, que loga um erro falso e esconde o de verdade.
  res.sendStatus(200);
  try {
    // Log completo do payload para diagnóstico
    const evento = req.body.event || req.body.type || "(sem event)";
    console.log("[WEBHOOK] evento:", evento, "| keys:", Object.keys(req.body).join(","));

    if (req.body.event && req.body.event !== "messages.upsert") return;
    const body = parseWebhookBody(req.body);
    console.log("[WEBHOOK] phone:", body.phone, "| fromMe:", body.fromMe, "| isGroup:", body.isGroup, "| temTexto:", !!body.text?.message, "| temImagem:", !!body.image);

    // Idade real da mensagem. Negativa (relógio do servidor atrás do WhatsApp)
    // conta como zero: na dúvida, trata como nova e responde, que é melhor que
    // emudecer a IA por desencontro de relógio.
    const idadeMs   = body.timestamp ? Math.max(Date.now() - body.timestamp * 1000, 0) : 0;
    const msgAntiga = idadeMs > IDADE_MAXIMA_MS;
    console.log("[WEBHOOK] idade da mensagem:", Math.round(idadeMs / 1000) + "s", msgAntiga ? "| ANTIGA, nao dispara resposta" : "");

    if (body.isGroup) return;

    // Mensagem que traz os dois identificadores ensina a tradução. É de graça:
    // 3 de 4 mensagens trazem os dois, então a tabela se enche sozinha no
    // caminho normal, em vez de depender de uma consulta ao Evolution no
    // momento exato em que alguém precisa traduzir.
    {
      const k = req.body?.data?.key || {};
      const j = String(k.remoteJid || ""), a = String(k.remoteJidAlt || k.senderPn || "");
      const cod  = j.endsWith("@lid") ? j.replace("@lid", "") : (a.endsWith("@lid") ? a.replace("@lid", "") : null);
      const fone = /^55\d{10,11}@/.test(a) ? a.replace(/@.*/, "") : (/^55\d{10,11}@/.test(j) ? j.replace(/@.*/, "") : null);
      if (cod && fone) await aprenderLid(cod, fone);
    }

    // Chegou com o código interno do WhatsApp (@lid) em vez do telefone: tenta
    // descobrir o telefone no histórico, porque os leads antigos estão todos
    // arquivados por telefone e trocar a chave mantém a conversa inteira numa
    // pasta só.
    //
    // NÃO ACHOU O TELEFONE: SEGUE NORMAL. Antes isto desistia aqui — gravava a
    // mensagem do cliente, calava a IA e, se a mensagem fosse da atendente,
    // JOGAVA FORA. O descarte era o pior: a mensagem dela é justamente a que
    // pausa a IA, e sem ela a IA ficava livre para falar por cima. Nas últimas
    // 72h, 572 mensagens que saíram do número vieram com código sem telefone
    // ao lado.
    //
    // O silêncio tinha motivo na época: resposta endereçada a um LID ia para o
    // vazio, e ficar calado era melhor que insistir com alguém que nunca
    // recebe. Esse motivo acabou em 03/12/2026, quando o envio por LID foi
    // testado e entregou (duas vezes, confirmado no aparelho do Victor). Como
    // dá para responder pelo código, não existe mais razão para emudecer nem
    // para descartar nada.
    if (ehLidNaoTelefone(body.phone)) {
      const resolvido = await resolverLid(body.phone);
      if (resolvido) {
        console.log("[LID] Trocando chave do lead:", body.phone, "->", resolvido);
        body.phone = resolvido;
      } else {
        console.log("[LID] Telefone desconhecido, seguindo pelo código:", body.phone);
      }
    }

    const foneBody        = (body.phone || "").replace(/\D/g, "");
    const foneResponsavel = (NOTIFICACOES.whatsapp_responsavel || "").replace(/\D/g, "");
    const semDDI          = n => n.startsWith("55") && n.length >= 12 ? n.slice(2) : n;
    const sem9            = n => n.startsWith("55") && n.length === 13 && n[4] === "9" ? n.slice(0, 4) + n.slice(5) : n;

    // Registra o formato do identificador ANTES de qualquer ramo, inclusive o
    // de fromMe. Tem que ser aqui porque a pausa automática quando a atendente
    // responde depende da MESMA resolução de telefone: se a mensagem dela
    // chegar com @lid sem alternativa, a pausa é gravada num lead com chave de
    // LID e a IA continua respondendo por cima dela. Sem observar os dois
    // sentidos, o teste não responderia justamente a pergunta que importa.
    if (MODO_OBSERVACAO) await registrarObservacao(req.body, body, foneBody);

    // Mensagem enviada da própria instância (operador via WhatsApp Web/App)
    if (body.fromMe) {
      const isToResponsavel = foneResponsavel.length > 5 && (
        foneBody === foneResponsavel ||
        semDDI(foneBody) === semDDI(foneResponsavel) ||
        sem9(foneBody) === sem9(foneResponsavel)
      );

      // Qualquer coisa que ELE mandar pro cliente pausa a IA nesse chat, não só
      // texto. Antes só texto contava, e nos áudios reais dele quase tudo é voz:
      // ele respondia o cliente falando, a IA não pausava, não registrava nada e
      // seguia respondendo por cima do que ele tinha combinado.
      if (body.phone && !isToResponsavel) {
        let registro;
        if (body.text?.message) {
          registro = "[DIRETO] " + body.text.message;
        } else if (body.audio && body.rawMsg && GROQ_API_KEY) {
          // Transcreve o áudio dele também: o que ele fala é o que o cliente
          // ouviu, e sem isso a conversa fica com um buraco justo onde a
          // negociação acontece.
          try {
            const t = await transcreverAudio(body.rawMsg);
            registro = "[DIRETO] (áudio) " + (t || "não foi possível transcrever");
          } catch (err) {
            console.error("[DIRETO] Falha ao transcrever áudio do operador:", err.message);
            registro = "[DIRETO] (áudio enviado)";
          }
        } else if (body.audio)    registro = "[DIRETO] (áudio enviado)";
        else if (body.image)      registro = "[DIRETO] (imagem enviada)" + (body.image.caption ? " — " + body.image.caption : "");
        else if (body.document)   registro = "[DIRETO] (documento enviado: " + (body.document.fileName || "arquivo") + ")";
        else if (body.video)      registro = "[DIRETO] (vídeo enviado)";
        else if (body.sticker)    registro = "[DIRETO] (figurinha)";
        else if (body.location)   registro = "[DIRETO] (localização enviada)";
        else if (body.contact)    registro = "[DIRETO] (contato enviado)";
        else                      registro = "[DIRETO] (mensagem enviada)";

        // Quem cria o lead aqui é a RESPOSTA DO HUMANO, não a mensagem do
        // cliente — e era por isso que o painel enchia com conversa normal da
        // loja: o contato conhecido não virava lead sozinho, mas virava assim
        // que alguém respondia. Herda a marca para não entrar na fila.
        await upsertLead(body.phone, {}).catch(err => console.error("[WEBHOOK] upsertLead fromMe erro:", err.message));
        // Alguém da loja respondeu: o lead está EM ATENDIMENTO HUMANO, e o
        // painel precisa mostrar isso. A coluna "com o vendedor" só mudava
        // quando clicavam em Assumir no painel | e ninguém clica, porque o
        // atendimento acontece no WhatsApp. Resultado medido: a coluna ficou
        // vazia e 48 leads com humano atendendo apareciam como se ninguém
        // tivesse pegado. Quem respondeu a gente não sabe (é um número só),
        // então marca o QUANDO e deixa o QUEM em branco.
        await db.query(
          `UPDATE leads SET assumido_em = COALESCE(assumido_em, NOW()) WHERE phone = $1`,
          [body.phone]
        ).catch(() => {});
        if (AGENT_CONFIG.ignorarContatosConhecidos) {
          await db.query(
            `UPDATE leads SET contato_conhecido = TRUE
              WHERE phone = $1 AND EXISTS (SELECT 1 FROM contatos_conhecidos c WHERE c.phone = $1)`,
            [foneBody]
          ).catch(() => {});
        }
        await addToHistory(body.phone, "assistant", registro);

        const res = await db.query(
          `UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1 AND olivia_ativa IS DISTINCT FROM FALSE`,
          [body.phone]
        );
        if (res.rowCount > 0) {
          console.log("[DIRETO] Operador assumiu — " + AGENTE + " pausada para:", body.phone);
        }
        broadcastSSE("leads_update", { phone: body.phone });
      }
      return;
    }

    // Detecta se é o responsável enviando um relay
    const ehResponsavel   = foneResponsavel.length > 5 &&
                            (foneBody === foneResponsavel ||
                             semDDI(foneBody) === semDDI(foneResponsavel) ||
                             sem9(foneBody) === sem9(foneResponsavel));
    console.log("[WEBHOOK] fone:", foneBody, "| responsavel:", foneResponsavel, "| match:", ehResponsavel);
    if (ehResponsavel) {
      await processarMensagemResponsavel(body);
      return;
    }

    // MODO OBSERVAÇÃO: recebe, registra o formato do identificador e NÃO
    // responde ninguém. Existe porque a migração pra @lid do WhatsApp tornou
    // impossível saber, antes de ligar o webhook, qual identidade vai chegar de
    // verdade — e errar isso significa a IA responder paciente em tratamento.
    // O histórico sincronizado não serve de amostra: nele o Evolution não
    // persiste a chave completa (addressingMode em 6 de 255 na Sorrix).
    // Liga com MODO_OBSERVACAO=true, confere em GET /admin/webhook-ultimos,
    // e só então desliga.
    if (MODO_OBSERVACAO) return;

    // Contato que já falava com este número antes da IA entrar: não atende.
    // É gente com relação prévia com o dono, e quem responde é ele. Registra a
    // mensagem pra aparecer no painel e segue sem gerar resposta.
    if (AGENT_CONFIG.ignorarContatosConhecidos) {
      const conhecido = await db.query(`SELECT nome FROM contatos_conhecidos WHERE phone = $1`, [foneBody]);
      if (conhecido.rows[0]) {
        const texto = body.text?.message || (body.audio ? "(áudio)" : body.image ? "(imagem)" : "(mensagem)");
        await addToHistory(body.phone, "user", texto);
        await db.query(
          `UPDATE leads SET olivia_ativa = FALSE, contato_conhecido = TRUE WHERE phone = $1`,
          [body.phone]
        ).catch(() => {});
        broadcastSSE("leads_update", { phone: body.phone });
        console.log("[CONTATO CONHECIDO] Sem resposta automática para:", foneBody, conhecido.rows[0].nome || "");
        return;
      }
    }

    // Toda resposta automática daqui para baixo passa por aqui. Os caminhos de
    // mídia não suportada e de falha de transcrição mandavam "Recebido, nosso
    // consultor entrará em contato" sem olhar se a IA estava pausada: se o
    // vendedor já tinha assumido a conversa, o bot falava por cima dele, que é
    // exatamente o que a trava de pausa existe para impedir.
    // Gravação do anúncio ANTES de qualquer ramo. Estava dentro do ramo de
    // texto, depois de quatro `return` (áudio, mídia, imagem, sem-texto), e o
    // clique de anúncio frequentemente chega numa mensagem SEM corpo de texto:
    // messageType "conversation" com message vazio e o externalAdReply no
    // contextInfo. Essa mensagem era descartada e a atribuição ia junto.
    // Medido: 6 cliques de anúncio entre 21/09 e 04/10 chegaram assim, e os dois
    // leads foram atendidos (67 e 35 mensagens) com anuncio_origem vazio.
    // Só grava se ainda estiver vazio: o que importa é o anúncio que trouxe a
    // pessoa para ESTA conversa.
    if (body.anuncio) {
      const a = body.anuncio;
      const resumoAd = [a.titulo, a.corpo].filter(Boolean).join("\n");
      upsertLead(body.phone, {})
        .then(() => db.query(
          `UPDATE leads SET anuncio_origem = COALESCE(anuncio_origem, $2),
                            anuncio_id = COALESCE(anuncio_id, $3),
                            anuncio_ctwa_clid = COALESCE(anuncio_ctwa_clid, $4),
                            anuncio_url = COALESCE(anuncio_url, $5),
                            anuncio_fonte = COALESCE(anuncio_fonte, $6)
             WHERE phone = $1 AND anuncio_id IS NULL AND anuncio_origem IS NULL`,
          [body.phone, resumoAd || null, a.id || null, a.clid || null, a.url || null, a.fonte || null]))
        .then(r => { if (r?.rowCount) console.log("[ANUNCIO] registrado para", body.phone, "| id:", a.id || "-", "| clid:", a.clid ? "sim" : "-"); })
        .catch(err => console.error("[ANUNCIO] erro ao gravar:", err.message));
    }

    const avisarSeAtiva = async (texto) => {
      const l = await getLead(body.phone).catch(() => null);
      if (l?.olivia_ativa === false) {
        console.log("[WEBHOOK] IA pausada — aviso automático suprimido para:", body.phone);
        return;
      }
      await sendZAPIMessage(body.phone, texto);
    };

    // Áudio: tenta transcrever com Groq Whisper
    if (body.audio && body.rawMsg) {
      if (!GROQ_API_KEY) {
        console.warn("[AUDIO] GROQ_API_KEY não configurada — áudio ignorado.");
        return;
      }
      try {
        console.log("[AUDIO] Transcrevendo áudio de:", body.phone);
        const transcricao = await transcreverAudio(body.rawMsg);
        if (!transcricao) throw new Error("Transcrição vazia");
        console.log("[AUDIO] Transcrito:", transcricao.substring(0, 100));
        upsertLead(body.phone, {}).catch(() => {});
        enfileirarMensagem(body.phone, { content: transcricao, antiga: msgAntiga, ts: body.timestamp });
      } catch (err) {
        console.error("[AUDIO] Falha na transcrição:", err.response?.data || err.message);
        await avisarSeAtiva("Recebido, nosso consultor entrará em contato em breve.");
        if (NOTIFICACOES.whatsapp_responsavel !== "PREENCHA_AQUI") {
          await sendZAPIMessage(
            NOTIFICACOES.whatsapp_responsavel,
            `[ÁUDIO NÃO TRANSCRITO] ${body.phone} enviou um áudio que não foi possível transcrever. Necessita atenção manual.`
          ).catch(() => {});
        }
      }
      return;
    }

    // Outras mídias não suportadas (vídeo, sticker, contato, localização)
    if (body.video || body.sticker || body.contact || body.location || body.audio) {
      const tipo = body.video ? "video" : body.sticker ? "sticker" : body.contact ? "contact" : body.location ? "location" : "audio";
      console.log("[WEBHOOK] Midia nao suportada:", tipo);
      await avisarSeAtiva("Recebido, nosso consultor entrará em contato em breve.");
      return;
    }

    const userId = body.phone;

    // Imagem: analisa com Claude Vision e enfileira com descrição
    if (body.image) {
      const caption = body.image.caption ? " — legenda: " + body.image.caption : "";
      if (body.rawMsg) {
        artes[userId] = body.rawMsg;
        salvarArteRaw(userId, body.rawMsg).catch(() => {});
        encaminharArteParaOperador(userId, body.rawMsg, body.image.caption || "").catch(() => {});
      }

      let descricao = "";
      if (body.rawMsg) {
        console.log("[VISION] Analisando imagem de:", userId);
        const analise = await analisarImagem(body.rawMsg);
        if (analise) {
          descricao = " — análise: " + analise;
          console.log("[VISION] Resultado:", analise.substring(0, 100));
        } else {
          // Sem isso a IA recebe "[o cliente enviou uma imagem]" e responde como
          // se soubesse o que era. Dizer que não conseguiu ver é o comportamento
          // honesto, e o log avisa que a visão falhou.
          descricao = " — não foi possível ler o conteúdo desta imagem";
          console.error("[VISION] FALHOU para:", userId);
        }
      }

      upsertLead(userId, {}).catch(err => console.error("[WEBHOOK] upsertLead imagem erro:", err.message));
      encaminharFotoAvaliacao(userId, body.rawMsg, body.image.caption || "", descricao).catch(() => {});
      enfileirarMensagem(userId, { content: "[o cliente enviou uma imagem" + caption + descricao + "]", antiga: msgAntiga, ts: body.timestamp });
      return;
    }

    // Texto: enfileira
    if (!body.text?.message) {
      console.log("[WEBHOOK] Mensagem sem texto processável — descartada. phone:", userId);
      return;
    }

    // Detecta resposta automática de ausência (WhatsApp Business bot do cliente)
    if (ehRespostaAutomatica(body.text.message)) {
      console.log("[WEBHOOK] Resposta automática detectada de:", userId);
      upsertLead(userId, {}).catch(err => console.error("[WEBHOOK] upsertLead auto_reply erro:", err.message));
      await addToHistory(userId, "system", "[AUTO_RESPOSTA] O cliente tem resposta automática ativa. Número possivelmente indisponível no momento.");
      return;
    }

    // Escolheu uma unidade no catálogo da loja: guarda por regra, antes de
    // qualquer modelo tocar no texto. Append e não substituição, porque a
    // pessoa às vezes escolhe duas — num caso real o lead trouxe uma NXR 160 e
    // uma Crosser 150, e a ficha acabou com as duas grudadas num campo só.
    if (AGENT_CONFIG.lerUnidadeCatalogo) {
      const unidade = AGENT_CONFIG.lerUnidadeCatalogo(body.text.message);
      if (unidade) {
        await db.query(
          `UPDATE leads SET unidade_catalogo =
             CASE
               WHEN unidade_catalogo IS NULL THEN $2::jsonb
               WHEN unidade_catalogo @> jsonb_build_array(jsonb_build_object('modelo', $3::text, 'ano', $4::text)) THEN unidade_catalogo
               ELSE unidade_catalogo || $2::jsonb
             END
           WHERE phone = $1`,
          [userId, JSON.stringify([unidade]), unidade.modelo, unidade.ano]
        ).catch(err => console.error("[CATALOGO] Falha ao guardar a unidade:", err.message));
        console.log("[CATALOGO] Escolheu no catálogo:", unidade.modelo, unidade.ano, unidade.km || "(km não informada)", unidade.preco);
      }
    }

    console.log("[" + userId + "] " + body.text.message);
    // Garante que o lead existe no banco imediatamente (antes de Olivia processar)
    upsertLead(userId, {}).catch(err => console.error("[WEBHOOK] upsertLead erro:", err.message));
    enfileirarMensagem(userId, { content: body.text.message, antiga: msgAntiga, ts: body.timestamp });

  } catch (err) {
    console.error("Erro:", err.response?.data || err.message);
  }
});

// ─── ENVIO VIA EVOLUTION API ─────────────────────────────────────────────────
const EVOLUTION_HEADERS = () => ({ "apikey": EVOLUTION_API_KEY, "Content-Type": "application/json" });

function sanitizePhone(phone) {
  return (phone || "").replace(/\D/g, "");
}

// Destino pode ser telefone, grupo ou o código interno do WhatsApp (LID).
// Nenhum dos dois últimos pode passar por sanitizePhone, que arrancaria o
// sufixo e transformaria o endereço num número inexistente.
//
// SOBRE O LID: o WhatsApp está trocando telefone por um código interno de 14 a
// 15 dígitos, e hoje 98% das mensagens de cliente chegam assim — medido em 967
// mensagens de 72h. Durante dois dias a gente mandou resposta para esse código
// COMO SE FOSSE TELEFONE: o endereço virava um número que não existe, 24
// respostas sumiram no vazio e a IA seguiu falando sozinha enquanto a pessoa
// conversava com a vendedora. Por isso o envio para LID ficou bloqueado.
//
// Testado em 03/12/2026 com o número do Victor: endereçando como `<código>@lid`
// a mensagem CHEGA — `DELIVERY_ACK` no registro e confirmação visual dele. O
// bloqueio então vira o contrário: em vez de recusar, endereça certo.
//
// O corte em 14 dígitos é o mesmo que o código já usava: telefone brasileiro
// com DDI tem 12 ou 13. Um número internacional de 14 dígitos cairia aqui por
// engano — as três lojas são locais, então fica assim e anotado.
function destinoWpp(dest) {
  const d = String(dest || "");
  if (d.endsWith("@g.us") || d.endsWith("@lid")) return d;
  const n = sanitizePhone(d);
  return n.length >= 14 ? n + "@lid" : n;
}

// O WhatsApp está trocando telefone por um código interno de 14 a 15 dígitos
// (@lid). Hoje 98% das mensagens de cliente chegam assim; quem chega por
// telefone é contato salvo na agenda, ou seja, a equipe da loja.
//
// POR QUE AINDA TRADUZIMOS, SE DÁ PARA RESPONDER PELO CÓDIGO: para manter cada
// pessoa numa pasta só. Os leads antigos estão todos arquivados por telefone, e
// o telefone continua sendo o que o painel mostra, o que abre a conversa e o que
// o vendedor usa para ligar. Traduzir é o que impede a mesma pessoa de existir
// duas vezes.
//
// Telefone brasileiro com DDI tem 12 ou 13 dígitos. 14 ou mais é código.
//
// Este Map é só o atalho da instância em execução; a memória que importa está
// na tabela `lid_telefone`. Era só o Map antes, e por isso a tradução morria em
// cada deploy e a mesma pessoa resolvia numa hora e não resolvia na outra.
//
// (Histórico, para não repetir: durante dois dias o código mandou resposta para
// o código COMO SE FOSSE TELEFONE — 24 respostas sumiram no vazio enquanto a
// pessoa conversava com a vendedora. Falhar em silêncio foi o pior aspecto.
// Endereçar como `<código>@lid` entrega; está testado em `destinoWpp`.)
const lidParaFone = new Map();

// Guarda o par quando ele aparece. Chamada em TODA mensagem que traz os dois
// identificadores juntos — 3 de 4 trazem —, então a tradução é aprendida de
// graça, no caminho normal, e não só quando alguém precisa dela.
async function aprenderLid(lid, phone) {
  const l = String(lid || "").replace(/\D/g, "");
  const p = String(phone || "").replace(/\D/g, "");
  // O que separa código de telefone é o FORMATO, não o tamanho. Exigir 14
  // dígitos no código parecia seguro e descartava gente: na instalação do Beto,
  // 80 dos 2.451 códigos têm 12 ou 13 dígitos (ex. 6189115019435), e nenhum
  // deles começa com 55. Telefone brasileiro começa com 55 e tem 12 ou 13.
  const pareceFoneBr = n => n.startsWith("55") && (n.length === 12 || n.length === 13);
  if (!l || !p || l === p) return;
  if (p.length < 10 || p.length > 13) return;     // o destino tem que ser telefone
  if (l.length < 12 || pareceFoneBr(l)) return;   // e a chave não pode ser um
  if (lidParaFone.get(l) === p) return;   // já sabido nesta instância
  lidParaFone.set(l, p);
  await db.query(
    `INSERT INTO lid_telefone (lid, phone) VALUES ($1, $2)
     ON CONFLICT (lid) DO UPDATE SET phone = $2`,
    [l, p]
  ).catch(err => console.error("[LID] Falha ao guardar o par:", err.message));

  // RESOLVE E TRADUZ: aprender o par também propaga a PROTEÇÃO de um
  // identificador para o outro.
  //
  // Sem isto a lista de contatos conhecidos guarda a pessoa por um dos dois
  // lados e a checagem pergunta pelo outro. Acontece porque o retrato de
  // instalação só conhece o código de quem não está na agenda (o `findChats`
  // não devolve telefone), e a mensagem ao vivo chega com os dois — então o
  // lead nasce pelo telefone, que nunca entrou na lista.
  //
  // Medido na Protásio: 362 contatos conhecidos só por código, 18 deles já
  // viraram lead por telefone e escaparam, e em 5 a IA chegou a conversar,
  // uma delas por 12 mensagens. No Beto eram 2.434 em risco.
  //
  // Isto roda ANTES da checagem de contato conhecido, no mesmo webhook (ver a
  // chamada no /webhook), então a primeira mensagem da pessoa já chega
  // protegida. E conserta de forma permanente: a lista se completa sozinha
  // conforme as pessoas escrevem, sem precisar rodar o retrato de novo.
  const k = await db.query(
    `SELECT phone, nome FROM contatos_conhecidos WHERE phone = $1 OR phone = $2`,
    [l, p]
  ).catch(() => ({ rows: [] }));
  if (k.rows.length === 1) {
    const falta = k.rows[0].phone === l ? p : l;
    await db.query(
      `INSERT INTO contatos_conhecidos (phone, nome, origem) VALUES ($1, $2, 'traducao_lid')
       ON CONFLICT (phone) DO NOTHING`,
      [falta, k.rows[0].nome]
    ).catch(err => console.error("[LID] Falha ao propagar a proteção:", err.message));
    console.log("[LID] Proteção propagada:", k.rows[0].phone, "->", falta);
  }
}

async function resolverLid(lid) {
  const limpo = String(lid || "").replace(/\D/g, "");
  if (!limpo) return null;
  if (lidParaFone.has(limpo)) return lidParaFone.get(limpo);

  // Primeiro o que já foi aprendido antes. Isto é o que torna a pasta de cada
  // pessoa estável: sem consultar o Evolution, sem depender do que a amostra
  // dele devolve hoje, e sobrevivendo a deploy.
  const salvo = await db.query(`SELECT phone FROM lid_telefone WHERE lid = $1`, [limpo])
    .catch(() => ({ rows: [] }));
  if (salvo.rows.length) {
    const p = salvo.rows[0].phone;
    lidParaFone.set(limpo, p);
    console.log("[LID] Resolvido pelo que já foi aprendido:", limpo, "->", p);
    return p;
  }

  try {
    const r = await axios.post(
      `${EVOLUTION_URL}/chat/findMessages/${EVOLUTION_INSTANCE}`,
      { where: { key: { remoteJid: limpo + "@lid" } }, page: 1, offset: 40 },
      { headers: EVOLUTION_HEADERS(), timeout: 15000 }
    );
    const recs = r.data?.messages?.records || [];
    for (const m of recs) {
      const alt = m.key?.remoteJidAlt || m.key?.senderPn || "";
      const n = String(alt).replace(/@.*/, "").replace(/\D/g, "");
      if (n && n.length >= 10 && n.length <= 13) {
        lidParaFone.set(limpo, n);
        console.log("[LID] Resolvido", limpo, "->", n);
        return n;
      }
    }
    lidParaFone.set(limpo, null);   // não insiste a cada mensagem
    console.warn("[LID] Não resolvido:", limpo, "| nenhuma mensagem do histórico tem telefone");
    return null;
  } catch (err) {
    console.error("[LID] Falha ao resolver:", err.response?.status || err.message);
    return null;
  }
}

// ─── ESTOQUE AO VIVO ────────────────────────────────────────────────────────
// Guarda a lista inteira em memória e atualiza de hora em hora conforme o
// cliente configurar. A conversa NUNCA chama a API: ela lê esta cópia.
//
// Dois motivos, e o segundo é o que importa. O primeiro é velocidade — não dá
// para pendurar a resposta do cliente numa chamada externa. O segundo é que
// falha de API não pode virar invenção: se a busca falhar, a cópia anterior
// continua valendo, e se nunca houve cópia a IA simplesmente não recebe
// estoque e volta ao "deixa que eu confiro", que é o comportamento de sempre.
// Nunca o contrário: lista vazia não significa "a loja não tem".
let estoqueCache = { motos: [], em: null, erro: null };

// FOTO DA UNIDADE, depois da fala dela.
//
// Dispara só quando a busca resolveu para UMA unidade. Com três na lista ela
// descreve as três e pergunta qual — mandar foto ali seria escolher no lugar
// do cliente, e a foto da errada confunde mais do que ajuda.
//
// Uma vez por unidade por conversa: foto repetida de moto que a pessoa já viu
// é ruído, e com 42 segundos de áudio e uma imagem de 300 KB o WhatsApp dela
// já é pesado o bastante.
// ─── ÁUDIO GRAVADO DE LOCALIZAÇÃO ───────────────────────────────────────────
// A pergunta "onde fica a loja" é a que mais planta objeção: a loja está em
// Torres e boa parte do movimento vem da Grande Porto Alegre. Respondida por
// texto, ela vira um parágrafo defensivo. Gravada na voz da loja, em 42
// segundos, ela responde cinco coisas de uma vez — saíram de Porto Alegre mas
// ficaram 27 anos na região, entregam em 200 km sem cobrar frete, têm oficina
// autorizada em várias cidades, têm despachante para a papelada, e não pegam
// entrada antecipada no financiamento.
//
// Por que por TAG e não por regex na mensagem do cliente: a tag deixa a decisão
// com quem está lendo a conversa. "Onde fica a loja?" e "eu moro em Porto
// Alegre" têm as mesmas palavras e pedidos opostos, e quem distingue isso bem é
// o modelo, não a expressão. O meu detector por regex acertou 27/27 num teste,
// mas ele não sabe se a pergunta já foi respondida duas mensagens antes.
//
// Vai como nota de voz (sendWhatsAppAudio) e em base64, lido do disco: assim
// não depende de o arquivo estar publicamente acessível por URL.
async function enviarAudioLocalizacao(userId) {
  const arquivo = AGENT_CONFIG.audioLocalizacao;
  if (!arquivo) return;
  const caminho = path.join(__dirname, "public", "audio", arquivo);
  if (!fs.existsSync(caminho)) {
    console.error("[AUDIO] Arquivo não encontrado:", caminho);
    return;
  }
  const l = (await db.query(`SELECT audios_enviados FROM leads WHERE phone = $1`, [userId])
    .catch(() => ({ rows: [] }))).rows[0];
  const ja = Array.isArray(l?.audios_enviados) ? l.audios_enviados : [];
  if (ja.includes("localizacao")) {
    console.log("[AUDIO] Localização já foi enviada nesta conversa, não repete:", userId);
    return;
  }
  try {
    await axios.post(
      `${EVOLUTION_URL}/message/sendWhatsAppAudio/${EVOLUTION_INSTANCE}`,
      { number: destinoWpp(userId), audio: fs.readFileSync(caminho).toString("base64") },
      { headers: EVOLUTION_HEADERS(), timeout: 60000 }
    );
    await db.query(
      `UPDATE leads SET audios_enviados = COALESCE(audios_enviados,'[]'::jsonb) || $2::jsonb WHERE phone = $1`,
      [userId, JSON.stringify(["localizacao"])]
    ).catch(() => {});
    // Fica no histórico para ela saber que já explicou, e não repetir por texto.
    await addToHistory(userId, "assistant", "(áudio enviado: onde fica a loja, entrega em 200 km sem frete, oficina autorizada, despachante)");
    console.log("[AUDIO] Localização enviada para", userId);
  } catch (err) {
    // Áudio é reforço. Se falhar, o texto dela já foi — e o marcador NÃO é
    // gravado, então a próxima pergunta tenta de novo.
    console.error("[AUDIO] Falhou:", err.response?.status || err.message,
                  JSON.stringify(err.response?.data || "").slice(0, 200));
  }
}

async function enviarFotoUnidade(userId, estoque) {
  const base = AGENT_CONFIG.estoqueApi?.fotosBase;
  if (!base || !estoque || estoque.naoTem) return;
  if (estoque.unidades?.length !== 1) return;
  const u = estoque.unidades[0];
  if (!u.fotos?.length || !u.id) return;

  const l = (await db.query(`SELECT fotos_enviadas FROM leads WHERE phone = $1`, [userId]).catch(() => ({ rows: [] }))).rows[0];
  const ja = Array.isArray(l?.fotos_enviadas) ? l.fotos_enviadas : [];
  if (ja.includes(u.id)) return;

  const km = u.tipo !== "0km" && u.km > 0 ? `, ${Number(u.km).toLocaleString("pt-BR")} km` : "";
  try {
    await wppSendImage(userId, base + u.fotos[0], `${u.marca} ${u.modelo} ${u.ano}${km}`);
    await db.query(
      `UPDATE leads SET fotos_enviadas = COALESCE(fotos_enviadas,'[]'::jsonb) || $2::jsonb WHERE phone = $1`,
      [userId, JSON.stringify([u.id])]
    ).catch(() => {});
    await addToHistory(userId, "assistant", `(foto enviada: ${u.marca} ${u.modelo} ${u.ano})`);
    console.log("[FOTO] Enviada:", u.marca, u.modelo, u.ano, "para", userId);
  } catch (err) {
    // Foto é reforço, não a resposta. Se falhar, a conversa segue com o texto
    // que já foi enviado — e o id NÃO é marcado, então tenta de novo depois.
    console.error("[FOTO] Falhou:", err.response?.status || err.message);
  }
}

async function atualizarEstoque() {
  const cfg = AGENT_CONFIG.estoqueApi;
  if (!cfg?.url || !cfg?.token) return;
  try {
    const r = await axios.get(cfg.url, {
      headers: { Authorization: "Bearer " + cfg.token },
      timeout: 20000,
    });
    const motos = r.data?.motos || [];
    if (!Array.isArray(motos) || !motos.length) throw new Error("resposta sem motos");
    // A API diz quantas existem; se vier menos que isso, estamos vendo um
    // pedaço e a IA negaria moto que existe. Isso aconteceu no primeiro deploy
    // (20 de 84, por falta do parâmetro de limite) e não pode passar calado.
    const total = Number(r.data?.total || 0);
    if (total > motos.length) {
      console.error(`[ESTOQUE] INCOMPLETO: a API diz  unidades e veio . Faltou aumentar o limite na URL � a IA pode negar moto que existe.`);
    }
    estoqueCache = { motos, em: new Date(), erro: null };
    const patio = motos.filter(m => m.tipo !== "0km").length;
    console.log(`[ESTOQUE] ${motos.length} unidades (${patio} no pátio, ${motos.length - patio} por encomenda)`);
  } catch (err) {
    estoqueCache.erro = err.message;
    console.error("[ESTOQUE] Falha ao buscar:", err.response?.status || err.message,
                  estoqueCache.motos.length ? `| mantendo a cópia de ${estoqueCache.em?.toISOString()}` : "| sem cópia, a IA segue sem estoque");
  }
}

// Pergunta ao Evolution se alguém respondeu este chat DO CELULAR depois de um
// certo instante. É a única fonte confiável para isso: o nosso banco só conhece
// o que o webhook entregou, e numa reconexão a resposta da atendente pode vir
// numa rajada POSTERIOR à mensagem do cliente que a provocou. Quem olha só o
// nosso histórico conclui "ninguém respondeu" e manda a IA falar por cima.
//
// Não existe campo que diga "isto foi a IA" e "isto foi uma pessoa". Eu tentei
// dois e os dois mentem: o prefixo do id (3EB0) e o campo `source` ("web")
// valem IGUAL para a nossa API e para o WhatsApp Web — porque a API é um
// cliente web. Medido: das 1.201 mensagens enviadas pelo número, 466 são
// "3EB0/web", e no meio delas tem "oi Davi" e "deu certo? para mim apareceu
// que não deu kk", que obviamente é gente digitando no computador.
//
// Então a pergunta vira outra, e essa a gente responde com certeza: ESTA
// MENSAGEM ESTÁ NOS NOSSOS REGISTROS? Tudo que a IA manda é gravado antes de
// sair. O que saiu do número e não está lá, saiu da mão de alguém.
//
// Duas consultas porque o WhatsApp está migrando para @lid: o chat fica
// guardado sob o LID e as mensagens que NÓS enviamos ficam sob o telefone.
// Consultar só uma das chaves devolve metade da conversa — foi assim que eu
// achei "2 mensagens" num chat que tinha 53.
function textoDaMsgEvolution(m) {
  const x = m.message || {};
  return x.conversation
      || x.extendedTextMessage?.text
      || x.imageMessage?.caption
      || x.videoMessage?.caption
      || null;
}

async function humanoFalouDepois(phone, desdeTs) {
  if (!desdeTs) return null;
  const jid = String(phone).replace(/\D/g, "") + "@s.whatsapp.net";
  const consultar = async where => {
    const r = await axios.post(
      `${EVOLUTION_URL}/chat/findMessages/${EVOLUTION_INSTANCE}`,
      { where, page: 1, offset: 60 },
      { headers: EVOLUTION_HEADERS(), timeout: 15000 }
    );
    return r.data?.messages?.records || [];
  };
  const recs = [
    ...await consultar({ key: { remoteJidAlt: jid } }),
    ...await consultar({ key: { remoteJid: jid } }),
  ];
  const saiuDepois = recs.filter(m => m.key?.fromMe && Number(m.messageTimestamp) > desdeTs);
  if (!saiuDepois.length) return null;

  const nossas = (await db.query(
    `SELECT content FROM mensagens
      WHERE user_id = $1 AND role = 'assistant' AND content NOT LIKE '[DIRETO]%'`,
    [phone]
  )).rows.map(r => String(r.content).trim().slice(0, 40)).filter(Boolean);

  // Sem texto para comparar (áudio, figurinha, imagem sem legenda) conta como
  // pessoa: a IA quase não manda mídia, e o erro cai para o lado de ficar
  // calada, que é o lado certo para errar aqui.
  const ehNossa = m => {
    const t = textoDaMsgEvolution(m);
    if (!t) return false;
    const inicio = t.trim().slice(0, 40);
    return nossas.some(n => n === inicio || n.startsWith(inicio) || inicio.startsWith(n));
  };

  const humanas = saiuDepois.filter(m => !ehNossa(m));
  if (!humanas.length) return null;
  humanas.sort((a, b) => b.messageTimestamp - a.messageTimestamp);
  return humanas[0];
}

function ehLidNaoTelefone(dest) {
  const d = String(dest || "");
  if (d.endsWith("@g.us")) return false;
  const n = sanitizePhone(d);
  return n.length >= 14;
}

async function sendZAPIMessage(phone, text) {
  await axios.post(
    `${EVOLUTION_URL}/message/sendText/${EVOLUTION_INSTANCE}`,
    { number: destinoWpp(phone), text },
    { headers: EVOLUTION_HEADERS() }
  );
}

async function wppSendImage(phone, imageUrl, caption = "") {
  await axios.post(
    `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
    { number: destinoWpp(phone), mediatype: "image", media: imageUrl, caption },
    { headers: EVOLUTION_HEADERS() }
  );
}

async function wppSendDocument(phone, documentUrl, fileName, caption = "") {
  await axios.post(
    `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
    { number: destinoWpp(phone), mediatype: "document", media: documentUrl, fileName, caption },
    { headers: EVOLUTION_HEADERS() }
  );
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────
function dataAtualStr() {
  const dias  = ["domingo", "segunda-feira", "terça-feira", "quarta-feira", "quinta-feira", "sexta-feira", "sábado"];
  const meses = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
  const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  return `${dias[agora.getDay()]}, ${agora.getDate()} de ${meses[agora.getMonth()]} de ${agora.getFullYear()}`;
}

// Monta os blocos de contexto com tags XML. A separação estrutural importa: o
// Claude usa cada bloco pelo que ele é, e antes tudo vinha num texto corrido
// injetado como se fosse fala do cliente (role "user"), o que embaralhava
// "verdade sobre o produto" com "o que o cliente disse".
function blocosDeContexto({ lead = null, knowledge = [], slots = null, estoque = null } = {}) {
  let ctx = "";

  // O ESTOQUE DE VERDADE, quando a pessoa pediu uma moto. Separado em duas
  // listas porque são duas promessas diferentes: 34 unidades estão no pátio e
  // 53 são 0km por encomenda. Se isso virar uma coisa só, ela promete pronta
  // entrega de meia centena de motos que a loja ainda vai buscar.
  if (estoque) {
    const reais = n => "R$ " + Number(n).toLocaleString("pt-BR");
    const descreve = m => {
      const partes = [`${m.marca} ${m.modelo} ${m.ano}`];
      if (m.cor) partes.push(String(m.cor).toLowerCase());
      if (m.tipo !== "0km" && m.km > 0) partes.push(Number(m.km).toLocaleString("pt-BR") + " km");
      partes.push(m.preco > 0 ? reais(m.preco) : "valor não cadastrado, este você confere");
      return partes.join(", ");
    };
    ctx += `\n\n<estoque_agora>\n`;
    if (estoque.panorama) {
      // A pessoa pediu uma visão geral ("quais motos vocês tem"). Listar seis de
      // 84 mentiria por omissão, e listar as 84 custaria o preço de um prompt
      // inteiro em cada conversa. Vai o que um vendedor diria de cabeça.
      ctx += `A pessoa pediu uma VISÃO GERAL, não um modelo. A loja tem ${estoque.total} unidades agora, assim distribuídas:\n` +
             estoque.panorama.map(f => `  - ${f.rotulo}: ${f.n} unidade(s) — ${f.exemplos.join(", ")}\n`).join("") +
             `Responda com essa visão em uma ou duas linhas, sem listar unidade por unidade, e pergunte o que ela procura para você buscar direito. Os números acima são verdade | não arredonde para mais, não invente modelo que não está aí.\n`;
    } else if (estoque.naoTem) {
      ctx += estoque.filtro
        ? `A pessoa pediu moto ${estoque.filtro} e NÃO EXISTE nenhuma unidade nessa faixa, nem no pátio nem por encomenda.\n` +
          `Diga isso sem rodeio e já diga o que existe mais perto, perguntando se serve. Não invente unidade nessa faixa.\n`
        : `Procurei "${estoque.termo}" no estoque da loja e NÃO EXISTE nenhuma unidade assim, nem no pátio nem por encomenda.\n` +
          `Diga que essa não tem, sem rodeio, e ofereça ajuda para escolher outra ou mande o catálogo. Não invente aproximação.\n`;
    } else {
      if (estoque.filtro) {
        ctx += `A pessoa pediu moto ${estoque.filtro}, e não nomeou modelo. O que a loja tem nessa faixa está abaixo, do mais barato para o mais caro. Apresente duas ou três opções, não todas, e pergunte qual chamou atenção.\n`;
      }
      const patio = estoque.unidades.filter(m => m.tipo !== "0km");
      const enc   = estoque.unidades.filter(m => m.tipo === "0km");
      if (estoque.exato === false) {
        ctx += `ATENÇÃO: a pessoa pediu ${estoque.pediu} e NÃO EXISTE assim no estoque. O que vem abaixo é ALTERNATIVA, não é o que ela pediu. Diga isso com clareza antes de oferecer | nunca apresente como se fosse a moto dela.\n`;
      }
      if (patio.length) ctx += `NO PÁTIO, pronta entrega (${patio.length}):\n` + patio.map(m => `  - ${descreve(m)}\n`).join("");
      if (enc.length)   ctx += `0KM POR ENCOMENDA, não está no pátio (${enc.length}):\n` + enc.map(m => `  - ${descreve(m)}\n`).join("");
      if (estoque.demais) ctx += `E mais ${estoque.demais} unidade(s) parecidas.\n`;
    }
    ctx += `</estoque_agora>`;
  }

  if (knowledge.length > 0) {
    // Cada entrada em bloco próprio, identificada pela origem. Quando duas fichas
    // chegam juntas numa comparação, lista corrida deixa a fronteira implícita e
    // o modelo mistura: num teste ele atribuiu à 250 RXi-R um curso de suspensão
    // de 310 mm que era da RXi base, porque a ficha da RXi-R não traz esse dado.
    // Com o bloco identificado, a regra de "cada número sai da ficha daquele
    // modelo" tem onde se apoiar.
    ctx += `\n\n<contexto_negocio>\n` +
           `Fatos verificados sobre produto e serviço, vindos da base oficial. Trate como verdade. ` +
           `O que não estiver aqui, você não sabe, e não completa com suposição.\n` +
           `Cada bloco abaixo é uma fonte separada. Dado de um bloco vale só para o que aquele bloco descreve.\n`;
    knowledge.forEach(k => {
      const origem = k.metadata?.escopo || k.context || k.source_type || "geral";
      ctx += `\n<fonte sobre="${String(origem).replace(/"/g, "'")}">\n${k.content}\n</fonte>\n`;
    });
    ctx += `</contexto_negocio>`;
  }

  if (lead) {
    const p = lead.profile || {};
    ctx += `\n\n<historico_cliente>\n` +
           `Dados já conhecidos deste cliente. Use sem perguntar de novo.\n` +
           `Nome: ${lead.nome || "desconhecido"}\n`;
    if (lead.empresa)  ctx += `Empresa: ${lead.empresa}\n`;
    if (lead.endereco) ctx += `Endereço: ${lead.endereco}\n`;
    if (lead.stage)    ctx += `Etapa: ${lead.stage}\n`;
    if (p.fatos)        ctx += `Fatos apurados: ${p.fatos}\n`;
    if (p.compromissos) ctx += `Já foi dito ao cliente (mantenha coerência, não contradiga): ${p.compromissos}\n`;
    if (p.pendencias)   ctx += `Em aberto: ${p.pendencias}\n`;
    // Inferência entra marcada como hipótese de propósito: se virar "verdade",
    // a IA cristaliza julgamento errado sobre a pessoa e age em cima disso.
    if (p.inferencias)  ctx += `Leitura de perfil (HIPÓTESE, pode estar errada — nunca afirme ao cliente nem trate como fato): ${p.inferencias}\n`;
    if (!p.fatos && lead.last_summary) ctx += `Resumo da conversa anterior: ${lead.last_summary}\n`;
    // Triagem já extraída entra como "respondido": evita perguntar de novo o
    // que a pessoa disse três mensagens atrás e já saiu da janela de histórico.
    const qc = lead.qualificacao?.campos;
    if (qc && AGENT_CONFIG.qualificacao) {
      const ficha = fichaQualificacao(qc, " | ");
      if (ficha) ctx += `Já respondido pelo cliente (não pergunte de novo): ${ficha}\n`;
    }
    // Unidade escolhida no catálogo da loja, lida do molde da mensagem e não
    // interpretada. É o único dado de estoque que o sistema tem, e vem com o
    // nome exato — é por aqui que ela acerta o modelo em vez de escrever
    // "Broz 160". O preço fica marcado como "o que o catálogo mostrava": a
    // unidade pode ter saído desde então, e confirmar valor continua não sendo
    // trabalho dela.
    const uc = Array.isArray(lead.unidade_catalogo) ? lead.unidade_catalogo : null;
    if (uc?.length) {
      const linhas = uc.map(u =>
        `${u.modelo}, ${u.ano}${u.km ? ", " + u.km : ", km não informada no catálogo"} — o catálogo mostrava ${u.preco}`
      );
      ctx += `Escolheu no catálogo da loja (nome exato da unidade, use este e não outro): ${linhas.join(" ; ")}\n`;
    }
    ctx += `Se o cliente mencionar assunto diferente do anterior, atenda normalmente — não force o contexto antigo.\n` +
           `</historico_cliente>`;
  }

  // Anúncio de origem. Vem antes de qualquer pergunta de triagem porque muda o
  // primeiro turno inteiro: quem clicou no anúncio da 270 FI já disse o que
  // quer, e receber um menu de categorias é retroceder. O conteúdo é peça de
  // marketing, não catálogo — por isso a instrução explícita de não tratar
  // preço de anúncio como preço válido.
  // Gate no id também, não só no texto: o clique de anúncio pode chegar sem
  // texto nenhum (medido uma vez nas 24 da Sorrix). Antes, esse lead ficava sem
  // o bloco inteiro e perdia a regra de promoção do cliente justamente no caso
  // em que a pessoa veio da promoção.
  if (lead?.anuncio_origem || lead?.anuncio_id) {
    // A regra de como tratar preço e condição de anúncio é DE CADA CLIENTE.
    // Durante semanas este bloco foi escrito à mão com o mundo da TrailLand —
    // "tabela oficial", "R$ 1.500 em acessórios", "máquina" — e ia igual para
    // todos os deploys. Pior: mandava emitir [CONSULTAR_TIME], tag que só os
    // dois agentes da TrailLand conhecem. A Sofia, a Dani e a Olivia recebiam
    // ordem de emitir uma tag fora do próprio repertório, e ela pausa a IA.
    const regra = AGENT_CONFIG.anuncioRegra ||
      `O texto acima é peça de publicidade, não é a sua fonte de verdade. Nunca repita preço, desconto ou ` +
      `condição escrita nele, e nunca anuncie a promoção por conta própria: anúncio promete para a linha ` +
      `inteira e a condição real muda caso a caso. Se a pessoa citar um preço ou condição do anúncio, não ` +
      `confirme e não negue — diga que vai confirmar essa condição e encaminhe pelo caminho de suporte das ` +
      `suas instruções.`;
    ctx += `\n\n<origem_anuncio>\n`;
    if (lead.anuncio_origem) {
      ctx += `Esta pessoa chegou clicando num anúncio. Era isto que ela estava vendo:\n` +
             `${lead.anuncio_origem}\n\n` +
             `Use para saber do que ela já estava interessada: não pergunte de novo o que ela procura, ` +
             `nem ofereça o menu de categorias. Puxe o assunto do próprio anúncio.\n`;
    } else {
      // Sem o texto, o que sobra é o fato: ela veio de anúncio. Não invente o
      // que o anúncio dizia — e não finja que não houve anúncio, porque a regra
      // de promoção do cliente vale igual.
      ctx += `Esta pessoa chegou clicando num anúncio, mas o texto do anúncio não veio no clique. ` +
             `Você NÃO sabe qual anúncio era: não suponha produto, preço nem promoção. ` +
             `Pergunte o que ela viu, em uma frase, e siga daí.\n`;
    }
    ctx += `${regra}\n</origem_anuncio>`;
  }

  // Dias de atendimento já calculados, com feriado nacional e feriado próprio
  // do cliente descontados. É o item 1 do LICOES-DE-PROMPT.md aplicado a data:
  // a regra em texto ("se hoje for sexta, ofereça segunda") falhou em 4 de 10
  // simulações porque, para obedecer, o modelo tinha que descobrir que dia da
  // semana é amanhã. E feriado ele não tem como saber. Aqui ele lê a lista.
  if (AGENT_CONFIG.agenda) {
    const { proximosDiasDeAtendimento, feriadosProximos } = require("./clients/_feriados");
    const ag    = AGENT_CONFIG.agenda;
    const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    // Passou do último horário de HOJE: hoje não é mais oferecível. A janela é
    // por dia da semana — sábado na Sorrix fecha 11h30 e dia útil 18h30, então
    // usar um limite único faria ela oferecer sábado de tarde.
    const janelaHoje = (ag.janelas || {})[agora.getDay()] || (ag.janelas || {}).padrao;
    const limiteStr  = (janelaHoje?.ultimo || ag.ultimoHorario || "18:30")
      .replace("h", ":").replace(/:$/, ":00");
    const [hLim, mLim] = limiteStr.split(":").map(n => parseInt(n, 10) || 0);
    const pularHoje = agora.getHours() * 60 + agora.getMinutes() >= hLim * 60 + mLim;

    const dias = proximosDiasDeAtendimento({
      quantos: ag.diasAFrente || 6,
      diasQueAtende: ag.diasQueAtende || [1, 2, 3, 4, 5],
      extras: ag.feriadosExtras || [],
      hoje: agora,
      pularHoje,
    });
    const fer = feriadosProximos({ dias: 21, extras: ag.feriadosExtras || [], hoje: agora });

    // A janela de horário vai junto de cada data. Sábado na Sorrix é 9h às
    // 11h30 e dia útil é 9h às 18h30: deixar isso como regra no prompt
    // obrigaria o modelo a lembrar qual dia é qual, que é a inferência que
    // falha. Aqui ele lê a faixa ao lado do dia.
    const janelaDe = d => {
      const j = (ag.janelas || {})[d.diaSemana] || (ag.janelas || {}).padrao;
      return j ? ` — das ${j.abre} às ${j.ultimo}` : "";
    };
    // "(hoje)" só no dia que REALMENTE é hoje, comparando a data. Antes era
    // `i === 0 && !pularHoje`, que marcava o primeiro item da lista — e o
    // primeiro item só é hoje quando hoje é dia de atendimento. No domingo a
    // lista começa na segunda e a segunda vinha rotulada "(hoje)": em 22/11
    // (domingo) ela ofereceu "hoje, dia 23" três vezes, e um paciente teve que
    // responder "Hj domingo?" para ela perceber. Valia para feriado também.
    const isoHoje = `${agora.getFullYear()}-${String(agora.getMonth() + 1).padStart(2, "0")}-${String(agora.getDate()).padStart(2, "0")}`;
    ctx += `\n\n<dias_de_atendimento>\n` +
           `Estes são os próximos dias em que a clínica atende, na ordem, já sem feriado e já sem os dias em que ela não abre:\n` +
           dias.map((d, i) => `${i + 1}. ${d.rotulo}${janelaDe(d)}${d.iso === isoHoje ? " (hoje)" : ""}`).join("\n") + `\n\n` +
           `OFEREÇA SEMPRE DESTA LISTA, de cima para baixo, e só horário DENTRO da faixa do dia escolhido. ` +
           `Está proibido oferecer data que não está aqui, oferecer horário fora da faixa daquele dia, ` +
           `e calcular dia da semana ou feriado por conta própria: se não está na lista, a clínica não atende.\n` +
           (fer.length
             ? `Feriados nas próximas três semanas, caso a pessoa peça um deles: ` +
               fer.map(f => `${f.rotulo} (${f.nome}, ${f.diaSemana})`).join("; ") +
               `. Nesses dias a clínica não atende | diga qual é o feriado e ofereça o próximo dia da lista.\n`
             : `Não há feriado nas próximas três semanas.\n`) +
           (pularHoje ? `Já passou do último horário de hoje, então hoje não entra.\n` : "") +
           (dias.length && dias[0].iso !== isoHoje
             ? `HOJE A CLÍNICA NÃO ATENDE: nenhum dos dias acima é hoje, e o primeiro da lista é o próximo dia útil. Não diga "hoje" nem "ainda hoje" para nenhum deles.\n`
             : "") +
           `</dias_de_atendimento>`;
  }

  if (slots && slots.length > 0) {
    ctx += `\n\n<agenda_disponivel>\n`;
    slots.forEach(s => { ctx += `- ${s.data}: ${s.horarios.join(", ")}\n`; });
    ctx += `Ofereça esses horários. O cliente pode sugerir horário com minutos dentro dos blocos (16h30 vale se 16h estiver livre). Fora dos blocos, oriente a escolher um dos listados.\n` +
           `</agenda_disponivel>`;
  } else if (slots !== null && slots.length === 0) {
    ctx += `\n\n<agenda_disponivel>\nNenhum horário livre nos próximos dias. Informe que a equipe entra em contato para agendar.\n</agenda_disponivel>`;
  }

  return ctx;
}

// O contexto agora vive no system, não num turno falso de usuário. As regras
// críticas do cliente são repetidas no fim porque em conversa longa o modelo
// afrouxa as instruções do começo — e as duas que mais falharam nos testes
// (inventar spec e cotar a variante errada) são justamente as caras.
// Divide o system em dois blocos: o ESTÁTICO (data do dia + instruções do
// agente), idêntico para todos os clientes, e o DINÂMICO (contexto do lead,
// conhecimento recuperado, lembretes), que muda a cada mensagem.
//
// A divisão existe por causa do cache. Na primeira versão eu marquei o prompt
// inteiro como um bloco único com cache_control, e o cache nunca acertou: a
// chave é o conteúdo do bloco, e o bloco terminava com o perfil do lead. Dois
// clientes diferentes = dois blocos diferentes = zero reuso. O prompt é
// idêntico até o caractere 38.098 de 38.164, e era esse 0,2% final que
// invalidava os 13 mil tokens anteriores.
//
// A ordem do texto continua exatamente a mesma de antes: só a fronteira de
// cache passou a existir entre as instruções e o contexto.
function promptEmBlocos(instrucoes = AGENT_CONFIG.instructions, contexto = {}, regrasCriticas = AGENT_CONFIG.regrasCriticas) {
  const d = dataAtualStr();
  const estatico = `DATA DE HOJE: ${d}. Nunca use datas anteriores a esta. Calcule sempre a partir desta data.\n\n` + instrucoes;
  let dinamico = blocosDeContexto(contexto) +
                 `\n\n<lembretes>\nHoje é ${d}. Qualquer data deve ser calculada a partir daqui.`;
  if (regrasCriticas) dinamico += `\n${regrasCriticas}`;
  dinamico += `\n</lembretes>`;
  return [
    // ttl "1h" em vez do padrão de 5 min. O tráfego da loja é espalhado: com a
    // janela de 5 minutos, boa parte das chamadas chegava depois da expiração e
    // virava escrita (1,25x) em vez de leitura (0,1x). A escrita de 1h custa 2x,
    // mas amortiza ao longo do dia — medido nos 5 dias anteriores, cai de 13
    // escritas para 3 num dia de 54 atendimentos.
    // Contrapartida: em dia fraco (menos de ~8 respostas) o 1h sai mais caro que
    // o 5min, porque a escrita dobrada não se paga. No saldo compensa.
    { type: "text", text: estatico, cache_control: { type: "ephemeral", ttl: "1h" } },
    { type: "text", text: dinamico },
  ];
}

// Mesmo prompt, como string única. Usado onde é preciso inspecionar o texto,
// como em conferirPrecos, que varre a tabela de preços atrás de valor inventado.
function promptComData(instrucoes = AGENT_CONFIG.instructions, contexto = {}, regrasCriticas = AGENT_CONFIG.regrasCriticas) {
  return promptEmBlocos(instrucoes, contexto, regrasCriticas).map(b => b.text).join("");
}

// Só o diálogo. Contexto de negócio e de cliente saíram daqui de propósito.
function mensagensComData(history) {
  return [...(history || [])];
}

function formatarTelefoneWA(telefone) {
  const nums = (telefone || "").replace(/\D/g, "");
  return nums.startsWith("55") && nums.length >= 12 ? nums : "55" + nums;
}

function parsearDataParaDB(dataStr) {
  const hoje = new Date();
  const match = dataStr.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/) ||
                dataStr.match(/dia\s*(\d{1,2})/);
  if (!match) return null;
  let dia, mes, ano;
  if (match[0].includes("/") || match[0].includes("-")) {
    dia = parseInt(match[1]);
    mes = parseInt(match[2]) - 1;
    ano = match[3] ? parseInt(match[3] < 100 ? "20" + match[3] : match[3]) : hoje.getFullYear();
  } else {
    dia = parseInt(match[1]);
    mes = hoje.getMonth();
    ano = hoje.getFullYear();
    if (dia <= hoje.getDate()) mes += 1;
  }
  const d = new Date(ano, mes, dia);
  const p = n => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}

// ─── GATILHOS ────────────────────────────────────────────────────────────────
// Mensagem que tem de sair DEPOIS da resposta da atendente, não antes.
// verificarGatilhos roda antes do envio (o `conflito` que ele devolve decide se
// a resposta sai), então qualquer coisa disparada lá dentro chega na frente da
// fala dela e a conversa fica de cabeça pra baixo: o paciente receberia a
// confirmação formal antes de ela dizer que confirmou.
const filaPosResposta = new Map(); // userId -> { texto, nome }

async function verificarGatilhos(reply, userId) {
  if (reply.includes("[LEAD_CAPTURADO]")) {
    const linha = reply.match(/\[LEAD_CAPTURADO\](.*)/)?.[1]?.trim() || "";
    const tipo      = linha.match(/Tipo: ([^|]+)/)?.[1]?.trim()       || "orcamento";
    const nome      = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()       || "Cliente";
    const empresa   = linha.match(/Empresa: ([^|]+)/)?.[1]?.trim()    || "";
    const telefone  = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()   || "";
    const produto   = linha.match(/Produto: ([^|]+)/)?.[1]?.trim()    || "";
    const estimativa = linha.match(/Estimativa: ([^|]+)/)?.[1]?.trim() || "";
    const observacao = linha.match(/Observacao: ([^|]+)/)?.[1]?.trim() || "";
    const foneWA    = formatarTelefoneWA(telefone);

    let assunto, intro, msgSugerida;
    if (tipo === "reserva") {
      assunto = `Reserva solicitada - ${EMPRESA}`;
      intro   = `Cliente pediu para reservar uma unidade. Confirmar disponibilidade em estoque e retornar.`;
      msgSugerida = `Olá ${nome}, tudo bem? Sou da equipe da ${EMPRESA}. A ${AGENTE} me passou seu contato sobre a reserva do ${produto}. Vou confirmar a disponibilidade e já te retorno com as condições.`;
    } else if (tipo === "consultoria") {
      assunto = `Novo lead ${EMPRESA} - ainda decidindo`;
      intro   = `Lead qualificado pela ${AGENTE}, ainda sem decisão fechada. Precisa de apoio para definir o melhor caminho.`;
      msgSugerida = `Olá ${nome}, tudo bem? Sou da equipe da ${EMPRESA}. A ${AGENTE} me passou seu contato. Vi que você está buscando ${produto || "mais informações"} e posso te ajudar a definir o melhor caminho. Quando tiver um momento para conversarmos?`;
    } else {
      assunto = `Novo lead ${EMPRESA} - interesse definido`;
      intro   = `Lead qualificado pela ${AGENTE}, já com interesse definido. Pronto para receber a proposta.`;
      msgSugerida = `Olá ${nome}, tudo bem? Sou da equipe da ${EMPRESA}. A ${AGENTE} me passou seu contato. Você demonstrou interesse no ${produto} (${estimativa}). Posso te passar os próximos passos agora.`;
    }

    const corpo =
      `${intro}\n\n` +
      `Nome: ${nome}\n` +
      `Empresa: ${empresa}\n` +
      `Telefone: ${telefone}\n` +
      `Interesse: ${produto}\n` +
      `Valor: ${estimativa}\n` +
      `Observação: ${observacao}\n\n` +
      `Abrir conversa: https://wa.me/${foneWA}\n\n` +
      `Mensagem sugerida:\n"${msgSugerida}"`;

    await upsertLead(userId, { nome, empresa, stage: "qualificado" });
    await notificarResponsavel(assunto, corpo);

    const arteRaw = artes[userId] || await db.query(`SELECT arte_raw_msg FROM leads WHERE phone = $1`, [userId]).then(r => r.rows[0]?.arte_raw_msg ? JSON.parse(r.rows[0].arte_raw_msg) : null);
    if (arteRaw && NOTIFICACOES.whatsapp_responsavel !== "PREENCHA_AQUI") {
      try {
        const captionObs = observacao && observacao.toLowerCase() !== "nenhuma"
          ? "\n\nObservação do cliente: " + observacao
          : "";
        const { base64, mimetype } = await obterBase64Midia(arteRaw);
        await axios.post(
          `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
          { number: destinoWpp(NOTIFICACOES.whatsapp_responsavel), mediatype: "image", media: base64, mimetype, caption: "Imagem enviada por " + nome + captionObs },
          { headers: EVOLUTION_HEADERS() }
        );
        console.log("Arte encaminhada para o responsavel.");
      } catch (err) {
        console.error("Erro ao encaminhar arte:", err.response?.data || err.message);
      }
    }
  }

  if (reply.includes("[VISITA_SOLICITADA]")) {
    const linha    = reply.match(/\[VISITA_SOLICITADA\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()     || "Cliente";
    const empresa  = linha.match(/Empresa: ([^|]+)/)?.[1]?.trim()  || "";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim() || "";
    const endereco = linha.match(/Endereço: ([^|]+)/)?.[1]?.trim() || "";
    const produto  = linha.match(/Produto: ([^|]+)/)?.[1]?.trim()  || "";
    const estimativa = linha.match(/Estimativa: ([^|]+)/)?.[1]?.trim() || "";
    const dataStr  = linha.match(/Data: ([^|]+)/)?.[1]?.trim()     || "";
    const horario  = linha.match(/Horario: ([^|]+)/)?.[1]?.trim()  || "";
    const foneWA   = formatarTelefoneWA(telefone);
    const dataDB   = parsearDataParaDB(dataStr);

    console.log("[VISITA_SOLICITADA] detectado:", linha);
    console.log("[GOOGLE CALENDAR] ENABLED:", GOOGLE_CALENDAR_ENABLED, "| REFRESH_TOKEN:", GOOGLE_REFRESH_TOKEN ? "OK" : "AUSENTE");

    if (GOOGLE_CALENDAR_ENABLED) {
      const disponivel = await slotEstaDisponivel(dataStr, horario);
      if (!disponivel) {
        console.log("[CALENDAR] Slot indisponivel — solicitando reagendamento ao cliente");
        await sendZAPIMessage(userId,
          `Esse horário não está disponível. Por favor escolha entre os horários que listei, de segunda a sexta em horário comercial.`
        );
        return true;
      }
      await criarEventoCalendar(linha);
    }

    if (dataDB) {
      await db.query(
        `INSERT INTO visitas (user_id, dados, data_visita, horario) VALUES ($1, $2, $3, $4)`,
        [userId, linha, dataDB, horario]
      );
    }

    const msgSugerida = `Olá ${nome}, tudo bem? Sou da equipe da ${EMPRESA}. Passando para confirmar nossa conversa agendada para ${dataStr} às ${horario}, por ${endereco}. Qualquer dúvida, estou à disposição.`;

    const corpo =
      `Reunião agendada pela ${AGENTE}.\n\n` +
      `Nome: ${nome}\n` +
      `Empresa: ${empresa}\n` +
      `Telefone: ${telefone}\n` +
      `Formato: ${endereco}\n` +
      `Plano de interesse: ${produto}\n` +
      `Valor: ${estimativa}\n` +
      `Data: ${dataStr}\n` +
      `Horário: ${horario}\n\n` +
      `Abrir conversa: https://wa.me/${foneWA}\n\n` +
      `Mensagem sugerida para confirmar no dia:\n"${msgSugerida}"`;

    await upsertLead(userId, { nome, empresa, endereco, stage: "qualificando" });
    await notificarResponsavel(`Nova reunião agendada - ${EMPRESA}`, corpo);
  }

  if (reply.includes("[ARTE_APROVADA]")) {
    const linha    = reply.match(/\[ARTE_APROVADA\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim()    || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()   || "";
    const foneWA   = formatarTelefoneWA(telefone);
    await notificarResponsavel(
      `Arte aprovada pelo cliente - ${EMPRESA}`,
      `${nome} aprovou a arte. Pronto para produção.\n\nTelefone: ${telefone}\nAbrir conversa: https://wa.me/${foneWA}`
    );
  }

  if (reply.includes("[ORCAMENTO_APROVADO]")) {
    const linha    = reply.match(/\[ORCAMENTO_APROVADO\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim()    || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()   || "";
    const foneWA   = formatarTelefoneWA(telefone);
    await upsertLead(userId, { nome, stage: "fechando" });
    await notificarResponsavel(
      `Proposta aprovada pelo lead - ${EMPRESA}`,
      `${nome} aprovou a proposta e está pronto para seguir.\n\nTelefone: ${telefone}\nAbrir conversa: https://wa.me/${foneWA}`
    );
    console.log("[ORCAMENTO_APROVADO]", nome, telefone);
  }

  if (reply.includes("[ARTE_REVISAO]")) {
    const linha      = reply.match(/\[ARTE_REVISAO\](.*)/)?.[1]?.trim() || "";
    const nome       = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim()       || "Cliente";
    const telefone   = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()      || "";
    const alteracao  = linha.match(/Alteracao: ([^|]+)/)?.[1]?.trim()     || "";
    const foneWA     = formatarTelefoneWA(telefone);
    await notificarResponsavel(
      `Cliente pede alteração na arte - ${EMPRESA}`,
      `${nome} quer alterações na arte.\n\nPedido: ${alteracao}\nTelefone: ${telefone}\nAbrir conversa: https://wa.me/${foneWA}`
    );
    const arteRaw = artes[userId] || await db.query(`SELECT arte_raw_msg FROM leads WHERE phone = $1`, [userId]).then(r => r.rows[0]?.arte_raw_msg ? JSON.parse(r.rows[0].arte_raw_msg) : null);
    if (arteRaw && NOTIFICACOES.whatsapp_responsavel !== "PREENCHA_AQUI") {
      try {
        const { base64, mimetype } = await obterBase64Midia(arteRaw);
        await axios.post(
          `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
          { number: destinoWpp(NOTIFICACOES.whatsapp_responsavel), mediatype: "image", media: base64, mimetype, caption: `Arte de ${nome} — alteração solicitada: ${alteracao}` },
          { headers: EVOLUTION_HEADERS() }
        );
        console.log("[ARTE_REVISAO] Arte encaminhada ao responsavel com descricao de alteracao.");
      } catch (err) {
        console.error("[ARTE_REVISAO] Erro ao encaminhar arte:", err.response?.data || err.message);
      }
    }
    await addToHistory(userId, "assistant", `[ARTE_REVISAO] Pedido de alteração encaminhado ao responsavel — alteração: ${alteracao}`);
  }

  if (reply.includes("[VISITA_REAGENDADA]")) {
    const linha    = reply.match(/\[VISITA_REAGENDADA\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()     || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim() || "";
    const dataStr  = linha.match(/Data: ([^|]+)/)?.[1]?.trim()     || "";
    const horario  = linha.match(/Horario: ([^|]+)/)?.[1]?.trim()  || "";
    const dataDB   = parsearDataParaDB(dataStr);
    const foneWA   = formatarTelefoneWA(telefone);

    if (dataDB) {
      await db.query(
        `UPDATE visitas SET data_visita = $1, horario = $2, lembrete_enviado = FALSE
         WHERE user_id = $3 AND cancelado = FALSE
         AND id = (SELECT id FROM visitas WHERE user_id = $3 AND cancelado = FALSE ORDER BY created_at DESC LIMIT 1)`,
        [dataDB, horario, userId]
      );
    }

    if (GOOGLE_CALENDAR_ENABLED) {
      await deletarEventoCalendar(nome, userId);
      // Busca dados originais (endereço, produto) da visita para montar evento completo
      const visitaOriginal = await db.query(
        `SELECT dados FROM visitas WHERE user_id = $1 AND cancelado = FALSE ORDER BY created_at DESC LIMIT 1`,
        [userId]
      );
      const dadosOriginais = visitaOriginal.rows[0]?.dados || "";
      const endereco = dadosOriginais.match(/Endereço: ([^|]+)/)?.[1]?.trim() || "";
      const produto  = dadosOriginais.match(/Produto: ([^|]+)/)?.[1]?.trim()  || "";
      const linhaCompleta = `Nome: ${nome} | Endereço: ${endereco} | Produto: ${produto} | Data: ${dataStr} | Horario: ${horario}`;
      await criarEventoCalendar(linhaCompleta);
    }

    await notificarResponsavel(
      `Reunião reagendada - ${EMPRESA}`,
      `${nome} reagendou a reunião para ${dataStr} às ${horario}.\n\nTelefone: ${telefone}\nAbrir conversa: https://wa.me/${foneWA}`
    );
    console.log("[VISITA_REAGENDADA]", nome, dataStr, horario);
  }

  if (reply.includes("[PRECISA_SUPORTE]")) {
    const linha    = reply.match(/\[PRECISA_SUPORTE\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim() || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim() || userId;
    const foneWA   = formatarTelefoneWA(telefone);
    // Marca a etapa para a fila separar quem precisa de gente AGORA
    // (reclamação, pós-venda, assunto fora do alcance da IA) de quem está na
    // triagem normal. Sem isso o lead de reclamação cai no meio dos outros.
    await db.query(
      `UPDATE leads SET olivia_ativa = FALSE, stage = 'suporte',
              passado_em = COALESCE(passado_em, NOW()) WHERE phone = $1`, [userId]);
    await notificarResponsavel(
      `${AGENTE} solicitou suporte — ` + nome,
      `${AGENTE} identificou que esse atendimento precisa de um consultor.\n\nCliente: ${nome}\nTelefone: ${telefone}\n` +
      (linha.match(/Cidade: ([^|]+)/)?.[1]?.trim() && !/não informad/i.test(linha.match(/Cidade: ([^|]+)/)[1]) ? `Cidade: ${linha.match(/Cidade: ([^|]+)/)[1].trim()}\n` : "") +
      `Abrir conversa: https://wa.me/${foneWA}\n\n${AGENTE} foi desativada para esse chat. Reative quando concluir o atendimento.`
    );
    console.log("[PRECISA_SUPORTE] Olivia desativada para:", userId);
  }

  // ─── HANDOFF PARA ATENDENTE HUMANO ─────────────────────────────────────────
  // Cliente declarou intenção de compra: a IA vai até aqui e o humano assume
  // reserva, sinal, prazo e pagamento. Diferente do [PRECISA_SUPORTE], que é
  // desistência do atendimento por falta de resposta — este é o desfecho bom,
  // e a notificação precisa chegar pronta pro atendente entrar sem ler o
  // histórico inteiro.
  //
  // A reativação é manual pelo dashboard, de propósito: se a IA voltasse
  // sozinha, atropelaria o atendente no meio da negociação.
  if (reply.includes("[TRANSFERIR_ATENDENTE]")) {
    const linha      = reply.match(/\[TRANSFERIR_ATENDENTE\](.*)/)?.[1]?.trim() || "";
    const nome       = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()       || "Cliente";
    const telefone   = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()   || userId;
    const produto    = linha.match(/Produto: ([^|]+)/)?.[1]?.trim()    || "não informado";
    // A IA não pede mais telefone (já temos, é o próprio WhatsApp) e passou a
    // perguntar a cidade, que decide o que o consultor trata: perto convida pra
    // loja, longe precisa de frete.
    const cidade     = linha.match(/Cidade: ([^|]+)/)?.[1]?.trim()     || "";
    const estimativa = linha.match(/Estimativa: ([^|]+)/)?.[1]?.trim() || "";
    const observacao = linha.match(/Observacao: ([^|]+)/)?.[1]?.trim() || "";
    const foneWA     = formatarTelefoneWA(telefone);

    await upsertLead(userId, { nome, stage: "fechando" });
    await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]);

    const corpo =
      `Cliente com intenção de compra. Assuma a conversa para tratar reserva, sinal, prazo e pagamento.\n\n` +
      `Nome: ${nome}\n` +
      `Telefone: ${telefone}\n` +
      (cidade && !/não informad/i.test(cidade) ? `Cidade: ${cidade}\n` : "") +
      `Interesse: ${produto}\n` +
      (estimativa ? `Valor de tabela: ${estimativa}\n` : "") +
      (observacao ? `Contexto: ${observacao}\n` : "") +
      `\nAbrir conversa: https://wa.me/${foneWA}\n\n` +
      `${AGENTE} já avisou o cliente que um consultor vai continuar, e foi desativada nesse chat. ` +
      `Responda direto pelo WhatsApp ou pelo painel. Para religar a ${AGENTE} depois, use o toggle no dashboard.`;

    await notificarResponsavel(`Intenção de compra — ${nome} (${produto})`, corpo);
    broadcastSSE("leads_update", { phone: userId });
    console.log("[TRANSFERIR_ATENDENTE]", nome, "|", produto, "| Olivia desativada para:", userId);
  }

  // ─── VENDA FECHADA ─────────────────────────────────────────────────────────
  // Sinal pago e cadastro completo. Vai pro grupo de vendas no formato que a
  // equipe usa pra abrir a ordem de serviço e mandar pra fila de montagem.
  // Pausa a IA: daqui pra frente é preparação e entrega, processo do time.
  if (reply.includes("[VENDA_FECHADA]")) {
    const linha = reply.match(/\[VENDA_FECHADA\](.*)/)?.[1]?.trim() || "";
    const campo = n => linha.match(new RegExp(n + ": ([^|]+)"))?.[1]?.trim() || "";
    const nome  = campo("Nome") || "Cliente";
    const tel   = campo("Telefone") || userId;
    const foneWA = formatarTelefoneWA(tel);

    await upsertLead(userId, { nome, endereco: campo("Endereco"), stage: "fechado" });
    await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]);

    // Formato de ficha, pra equipe copiar direto pro sistema
    const ficha =
      `NOME: ${nome}\n` +
      `CPF: ${campo("CPF")}\n` +
      `RG: ${campo("RG")}\n` +
      `ENDEREÇO: ${campo("Endereco")}\n` +
      `BAIRRO: ${campo("Bairro")}\n` +
      `CIDADE: ${campo("Cidade")}\n` +
      `ESTADO: ${campo("Estado")}\n` +
      `CEP: ${campo("CEP")}\n` +
      `TELEFONE: ${tel}\n` +
      `E-MAIL: ${campo("Email")}\n` +
      `PESO: ${campo("Peso")}\n` +
      `ALTURA: ${campo("Altura")}\n` +
      `MODELO DA MOTO: ${campo("Modelo")}`;

    const obs = campo("Observacao");
    await notificarResponsavel(
      `VENDA FECHADA — ${nome} (${campo("Modelo")})`,
      `Sinal de reserva pago e cadastro completo. Abrir ordem de serviço e mandar pra fila de montagem.\n\n` +
      ficha +
      (obs ? `\n\nOBSERVAÇÕES: ${obs}` : "") +
      `\n\nAbrir conversa: https://wa.me/${foneWA}\n\n` +
      `Confira a entrada do sinal no extrato antes de liberar a montagem. A ${AGENTE} foi desativada nesse chat.`
    );
    broadcastSSE("leads_update", { phone: userId });
    console.log("[VENDA_FECHADA]", nome, "|", campo("Modelo"));
  }

  // ─── PEDIDO DE AGENDAMENTO ─────────────────────────────────────────────────
  // Desenho deliberado: a IA NÃO marca nada. Ela informa os horários de
  // funcionamento, colhe a preferência de dia e turno, e entrega isso a uma
  // pessoa, que confere a agenda de verdade e confirma com o paciente.
  // É o caminho possível quando o sistema da clínica não tem API — e é também o
  // mais seguro: agendamento errado em saúde custa a consulta e a confiança.
  if (reply.includes("[AGENDAMENTO_SOLICITADO]")) {
    const linha      = reply.match(/\[AGENDAMENTO_SOLICITADO\](.*)/)?.[1]?.trim() || "";
    const nome       = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()       || "Paciente";
    // A atendente é proibida de pedir telefone (a conversa já é o WhatsApp
    // dele), então ela escreve "não informado" — e isso CASA com o regex, que
    // por sua vez nunca cai no fallback. O resultado ia pro paciente como
    // "Contato: não informado" na própria confirmação dele.
    const foneBruto  = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()   || "";
    const telefone   = (!foneBruto || /^(n[ãa]o |sem |[-–?])/i.test(foneBruto) || !/\d{8}/.test(foneBruto))
      ? userId : foneBruto;
    const procura    = linha.match(/Procura: ([^|]+)/)?.[1]?.trim()    || "não informado";
    const preferencia= linha.match(/Preferencia: ([^|]+)/)?.[1]?.trim()|| "sem preferência";
    const convenio   = linha.match(/Convenio: ([^|]+)/)?.[1]?.trim()   || "";
    const primeira   = linha.match(/PrimeiraVez: ([^|]+)/)?.[1]?.trim()|| "";
    const observacao = linha.match(/Observacao: ([^|]+)/)?.[1]?.trim() || "";
    const foneWA     = formatarTelefoneWA(telefone);

    await upsertLead(userId, { nome, stage: "agendando" });
    await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]);

    const corpo =
      `Paciente quer agendar. Confira a agenda e confirme o horário com ele.\n\n` +
      `Nome: ${nome}\n` +
      `Telefone: ${telefone}\n` +
      `Procura: ${procura}\n` +
      `Prefere: ${preferencia}\n` +
      (convenio ? `Convênio: ${convenio}\n` : "") +
      (primeira ? `Primeira vez: ${primeira}\n` : "") +
      (observacao ? `Contexto: ${observacao}\n` : "") +
      `\nAbrir conversa: https://wa.me/${foneWA}\n\n` +
      `${AGENTE} já disse ao paciente que alguém vai confirmar o horário, e foi desativada nesse chat. ` +
      `Responda direto pelo WhatsApp ou pelo painel.`;

    // Quando o cliente tem modelo de confirmação, o paciente recebe a
    // confirmação formal automaticamente, logo depois da resposta dela. Vai na
    // fila porque aqui ainda é antes do envio da fala da atendente.
    let corpoFinal = corpo;
    if (AGENT_CONFIG.confirmacaoAgendamento) {
      const texto = AGENT_CONFIG.confirmacaoAgendamento({ nome, telefone, preferencia, procura, observacao });
      filaPosResposta.set(userId, { texto, nome });
      corpoFinal = corpo +
        `\n\n────────────────────\n` +
        `O paciente JÁ recebeu esta confirmação automaticamente:\n` +
        `────────────────────\n\n${texto}\n\n` +
        `────────────────────\n` +
        `A data acima é a que o paciente escolheu. Se a agenda não bater, quem remarca com ele é você.`;
    }

    await notificarResponsavel(`Agendamento confirmado — ${nome} (${preferencia})`, corpoFinal);
    broadcastSSE("leads_update", { phone: userId });
    console.log("[AGENDAMENTO_SOLICITADO]", nome, "|", procura, "|", preferencia, "| IA desativada para:", userId);
  }

  // ─── COMPROVANTE DE PAGAMENTO ──────────────────────────────────────────────
  // Não pausa a IA, de propósito. O cliente acabou de mandar dinheiro: sumir
  // nesse momento é o pior atendimento possível, e não é necessário. Ela sabe
  // seguir a conversa — o que ela não pode é afirmar que o dinheiro entrou.
  // A verificação é humana e acontece em paralelo, com o aviso indo pro grupo.
  if (reply.includes("[COMPROVANTE_RECEBIDO]")) {
    const linha    = reply.match(/\[COMPROVANTE_RECEBIDO\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim()   || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim()  || userId;
    const valor    = linha.match(/Valor: ([^|]+)/)?.[1]?.trim()     || "não identificado";
    const produto  = linha.match(/Produto: ([^|]+)/)?.[1]?.trim()   || "não informado";
    const dados    = linha.match(/Dados: ([^|]+)/)?.[1]?.trim()     || "";
    const foneWA   = formatarTelefoneWA(telefone);

    await upsertLead(userId, { nome, stage: "fechando" });
    await notificarResponsavel(
      `COMPROVANTE PARA CONFERIR — ${nome} (${valor})`,
      `Cliente mandou comprovante de pagamento. CONFIRA A ENTRADA NO EXTRATO antes de liberar qualquer coisa.\n\n` +
      `Cliente: ${nome}\n` +
      `Telefone: ${telefone}\n` +
      `Produto: ${produto}\n` +
      `Valor no comprovante: ${valor}\n` +
      (dados ? `Outros dados do comprovante: ${dados}\n` : "") +
      `\nAbrir conversa: https://wa.me/${foneWA}\n\n` +
      `A ${AGENTE} confirmou apenas o RECEBIMENTO do print, não o pagamento, e segue atendendo. ` +
      `Print de comprovante se edita com facilidade: só considere pago o que aparecer no extrato.`
    );
    broadcastSSE("leads_update", { phone: userId });
    console.log("[COMPROVANTE_RECEBIDO]", nome, "|", valor, "| IA segue ativa");
  }

  // ─── DÚVIDA QUE A IA NÃO RESPONDE ──────────────────────────────────────────
  // "Confirmo e te retorno" é um compromisso assumido com o cliente. Sem isso
  // aqui era promessa vazia: ninguém ficava sabendo e o retorno nunca vinha.
  //
  // Pausa a IA, como o handoff e o suporte. Se um humano precisa entrar pra
  // responder, deixar a IA seguir falando recria o problema de duas vozes na
  // mesma conversa — e nenhuma das duas sabe o que a outra respondeu ao cliente.
  // Quem assume, conduz até o fim; reativação é manual pelo dashboard.
  if (reply.includes("[CONSULTAR_TIME]")) {
    const linha    = reply.match(/\[CONSULTAR_TIME\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Cliente: ([^|]+)/)?.[1]?.trim()  || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim() || userId;
    const cidade   = linha.match(/Cidade: ([^|]+)/)?.[1]?.trim()   || "";
    const modelo   = linha.match(/Modelo: ([^|]+)/)?.[1]?.trim()   || "não informado";
    const pergunta = linha.match(/Pergunta: ([^|]+)/)?.[1]?.trim() || "não especificada";
    const foneWA   = formatarTelefoneWA(telefone);

    await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]);

    await notificarResponsavel(
      `Cliente aguardando retorno — ${nome}`,
      `A ${AGENTE} não tinha essa informação e prometeu retorno ao cliente. Assuma a conversa.\n\n` +
      `Cliente: ${nome}\n` +
      `Telefone: ${telefone}\n` +
      (cidade && !/não informad/i.test(cidade) ? `Cidade: ${cidade}\n` : "") +
      `Modelo: ${modelo}\n` +
      `O que ele perguntou: ${pergunta}\n\n` +
      `Abrir conversa: https://wa.me/${foneWA}\n\n` +
      `A ${AGENTE} foi desativada nesse chat e o cliente está esperando. Responda direto pelo WhatsApp ` +
      `ou pelo painel. Para reativar a ${AGENTE} depois, use o toggle no dashboard.`
    );
    broadcastSSE("leads_update", { phone: userId });
    console.log("[CONSULTAR_TIME]", nome, "|", modelo, "|", pergunta, "| Olivia desativada para:", userId);
  }

  // ─── LEAD QUALIFICADO (triagem concluída) ─────────────────────────────────
  // Desfecho padrão do agente de triagem: a IA perguntou o que o vendedor
  // precisava e entrega o lead pontuado. A ficha vem da extração por turno,
  // refeita aqui de forma síncrona com o turno final, e a nota vem da régua do
  // cliente (AGENT_CONFIG.qualificacao.pontuar), não do modelo: ranking tem que
  // ser explicável e dar a mesma nota para dois leads iguais.
  // Pausa a IA: quem continua é o vendedor, e a reativação é pelo painel.
  if (reply.includes("[LEAD_QUALIFICADO]")) {
    const linha  = reply.match(/\[LEAD_QUALIFICADO\](.*)/)?.[1]?.trim() || "";
    const campo  = n => {
      const v = linha.match(new RegExp(n + ": ([^|]+)"))?.[1]?.trim() || "";
      return /^(n[ãa]o (informad|perguntad)|-$)/i.test(v) ? "" : v;
    };
    const foneWA = formatarTelefoneWA(userId);

    const nomeDaTag = await nomeValidado(campo("Nome"), userId);
    await upsertLead(userId, { nome: nomeDaTag, stage: "qualificado" });
    // Entrou na fila humana agora. COALESCE pra não reiniciar o relógio se a
    // IA passar o mesmo lead duas vezes: o tempo de espera conta da primeira.
    await db.query(`UPDATE leads SET passado_em = COALESCE(passado_em, NOW()) WHERE phone = $1`, [userId]);
    await db.query(`UPDATE leads SET olivia_ativa = FALSE WHERE phone = $1`, [userId]);

    const q    = await atualizarQualificacao(userId, { forcar: true });
    const nome = nomeDaTag || q?.campos?.nome || "Cliente";
    const temp = { quente: "QUENTE", morno: "MORNO", frio: "FRIO", sem_dados: "SEM DADOS" }[q?.temperatura] || "SEM NOTA";
    const moto = q?.campos?.modelo || campo("Interesse");

    // Ficha estruturada quando a extração funcionou; a linha da tag como veio,
    // quando não. O vendedor nunca recebe aviso vazio.
    const ficha = q ? fichaQualificacao(q.campos) : linha.replace(/ \| /g, "\n");
    const obs   = campo("Observacao") || q?.campos?.observacoes || "";

    // A unidade do catálogo vai PRIMEIRO e por extenso, porque é o dado mais
    // acionável que existe na passagem: o vendedor já sabe qual moto abrir no
    // sistema e por quanto ela está anunciada, sem ter que decifrar "Broz 160".
    const leadUC = (await db.query(`SELECT unidade_catalogo FROM leads WHERE phone = $1`, [userId])
      .catch(() => ({ rows: [] }))).rows[0]?.unidade_catalogo;
    const blocoCatalogo = Array.isArray(leadUC) && leadUC.length
      ? "ESCOLHEU NO CATÁLOGO:\n" + leadUC.map(u =>
          `• ${u.modelo} — ${u.ano}${u.km ? ", " + u.km : ", km em conferência"} — anunciada a ${u.preco}`
        ).join("\n") + "\n\n"
      : "";

    await notificarResponsavel(
      `Lead ${temp}${q ? ` ${q.score}/100` : ""} — ${nome}${moto ? ` (${moto})` : ""}`,
      `A ${AGENTE} terminou a triagem. Assuma a conversa.\n\n` +
      blocoCatalogo +
      (q?.motivos?.length  ? `Por quê: ${q.motivos.join("; ")}.\n` : "") +
      (q?.faltando?.length ? `Ficou sem resposta: ${q.faltando.join(", ")}.\n` : "") +
      `\n${ficha}\n` +
      (obs ? `\nContexto: ${obs}\n` : "") +
      `\nAbrir conversa: https://wa.me/${foneWA}\n\n` +
      `A ${AGENTE} já avisou o cliente que um vendedor continua, e foi desativada nesse chat. Para religar, use o toggle no painel.`
    );
    broadcastSSE("leads_update", { phone: userId });
    console.log("[LEAD_QUALIFICADO]", nome, "|", temp, q?.score ?? "-", "| IA desativada para:", userId);
  }

  if (reply.includes("[VISITA_CANCELADA]")) {
    const linha    = reply.match(/\[VISITA_CANCELADA\](.*)/)?.[1]?.trim() || "";
    const nome     = linha.match(/Nome: ([^|]+)/)?.[1]?.trim()     || "Cliente";
    const telefone = linha.match(/Telefone: ([^|]+)/)?.[1]?.trim() || "";
    const foneWA   = formatarTelefoneWA(telefone);

    await db.query(
      `UPDATE visitas SET cancelado = TRUE WHERE user_id = $1 AND cancelado = FALSE`,
      [userId]
    );

    if (GOOGLE_CALENDAR_ENABLED) {
      await deletarEventoCalendar(nome, userId);
    }

    await notificarResponsavel(
      `Reunião cancelada - ${EMPRESA}`,
      `${nome} cancelou a reunião.\n\nTelefone: ${telefone}\nAbrir conversa: https://wa.me/${foneWA}`
    );
    console.log("[VISITA_CANCELADA]", nome, telefone);
  }

  return false;
}

// ─── GOOGLE CALENDAR ──────────────────────────────────────────────────────────
async function buscarAccessToken() {
  const res = await axios.post(
    "https://oauth2.googleapis.com/token",
    new URLSearchParams({
      client_id:     GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type:    "refresh_token",
    }).toString(),
    { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
  );
  return res.data.access_token;
}

function horaEmSP(isoStr) {
  const d    = new Date(isoStr);
  const spStr = d.toLocaleString("en-US", { timeZone: "America/Sao_Paulo" });
  return new Date(spStr).getHours();
}

function slotOcupado(hora, busyPeriods) {
  return busyPeriods.some(b => {
    const bStart = horaEmSP(b.start);
    const bEnd   = horaEmSP(b.end);
    return bStart < hora + 1 && bEnd > hora;
  });
}

async function buscarSlotsBloqueados(data, accessToken) {
  const p     = n => String(n).padStart(2, "0");
  const ano   = data.getFullYear();
  const mes   = p(data.getMonth() + 1);
  const dia   = p(data.getDate());
  const calId = GOOGLE_CALENDAR_ID || "primary";
  const res   = await axios.post(
    "https://www.googleapis.com/calendar/v3/freeBusy",
    {
      timeMin:  `${ano}-${mes}-${dia}T00:00:00-03:00`,
      timeMax:  `${ano}-${mes}-${dia}T23:59:59-03:00`,
      timeZone: "America/Sao_Paulo",
      items:    [{ id: calId }],
    },
    { headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" } }
  );
  return res.data.calendars?.[calId]?.busy || [];
}

async function buscarSlotsDisponiveis(diasAFrente = 5) {
  if (!GOOGLE_CALENDAR_ENABLED || !GOOGLE_REFRESH_TOKEN) return null;
  try {
    const accessToken = await buscarAccessToken();
    const SLOTS_DIA   = [9, 10, 11, 14, 15, 16, 17]; // horário comercial, com pausa de almoço
    const dias        = ["domingo","segunda-feira","terça-feira","quarta-feira","quinta-feira","sexta-feira","sábado"];
    const agora       = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    const resultado   = [];
    let verificados = 0, contados = 0;

    while (contados < diasAFrente && verificados < 20) {
      verificados++;
      const data = new Date(agora);
      data.setDate(data.getDate() + verificados);
      const dow = data.getDay();
      if (dow === 0 || dow === 6) continue;
      contados++;

      const busy   = await buscarSlotsBloqueados(data, accessToken);
      const livres = SLOTS_DIA.filter(h => !slotOcupado(h, busy));
      if (livres.length > 0) {
        const p   = n => String(n).padStart(2, "0");
        resultado.push({
          data:     `${dias[dow]}, ${data.getDate()}/${p(data.getMonth() + 1)}`,
          horarios: livres.map(h => h + "h"),
        });
      }
    }
    return resultado;
  } catch (err) {
    console.error("[CALENDAR] Erro ao buscar disponibilidade:", err.message);
    return null;
  }
}

async function slotEstaDisponivel(dataStr, horarioStr) {
  if (!GOOGLE_CALENDAR_ENABLED || !GOOGLE_REFRESH_TOKEN) return true;
  try {
    const accessToken = await buscarAccessToken();
    const hoje        = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    const matchData   = dataStr.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/);
    if (!matchData) return true;
    const dia  = parseInt(matchData[1]);
    const mes  = parseInt(matchData[2]) - 1;
    const ano  = matchData[3] ? parseInt(matchData[3].length === 2 ? "20" + matchData[3] : matchData[3]) : hoje.getFullYear();
    const data = new Date(ano, mes, dia);
    const matchHora = horarioStr.match(/(\d{1,2})[h:]/);
    const hora = matchHora ? parseInt(matchHora[1]) : 9;
    const busy = await buscarSlotsBloqueados(data, accessToken);
    const ocupado = slotOcupado(hora, busy);
    console.log("[CALENDAR] Slot", horarioStr, dataStr, "| ocupado:", ocupado);
    return !ocupado;
  } catch (err) {
    console.error("[CALENDAR] Erro ao verificar slot:", err.message);
    return true;
  }
}

async function deletarEventoCalendar(nome, userId) {
  if (!GOOGLE_CALENDAR_ENABLED || !GOOGLE_REFRESH_TOKEN) return;
  try {
    const accessToken = await buscarAccessToken();
    const calId       = GOOGLE_CALENDAR_ID || "primary";
    const res = await axios.get(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events`,
      {
        params: { q: nome, orderBy: "updated", maxResults: 5 },
        headers: { Authorization: "Bearer " + accessToken },
      }
    );
    for (const evento of (res.data.items || [])) {
      if (evento.summary?.includes(nome)) {
        await axios.delete(
          `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events/${evento.id}`,
          { headers: { Authorization: "Bearer " + accessToken } }
        );
        console.log("[CALENDAR] Evento deletado:", evento.summary);
      }
    }
  } catch (err) {
    console.error("[CALENDAR] Erro ao deletar evento:", err.response?.data || err.message);
  }
}

async function criarEventoCalendar(dadosVisita) {
  if (!GOOGLE_CALENDAR_ENABLED) return;
  if (!GOOGLE_REFRESH_TOKEN) {
    console.error("[GOOGLE CALENDAR] GOOGLE_REFRESH_TOKEN nao definido.");
    return;
  }

  try {
    const accessToken = await buscarAccessToken();

    const nome     = dadosVisita.match(/Nome: ([^|]+)/)?.[1]?.trim()     || "Cliente";
    const endereco = dadosVisita.match(/Endereço: ([^|]+)/)?.[1]?.trim() || "";
    const produto  = dadosVisita.match(/Produto: ([^|]+)/)?.[1]?.trim()  || "";
    const data     = dadosVisita.match(/Data: ([^|]+)/)?.[1]?.trim()     || "";
    const horario  = dadosVisita.match(/Horario: ([^|]+)/)?.[1]?.trim()  || "09:00";

    console.log("[GOOGLE CALENDAR] data extraida:", data, "| horario extraido:", horario);

    // Parsing da data: aceita "27/05", "27/05/2026", "27-05-2026", "dia 27"
    const hoje = new Date();
    let inicio = new Date();
    const matchData = data.match(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/) ||
                      data.match(/dia\s*(\d{1,2})/);
    if (matchData) {
      let dia, mes, ano;
      if (matchData[0].includes("/") || matchData[0].includes("-")) {
        dia = parseInt(matchData[1]);
        mes = parseInt(matchData[2]) - 1;
        ano = matchData[3] ? parseInt(matchData[3] < 100 ? "20" + matchData[3] : matchData[3]) : hoje.getFullYear();
      } else {
        // formato "dia 27" — usa mês atual, avança para próximo mês se já passou
        dia = parseInt(matchData[1]);
        mes = hoje.getMonth();
        ano = hoje.getFullYear();
        if (dia <= hoje.getDate()) mes += 1;
      }
      inicio = new Date(ano, mes, dia);
    } else {
      inicio.setDate(inicio.getDate() + 1);
    }

    // Parsing do horário: aceita "14h", "14:00", "14h00", "14h30", "9"
    let hora = 9, min = 0;
    const matchHora = horario.match(/(\d{1,2})[h:](\d{2})?/);
    if (matchHora) {
      hora = parseInt(matchHora[1]);
      min  = parseInt(matchHora[2] || "0");
    } else {
      const soNum = horario.match(/^\d{1,2}$/);
      if (soNum) hora = parseInt(soNum[0]);
    }
    inicio.setHours(hora, min, 0, 0);
    const fim = new Date(inicio.getTime() + 30 * 60 * 1000);

    const fmtLocal = d => {
      const p = n => String(n).padStart(2, "0");
      return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) +
             "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":00";
    };

    await axios.post(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(GOOGLE_CALENDAR_ID || "primary")}/events`,
      {
        summary:     `Reunião ${EMPRESA} - ` + nome,
        description: "Plano de interesse: " + produto + "\nDados: " + dadosVisita,
        location:    endereco,
        start: { dateTime: fmtLocal(inicio), timeZone: "America/Sao_Paulo" },
        end:   { dateTime: fmtLocal(fim),    timeZone: "America/Sao_Paulo" },
      },
      { headers: { Authorization: "Bearer " + accessToken, "Content-Type": "application/json" } }
    );

    console.log("[GOOGLE CALENDAR] Evento criado para " + nome);
  } catch (err) {
    console.error("Erro Google Calendar:", err.response?.data || err.message);
  }
}

// ─── NOTIFICACAO RESPONSAVEL ─────────────────────────────────────────────────
async function notificarResponsavel(assunto, corpo) {
  const emailConfigurado =
    NOTIFICACOES.gmail_remetente !== "PREENCHA_AQUI" &&
    NOTIFICACOES.gmail_senha_app !== "PREENCHA_AQUI" &&
    NOTIFICACOES.email_responsavel !== "PREENCHA_AQUI";

  if (emailConfigurado) {
    try {
      const transporter = nodemailer.createTransport({
        service: "gmail",
        auth: { user: NOTIFICACOES.gmail_remetente, pass: NOTIFICACOES.gmail_senha_app },
      });
      await transporter.sendMail({
        from:    `${AGENTE} ${EMPRESA} <` + NOTIFICACOES.gmail_remetente + ">",
        to:      NOTIFICACOES.email_responsavel,
        subject: assunto,
        text:    corpo,
      });
      console.log("Email enviado.");
    } catch (err) {
      console.error("Erro email:", err.message);
    }
  } else {
    console.log("[NOTIFICACAO - EMAIL NAO CONFIGURADO] " + assunto + "\n" + corpo);
  }

  const whatsappConfigurado = NOTIFICACOES.whatsapp_responsavel !== "PREENCHA_AQUI";

  if (whatsappConfigurado) {
    try {
      await sendZAPIMessage(NOTIFICACOES.whatsapp_responsavel, assunto + "\n\n" + corpo);
      console.log("WhatsApp responsavel enviado.");
    } catch (err) {
      console.error("Erro WhatsApp responsavel:", err.message);
    }
  } else {
    console.log("[NOTIFICACAO - WHATSAPP NAO CONFIGURADO] " + assunto);
  }

  // Grupo da empresa, quando configurado. Vai além do responsável porque tem
  // aviso que a equipe inteira precisa ver na hora, como comprovante de
  // pagamento chegando.
  if (NOTIFICACOES.grupo_empresa) {
    try {
      await sendZAPIMessage(NOTIFICACOES.grupo_empresa, assunto + "\n\n" + corpo);
      console.log("Notificacao enviada ao grupo da empresa.");
    } catch (err) {
      console.error("Erro ao notificar grupo:", err.response?.data || err.message);
    }
  }
}

// ─── API: CONTROLE DA OLIVIA POR CHAT ────────────────────────────────────────
app.get("/api/stream", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no"); // desativa buffering no nginx/Railway
  res.flushHeaders();
  sseClients.add(res);
  res.write("data: {\"type\":\"connected\"}\n\n");
  const ping = setInterval(() => { try { res.write(": ping\n\n"); } catch {} }, 25000);
  req.on("close", () => { sseClients.delete(res); clearInterval(ping); });
});

app.post("/api/leads/:phone/toggle-olivia", async (req, res) => {
  try {
    const phone = req.params.phone;
    const { ativa, mensagem } = req.body;
    if (typeof ativa !== "boolean") return res.status(400).json({ error: "ativa deve ser boolean" });
    await db.query(
      `INSERT INTO leads (phone, olivia_ativa) VALUES ($1, $2)
       ON CONFLICT (phone) DO UPDATE SET olivia_ativa = $2`,
      [phone, ativa]
    );
    console.log("[OLIVIA] Toggle:", phone, "→", ativa);

    if (ativa && mensagem?.trim()) {
      const texto = mensagem.trim();
      await sendZAPIMessage(phone, texto);
      await addToHistory(phone, "assistant", texto);
      console.log("[OLIVIA] Mensagem de reativação enviada para:", phone);
    }

    broadcastSSE("leads_update", { phone, olivia_ativa: ativa });
    res.json({ ok: true, phone, olivia_ativa: ativa });
  } catch (err) {
    console.error("[TOGGLE] Erro:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/leads/iniciar", async (req, res) => {
  try {
    const { phone, nome, empresa, produto } = req.body;
    if (!phone?.trim()) return res.status(400).json({ error: "phone obrigatorio" });

    const phoneClean = phone.trim().replace(/\D/g, "");
    if (phoneClean.length < 10) return res.status(400).json({ error: "phone invalido" });

    const nomeClean    = nome?.trim()    || null;
    const empresaClean = empresa?.trim() || null;
    const produtoClean = produto?.trim() || null;

    await db.query(
      `INSERT INTO leads (phone, nome, empresa, olivia_ativa, stage, last_interaction_at, total_interactions)
       VALUES ($1, $2, $3, true, 'novo', NOW(), 0)
       ON CONFLICT (phone) DO UPDATE SET
         nome    = COALESCE($2, leads.nome),
         empresa = COALESCE($3, leads.empresa),
         last_interaction_at = NOW()`,
      [phoneClean, nomeClean, empresaClean]
    );

    if (produtoClean) {
      await db.query(
        `UPDATE leads SET profile = COALESCE(profile, '{}'::jsonb) || $2 WHERE phone = $1`,
        [phoneClean, JSON.stringify({ produto_interesse: produtoClean })]
      );
    }

    // Gera mensagem de abertura via Olivia
    const leadCtx = { nome: nomeClean, empresa: empresaClean };
    const msgs = [{
      role: "user",
      content: `[FORMULÁRIO] Este cliente demonstrou interesse em: ${produtoClean || "nossos serviços"}. Inicie a conversa com uma mensagem de boas-vindas personalizada.`,
    }];

    let mensagemAbertura = null;
    try {
      const response = await chamarClaude({
        model:      "claude-sonnet-4-6",
        max_tokens: 300,
        system:     promptEmBlocos(AGENT_CONFIG.instructions, { lead: leadCtx }),
        messages:   msgs,
      });
      mensagemAbertura = response.data.content?.[0]?.text?.trim() || null;
    } catch (err) {
      console.error("[INICIAR] Falha ao gerar mensagem:", err.message);
    }

    if (!mensagemAbertura) {
      const nomeTxt   = nomeClean  ? `, ${nomeClean}`   : "";
      const prodTxt   = produtoClean ? ` em ${produtoClean}` : " em marketing digital com IA";
      mensagemAbertura = `Olá${nomeTxt}! Sou a ${AGENTE} da ${EMPRESA}. Vi que você tem interesse${prodTxt}. Como posso te ajudar?`;
    }

    const mensagemLimpa = mensagemAbertura
      .replace(/\[LEAD_CAPTURADO\].*/g, "")
      .replace(/\[VISITA_SOLICITADA\].*/g, "")
      .replace(/\[PRECISA_SUPORTE\].*/g, "")
      .replace(/\[TRANSFERIR_ATENDENTE\].*/g, "")
      .replace(/\[CONSULTAR_TIME\].*/g, "")
      .replace(/\[COMPROVANTE_RECEBIDO\].*/g, "")
      .replace(/\[AGENDAMENTO_SOLICITADO\].*/g, "")
      .replace(/\[VENDA_FECHADA\].*/g, "")
      .replace(/\[LEAD_QUALIFICADO\].*/g, "")
      .trim();

    await sendZAPIMessage(phoneClean, mensagemLimpa);
    await addToHistory(phoneClean, "assistant", mensagemLimpa);
    broadcastSSE("leads_update", { phone: phoneClean });

    console.log("[INICIAR] Lead criado e mensagem enviada para:", phoneClean);
    res.json({ ok: true, phone: phoneClean, mensagem: mensagemLimpa });
  } catch (err) {
    console.error("[INICIAR] Erro:", err.response?.data || err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/leads", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT l.phone, l.nome, l.empresa, l.stage, l.olivia_ativa,
              l.last_interaction_at, l.total_interactions,
              -- origem do lead: o anúncio que a pessoa clicou, quando veio de
              -- click-to-WhatsApp. Estava sendo gravado e nunca exposto, então
              -- não havia como medir quanto do movimento vem de tráfego pago.
              LEFT(l.anuncio_origem, 160) AS anuncio_origem,
              l.anuncio_id, l.anuncio_ctwa_clid, l.anuncio_url, l.anuncio_fonte,
              l.profile, l.last_summary,
              l.qualificacao, l.score, l.temperatura, l.qualificacao_updated_at, l.created_at,
              l.passado_em, l.assumido_por, l.assumido_em, l.contato_conhecido,
              m.content AS ultima_mensagem, m.role AS ultima_role
       FROM leads l
       LEFT JOIN LATERAL (
         SELECT content, role FROM mensagens WHERE user_id = l.phone ORDER BY created_at DESC LIMIT 1
       ) m ON TRUE
       WHERE ($2 = TRUE OR l.contato_conhecido IS NOT TRUE)
       ORDER BY l.last_interaction_at DESC NULLS LAST LIMIT $1`,
      [
        Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 1000),
        // Conversa de quem a loja já atendia não entra na fila: ela continua
        // gravada e acessível com ?incluirConhecidos=1, mas o painel existe
        // para mostrar lead, não o WhatsApp inteiro da loja.
        req.query.incluirConhecidos === "1",
      ]
    );

    // Coluna do kanban calculada AQUI, numa query só. A tela fazia um fetch de
    // /msgs por lead não classificado para procurar a tag no histórico: com 100
    // leads eram 100 requisições trazendo até 150 mensagens cada, ~15 mil
    // mensagens para pintar quatro colunas. A 1.000 leads por mês isso deixa o
    // painel inutilizável no primeiro carregamento.
    const kb = AGENT_CONFIG.kanban || KANBAN_PADRAO;
    const tags = Object.keys(kb.tags || {}).filter(t => /^[A-Z_]+$/.test(t));
    if (result.rows.length && tags.length) {
      const phones = result.rows.map(r => r.phone);
      const sel = tags.map((t, i) => `bool_or(content LIKE '%[${t}]%') AS t${i}`).join(", ");
      const agg = await db.query(
        `SELECT user_id,
                min(created_at) FILTER (WHERE role = 'assistant') AS t_ia,
                max(created_at) FILTER (WHERE role = 'user')      AS t_user,
                ${sel}
         FROM mensagens WHERE user_id = ANY($1) GROUP BY user_id`,
        [phones]
      );
      const porFone = {};
      for (const a of agg.rows) porFone[a.user_id] = a;
      const peso = k => kb.colunas.findIndex(c => c.key === k);
      for (const l of result.rows) {
        // Assumido vence tudo: a coluna precisa significar "tem gente
        // cuidando", e tag de passagem não garante que alguém pegou.
        // Assumido por clique no painel OU por alguém ter respondido no
        // WhatsApp: para quem olha a tela, as duas coisas significam o mesmo.
        if ((l.assumido_por || l.assumido_em) && kb.colunaAssumido) { l.coluna = kb.colunaAssumido; continue; }
        const a = porFone[l.phone];
        if (!a) { l.coluna = "novo"; continue; }
        // Tag manda, e a coluna mais à direita vence: quem foi qualificado e
        // depois abriu reclamação está na reclamação, não preso com o vendedor.
        let col = null;
        tags.forEach((t, i) => {
          if (!a["t" + i]) return;
          const c = kb.tags[t];
          if (col === null || peso(c) > peso(col)) col = c;
        });
        if (col) { l.coluna = col; continue; }
        // Passado sem tag: é a promessa de retorno. Tem gente esperando, então
        // a coluna é a mesma de quem foi passado por tag. Sem isto o lead caía
        // em "Em atendimento", que MENTE — diz que a IA ainda está trabalhando
        // quando ela já prometeu e saiu de cena. Era o lead invisível: não
        // estava na caixa de entrada do time e não estava com vendedor nenhum.
        if (l.passado_em && kb.colunaPassado) { l.coluna = kb.colunaPassado; continue; }
        // Sem tag: se o cliente voltou a falar depois da primeira resposta da
        // IA, a conversa está acontecendo. Se não, ele só chegou.
        l.coluna = (a.t_ia && a.t_user && new Date(a.t_user) > new Date(a.t_ia))
          ? "em_atendimento" : "novo";
      }
    }

    // Pendência e grupo de follow-up decididos AQUI, pela régua do config, não
    // na tela. É o mesmo motivo da nota: duas telas lendo os mesmos campos
    // acabariam com duas réguas divergentes, e o vendedor não saberia qual
    // acreditar. Só roda quando o cliente declara qualificação (hoje, Protásio).
    const q = AGENT_CONFIG.qualificacao;
    if (q?.pendencia) {
      for (const l of result.rows) {
        const campos = l.qualificacao?.campos || {};
        try {
          l.pendencia = q.pendencia(campos, l);
        } catch (err) {
          console.error("[PENDENCIA] erro em", l.phone, err.message);
          l.pendencia = { balde: "sem_dados", urgencia: 99, titulo: "Sem triagem", acoes: [] };
        }
        // Elegibilidade e grupo também saem da régua do config, não da tela.
        l.followup_elegivel = q.followupElegivel
          ? (() => { try { return !!q.followupElegivel(campos, l, l.pendencia); } catch { return false; } })()
          : l.pendencia.balde === "followup";
        const g = (q.followup || []).find(f => { try { return f.quando(campos, l); } catch { return false; } });
        l.followup_grupo = g?.key || "sumiu";
      }
    }
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/leads/:phone/msgs", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT role, content, created_at FROM mensagens WHERE user_id = $1 ORDER BY created_at DESC LIMIT 150`,
      [req.params.phone]
    );
    res.json(result.rows.reverse());
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/leads/:phone/send", async (req, res) => {
  try {
    const phone = req.params.phone;
    const { text } = req.body;
    if (!text?.trim()) return res.status(400).json({ error: "text obrigatorio" });
    await sendZAPIMessage(phone, text.trim());
    const registroHistorico = "[RELAY:MENSAGEM] " + text.trim();
    await addToHistory(phone, "assistant", registroHistorico);
    console.log("[DASHBOARD] Mensagem manual enviada para:", phone);
    res.json({ ok: true });
  } catch (err) {
    console.error("[DASHBOARD] Erro ao enviar:", err.response?.data || err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/leads/:phone/send-image", async (req, res) => {
  try {
    const phone = req.params.phone;
    const { imageUrl, imageBase64, mimeType, caption } = req.body;

    if (!imageUrl && !imageBase64)
      return res.status(400).json({ error: "imageUrl ou imageBase64 obrigatorio" });

    let payload;
    if (imageBase64) {
      const mime = mimeType || "image/jpeg";
      const ext  = mime.split("/")[1] || "jpg";
      payload = {
        number:    destinoWpp(phone),
        mediatype: "image",
        mimetype:  mime,
        fileName:  "imagem." + ext,
        media:     imageBase64,
        caption:   caption || "",
      };
    } else {
      payload = {
        number:    destinoWpp(phone),
        mediatype: "image",
        media:     imageUrl.trim(),
        caption:   caption || "",
      };
    }

    await axios.post(
      `${EVOLUTION_URL}/message/sendMedia/${EVOLUTION_INSTANCE}`,
      payload,
      { headers: EVOLUTION_HEADERS() }
    );

    const registroHistorico = "[RELAY:ARTE] A equipe enviou uma imagem." +
      (caption ? " " + caption : "") +
      (imageUrl ? " | url: " + imageUrl.trim() : "");
    await addToHistory(phone, "assistant", registroHistorico);
    console.log("[DASHBOARD] Imagem enviada para:", phone);
    res.json({ ok: true });
  } catch (err) {
    console.error("[DASHBOARD] Erro ao enviar imagem:", err.response?.data || err.message);
    res.status(500).json({ error: err.message });
  }
});

app.get("/dashboard", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "dashboard.html"));
});

// Fila de leads ranqueada: a tela do vendedor. Só tem conteúdo quando o cliente
// declara AGENT_CONFIG.qualificacao; sem isso a página avisa e aponta pro painel.
app.get("/fila", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "fila.html"));
});

// Painel de leitura. Existe separado das três telas operacionais porque o
// objetivo é oposto: elas escondem, agrupam e paginam pra alguém AGIR; esta
// não esconde nada, pra alguém ENTENDER. Serve pra ler conversa e diagnosticar.
// Assumir e devolver lead. Não é autenticação — é COORDENAÇÃO: com um número
// de WhatsApp só, o sistema não tem como saber se quem digitou foi a Dani ou o
// Beto, então quem assume se identifica por escolha na tela. O objetivo é os
// dois não caírem no mesmo lead e nenhum lead ficar sem dono, não auditar.
app.post("/api/leads/:phone/assumir", async (req, res) => {
  try {
    const phone = sanitizePhone(req.params.phone);
    const quem  = String(req.body?.quem || "").trim().slice(0, 40);
    if (!quem) return res.status(400).json({ error: "informe quem está assumindo" });

    // Não deixa roubar lead de quem já pegou, a menos que mande `forcar`.
    // Dois vendedores clicando ao mesmo tempo: o primeiro fica, o segundo
    // recebe 409 e a tela mostra quem pegou — em vez de sobrescrever calado.
    const r = await db.query(
      `UPDATE leads SET assumido_por = $2, assumido_em = NOW(), olivia_ativa = FALSE
       WHERE phone = $1 AND (assumido_por IS NULL OR assumido_por = $2 OR $3 = TRUE)
       RETURNING assumido_por, assumido_em`,
      [phone, quem, req.body?.forcar === true]
    );
    if (!r.rowCount) {
      const atual = await db.query(`SELECT assumido_por FROM leads WHERE phone = $1`, [phone]);
      return res.status(409).json({ error: "já assumido", por: atual.rows[0]?.assumido_por || null });
    }
    broadcastSSE("leads_update", { phone });
    console.log("[ASSUMIR]", phone, "->", quem);
    res.json({ ok: true, assumido_por: r.rows[0].assumido_por, assumido_em: r.rows[0].assumido_em });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/leads/:phone/devolver", async (req, res) => {
  try {
    const phone = sanitizePhone(req.params.phone);
    // Zera passado_em junto: o lead devolvido entra na fila de novo, e o relógio
    // dele recomeça agora — contar desde a primeira passagem mostraria "3 dias
    // esperando" num lead que acabou de voltar.
    await db.query(
      `UPDATE leads SET assumido_por = NULL, assumido_em = NULL,
              passado_em = NOW(), escalado_em = NULL WHERE phone = $1`, [phone]);
    broadcastSSE("leads_update", { phone });
    console.log("[DEVOLVER]", phone);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/tudo", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "admin.html"));
});

// Aba de follow-up: quem não é agora, agrupado pelo motivo de voltar a falar.
// Só tem conteúdo em agente com qualificação (hoje, Protásio).
app.get("/followup", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "followup.html"));
});

// Rótulos e valores legíveis da régua do cliente, pra fila e pro playground
// renderizarem a ficha sem conhecer o negócio.
app.get("/api/qualificacao", (req, res) => {
  const q = AGENT_CONFIG.qualificacao;
  if (!q) return res.json({ ativa: false });
  res.json({
    ativa:   true,
    campos:  Object.keys(q.campos).map(k => ({ chave: k, rotulo: q.rotulos?.[k] || k })),
    valores: q.valores || {},
    // Rótulos e ordem dos grupos da fila e do follow-up. As funções de decisão
    // (`pendencia`, `followup[].quando`) rodam no servidor e não vêm aqui: a
    // tela recebe o grupo já decidido em cada lead, para não existirem duas
    // réguas, uma no config e outra no JavaScript.
    vendedores:   AGENT_CONFIG.vendedores || [],
    esperaMaxima: AGENT_CONFIG.esperaMaxima || null,
    baldes:   (q.baldes || []).map(b => ({ ...b })),
    followup: (q.followup || []).map(({ quando, ...r }) => r),
  });
});

// ─── ADMIN: LEADS FICTÍCIOS PARA VER A TELA COM DADO ─────────────────────────
// O banco de cada cliente é interno no Railway, então não dá pra semear de
// fora. Este endpoint cria um lead por balde da fila e por grupo de follow-up,
// com conversa, ficha e nota, só para conferir o layout antes de ter volume
// real. Telefone começa com 55999 e o nome com [T], então dá pra ver de longe
// o que é fictício — e DELETE remove tudo de uma vez.
const SEED_PREFIXO = "55999";
app.post("/admin/seed-ficticio", async (req, res) => {
  if (!AGENT_CONFIG.qualificacao) return res.status(400).json({ error: "só faz sentido em agente com qualificação" });
  const PERFIS = [
    { n: "[T] Marcos Vieira", d: 0, st: "suporte", sc: 62, t: "morno",
      c: { nome: "Marcos", cidade: "Torres", modelo: "CB 300 2019", pagamento: "a_vista", tem_troca: "nao", cnh: "sim", observacoes: "Comprou em setembro, reclama de ruido no motor e diz que levou duas vezes na oficina." },
      msgs: [["user", "comprei uma moto com vocês em setembro e ela tá com um ruído no motor"], ["assistant", "Sinto muito por isso. Vou te direcionar pro pós-venda agora.\n[PRECISA_SUPORTE] Cliente: Marcos | Assunto: ruído no motor, moto comprada em setembro"]] },
    { n: "[T] Rafael Souza", d: 0, st: "qualificado", sc: 88, t: "quente",
      c: { nome: "Rafael", cidade: "Osório", modelo: "XRE 300", pagamento: "financiamento", tem_troca: "sim", moto_troca: "Titan 160 2020, 18 mil km", entrada: "sim", valor_entrada: "a moto da troca", cnh: "sim", cpf: "livre", renda: "comprovavel", prestacao: "700 reais", ano_moto: "2021", idade: "32", observacoes: "Documento da Titan em dia, IPVA pago. Quer fechar essa semana." },
      msgs: [["user", "queria uma XRE 300, tenho uma Titan 160 2020 pra dar de entrada"], ["assistant", "Dá sim. Mais ou menos quantos quilômetros tem a Titan?"], ["user", "uns 18 mil, tá bem conservada e com documento em dia"], ["assistant", "Anotado. Vou passar teu caso pro vendedor agora.\n[LEAD_QUALIFICADO] Nome: Rafael | Cidade: Osório | Interesse: XRE 300"]] },
    { n: "[T] Carlos Pereira", d: 0, st: "qualificado", sc: 76, t: "quente",
      c: { nome: "Carlos", cidade: "Capão da Canoa", modelo: "Fazer 250", pagamento: "financiamento", tem_troca: "nao", entrada: "sim", valor_entrada: "8 mil", cnh: "sim", cpf: "livre", renda: "comprovavel", prestacao: "600 reais", idade: "28" },
      msgs: [["user", "quero uma fazer 250, tenho 8 mil de entrada e cpf limpo"], ["assistant", "Vou passar teu caso pro vendedor agora.\n[LEAD_QUALIFICADO] Nome: Carlos | Interesse: Fazer 250"]] },
    { n: "[T] Juliana Matos", d: 1, st: "qualificado", sc: 71, t: "quente",
      c: { nome: "Juliana", cidade: "Torres", modelo: "Biz 125", pagamento: "a_vista", tem_troca: "sim", moto_troca: "Pop 110 2017, 31 mil km", cnh: "sim" },
      msgs: [["user", "tenho uma Pop 110 2017 e quero trocar numa Biz, pago a diferença à vista"], ["assistant", "A avaliação da Pop é aqui na loja. Vou passar pro vendedor.\n[LEAD_QUALIFICADO] Nome: Juliana | Interesse: Biz 125"]] },
    { n: "[T] Diego Ramos", d: 0, st: "qualificado", sc: 93, t: "quente",
      c: { nome: "Diego", cidade: "Tramandaí", modelo: "Biz 125", pagamento: "a_vista", tem_troca: "nao", cnh: "sim", observacoes: "Paga em dinheiro, quer fechar hoje." },
      msgs: [["user", "tem biz 125? pago à vista em dinheiro, quero fechar hoje"], ["assistant", "Valor e condição quem negocia é o vendedor. Vou passar agora.\n[LEAD_QUALIFICADO] Nome: Diego | Interesse: Biz 125"]] },
    { n: "[T] Paulo Henrique", d: 2, st: "qualificado", sc: 48, t: "morno",
      c: { nome: "Paulo", cidade: "Torres", modelo: "uma 160 pra trabalhar", pagamento: "indefinido", tem_troca: "nao", cnh: "sim" },
      msgs: [["user", "queria uma 160 pra trabalhar mas não sei ainda como vou pagar"], ["assistant", "Sem problema. Vou passar pro vendedor te ajudar a montar.\n[LEAD_QUALIFICADO] Nome: Paulo | Interesse: 160 para trabalho"]] },
    { n: "[T] Bruna Teixeira", d: 3, st: "qualificando", sc: 34, t: "frio",
      c: { nome: "Bruna", cidade: "Arroio do Sal", modelo: "primeira moto, até 12 mil", pagamento: "financiamento", cnh: "tirando", entrada: "nao", observacoes: "Faz a prova da CNH no mês que vem." },
      msgs: [["user", "vou tirar a cnh mês que vem, queria já ver uma moto até 12 mil"], ["assistant", "Boa! Tu pensa em pagar à vista ou financiar?"], ["user", "financiar, não tenho entrada ainda"]] },
    { n: "[T] Sandro Luiz", d: 9, st: "qualificando", sc: 18, t: "frio",
      c: { nome: "Sandro", cidade: "Torres", modelo: "qualquer uma até 10 mil", pagamento: "financiamento", cpf: "restrito", cnh: "sim", entrada: "nao" },
      msgs: [["user", "vcs financiam pra negativado?"], ["assistant", "Tem caminho sim. Qual moto tu tá de olho?"], ["user", "ainda tô só pesquisando, vou ver se limpo o nome primeiro"]] },
    { n: "[T] Elaine Cardoso", d: 14, st: "qualificando", sc: 22, t: "frio",
      c: { nome: "Elaine", cidade: "Capivari do Sul", modelo: "uma scooter", pagamento: "financiamento", entrada: "nao", cnh: "sim", renda: "sem_comprovante" },
      msgs: [["user", "queria uma scooter mas não tenho nada de entrada agora"], ["assistant", "Tranquilo, dá pra tentar. Tu consegue comprovar renda?"], ["user", "trabalho por conta, recebo em dinheiro"]] },
    { n: "[T] Gustavo Reis", d: 21, st: "qualificando", sc: 27, t: "frio",
      c: { nome: "Gustavo", cidade: "Três Cachoeiras", modelo: "uma trail usada", pagamento: "financiamento", cnh: "sim", entrada: "sim", valor_entrada: "3 mil" },
      msgs: [["user", "to pensando em comprar ano que vem, uma trail usada"], ["assistant", "Boa. Quando chegar mais perto é só chamar aqui."]] },
    { n: "[T] Tiago Nunes", d: 11, st: "qualificando", sc: 41, t: "morno",
      c: { nome: "Tiago", cidade: "Osório", modelo: "Fazer 250", pagamento: "financiamento", cnh: "sim" },
      msgs: [["user", "tem fazer 250 aí?"], ["assistant", "Quem confirma estoque é o vendedor. Tu pensa em financiar?"], ["user", "sim, financiar"]] },
    { n: "[T] Vanessa Lima", d: 16, st: null, sc: null, t: null,
      c: {},
      msgs: [["user", "oi"], ["assistant", "Oi! Sou a Dani, da Protásio Motos. Como posso te chamar?"]] },
    { n: "[T] Ana Beatriz", d: 1, st: "qualificando", sc: 45, t: "morno",
      c: { nome: "Ana", cidade: "Torres", modelo: "CG 160", pagamento: "financiamento", cnh: "sim", entrada: "sim", valor_entrada: "4 mil" },
      msgs: [["user", "queria uma CG 160, tenho 4 mil de entrada"], ["assistant", "Boa. O teu CPF está livre pra consulta?"]] },
  ];
  try {
    let n = 0;
    for (let i = 0; i < PERFIS.length; i++) {
      const p = PERFIS[i];
      const phone = SEED_PREFIXO + String(100000 + i);
      const quando = new Date(Date.now() - p.d * 86400000 - i * 3600000);
      const reg = p.sc === null ? null : { campos: p.c, motivos: AGENT_CONFIG.qualificacao.pontuar(p.c).motivos, faltando: AGENT_CONFIG.qualificacao.pontuar(p.c).faltando };
      await db.query(
        `INSERT INTO leads (phone, nome, stage, olivia_ativa, total_interactions,
                            last_interaction_at, created_at, qualificacao, score, temperatura,
                            qualificacao_updated_at, last_summary)
         VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$6,$10)
         ON CONFLICT (phone) DO UPDATE SET nome=$2, stage=$3, olivia_ativa=$4,
           total_interactions=$5, last_interaction_at=$6, qualificacao=$7, score=$8,
           temperatura=$9, qualificacao_updated_at=$6, last_summary=$10`,
        [phone, p.n, p.st, p.st === null, p.msgs.length, quando,
         reg ? JSON.stringify(reg) : null, p.sc, p.t,
         p.c.observacoes || (p.c.modelo ? `Procura ${p.c.modelo}.` : "Conversa inicial, sem dados ainda.")]
      );
      await db.query(`DELETE FROM mensagens WHERE user_id = $1`, [phone]);
      for (let j = 0; j < p.msgs.length; j++) {
        await db.query(`INSERT INTO mensagens (user_id, role, content, created_at) VALUES ($1,$2,$3,$4)`,
          [phone, p.msgs[j][0], p.msgs[j][1], new Date(quando.getTime() + j * 60000)]);
      }
      n++;
    }
    broadcastSSE("leads_update", {});
    res.json({ ok: true, criados: n, aviso: `Nome começa com [T] e telefone com ${SEED_PREFIXO}. Remova com DELETE /admin/seed-ficticio` });
  } catch (err) {
    console.error("[SEED] erro:", err.message);
    res.status(500).json({ error: err.message });
  }
});

app.delete("/admin/seed-ficticio", async (req, res) => {
  try {
    const m = await db.query(`DELETE FROM mensagens WHERE user_id LIKE $1`, [SEED_PREFIXO + "%"]);
    const l = await db.query(`DELETE FROM leads WHERE phone LIKE $1`, [SEED_PREFIXO + "%"]);
    broadcastSSE("leads_update", {});
    res.json({ ok: true, leads_removidos: l.rowCount, mensagens_removidas: m.rowCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── ADMIN: INDEXAR BASE DE CONHECIMENTO ─────────────────────────────────────
app.post("/admin/knowledge", async (req, res) => {
  const { content, context, source_type = "faq", client_id = CLIENT_ID, metadata } = req.body;
  if (!content) return res.status(400).json({ error: "content obrigatorio" });
  if (!VOYAGE_API_KEY) return res.status(503).json({ error: "VOYAGE_API_KEY nao configurado" });
  try {
    // O vetor precisa casar com a LINGUAGEM DO LEAD, não com o texto da instrução.
    // "context" é escrito para soar como a fala real do cliente ("cliente acha caro");
    // "content" costuma ser a instrução pra IA ("não negocie o valor..."), que embeda
    // mal contra mensagens de cliente. Prioriza context na hora de gerar o vetor.
    const textoParaEmbedding = context ? `${context}. ${content}` : content;
    const embedding = await gerarEmbedding(textoParaEmbedding);
    const embStr    = "[" + embedding.join(",") + "]";
    // metadata.termos escopa a entrada a um produto: ela só será recuperada se a
    // conversa mencionar aquele produto (ver filtrarPorEscopo).
    await db.query(
      `INSERT INTO knowledge_base (client_id, source_type, content, context, embedding, metadata)
       VALUES ($1, $2, $3, $4, $5::vector, COALESCE($6::jsonb, '{}'::jsonb))`,
      [client_id, source_type, content, context || null, embStr, metadata ? JSON.stringify(metadata) : null]
    );
    console.log("[KNOWLEDGE] Indexado:", client_id, "|", source_type, "|", content.substring(0, 60));
    res.json({ ok: true, client_id, source_type, escopo: metadata?.escopo || null, preview: content.substring(0, 80) });
  } catch (err) {
    console.error("[KNOWLEDGE] Erro:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Apaga entradas de um client_id, opcionalmente só de um source_type. Existe
// porque o POST acima é INSERT puro, sem chave natural pra fazer upsert: rodar
// um script de seed duas vezes duplicava tudo silenciosamente, e conhecimento
// duplicado ocupa as vagas do topK com cópias da mesma coisa, empurrando para
// fora resultado que era relevante. Com isso o seed passa a limpar antes de
// escrever, e roda quantas vezes for preciso sem estragar a base.
app.delete("/admin/knowledge", async (req, res) => {
  const clientId   = req.query.clientId || req.query.client_id;
  const sourceType = req.query.sourceType || req.query.source_type;
  if (!clientId) return res.status(400).json({ error: "clientId obrigatorio (evita apagar a base de outro cliente por engano)" });
  try {
    const r = sourceType
      ? await db.query(`DELETE FROM knowledge_base WHERE client_id = $1 AND source_type = $2`, [clientId, sourceType])
      : await db.query(`DELETE FROM knowledge_base WHERE client_id = $1`, [clientId]);
    console.log("[KNOWLEDGE] Removidas", r.rowCount, "entradas de", clientId, sourceType ? "| tipo " + sourceType : "| TODOS os tipos");
    res.json({ ok: true, removidas: r.rowCount, client_id: clientId, source_type: sourceType || "(todos)" });
  } catch (err) {
    console.error("[KNOWLEDGE] Erro ao remover:", err.message);
    res.status(500).json({ error: err.message });
  }
});

// Preenche a atribuição de anúncio em leads antigos, a partir do que está
// guardado no banco do Evolution. Existe porque a captura só começou em 08/09 e,
// pior, perdia o clique quando ele vinha numa mensagem sem corpo de texto — o
// que era a maioria. Os identificadores nunca deixaram de chegar: estavam em
// contextInfo.externalAdReply e eram descartados.
//
// Preenche SÓ campo vazio (COALESCE + guarda no WHERE), então rodar duas vezes
// não sobrescreve nada e nunca atropela dado capturado ao vivo.
app.post("/admin/anuncios/retroativo", async (req, res) => {
  const registros = req.body?.registros;
  if (!Array.isArray(registros) || !registros.length) {
    return res.status(400).json({ error: "envie { registros: [{ phone, id, clid, url, texto, fonte }] }" });
  }
  let atualizados = 0, semLead = 0, erros = 0;
  for (const r of registros) {
    const phone = sanitizePhone(r.phone);
    if (!phone) { semLead++; continue; }
    try {
      const q = await db.query(
        `UPDATE leads
            SET anuncio_origem    = COALESCE(anuncio_origem, $2),
                anuncio_id        = COALESCE(anuncio_id, $3),
                anuncio_ctwa_clid = COALESCE(anuncio_ctwa_clid, $4),
                anuncio_url       = COALESCE(anuncio_url, $5),
                anuncio_fonte     = COALESCE(anuncio_fonte, $6)
          WHERE phone = $1
            AND (anuncio_id IS NULL OR anuncio_origem IS NULL)`,
        [phone, r.texto || null, r.id || null, r.clid || null, r.url || null, r.fonte || null]
      );
      if (q.rowCount) atualizados++; else semLead++;
    } catch (err) { erros++; console.error("[RETROATIVO] erro em", phone, err.message); }
  }
  console.log("[RETROATIVO] recebidos:", registros.length, "| atualizados:", atualizados, "| sem lead ou já preenchido:", semLead, "| erros:", erros);
  res.json({ recebidos: registros.length, atualizados, sem_lead_ou_ja_preenchido: semLead, erros });
});

// ─── ADMIN: DIAGNÓSTICO DO RAG ───────────────────────────────────────────────
// Roda exatamente a mesma busca que a Olivia usa em tempo real, pra auditar
// o que seria recuperado para uma mensagem qualquer — sem precisar simular
// uma conversa inteira no WhatsApp. Útil pra checar cobertura e detectar
// buracos no conhecimento (query sem nenhum resultado acima do threshold).
// Força o resumo de um lead agora, sem esperar o gatilho de interações nem
// mandar mensagem pra pessoa. Serve pra conferir a mesclagem do perfil depois de
// mexer no extrator, e pra atualizar um lead na mão antes de um atendente
// assumir a conversa.
app.post("/admin/leads/:phone/resumir", async (req, res) => {
  const phone = sanitizePhone(req.params.phone);
  try {
    const antes = await db.query(`SELECT profile FROM leads WHERE phone = $1`, [phone]);
    if (!antes.rows[0]) return res.status(404).json({ error: "lead não encontrado" });

    await atualizarPerfilLead(phone);

    const depois = await db.query(`SELECT profile, last_summary FROM leads WHERE phone = $1`, [phone]);
    res.json({
      phone,
      antes:  antes.rows[0].profile,
      depois: depois.rows[0].profile,
      resumo: depois.rows[0].last_summary,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ─── CONTATOS CONHECIDOS ─────────────────────────────────────────────────────
// Tira um retrato de quem já conversava com este número antes da IA entrar.
// Roda uma vez, na instalação. Quem estiver nessa lista não é atendido pela IA:
// é gente que já tem relação com o dono e que ele mesmo atende.
//
// Só vale se o cliente ligar ignorarContatosConhecidos no config — ligar isso
// num número que já operava com IA faria ela parar de responder aos leads que
// ela mesma vinha atendendo.
app.post("/admin/contatos/retrato", async (req, res) => {
  if (!EVOLUTION_URL || !EVOLUTION_API_KEY) {
    return res.status(503).json({ error: "Evolution não configurado" });
  }
  try {
    const r = await axios.post(
      `${EVOLUTION_URL}/chat/findChats/${EVOLUTION_INSTANCE}`,
      {},
      { headers: EVOLUTION_HEADERS(), timeout: 60000 }
    );
    const chats = Array.isArray(r.data) ? r.data : (r.data?.chats || []);

    // findChats devolve @lid na maioria dos casos desde a migração de
    // identificador do WhatsApp (27 de 29 na Sorrix), e LID não é telefone. O
    // telefone real vem de três lugares, em ordem de confiança:
    //   1. findContacts, que ainda devolve @s.whatsapp.net com pushName
    //   2. remoteJidAlt da última mensagem do chat, quando existe
    //   3. o próprio remoteJid, quando já é @s.whatsapp.net
    // Gravar LID aqui é pior que não gravar nada: a lista fica cheia e não
    // casa com ninguém, e a IA atende todo mundo achando que está protegida.
    const rc = await axios.post(
      `${EVOLUTION_URL}/chat/findContacts/${EVOLUTION_INSTANCE}`,
      {},
      { headers: EVOLUTION_HEADERS(), timeout: 60000 }
    ).catch(err => {
      console.error("[CONTATOS] findContacts falhou:", err.response?.data || err.message);
      return { data: [] };
    });
    const contatos = Array.isArray(rc.data) ? rc.data : (rc.data?.contacts || []);

    const soTelefone = j => {
      const s = String(j || "");
      if (!s || s.endsWith("@g.us") || s.endsWith("@lid")) return null;
      const n = s.replace(/@s\.whatsapp\.net$/, "").replace(/\D/g, "");
      // telefone brasileiro tem 12 ou 13 dígitos com DDI; LID tem 14+
      return n.length >= 10 && n.length <= 13 ? n : null;
    };

    const achados = new Map(); // phone -> nome
    let grupos = 0, lidSemTelefone = 0;

    for (const c of contatos) {
      if (String(c.remoteJid || c.id || "").endsWith("@g.us")) { grupos++; continue; }
      const p = soTelefone(c.remoteJid || c.id);
      if (p) achados.set(p, c.pushName || c.name || achados.get(p) || null);
    }
    // POR QUE ESTE TRECHO GRAVA OS DOIS IDENTIFICADORES, E NÃO UM
    //
    // A pessoa chega por @lid e é gravada por telefone — esse é o padrão, e é
    // o que mantém cada um numa pasta só. O problema é que o retrato e o
    // atendimento resolviam o telefone com forças diferentes:
    //
    //   retrato (antes)  olhava só a ÚLTIMA mensagem do chat -> 13 de 2.451
    //   atendimento      varre até 40 mensagens + a mensagem ao vivo -> 33%
    //
    // Resultado medido na instalação do Beto: a mesma pessoa ficou na lista de
    // conhecidos como código 278142115668089 e virou lead como telefone
    // 555196972190. A checagem testou o telefone, não achou o código, e a IA
    // respondeu em três conversas que o vendedor já estava atendendo.
    //
    // Então aqui o retrato passa a usar o MESMO resolverLid do atendimento, e
    // grava as duas chaves quando conhece as duas. Quem não resolve fica pelo
    // código — e isso basta, porque para esses o atendimento também não vai
    // resolver e também vai usar o código. Os dois lados passam a concordar.
    let resolvidos = 0;
    const aResolver = [];
    for (const c of chats) {
      const jid = c.remoteJid || c.id || c.jid || "";
      if (jid.endsWith("@g.us")) { grupos++; continue; }
      const nome = c.pushName || null;
      const lid  = jid.endsWith("@lid") ? jid.replace(/@lid$/, "").replace(/\D/g, "") : null;
      const fone = soTelefone(jid) || soTelefone(c.lastMessage?.key?.remoteJidAlt);
      if (lid)  achados.set(lid,  nome || achados.get(lid)  || "(contato por @lid)");
      if (fone) achados.set(fone, nome || achados.get(fone) || null);
      if (lid && fone) await aprenderLid(lid, fone);
      else if (lid)    aResolver.push({ lid, nome });
    }

    // Varre o histórico de quem veio só como código. Em frentes limitadas: é a
    // mesma API que entrega o WhatsApp, e martelá-la aqui atrasa mensagem real.
    const FRENTES = 5;
    for (let i = 0; i < aResolver.length; i += FRENTES) {
      await Promise.all(aResolver.slice(i, i + FRENTES).map(async ({ lid, nome }) => {
        const fone = await resolverLid(lid).catch(() => null);
        if (!fone) { lidSemTelefone++; return; }
        resolvidos++;
        achados.set(fone, nome || achados.get(fone) || null);
        await aprenderLid(lid, fone);
      }));
    }

    if (req.query.reset === "1") await db.query(`DELETE FROM contatos_conhecidos`);
    for (const [phone, nome] of achados) {
      await db.query(
        `INSERT INTO contatos_conhecidos (phone, nome) VALUES ($1, $2)
         ON CONFLICT (phone) DO UPDATE SET nome = COALESCE(contatos_conhecidos.nome, EXCLUDED.nome)`,
        [phone, nome]
      );
    }
    const total = await db.query(`SELECT COUNT(*)::int n FROM contatos_conhecidos`);
    const pares = await db.query(`SELECT COUNT(*)::int n FROM lid_telefone`).catch(() => ({ rows: [{ n: null }] }));
    console.log(`[CONTATOS] Retrato: ${achados.size} chaves, ${grupos} grupos ignorados, ${resolvidos} códigos resolvidos para telefone, ${lidSemTelefone} sem telefone em lugar nenhum`);
    res.json({
      ok: true,
      chats_lidos: chats.length,
      contatos_lidos: contatos.length,
      chaves_gravadas: achados.size,
      grupos_ignorados: grupos,
      codigos_resolvidos: resolvidos,
      chats_lid_sem_telefone: lidSemTelefone,
      pares_na_traducao: pares.rows[0].n,
      total_na_base: total.rows[0].n,
      aviso: lidSemTelefone
        ? `${lidSemTelefone} conversas só existem como @lid: não há telefone em nenhuma mensagem delas. Ficam protegidas pelo código, que é o mesmo identificador que o atendimento vai usar | o que não dá é cruzar o telefone delas com o resto do painel.`
        : undefined,
    });
  } catch (err) {
    res.status(500).json({ error: err.response?.data || err.message });
  }
});

// Lista os grupos em que este número está, com o JID de cada um. É o que se
// põe em GRUPO_EMPRESA: o identificador não aparece no app do WhatsApp.
app.get("/admin/grupos", async (req, res) => {
  if (!EVOLUTION_URL || !EVOLUTION_API_KEY) return res.status(503).json({ error: "Evolution não configurado" });
  try {
    const r = await axios.get(
      `${EVOLUTION_URL}/group/fetchAllGroups/${EVOLUTION_INSTANCE}?getParticipants=false`,
      { headers: EVOLUTION_HEADERS(), timeout: 60000 }
    );
    const grupos = (Array.isArray(r.data) ? r.data : r.data?.groups || [])
      .map(g => ({ nome: g.subject || g.name || "(sem nome)", jid: g.id || g.remoteJid }))
      .filter(g => g.jid);
    res.json({ total: grupos.length, grupos, comoUsar: "copie o jid e ponha na env GRUPO_EMPRESA" });
  } catch (err) {
    res.status(500).json({ error: err.response?.data || err.message });
  }
});

// O que o webhook REALMENTE entregou, com o telefone mascarado. É o único
// jeito honesto de saber se a resolução de identidade funciona neste número
// antes de deixar a IA responder alguém. Ver MODO_OBSERVACAO.
app.get("/admin/webhook-ultimos", (req, res) => {
  const comTelefone = observados.filter(o => o.parece_telefone).length;
  res.json({
    modo_observacao: MODO_OBSERVACAO,
    recebidas: observados.length,
    com_telefone_valido: comTelefone,
    cobertura: observados.length ? Math.round(comTelefone / observados.length * 100) + "%" : "-",
    veredito: !observados.length
      ? "nenhuma mensagem ainda — peça pra alguém escrever no número"
      : comTelefone === observados.length
        ? "identidade OK: pode desligar MODO_OBSERVACAO"
        : "ATENÇÃO: parte das mensagens chega sem telefone resolvível. Não desligue o modo observação.",
    ultimas: observados,
  });
});

app.get("/admin/contatos", async (req, res) => {
  const r = await db.query(`SELECT COUNT(*)::int n FROM contatos_conhecidos`);
  const amostra = await db.query(`SELECT phone, nome FROM contatos_conhecidos ORDER BY created_at DESC LIMIT 10`);
  res.json({ total: r.rows[0].n, amostra: amostra.rows });
});

app.delete("/admin/contatos/:phone", async (req, res) => {
  const r = await db.query(`DELETE FROM contatos_conhecidos WHERE phone = $1`, [sanitizePhone(req.params.phone)]);
  res.json({ ok: true, removidos: r.rowCount });
});

// Transcreve um áudio enviado em base64, pelo mesmo caminho que o áudio do
// WhatsApp segue. Serve pra conferir a qualidade da transcrição com áudio real
// antes de depender dela em produção, e pra estudar conversas exportadas.
app.post("/admin/transcrever", async (req, res) => {
  const { base64, mimetype, nome } = req.body;
  if (!base64) return res.status(400).json({ error: "campo base64 obrigatorio" });
  if (!GROQ_API_KEY) return res.status(503).json({ error: "GROQ_API_KEY nao configurado" });
  try {
    const inicio = Date.now();
    const texto  = await transcreverBuffer(Buffer.from(base64, "base64"), mimetype || "audio/ogg", nome || "audio.ogg");
    res.json({ texto, ms: Date.now() - inicio, caracteres: texto.length });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.error?.message || err.message });
  }
});

app.get("/admin/knowledge/search", async (req, res) => {
  const q = req.query.q;
  if (!q) return res.status(400).json({ error: "query param 'q' obrigatorio" });
  const topK     = parseInt(req.query.topK) || 4;
  const minSim   = req.query.minSim !== undefined ? parseFloat(req.query.minSim) : 0.35;
  const clientId = req.query.clientId || CLIENT_ID;
  try {
    // strict: no diagnóstico, falha de embedding tem que aparecer como erro —
    // não pode se disfarçar de "nenhum resultado relevante".
    const resultados = await buscarConhecimento(q, topK, minSim, clientId, true);
    res.json({ query: q, client_id: clientId, minSimilarity: minSim, count: resultados.length, resultados });
  } catch (err) {
    const detalhe = err.response?.data?.error || err.message;
    res.status(502).json({
      error: "busca falhou (nao confundir com ausencia de resultado)",
      detalhe,
      dica: String(detalhe).includes("429") ? "rate limit do Voyage — espere alguns segundos e repita" : undefined,
    });
  }
});

// ─── ADMIN: PLAYGROUND DE CONVERSA (sem WhatsApp) ────────────────────────────
// Testa qualquer clients/<slug>.js direto por chat, sem precisar de instância
// Evolution nem número conectado. Histórico fica só em memória (Map abaixo) —
// nunca grava em "mensagens"/"leads", então não polui o banco real nem o
// dashboard com conversa de teste. Reinicia sozinho se o processo reiniciar.
const playgroundSessions = new Map(); // "clientSlug::sessionId" -> [{ role, content }]
const TAGS_GATILHO = ["LEAD_CAPTURADO", "VISITA_SOLICITADA", "ARTE_APROVADA", "ARTE_REVISAO",
                       "ORCAMENTO_APROVADO", "VISITA_REAGENDADA", "VISITA_CANCELADA", "PRECISA_SUPORTE",
                       "TRANSFERIR_ATENDENTE", "CONSULTAR_TIME", "COMPROVANTE_RECEBIDO", "VENDA_FECHADA",
                       "AGENDAMENTO_SOLICITADO", "LEAD_QUALIFICADO"];

// Tags que desativam a IA em produção. O playground precisa simular isso, senão
// dá falsa impressão nos fluxos de passagem: numa sessão de teste a IA disparou
// PRECISA_SUPORTE e continuou respondendo normalmente, o que em atendimento real
// não aconteceria — ela ficaria muda esperando o humano.
// COMPROVANTE_RECEBIDO fica FORA desta lista de propósito: ele avisa o time e a
// IA continua atendendo. Já esteve aqui por engano, e o playground passou a
// simular uma pausa que produção não faz — simulação mentindo sobre o
// comportamento real é pior que não simular.
const TAGS_QUE_PAUSAM = ["PRECISA_SUPORTE", "TRANSFERIR_ATENDENTE", "CONSULTAR_TIME", "VENDA_FECHADA",
                         "AGENDAMENTO_SOLICITADO", "LEAD_QUALIFICADO"];
const playgroundPausados = new Set(); // "clientSlug::sessionId" que já bateu numa tag de pausa
const playgroundQualificacao = new Map(); // "clientSlug::sessionId" -> última ficha extraída

app.get("/admin/playground/clients", (req, res) => {
  const fs = require("fs");
  // "_" no início marca módulo compartilhado (ex: _trailland-produtos), não é
  // um agente selecionável.
  const arquivos = fs.readdirSync(path.join(__dirname, "clients"))
    .filter(f => f.endsWith(".js") && !f.startsWith("_"))
    .map(f => f.replace(/\.js$/, ""));

  // Por padrão o playground de um deploy mostra SÓ o agente daquele cliente.
  // Antes listava todos, e o seletor somado ao sessionId salvo no navegador
  // fazia testar o agente errado sem perceber — já aconteceu de a conversa de
  // um cliente aparecer no agente de outro.
  // PLAYGROUND_TODOS_AGENTES=true reabre a lista completa, para o deploy que
  // serve de banco de testes enquanto um cliente novo ainda não tem o seu.
  if (process.env.PLAYGROUND_TODOS_AGENTES === "true") return res.json({ clients: arquivos });
  res.json({ clients: arquivos.filter(c => c === CLIENT_SLUG) });
});

// Reiniciar limpa a memória e começa uma sessão nova, mas NÃO apaga o que foi
// gravado: a conversa anterior continua consultável pra análise depois.
app.post("/admin/playground/reset", (req, res) => {
  const { sessionId } = req.body;
  // Limpa a sessão em TODOS os agentes: a chave agora é "slug::sessionId", e
  // quem aperta "reiniciar" espera começar do zero, não só no agente aberto.
  if (sessionId) {
    for (const k of [...playgroundSessions.keys()]) if (k.endsWith(`::${sessionId}`)) playgroundSessions.delete(k);
    for (const k of [...playgroundPausados])       if (k.endsWith(`::${sessionId}`)) playgroundPausados.delete(k);
    for (const k of [...playgroundQualificacao.keys()]) if (k.endsWith(`::${sessionId}`)) playgroundQualificacao.delete(k);
    playgroundSessions.delete(sessionId); playgroundPausados.delete(sessionId);
  }
  res.json({ ok: true, novaSessao: require("crypto").randomUUID() });
});

app.post("/admin/playground/chat", async (req, res) => {
  const { clientSlug, sessionId, message } = req.body;
  if (!clientSlug || !sessionId || !message) {
    return res.status(400).json({ error: "clientSlug, sessionId e message são obrigatórios" });
  }

  let clientConfig;
  try {
    clientConfig = require(`./clients/${clientSlug}`);
  } catch (err) {
    return res.status(404).json({ error: `Cliente "${clientSlug}" não encontrado em clients/` });
  }

  // A chave da sessão inclui o agente. Sem isso, trocar de cliente no seletor
  // do playground mantinha o MESMO histórico: a Sofia (clínica) recebia a
  // conversa da Lorrania (motos) como se fosse dela. Num teste a Sofia percebeu
  // e respondeu "acho que você chegou no lugar errado" — mas isso foi o prompt
  // segurando, não isolamento. Entre dois agentes do mesmo nicho, ou numa
  // pergunta ambígua, ela teria continuado o assunto do outro.
  const chaveSessao = `${clientSlug}::${sessionId}`;

  // Não está em memória: pode ser sessão nova ou sessão que sobreviveu a um
  // deploy (o Map morre com o processo). Reidrata do banco antes de continuar,
  // senão a conversa "reinicia" do zero no meio do teste sem ninguém entender.
  if (!playgroundSessions.has(chaveSessao)) {
    let anterior = [];
    try {
      const r = await db.query(
        `SELECT role, content FROM playground_mensagens WHERE session_id = $1 AND client_slug = $2 ORDER BY created_at ASC LIMIT 60`,
        [sessionId, clientSlug]
      );
      anterior = r.rows.map(m => ({ role: m.role, content: m.content }));
      if (anterior.length) console.log(`[PLAYGROUND] sessão ${chaveSessao} reidratada do banco (${anterior.length} msgs)`);
    } catch (err) {
      console.error("[PLAYGROUND] Falha ao reidratar sessão:", err.message);
    }
    playgroundSessions.set(chaveSessao, anterior);
  }
  const history = playgroundSessions.get(chaveSessao);
  history.push({ role: "user", content: message });

  if (playgroundPausados.has(chaveSessao)) {
    db.query(
      `INSERT INTO playground_mensagens (session_id, client_slug, role, content) VALUES ($1, $2, 'user', $3)`,
      [sessionId, clientSlug, message]
    ).catch(() => {});
    return res.json({
      reply: "",
      pausado: true,
      aviso: "A IA está desativada nesta conversa — em atendimento real quem responde daqui em diante é o atendente humano. Use Reiniciar para simular um atendimento novo.",
      tagsDetectadas: [], knowledgeUsado: [],
    });
  }

  try {
    // Mesmo caminho da produção: histórico já com a mensagem atual, e o assunto
    // da conversa grudado na query pra não perder o modelo em conversa longa.
    // Agentes diferentes podem compartilhar a mesma base: o de fechamento vende
    // as mesmas máquinas do atendimento inicial, então lê o conhecimento de
    // "trailland" em vez do próprio slug.
    const kbId     = clientConfig.knowledgeClientId || clientSlug;
    const assunto  = assuntoDaConversa(history, await termosDeEscopo(kbId));
    const queryRAG = montarQueryRAG(history, 3, assunto);
    const knowledge = await buscarConhecimento(queryRAG, 4, 0.35, kbId);

    // Mesmo caminho da produção, pra que o teste reflita o comportamento real.
    const blocosPg = promptEmBlocos(clientConfig.instructions, { knowledge }, clientConfig.regrasCriticas);
    const sistema  = blocosPg.map(b => b.text).join("");
    const response = (await gerarRespostaValidada({
      model:      "claude-sonnet-4-6",
      max_tokens: 1000,
      system:     blocosPg,
      messages:   mensagensComData(history),
    }, sistema)).resposta;

    const reply = (response.data.content?.[0]?.text || "").trim();

    // Resposta vazia acontece de vez em quando. Empilhar isso no histórico
    // corrompe a conversa daí pra frente: a IA passa a "ver" um turno em branco
    // dela mesma e perde o fio (num teste ela cotou a 270 FI e na mensagem
    // seguinte perguntou de qual modelo o cliente falava). Produção já
    // descartava; aqui não. Tira a mensagem do cliente do histórico também,
    // pra ele poder repetir sem duplicar o turno.
    if (!reply) {
      history.pop();
      console.warn("[PLAYGROUND] Claude devolveu resposta vazia. sessão:", sessionId);
      return res.json({
        reply: "",
        vazia: true,
        aviso: "O modelo devolveu resposta vazia. Manda a mensagem de novo — nada foi gravado nesse turno.",
        tagsDetectadas: [], knowledgeUsado: [],
      });
    }

    history.push({ role: "assistant", content: reply });

    let replyLimpo = reply;
    const tagsDetectadas = [];
    for (const tag of TAGS_GATILHO) {
      const re = new RegExp(`\\[${tag}\\].*`, "gs");
      if (re.test(reply)) tagsDetectadas.push(tag);
      replyLimpo = replyLimpo.replace(re, "").trim();
    }

    const ragUsado = knowledge.map(k => ({
      context: k.context, source_type: k.source_type,
      similarity: Math.round(k.similarity * 1000) / 1000,
    }));

    // Grava a troca. O que o RAG devolveu vai junto porque é isso que distingue
    // "respondeu errado" de "respondeu sem ter o dado" — foi assim que achamos
    // a resposta inventada de partida a kick, num turno em que a busca falhou.
    db.query(
      `INSERT INTO playground_mensagens (session_id, client_slug, role, content, rag_usado, tags)
       VALUES ($1, $2, 'user', $3, '[]'::jsonb, '[]'::jsonb),
              ($1, $2, 'assistant', $4, $5::jsonb, $6::jsonb)`,
      [sessionId, clientSlug, message, reply, JSON.stringify(ragUsado), JSON.stringify(tagsDetectadas)]
    ).catch(err => console.error("[PLAYGROUND] Falha ao gravar conversa:", err.message));

    const pausou = tagsDetectadas.some(t => TAGS_QUE_PAUSAM.includes(t));
    if (pausou) playgroundPausados.add(chaveSessao);

    const precosSuspeitos = conferirPrecos(replyLimpo, clientConfig.instructions);
    if (precosSuspeitos.length) console.warn("[PRECO][SUSPEITO]", precosSuspeitos, "|", replyLimpo.slice(0, 140));

    // Mesma extração e mesma régua da produção, pra testar a nota sem
    // WhatsApp. Síncrona porque o painel mostra a ficha junto da resposta.
    let qualificacao = null;
    if (clientConfig.qualificacao) {
      try {
        const anterior = playgroundQualificacao.get(chaveSessao)?.campos || {};
        const campos   = await extrairQualificacao(clientConfig, history, anterior);
        if (campos) {
          const nota = clientConfig.qualificacao.pontuar(campos);
          qualificacao = { campos, ...nota, ficha: fichaQualificacao(campos, "\n", clientConfig) };
          playgroundQualificacao.set(chaveSessao, qualificacao);
        }
      } catch (err) { console.error("[PLAYGROUND] qualificação:", err.message); }
    }

    res.json({ reply: replyLimpo, tagsDetectadas, knowledgeUsado: ragUsado, pausouAgora: pausou, precosSuspeitos, qualificacao });
  } catch (err) {
    console.error("[PLAYGROUND] Erro:", err.response?.data || err.message);
    res.status(500).json({ error: err.message });
  }
});

// Lista as conversas de teste gravadas, mais recentes primeiro.
app.get("/admin/playground/sessions", async (req, res) => {
  try {
    const r = await db.query(
      `SELECT session_id, client_slug, COUNT(*)::int AS msgs,
              MIN(created_at) AS inicio, MAX(created_at) AS fim,
              (ARRAY_AGG(content ORDER BY created_at) FILTER (WHERE role = 'user'))[1] AS primeira
       FROM playground_mensagens
       GROUP BY session_id, client_slug
       ORDER BY MAX(created_at) DESC
       LIMIT $1`,
      [parseInt(req.query.limit) || 30]
    );
    res.json({ sessions: r.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Transcrição completa de uma conversa de teste, com o que o RAG devolveu turno
// a turno.
app.get("/admin/playground/sessions/:sessionId", async (req, res) => {
  try {
    const r = await db.query(
      `SELECT role, content, rag_usado, tags, created_at
       FROM playground_mensagens WHERE session_id = $1 ORDER BY created_at ASC`,
      [req.params.sessionId]
    );
    res.json({ session_id: req.params.sessionId, mensagens: r.rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.get("/playground", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "playground.html"));
});

// ─── OAUTH GOOGLE (gerar refresh token uma única vez) ────────────────────────
app.get("/auth", (req, res) => {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REDIRECT_URI) {
    return res.send(
      "<h3>Variaveis ausentes no Railway:</h3>" +
      "<pre>" +
      "GOOGLE_CLIENT_ID: " + (GOOGLE_CLIENT_ID || "NAO DEFINIDO") + "\n" +
      "GOOGLE_CLIENT_SECRET: " + (GOOGLE_CLIENT_SECRET ? "OK" : "NAO DEFINIDO") + "\n" +
      "GOOGLE_REDIRECT_URI: " + (GOOGLE_REDIRECT_URI || "NAO DEFINIDO") +
      "</pre>"
    );
  }
  const url = "https://accounts.google.com/o/oauth2/auth?" +
    "client_id=" + GOOGLE_CLIENT_ID +
    "&redirect_uri=" + encodeURIComponent(GOOGLE_REDIRECT_URI) +
    "&response_type=code" +
    "&scope=" + encodeURIComponent("https://www.googleapis.com/auth/calendar") +
    "&access_type=offline" +
    "&prompt=consent";
  console.log("[AUTH] Redirecionando para:", url);
  res.redirect(url);
});

app.get("/oauth2callback", async (req, res) => {
  console.log("[CALLBACK] url:", req.url, "| query:", JSON.stringify(req.query));
  const code = req.query.code;
  if (!code) return res.send("Codigo nao recebido. URL completa: " + req.url);

  try {
    const tokenRes = await axios.post(
      "https://oauth2.googleapis.com/token",
      new URLSearchParams({
        code,
        client_id:     GOOGLE_CLIENT_ID,
        client_secret: GOOGLE_CLIENT_SECRET,
        redirect_uri:  GOOGLE_REDIRECT_URI,
        grant_type:    "authorization_code",
      }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );

    const refreshToken = tokenRes.data.refresh_token;
    console.log("REFRESH TOKEN GERADO:", refreshToken);
    res.send("<h2>Refresh Token gerado</h2><p>Copie o valor abaixo e adicione no Railway como GOOGLE_REFRESH_TOKEN:</p><pre>" + refreshToken + "</pre>");
  } catch (err) {
    console.error("Erro OAuth:", err.response?.data || err.message);
    res.send("Erro ao gerar token. Veja os logs do Railway.");
  }
});

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────────
// commit em que este processo subiu. Sem isso não dá pra saber se o deploy já
// pegou uma correção: o endpoint de saúde responde igual na versão velha e na
// nova, e eu já testei código antigo achando que era o novo mais de uma vez.
const BUILD = (process.env.RAILWAY_GIT_COMMIT_SHA || "").slice(0, 7) || (() => {
  try { return require("child_process").execSync("git rev-parse --short HEAD").toString().trim(); }
  catch { return "desconhecido"; }
})();

app.get("/", (req, res) => res.json({
  build: BUILD,
  status: "ok",
  agent: AGENT_CONFIG.name,
  company: AGENT_CONFIG.company,
  qualificacao: !!AGENT_CONFIG.qualificacao,
  // O painel é o mesmo HTML para todos os deploys, então os rótulos das colunas
  // e as tags que movem o lead vêm daqui. O default é o funil da Viltrum, que
  // era o que estava cravado no HTML.
  kanban: AGENT_CONFIG.kanban || KANBAN_PADRAO,
  calendar: GOOGLE_CALENDAR_ENABLED ? "ativo" : "pendente configuracao",
}));

// ─── LEMBRETE DIÁRIO DE VISITAS (8h horário de Brasília) ─────────────────────
cron.schedule("0 8 * * *", async () => {
  try {
    const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
    const p = n => String(n).padStart(2, "0");
    const hoje = agora.getFullYear() + "-" + p(agora.getMonth() + 1) + "-" + p(agora.getDate());

    const res = await db.query(
      `SELECT * FROM visitas WHERE data_visita = $1 AND lembrete_enviado = FALSE`,
      [hoje]
    );

    for (const visita of res.rows) {
      const nome     = visita.dados.match(/Nome: ([^|]+)/)?.[1]?.trim()     || "Cliente";
      const telefone = visita.dados.match(/Telefone: ([^|]+)/)?.[1]?.trim() || "";
      const formato  = visita.dados.match(/Endereço: ([^|]+)/)?.[1]?.trim() || "";
      const horario  = visita.horario || "";
      const foneWA   = formatarTelefoneWA(telefone);

      const msgSugerida = `Olá ${nome}, tudo bem? Passando para confirmar nossa conversa de hoje às ${horario}. Qualquer dúvida, estou à disposição.`;
      const corpo =
        `Reunião hoje!\n\n` +
        `Cliente: ${nome}\n` +
        `Telefone: ${telefone}\n` +
        `Formato: ${formato}\n` +
        `Horário: ${horario}\n\n` +
        `Abrir conversa: https://wa.me/${foneWA}\n\n` +
        `Mensagem sugerida:\n"${msgSugerida}"`;

      const msgLembrete = `Olá ${nome}, tudo bem? Passando para confirmar nossa conversa agendada para hoje às ${horario}, por ${formato}. Qualquer dúvida é só chamar.`;
      await sendZAPIMessage(visita.user_id, msgLembrete);
      await addToHistory(visita.user_id, "assistant", "[LEMBRETE_VISITA] " + msgLembrete);
      console.log("[LEMBRETE] Confirmacao enviada ao cliente:", visita.user_id);

      await notificarResponsavel("Lembrete de reunião hoje - " + nome, corpo);

      await db.query(`UPDATE visitas SET lembrete_enviado = TRUE WHERE id = $1`, [visita.id]);
      upsertLead(visita.user_id, {}).catch(err => console.error("[LEMBRETE] upsertLead erro:", err.message));
      broadcastSSE("leads_update", { phone: visita.user_id });
      console.log("[LEMBRETE] Visita enviada para:", nome);
    }
  } catch (err) {
    console.error("Erro no lembrete de visitas:", err.message);
  }
}, { timezone: "America/Sao_Paulo" });

initDb().then(() => {
  // ─────────────────────────────────────────────────────────────────────────
  // COBRANÇA DE LEAD PARADO
  // Ordenar a tela coloca o lead quente no topo, mas não garante que alguém
  // olhe a tela. O que garante é o lead vir atrás da pessoa: passado do tempo
  // aceitável pra temperatura dele, o grupo recebe uma mensagem. Só roda se o
  // cliente definir esperaMaxima — sem teto declarado não existe atraso.
  if (AGENT_CONFIG.esperaMaxima && NOTIFICACOES.grupo_empresa) {
    const TETOS = AGENT_CONFIG.esperaMaxima;
    // Railway expõe o domínio público nesta env; sem ela o link sai relativo e
    // a pessoa ainda acha a fila pelo painel que já usa.
    const PAINEL_URL = process.env.PAINEL_URL ||
      (process.env.RAILWAY_PUBLIC_DOMAIN ? "https://" + process.env.RAILWAY_PUBLIC_DOMAIN : "");

    async function cobrarLeadsParados() {
      try {
        const r = await db.query(
          `SELECT phone, nome, temperatura, score, passado_em,
                  EXTRACT(EPOCH FROM (NOW() - passado_em)) / 60 AS min_espera
             FROM leads
            WHERE passado_em IS NOT NULL
              AND assumido_por IS NULL
              AND assumido_em IS NULL
              AND escalado_em IS NULL
            ORDER BY passado_em ASC LIMIT 20`);

        for (const l of r.rows) {
          const teto = TETOS[l.temperatura || "sem_dados"] ?? TETOS.sem_dados;
          if (teto == null || Number(l.min_espera) < teto) continue;

          const min   = Math.round(Number(l.min_espera));
          const tempo = min < 60 ? `${min} minutos` : `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}`;
          const quem  = l.nome || l.phone;

          await notificarResponsavel(
            `Lead ${(l.temperatura || "sem triagem").toUpperCase()} esperando ${tempo}`,
            `${quem} (${l.phone})\n` +
            `Nota: ${l.score ?? "–"}/100\n` +
            `Passado para atendimento humano há ${tempo} e ninguém assumiu.\n\n` +
            `Fila: ${PAINEL_URL}/fila`
          );
          // Marca mesmo se a notificação falhar lá dentro: notificarResponsavel
          // não propaga erro, e preferimos deixar de cobrar uma vez a inundar
          // o grupo com o mesmo lead a cada rodada.
          await db.query(`UPDATE leads SET escalado_em = NOW() WHERE phone = $1`, [l.phone]);
          console.log(`[ESCALADO] ${l.phone} esperou ${min}min (teto ${teto})`);
        }
      } catch (err) {
        console.error("Erro ao cobrar leads parados:", err.message);
      }
    }

    setInterval(cobrarLeadsParados, 5 * 60 * 1000);
    console.log("Cobrança de lead parado ativa. Tetos (min):", JSON.stringify(TETOS));
  }

  // Estoque: uma busca no boot e depois no intervalo que o cliente pediu. Sem
  // token configurado, nada disso roda e a IA segue sem estoque, como antes.
  if (AGENT_CONFIG.estoqueApi?.url && AGENT_CONFIG.estoqueApi?.token) {
    const min = AGENT_CONFIG.estoqueApi.intervaloMin || 120;
    atualizarEstoque();
    setInterval(atualizarEstoque, min * 60 * 1000);
    console.log(`Estoque ao vivo ativo, atualizando a cada ${min} minutos.`);
  } else {
    console.log("Estoque ao vivo inativo (sem ESTOQUE_TOKEN) — a IA segue sem consultar disponibilidade.");
  }

  app.listen(PORT, () => console.log("Agente " + AGENT_CONFIG.name + " da " + AGENT_CONFIG.company + " rodando na porta " + PORT));
}).catch(err => {
  console.error("Erro ao conectar ao banco:", err.message);
  process.exit(1);
});
