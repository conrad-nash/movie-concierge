function cleanUrl(url) {
  return String(url || '').replace(/\/+$/, '');
}

async function listOllamaModels(ollamaUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${cleanUrl(ollamaUrl)}/api/tags`, { signal: controller.signal });
    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`);
    const data = await res.json();
    return (data.models || []).map((m) => ({
      name: m.name,
      sizeBytes: m.size || 0,
      parameterSize: m.details?.parameter_size || '',
      family: m.details?.family || '',
      isCloud: Boolean(m.remote_host)
    }));
  } finally {
    clearTimeout(timer);
  }
}

function extractJson(rawText) {
  if (!rawText) throw new Error('Empty LLM response');
  // Strip <think>...</think> blocks from reasoning models like deepseek-r1
  let text = String(rawText).replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  // Strip markdown code fences if present
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    text = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(text);
  } catch {
    // Fallback: locate outermost JSON object or array
    const firstObj = text.indexOf('{');
    const lastObj = text.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      return JSON.parse(text.slice(firstObj, lastObj + 1));
    }
    const firstArr = text.indexOf('[');
    const lastArr = text.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      return JSON.parse(text.slice(firstArr, lastArr + 1));
    }
    throw new Error(`Could not parse JSON from LLM output: ${text.slice(0, 240)}`);
  }
}

async function callOllama({
  ollamaUrl,
  model,
  systemPrompt,
  userPrompt,
  messages = null,
  expectJson = true,
  maxTokens = null,
  temperature = 0.25
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 300000); // generous timeout for CPU-only local Ollama
  try {
    const options = {
      temperature
    };
    if (maxTokens) {
      options.num_predict = maxTokens;
    }
    const chatMessages =
      Array.isArray(messages) && messages.length > 0
        ? [
            { role: 'system', content: systemPrompt },
            ...messages.map((m) => ({
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: String(m.content || '')
            }))
          ]
        : [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt }
          ];
    const body = {
      model,
      stream: false,
      keep_alive: '10m',
      messages: chatMessages,
      options
    };
    // Avoid format:"json" on thinking models like deepseek-r1 because it can interfere with <think> blocks
    if (expectJson && !/deepseek-r1|r1:/i.test(model)) {
      body.format = 'json';
    }
    const res = await fetch(`${cleanUrl(ollamaUrl)}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Ollama HTTP ${res.status}: ${errText.slice(0, 200)}`);
    }
    const data = await res.json();
    const content = data?.message?.content || '';
    return {
      provider: 'ollama',
      model,
      text: content,
      parsed: expectJson ? extractJson(content) : null,
      groundingUrls: []
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callGemini({
  apiKey,
  model,
  systemPrompt,
  userPrompt,
  messages = null,
  useSearchGrounding = false,
  expectJson = true,
  disableThinking = false,
  maxTokens = null,
  temperature = 0.25
}) {
  if (!apiKey) throw new Error('Gemini API key is not configured in Settings.');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const generationConfig = {
      temperature
    };
    if (maxTokens) {
      generationConfig.maxOutputTokens = maxTokens;
    }
    // Disable thinking tokens on Gemini 2.5 Flash models when fast structured picking is requested
    if (disableThinking && /gemini-2\.5-flash/i.test(model)) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const contents =
      Array.isArray(messages) && messages.length > 0
        ? messages.map((m) => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: String(m.content || '') }]
          }))
        : [{ role: 'user', parts: [{ text: userPrompt }] }];
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents,
      generationConfig
    };
    if (useSearchGrounding) {
      body.tools = [{ google_search: {} }];
    } else if (expectJson) {
      body.generationConfig.responseMimeType = 'application/json';
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Gemini HTTP ${res.status}: ${errText.slice(0, 250)}`);
    }
    const data = await res.json();
    const candidate = data?.candidates?.[0];
    const parts = candidate?.content?.parts || [];
    const content = parts.map((p) => p.text || '').join('\n').trim();

    const chunks = candidate?.groundingMetadata?.groundingChunks || [];
    const groundingUrls = chunks
      .filter((c) => c.web?.uri)
      .map((c) => ({
        title: c.web.title || c.web.uri,
        url: c.web.uri,
        source: 'Google Search',
        published: ''
      }));

    return {
      provider: 'gemini',
      model,
      text: content,
      parsed: expectJson ? extractJson(content) : null,
      groundingUrls
    };
  } finally {
    clearTimeout(timer);
  }
}

async function callLLM({
  settings,
  systemPrompt,
  userPrompt,
  messages = null,
  useGeminiSearchGrounding = false,
  expectJson = true,
  disableThinking = false,
  maxTokens = null,
  temperature = 0.25
}) {
  const provider = (settings.llm_provider || 'ollama').toLowerCase();
  if (provider === 'gemini') {
    const enableGrounding =
      useGeminiSearchGrounding && String(settings.gemini_search_grounding || 'true') === 'true';
    return callGemini({
      apiKey: settings.gemini_api_key,
      model: settings.gemini_model || 'gemini-2.5-flash-lite',
      systemPrompt,
      userPrompt,
      messages,
      useSearchGrounding: enableGrounding,
      expectJson,
      disableThinking,
      maxTokens,
      temperature
    });
  }
  return callOllama({
    ollamaUrl: settings.ollama_url || 'http://localhost:11434',
    model: settings.ollama_model || 'mistral:latest',
    systemPrompt,
    userPrompt,
    messages,
    expectJson,
    maxTokens,
    temperature
  });
}

module.exports = {
  listOllamaModels,
  callLLM,
  extractJson
};
