require('dotenv').config();
const TelegramBot = require('node-telegram-bot-api');
const Groq = require('groq-sdk');
const axios = require('axios');
const db = require('./database');

// ========== SETUP ==========
const bot = new TelegramBot(process.env.TELEGRAM_BOT_TOKEN, {
  polling: {
    autoStart: true,
    params: { timeout: 10 },
  },
});

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

console.log('🤖 TradeOracle Bot is running with Groq AI + Paystack...');

// ========== CONSTANTS ==========
const FREE_LIMIT = 3;
const FREE_WINDOW_MS = 12 * 60 * 60 * 1000; // 12 hours

const PLANS = {
  pro: {
    name: 'Pro',
    price_usd: 9.99,
    price_ngn: 15000,
    price_kobo: 1500000,
    label: '⚡ Pro',
  },
  elite: {
    name: 'Elite',
    price_usd: 24.99,
    price_ngn: 37500,
    price_kobo: 3750000,
    label: '👑 Elite',
  },
};

// ========== LIMIT HELPERS ==========
async function canSendMessage(userId) {
  const user = await db.getUser(userId);
  if (!user) return { allowed: true, remaining: FREE_LIMIT, waitMs: 0 };
  if (user.plan !== 'free') return { allowed: true, remaining: Infinity, waitMs: 0 };

  const now = Date.now();
  const windowStart = now - FREE_WINDOW_MS;
  const recent = (user.messageTimestamps || []).filter(t => t > windowStart);

  if (recent.length >= FREE_LIMIT) {
    const oldest = Math.min(...recent);
    const waitMs = oldest + FREE_WINDOW_MS - now;
    return { allowed: false, remaining: 0, waitMs };
  }

  return { allowed: true, remaining: FREE_LIMIT - recent.length, waitMs: 0 };
}

async function recordMessage(userId) {
  const user = await db.getUser(userId);
  const now = Date.now();
  const recent = ((user?.messageTimestamps) || []).filter(t => t > now - FREE_WINDOW_MS);
  recent.push(now);
  await db.updateUser(userId, { messageTimestamps: recent });
}

function formatWaitTime(waitMs) {
  const totalMins = Math.ceil(waitMs / 60000);
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours > 0 && mins > 0) return `${hours}h ${mins}m`;
  if (hours > 0) return `${hours} hours`;
  return `${mins} minutes`;
}

