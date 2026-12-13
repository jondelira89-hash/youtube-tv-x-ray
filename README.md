# YouTube TV X-Ray

A load-unpacked Chrome Manifest V3 starter that shows a companion panel when a
YouTube TV video is paused. It reads visible program labels and captions from
the page, loads optional episode/cast information from TMDb, and can request
optional scene context from Gemini.

## How it works

The content script keeps up to 20 recent caption lines in memory and watches
for video pause events. On pause, it asks the service worker for TMDb metadata
and scene context. Scene context is requested only when captions and a Gemini
API key are available.

```mermaid
sequenceDiagram
    participant Video as YouTube TV video
    participant Page as Content script
    participant Worker as Extension service worker
    participant Cache as chrome.storage.local
    participant Gemini as Gemini API

    loop While captions are visible
        Video->>Page: Caption DOM updates
        Page->>Page: Keep recent lines in memory (max 20)
    end
    Video->>Page: pause event
    Page->>Worker: GET_METADATA(show)
    alt TMDb key missing
        Worker-->>Page: Setup notice
    else TMDb key configured
        Worker->>Cache: Look up SHA-256(JSON.stringify(show))
        alt Metadata cache hit
            Cache-->>Worker: Cached metadata
        else Metadata cache miss
            Worker->>Worker: Fetch show and episode details from TMDb
            Worker->>Cache: Save metadata with 24-hour TTL
        end
    end
    Worker-->>Page: Metadata or setup notice
    Page->>Worker: GET_TRIVIA(show, captions, metadata)
    alt Captions missing or Gemini key missing
        Worker-->>Page: Setup notice
    else Captions and Gemini key available
        Worker->>Worker: Build context from show details and recent captions
        Worker->>Worker: SHA-256(JSON.stringify(context))
        Worker->>Cache: Look up ytvx-cache:trivia:<digest>
        alt Scene cache hit
            Cache-->>Worker: Cached scene analysis
        else Scene cache miss
            Worker->>Gemini: Send context and up to 20 caption lines
            Gemini-->>Worker: Structured JSON scene analysis
            Worker->>Cache: Save analysis with 10-minute TTL
        end
    end
    Worker-->>Page: Scene analysis or setup notice
```

## Load in Chrome

1. Download or copy this folder to a stable location.
2. Open `chrome://extensions` and enable **Developer mode**.
3. Choose **Load unpacked** and select this folder.
4. Open the extension's **Details → Extension options** to configure API keys.
5. Open YouTube TV, enable captions if you want scene context, and pause a
   program to open the panel.

No build step is required. The extension supports `tv.youtube.com` and the
YouTube TV route at `www.youtube.com/tv`.

## API keys

- **TMDb**: optional. Used to search for the show and load episode overview and
  episode credits. Create a key through your TMDb account.
- **Gemini**: optional. Used only when a paused scene is analyzed. Create a
  Gemini API key through Google AI Studio.

Keys are saved in `chrome.storage.local` in the current Chrome profile; do not
put real keys into source files or share this extension package with keys
pre-filled. Requests are made from the extension service worker. TMDb receives
the program title and episode number. Gemini receives the program details and
up to 20 recent caption lines only when you pause the video. Captions are kept
in page memory and are not saved to extension storage; generated results are
cached locally.

## Scene-analysis prompt

The service worker asks Gemini for JSON containing a cautious likely speaker,
a brief interpretation, zero to two relevant facts, and a confidence level.
It instructs the model not to reveal future plot, invent production trivia, or
present an uncertain speaker as definite. The episode overview is included when
TMDb is configured. Treat generated material as an aid, not a verified source.

## Cache and rate-limit strategy

- TMDb metadata is cached by show/episode identity for 24 hours.
- Scene analysis is cached for 10 minutes. Its storage key is a SHA-256 digest
  of the serialized program details and recent caption window; caption text is
  part of the hashed input, not stored as the key.
- Concurrent requests for the same scene share one in-flight Gemini request.
- The service worker retains at most 100 cache entries and removes the oldest
  entries when adding another.
- Metadata is fetched only when the user pauses, rather than on every DOM
  mutation. Scene analysis likewise runs only on pause.

## Limitations

YouTube TV's markup changes often. The content script prefers visible title and
ARIA labels, and falls back to the document title; captions are read from
common YouTube caption containers. If a title or captions are not detected,
update the selectors in `content.js` for the current player markup. Native
captions are not hidden or modified. The extension does not send captions to
Gemini unless its key is configured and the user pauses the video.
