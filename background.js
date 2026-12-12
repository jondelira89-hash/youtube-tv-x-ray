const CACHE_PREFIX = "ytvx-cache:";
const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const TRIVIA_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 100;
const pendingTrivia = new Map();

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || !["GET_METADATA", "GET_TRIVIA"].includes(message.type)) {
    return false;
  }

  handleMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ error: error instanceof Error ? error.message : String(error) });
    });

  return true;
});

async function handleMessage(message) {
  if (message.type === "GET_METADATA") {
    return getMetadata(message.show);
  }
  return getTrivia(message.show, message.captions, message.metadata);
}

async function getMetadata(show) {
  if (!show || !show.title) {
    throw new Error("Could not identify the current program.");
  }

  const { tmdbApiKey } = await chrome.storage.local.get("tmdbApiKey");
  if (!tmdbApiKey) {
    return { notice: "Add a TMDb API key in the extension options to load episode details." };
  }

  const cacheKey = `${CACHE_PREFIX}metadata:${await digest(JSON.stringify(show))}`;
  const cached = await readCache(cacheKey, METADATA_TTL_MS);
  if (cached) {
    return { metadata: cached, cached: true };
  }

  const searchUrl = new URL("https://api.themoviedb.org/3/search/tv");
  searchUrl.searchParams.set("api_key", tmdbApiKey);
  searchUrl.searchParams.set("query", show.title);
  const search = await fetchJson(searchUrl);
  const series = search.results && search.results[0];
  if (!series) {
    return { notice: "No matching TV series was found on TMDb." };
  }

  const metadata = {
    showName: series.name || show.title,
    seriesOverview: series.overview || "",
    episodeName: show.episodeTitle || "",
    episodeOverview: "",
    cast: []
  };

  if (show.season != null && show.episode != null) {
    const episodePath = `/3/tv/${series.id}/season/${show.season}/episode/${show.episode}`;
    const episodeUrl = new URL(`https://api.themoviedb.org${episodePath}`);
    episodeUrl.searchParams.set("api_key", tmdbApiKey);
    const creditsUrl = new URL(`https://api.themoviedb.org${episodePath}/credits`);
    creditsUrl.searchParams.set("api_key", tmdbApiKey);

    const [episode, credits] = await Promise.all([
      fetchJson(episodeUrl),
      fetchJson(creditsUrl)
    ]);

    metadata.episodeName = episode.name || metadata.episodeName;
    metadata.episodeOverview = episode.overview || "";
    metadata.cast = (credits.cast || []).slice(0, 12).map((person) => ({
      name: person.name || "",
      character: person.character || ""
    }));
  }

  await writeCache(cacheKey, metadata);
  return { metadata, cached: false };
}

async function getTrivia(show, captions, metadata) {
  if (!show || !show.title) {
    throw new Error("Could not identify the current program.");
  }
  const lines = Array.isArray(captions)
    ? captions.map((line) => String(line).trim()).filter(Boolean).slice(-20)
    : [];
  if (lines.length === 0) {
    return { notice: "No recent captions are available. Turn on captions and try again." };
  }

  const { geminiApiKey } = await chrome.storage.local.get("geminiApiKey");
  if (!geminiApiKey) {
    return { notice: "Add a Gemini API key in the extension options to generate scene context." };
  }

  const context = {
    title: show.title,
    season: show.season,
    episode: show.episode,
    episodeTitle: show.episodeTitle || "",
    captions: lines
  };
  const cacheKey = `${CACHE_PREFIX}trivia:${await digest(JSON.stringify(context))}`;
  const cached = await readCache(cacheKey, TRIVIA_TTL_MS);
  if (cached) {
    return { trivia: cached, cached: true };
  }

  if (pendingTrivia.has(cacheKey)) {
    return pendingTrivia.get(cacheKey);
  }

  const request = generateTrivia(context, metadata, geminiApiKey)
    .then(async (trivia) => {
      await writeCache(cacheKey, trivia);
      return { trivia, cached: false };
    })
    .finally(() => pendingTrivia.delete(cacheKey));
  pendingTrivia.set(cacheKey, request);
  return request;
}

async function generateTrivia(context, metadata, apiKey) {
  const prompt = [
    "You are a concise, careful TV companion. Use the supplied program details and recent captions only.",
    "Do not reveal plot events beyond the dialogue shown. Do not identify a speaker as certain unless the captions or cast context clearly support it.",
    "Never invent production trivia, quotes, or factual claims. If you cannot provide a well-supported fact, say so and focus on a cautious interpretation of the dialogue.",
    "Return only JSON with this shape:",
    '{"speaker":"short guess or Unknown","context":"one brief scene interpretation","facts":["0-2 concise, relevant facts"],"confidence":"low|medium|high"}',
    "Program details:",
    JSON.stringify({
      show: context.title,
      season: context.season,
      episode: context.episode,
      episodeTitle: context.episodeTitle,
      episodeOverview: metadata && metadata.episodeOverview
    }),
    "Recent captions (chronological):",
    JSON.stringify(context.captions)
  ].join("\n");

  const endpoint = new URL(
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
  );
  endpoint.searchParams.set("key", apiKey);

  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.3,
        responseMimeType: "application/json"
      }
    })
  });
  const body = await readJsonResponse(response, "Gemini");
  const text = body.candidates && body.candidates[0] &&
    body.candidates[0].content && body.candidates[0].content.parts &&
    body.candidates[0].content.parts.map((part) => part.text || "").join("");
  if (!text) {
    throw new Error("Gemini returned no scene analysis.");
  }

  let result;
  try {
    result = JSON.parse(text);
  } catch (_error) {
    throw new Error("Gemini returned invalid JSON for the scene analysis.");
  }

  return {
    speaker: typeof result.speaker === "string" ? result.speaker : "Unknown",
    context: typeof result.context === "string" ? result.context : "",
    facts: Array.isArray(result.facts)
      ? result.facts.filter((fact) => typeof fact === "string").slice(0, 2)
      : [],
    confidence: ["low", "medium", "high"].includes(result.confidence)
      ? result.confidence
      : "low"
  };
}

async function fetchJson(url) {
  const response = await fetch(url);
  return readJsonResponse(response, "TMDb");
}

async function readJsonResponse(response, service) {
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`${service} request failed (${response.status}): ${detail.slice(0, 240)}`);
  }
  return response.json();
}

async function digest(value) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readCache(key, ttlMs) {
  const stored = await chrome.storage.local.get(key);
  const entry = stored[key];
  if (!entry || Date.now() - entry.savedAt >= ttlMs) {
    if (entry) {
      await chrome.storage.local.remove(key);
    }
    return null;
  }
  return entry.value;
}

async function writeCache(key, value) {
  const stored = await chrome.storage.local.get(null);
  const entries = Object.entries(stored)
    .filter(([entryKey]) => entryKey.startsWith(CACHE_PREFIX))
    .sort((a, b) => a[1].savedAt - b[1].savedAt);
  const expiredOrExcess = entries.slice(0, Math.max(0, entries.length - MAX_CACHE_ENTRIES + 1));
  if (expiredOrExcess.length) {
    await chrome.storage.local.remove(expiredOrExcess.map(([entryKey]) => entryKey));
  }
  await chrome.storage.local.set({ [key]: { savedAt: Date.now(), value } });
}
