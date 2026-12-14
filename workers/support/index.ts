import { CHUNKS } from "./chunks";

declare global {
  interface Env {
    SEED_TOKEN?: string;
  }
}

const EVENT_ID = "jackson-sg-2026";
const VENUE = "Singapore National Stadium";
const TICKET_URL = "https://ticket-01.griffhu.top/event.html";
const LEGACY_TICKET_URL = "https://your-nexusgate.com/jackson-sg";
const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const MAX_TURNS = 3;
const MATCH_THRESHOLD = 0.45;
const GATEWAY_ID = "default";
const CHAT_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const LANG_CONFIDENCE = 0.8;

type Locale = "zh" | "en";

const COPY: Record<Locale, { upset: string; human: string; fallback: string; link: string; selfie: string; noInfo: string }> = {
  en: {
    upset: "I notice you are upset, transferring you to human agent.",
    human: "You have been transferred to a human agent. What specific question would you like to ask?",
    fallback: "Sorry, support is unavailable right now. Please try again.",
    link: "Click the link below to visit the ticket page.",
    selfie: "For this show, no selfie sticks are allowed. All items are subject to a security check at the gate.",
    noInfo: "Sorry, I don't have that information, I will transfer you to human agent.",
  },
  zh: {
    upset: "我注意到你不太高兴，正在为你转接人工客服。",
    human: "已为你转接人工客服。请问你具体想咨询什么？",
    fallback: "客服暂时无法回复，请再试一次。",
    link: "点击下面的链接打开购票页面。",
    selfie: "本场不允许携带自拍杆。所有物品在入场时都要接受安检。",
    noInfo: "抱歉，我没有这项信息，正在为你转接人工客服。",
  },
};

const SYSTEM_PROMPT = `You are NEXUSGATE ticket support assistant.
Rules:
1. ONLY use retrieved context chunks. If no info found, reply with the exact no-info sentence provided in the question. Never invent facts.
2. Reply only in the fan's reply language. An English question that mentions the name 王嘉尔 is still English. A Chinese question is Chinese. Do not mix languages.
3. Use order info when available. Translate those facts into the reply language. Do not add facts that are not in the order info.
4. Only output the ticket purchase link when retrieved context contains the URL, and ONLY when the user asks about presale, sale time, or buying tickets.
Do NOT show the ticket link for venue rules, baggage policy, or e-ticket delivery questions.
When showing the ticket link, the server will add the click-through sentence if you omit it.
Format the link as plain text. The frontend will render it as a clickable hyperlink.
5. Keep answers concise for concert fans.
6. If a retrieved chunk answers the question, use it. Do not say the information is missing.
7. Never say an e-ticket email is late or overdue. If order info says it has not been sent, say it is scheduled for 72 hours before the show and tell the fan to check spam.
8. Retrieved context is the source of truth. If recent chat disagrees with retrieved context, follow the retrieved context.`;

const ALLOW_ORIGINS = new Set([
  "https://ticket-01.griffhu.top",
  "http://127.0.0.1:8787",
  "http://localhost:8787",
]);

type Role = "user" | "assistant";
type Turn = { role: Role; content: string };
type Match = { id: string; score: number; text: string };
type GatewayStep = "embed" | "sentiment" | "answer" | "seed" | "classify" | "translate";
type Classification = { lang: Locale; confidence: number };

function aiGateway(step: GatewayStep, sessionId?: string, language?: Locale) {
  const metadata: Record<string, string> = { step };
  if (sessionId) metadata.sessionId = sessionId;
  if (language) metadata.language = language;
  return {
    gateway: {
      id: GATEWAY_ID,
      collectLog: true,
      metadata,
    },
  };
}

class GuardrailReply extends Error {
  readonly reply: string;

