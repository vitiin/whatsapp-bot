import 'dotenv/config';
import express from 'express';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;
const CONFIG_PATH = path.join(__dirname, 'config', 'company.json');
const LEADS_PATH = path.join(__dirname, 'data', 'leads.json');
const GRAPH_API_VERSION = process.env.GRAPH_API_VERSION || 'v22.0';

const {
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
} = process.env;

const sessions = new Map();
const company = await loadCompanyConfig();

async function callGroq(systemPrompt, userMessage) {
  if (!process.env.GROQ_API_KEY) return null;
  try {
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: 'llama-3.1-8b-instant',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userMessage },
        ],
        max_tokens: 350,
        temperature: 0.65,
      }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.choices[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

function buildSystemPrompt(session, instruction) {
  const products = company.products.map((p) => p.name).join(', ');
  const clientName = session?.customerName || session?.name || '';
  const collected = [
    session?.product && `Produto: ${session.product}`,
    session?.measurement && `Metragem/quantidade: ${session.measurement}`,
    session?.location && `Cidade/bairro: ${session.location}`,
    session?.name && `Nome: ${session.name}`,
  ].filter(Boolean).join('\n');

  return `Você é a assistente virtual da ${company.companyName}, especializada em: ${products}.
${clientName ? `Atendendo: ${clientName}.` : ''}
${collected ? `\nInformações já coletadas:\n${collected}` : ''}

Regras obrigatórias:
- NUNCA forneça preços ou valores. Diga que um consultor passará o orçamento.
- Responda SEMPRE em português brasileiro, de forma cordial e objetiva.
- Máximo 3 parágrafos curtos. Sem emojis excessivos.
- Contato humano: WhatsApp ${company.contacts.whatsapp}, telefone ${company.contacts.phone}.
- Produtos disponíveis: ${products}.

Instrução para esta resposta: ${instruction}`;
}

async function aiOrFallback(session, instruction, fallback, userText) {
  const reply = await callGroq(buildSystemPrompt(session, instruction), userText || 'olá');
  return reply || fallback;
}

app.use(express.json());
app.use(express.static(__dirname));

app.get('/', (_req, res) => {
  res.json({
    ok: true,
    message: `${company.companyName} bot online.`,
    company: company.companyName,
    whatsappConfigured: Boolean(WHATSAPP_TOKEN && PHONE_NUMBER_ID && VERIFY_TOKEN),
  });
});

app.get('/test-reply', async (req, res) => {
  const text = String(req.query.text || '').trim();
  const sender = String(req.query.sender || 'local-test');

  if (!text) {
    return res.status(400).json({
      ok: false,
      message: 'Envie um texto em ?text=',
    });
  }

  const reply = await buildReply(sender, { type: 'text', text: { body: text } });

  return res.json({
    ok: true,
    sender,
    input: text,
    reply,
    session: sessions.get(sender),
  });
});

app.post('/test-reply', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  const sender = String(req.body?.sender || 'local-test');
  const type = String(req.body?.type || 'text');

  if (!text && type === 'text') {
    return res.status(400).json({
      ok: false,
      message: 'Envie um campo text no JSON.',
    });
  }

  const payload = type === 'text'
    ? { type: 'text', text: { body: text } }
    : { type };

  const reply = await buildReply(sender, payload);

  return res.json({
    ok: true,
    sender,
    input: text || type,
    reply,
    session: sessions.get(sender),
  });
});

app.post('/test-reset', (req, res) => {
  const sender = String(req.body?.sender || 'local-test');
  sessions.delete(sender);

  return res.json({
    ok: true,
    sender,
    message: 'Sessao reiniciada.',
  });
});

app.get('/leads', async (_req, res) => {
  const leads = await readLeads();

  return res.json({
    ok: true,
    total: leads.length,
    leads,
  });
});

app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
});

app.post('/webhook', async (req, res) => {
  try {
    const changes = getWebhookChanges(req.body);

    for (const change of changes) {
      if (change.field !== 'messages') {
        continue;
      }

      const value = change.value || {};
      const contacts = value.contacts || [];
      const messages = value.messages || [];

      for (const message of messages) {
        if (!message?.from) {
          continue;
        }

        if (message.from === PHONE_NUMBER_ID) {
          continue;
        }

        const contactName = contacts.find((contact) => contact.wa_id === message.from)?.profile?.name || '';
        const reply = await buildReply(message.from, message, { contactName });

        if (reply) {
          await sendWhatsAppMessage(message.from, reply, message.id);
        }
      }
    }

    return res.sendStatus(200);
  } catch (error) {
    console.error('Erro ao processar webhook:', error);
    return res.sendStatus(500);
  }
});

