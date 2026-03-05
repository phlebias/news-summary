# Daily Telegraph Executive Briefing

This application automatically logs in to your Daily Telegraph subscription, extracts full article content, and uses OpenAI (GPT-4o) to generate a high-signal executive briefing digest. The final output is delivered as a clean, structured PDF via email.

## Features
- **Automated Login**: Uses Puppeteer to access subscriber-only content.
- **AI-Powered Summarisation**: Strict schema-based briefings (What happened, Key Facts, Why it matters).
- **Executive Formatting**: Professional briefing-note PDF layout.
- **Deduplication**: Automatically clusters the same story from multiple sources.
- **Token Control**: Configurable cost and length limits.
- **Dockerized**: Optimized for Synology NAS usage.
- **Scheduled**: Runs automatically every morning (default 6:00 AM) or on demand.

## Prerequisites
- Node.js (v16+) or Docker
- Daily Telegraph Subscription Credentials
- Gmail Account (or other SMTP service) for sending emails

## Setup

1.  **Clone the repository** (if you haven't already).
2.  **Install dependencies**:
    ```bash
    npm install
    ```
3.  **Configure Environment**:
    Copy `.env.example` to `.env` and fill in your details:
    ```bash
    cp .env.example .env
    nano .env
    ```
    *Note: For Gmail, use an "App Password" if 2FA is enabled.*

## Usage (Local)

**Run once immediately (for testing):**
```bash
node index.js
```

**Run with schedule (keep process alive):**
```bash
node index.js --schedule
```

## Usage (Docker / Synology NAS)

1.  **Build and Run**:
    ```bash
    docker-compose up -d --build
    ```
    This will start the container in the background. It is configured to run the scraper every day at 6:00 AM (UTC time by default, adjust `SCHEDULE_RULE` in `docker-compose.yml` if needed).

2.  **Check Logs**:
    ```bash
    docker-compose logs -f
    ```

3.  **Manual Trigger**:
    If the container is running, it waits for the schedule. Toforce a run, you can exec into it:
    ```bash
    docker exec -it telegraph-fillet node index.js
    ```

## Customization
- **Excluded Sections**: Modify `EXCLUDED_SECTIONS` in `index.js` to change what gets filtered out.
- **Schedule**: Change `SCHEDULE_RULE` in `docker-compose.yml` or `.env`.

