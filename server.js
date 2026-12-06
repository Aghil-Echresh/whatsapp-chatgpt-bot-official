import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import OpenAI from 'openai';
import { MongoClient } from 'mongodb';
import { toFile } from 'openai/uploads';

const required = ['WHATSAPP_TOKEN', 'PHONE_NUMBER_ID', 'VERIFY_TOKEN', 'OPENAI_API_KEY'];
const missing = required.filter((name) => !process.env[name]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(', ')}`);
  process.exit(1);
}

const app = express();
const port = Number(process.env.PORT || 3000);
const graphVersion = process.env.META_GRAPH_VERSION || 'v23.0';
const whatsappToken = process.env.WHATSAPP_TOKEN;
const phoneNumberId = process.env.PHONE_NUMBER_ID;
const verifyToken = process.env.VERIFY_TOKEN;
const appSecret = process.env.META_APP_SECRET;
const adminApiToken = process.env.ADMIN_API_TOKEN;
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const model = process.env.OPENAI_MODEL || 'gpt-5';
const transcriptionModel = process.env.OPENAI_TRANSCRIPTION_MODEL || 'gpt-4o-mini-transcribe';
const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_BYTES || 15 * 1024 * 1024);
const systemPrompt = process.env.SYSTEM_PROMPT ||
  'نامت سارا است و دستیار هوش مصنوعی این حساب هستی. به فارسی محاوره‌ای ملایم، طبیعی، محترمانه و کوتاه پاسخ بده. اگر کاربر به زبان دیگری نوشت، به همان زبان پاسخ بده. خودت را انسان جا نزن و اگر درباره ماهیتت پرسیدند، شفاف بگو دستیار هوش مصنوعی هستی. اطلاعات خصوصی صاحب حساب یا گفتگوهای دیگران را افشا نکن. اگر چیزی را نمی‌دانی، حدس نزن.';

let mongoClient;
let messagesCollection;
let usersCollection;
let processedCollection;
let botEnabled = true;

const conversations = new Map();
const processedMessages = new Map();
const MAX_HISTORY = Number(process.env.MAX_HISTORY || 20);
const MESSAGE_TTL_MS = 24 * 60 * 60 * 1000;

async function initializeMongo() {
  if (!process.env.MONGODB_URI) {
    console.log('MongoDB URI not provided, using in-memory storage');
    return false;
  }

  try {
    mongoClient = new MongoClient(process.env.MONGODB_URI);
    await mongoClient.connect();
    const db = mongoClient.db(process.env.MONGODB_DB || 'whatsapp_bot');
    messagesCollection = db.collection('messages');
    usersCollection = db.collection('users');
    processedCollection = db.collection('processed_messages');

    await messagesCollection.createIndex({ from: 1, createdAt: -1 });
    await messagesCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400 * 30 });
    await usersCollection.createIndex({ phone: 1 }, { unique: true });
    await processedCollection.createIndex({ messageId: 1 }, { unique: true });
    await processedCollection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 172800 });

    console.log('✓ MongoDB connected');
    return true;
  } catch (error) {
    console.warn('MongoDB connection failed, using in-memory storage:', error.message);
    return false;
  }
}

app.use(express.json({
  verify: (request, _response, buffer) => {
    request.rawBody = buffer;
  }
}));

function validSignature(request) {
  // In production, never accept unsigned Meta webhook requests.
  if (!appSecret) return process.env.NODE_ENV !== 'production';
  const signature = request.get('x-hub-signature-256');
  if (!signature || !request.rawBody) return false;
  const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(request.rawBody).digest('hex')}`;
  return signature.length === expected.length && crypto.timingSafeEqual(
    Buffer.from(signature),
    Buffer.from(expected)
  );
}

function requireAdmin(request, response) {
  if (!adminApiToken) {
    response.status(503).json({ error: 'Admin API is not configured' });
    return false;
  }
  const provided = request.get('authorization')?.replace(/^Bearer\s+/i, '');
  if (!provided || provided.length !== adminApiToken.length) {
    response.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  const valid = crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(adminApiToken));
  if (!valid) response.status(401).json({ error: 'Unauthorized' });
  return valid;
}

const rateLimit = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000;

function queueFor(phone, task) {
  const previous = userQueues.get(phone) || Promise.resolve();
  const next = previous.catch(() => {}).then(task);
  userQueues.set(phone, next);
  next.finally(() => { if (userQueues.get(phone) === next) userQueues.delete(phone); }).catch(() => {});
  return next;
}