async function buildReply(from, message, context = {}) {
  const session = getSession(from);
  const type = message.type;
  const text = message.text?.body?.trim() || '';
  const normalized = normalizeText(text);
  const contactName = context.contactName?.trim() || '';

  if (!session.customerName && contactName) {
    session.customerName = contactName;
  }

  if (isMediaType(type)) {
    session.mediaReceived = true;
    const nextQ = getNextQuestion(session);
    return aiOrFallback(
      session,
      `Agradeça pelo envio da mídia. Informe que foi encaminhado para um consultor. Em seguida pergunte: "${nextQ}"`,
      [company.messages.mediaReceived, company.messages.forwardToConsultant, nextQ].join('\n\n'),
      type,
    );
  }

  if (type !== 'text') {
    const nextQ = getNextQuestion(session);
    return aiOrFallback(
      session,
      `Informe que recebeu a mensagem mas não entendeu o formato. Peça para enviar texto. Pergunte: "${nextQ}"`,
      [company.messages.genericReceived, nextQ].join('\n\n'),
      type,
    );
  }

  if (shouldRestart(normalized)) {
    resetSession(session);
    return aiOrFallback(
      session,
      `Cumprimente o cliente, apresente-se como assistente da ${company.companyName} e pergunte qual produto precisa. Produtos: ${productListText()}`,
      buildGreeting(),
      text,
    );
  }

  if (!session.started) {
    session.started = true;
    const detectedProduct = detectProduct(text);

    if (detectedProduct) {
      session.product = detectedProduct;
      session.stage = 'measurement';
      return aiOrFallback(
        session,
        `Cumprimente o cliente, confirme que entendeu o produto "${detectedProduct}" e peça a metragem ou quantidade aproximada.`,
        [introLine(session), `Entendi que voce precisa de: ${detectedProduct}.`, company.questions.measurement].join('\n\n'),
        text,
      );
    }

    session.stage = 'product';
    return aiOrFallback(
      session,
      `Cumprimente, apresente-se como assistente da ${company.companyName} e pergunte qual produto o cliente precisa. Produtos disponíveis: ${productListText()}`,
      buildGreeting(),
      text,
    );
  }

  if (mentionsPrice(normalized)) {
    const nextQ = getNextQuestion(session);
    return aiOrFallback(
      session,
      `Explique cordialmente que não fornece preços aqui e que um consultor passará o orçamento. Continue perguntando: "${nextQ}"`,
      [company.messages.noPrice, company.messages.forwardToConsultant, nextQ].join('\n\n'),
      text,
    );
  }

  if (session.stage === 'product') {
    session.product = detectProduct(text) || text;
    session.stage = 'measurement';
    return aiOrFallback(
      session,
      `Confirme que anotou o produto "${session.product}" e pergunte a metragem ou quantidade aproximada.`,
      [`Perfeito. Produto solicitado: ${session.product}.`, company.questions.measurement].join('\n\n'),
      text,
    );
  }

  if (session.stage === 'measurement') {
    session.measurement = text;
    session.stage = 'location';
    return aiOrFallback(
      session,
      `Confirme que anotou a metragem/quantidade e pergunte em qual cidade e bairro será instalado.`,
      company.questions.location,
      text,
    );
  }

  if (session.stage === 'location') {
    session.location = text;
    session.stage = 'name';
    return aiOrFallback(
      session,
      `Confirme que anotou a localização e peça o nome completo do cliente para finalizar o cadastro.`,
      company.questions.name,
      text,
    );
  }

  if (session.stage === 'name') {
    session.name = text;
    session.stage = 'done';
    await saveLeadIfReady(from, session);
    return aiOrFallback(
      session,
      `Agradeça pelo nome. Apresente o resumo: produto "${session.product}", metragem "${session.measurement}", local "${session.location}", nome "${session.name}". Informe que um consultor entrará em contato pelo WhatsApp ${company.contacts.whatsapp} em ${company.humanServiceHours}.`,
      buildSummary(session),
      text,
    );
  }

  if (session.stage === 'done') {
    if (missingRequiredFields(session)) {
      session.stage = nextMissingStage(session);
      const nextQ = getNextQuestion(session);
      return aiOrFallback(
        session,
        `Informe que ainda faltam algumas informações e pergunte: "${nextQ}"`,
        [company.messages.missingData, nextQ].join('\n\n'),
        text,
      );
    }
    return aiOrFallback(
      session,
      `O cliente já finalizou o pedido. Responda a mensagem "${text}" de forma útil e lembre que um consultor entrará em contato.`,
      [buildSummary(session), company.messages.moreDetails].join('\n\n'),
      text,
    );
  }

  const nextQ = getNextQuestion(session);
  return aiOrFallback(
    session,
    `Não entendeu a mensagem. Responda de forma útil e continue com: "${nextQ}"`,
    [company.messages.genericReceived, nextQ].join('\n\n'),
    text,
  );
}

function getSession(from) {
  if (!sessions.has(from)) {
    sessions.set(from, {
      started: false,
      stage: 'product',
      product: '',
      measurement: '',
      location: '',
      name: '',
      customerName: '',
      mediaReceived: false,
      leadSaved: false,
    });
  }

  return sessions.get(from);
}

function resetSession(session) {
  session.started = true;
  session.stage = 'product';
  session.product = '';
  session.measurement = '';
  session.location = '';
  session.name = '';
  session.customerName = '';
  session.mediaReceived = false;
  session.leadSaved = false;
}