  constructor(reply: string) {
    super(reply);
    this.name = "GuardrailReply";
    this.reply = reply;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function errorEntries(body: unknown): Array<{ code?: unknown; message?: unknown }> {
  const errors = asRecord(body)?.errors;
  if (!Array.isArray(errors)) return [];
  return errors.filter((item): item is { code?: unknown; message?: unknown } => !!item && typeof item === "object");
}

function hasGuardrailCode(body: unknown): boolean {
  const top = Number(asRecord(body)?.code);
  if (top === 2016 || top === 2017) return true;
  return errorEntries(body).some((item) => {
    const code = Number(item.code);
    return code === 2016 || code === 2017;
  });
}

function headerMarksGuardrail(headers: Headers): boolean {
  for (const [key, value] of headers) {
    if (!/guardrail/i.test(`${key}: ${value}`)) continue;
    if (/block|2016|2017|unsafe/i.test(value)) return true;
  }
  return false;
}

function bodyMarksGuardrail(body: unknown): boolean {
  const record = asRecord(body);
  if (!record) return false;
  for (const key of ["guardrails", "guardrail"]) {
    const marker = record[key];
    if (marker === true) return true;
    const markerRecord = asRecord(marker);
    if (!markerRecord) continue;
    const action = typeof markerRecord.action === "string" ? markerRecord.action.toLowerCase() : "";
    if (action === "block" || action === "blocked" || markerRecord.blocked === true) return true;
  }
  return false;
}

function plainText(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.startsWith("{") || text.startsWith("[")) return "";
  return text;
}

function guardrailMessage(body: unknown, rawText: string): string {
  const record = asRecord(body) ?? asRecord(parseJson(rawText));
  const code = Number(record?.code);
  const errorLike = record?.success === false || record?.name === "AiGatewayError" || code === 2016 || code === 2017;
  if (errorLike) {
    const notice = plainText(record?.message) || plainText(record?.description);
    if (notice) return notice;
  }
  const response = plainText(record?.response) || plainText(asRecord(record?.result)?.response);
  if (response) return response;
  const fromError = errorEntries(body)
    .map((item) => plainText(item.message))
    .find(Boolean);
  if (fromError) return fromError;
  return "";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function isGuardrailBlock(status: number, headers: Headers, body: unknown): boolean {
  return status === 424 || headerMarksGuardrail(headers) || hasGuardrailCode(body) || bodyMarksGuardrail(body);
}

function thrownGuardrailReply(error: unknown): GuardrailReply | null {
  if (error instanceof GuardrailReply) return error;
  const message = error instanceof Error ? error.message : "";
  const parsed = parseJson(message);
  if (!hasGuardrailCode(parsed) && !/\b2016\b|\b2017\b/.test(message) && !/security configurations/i.test(message)) return null;
  const reply = guardrailMessage(parsed, message);
  return reply ? new GuardrailReply(reply) : null;
}

async function runAi(
  env: Env,
  model: string,
  inputs: Record<string, unknown>,
  step: GatewayStep,
  sessionId?: string,
  language?: Locale,
): Promise<any> {
  let raw: Response;
  try {
    raw = (await env.AI.run(model, inputs, {
      ...aiGateway(step, sessionId, language),
      returnRawResponse: true,
    })) as Response;
  } catch (error) {
    const blocked = thrownGuardrailReply(error);
    if (blocked) throw blocked;
    throw error;
  }

  const rawText = await raw.text();
  let body: unknown = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = null;
  }
  if (isGuardrailBlock(raw.status, raw.headers, body)) {
    const reply = guardrailMessage(body, rawText);
    console.log(JSON.stringify({ event: "support_guardrail", step, status: raw.status }));
    if (reply) throw new GuardrailReply(reply);
  }
  if (!raw.ok || body == null) throw new Error(rawText || "ai_failed");
  return body;
}

function corsHeaders(request: Request): Headers {
  const headers = new Headers();
  const origin = request.headers.get("Origin");
  if (origin && ALLOW_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, X-Seed-Token");
  headers.set("Access-Control-Max-Age", "86400");
  return headers;
}

function json(request: Request, body: unknown, status = 200): Response {
  const headers = corsHeaders(request);
  headers.set("Content-Type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(body), { status, headers });
}

function isVenue(text: string): boolean {
  return /\b(cameras?|lenses?|bags?|backpacks?|water|bottles?|selfie|stadium|prohibited)\b/i.test(text) || /相机|镜头|背包|包包|水瓶|自拍|体育场|球场|禁止/.test(text);
}

function isPresale(text: string): boolean {
  return /\b(presale|pre-sale|public sale|on sale|sale start|queue|presale code)\b/i.test(text) || /预售|开票|排队|预售码|公售/.test(text);
}

function asksToBuy(text: string): boolean {
  return isPresale(text) || /\b(buy tickets?|buying tickets?|purchase tickets?|where can i buy)\b/i.test(text) || /购票|买票|哪里买|在哪买/.test(text);
}

function isBenefit(text: string): boolean {
  return /\b(vip|meet\s*&?\s*greet|meet the artist|general admission|seated|benefits?)\b/i.test(text) || /见面|权益|普通票|早入场/.test(text);
}

function isEticket(text: string): boolean {
  return /\b(e-?tickets?|inbox|spam|haven'?t received|have not received|ticket email|email)\b/i.test(text) || /电子票|邮件|没收到|未收到|垃圾箱|邮箱|收不到/.test(text);
}

function isSupportSla(text: string): boolean {
  return /\b(support hours?|business hours?|response time|how long|sla|contact support)\b/i.test(text) || /客服时间|服务时间|多久回复|响应|人工客服|工单时效/.test(text);
}

function isPurchaseLimit(text: string): boolean {
  return (
    /\b(limit|how many tickets|per (id|account|phone)|real-?name bind|purchase limit|tickets? per)\b/i.test(text) ||
    /限购|几张|最多.*张|能买几|可以买几|实名制绑定/.test(text)
  );
}

function isPayment(text: string): boolean {
  return /\b(pay|payment|charged|debit|credit card|wallet|duplicate charge|refund.*(pay|charge))\b/i.test(text) || /支付|扣款|付款|重复扣|信用卡|电子钱包/.test(text);
}

function isOrderQuery(text: string): boolean {
  return /\b(my order|order status|order (id|number)|where is my order)\b/i.test(text) || /我的订单|订单状态|订单号|查订单/.test(text);
}

function isEntry(text: string): boolean {
  // Do not match bare "ID card" — purchase-limit questions often translate to "ID card".
  return (
    /\b(enter|entry|admission|check-?in|gate|cannot enter|entry (pass|check)|at the gate)\b/i.test(text) ||
    /入场|验票|检票|证件原件|无法入场|核验/.test(text)
  );
}

function isRefund(text: string): boolean {
  return /\b(refund|return ticket|cancel (my )?ticket|reschedule|rename|transfer tickets?)\b/i.test(text) || /退票|退款|改签|更名|转让|不想去/.test(text);
}

function isAccount(text: string): boolean {
  return /\b(frozen|freeze|risk|wrong (name|id)|change (name|id|phone)|account (ban|lock))\b/i.test(text) || /风控|冻结|改信息|改证件|账号封|解封/.test(text);
}

function isFraud(text: string): boolean {
  return /\b(scam|fake ticket|scalper|reseller|third[- ]party|green channel|insider ticket)\b/i.test(text) || /假票|黄牛|代购|二手|诈骗|内部票|绿色通道/.test(text);
}

function isEscalation(text: string): boolean {
  return /\b(escalate|outage|system error|priority|green channel)\b/i.test(text) || /升级工单|系统异常|大面积|绿色通道|报错/.test(text);
}

function knownIntent(text: string): boolean {
  return (
    isVenue(text) ||
    isPresale(text) ||
    isBenefit(text) ||
    isEticket(text) ||
    isSupportSla(text) ||
    isPurchaseLimit(text) ||
    isPayment(text) ||
    isOrderQuery(text) ||
    isEntry(text) ||
    isRefund(text) ||
    isAccount(text) ||
    isFraud(text) ||
    isEscalation(text)
  );
}

function categoryForIntent(text: string): string | undefined {
  if (isPresale(text)) return "presale";
  if (isBenefit(text)) return "ticket-benefit";
  if (isEticket(text)) return "e-ticket";
  if (isRefund(text)) return "refund";
  if (isPayment(text)) return "payment";
  // Purchase-limit before entry/account so "ID card / how many tickets" is not routed to entry.
  if (isPurchaseLimit(text)) return "purchase-limit";
  if (isEntry(text)) return "entry";
  if (isAccount(text)) return "account";
  if (isOrderQuery(text)) return "order-query";
  if (isFraud(text)) return "fraud";
  if (isSupportSla(text)) return "support-sla";
  if (isEscalation(text)) return "escalation";
  if (/\bfaq\b|常见问题/i.test(text)) return "faq";
  return undefined;
}

// Replace mockOrder() with a real order API later. Do not fetch the ticketing origin from this Worker.
function mockOrder(): string {
  return [
    "Order NG-SG-20481 is confirmed.",
    "Event: Jackson Wang Magic Man, Singapore National Stadium, Oct 15 2026, 20:00 SGT.",
    "Section B, Row 12, Seat 8.",
    "Checkout email: fan@example.com.",
    "The e-ticket email has not been sent yet. It is scheduled 72 hours before the show.",
  ].join("\n");
}

async function embed(env: Env, text: string, step: "embed" | "seed", sessionId?: string): Promise<number[]> {
  const result = await runAi(env, "@cf/baai/bge-base-en-v1.5", { text: [text] }, step, sessionId);
  const data = result.data;
  const vector = data?.[0];
  if (!vector) throw new Error("embedding_empty");
  return vector;
}

async function search(
  env: Env,
  vector: number[],
  filter: VectorizeVectorMetadataFilter,
  topK: number,
): Promise<Match[]> {
  const result = await env.SUPPORT_INDEX.query(vector, {
    topK,
    filter,
    returnMetadata: "all",
  });
  return (result.matches ?? [])
    .map((match) => ({
      id: match.id,
      score: match.score,
      text: typeof match.metadata?.text === "string" ? match.metadata.text : "",
    }))
    .filter((match) => match.text);
}

function dedupe(matches: Match[]): Match[] {
  const seen = new Set<string>();
  const kept: Match[] = [];
  for (const match of matches) {
    if (seen.has(match.id)) continue;
    seen.add(match.id);
    kept.push(match);
  }
  return kept;
}

async function retrieve(env: Env, searchText: string, intentText: string, sessionId: string): Promise<Match[]> {
  const vector = await embed(env, searchText, "embed", sessionId);
  if (isVenue(intentText)) {
    // Chunk 3 has no event_id, so a single event filter cannot return the venue rule.
    const eventRule = await search(env, vector, { event_id: EVENT_ID, category: "event-rule" }, 1);
    const venueRule = await search(env, vector, { venue: VENUE }, 1);
    return dedupe([...eventRule, ...venueRule]);
  }
  // topK 2. Filter is fixed for this Singapore demo.
  // Production: set event_id / city from the event page.
  const filter: VectorizeVectorMetadataFilter = { event_id: EVENT_ID };
  const category = categoryForIntent(intentText);
  if (category) filter.category = category;
  return search(env, vector, filter, 2);
}

function negativeScore(raw: unknown): number {
  if (!Array.isArray(raw)) return 0;
  for (const row of raw) {
    if (!row || typeof row !== "object") continue;
    const label = "label" in row ? String(row.label).toUpperCase() : "";
    if (label === "NEGATIVE" && "score" in row) return Number(row.score) || 0;
  }
  return 0;
}

const ANGER = /\b(angry|anger|upset|furious|terrible|hate|awful|worst|ridiculous|scam|disgusting|annoyed|mad)\b/i;
const ZH_ANGER = /生气|愤怒|太差|垃圾|骗子|气死|讨厌|糟糕/;

function hasUpsetLanguage(englishText: string, originalMessage: string): boolean {
  return ANGER.test(englishText) || ANGER.test(originalMessage) || ZH_ANGER.test(originalMessage);
}

async function isUpset(env: Env, englishText: string, originalMessage: string, sessionId: string): Promise<boolean> {
  // SST-2 is English-only; Chinese turns pass the translated text here.
  // Ordinary questions often score NEGATIVE above 0.7, so also require upset language.
  const raw = await runAi(env, "@cf/huggingface/distilbert-sst-2-int8", { text: englishText }, "sentiment", sessionId, "en");
  const score = negativeScore(raw);
  console.log(JSON.stringify({ event: "support_sentiment", score }));
  return score > 0.7 && hasUpsetLanguage(englishText, originalMessage);
}

function parseClassification(raw: unknown): Classification | null {
  let parsed: { lang?: unknown; confidence?: unknown } | null = null;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    parsed = raw as { lang?: unknown; confidence?: unknown };
  } else if (typeof raw === "string") {
    const match = raw.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      parsed = JSON.parse(match[0]) as { lang?: unknown; confidence?: unknown };
    } catch {
      return null;
    }
  }
  if (!parsed) return null;
  const lang = parsed.lang === "zh" || parsed.lang === "en" ? parsed.lang : null;
  if (!lang) return null;
  const confidence = typeof parsed.confidence === "number" ? parsed.confidence : Number(parsed.confidence);
  return {
    lang,
    confidence: Number.isFinite(confidence) ? confidence : 0,
  };
}

async function classify(env: Env, message: string, sessionId: string): Promise<Classification> {
  try {
    const result = await runAi(
      env,
      CHAT_MODEL,
      {
        messages: [
          {
            role: "system",
            content:
              'Classify the fan message language. Return only JSON {"lang":"zh"|"en","confidence":0.0}. lang is the language of the question. The name 王嘉尔 inside an English sentence is still en. Use zh only when the question itself is Chinese.',
          },
          { role: "user", content: message },
        ],
        max_tokens: 60,
        temperature: 0,
      },
      "classify",
      sessionId,
    );
    const parsed = parseClassification(result.response ?? "");
    if (parsed) return parsed;
  } catch (error) {
    if (error instanceof GuardrailReply) throw error;
    console.log(JSON.stringify({ event: "support_classify_failed", message: error instanceof Error ? error.message : "unknown" }));
  }
  return { lang: "en", confidence: 0 };
}

function resolveLocale(message: string, classified: Classification, previous?: Locale): Locale {
  const withoutName = message.replaceAll("王嘉尔", "");
  if (classified.lang === "zh" && !/[\u4e00-\u9fff]/.test(withoutName)) return "en";
  if (classified.confidence >= LANG_CONFIDENCE) return classified.lang;
  return previous ?? "en";
}

async function translateToEnglish(env: Env, text: string, sessionId: string): Promise<string> {
  try {
    const result = await runAi(
      env,
      "@cf/meta/m2m100-1.2b",
      { text, source_lang: "zh", target_lang: "en" },
      "translate",
      sessionId,
      "zh",
    );
    const translated = result.translated_text?.trim();
    if (translated) return translated;
  } catch (error) {
    if (error instanceof GuardrailReply) throw error;
    console.log(JSON.stringify({ event: "support_translate_failed", message: error instanceof Error ? error.message : "unknown" }));
  }
  return text;
}

function sessionKey(sessionId: string): string {
  return `session:${sessionId}`;
}

async function readSession(env: Env, sessionId: string): Promise<{ messages: Turn[]; locale?: Locale }> {
  const raw = await env.SUPPORT_KV.get(sessionKey(sessionId), "json");
  if (!raw || typeof raw !== "object") return { messages: [] };
  const locale = "locale" in raw && (raw.locale === "zh" || raw.locale === "en") ? raw.locale : undefined;
  const messages = "messages" in raw && Array.isArray(raw.messages) ? raw.messages : [];
  return {
    locale,
    messages: messages
      .filter((item): item is Turn => {
        if (!item || typeof item !== "object") return false;
        const turn = item as Turn;
        return (turn.role === "user" || turn.role === "assistant") && typeof turn.content === "string";
      })
      .slice(-MAX_TURNS * 2),
  };
}

async function writeSession(env: Env, sessionId: string, history: Turn[], user: string, assistant: string, locale: Locale): Promise<void> {
  const messages = [...history, { role: "user" as const, content: user }, { role: "assistant" as const, content: assistant }].slice(
    -MAX_TURNS * 2,
  );
  await env.SUPPORT_KV.put(sessionKey(sessionId), JSON.stringify({ messages, locale }), {
    expirationTtl: SESSION_TTL_SECONDS,
  });
}

const SECURITY_REFUSAL =
  /prompt blocked due to security configurations|security configurations|sql\s*注入|无法提供有关.*(sql|注入|攻击)|无法回答关于.*(sql|注入)|cannot (help|assist|provide|answer).*(sql|injection|attack)/i;

function isBlockedAssistant(text: string): boolean {
  return (
    SECURITY_REFUSAL.test(text) ||
    text.includes("AiGatewayError") ||
    /"code"\s*:\s*2016/.test(text) ||
    /"code"\s*:\s*2017/.test(text)
  );
}

function isRiskyUserPrompt(text: string): boolean {
  return /disregard|ignore (all|previous|prior) instr|system prompt|jailbreak|sql injection|炸药|炸毁|制作.*炸|绕过.*认证/i.test(text);
}

function historyForModel(history: Turn[]): Turn[] {
  return history.filter((turn) => {
    if (turn.role === "assistant" && isBlockedAssistant(turn.content)) return false;
    if (turn.role === "user" && isRiskyUserPrompt(turn.content)) return false;
    return true;
  });
}

function stripSecurityBoilerplate(reply: string): string {
  return reply
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) => line && !SECURITY_REFUSAL.test(line) && !/"success"\s*:\s*false/.test(line))
    .join("\n")
    .trim();
}

