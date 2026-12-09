# 🎬 Movie Concierge

Self-hosted **Movie Night Picker** & **Physical Disc Release Tracker** for [Radarr](https://radarr.video/), powered by **Ollama (local, $0/mo)** or the **Google Gemini API**.

## Features

### 🍿 Movie Night Picker
- **Interactive Concierge Chat:** Have a multi-turn conversation with an AI agent grounded in your entire Radarr library — ask for vibes, follow up on specific picks (*"which of those has the best Dolby Atmos mix?"*, *"something shorter"*), or query Radarr metadata like **download date / file age**, **IMDb / Metacritic / Rotten Tomatoes scores**, **4K HDR / Dolby Atmos / DTS:X specs**, and **file size**.
- **5 or 10 Picks:** Toggle between 5 or 10 recommendations, plus **Quick Match / Shuffle** for instant zero-LLM filtering.
- **Smart Filters:** Filter by availability (excludes `wait-for-disk` by default), duration (`< 1:40`, `< 2:00`, `< 2:30`, `< 3:00`, `> 3:00`), era, and genres, with warnings if active filters hide strong matches.
- **Watched & Skip Tracking:** Mark movies watched (or bulk-import an IMDb watched CSV) and skip movies for tonight.
- **Quick Links & File Details:** Every card displays filename, file size, quality, HDR/audio specs, and download date. Click any movie to open it directly in Radarr, or click **IMDb ↗** to open its IMDb page.

### 💿 Disc Release Tracker
- **Two-Stage Release Evaluation:** Checks recent non-disc downloads (and movies tagged `wait-for-disk` / `check-physical`) using free deterministic rules first, then public web search + LLM reasoning to decide whether to wait for an upcoming 4K/Blu-ray disc (`wait-for-disk`) or watch now (`ready-physical`).
- **Full-Library Search:** Search across your entire Radarr library to inspect any movie's current quality, filename, file size, tags, and release dates.
- **Select, Rescan & Sync:** Select individual or multiple movies to rescan and optionally write updated tags directly back to Radarr, or schedule automatic weekly/daily scans.

---

## Quick Start (Docker Compose — Recommended)

1. **Clone the repository:**
   ```bash
   git clone https://github.com/conrad-nash/movie-concierge.git
   cd movie-concierge
   ```

2. **Create your `.env` file:**
   ```bash
   cp .env.example .env
   ```
   Edit `.env` and fill in your `RADARR_URL`, `RADARR_API_KEY`, and either your Ollama URL or Gemini API key. *(You can also configure or change all settings anytime from the **⚙️ Settings** tab in the web UI.)*

3. **Build and start the container:**
   ```bash
   docker compose up -d --build
   ```

4. **Open the Web UI:**
   Visit `http://<your-server-ip>:8787`

---

## Alternative: Plain `docker run` (e.g. Unraid)

```bash
git clone https://github.com/conrad-nash/movie-concierge.git
cd movie-concierge
cp .env.example .env
# Edit .env with your Radarr & LLM settings

docker build -t movie-concierge:latest .
docker run -d \
  --name movie-concierge \
  --restart unless-stopped \
  -p 8787:8787 \
  -v "$(pwd)/data:/data" \
  --env-file .env \
  movie-concierge:latest
```

### Updating Later
```bash
git pull
docker compose up -d --build
```

## Alternative: Run Directly with Node.js (22+)

Movie Concierge uses Node 22's built-in `node:sqlite` (zero native compilation needed):

```bash
npm install --omit=dev
cp .env.example .env
# Edit .env
npm start
```

## LLM Setup Notes
- **Ollama (Free / Local):** Point `OLLAMA_URL` to your Ollama server and pick a model in Settings.
- **Google Gemini API (Recommended for fastest full-library chat):** Get an API key from [Google AI Studio](https://aistudio.google.com/), switch **Active Provider** to **Google Gemini API** in Settings, and select `gemini-2.5-flash`. Full-library searches typically return in ~1.5–2.5 seconds and optionally support native Google Search grounding for the Disc Release Tracker.