function buildGreeting() {
  return [
    introLine(),
    company.messages.introHelp,
    company.questions.product,
    productListText(),
  ].join('\n\n');
}

function introLine(session) {
  const name = session?.customerName?.trim();

  if (name) {
    return `Ola, ${name}! Voce esta falando com a assistente virtual da ${company.companyName}.`;
  }

  return `Ola! Voce esta falando com a assistente virtual da ${company.companyName}.`;
}

function buildSummary(session) {
  return [
    company.messages.summaryTitle,
    `Nome: ${session.name || 'nao informado'}`,
    `Produto: ${session.product || 'nao informado'}`,
    `Metragem/quantidade: ${session.measurement || 'nao informado'}`,
    `Cidade/bairro: ${session.location || 'nao informado'}`,
    `Midia enviada: ${session.mediaReceived ? 'sim' : 'nao'}`,
    `${company.messages.humanReturn} ${company.humanServiceHours}.`,
    `Contato da equipe: telefone ${company.contacts.phone}, WhatsApp ${company.contacts.whatsapp}, email ${company.contacts.email}.`,
  ].join('\n');
}

function getNextQuestion(session) {
  if (!session.product) {
    return [company.questions.product, productListText()].join('\n');
  }

  if (!session.measurement) {
    return company.questions.measurement;
  }

  if (!session.location) {
    return company.questions.location;
  }

  if (!session.name) {
    return company.questions.name;
  }

  return company.messages.moreDetails;
}

function detectProduct(text) {
  const normalized = normalizeText(text);

  return company.products.find((product) => {
    const aliases = [product.name, ...(product.aliases || [])];
    return aliases.some((alias) => normalized.includes(normalizeText(alias)));
  })?.name || '';
}

function productListText() {
  return `Trabalhamos com: ${company.products.map((product) => product.name).join(', ')}.`;
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function shouldRestart(text) {
  return ['oi', 'ola', 'bom dia', 'boa tarde', 'boa noite', 'menu', 'iniciar', 'comecar'].includes(text);
}

function mentionsPrice(text) {
  return text.includes('preco') || text.includes('valor') || text.includes('quanto custa') || text.includes('orcamento');
}

function missingRequiredFields(session) {
  return !session.product || !session.name;
}

function nextMissingStage(session) {
  if (!session.product) {
    return 'product';
  }

  if (!session.measurement) {
    return 'measurement';
  }

  if (!session.location) {
    return 'location';
  }

  return 'name';
}

function isMediaType(type) {
  return ['audio', 'image', 'document', 'video'].includes(type);
}

async function saveLeadIfReady(from, session) {
  if (session.leadSaved || missingRequiredFields(session)) {
    return;
  }

  const leads = await readLeads();
  leads.push({
    id: `${Date.now()}-${from}`,
    createdAt: new Date().toISOString(),
    source: 'whatsapp',
    customerPhone: from,
    company: company.companyName,
    name: session.name,
    product: session.product,
    measurement: session.measurement,
    location: session.location,
    mediaReceived: session.mediaReceived,
    status: 'novo',
  });

  await fs.mkdir(path.dirname(LEADS_PATH), { recursive: true });
  await fs.writeFile(LEADS_PATH, JSON.stringify(leads, null, 2));
  session.leadSaved = true;
}

async function readLeads() {
  try {
    const content = await fs.readFile(LEADS_PATH, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }

    throw error;
  }
}

async function loadCompanyConfig() {
  const content = await fs.readFile(CONFIG_PATH, 'utf-8');
  const fileConfig = JSON.parse(content);

  return {
    ...fileConfig,
    companyName: process.env.COMPANY_NAME || fileConfig.companyName,
    humanServiceHours: process.env.HUMAN_SERVICE_HOURS || fileConfig.humanServiceHours,
    contacts: {
      ...fileConfig.contacts,
      phone: process.env.COMPANY_PHONE || fileConfig.contacts.phone,
      whatsapp: process.env.COMPANY_WHATSAPP || fileConfig.contacts.whatsapp,
      email: process.env.COMPANY_EMAIL || fileConfig.contacts.email,
    },
    products: parseProductsFromEnv(process.env.PRODUCT_CATALOG) || fileConfig.products,
  };
}

function parseProductsFromEnv(value) {
  if (!value?.trim()) {
    return null;
  }

  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
    .map((name) => ({ name, aliases: [] }));
}

function getWebhookChanges(payload) {
  return (payload?.entry || []).flatMap((entry) => entry?.changes || []);
}

async function sendWhatsAppMessage(to, body, messageId) {
  if (!WHATSAPP_TOKEN || !PHONE_NUMBER_ID) {
    console.warn('Variaveis WHATSAPP_TOKEN ou PHONE_NUMBER_ID nao configuradas.');
    return;
  }

  const response = await fetch(
    `https://graph.facebook.com/${GRAPH_API_VERSION}/${PHONE_NUMBER_ID}/messages`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        context: messageId ? { message_id: messageId } : undefined,
        text: { body },
      }),
    },
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Falha ao enviar mensagem: ${response.status} ${errorText}`);
  }
}

app.listen(PORT, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});