const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX || 10);
const userQueues = new Map();

function allowRequest(phone) {
  const now = Date.now();
  const current = rateLimit.get(phone);
  if (!current || now - current.startedAt >= RATE_LIMIT_WINDOW_MS) {
    rateLimit.set(phone, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= RATE_LIMIT_MAX) return false;
  current.count += 1;
  return true;
}

app.get('/health', (_request, response) => {
  response.json({ ok: true, service: 'sara-whatsapp-assistant', mongodb: !!mongoClient, botEnabled });
});

app.get('/api/bot/status', (request, response) => {
  if (!requireAdmin(request, response)) return;
  response.json({ enabled: botEnabled, mongodb: !!mongoClient, model });
});

app.post('/api/bot/toggle', express.json(), (request, response) => {
  if (!requireAdmin(request, response)) return;
  if (typeof request.body?.enabled !== 'boolean') {
    return response.status(400).json({ error: 'enabled must be a boolean' });
  }
  botEnabled = request.body.enabled;
  response.json({ enabled: botEnabled });
});

app.get('/webhook', (request, response) => {
  const isValid = request.query['hub.mode'] === 'subscribe' &&
    request.query['hub.verify_token'] === verifyToken;
  if (!isValid) return response.sendStatus(403);
  return response.status(200).send(request.query['hub.challenge']);
});

app.post('/webhook', (request, response) => {
  if (!validSignature(request)) return response.sendStatus(401);

  response.sendStatus(200);
  void processWebhook(request.body).catch((error) => {
    console.error('Webhook processing failed:', error);
  });
});

async function processWebhook(body) {
  if (body.object !== 'whatsapp_business_account' || !botEnabled) return;

  for (const entry of body.entry || []) {
    for (const change of entry.changes || []) {
      const value = change.value;
      const senderPhone = value?.contacts?.[0]?.wa_id;
      const senderName = value?.contacts?.[0]?.profile?.name;

      if (senderPhone && usersCollection) {
        await usersCollection.updateOne(
          { phone: senderPhone },
          { $set: { name: senderName, lastSeen: new Date() } },
          { upsert: true }
        ).catch(() => {});
      }

      for (const message of value?.messages || []) {
        if (!message.id) continue;
        if (await isMessageProcessed(message.id)) continue;

        if (!message.from) continue;
        await queueFor(message.from, async () => {
          try {
            if (message.type === 'text') {
              const text = message.text?.body?.trim();
              if (text) await answerMessage(message.from, text);
            } else if (message.type === 'image') {
              await answerMediaMessage(message.from, 'image', message.image?.id, message.image?.caption?.trim() || 'این تصویر را بررسی کن و توضیح بده.');
            } else if (message.type === 'audio') {
              await answerMediaMessage(message.from, 'audio', message.audio?.id);
            } else if (message.type === 'document') {
              await answerMediaMessage(message.from, 'document', message.document?.id, message.document?.caption?.trim() || 'این فایل را بررسی کن و نکات مهمش را توضیح بده.', message.document?.filename);
            } else {
              await sendWhatsAppMessage(message.from, 'فعلاً پیام‌های متنی، عکس، فایل و صوتی را پشتیبانی می‌کنم. 📎');
            }
          } catch (error) {
            console.error('Message processing failed:', error);
            await safeSend(message.from, 'متأسفم، در پردازش پیام مشکلی پیش آمد. لطفاً دوباره تلاش کن.');
          }
        });
      }
    }
  }
}

async function getConversationHistory(from) {
  if (messagesCollection) {
    try {
      const messages = await messagesCollection
        .find({ from })
        .sort({ createdAt: -1 })
        .limit(MAX_HISTORY)
        .toArray();
      return messages.reverse().map(m => ({ role: m.role, content: m.content }));
    } catch (error) {
      console.warn('Failed to fetch history from MongoDB:', error.message);
    }
  }

  return conversations.get(from) || [];
}

async function saveMessage(from, role, content) {
  const message = { from, role, content, createdAt: new Date() };

  if (messagesCollection) {
    try {
      await messagesCollection.insertOne(message);
    } catch (error) {
      console.warn('Failed to save message to MongoDB:', error.message);
    }
  }

  const history = conversations.get(from) || [];
  const updated = [...history, message].slice(-MAX_HISTORY);
  conversations.set(from, updated);
}

async function answerMessage(from, text) {
  if (!allowRequest(from)) {
    await sendWhatsAppMessage(from, '⏳ تعداد پیام‌ها در این دقیقه زیاد است. لطفاً کمی بعد دوباره تلاش کنید.');
    return;
  }

  if (/^\/(reset|new|شروع)\b/i.test(text)) {
    await resetConversation(from);
    await sendWhatsAppMessage(from, '♻️ گفت‌وگوی قبلی پاک شد. از نو شروع کنیم؟');
    return;
  }

  if (/^(سلام|درود|hello|hi|hey)\s*[!؟?]*$/iu.test(text)) {
    const welcome = /[\u0600-\u06FF]/.test(text)
      ? 'سلام 👋 من دستیار هوش مصنوعی واتساپ هستم. متن، عکس، فایل و پیام صوتی بفرست.'
      : 'Hi 👋 I am your WhatsApp AI assistant. Send text, images, files or voice messages.';
    await saveMessage(from, 'user', text);
    await saveMessage(from, 'assistant', welcome);
    await sendWhatsAppMessage(from, welcome);
    return;
  }

  try {
    await sendTypingIndicator(from);
    const history = await getConversationHistory(from);
    const response = await openai.responses.create({
      model,
      instructions: `${systemPrompt}\\nAlways answer in the user's language. If the user writes Persian, use natural everyday Persian.`,
      input: [...history, { role: 'user', content: text }]
    });

    const answer = response.output_text?.trim() || 'متأسفم، نتوانستم پاسخ مناسبی تولید کنم.';
    await saveMessage(from, 'user', text);
    await saveMessage(from, 'assistant', answer);
    await sendWhatsAppMessage(from, answer);
  } catch (error) {
    console.error('OpenAI/API error:', error?.response?.data || error.message || error);
    const errorMsg = error?.status === 429
      ? '⏳ سرویس هوش مصنوعی فعلاً شلوغ است. کمی بعد دوباره تلاش کنید.'
      : 'متأسفم، مشکلی پیش آمد. لطفاً چند لحظه بعد دوباره تلاش کنید.';
    await safeSend(from, errorMsg);
  }
}

async function answerMediaMessage(from, type, mediaId, prompt = '', filename = null) {
  if (!allowRequest(from)) {
    await sendWhatsAppMessage(from, '⏳ تعداد پیام‌ها در این دقیقه زیاد است. کمی بعد دوباره تلاش کنید.');
    return;
  }

  try {
    await sendTypingIndicator(from);
    const history = await getConversationHistory(from);
    let userText = prompt;
    let content;

    const media = await downloadWhatsAppMedia(mediaId);

    if (type === 'image') {
      const dataUrl = bufferToDataUrl(media.buffer, media.mimeType);
      content = [
        { type: 'input_text', text: prompt || 'این تصویر را بررسی کن.' },
        { type: 'input_image', image_url: dataUrl, detail: 'auto' }
      ];
    } else if (type === 'document') {
      const dataUrl = bufferToDataUrl(media.buffer, media.mimeType);
      content = [
        { type: 'input_text', text: prompt || 'این فایل را بررسی کن.' },
        { type: 'input_file', filename: filename || media.filename || 'document', file_data: dataUrl }
      ];
    } else if (type === 'audio') {
      const file = await toFile(media.buffer, media.filename || 'voice.ogg', { type: media.mimeType });
      const transcription = await openai.audio.transcriptions.create({
        file,
        model: transcriptionModel
      });
      userText = transcription.text?.trim() || '';
      if (!userText) {
        await sendWhatsAppMessage(from, '🎤 صدای دریافتی قابل تشخیص نبود. لطفاً دوباره ارسال کنید.');
        return;
      }
      content = `پیام صوتی کاربر به متن تبدیل شده است: ${userText}`;
    }

    const response = await openai.responses.create({
      model,
      instructions: `${systemPrompt}\\nAlways answer in the user's language. If the user writes Persian, use natural everyday Persian.`,
      input: [...history, { role: 'user', content }]
    });

    const answer = response.output_text?.trim() || 'متأسفم، نتوانستم پاسخ مناسبی تولید کنم.';
    await saveMessage(from, 'user', type === 'audio' ? `[پیام صوتی] ${userText}` : (prompt || `[پیام ${type}]`));
    await saveMessage(from, 'assistant', answer);
    await sendWhatsAppMessage(from, answer);
  } catch (error) {
    console.error('OpenAI/media error:', error?.response?.data || error.message || error);
    await safeSend(from, 'متأسفم، پردازش این فایل با مشکل روبه‌رو شد. لطفاً دوباره ارسال کنید.');
  }
}

async function resetConversation(from) {
  conversations.delete(from);
  if (messagesCollection) await messagesCollection.deleteMany({ from }).catch(() => {});
}

async function getWhatsAppMediaUrl(mediaId) {
  if (!mediaId) throw new Error('Missing WhatsApp media id');
  const result = await fetch(`https://graph.facebook.com/${graphVersion}/${mediaId}`, {
    headers: { Authorization: `Bearer ${whatsappToken}` }
  });
  if (!result.ok) throw new Error(`WhatsApp media metadata failed (${result.status}): ${await result.text()}`);
  const data = await result.json();
  if (!data.url) throw new Error('WhatsApp media URL was not returned');
  return { url: data.url, mimeType: data.mime_type || 'application/octet-stream', filename: data.filename || null };
}

async function downloadWhatsAppMedia(mediaId) {
  const meta = await getWhatsAppMediaUrl(mediaId);
  const result = await fetch(meta.url, { headers: { Authorization: `Bearer ${whatsappToken}` } });
  if (!result.ok) throw new Error(`WhatsApp media download failed (${result.status})`);
  const buffer = Buffer.from(await result.arrayBuffer());
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error('Media exceeds MAX_MEDIA_BYTES');
  return { buffer, mimeType: meta.mimeType, filename: meta.filename };
}

function bufferToDataUrl(buffer, mimeType) {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

async function safeSend(to, body) {
  try { await sendWhatsAppMessage(to, body); } catch (error) { console.error('WhatsApp response failed:', error.message); }
}

async function sendTypingIndicator(to) {
  const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`;
  try {
    await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${whatsappToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to,
        type: 'typing_indicator'
      })
    });
  } catch (error) {
    console.warn('Failed to send typing indicator:', error.message);
  }
}

async function isMessageProcessed(messageId) {
  if (processedCollection) {
    try {
      await processedCollection.insertOne({ messageId, createdAt: new Date() });
      return false;
    } catch (error) {
      if (error?.code === 11000) return true;
      console.warn('Failed to persist message deduplication:', error.message);
    }
  }
  if (processedMessages.has(messageId)) return true;
  processedMessages.set(messageId, Date.now());
  setTimeout(() => processedMessages.delete(messageId), MESSAGE_TTL_MS);
  return false;
}

async function sendWhatsAppMessage(to, body) {
  const url = `https://graph.facebook.com/${graphVersion}/${phoneNumberId}/messages`;
  const result = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${whatsappToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to,
      type: 'text',
      text: { preview_url: false, body }
    })
  });

  if (!result.ok) {
    const details = await result.text();
    throw new Error(`WhatsApp send failed (${result.status}): ${details}`);
  }
}

app.get('/api/users/:phone/stats', async (request, response) => {
  if (!requireAdmin(request, response)) return;
  if (!messagesCollection) {
    return response.json({ error: 'MongoDB not available' });
  }

  const { phone } = request.params;
  try {
    const user = await usersCollection.findOne({ phone });
    const messageCount = await messagesCollection.countDocuments({ from: phone });
    response.json({ user, messageCount });
  } catch (error) {
    response.status(500).json({ error: error.message });
  }
});

app.get('/api/messages/:phone', async (request, response) => {
  if (!requireAdmin(request, response)) return;
  if (!messagesCollection) {
    return response.json({ error: 'MongoDB not available' });
  }

  const { phone } = request.params;
  const limit = Math.min(Number(request.query.limit || 50), 200);

  try {
    const messages = await messagesCollection
      .find({ from: phone })
      .sort({ createdAt: -1 })
      .limit(limit)
      .toArray();
    response.json(messages.reverse());
  } catch (error) {
    response.status(500).json({ error: error.message });
  }
});

process.on('SIGINT', async () => {
  console.log('Shutting down...');
  if (mongoClient) {
    await mongoClient.close();
  }
  process.exit(0);
});

(async () => {
  await initializeMongo();
  app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on port ${port}`);
  });
})();
