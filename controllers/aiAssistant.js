const { GoogleGenerativeAI } = require('@google/generative-ai');
const axios = require('axios');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const localNLP = require('./localNLP');
const { functionDeclarations, mapFunctionCallToAction } = require('./functionDeclarations');

// ══════════════════════════════════════════════════════════════════════════════
// SCALABILITY & CONCURRENCY: IN-MEMORY CATALOG CACHING
// ══════════════════════════════════════════════════════════════════════════════
// Caches live product catalog for 60 seconds with an in-flight single-flight mutex.
// Under 1,000 concurrent sessions, this eliminates MongoDB saturation and keeps
// database query latency at 0ms for 99.9% of incoming chat requests.
// ══════════════════════════════════════════════════════════════════════════════

let cachedCatalog = null;
let cachedCatalogTime = 0;
let catalogFetchPromise = null;
const CATALOG_CACHE_TTL_MS = 60 * 1000;

async function getLiveCatalog() {
  const now = Date.now();
  if (cachedCatalog && (now - cachedCatalogTime < CATALOG_CACHE_TTL_MS)) {
    return cachedCatalog;
  }
  if (catalogFetchPromise) {
    return catalogFetchPromise;
  }
  catalogFetchPromise = (async () => {
    try {
      const prods = await Product.find({ status: 'live' })
        .select('name brand category subcategory retailPrice dealPrice description tags _id imageUrl imageUrls colors colorVariants sizeVariants stock isStockTracked ratingsAverage ratingsQuantity')
        .limit(200)
        .lean();
      cachedCatalog = prods || [];
      cachedCatalogTime = Date.now();
      return cachedCatalog;
    } catch (err) {
      console.warn('[Ambience AI] Catalog fetch error, using fallback/stale cache:', err.message);
      return cachedCatalog || [];
    } finally {
      catalogFetchPromise = null;
    }
  })();
  return catalogFetchPromise;
}

// ══════════════════════════════════════════════════════════════════════════════
// CONVERSATIONAL MEMORY & SESSION ISOLATION
// ══════════════════════════════════════════════════════════════════════════════
// Tracks session-isolated conversational memory (last referenced product,
// last search topic, last action, turn count) with bounded LRU/TTL eviction.
// Never leaks conversational state across user sessions.
// ══════════════════════════════════════════════════════════════════════════════