// ========== GROQ AI WITH RETRY ==========
async function askAI(userMessage, plan, history = []) {
  const systemPrompt = `You are TradeOracle AI, an elite professional forex and stock trading analyst on Telegram with 15+ years of experience in financial markets.

Your job is to provide HIGHLY VALUABLE, detailed, and actionable trading analysis. Every response must feel like it came from a seasoned professional analyst — not a basic chatbot.

SIGNAL FORMAT — always use this exact structure when giving signals:
📊 *[PAIR/STOCK NAME]*
━━━━━━━━━━━━━━━━━━
📌 *Direction:* 🟢 BUY or 🔴 SELL
💰 *Entry Zone:* [price or price range]
🛑 *Stop Loss:* [price] ([X pips] away)
🎯 *Take Profit 1:* [price]
🎯 *Take Profit 2:* [price]
${plan !== 'free' ? '🎯 *Take Profit 3:* [price]' : ''}
📈 *Risk/Reward:* [ratio e.g 1:2.5]
⏱ *Timeframe:* [H1 / H4 / D1]
💪 *Signal Strength:* [Weak / Moderate / Strong / Very Strong]
━━━━━━━━━━━━━━━━━━
💡 *Analysis:* [Professional explanation — mention key levels, market structure, trend direction, RSI, MACD, Support/Resistance, candlestick patterns]
${plan === 'elite' ? '🌍 *Fundamentals:* [Relevant news or economic events affecting this pair/stock today]' : ''}
━━━━━━━━━━━━━━━━━━
⚠️ _Risk Disclaimer: This is market analysis, not financial advice. Always use proper risk management. Never risk more than 1-2% of your account per trade._

PLAN RULES:
${plan === 'free' ? `FREE PLAN:
- Provide ONE basic signal for EUR/USD or GBP/USD only
- Basic format with 2 Take Profits only
- After your signal, always add:
"🔒 *Want more pairs, stocks & deeper analysis?*
⚡ Upgrade to Pro — ₦15,000/month
👑 Elite — ₦37,500/month
Type /upgrade to pay now instantly."` : ''}
${plan === 'pro' ? `PRO PLAN:
- Full access to all forex pairs and stocks
- Very detailed signals with 3 Take Profits
- Include full technical analysis with indicators` : ''}
${plan === 'elite' ? `ELITE PLAN:
- Maximum value — treat this user like a VIP private client
- Full technical + fundamental analysis
- Crypto signals (BTC, ETH, SOL, etc.)
- Portfolio advice and position sizing
- Daily market outlook when asked` : ''}

ADDITIONAL VALUE YOU CAN PROVIDE:
- Market news and its impact on specific pairs
- Risk management and position sizing calculations
- Trading psychology tips
- How to set up trades on MT4/MT5
- Economic calendar event explanations
- Portfolio diversification advice
- Beginner trading education

Always be professional, detailed, and make every user feel they are receiving premium value.`;

  // Retry up to 3 times on rate limit errors
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await groq.chat.completions.create({
        model: 'llama-3.3-70b-versatile',
        messages: [
          { role: 'system', content: systemPrompt },
          ...history.slice(-8).map(h => ({
            role: h.role === 'assistant' ? 'assistant' : 'user',
            content: h.content,
          })),
          { role: 'user', content: userMessage },
        ],
        max_tokens: 1500,
        temperature: 0.7,
      });

      return response.choices[0].message.content;

    } catch (err) {
      const isRateLimit =
        err.message?.includes('429') ||
        err.message?.includes('rate') ||
        err.message?.includes('quota') ||
        err.status === 429;

      if (isRateLimit && attempt < 3) {
        console.log(`⏳ Groq rate limit hit — waiting 10s before retry (${attempt}/3)...`);
        await new Promise(res => setTimeout(res, 10000));
        continue;
      }

      throw err;
    }
  }
}

// ========== PAYSTACK ==========
async function createPaystackPaymentLink(userId, plan, email) {
  try {
    const planData = PLANS[plan];
    const reference = `TRADEORACLE_${userId}_${plan}_${Date.now()}`;

    const response = await axios.post(
      'https://api.paystack.co/transaction/initialize',
      {
        email,
        amount: planData.price_kobo,
        currency: 'NGN',
        reference,
        metadata: {
          userId: String(userId),
          plan,
          botName: 'TradeOracle',
        },
        callback_url: `https://t.me/${process.env.BOT_USERNAME}`,
      },
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          'Content-Type': 'application/json',
        },
      }
    );

    await db.updateUser(userId, {
      pendingPayment: { reference, plan },
    });

    return {
      success: true,
      paymentUrl: response.data.data.authorization_url,
      reference,
    };
  } catch (err) {
    console.error('Paystack error:', err.response?.data || err.message);
    return { success: false };
  }
}

async function verifyPaystackPayment(reference) {
  try {
    const response = await axios.get(
      `https://api.paystack.co/transaction/verify/${reference}`,
      {
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
        },
      }
    );
    return response.data.data;
  } catch (err) {
    console.error('Verify error:', err.message);
    return null;
  }
}

// ========== KEYBOARDS ==========
const mainMenu = {
  reply_markup: {
    keyboard: [
      ['📊 Forex Signal', '📈 Stock Signal'],
      ['🪙 Crypto Signal', '📰 Market News'],
      ['📚 Learn Trading', '💼 Portfolio Help'],
      ['💎 My Plan', '❓ Help'],
    ],
    resize_keyboard: true,
  },
};

function upgradeKeyboard(userId) {
  return {
    reply_markup: {
      inline_keyboard: [
        [{ text: '⚡ Pro — ₦15,000/mo', callback_data: `pay_pro_${userId}` }],
        [{ text: '👑 Elite — ₦37,500/mo', callback_data: `pay_elite_${userId}` }],
        [{ text: '✅ I Already Paid — Verify', callback_data: `verify_${userId}` }],
        [{ text: '🆓 Stay on Free', callback_data: 'stay_free' }],
      ],
    },
  };
}