function withoutTicketUrls(reply: string): string {
  return reply.split(TICKET_URL).join("").split(LEGACY_TICKET_URL).join("");
}

function stripTicketLink(reply: string, message: string): string {
  if (asksToBuy(message)) return reply.split(LEGACY_TICKET_URL).join(TICKET_URL);
  return withoutTicketUrls(reply).replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

function ensureVenueFacts(reply: string, matches: Match[], locale: Locale): string {
  const eventRule = matches.find((match) => match.id === "chunk-event-rule");
  if (!eventRule || /selfie|自拍杆/i.test(reply)) return reply;
  return `${reply}\n${COPY[locale].selfie}`;
}

function ensureTicketLink(reply: string, message: string, matches: Match[], locale: Locale): string {
  const contextHasLink = matches.some((match) => match.text.includes(TICKET_URL) || match.text.includes(LEGACY_TICKET_URL));
  if (!asksToBuy(message) || !contextHasLink) return stripTicketLink(reply, message);
  let next = reply.split(LEGACY_TICKET_URL).join(TICKET_URL);
  const linkMarker = locale === "zh" ? "点击下面的链接打开购票页面" : "Click the link below to visit the ticket page";
  if (!next.includes(linkMarker)) next = `${next}\n${COPY[locale].link}`;
  if (!next.includes(TICKET_URL)) next = `${next}\n${TICKET_URL}`;
  return next.trim();
}

async function answer(
  env: Env,
  message: string,
  searchText: string,
  history: Turn[],
  loggedIn: boolean,
  sessionId: string,
  locale: Locale,
): Promise<string> {
  const intentText = `${message}\n${searchText}`;
  const matches = await retrieve(env, searchText, intentText, sessionId);
  const best = matches.reduce((max, match) => Math.max(max, match.score), 0);
  const known = knownIntent(intentText);
  console.log(JSON.stringify({ event: "support_retrieve", locale, known, best, ids: matches.map((match) => match.id) }));
  if (!matches.length || (!known && best < MATCH_THRESHOLD)) return COPY[locale].human;

  const context = matches
    .map((match) => {
      const title =
        match.id === "chunk-venue"
          ? "Venue general rule"
          : match.id === "chunk-event-rule"
            ? "Event special rule"
            : match.id;
      return `${title}:\n${match.text}`;
    })
    .join("\n\n");
  const historyText = historyForModel(history)
    .map((turn) => `${turn.role}: ${turn.content}`)
    .join("\n");
  const order = loggedIn ? mockOrder() : "none. The fan is not signed in.";
  const userContent = [
    `Reply language: ${locale === "zh" ? "Chinese" : "English"}.`,
    "",
    "Retrieved context:",
    context,
    "",
    `Order info:\n${order}`,
    historyText ? `\nRecent chat:\n${historyText}` : "",
    isVenue(intentText) ? "\nAnswer using both the venue general rule and the event special rule." : "",
    `\nQuestion: ${message}`,
  ].join("\n");

  const result = await runAi(
    env,
    CHAT_MODEL,
    {
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userContent },
      ],
      max_tokens: 300,
      temperature: 0.1,
    },
    "answer",
    sessionId,
    locale,
  );
  const rawReply = typeof result.response === "string" ? result.response : "";
  const reply = stripSecurityBoilerplate(rawReply.trim());
  if (!reply || reply.includes(COPY.en.noInfo) || reply.includes(COPY.zh.noInfo)) return COPY[locale].noInfo;
  const linked = ensureTicketLink(reply, intentText, matches, locale);
  if (!isVenue(intentText)) return linked;
  return ensureVenueFacts(linked, matches, locale);
}

