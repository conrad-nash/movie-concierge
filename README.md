# 🎬 Movie Concierge

Self-hosted **Movie Night Picker** & **Physical Disc Release Tracker** for [Radarr](https://radarr.video/), powered by **Ollama (local, $0/mo)** or the **Google Gemini API**.

## Features

### 🍿 Movie Night Picker & Discovery
- **3-Way Scope Toggle:** Choose between **🏠 My Library** (only downloaded movies), **✨ Library + Discover** (a blend of matches you already own + outside movies you can add to Radarr), or **🔭 Discover New** (strictly movies outside your Radarr library and watched history).
- **1-Click Add to Radarr:** Outside discoveries are verified live via Radarr's lookup API (official posters, IMDb/TMDB metadata, ratings) and include a 1-click **+ Add to Radarr** button using your Settings defaults—plus an inline **⚙** override for custom Root Folder, Quality Profile, or immediate search.
- **Interactive Concierge Chat:** Have a multi-turn conversation with an AI agent grounded in your Radarr library and wider cinema — ask for vibes, reference movies you love (*"gritty westerns like Hostiles, 3:10 to Yuma, and Bone Tomahawk"*), or query Radarr metadata like **download date / file age**, **IMDb / Metacritic / Rotten Tomatoes scores**, **4K HDR / Dolby Atmos / DTS:X specs**, and **file size**.
- **5 or 10 Picks:** Toggle between 5 or 10 recommendations, plus **Quick Match / Shuffle** for instant zero-LLM library filtering.
- **Smart Filters:** Filter by availability (excludes `wait-for-disk` by default), duration (`< 1:40`, `< 2:00`, `< 2:30`, `< 3:00`, `> 3:00`), era, and genres, with warnings if active filters hide strong matches.
- **Personal Taste Profile & 1–10 Ratings:** Rate movies 1–10 as you mark them watched (on both Library and Discover cards), or bulk-import a rated CSV (`Title, Year, Rating` or IMDb Ratings export). Your ratings personalize future picks and automatically hide watched films—with a one-click toggle to turn off when picking for guests.
- **Quick Links & File Details:** Library cards show filename, file size, quality, HDR/audio specs, and download date. Click any library movie to open it in Radarr, or click **IMDb ↗** on any card.

### ⭐ My Ratings & Taste Profile
- **Find & Rate Any Movie (Library + TMDB):** Search movies in your Radarr library or anywhere on TMDB (by title, year, or IMDb ID like `tt0133093`) and click **1–10** (or **Watched**) to save directly to your ratings database.
- **Browse Unrated Library & Manual Entry:** Quickly browse unrated movies in your Radarr library (newest first) or add any movie manually even offline.
- **Quick-Rate Anywhere:** Also includes inline **★ Rate** buttons on movies in the **Disc Release Tracker** tab and Picker cards.
- **Browse, Filter, Import & Export:** Filter your saved ratings by score tier (`8–10`, `5–7`, `1–4`, `Unrated`) or library status, sort by date/score/title/year, edit scores inline, and import/export CSVs.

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