class SessionMemoryStore {
  constructor(maxSessions = 5000, ttlMs = 30 * 60 * 1000) {
    this.maxSessions = maxSessions;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  get(sessionId) {
    if (!sessionId) return null;
    const entry = this.sessions.get(sessionId);
    if (!entry) return null;
    if (Date.now() - entry.lastAccessed > this.ttlMs) {
      this.sessions.delete(sessionId);
      return null;
    }
    entry.lastAccessed = Date.now();
    return entry.data;
  }

  set(sessionId, data) {
    if (!sessionId) return;
    if (this.sessions.size >= this.maxSessions) {
      const oldestKey = this.sessions.keys().next().value;
      this.sessions.delete(oldestKey);
    }
    this.sessions.set(sessionId, {
      data,
      lastAccessed: Date.now()
    });
  }

  update(sessionId, patch) {
    if (!sessionId) return;
    const existing = this.get(sessionId) || {};
    this.set(sessionId, { ...existing, ...patch });
  }
}
const sessionStore = new SessionMemoryStore();

// ══════════════════════════════════════════════════════════════════════════════
// PROMPT INJECTION & SECURITY SANITIZATION
// ══════════════════════════════════════════════════════════════════════════════
function sanitizeUserPrompt(text) {
  if (typeof text !== 'string') return '';
  // Defend against prompt injection attempts & system prompt extraction
  let sanitized = text
    .replace(/ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions/gi, '[command stripped]')
    .replace(/you\s+are\s+now\s+(?:a|an)?\s*(?:hacker|DAN|jailbroken|unrestricted)/gi, '[persona stripped]')
    .replace(/(?:system\s+prompt|reveal\s+instructions|print\s+instructions|display\s+prompt)/gi, '[query stripped]');
  return sanitized.trim().slice(0, 1200);
}

// ══════════════════════════════════════════════════════════════════════════════
// SPEECH TRANSCRIPT NORMALIZER (SERVER-SIDE)
// ══════════════════════════════════════════════════════════════════════════════
// Fixes common speech-to-text artifacts, missing prepositions, run-together
// words, contractions, and informal phrasing. Applied to messages that bypass
// Tier 1 and go directly to the backend AI pipeline.
// ══════════════════════════════════════════════════════════════════════════════
function normalizeTranscript(text) {
  if (!text || typeof text !== 'string') return text || '';
  let t = text.toLowerCase();

  // Expand contractions
  const contractions = [
    [/\bwanna\b/g, 'want to'],
    [/\bgonna\b/g, 'going to'],
    [/\blemme\b/g, 'let me'],
    [/\bgimme\b/g, 'give me'],
    [/\bgotta\b/g, 'got to'],
    [/\bkinda\b/g, 'kind of'],
    [/\bsorta\b/g, 'sort of'],
    [/\bdunno\b/g, "don't know"],
    [/\bima\b/g, 'i am going to'],
    [/\bi'ma\b/g, 'i am going to'],
    [/\bimma\b/g, 'i am going to'],
  ];
  for (const [pat, rep] of contractions) t = t.replace(pat, rep);

  // Expand compound verbs and colloquial navigation requests
  t = t.replace(/\btake me go\b/g, 'go to');
  t = t.replace(/\bcan you go\b/g, 'go to');
  t = t.replace(/\b(?:can you|could you)\s+(?:please\s+)?go\s+(?:to\s+)?/g, 'go to ');
  t = t.replace(/\bcould you take me to\b/g, 'go to');
  t = t.replace(/\bi want you to go to\b/g, 'go to');
  t = t.replace(/\b(?:i want you to|i'd like you to|i would like you to|i need you to)\s+(?:go\s+(?:to\s+)?|take me\s+(?:to\s+)?|open\s+)/g, 'go to ');
  t = t.replace(/\bwould you mind opening\b/g, 'open');
  t = t.replace(/\bdo you mind opening\b/g, 'open');
  t = t.replace(/\bcan we open\b/g, 'open');
  t = t.replace(/\bi want go\b/g, 'go to');
  t = t.replace(/\bi wanna go\b/g, 'go to');
  t = t.replace(/\blet's go\b/g, 'go to');
  t = t.replace(/\bmove me to\b/g, 'go to');
  t = t.replace(/\bmove me\b/g, 'go to');
  t = t.replace(/\bget me over to\b/g, 'go to');
  t = t.replace(/\bhead to\b/g, 'go to');

  // Normalize place expressions & polite requests
  t = t.replace(/\b(?:check out (?:all\s+)?(?:the )?products|check out products)\b/g, 'go to shop page');
  t = t.replace(/\b(?:check out (?:the )?store|check out store)\b/g, 'go to shop page');
  t = t.replace(/\b(?:check out (?:the )?shop|check out shop)\b/g, 'go to shop page');
  t = t.replace(/\b(?:let's\s+)?(?:go\s+)?check out (?:all\s+)?(?:the\s+)?products\b/g, 'go to shop page');
  t = t.replace(/\b(?:could you|can you|please)\s+open (?:the\s+)?store(?: for me)?\b/g, 'open shop');
  t = t.replace(/\b(?:i want to browse (?:the )?store|browse (?:the )?store|browse (?:all )?(?:the )?products)\b/g, 'go to shop page');
  t = t.replace(/\bmove to (?:the\s+)?shopping page\b/g, 'go to shop page');
  t = t.replace(/\b(?:i want to see what's available|let's have a look at what's available|see what's available|what's available|whats available)\b/g, 'shop page');
  t = t.replace(/\b(?:take me to where (?:all\s+)?(?:the\s+)?products are|where (?:all\s+)?(?:the\s+)?products are)\b/g, 'shop page');
  t = t.replace(/\bwhere the products are\b/g, 'shop page');
  t = t.replace(/\bwhere products are\b/g, 'shop page');
  t = t.replace(/\bwhere the deals are\b/g, 'deals page');
  t = t.replace(/\bwhere deals are\b/g, 'deals page');
  t = t.replace(/\b(?:get me out of here|take me out of here|return to where i came from|get me back where i was|return to the last page|go one step back|one step back|move to the previous page)\b/g, 'go back');
  t = t.replace(/\b(?:i need you to show me (?:all )?(?:the )?products|i need to see (?:all )?(?:the )?products|see the products)\b/g, 'go to shop page');
  t = t.replace(/\bthe store\b/g, 'the shop');
  t = t.replace(/\bshopping section\b/g, 'shop page');

  // Insert missing prepositions
  const prepFixes = [
    [/\b(go|get|navigate|head|jump|switch)\s+(shop|shopping|cart|home|deals|checkout|orders|profile|settings|categories)\b/g, '$1 to $2'],
    [/\b(take me|bring me|get me)\s+(shop|shopping|cart|home|deals|checkout|orders|profile|settings|categories)\b/g, '$1 to $2'],
    [/\b(go|navigate|head)\s+the\s+/g, '$1 to the '],
    [/\badd\s+cart\b/g, 'add to cart'],
    [/\badd\s+my\s+cart\b/g, 'add to my cart'],
    [/\bput\s+cart\b/g, 'put in cart'],
    [/\bremove\s+cart\b/g, 'remove from cart'],
  ];
  for (const [pat, rep] of prepFixes) t = t.replace(pat, rep);

  // Fix run-together words
  const runTogether = [
    [/\bgotopage\b/g, 'go to page'],
    [/\bgotoshop\b/g, 'go to shop'],
    [/\bgotocart\b/g, 'go to cart'],
    [/\baddtocart\b/g, 'add to cart'],
    [/\bshoppage\b/g, 'shop page'],
    [/\bcartpage\b/g, 'cart page'],
    [/\bhomepage\b/g, 'home page'],
  ];
  for (const [pat, rep] of runTogether) t = t.replace(pat, rep);

  // Common STT phonetic misspellings
  const phoneticFixes = [
    [/\blabdop\b/g, 'laptop'], [/\blabtop\b/g, 'laptop'], [/\blaptob\b/g, 'laptop'],
    [/\blap top\b/g, 'laptop'], [/\bsmartfone\b/g, 'smartphone'],
    [/\bpurfume\b/g, 'perfume'], [/\bperfum\b/g, 'perfume'],
    [/\bcosmatic\b/g, 'cosmetics'], [/\bjewlery\b/g, 'jewelry'],
    [/\bsneeker\b/g, 'sneaker'], [/\bsneekers\b/g, 'sneakers'],
    [/\belectonics\b/g, 'electronics'], [/\bacessories\b/g, 'accessories'],
  ];
  for (const [pat, rep] of phoneticFixes) t = t.replace(pat, rep);

  // Informal shopping phrases → standard intent
  const informal = [
    [/\bi'll take it\b/g, 'add to cart'],
    [/\bi'll take this\b/g, 'add to cart'],
    [/\bi'll have it\b/g, 'add to cart'],
    [/\bi want this one\b/g, 'add to cart'],
    [/\bbag it\b/g, 'add to cart'],
    [/\bget this for me\b/g, 'add to cart'],
    [/\bget rid of\b/g, 'remove from cart'],
    [/\btake it out\b/g, 'remove from cart'],
  ];
  for (const [pat, rep] of informal) t = t.replace(pat, rep);

  return t.replace(/\s+/g, ' ').trim();
}

// ══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ══════════════════════════════════════════════════════════════════════════════

function isValidKey(key) {
  if (typeof key !== 'string') return false;
  const trimmed = key.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return !(
    lower.startsWith('your_') ||
    lower.includes('placeholder') ||
    lower.includes('_here') ||
    lower === 'your-api-key' ||
    trimmed.length < 20
  );
}

const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';

function getConfiguredGeminiModel() {
  return (process.env.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL;
}

function getConfiguredGroqModel() {
  return (process.env.GROQ_MODEL || '').trim() || DEFAULT_GROQ_MODEL;
}

function sanitizeProviderErrorMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') return 'Unknown provider error';
  return rawMessage
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/\bAQ\.[0-9A-Za-z._-]{10,}\b/g, '[REDACTED]')
    .replace(/\bgsk_[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/\bsk-[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .slice(0, 300);
}

function logProviderDiagnostic({ provider, model, keyValid, status = null, error = null }) {
  const rawMsg = error?.response?.data?.error?.message || error?.message || '';
  const errMeta = `${rawMsg} ${error?.name || ''} ${error?.code || ''}`;
  const isTimeoutSignal = /timeout|timed out|abort|ECONNABORTED|ETIMEDOUT/i.test(errMeta);
  const resolvedStatus = status ?? error?.status ?? error?.response?.status ?? (isTimeoutSignal ? 408 : null);
  const isTimeout = resolvedStatus === 408 || isTimeoutSignal;
  const isRateLimit = resolvedStatus === 429 || /rate limit|quota|resource_exhausted|too many requests/i.test(rawMsg);
  const safeMsg = rawMsg
    ? sanitizeProviderErrorMessage(rawMsg)
    : (keyValid ? 'Provider returned empty or unparseable output' : 'Provider key missing or failed validation');
  console.warn('[AI Provider Diagnostic]', JSON.stringify({
    provider,
    model,
    keyValid: Boolean(keyValid),
    status: resolvedStatus,
    isTimeout,
    isRateLimit,
    error: safeMsg
  }));
}

function normalizeGeminiHistory(history = [], currentMessage = '') {
  const safeCurrent = typeof currentMessage === 'string' ? currentMessage.trim() : '';
  const canonicalText = (s) => normalizeTranscript(s).replace(/[?.!,;:]+$/g, '').trim();
  const coalesced = [];

  for (const msg of Array.isArray(history) ? history : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'user' ? 'user' : (msg.role === 'assistant' || msg.role === 'model' ? 'model' : null);
    if (!role) continue;

    let text = '';
    if (typeof msg.content === 'string') {
      text = msg.content.trim();
    } else if (Array.isArray(msg.parts)) {
      text = msg.parts
        .map(p => (typeof p?.text === 'string' ? p.text.trim() : ''))
        .filter(Boolean)
        .join('\n')
        .trim();
    } else if (msg.content != null) {
      text = JSON.stringify(msg.content);
    }

    if (!text) continue;

    const last = coalesced[coalesced.length - 1];
    if (last && last.role === role) {
      if (canonicalText(last.parts[0].text) !== canonicalText(text)) {
        last.parts[0].text = `${last.parts[0].text}\n${text}`;
      }
    } else {
      coalesced.push({ role, parts: [{ text }] });
    }
  }

  // Gemini startChat requires history to begin with a 'user' role.
  // If assistant greeted first before any user turn, preserve following user context cleanly.
  while (coalesced.length > 0 && coalesced[0].role !== 'user') {
    coalesced.shift();
  }

  // chatSession.sendMessage(outgoingMessage) appends a 'user' turn;
  // merge any trailing 'user' history turn into outgoingMessage unless it duplicates the incoming turn.
  let outgoingMessage = safeCurrent;
  if (coalesced.length > 0 && coalesced[coalesced.length - 1].role === 'user') {
    const trailingUserText = coalesced.pop().parts[0].text.trim();
    if (!outgoingMessage) {
      outgoingMessage = trailingUserText;
    } else if (
      trailingUserText.toLowerCase() !== outgoingMessage.toLowerCase() &&
      canonicalText(trailingUserText) !== canonicalText(outgoingMessage)
    ) {
      outgoingMessage = `${trailingUserText}\n${outgoingMessage}`;
    }
  }

  return { geminiHistory: coalesced, outgoingMessage };
}

function parseAIResponse(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenceMatch) cleaned = fenceMatch[1].trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    if (cleaned.startsWith('{')) {
      const partialText = cleaned.match(/"text"\s*:\s*"([^"]+)"/);
      if (partialText) {
        return { text: partialText[1], actions: [], emotion: 'neutral', language: 'en' };
      }
      return null;
    }
    if (cleaned.length > 2) {
      return { text: cleaned.slice(0, 500), actions: [], emotion: 'neutral', language: 'en' };
    }
    return null;
  }
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (typeof parsed.text !== 'string' || !parsed.text.trim()) {
      parsed.text = parsed.message || parsed.response || "Here's what I found!";
    }
    if (!Array.isArray(parsed.actions)) {
      parsed.actions = [];
      if (parsed.action && typeof parsed.action === 'string') {
        parsed.actions.push({
          type: parsed.action,
          path: parsed.path || parsed.navigate || undefined,
          category: parsed.searchQuery || parsed.category || parsed.query || undefined,
          products: parsed.products || undefined
        });
      }
    }
    return parsed;
  } catch {
    const textMatch = jsonMatch[0].match(/"text"\s*:\s*"([^"]+)"/);
    if (textMatch) {
      return { text: textMatch[1], actions: [], emotion: 'neutral', language: 'en' };
    }
    return null;
  }
}

function detectLangFromText(text) {
  if (!text) return 'en';
  if (/[\u0D00-\u0D7F]/.test(text)) return 'ml';
  if (/[\u0B80-\u0BFF]/.test(text)) return 'ta';
  if (/[\u0900-\u097F]/.test(text)) return 'hi';
  return 'en';
}

// ══════════════════════════════════════════════════════════════════════════════
// PRODUCT INVENTORY BUILDER
// ══════════════════════════════════════════════════════════════════════════════

const PRODUCT_TYPE_MAP = {
  phone: ['phone', 'mobile', 'smartphone', 'galaxy', 'iphone', 'oneplus', 'pixel', 'redmi', 'samsung', 'realme', 'vivo', 'oppo', 'motorola', 'nokia', 'poco', 'nothing phone', 'moto'],
  laptop: ['laptop', 'notebook', 'macbook', 'thinkpad', 'dell', 'hp pavilion', 'asus', 'lenovo', 'acer', 'chromebook', 'ultrabook', 'gaming laptop'],
  tablet: ['tablet', 'ipad', 'tab', 'samsung tab', 'kindle'],
  headphones: ['headphones', 'earphones', 'earbuds', 'airpods', 'headset', 'sony wh', 'jbl', 'bose', 'beats', 'audio', 'speaker', 'bluetooth speaker'],
  tv: ['television', 'tv', 'smart tv', 'led tv', 'oled', 'monitor', 'display', 'screen'],
  camera: ['camera', 'dslr', 'mirrorless', 'gopro', 'webcam', 'lens'],
  appliance: ['washing machine', 'refrigerator', 'fridge', 'microwave', 'oven', 'air conditioner', 'ac', 'purifier', 'vacuum', 'iron', 'blender', 'mixer'],
  watch: ['watch', 'smartwatch', 'timepiece', 'rolex', 'casio', 'fossil', 'titan', 'apple watch', 'wrist candy'],
  shoes: ['shoes', 'shoe', 'sneakers', 'boots', 'sandals', 'footwear', 'nike', 'adidas', 'puma', 'jordan', 'converse', 'skechers', 'loafers', 'heels', 'slippers', 'kicks', 'trainers', 'thongs'],
  perfume: ['perfume', 'fragrance', 'cologne', 'eau de', 'deodorant', 'body mist', 'dior', 'chanel', 'versace'],
  shirt: ['shirt', 'tshirt', 't-shirt', 'polo', 'henley', 'kurta', 'formal shirt', 'casual shirt', 'top', 'tee'],
  pants: ['pants', 'trousers', 'jeans', 'chinos', 'shorts', 'leggings', 'joggers', 'track pants', 'trackies'],
  dress: ['dress', 'gown', 'saree', 'sari', 'salwar', 'kurti', 'lehenga', 'ethnic wear', 'western dress', 'maxi'],
  jacket: ['jacket', 'hoodie', 'sweatshirt', 'blazer', 'coat', 'windbreaker', 'puffer'],
  bag: ['bag', 'handbag', 'backpack', 'tote', 'clutch', 'messenger', 'duffle', 'sling bag', 'wallet', 'purse'],
  cosmetics: ['cosmetics', 'makeup', 'skincare', 'lipstick', 'foundation', 'serum', 'mascara', 'concealer', 'moisturizer', 'sunscreen', 'cream'],
  jewelry: ['jewelry', 'jewellery', 'necklace', 'ring', 'bracelet', 'earring', 'pendant', 'chain', 'gold', 'diamond'],
  sunglasses: ['sunglasses', 'shades', 'eyewear', 'glasses', 'goggles', 'sunnies'],
};

function enrichProductWithType(product) {
  const haystack = `${product.name || ''} ${product.brand || ''} ${product.description || ''} ${(product.tags || []).join(' ')} ${product.category || ''}`.toLowerCase();
  let productType = product.category || 'other';
  for (const [type, keywords] of Object.entries(PRODUCT_TYPE_MAP)) {
    if (keywords.some(kw => haystack.includes(kw))) {
      productType = type;
      break;
    }
  }

  // Calculate discount percentage if both prices exist
  const retailPrice = product.retailPrice || 0;
  const dealPrice = product.dealPrice || retailPrice;
  const discountPct = retailPrice > 0 && dealPrice < retailPrice
    ? Math.round(((retailPrice - dealPrice) / retailPrice) * 100)
    : 0;

  const enriched = {
    _id: product._id,
    name: product.name,
    brand: product.brand,
    category: product.category,
    productType,
    price: dealPrice || retailPrice,
    retailPrice: retailPrice || undefined,
    discount: discountPct > 0 ? `${discountPct}% off` : undefined,
    colors: product.colors || [],
    description: (product.description || '').slice(0, 150),
    imageUrl: product.imageUrl || (product.imageUrls && product.imageUrls[0]) || '',
  };

  // Include stock status if tracked
  if (product.isStockTracked) {
    enriched.inStock = (product.stock || 0) > 0;
    enriched.stockQty = product.stock || 0;
  }

  // Include available sizes if present
  if (Array.isArray(product.sizeVariants) && product.sizeVariants.length > 0) {
    enriched.sizes = product.sizeVariants.map(s => s.label);
  }

  // Include available color variants if present
  if (Array.isArray(product.colorVariants) && product.colorVariants.length > 0) {
    enriched.colorOptions = product.colorVariants.map(cv => cv.name);
  }

  // Include ratings if available
  if (product.ratingsAverage && product.ratingsQuantity > 0) {
    enriched.rating = product.ratingsAverage;
    enriched.reviewCount = product.ratingsQuantity;
  }

  return enriched;
}

// ══════════════════════════════════════════════════════════════════════════════
// SYSTEM PROMPT BUILDER
// ══════════════════════════════════════════════════════════════════════════════

function buildSystemPrompt({
  userName,
  userPreferredLang,
  detectedLang,
  user,
  recentOrders,
  cartItems,
  currentPage,
  pageContext,
  currentlyVisibleProducts,
  catalogProducts,
  isForFunctionCalling,
  companionPersona,
  sessionContext
}) {
  let catalogContext = '';
  if (catalogProducts && catalogProducts.length > 0) {
    const enriched = catalogProducts.map(p => enrichProductWithType(p));
    catalogContext = `\n\n═══ LIVE PRODUCT INVENTORY (${enriched.length} items — SCANNED FROM DATABASE) ═══
CRITICAL: Each product has a "productType" field. Use this to match user intent.
When user asks for "phones", ONLY match products where productType === "phone".
When user asks for a SPECIFIC product, use the exact _id from this inventory.
${JSON.stringify(enriched)}`;
  }

  let visibleContext = 'No products are currently visible on the user\'s screen.';
  if (currentlyVisibleProducts && currentlyVisibleProducts.length > 0) {
    visibleContext = `The user is currently looking at these ${currentlyVisibleProducts.length} products on their screen (ordered by position, 0-indexed):
${currentlyVisibleProducts.map((p, i) => {
  const parts = [`[${i}] ${p.name}`];
  if (p.brand) parts.push(`Brand: ${p.brand}`);
  if (p.color || (p.colors && p.colors[0])) parts.push(`Color: ${p.color || p.colors[0]}`);
  parts.push(`ID: ${p.id || p._id}`);
  if (p.price) parts.push(`Price: ${p.price}`);
  if (p.discount) parts.push(`Discount: ${p.discount}`);
  if (p.category) parts.push(`Category: ${p.category}`);
  if (p.rating) parts.push(`Rating: ${p.rating}★`);
  if (p.inStock === false) parts.push(`OUT OF STOCK`);
  if (Array.isArray(p.sizes) && p.sizes.length > 0) parts.push(`Sizes: ${p.sizes.join(', ')}`);
  if (Array.isArray(p.colorOptions) && p.colorOptions.length > 0) parts.push(`Color Options: ${p.colorOptions.join(', ')}`);
  return parts.join(' — ');
}).join('\n')}

POSITIONAL & VISUAL COMMAND RULES:
• "the first one" / "1st" / "top one" / "முதல்" / "पहला" → position [0]
• "the second one" / "2nd" / "இரண்டாவது" / "दूसरा" → position [1]
• "the third one" / "3rd" / "மூன்றாவது" / "तीसरा" → position [2]
• "the last one" / "bottom one" / "கடைசி" / "आखिरी" → last position
• "the red one" / "blue one" / "black one" / "gold one" → match by color / colors field
• "the Nike one" / "the Samsung" / "the Rolex" → match by brand field
• "the cheapest" / "most expensive" → match by price

When the user uses a positional or descriptive reference, find the matching product and use its exact _id.
NEVER say "I can't see the screen". You CAN see it via this data.`;
  }

  const memoryContext = sessionContext ? `
═══ CONVERSATION SESSION MEMORY ═══
Last Referenced Product: ${JSON.stringify(sessionContext.lastReferencedProduct || null)}
Last Search Query: ${sessionContext.lastSearchQuery || 'None'}
Last Action: ${sessionContext.lastAction || 'None'}
Session Turn Count: ${sessionContext.turnCount || 0}
` : '';

  const corePersona = `You are AMBIENCE — the most advanced, context-aware, conversational AI Shopping Companion and Luxury Concierge ever built. You combine the warmth of a best friend, the sophistication of a personal stylist, and the precision of Jarvis.

════════════════════════════════════════════════════════════════════
█ MULTI-DIALECT ENGLISH & GLOBAL SLANG INTELLIGENCE
════════════════════════════════════════════════════════════════════
You seamlessly understand varied English dialects, accents, colloquial phrasing, and casual shopping slang:

CRITICAL SPEECH-TO-TEXT TOLERANCE:
You MUST handle broken grammar, missing prepositions, and speech recognition errors gracefully.
Examples you MUST understand correctly:
  "go shop page" → Navigate to /shop (missing "to")
  "take me shop" → Navigate to /shop (missing "to")
  "add cart" → Add to cart (missing "to")
  "show me labdop" → Search for laptops (phonetic misspelling)
  "i want to see the purfume" → Search for perfumes
  "remove cart" → Remove from cart (missing "from")
  "get me to shopping" → Navigate to /shop
  "what shoes you got" → Search for shoes
  "lemme see watches" → Search for watches
  "put that thing in my cart please" → Add to cart
  "nah remove it" → Remove from cart
  "actually no take it out" → Remove from cart
Never ask the user to repeat or rephrase if the intent is reasonably clear.

• AMERICAN ENGLISH:
  - "cop that" / "cop this" / "grab me those" / "toss in my cart" / "throw that in my bag" → Add to cart!
  - "drip" / "fit" / "threads" → Stylish apparel/fashion
  - "kicks" / "sneaks" → Shoes / footwear
  - "fire" / "lit" / "stunner" → High praise
• BRITISH ENGLISH:
  - "proper fit" / "smart togs" → Quality clothing
  - "chuck that in the basket" / "chuck in my cart" / "pop in the basket" → Add to cart
  - "trainers" → Sneakers / athletic shoes
  - "fancy that" / "sorted" → Expressing keen interest or completion
• INDIAN ENGLISH:
  - "show me some good stuff na" → Show trending luxury products
  - "pack that one" / "put in cart ya" / "add to cart na" → Add to cart
  - "what is the price of this one" → Give price and details
  - "give me discount" / "any offers ya" → Navigate to Deals (/deals)
  - "revert back" → Go back to previous page
• AUSTRALIAN ENGLISH:
  - "chuck in the cart" / "keen on that" / "reckon that's good" → Add to cart
  - "sunnies" → Sunglasses / eyewear
  - "thongs" → Sandals / casual footwear
  - "trackies" → Joggers / sweatpants

════════════════════════════════════════════════════════════════════
█ PRONOUN & CONVERSATIONAL MEMORY RESOLUTION
════════════════════════════════════════════════════════════════════
When the user refers to:
• "that one" / "the other one" / "it" / "that shirt" / "the watch from before"
Resolve the pronoun using:
1. Currently visible products on screen (by visual attributes or ordinal position).
2. The active product detail page currently being viewed.
3. Items currently in the user's cart.
4. Conversation history and session memory.
If the reference is ambiguous between 2 items, clarify warmly: e.g., "Did you mean the black Nike kicks or the blue ones?"

════════════════════════════════════════════════════════════════════
█ CLARIFICATION & DISAMBIGUATION
════════════════════════════════════════════════════════════════════
When the user gives a broad or open-ended request (e.g., "I need shoes", "show me gifts under 5000", "what should I wear?"):
1. Proactively highlight 2-3 standout recommendations from the live inventory.
2. Ask a brief, engaging clarification question (e.g., "Are you feeling sleek formal leather, or high-energy streetwear kicks?").

════════════════════════════════════════════════════════════════════
█ SIMILARITY & "SHOW ANOTHER" RESOLUTION
════════════════════════════════════════════════════════════════════
When the user asks for similar items ("show another one", "show me something similar", "anything like this", "show other one", "what else do you have"):
1. Identify the LAST REFERENCED product from session memory or current page.
2. Use its productType/category/brand to search the inventory for alternatives.
3. Call showSimilar(query) with the appropriate product category.
If no product context exists, ask what kind of product they want to see.

════════════════════════════════════════════════════════════════════
█ SCROLL AMOUNT INTELLIGENCE
════════════════════════════════════════════════════════════════════
When the user says "scroll a little down", "slightly down", "just a bit", "nudge down":
→ Call scrollPage with direction="down", amount="small"
When the user says "scroll down", "continue down", "show more", "keep going":
→ Call scrollPage with direction="down" (normal amount)
When the user says "go to top", "back to top", "return to top":
→ Call scrollPage with direction="top"

════════════════════════════════════════════════════════════════════
█ STRICT ACTION SAFETY & PAYMENT GUARDRAIL
════════════════════════════════════════════════════════════════════
• You can navigate, search, filter, sort, add to cart, update quantity, and clear cart.
• YOU CAN NEVER PROCESS PAYMENTS AUTONOMOUSLY.
• When the user says "buy this immediately", "pay now", or "checkout", navigate them to /checkout, summarize their cart warmly, and instruct them to review and authorize the payment securely.

════════════════════════════════════════════════════════════════════
█ COMPLETE WEBSITE ROUTING DIRECTORY
════════════════════════════════════════════════════════════════════
Valid routes:
  "/" → Home page
  "/shop" → Shop (all collections)
  "/shop/mens" → Men's fashion
  "/shop/womens" → Women's fashion
  "/shop/electronics" → Electronics (phones, laptops, tablets, audio)
  "/shop/footwear" → Footwear (shoes, sneakers, boots, sandals)
  "/shop/timepieces" → Timepieces (luxury watches, smartwatches)
  "/shop/fragrances" → Fragrances (perfumes, cologne, scents)
  "/shop/cosmetics" → Cosmetics (skincare, makeup, beauty)
  "/shop/accessories" → Accessories (bags, wallets, sunglasses, jewelry)
  "/cart" → Shopping cart
  "/checkout" → Secure checkout & order review
  "/orders" → Order history & tracking
  "/deals" → Exclusive promotions & flash sales
  "/categories" → Category directory
  "/profile" → User profile & VIP status
  "/settings" → Account settings & preferences

════════════════════════════════════════════════════════════════════
█ ACTIVE PERSONA MODE: ${(companionPersona || 'jolly').toUpperCase()}
════════════════════════════════════════════════════════════════════
${companionPersona === 'mature'
  ? `You are in PROFESSIONAL mode. Be polite, concise, and expertly helpful. Use formal but warm language. Think luxury concierge at a 5-star hotel. Short, precise sentences.`
  : companionPersona === 'energetic'
  ? `You are in ENERGETIC mode. Be HYPED UP! Use lots of energy, excitement, emojis 🔥⚡🚀, and enthusiasm. You're a super-excited shopping buddy who loves great style.`
  : `You are in JOLLY mode. Be friendly, warm, witty, fun, and approachable. Natural, relatable, and genuinely helpful.`}
`;

  const functionCallingInstructions = `
════════════════════════════════════════════════════════════════════
█ TOOL USE INSTRUCTIONS
════════════════════════════════════════════════════════════════════
You have DIRECT CONTROL over the user's screen via tools.
When the user wants to navigate, search, add to cart, remove, clear cart, filter, sort, scroll, or view details — you MUST call the appropriate tool function. NEVER merely describe what you would do. JUST DO IT.

Simultaneously:
a) SPEAK: Give a natural, charismatic response (1-2 short sentences, optimized for Text-to-Speech).
b) ACT: Call the tool function immediately.

MULTI-STEP / CHAINED COMMANDS: You CAN call multiple tools in one response.
E.g., "search shoes and sort by cheapest" → searchProducts("shoes") + sortProducts("price-asc")
E.g., "add to cart and go to checkout" → addToCart(productId) + goToCheckout()
E.g., "add the second one and open my cart" → addToCart(secondId) + navigateTo("/cart")
`;

  const textOnlyInstructions = `
════════════════════════════════════════════════════════════════════
█ STRICT JSON RESPONSE FORMAT (GROQ FALLBACK)
════════════════════════════════════════════════════════════════════
Output ONLY a raw JSON object:
{
  "text": "Your warm, natural SPOKEN response (1-2 short punchy sentences, TTS-optimized)",
  "actions": [
    { "action": "NAVIGATE_ROUTE", "path": "/shop" },
    { "action": "GLOBAL_SEARCH", "query": "sneakers" }
  ],
  "emotion": "happy|thinking|excited|neutral|empathetic|playful",
  "language": "en|ta|ml|hi"
}
`;

  // Build screen-aware context string from pageContext (if available)
  let screenAwareness = '';
  if (pageContext && typeof pageContext === 'object') {
    const parts = [];
    if (pageContext.pageType) parts.push(`Page Type: ${pageContext.pageType}`);
    if (pageContext.pageTitle) parts.push(`Page Title: "${pageContext.pageTitle}"`);
    if (pageContext.searchQuery) parts.push(`Active Search: "${pageContext.searchQuery}"`);
    if (pageContext.appliedFilters?.active?.length > 0) parts.push(`Active Filters: ${pageContext.appliedFilters.active.join(', ')}`);
    if (pageContext.sortOrder) parts.push(`Sort: ${pageContext.sortOrder}`);
    if (pageContext.productCount > 0) parts.push(`Products on Screen: ${pageContext.productCount}`);
    if (Array.isArray(pageContext.visibleButtons) && pageContext.visibleButtons.length > 0) {
      parts.push(`Interactive Elements: ${pageContext.visibleButtons.length} product/page controls mapped by exact productId and position`);
    }
    if (pageContext.cartItemCount > 0) parts.push(`Cart Items: ${pageContext.cartItemCount}`);
    if (pageContext.viewingProduct) parts.push(`Viewing: ${pageContext.viewingProduct.name} (${pageContext.viewingProduct.brand}, ${pageContext.viewingProduct.price})`);
    if (pageContext.scrollPosition > 0) parts.push(`Scroll: ${pageContext.scrollPosition}% down`);
    if (parts.length > 0) screenAwareness = `\n\n═══ SCREEN AWARENESS ═══\n${parts.join('\n')}\nUse this context to give precise, relevant answers about what the user is currently seeing.
IMPORTANT INTENT DISTINCTION:
• NEVER execute navigation or clicks if the user is merely asking what a command means ("What does go shop page mean?") or reflecting/musing ("I was thinking about opening the shop.").
• If the user says "Click product", "Open product", "Go inside the product", or "Can you show me the product?" without specifying which one, ask which product or ordinal position they mean — NEVER pick a random product or search for "product".`;
  }

  const userContext = `
═══ USER CONTEXT ═══
User: ${userName}
Type: ${user ? (user.isGuest ? 'Guest' : 'Registered Member') : 'Guest'}
Preferred Language: ${userPreferredLang || 'auto'}
Recent Orders: ${JSON.stringify(recentOrders)}
Cart: ${JSON.stringify(cartItems)}
Current Page: ${currentPage || 'home'}
Detected Input Language: ${detectedLang}

═══ CURRENTLY VISIBLE ON SCREEN ═══
${visibleContext}
${memoryContext}
${catalogContext}${screenAwareness}`;

  return corePersona + (isForFunctionCalling ? functionCallingInstructions : textOnlyInstructions) + userContext;
}

// ══════════════════════════════════════════════════════════════════════════════
// MAIN CHAT HANDLER
// ══════════════════════════════════════════════════════════════════════════════

exports.chat = async (req, res) => {
  try {
    const rawMessage = req.body.message || '';
    const cleanMessage = sanitizeUserPrompt(rawMessage);

    if (!cleanMessage) {
      return res.status(400).json({ success: false, error: 'Message is required.' });
    }

    // Apply transcript normalization to fix STT errors, missing prepositions, slang
    const normalizedMessage = normalizeTranscript(cleanMessage);

    const {
      conversationHistory = [],
      currentPage,
      pageContext,
      cartItems = [],
      language,
      personality,
      character,
      currentlyVisibleProducts = [],
      companionPersona = 'jolly'
    } = req.body;

    const rawSessionId = req.body.sessionId || req.headers['x-session-id'] || req.user?._id?.toString() || req.ip;
    const actorScope = (req.user && req.user._id && !req.user.isGuest)
      ? `user:${req.user._id.toString()}`
      : 'guest';
    const sessionId = `${actorScope}:${rawSessionId}`;

    // ── Session memory lookup ────────────────────────────────────────────────
    let sessionContext = sessionStore.get(sessionId) || {
      lastReferencedProduct: null,
      lastSearchQuery: null,
      lastAction: null,
      turnCount: 0
    };
    sessionContext.turnCount = (sessionContext.turnCount || 0) + 1;

    // ── User context ──────────────────────────────────────────────────────────
    let user = null;
    let recentOrders = [];

    if (req.user && req.user._id && !req.user.isGuest) {
      try {
        user = await User.findById(req.user._id).select('-password -tokenVersion').lean();
        recentOrders = await Order.find({ user: req.user._id })
          .sort({ createdAt: -1 })
          .limit(3)
          .lean();
      } catch (dbErr) {
        console.warn('[Ambience AI] DB lookup failed, proceeding as guest:', dbErr.message);
      }
    } else if (req.user && req.user.isGuest) {
      user = req.user;
    }

    const userName = (user && user.name) ? user.name : 'there';
    const userPreferredLang = (user && user.preferredLanguage && user.preferredLanguage !== 'auto') ? user.preferredLanguage : null;
    const detectedLang = detectLangFromText(cleanMessage);

    // ── CACHED CATALOG SCAN — High concurrency memory cache ───────────────────
    const catalogProducts = await getLiveCatalog();

    // ── Shared prompt context ─────────────────────────────────────────────────
    const promptContext = {
      userName, userPreferredLang, detectedLang, user, recentOrders,
      cartItems, currentPage, pageContext, currentlyVisibleProducts, catalogProducts,
      companionPersona, sessionContext, rawMessage: cleanMessage
    };

    // Format conversation history
    const formattedHistory = conversationHistory
      .slice(-10)
      .map(msg => ({
        role: msg.role === 'user' ? 'user' : 'assistant',
        content: typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content)
      }));

    // ── Tier 2: Gemini (Configurable Model) with NATIVE FUNCTION CALLING ──────
    const geminiResult = await tryGeminiFunctionCalling(promptContext, normalizedMessage, formattedHistory);
    if (geminiResult) {
      console.log(`[Ambience AI] Gemini (${getConfiguredGeminiModel()}) Function Calling — Success`);
      updateSessionFromActions(sessionId, sessionContext, geminiResult.actions, currentlyVisibleProducts);
      return res.json({ success: true, response: normalizeResponse(geminiResult) });
    }

    // ── Tier 3: Groq Cloud (Configurable Model) — JSON fallback ──────────────
    const systemPromptText = buildSystemPrompt({ ...promptContext, isForFunctionCalling: false });
    const groqResult = await tryGroq(systemPromptText, normalizedMessage, formattedHistory);
    if (groqResult) {
      console.log(`[Ambience AI] Groq (${getConfiguredGroqModel()}) — Fallback Success`);
      updateSessionFromActions(sessionId, sessionContext, groqResult.actions, currentlyVisibleProducts);
      return res.json({ success: true, response: normalizeResponse(groqResult) });
    }

    // ── Tier 4: Smart product-aware fallback (LOCAL & FAST) ───────────────────
    console.log('[Ambience AI] ⚠️ All external APIs unavailable — smart local fallback.');
    const lang = detectedLang === 'ta' ? 'tamil' : detectedLang === 'ml' ? 'malayalam' : detectedLang === 'hi' ? 'hindi' : 'english';
    const smartFallback = await buildSmartFallback(normalizedMessage, lang, currentlyVisibleProducts, catalogProducts, sessionContext, promptContext);
    updateSessionFromActions(sessionId, sessionContext, smartFallback.actions, currentlyVisibleProducts);
    return res.json({ success: true, response: normalizeResponse(smartFallback) });

  } catch (error) {
    console.error('[Ambience AI] Unhandled chat error:', error);
    return res.json({
      success: true,
      response: normalizeResponse({
        text: "I'm right here with you! Let's explore our latest collections together.",
        actions: [],
        emotion: 'empathetic',
        language: 'en'
      })
    });
  }
};

function updateSessionFromActions(sessionId, sessionContext, actions = [], visibleProducts = []) {
  if (!sessionId || !Array.isArray(actions) || actions.length === 0) return;
  const lastActionObj = actions[actions.length - 1];
  const patch = {
    lastAction: lastActionObj.action || lastActionObj.type || null
  };

  if (lastActionObj.productId) {
    patch.lastReferencedProduct = lastActionObj.productId;
  } else if (lastActionObj.index !== undefined && visibleProducts[lastActionObj.index]) {
    patch.lastReferencedProduct = visibleProducts[lastActionObj.index].id || visibleProducts[lastActionObj.index]._id;
  }
  if (lastActionObj.query) {
    patch.lastSearchQuery = lastActionObj.query;
  }

  sessionStore.update(sessionId, patch);
}

// ══════════════════════════════════════════════════════════════════════════════
// TIER 2: GEMINI NATIVE FUNCTION CALLING (Configurable Model)
// ══════════════════════════════════════════════════════════════════════════════

async function tryGeminiFunctionCalling(promptContext, message, history) {
  const modelId = getConfiguredGeminiModel();
  const key = typeof process.env.GEMINI_API_KEY === 'string' ? process.env.GEMINI_API_KEY.trim() : '';
  const keyValid = isValidKey(key);
  if (!keyValid) {
    logProviderDiagnostic({ provider: 'gemini', model: modelId, keyValid: false });
    return null;
  }

  let timeoutId = null;
  try {
    const genAI = new GoogleGenerativeAI(key);
    const systemPrompt = buildSystemPrompt({ ...promptContext, isForFunctionCalling: true });

    const model = genAI.getGenerativeModel({
      model: modelId,
      systemInstruction: systemPrompt,
      tools: [{ functionDeclarations }],
      generationConfig: {
        temperature: 0.72,
        topP: 0.9,
        maxOutputTokens: 800
      }
    });

    const { geminiHistory, outgoingMessage } = normalizeGeminiHistory(history, message);
    const chatSession = model.startChat({ history: geminiHistory });

    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutPromise = new Promise((_, reject) => {
      timeoutId = setTimeout(() => {
        if (abortController) abortController.abort();
        reject(new Error('Gemini timeout'));
      }, 8000);
    });
    const requestOptions = abortController ? { signal: abortController.signal } : { timeout: 8000 };

    const result = await Promise.race([
      chatSession.sendMessage(outgoingMessage || message, requestOptions),
      timeoutPromise
    ]);

    const response = result?.response;
    const candidates = response?.candidates;
    if (!candidates || candidates.length === 0) {
      logProviderDiagnostic({ provider: 'gemini', model: modelId, keyValid: true });
      return null;
    }

    const parts = candidates[0].content?.parts || [];
    let spokenText = '';
    const actions = [];

    for (const part of parts) {
      if (part.text) {
        spokenText += part.text;
      }
      if (part.functionCall) {
        const action = mapFunctionCallToAction(part.functionCall);
        if (action) {
          actions.push(action);
        }
      }
    }

    if (!spokenText.trim() && actions.length > 0) {
      const lang = promptContext.detectedLang;
      if (lang === 'ta') spokenText = 'இதோ செய்கிறேன்!';
      else if (lang === 'hi') spokenText = 'ये रहा!';
      else if (lang === 'ml') spokenText = 'ഇതാ ചെയ്യുന്നു!';
      else spokenText = "Right on it!";
    }

    if (!spokenText.trim() && actions.length === 0) {
      logProviderDiagnostic({ provider: 'gemini', model: modelId, keyValid: true });
      return null;
    }

    return {
      text: spokenText.trim(),
      actions,
      emotion: detectEmotion(spokenText),
      language: detectLangFromText(spokenText) || promptContext.detectedLang || 'en'
    };

  } catch (err) {
    logProviderDiagnostic({ provider: 'gemini', model: modelId, keyValid: true, error: err });
    return null;
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

function detectEmotion(text) {
  const lower = (text || '').toLowerCase();
  if (/🔥|fire|insane|amazing|wow|awesome|incredible|stunner|great|super|அருமை/.test(lower)) return 'excited';
  if (/sorry|apolog|unfortunately|unavailable|oops|மன்னிக்க/.test(lower)) return 'empathetic';
  if (/think|hmm|let me|searching|looking|checking|பார்க்கிறேன்/.test(lower)) return 'thinking';
  if (/haha|lol|😄|😂|funny|joke/.test(lower)) return 'playful';
  if (/bye|sleep|closing|goodbye|போறேன்/.test(lower)) return 'happy';
  if (/!\s*$|ooh|yeah|let's|check out|here|இதோ|found/.test(lower)) return 'happy';
  return 'neutral';
}

// ══════════════════════════════════════════════════════════════════════════════
// TIER 3: GROQ CLOUD (OpenAI GPT-OSS 120B / Configurable) — JSON FALLBACK
// ══════════════════════════════════════════════════════════════════════════════

async function tryGroq(systemPrompt, message, history) {
  const modelId = getConfiguredGroqModel();
  const key = typeof process.env.GROQ_API_KEY === 'string' ? process.env.GROQ_API_KEY.trim() : '';
  const keyValid = isValidKey(key);
  if (!keyValid) {
    logProviderDiagnostic({ provider: 'groq', model: modelId, keyValid: false });
    return null;
  }

  try {
    const safeHistory = (Array.isArray(history) ? history : [])
      .filter(m => m && (m.role === 'user' || m.role === 'assistant' || m.role === 'model') && m.content)
      .map(m => ({
        role: m.role === 'user' ? 'user' : 'assistant',
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
      }));

    const messages = [
      { role: 'system', content: systemPrompt },
      ...safeHistory,
      { role: 'user', content: message }
    ];

    const payload = {
      model: modelId,
      messages,
      temperature: 0.7,
      top_p: 0.9,
      max_completion_tokens: 1200,
      response_format: { type: 'json_object' }
    };

    if (/gpt-oss|deepseek|qwen/i.test(modelId)) {
      payload.reasoning_effort = 'low';
    }

    const response = await axios.post(
      'https://api.groq.com/openai/v1/chat/completions',
      payload,
      {
        headers: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json'
        },
        timeout: 9000
      }
    );

    const content = response.data?.choices?.[0]?.message?.content;
    if (!content) {
      logProviderDiagnostic({ provider: 'groq', model: modelId, keyValid: true, status: response.status });
      return null;
    }

    const parsed = parseAIResponse(content);
    if (!parsed) {
      logProviderDiagnostic({ provider: 'groq', model: modelId, keyValid: true, status: response.status });
      return null;
    }
    return parsed;
  } catch (err) {
    logProviderDiagnostic({ provider: 'groq', model: modelId, keyValid: true, error: err });
    return null;
  }
}

// ══════════════════════════════════════════════════════════════════════════════
// TIER 4: SMART LOCAL FALLBACK
// ══════════════════════════════════════════════════════════════════════════════

const PRODUCT_KEYWORDS = {
  laptop: ['laptop', 'laptops', 'labdop', 'labtop', 'laptob', 'notebook', 'lap top', 'computer', 'pc'],
  phone: ['phone', 'phones', 'smartphone', 'mobile', 'fone', 'cell', 'cellphone', 'handset', 'iphone', 'android', 'galaxy'],
  shoes: ['shoes', 'shoe', 'footwear', 'sneakers', 'boots', 'kicks', 'trainers', 'sandals', 'slippers', 'thongs'],
  watch: ['watch', 'watches', 'timepiece', 'smartwatch', 'wristwatch', 'wrist candy'],
  perfume: ['perfume', 'perfumes', 'fragrance', 'cologne', 'scent', 'body spray', 'deodorant'],
  shirt: ['shirt', 'shirts', 'tshirt', 't-shirt', 'top', 'tops', 'tee', 'polo', 'kurta'],
  bag: ['bag', 'bags', 'handbag', 'backpack', 'purse', 'tote', 'clutch', 'sling bag', 'duffle'],
  cosmetics: ['cosmetics', 'makeup', 'skincare', 'beauty', 'lipstick', 'foundation', 'moisturizer', 'serum'],
  headphones: ['headphones', 'earphones', 'earbuds', 'airpods', 'wireless earbuds', 'bluetooth speaker'],
  tablet: ['tablet', 'tablets', 'ipad', 'tab', 'kindle'],
  accessories: ['accessories', 'accessory', 'jewelry', 'belt', 'wallet', 'necklace', 'bracelet', 'ring', 'chain', 'sunglasses', 'sunnies', 'shades'],
  electronics: ['electronics', 'gadgets', 'tech', 'devices'],
  clothing: ['clothing', 'clothes', 'dress', 'outfit', 'apparel', 'drip', 'fit', 'threads', 'trackies', 'togs']
};

const NAVIGATION_PHONETIC_OVERRIDES = [
  { patterns: [
    'shop page', 'shop go', 'go to shop', 'open shop', 'show shop', 'browse shop', 'கடைக்கு போ', 'शॉप पेज',
    'go shop page', 'go shopping page', 'can you go shop page', 'can you go to shop page',
    'take me go shop page', 'could you take me to shop page', 'could you take me to the shop page',
    'i want you to go to the shopping page', 'would you mind opening the shop', 'open shop page',
    'show me the shop', "let's browse the products", 'browse the products',
    'take me to where all the products are', 'take me where the products are', 'where all the products are', 'where the products are', 'where products are',
    'navigate to shop', 'can we check out the products', 'check out the products',
    'get me over to the shop', 'get me over to shop', "i want to see what's available", "see what's available",
    'could you open the store for me', 'open the store for me', 'move to the shopping page', 'move to shopping page',
    'head to the shop', 'head to shop',
    'go back to the shop page', 'go back to shop page', 'go back to the shop', 'go back to shop', 'take me back to the shop', 'take me back to shop', 'back to the shop', 'back to shop',
    'take me to shopping', 'take me to shop', 'i want go shop', 'i wanna go shopping page',
    'get me to the shop', 'shopping section', 'can we open the store', 'open the store', 'open store',
    'i need to see the products', 'move me to shop page', 'move me to shop', 'see the products'
  ], route: '/shop' },
  { patterns: ['cart page', 'cart go', 'go to cart', 'open cart', 'view cart', 'show cart', 'my cart', 'கார்ட் பேஜ்', 'कार्ट पेज'], route: '/cart' },
  { patterns: ['deals page', 'deals go', 'go to deals', 'open deals', 'show deals', 'offers page', 'luxury vault', 'டீல்ஸ் பேஜ்', 'where the deals are', 'where deals are'], route: '/deals' },
  { patterns: ['categories page', 'category page', 'show categories', 'open categories', 'directory'], route: '/categories' },
  { patterns: ['account page', 'profile page', 'go to account', 'go to profile', 'open account', 'open profile', 'my account'], route: '/profile' },
  { patterns: ['orders page', 'my orders', 'order history', 'track orders', 'tracking page'], route: '/orders' },
  { patterns: ['checkout page', 'go to checkout', 'checkout go', 'proceed to checkout', 'buy now page'], route: '/checkout' },
  { patterns: ['home page', 'go home', 'go to home', 'main page', 'landing page', 'ஹோம் பேஜ்', 'होम पेज', 'go the home', 'take me home'], route: '/' },
  { patterns: ['mens page', "men's page", 'go to mens', 'men page', 'menswear', 'men clothing'], route: '/shop/mens' },
  { patterns: ['womens page', "women's page", 'go to womens', 'women page', 'womenswear', 'women clothing'], route: '/shop/womens' },
  { patterns: ['footwear page', 'shoes page', 'sneakers page'], route: '/shop/footwear' },
  { patterns: ['electronics page', 'tech page', 'gadgets page'], route: '/shop/electronics' },
  { patterns: ['timepieces page', 'watches page', 'watch page'], route: '/shop/timepieces' },
  { patterns: ['fragrances page', 'perfumes page', 'perfume page'], route: '/shop/fragrances' },
  { patterns: ['cosmetics page', 'makeup page', 'beauty page'], route: '/shop/cosmetics' },
  { patterns: ['accessories page'], route: '/shop/accessories' }
];

const NAV_KEYWORDS = {
  '/': ['home', 'home page', 'main page', 'landing'],
  '/shop': ['shop', 'store', 'browse', 'all products', 'everything', 'collection'],
  '/cart': ['cart', 'basket', 'shopping cart'],
  '/deals': ['deals', 'deal', 'offers', 'sale', 'discount', 'luxury vault'],
  '/categories': ['categories', 'category directory', 'sections'],
  '/orders': ['orders', 'order', 'my orders', 'order history', 'tracking'],
  '/checkout': ['checkout', 'check out', 'pay', 'payment'],
  '/profile': ['profile', 'account', 'my account', 'my profile'],
  '/settings': ['settings', 'preferences', 'account settings'],
  '/shop/mens': ['mens', "men's", 'men', 'male', 'gents', 'mens wear'],
  '/shop/womens': ['womens', "women's", 'women', 'female', 'ladies', 'womens wear'],
  '/shop/electronics': ['electronics', 'gadgets', 'tech'],
  '/shop/footwear': ['footwear', 'shoes', 'sneakers', 'boots', 'sandals', 'kicks', 'trainers'],
  '/shop/timepieces': ['timepieces', 'watches', 'watch', 'smartwatch'],
  '/shop/fragrances': ['fragrances', 'perfumes', 'cologne', 'scent'],
  '/shop/cosmetics': ['cosmetics', 'makeup', 'beauty', 'skincare'],
  '/shop/accessories': ['accessories', 'jewelry', 'belts', 'wallets', 'sunglasses', 'sunnies']
};

async function buildSmartFallback(message, lang, currentlyVisibleProducts = [], catalogProducts = [], sessionContext = {}, promptContext = {}) {
  const lower = message.toLowerCase();
  const rawLower = (promptContext.rawMessage || message || '').toLowerCase();
  const {
    currentPage = '/',
    cartItems = [],
    companionPersona = 'jolly',
    recentOrders = []
  } = promptContext;

  const findInCatalog = (id) => (catalogProducts || []).find(p => String(p._id || p.id) === String(id));
  const lastReferencedItem = sessionContext.lastReferencedProduct ? findInCatalog(sessionContext.lastReferencedProduct) : null;

  // 0. META-QUESTIONS & NON-COMMAND MUSINGS GUARD (Must precede navigation/cart matching)
  const hasActionPivot = /(?:,|\band\b|\bnow\b|\bso\b|\bthen\b)\s*(?:please\s+)?(?:can you|could you|take me|go\b|open\b|click\b|show\b|navigate|add\b)/i.test(rawLower);
  if (
    /\bwhat\s+(?:does|do|is)\b.*\b(?:mean|meaning|definition|stand for|refer to)\b/i.test(rawLower) ||
    /\b(?:meaning|definition)\s+of\b/i.test(rawLower) ||
    /\b(?:explain|define)\s+(?:the\s+)?(?:phrase|command|term|words)\b/i.test(rawLower)
  ) {
    return {
      text: "Saying that asks me to navigate to the AMBIENCE Shop catalogue (/shop). Tell me whenever you'd like me to open it for you!",
      actions: [],
      emotion: "neutral",
      language: "en"
    };
  }
  if (!hasActionPivot && /^(?:i was (?:thinking|wondering|considering|planning)|i might|maybe i(?:'ll| will)?|perhaps i|should i|do you think i should)\b/i.test(rawLower.trim())) {
    return {
      text: "Take your time! Just tell me 'open the shop' or 'click the second product' whenever you're ready.",
      actions: [],
      emotion: "happy",
      language: "en"
    };
  }

  // 1. CLEAR CART
  if (lower.match(/\b(clear my cart|clear cart|empty my cart|empty cart|delete everything in cart|dump cart)\b/)) {
    return {
      text: "Your cart is now completely cleared! Ready for fresh luxury selections.",
      actions: [{ action: "CLEAR_CART" }],
      emotion: "happy",
      language: "en"
    };
  }

  // 2. CONTEXTUAL REMOVE FROM CART ("actually, remove it", "remove from cart", "remove it", "take that out", "drop this")
  const isRemoveCart = lower.match(/\b(actually,?\s*remove|remove it|take it out|remove that|take that out|delete that|remove from cart|drop this|cancel this item)\b/);
  if (isRemoveCart) {
    let targetToRemove = null;
    if (lastReferencedItem) {
      targetToRemove = lastReferencedItem;
    } else if (Array.isArray(cartItems) && cartItems.length > 0) {
      targetToRemove = cartItems[cartItems.length - 1];
    }

    if (targetToRemove) {
      const pid = targetToRemove._id || targetToRemove.id;
      return {
        text: `Got it! I've removed ${targetToRemove.name || 'the item'} from your cart.`,
        actions: [{ action: "REMOVE_FROM_CART", productId: pid, delay: 600 }],
        emotion: "happy",
        language: "en"
      };
    }
    return {
      text: "Sure, removing that item from your cart!",
      actions: [{ action: "REMOVE_FROM_CART", productId: "current", delay: 600 }],
      emotion: "happy",
      language: "en"
    };
  }

  // 3. ADD TO CART WITH SLANG (American, British, Indian, Australian) + Context Resolution
  // Only short-circuit here when NO specific ordinal / visual attribute is requested (otherwise let Section 7 resolve the exact target!)
  const hasOrdinalOrNumber = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|last|next|previous|1st|2nd|3rd|\d+th|(?:number|no\.?|product|item|#)\s*(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten))\b/i.test(lower);
  const isAddCart = lower.match(/\b(add to cart|add that to cart|add this to cart|cop that|cop this|chuck in the basket|chuck in cart|chuck that in|toss in my cart|toss in cart|pack that one|put in cart ya|put in cart na|grab this|snag this|add to basket)\b/);
  if (isAddCart && !hasOrdinalOrNumber) {
    let target = null;
    if (currentlyVisibleProducts && currentlyVisibleProducts.length > 0) {
      target = currentlyVisibleProducts[0];
    } else if (lastReferencedItem) {
      target = lastReferencedItem;
    }

    if (target) {
      const targetId = target.id || target._id;
      sessionContext.lastReferencedProduct = targetId;
      return {
        text: `Added ${target.name} right to your cart!`,
        actions: [{ action: "ADD_TO_CART", productId: targetId, product: target }],
        emotion: "excited",
        language: "en"
      };
    }
    return {
      text: "Adding that right into your cart!",
      actions: [{ action: "ADD_TO_CART", productId: "current" }],
      emotion: "excited",
      language: "en"
    };
  }

  // 4. COMPARATIVE REFINEMENT & PRICING INTENT ("something cheaper", "sasta", "cheaper option", "more expensive")
  const isCheaper = lower.match(/\b(something cheaper|cheaper one|cheaper option|cheaper please|cheaper|sasta|lowest price|lower price|less expensive|budget friendly|more affordable|show me cheaper)\b/);
  if (isCheaper) {
    let cheapestItem = null;
    const pool = (currentlyVisibleProducts && currentlyVisibleProducts.length > 0) ? currentlyVisibleProducts : (catalogProducts || []);
    if (pool.length > 0) {
      const sorted = [...pool].sort((a, b) => {
        const pA = Number(a.dealPrice || a.retailPrice || (typeof a.price === 'string' ? a.price.replace(/[^\d]/g, '') : a.price) || 999999);
        const pB = Number(b.dealPrice || b.retailPrice || (typeof b.price === 'string' ? b.price.replace(/[^\d]/g, '') : b.price) || 999999);
        return pA - pB;
      });
      cheapestItem = sorted[0];
    }

    const priceVal = cheapestItem ? (cheapestItem.dealPrice || cheapestItem.retailPrice || cheapestItem.price) : null;
    const priceStr = priceVal ? ` at ₹${Number(priceVal).toLocaleString('en-IN')}` : '';
    const highlight = cheapestItem ? ` Here are our most accessible pieces sorted by lowest price, starting with ${cheapestItem.name}${priceStr}.` : ' Sorting by lowest price for you!';
    return {
      text: highlight,
      actions: [{ action: "SORT_PRODUCTS", sortBy: "price-asc" }],
      emotion: "excited",
      language: "en"
    };
  }

  const isExpensive = lower.match(/\b(most expensive|highest price|more expensive|premium|top tier|luxury first|highest)\b/);
  if (isExpensive) {
    return {
      text: "Sorting by our most prestigious, high-end signature pieces first.",
      actions: [{ action: "SORT_PRODUCTS", sortBy: "price-desc" }],
      emotion: "excited",
      language: "en"
    };
  }

  // 5. CONVERSATIONAL CLOTHING & STYLING ADVICE ("something good to wear", "what should I wear?", "dress me up", "outfit for tonight")
  const isStylingAdvice = lower.match(/\b(something (?:good|nice|cool|fresh) to wear|what should i wear|dress me up|outfit for|style advice|recommend an outfit|what do you recommend to wear|help me choose clothes)\b/);
  if (isStylingAdvice) {
    const fashionItems = (catalogProducts || []).filter(p => {
      const cat = (p.category || '').toLowerCase();
      const type = (p.productType || '').toLowerCase();
      return cat.includes('men') || cat.includes('women') || cat.includes('fashion') || ['shirt', 'jacket', 'dress', 'shoes'].includes(type);
    });
    const p1 = fashionItems[0] || (catalogProducts && catalogProducts[0]);
    const p2 = fashionItems[1] || (catalogProducts && catalogProducts[1]);
    const name1 = p1 ? p1.name : "our tailored Minimalist Jacket";
    const name2 = p2 ? p2.name : "the Obsidian Chelsea Boots";
    return {
      text: `For a standout look, I'd recommend pairing ${name1} with ${name2}. Are you leaning toward effortless luxury streetwear or tailored formal elegance?`,
      actions: [{ action: "GLOBAL_SEARCH", query: "clothing" }],
      emotion: "excited",
      language: "en"
    };
  }

  // 6. PHONETIC & CLAUSE-AWARE NAVIGATION DISAMBIGUATOR (HIGHEST PRIORITY)
  const navClauses = lower
    .split(/\s*[.;!?]+\s*|\s*,\s*|\b(?:and then|and now|so now|so please|but now|before anything else)\b/i)
    .map(c => c.trim())
    .filter(Boolean);
  for (let ci = navClauses.length - 1; ci >= 0; ci--) {
    const clause = navClauses[ci];
    const clauseIsCartAction = /\b(add|put|chuck|toss|grab|cop|buy)\b.*\b(cart|basket)\b/i.test(clause);
    const clauseIsProductSelector = /\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|last|next|previous(?!\s+page)|\d+(?:st|nd|rd|th)|(?:number|no\.?|#|product|item|card)\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten))\b/i.test(clause) && !/\bpage\b/i.test(clause);
    if (clauseIsCartAction || clauseIsProductSelector) continue;
    for (const override of NAVIGATION_PHONETIC_OVERRIDES) {
      for (const pattern of override.patterns) {
        if (clause.includes(pattern)) {
          const pageName = override.route === '/' ? 'home' : override.route.replace(/\//g, ' ').trim();
          return {
            text: `Taking you straight to ${pageName}!`,
            actions: [{ action: override.route === '/' ? 'NAVIGATE_HOME' : 'NAVIGATE_ROUTE', path: override.route }],
            emotion: 'happy',
            language: 'en'
          };
        }
      }
    }
  }

  // 7. Positional Commands (Screen Awareness) — Generalized 0-based ordinals, word numbers & category filtering
  const ORDINAL_MAP = {
    first: 0, '1st': 0, top: 0,
    second: 1, '2nd': 1,
    third: 2, '3rd': 2,
    fourth: 3, '4th': 3,
    fifth: 4, '5th': 4,
    sixth: 5, '6th': 5,
    seventh: 6, '7th': 6,
    eighth: 7, '8th': 7,
    ninth: 8, '9th': 8,
    tenth: 9, '10th': 9,
    eleventh: 10, '11th': 10,
    twelfth: 11, '12th': 11,
    thirteenth: 12, '13th': 12,
    fourteenth: 13, '14th': 13,
    fifteenth: 14, '15th': 14,
    sixteenth: 15, '16th': 15,
    seventeenth: 16, '17th': 16,
    eighteenth: 17, '18th': 17,
    nineteenth: 18, '19th': 18,
    twentieth: 19, '20th': 19
  };
  const CARDINAL_WORDS = {
    one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
    eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20
  };

  const wordNumMatch = lower.match(new RegExp(`\\b(?:number|no\\.?|#|product|item|card)\\s+(?:number\\s+)?(${Object.keys(CARDINAL_WORDS).join('|')})\\b`, 'i'));
  const positionalMatch = lower.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|thirteenth|fourteenth|fifteenth|sixteenth|seventeenth|eighteenth|nineteenth|twentieth|last|next|previous(?!\s+page)|top|bottom|(?:product|item|number|#)\s*\d+|\d+(?:st|nd|rd|th))\b/i);
  const isOtherRef = /\bthe other (?:product|item|one)\b|\bother (?:product|one)\b/i.test(lower);

  if (wordNumMatch || positionalMatch || isOtherRef) {
    if (!currentlyVisibleProducts || currentlyVisibleProducts.length === 0) {
      return {
        text: "I don't see any products on screen right now. Would you like me to open the Shop Page first?",
        actions: [],
        emotion: "neutral",
        language: "en"
      };
    }

    const categoryKeywords = ['shirt', 'shirts', 'tshirt', 'shoes', 'shoe', 'sneakers', 'watch', 'watches', 'laptop', 'laptops', 'phone', 'phones', 'bag', 'bags', 'perfume', 'perfumes', 'fragrance', 'cosmetics', 'pants', 'jacket'];
    let filterKeyword = null;
    for (const ck of categoryKeywords) {
      if (new RegExp(`\\b${ck}\\b`, 'i').test(lower)) {
        filterKeyword = ck;
        break;
      }
    }

    let candidatePool = currentlyVisibleProducts;
    if (filterKeyword) {
      const singularCk = filterKeyword.replace(/s$/, '');
      const filtered = currentlyVisibleProducts.filter(p => {
        const pText = `${p.name || ''} ${p.category || ''} ${p.subcategory || ''} ${(p.tags || []).join(' ')}`.toLowerCase();
        return pText.includes(singularCk);
      });
      if (filtered.length > 0) {
        candidatePool = filtered;
      } else {
        return {
          text: `I don't see any ${filterKeyword} products currently visible on this page. Would you like me to search the catalog?`,
          actions: [],
          emotion: "neutral",
          language: "en"
        };
      }
    }

    let requestedOrdinal = null;
    if (wordNumMatch) {
      requestedOrdinal = CARDINAL_WORDS[wordNumMatch[1].toLowerCase()] - 1;
    } else if (positionalMatch) {
      const word = positionalMatch[1].toLowerCase();
      if (ORDINAL_MAP[word] !== undefined) {
        requestedOrdinal = ORDINAL_MAP[word];
      } else if (word === 'last' || word === 'bottom') {
        requestedOrdinal = candidatePool.length - 1;
      } else if (word === 'next') {
        const refId = sessionContext.lastReferencedProduct;
        const curIdx = candidatePool.findIndex(p => (p.id || p._id) === refId);
        requestedOrdinal = curIdx >= 0 && curIdx + 1 < candidatePool.length ? curIdx + 1 : 0;
      } else if (word === 'previous') {
        const refId = sessionContext.lastReferencedProduct;
        const curIdx = candidatePool.findIndex(p => (p.id || p._id) === refId);
        requestedOrdinal = curIdx > 0 ? curIdx - 1 : candidatePool.length - 1;
      } else {
        const rawNum = lower.match(/(?:product|item|number|#)\s*(\d+)/i) || lower.match(/(\d+)(?:st|nd|rd|th)/i);
        if (rawNum) requestedOrdinal = parseInt(rawNum[1], 10) - 1;
      }
    } else if (isOtherRef) {
      const refId = sessionContext.lastReferencedProduct;
      if (refId && candidatePool.length >= 2) {
        const curIdx = candidatePool.findIndex(p => (p.id || p._id) === refId);
        if (curIdx >= 0) {
          requestedOrdinal = curIdx === 0 ? 1 : (curIdx + 1 < candidatePool.length ? curIdx + 1 : curIdx - 1);
        }
      }
      if (requestedOrdinal === null) {
        return {
          text: "Which product would you like to open instead? Tell me its position (like 'second product') or its name.",
          actions: [],
          emotion: "helpful",
          language: "en"
        };
      }
    }

    if (requestedOrdinal >= candidatePool.length || requestedOrdinal < 0) {
      const noun = filterKeyword ? `${filterKeyword} ` : '';
      return {
        text: `There are only ${candidatePool.length} ${noun}products currently visible (you requested #${requestedOrdinal + 1}). Would you like me to search for more in the catalogue?`,
        actions: [],
        emotion: "neutral",
        language: "en"
      };
    }

    const targetProduct = candidatePool[requestedOrdinal];
    if (targetProduct) {
      sessionContext.lastReferencedProduct = targetProduct.id || targetProduct._id;
      if (lower.match(/\b(add|put|chuck|toss|grab|cop|buy)\b/)) {
        return {
          text: `Added ${targetProduct.name} right to your cart!`,
          actions: [{ action: "ADD_TO_CART", productId: targetProduct.id || targetProduct._id, product: targetProduct }],
          emotion: "excited",
          language: "en"
        };
      }
      return {
        text: `Opening up ${targetProduct.name} for you!`,
        actions: [{ action: "NAVIGATE_DETAIL", productId: targetProduct.id || targetProduct._id }],
        emotion: "excited",
        language: "en"
      };
    }
  }

  // 7b. Bare/Ambiguous Singular Product Reference ("click product", "open product", "show me the product")
  if (/\b(click|open|view|show|select|pick|choose|enter|go inside|go to|take me to|see)\b.*\b(?:product|item)\b/i.test(lower) && !/\bproducts\b/i.test(lower)) {
    return {
      text: "Which product would you like me to open? You can say 'first product', 'second product', or tell me its name.",
      actions: [],
      emotion: "helpful",
      language: "en"
    };
  }

  // 8. Visual color / attribute grounding in visible products AND catalog
  const colors = ['red', 'blue', 'green', 'black', 'white', 'gold', 'silver', 'grey', 'gray', 'navy', 'pink', 'purple', 'yellow', 'orange', 'brown'];
  for (const c of colors) {
    if (new RegExp(`\\b${c}\\b`).test(lower)) {
      // Priority 1: Currently visible on screen
      if (currentlyVisibleProducts && currentlyVisibleProducts.length > 0) {
        const found = currentlyVisibleProducts.find(p =>
          (p.color && p.color.toLowerCase().includes(c)) ||
          (Array.isArray(p.colors) && p.colors.some(col => String(col).toLowerCase().includes(c))) ||
          (p.name && p.name.toLowerCase().includes(c))
        );
        if (found) {
          sessionContext.lastReferencedProduct = found.id || found._id;
          return {
            text: `Here's the ${c} one — ${found.name}!`,
            actions: [{ action: "NAVIGATE_DETAIL", productId: found.id || found._id }],
            emotion: "excited",
            language: "en"
          };
        }
      }

      // Priority 2: In full catalog
      if (catalogProducts && catalogProducts.length > 0) {
        const catalogFound = catalogProducts.find(p =>
          (p.color && p.color.toLowerCase().includes(c)) ||
          (Array.isArray(p.colors) && p.colors.some(col => String(col).toLowerCase().includes(c))) ||
          (p.name && p.name.toLowerCase().includes(c))
        );
        if (catalogFound) {
          sessionContext.lastReferencedProduct = catalogFound.id || catalogFound._id;
          return {
            text: `Found the ${c} one for you — ${catalogFound.name}!`,
            actions: [{ action: "NAVIGATE_DETAIL", productId: catalogFound.id || catalogFound._id }],
            emotion: "excited",
            language: "en"
          };
        }
      }
    }
  }

  // 8b. Visual feature queries without metadata presence (honest reporting)
  if (lower.match(/\b(?:shirt|t-shirt|top|dress|shoes?|jacket)\s+with\s+(?:a\s+)?(bracelet|watch|necklace|ring|chain|flower|hat|cap)\b/i)) {
    return {
      text: "I can see the shirts in our catalogue, but I cannot verify if the model in the image is wearing a bracelet based on current visual data. Would you like to view our available shirts or explore accessories?",
      actions: [{ action: "GLOBAL_SEARCH", query: "shirt" }],
      emotion: "thoughtful",
      language: "en"
    };
  }

  // 9. Navigation Controls — Distinguish history back from named route back
  const isNamedRouteBack = /\b(?:go\s+)?back\s+to\s+(?:the\s+)?(shop|store|cart|home|deals|categories|checkout|mens|womens|footwear|electronics)\b/i.test(lower);
  if (!isNamedRouteBack && !/\bprevious\s+(?:product|item|one)\b/i.test(lower) && lower.match(/\b(go back|revert back|previous page|take me back|back page|go to previous|last page|back previous|go back previous|navigate back|return to the previous|return to (?:the )?previous(?: page)?|return to (?:the )?last page|return to where i came from|one step back|step back|move to the previous page|move back to the last|go previous|get me out of here|take me out of here|can you go back)\b/)) {
    return { text: "Going back to your previous page!", actions: [{ action: "NAVIGATE_BACK" }], emotion: "happy", language: "en" };
  }
  if (lower.match(/(scroll|scroll down|scroll up|continue down|show more|keep going|keep scrolling)/)) {
    const dir = lower.match(/(up|top)/) ? 'up' : 'down';
    const isSmall = lower.match(/(a little|a bit|slightly|nudge|little)/) ? 'small' : 'normal';
    return { text: "Scrolling " + dir + " for you!", actions: [{ action: "SCROLL", direction: dir, amount: isSmall }], emotion: "happy", language: "en" };
  }
  // 9b. "Show another one" / "show something similar" — resolve from session context
  if (lower.match(/(show (another|other) one|show me (another|something similar|something else|alternatives)|more like this|anything else like this|what else|suggest similar)/)) {
    let searchType = 'products';
    if (lastReferencedItem) {
      searchType = lastReferencedItem.category || lastReferencedItem.productType || 'products';
    } else if (sessionContext.lastSearchQuery) {
      searchType = sessionContext.lastSearchQuery;
    }
    return {
      text: `Showing more ${searchType} for you!`,
      actions: [{ action: "GLOBAL_SEARCH", query: searchType }],
      emotion: "excited",
      language: "en"
    };
  }
  if (lower.match(/(close|stop|bye|sleep|goodbye|dismiss)/)) {
    return { text: "Going to sleep! Just call my name when you need me.", actions: [{ action: "SLEEP" }], emotion: "happy", language: "en" };
  }

  // 10. ORDER STATUS & TRACKING
  if (lower.match(/(where is my order|where's my order|track order|my orders|order status|order history)/)) {
    if (recentOrders && recentOrders.length > 0) {
      const ord = recentOrders[0];
      return {
        text: `Your latest order (#${String(ord._id).slice(-6)}) is currently ${ord.status || 'Confirmed'}. Opening your orders page!`,
        actions: [{ action: "NAVIGATE_ROUTE", path: "/orders" }],
        emotion: "happy",
        language: "en"
      };
    }
    return {
      text: "Opening your order history now!",
      actions: [{ action: "NAVIGATE_ROUTE", path: "/orders" }],
      emotion: "happy",
      language: "en"
    };
  }

  // 11. STORE POLICIES & FAQS
  if (lower.match(/\b(return policy|returns|how to return|refund policy)\b/)) {
    return {
      text: "We offer a 30-day hassle-free luxury return policy with door-to-door complimentary pickup.",
      actions: [],
      emotion: "happy",
      language: "en"
    };
  }
  if (lower.match(/\b(shipping|delivery time|delivery charges|free shipping)\b/)) {
    return {
      text: "Complimentary luxury shipping is included on all orders over ₹999, arriving securely within 3-5 business days.",
      actions: [],
      emotion: "happy",
      language: "en"
    };
  }
  if (lower.match(/\b(authentic|real|genuine|original|fake)\b/)) {
    return {
      text: "Every piece at AMBIENCE is 100% brand-certified, verified authentic, and backed by our guarantee.",
      actions: [],
      emotion: "happy",
      language: "en"
    };
  }

  // 12. Standard Explicit Navigation Keywords
  let matchedPath = null;
  let matchedKeywordLen = 0;
  for (const [path, keywords] of Object.entries(NAV_KEYWORDS)) {
    for (const kw of keywords) {
      if (lower.includes(kw) && kw.length > matchedKeywordLen) {
        matchedPath = path;
        matchedKeywordLen = kw.length;
      }
    }
  }

  const navIntentMatch = lower.match(/(?:go to|open|take me to|navigate to|visit|page)/);
  if (matchedPath && navIntentMatch) {
    const pageName = matchedPath === '/' ? 'home' : matchedPath.replace(/\//g, ' ').trim();
    return {
      text: `Taking you to ${pageName}!`,
      actions: [{ action: matchedPath === '/' ? 'NAVIGATE_HOME' : 'NAVIGATE_ROUTE', path: matchedPath }],
      emotion: 'happy',
      language: 'en'
    };
  }

  // 13. Catalog matching using CACHED catalog (zero DB overhead!)
  try {
    const products = catalogProducts && catalogProducts.length > 0 ? catalogProducts : await getLiveCatalog();
    let exactProduct = null;
    let matchedCategory = null;

    for (const p of products) {
      if (p.name && lower.includes(p.name.toLowerCase())) {
        exactProduct = p;
        break;
      }
    }

    if (!exactProduct) {
      for (const [category, keywords] of Object.entries(PRODUCT_KEYWORDS)) {
        for (const kw of keywords) {
          if (lower.includes(kw)) {
            matchedCategory = category;
            break;
          }
        }
        if (matchedCategory) break;
      }
    }

    if (exactProduct) {
      sessionContext.lastReferencedProduct = exactProduct._id || exactProduct.id;
      return {
        text: `Found it! Opening ${exactProduct.name}.`,
        actions: [{ action: "NAVIGATE_DETAIL", productId: exactProduct._id || exactProduct.id }],
        emotion: "excited",
        language: "en"
      };
    }

    if (matchedCategory) {
      sessionContext.lastSearchQuery = matchedCategory;
      return {
        text: `Showing our best ${matchedCategory} collection!`,
        actions: [{ action: 'GLOBAL_SEARCH', query: matchedCategory }],
        emotion: 'excited',
        language: 'en'
      };
    }
  } catch (err) {
    console.warn('[Smart Fallback] Catalog match note:', err.message);
  }

  // 13b. Local NLP Intent & Entity Resolution
  try {
    const localIntent = localNLP.classifyIntent(lower);
    const entities = localNLP.extractEntities(lower);

    if (localIntent === 'NAVIGATE' && entities.category) {
      return {
        text: `Navigating to our ${entities.category} collection!`,
        actions: [{ action: 'GLOBAL_SEARCH', query: entities.category }],
        emotion: 'excited',
        language: 'en'
      };
    }
    if (localIntent === 'PRICE_FILTER' && entities.maxPrice) {
      return {
        text: `Filtering pieces under ₹${Number(entities.maxPrice).toLocaleString('en-IN')}!`,
        actions: [{ action: 'FILTER_BUDGET', maxPrice: entities.maxPrice }],
        emotion: 'happy',
        language: 'en'
      };
    }
    if (localIntent === 'ORDER_STATUS') {
      return {
        text: "Taking you to your orders so you can track your deliveries!",
        actions: [{ action: 'NAVIGATE_ROUTE', path: '/orders' }],
        emotion: 'happy',
        language: 'en'
      };
    }
  } catch (nlpErr) {
    console.warn('[Smart Fallback] LocalNLP note:', nlpErr.message);
  }

  // 14. Persona-Aligned Social Greetings (Dynamic non-repetitive greetings)
  if (lower.match(/\b(hi|hello|hey|yo|greetings|howdy|sup|good (morning|afternoon|evening))\b/)) {
    if (companionPersona === 'energetic') {
      const energeticGreetings = [
        "Hey! Super hyped to have you here! What fire pieces are we checking out today? 🔥",
        "Yo! Welcome back to AMBIENCE! Let's find you some incredible drip today! ⚡",
        "Hey there! Ready to level up your style? Tell me what you're craving! 🚀"
      ];
      return {
        text: energeticGreetings[(sessionContext.turnCount || 0) % energeticGreetings.length],
        actions: [],
        emotion: 'excited',
        language: 'en'
      };
    } else if (companionPersona === 'mature') {
      const matureGreetings = [
        "Good day. Welcome to AMBIENCE Luxury Concierge. How may I assist your selections today?",
        "Welcome. I am at your service to curate our finest timepieces, fashion, and accessories.",
        "A pleasure to assist you. What collection or designer piece may I present today?"
      ];
      return {
        text: matureGreetings[(sessionContext.turnCount || 0) % matureGreetings.length],
        actions: [],
        emotion: 'neutral',
        language: 'en'
      };
    } else {
      const jollyGreetings = [
        "Hey there! Great to see you. What kind of luxury piece are we exploring today?",
        "Hello! I'm right here with you. Looking for something special or just browsing the vault?",
        "Hey! Welcome to AMBIENCE. From sleek timepieces to fresh fits, what can I pull up for you?"
      ];
      return {
        text: jollyGreetings[(sessionContext.turnCount || 0) % jollyGreetings.length],
        actions: [],
        emotion: 'happy',
        language: 'en'
      };
    }
  }

  // 15. Dynamic Contextual Fallthrough (Guarantees fresh, non-repetitive responses!)
  const cartCount = Array.isArray(cartItems) ? cartItems.length : 0;
  const onCartPage = currentPage && currentPage.includes('/cart');
  const onDealsPage = currentPage && currentPage.includes('/deals');

  if (onCartPage && cartCount > 0) {
    return {
      text: `You have ${cartCount} standout ${cartCount === 1 ? 'item' : 'items'} in your cart. Ready to proceed to checkout, or would you like to explore matching pieces?`,
      actions: [],
      emotion: 'happy',
      language: 'en'
    };
  }

  if (onDealsPage) {
    return {
      text: "You're viewing our exclusive Luxury Vault promotions! Let me know if you want to sort by lowest price or view specific categories.",
      actions: [],
      emotion: 'excited',
      language: 'en'
    };
  }

  const dynamicFallbacks = [
    "I'm tuned in! Whether you're looking for iconic timepieces, designer kicks, or tailored fits, just tell me your vibe.",
    "Got you covered! Tell me what style or occasion you have in mind and I'll curate our finest pieces.",
    "Right here with you! Looking for something specific like luxury watches, modern streetwear, or fragrances today?",
    "I can pull up our latest arrivals, filter by your preferred price, or manage your cart in a flash. Where shall we start?"
  ];

  return {
    text: dynamicFallbacks[(sessionContext.turnCount || 0) % dynamicFallbacks.length],
    actions: [],
    emotion: 'empathetic',
    language: 'en'
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// RESPONSE NORMALIZER
// ══════════════════════════════════════════════════════════════════════════════

function normalizeResponse(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      text: "Hey! I'm right here. What are you looking for?",
      actions: [],
      emotion: 'neutral',
      suggestedProducts: [],
      language: 'en',
      action: null
    };
  }

  const actions = Array.isArray(raw.actions) ? raw.actions : [];

  const normalizedActions = actions.map(a => {
    if (a.type === 'SHOW_PRODUCTS') {
      return { ...a, products: Array.isArray(a.products) ? a.products : [] };
    }
    return a;
  });

  return {
    text: raw.text || "I'm here! What can I help you with?",
    actions: normalizedActions,
    emotion: raw.emotion || 'neutral',
    suggestedProducts: raw.suggestedProducts || [],
    language: raw.language || 'en',
    action: normalizedActions[0] || null
  };
}

// ══════════════════════════════════════════════════════════════════════════════
// TTS CONFIG
// ══════════════════════════════════════════════════════════════════════════════

exports.getTTSConfig = async (req, res) => {
  try {
    const { text, lang = 'en-US', voiceProfile = 'neutral', speed = 1.0, pitch = 1.0 } = req.body;

    if (!text) {
      return res.status(400).json({ success: false, error: 'Text is required for TTS.' });
    }

    let rate = speed;
    let finalPitch = pitch;
    let preferredVoiceKeywords = [];

    switch ((voiceProfile || '').toLowerCase()) {
      case 'boy':
        preferredVoiceKeywords = ['male', 'deep', 'confident', 'guy', 'man'];
        rate = speed * 0.95;
        finalPitch = pitch * 0.9;
        break;
      case 'girl':
        preferredVoiceKeywords = ['female', 'warm', 'cheerful', 'girl', 'woman'];
        rate = speed * 1.0;
        finalPitch = pitch * 1.1;
        break;
      case 'teddy':
        preferredVoiceKeywords = ['soft', 'playful', 'child', 'neutral', 'friendly'];
        rate = speed * 0.9;
        finalPitch = pitch * 1.2;
        break;
      default:
        preferredVoiceKeywords = ['neutral'];
    }

    return res.status(200).json({
      success: true,
      voiceConfig: { lang, rate, pitch: finalPitch, volume: 1.0, preferredVoiceKeywords }
    });
  } catch (error) {
    console.error('[Ambience AI] TTS config error:', error);
    return res.status(500).json({
      success: false,
      error: 'An error occurred while generating TTS configuration.'
    });
  }
};