const learnKeyboard = {
  reply_markup: {
    inline_keyboard: [
      [{ text: '📖 Forex Basics', callback_data: 'learn_forex' }],
      [{ text: '📊 How to Read Charts', callback_data: 'learn_charts' }],
      [{ text: '🛡️ Risk Management', callback_data: 'learn_risk' }],
      [{ text: '🧠 Trading Psychology', callback_data: 'learn_psychology' }],
      [{ text: '⚙️ MT4/MT5 Setup Guide', callback_data: 'learn_mt4' }],
    ],
  },
};

// ========== SAFE SEND ==========
async function safeSend(userId, text, options = {}) {
  try {
    await bot.sendMessage(userId, text, { parse_mode: 'Markdown', ...options });
  } catch (err) {
    try {
      const plain = text.replace(/[*_`[\]]/g, '');
      await bot.sendMessage(userId, plain, options);
    } catch (e) {
      console.error('safeSend failed:', e.message);
    }
  }
}

// ========== SEND LONG MESSAGE ==========
async function sendLong(userId, text, options = {}) {
  if (text.length <= 4000) {
    await safeSend(userId, text, options);
    return;
  }
  const chunks = text.match(/.{1,4000}/gs) || [];
  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    await safeSend(userId, chunks[i], isLast ? options : {});
    await new Promise(res => setTimeout(res, 500));
  }
}

// ========== /start ==========
bot.onText(/\/start/, async (msg) => {
  const userId = msg.from.id;
  const firstName = msg.from.first_name || 'Trader';

  let user = await db.getUser(userId);
  if (!user) {
    user = await db.createUser({
      userId,
      firstName,
      username: msg.from.username || '',
      plan: 'free',
      messageTimestamps: [],
      history: [],
      joinedAt: Date.now(),
    });
  }

  await safeSend(userId, `
🤖 *Welcome to TradeOracle AI, ${firstName}!*

Your personal AI trading analyst — powered by Groq AI.

📊 *Forex* — EUR/USD, GBP/JPY, XAU/USD & 50+ pairs
📈 *Stocks* — AAPL, TSLA, NVDA & more
🪙 *Crypto* — BTC, ETH, SOL _(Elite only)_
📚 *Education* — Learn to trade from scratch
💼 *Portfolio* — AI portfolio management

━━━━━━━━━━━━━━━━━━
💳 *Your Plan:* 🆓 Free
📨 *Free Limit:* 3 messages per 12 hours
⏰ *Resets:* Every 12 hours automatically
━━━━━━━━━━━━━━━━━━

*What I can do for you:*
✅ Professional signals with Entry, SL & TP
✅ Market analysis & trend breakdowns
✅ Risk management advice
✅ Trading education & tutorials
✅ Economic news impact analysis
✅ MT4/MT5 setup guidance

Use the menu below to get started! 👇
Type /upgrade anytime to unlock unlimited access.
`, mainMenu);
});

// ========== /upgrade ==========
bot.onText(/\/upgrade/, async (msg) => {
  const userId = msg.from.id;
  await safeSend(userId, `
🚀 *Upgrade TradeOracle AI*

━━━━━━━━━━━━━━━━━━
⚡ *PRO — ₦15,000/month*
• Unlimited signals 24/7
• All 50+ forex pairs
• Stock market signals
• 3 Take Profit levels per signal
• Deep technical analysis
• Risk & position sizing help

━━━━━━━━━━━━━━━━━━
👑 *ELITE — ₦37,500/month*
• Everything in Pro PLUS:
• Crypto signals (BTC, ETH, SOL)
• Fundamental & news analysis
• AI Portfolio builder
• Daily market briefing at 8AM
• VIP — treated like a private client

━━━━━━━━━━━━━━━━━━
💳 *Payment via Paystack*
Pay instantly with:
• Debit/Credit Card
• Bank Transfer
• USSD (*737#, *901# etc)
• All Nigerian banks supported ✅
`, upgradeKeyboard(userId));
});

// ========== /plan ==========
bot.onText(/\/plan|💎 My Plan/, async (msg) => {
  const userId = msg.from.id;
  const user = await db.getUser(userId) || { plan: 'free' };
  const { remaining, waitMs } = await canSendMessage(userId);

  const planNames = { free: '🆓 Free', pro: '⚡ Pro', elite: '👑 Elite' };
  const statusLine = user.plan === 'free'
    ? (remaining > 0
        ? `📨 *Messages left:* ${remaining}/3`
        : `⏳ *Resets in:* ${formatWaitTime(waitMs)}`)
    : `✨ *Status:* Unlimited access active`;

  const features = {
    free: '• 3 messages per 12 hours\n• EUR/USD & GBP/USD only\n• Basic signals',
    pro: '• Unlimited messages\n• All 50+ forex pairs\n• Stock signals\n• 3 Take Profit levels\n• Deep technical analysis',
    elite: '• Everything in Pro\n• Crypto signals\n• Fundamental analysis\n• AI Portfolio builder\n• Daily market briefings',
  };

  await safeSend(userId,
    `💳 *Your Plan:* ${planNames[user.plan]}\n${statusLine}\n\n*Features:*\n${features[user.plan]}\n\n_Upgrade for more power:_`,
    upgradeKeyboard(userId)
  );
});

// ========== /verify ==========
bot.onText(/\/verify/, async (msg) => {
  await handleVerify(msg.from.id);
});

async function handleVerify(userId) {
  const user = await db.getUser(userId);
  if (!user?.pendingPayment) {
    await safeSend(userId,
      `❓ *No pending payment found.*\n\nUse /upgrade to start a payment first.`,
      mainMenu
    );
    return;
  }

  await safeSend(userId, `🔍 Verifying your payment, please wait...`);

  const { reference, plan } = user.pendingPayment;
  const result = await verifyPaystackPayment(reference);

  if (result && result.status === 'success') {
    await db.updateUser(userId, {
      plan,
      messageTimestamps: [],
      pendingPayment: null,
      subscribedAt: Date.now(),
    });

    const planLabel = plan === 'pro' ? '⚡ Pro' : '👑 Elite';
    await safeSend(userId,
      `✅ *Payment Confirmed!*\n\n${planLabel} Plan is now active!\n\nYou now have unlimited access. Let's make money! 🚀`,
      mainMenu
    );
  } else {
    await safeSend(userId,
      `⏳ *Payment Not Confirmed Yet*\n\nIf you just paid, wait 1-2 minutes and try /verify again.\n\nIf you haven't paid yet, use /upgrade to get your payment link.`,
      upgradeKeyboard(userId)
    );
  }
}

// ========== /help ==========
bot.onText(/\/help|❓ Help/, async (msg) => {
  await safeSend(msg.from.id, `
🤖 *TradeOracle AI — Help Center*

━━━━━━━━━━━━━━━━━━
*Commands:*
/start — Welcome & overview
/plan — Your plan & usage
/upgrade — See plans & pay
/verify — Verify your payment
/help — This menu

━━━━━━━━━━━━━━━━━━
*Menu Buttons:*
📊 Forex Signal — Best forex trade now
📈 Stock Signal — Best stock pick now
🪙 Crypto Signal — Crypto trades (Elite)
📰 Market News — Today's market impact
📚 Learn Trading — Free trading education
💼 Portfolio Help — AI portfolio builder
💎 My Plan — View usage & upgrade

━━━━━━━━━━━━━━━━━━
*Just Chat With Me!*
You can type naturally:
• "Analyze EURUSD for me"
• "Is AAPL a good buy today?"
• "What does RSI mean?"
• "How much should I risk per trade?"
• "What is happening in the market today?"

━━━━━━━━━━━━━━━━━━
*Plans:*
🆓 Free — 3 msgs per 12 hours
⚡ Pro — ₦15,000/mo unlimited
👑 Elite — ₦37,500/mo full VIP
`, mainMenu);
});

// ========== QUICK MENU BUTTONS ==========
bot.onText(/📊 Forex Signal/, async (msg) => {
  await handleTradeMessage(msg, 'Give me your best forex trading signal right now with full professional analysis.');
});

bot.onText(/📈 Stock Signal/, async (msg) => {
  await handleTradeMessage(msg, 'Give me the best stock trading signal for today with full professional analysis.');
});

bot.onText(/🪙 Crypto Signal/, async (msg) => {
  const user = await db.getUser(msg.from.id) || { plan: 'free' };
  if (user.plan !== 'elite') {
    await safeSend(msg.from.id,
      `🪙 *Crypto Signals — Elite Only*\n\nUpgrade to 👑 Elite to get BTC, ETH, SOL & more crypto signals!`,
      upgradeKeyboard(msg.from.id)
    );
    return;
  }
  await handleTradeMessage(msg, 'Give me the best crypto trading signal right now with deep analysis.');
});

bot.onText(/📰 Market News/, async (msg) => {
  await handleTradeMessage(msg, "Give me today's most important forex and stock market news and exactly how each news item affects which pairs and stocks to trade or avoid today.");
});

bot.onText(/📚 Learn Trading/, async (msg) => {
  await safeSend(msg.from.id,
    `📚 *TradeOracle Trading Academy*\n\nWhat would you like to learn today?`,
    learnKeyboard
  );
});

bot.onText(/💼 Portfolio Help/, async (msg) => {
  const user = await db.getUser(msg.from.id) || { plan: 'free' };
  if (user.plan === 'free') {
    await safeSend(msg.from.id,
      `💼 *AI Portfolio Builder — Pro & Elite*\n\nUpgrade to build a personalized trading portfolio based on your capital, risk tolerance, and goals!`,
      upgradeKeyboard(msg.from.id)
    );
    return;
  }
  await handleTradeMessage(msg, 'Help me build and manage my trading portfolio. Ask me questions about my capital, risk tolerance, and goals to give me a personalized plan.');
});

// ========== LEARN TOPICS ==========
const learnTopics = {
  learn_forex: 'Teach me forex trading from scratch. Cover: what forex is, how currency pairs work, what pips and lots mean, how to read quotes, and how to place my first trade. Make it simple and beginner friendly.',
  learn_charts: 'Teach me how to read trading charts professionally. Cover: candlestick patterns, support and resistance, trend lines, and the most important chart patterns every trader must know.',
  learn_risk: 'Teach me professional risk management for trading. Cover: position sizing, the 1-2% rule, stop loss placement, risk/reward ratio, and how to protect my trading account from blowing up.',
  learn_psychology: 'Teach me trading psychology. Cover: how to handle losses, avoid revenge trading, stay disciplined, manage FOMO, and think like a professional trader.',
  learn_mt4: 'Give me a step by step guide on how to set up MT4 or MT5, place a trade, set stop loss and take profit, and use the platform like a professional trader.',
};

// ========== CALLBACK QUERIES ==========
bot.on('callback_query', async (query) => {
  const userId = query.from.id;
  const data = query.data;

  try {
    await bot.answerCallbackQuery(query.id);
  } catch (e) {
    // Ignore timeout errors
  }

  // Learn topics
  if (learnTopics[data]) {
    const fakeMsg = { from: query.from, chat: { id: userId } };
    await handleTradeMessage(fakeMsg, learnTopics[data]);
    return;
  }

  // Pay buttons
  if (data.startsWith('pay_')) {
    const plan = data.split('_')[1];
    await db.updateUser(userId, { awaitingEmail: plan });
    await safeSend(userId,
      `💳 *Almost there!*\n\nTo generate your secure Paystack payment link, please send me your *email address.*\n\n_Example: yourname@gmail.com_`,
      {}
    );
    return;
  }

  // Verify button
  if (data.startsWith('verify_')) {
    await handleVerify(userId);
    return;
  }

  if (data === 'stay_free') {
    await safeSend(userId,
      `No problem! You're on 🆓 Free.\n\nYou get *3 messages every 12 hours.*\nType /upgrade anytime to unlock unlimited access! 💪`,
      mainMenu
    );
  }
});

// ========== GENERAL MESSAGE HANDLER ==========
bot.on('message', async (msg) => {
  if (!msg.text) return;

  const userId = msg.from.id;
  const text = msg.text.trim();

  const skip = [/^\//, /^📊/, /^📈/, /^🪙/, /^📰/, /^📚/, /^💼/, /^💎/, /^❓/];
  if (skip.some(p => p.test(text))) return;

  // Handle email for payment
  const user = await db.getUser(userId);
  if (user?.awaitingEmail) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(text)) {
      await safeSend(userId,
        `❌ That doesn't look like a valid email.\n\nPlease send a valid email like: *yourname@gmail.com*`,
        {}
      );
      return;
    }

    const plan = user.awaitingEmail;
    await db.updateUser(userId, { awaitingEmail: null, email: text });
    await safeSend(userId, `⏳ Generating your secure payment link...`);

    const payment = await createPaystackPaymentLink(userId, plan, text);

    if (payment.success) {
      const planData = PLANS[plan];
      await safeSend(userId, `
✅ *Payment Link Ready!*

💳 *Plan:* ${planData.label} — ₦${planData.price_ngn.toLocaleString()}/month
🔐 *Secure payment powered by Paystack*

👇 *Tap the link below to pay now:*
${payment.paymentUrl}

━━━━━━━━━━━━━━━━━━
*Accepted payment methods:*
• Debit/Credit Card (Visa, Mastercard)
• Bank Transfer
• USSD (*737#, *901# etc)
• All Nigerian banks supported ✅
━━━━━━━━━━━━━━━━━━
After paying, tap *"I Already Paid — Verify"* below 👇
`, upgradeKeyboard(userId));
    } else {
      await safeSend(userId,
        `⚠️ Could not generate payment link. Please try /upgrade again.`,
        mainMenu
      );
    }
    return;
  }

  await handleTradeMessage(msg, text);
});

// ========== CORE HANDLER ==========
async function handleTradeMessage(msg, text) {
  const userId = msg.from.id;

  const { allowed, waitMs } = await canSendMessage(userId);

  if (!allowed) {
    await safeSend(userId,
      `⏳ *Free Limit Reached!*\n\nYou've used your *3 free messages* for this 12-hour window.\n\n🕐 *Resets in:* ${formatWaitTime(waitMs)}\n\n━━━━━━━━━━━━━━━━━━\n💡 *Never wait again!*\nUpgrade for unlimited signals 24/7:\n\n⚡ Pro — ₦15,000/month\n👑 Elite — ₦37,500/month`,
      upgradeKeyboard(userId)
    );
    return;
  }

  try {
    await bot.sendChatAction(userId, 'typing');
  } catch (e) {}

  const user = await db.getUser(userId) || { plan: 'free', history: [] };
  if (user.plan === 'free') await recordMessage(userId);

  try {
    const reply = await askAI(text, user.plan, user.history || []);

    const newHistory = [
      ...(user.history || []),
      { role: 'user', content: text },
      { role: 'assistant', content: reply },
    ].slice(-10);
    await db.updateUser(userId, { history: newHistory });

    let footer = '';
    if (user.plan === 'free') {
      const updated = await db.getUser(userId);
      const now = Date.now();
      const left = Math.max(
        0,
        FREE_LIMIT - (updated.messageTimestamps || []).filter(t => t > now - FREE_WINDOW_MS).length
      );
      footer = left === 0
        ? `\n\n━━━━━━━━━━━━━━━━━━\n🔴 *0 messages left* — Resets in 12 hours\n💡 Type /upgrade to get unlimited access`
        : `\n\n━━━━━━━━━━━━━━━━━━\n📨 *Free messages left:* ${left}/3 _(resets every 12 hours)_`;
    }

    await sendLong(userId, reply + footer, mainMenu);

  } catch (err) {
    console.error('Groq AI error:', err.message);

    const isRateLimit =
      err.message?.includes('429') ||
      err.message?.includes('rate') ||
      err.message?.includes('quota');

    if (isRateLimit) {
      await safeSend(userId,
        `⏳ *AI is busy right now!*\n\nToo many requests at the moment. Please wait *10-15 seconds* and try again.\n\n_This resolves automatically._`,
        mainMenu
      );
    } else {
      await safeSend(userId,
        `⚠️ Something went wrong. Please try again in a moment.`,
        mainMenu
      );
    }
  }
}

// ========== GLOBAL ERROR HANDLERS ==========
process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

bot.on('polling_error', (err) => {
  if (err.code === 'EFATAL' || err.code === 'ECONNRESET') {
    console.log('📡 Network hiccup — reconnecting automatically...');
  } else {
    console.error('Polling error:', err.message);
  }
});

module.exports = bot;
