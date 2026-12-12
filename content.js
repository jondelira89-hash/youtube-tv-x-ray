(() => {
  const MAX_CAPTION_LINES = 20;
  const captionBuffer = [];
  let latestShow = null;
  let lastCaption = "";
  let panel;
  let content;
  let scanTimer;
  let hiddenByUser = false;
  const attachedVideos = new WeakSet();

  function createPanel() {
    panel = document.createElement("aside");
    panel.id = "ytvx-panel";
    panel.setAttribute("aria-label", "YouTube TV X-Ray");
    panel.innerHTML = `
      <header class="ytvx-header">
        <div>
          <div class="ytvx-eyebrow">X-RAY</div>
          <div class="ytvx-title">Waiting for the program title…</div>
        </div>
        <button class="ytvx-close" type="button" aria-label="Close X-Ray panel">×</button>
      </header>
      <div class="ytvx-content" aria-live="polite">
        <p class="ytvx-muted">Pause the video to see episode details and scene context.</p>
      </div>
    `;
    document.documentElement.appendChild(panel);
    content = panel.querySelector(".ytvx-content");
    panel.querySelector(".ytvx-close").addEventListener("click", () => {
      hiddenByUser = true;
      panel.classList.remove("ytvx-visible");
    });
  }

  function cleanText(value) {
    return (value || "").replace(/\s+/g, " ").trim();
  }

  function scrapeShow() {
    const candidates = [document.title];
    const selectors = [
      '[aria-label*="Season" i]',
      '[aria-label*="Episode" i]',
      '[title*="Season" i]',
      '[title*="Episode" i]'
    ];
    for (const element of document.querySelectorAll(selectors.join(","))) {
      const text = cleanText(element.getAttribute("aria-label") || element.getAttribute("title"));
      if (text && text.length < 240) {
        candidates.unshift(text);
      }
    }

    for (const candidate of candidates) {
      const parsed = parseTitle(cleanText(candidate));
      if (parsed) {
        return parsed;
      }
    }

    const title = cleanText(document.title).replace(/\s*[-|]\s*YouTube TV\s*$/i, "");
    return title ? { title, season: null, episode: null, episodeTitle: "" } : null;
  }

  function parseTitle(value) {
    const patterns = [
      /^(.+?)\s+S(\d{1,2})\s*E(\d{1,3})(?:\s*[-:|]\s*(.*))?$/i,
      /^(.+?)\s+Season\s+(\d{1,2})\s*,?\s*Episode\s+(\d{1,3})(?:\s*[-:|]\s*(.*))?$/i
    ];
    for (const pattern of patterns) {
      const match = value.match(pattern);
      if (match) {
        return {
          title: cleanText(match[1]),
          season: Number(match[2]),
          episode: Number(match[3]),
          episodeTitle: cleanText(match[4] || "")
        };
      }
    }
    return null;
  }

  function findCaptions() {
    const nodes = document.querySelectorAll(
      ".ytp-caption-window-container, .caption-window, [class*='caption-window']"
    );
    const text = Array.from(nodes)
      .map((node) => cleanText(node.innerText || node.textContent))
      .filter(Boolean)
      .join("\n");

    if (!text || isAdShowing()) {
      return;
    }

    for (const line of text.split(/\n+/).map(cleanText).filter(Boolean)) {
      if (line === lastCaption) {
        continue;
      }
      lastCaption = line;
      captionBuffer.push(line);
      if (captionBuffer.length > MAX_CAPTION_LINES) {
        captionBuffer.shift();
      }
    }
  }

  function isAdShowing() {
    const badgeSelectors = [
      '[aria-label="Ad" i]',
      '[aria-label^="Ad " i]',
      '[title="Ad" i]',
      ".ytp-ad-player-overlay"
    ];
    for (const element of document.querySelectorAll(badgeSelectors.join(","))) {
      if (element.getClientRects().length > 0) {
        return true;
      }
    }
    return false;
  }

  function attachVideoEvents() {
    for (const video of document.querySelectorAll("video")) {
      if (attachedVideos.has(video)) {
        continue;
      }
      attachedVideos.add(video);
      video.addEventListener("pause", openAndLoad);
      video.addEventListener("play", () => {
        hiddenByUser = false;
        panel.classList.remove("ytvx-visible");
      });
      if (video.paused && !hiddenByUser) {
        panel.classList.add("ytvx-visible");
      }
    }
  }

  function scanPage() {
    const nextShow = scrapeShow();
    if (nextShow && JSON.stringify(nextShow) !== JSON.stringify(latestShow)) {
      latestShow = nextShow;
      captionBuffer.length = 0;
      lastCaption = "";
      panel.querySelector(".ytvx-title").textContent = formatShow(nextShow);
    }
    findCaptions();
    attachVideoEvents();
  }

  function scheduleScan() {
    if (scanTimer) {
      return;
    }
    scanTimer = window.setTimeout(() => {
      scanTimer = null;
      scanPage();
    }, 700);
  }

  async function openAndLoad() {
    if (hiddenByUser || isAdShowing()) {
      return;
    }
    panel.classList.add("ytvx-visible");
    scanPage();
    renderMessage("Loading episode details and scene context…");

    if (!latestShow) {
      renderMessage("Could not identify the current program. Try opening the player controls.");
      return;
    }

    try {
      const result = await chrome.runtime.sendMessage({
        type: "GET_METADATA",
        show: latestShow
      });
      if (result && result.error) {
        throw new Error(result.error);
      }

      const metadata = result && result.metadata;
      const triviaResult = await chrome.runtime.sendMessage({
        type: "GET_TRIVIA",
        show: latestShow,
        captions: captionBuffer.slice(-MAX_CAPTION_LINES),
        metadata
      });
      if (triviaResult && triviaResult.error) {
        throw new Error(triviaResult.error);
      }
      renderDetails(metadata, (result && result.notice) || (triviaResult && triviaResult.notice), triviaResult && triviaResult.trivia);
    } catch (error) {
      renderMessage(`X-Ray could not load: ${error.message}`);
    }
  }

  function formatShow(show) {
    const episode = show.season == null || show.episode == null
      ? ""
      : ` · S${show.season} E${show.episode}`;
    return `${show.title}${episode}${show.episodeTitle ? ` · ${show.episodeTitle}` : ""}`;
  }

  function renderMessage(message) {
    content.replaceChildren();
    const paragraph = document.createElement("p");
    paragraph.className = "ytvx-muted";
    paragraph.textContent = message;
    content.appendChild(paragraph);
  }

  function renderDetails(metadata, notice, trivia) {
    content.replaceChildren();
    if (metadata) {
      if (metadata.episodeOverview) {
        addSection("Episode", metadata.episodeOverview);
      } else if (metadata.seriesOverview) {
        addSection("Series", metadata.seriesOverview);
      }
      if (metadata.cast && metadata.cast.length) {
        const castText = metadata.cast
          .map((person) => person.character ? `${person.name} — ${person.character}` : person.name)
          .filter(Boolean)
          .join("\n");
        addSection("Cast", castText);
      }
    }
    if (trivia) {
      addSection("Scene context", trivia.context || "No scene interpretation available.");
      if (trivia.speaker && trivia.speaker !== "Unknown") {
        addSection("Likely speaker", trivia.speaker);
      }
      if (trivia.facts && trivia.facts.length) {
        addSection("Related facts", trivia.facts.join("\n"));
      }
      const confidence = document.createElement("p");
      confidence.className = "ytvx-confidence";
      confidence.textContent = `Confidence: ${trivia.confidence}`;
      content.appendChild(confidence);
    }
    if (notice) {
      addSection("Setup", notice);
    }
    if (!metadata && !trivia && !notice) {
      renderMessage("No episode details or scene context were returned.");
    }
  }

  function addSection(title, text) {
    const section = document.createElement("section");
    section.className = "ytvx-section";
    const heading = document.createElement("h3");
    heading.textContent = title;
    const paragraph = document.createElement("p");
    paragraph.textContent = text;
    section.append(heading, paragraph);
    content.appendChild(section);
  }

  createPanel();
  scanPage();
  new MutationObserver(scheduleScan).observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["aria-label", "title"]
  });
})();