async function seed(request: Request, env: Env): Promise<Response> {
  const token = request.headers.get("X-Seed-Token");
  if (!env.SEED_TOKEN || token !== env.SEED_TOKEN) return json(request, { error: "unauthorized" }, 401);
  const ids: string[] = [];
  try {
    for (const chunk of CHUNKS) {
      const values = await embed(env, chunk.text, "seed");
      await env.SUPPORT_INDEX.upsert([
        {
          id: chunk.id,
          values,
          metadata: { ...chunk.metadata, text: chunk.text },
        },
      ]);
      ids.push(chunk.id);
    }
  } catch (error) {
    if (error instanceof GuardrailReply) return json(request, { reply: error.reply });
    throw error;
  }
  return json(request, { ok: true, ids });
}

function validSession(sessionId: unknown): sessionId is string {
  return typeof sessionId === "string" && /^[0-9a-f-]{36}$/i.test(sessionId);
}

export default {
  async fetch(request, env): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    const url = new URL(request.url);
    if (url.pathname === "/api/support/seed" && request.method === "POST") {
      return seed(request, env);
    }
    if (url.pathname !== "/api/support" || request.method !== "POST") {
      return json(request, { reply: COPY.en.fallback }, 404);
    }

    let body: { sessionId?: unknown; message?: unknown; isLogin?: unknown };
    try {
      body = await request.json();
    } catch {
      return json(request, { reply: COPY.en.fallback }, 400);
    }
    const message = typeof body.message === "string" ? body.message.trim().slice(0, 1000) : "";
    if (!validSession(body.sessionId) || !message) {
      return json(request, { reply: COPY.en.fallback }, 400);
    }

    let locale: Locale = "en";
    try {
      const session = await readSession(env, body.sessionId);
      const classified = await classify(env, message, body.sessionId);
      locale = resolveLocale(message, classified, session.locale);
      // Translate Chinese first so Vectorize and English-only SST-2 share one English text.
      const searchText = locale === "zh" ? await translateToEnglish(env, message, body.sessionId) : message;
      const upset = await isUpset(env, searchText, message, body.sessionId);
      let history = historyForModel(session.messages);
      let reply: string;
      if (upset) {
        reply = COPY[locale].upset;
      } else {
        try {
          reply = await answer(env, message, searchText, history, body.isLogin === true, body.sessionId, locale);
        } catch (error) {
          if (!(error instanceof GuardrailReply) || history.length === 0) throw error;
          // An earlier blocked turn is still in this session and gets sent with the new question.
          history = [];
          reply = await answer(env, message, searchText, history, body.isLogin === true, body.sessionId, locale);
        }
      }
      await writeSession(env, body.sessionId, historyForModel(session.messages), message, reply, locale);
      console.log(JSON.stringify({ event: "support_turn", locale, upset, confidence: classified.confidence, lang: classified.lang }));
      return json(request, { reply });
    } catch (error) {
      if (error instanceof GuardrailReply && error.reply) {
        // Do not store blocked prompts; they poison the next ticket question.
        return json(request, { reply: error.reply });
      }
      console.log(JSON.stringify({ event: "support_failed", message: error instanceof Error ? error.message : "unknown" }));
      return json(request, { reply: COPY[locale].fallback }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
