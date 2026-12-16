# Beabots

Beabots is the chat assistant for Beacon Automation, powered by the Google Gemini API.

- Streaming replies (text appears as it is generated)
- Remembers the conversation (saved in your browser)
- Markdown and copyable code blocks
- Stop button, "New chat" button, dark mode, mobile friendly
- Your API key stays on the server and is never sent to the browser

## Setup (about 2 minutes)

You need [Node.js](https://nodejs.org) 18 or newer.

1. **Get a free key** at https://aistudio.google.com/apikey
2. **Copy the env file**
   - macOS / Linux: `cp .env.example .env`
   - Windows (PowerShell): `copy .env.example .env`
3. **Open `.env`** and replace `PASTE_YOUR_KEY_HERE` with your key.
4. **Install and run**

   ```bash
   npm install
   npm start
   ```

5. Open http://localhost:3000

## Customize

Everything lives in `.env`:

| Setting | What it does |
| --- | --- |
| `GEMINI_API_KEY` | Your key from AI Studio |
| `GEMINI_MODEL` | Model name, for example `gemini-3.5-flash-lite`. See https://ai.google.dev/gemini-api/docs/models for current names |
| `SYSTEM_PROMPT` | Gives the bot a personality and rules |
| `PORT` | Port to listen on (default 3000) |

Restart the server after editing `.env`.

## Project layout

```
server.js        Express server, calls Gemini and streams the reply
public/
  index.html     Page
  style.css      Styles
  app.js         Chat logic in the browser
.env.example     Config template
```

## Before you put this online

- Never commit `.env` (it is already in `.gitignore`).
- The app has no login. Anyone who can open the page spends your quota, so add authentication before sharing a public link.
- A basic limit of 15 messages per minute per IP is built in (`server.js`). Adjust it as needed.
- Free tier limits are shared across all your users. If you hit `429` errors often, enable billing on your Google project.
- Free-tier prompts may be used by Google to improve its products in some regions, so avoid sending private data.
- If you deploy behind a proxy (Render, Railway, Nginx and so on), add `app.set("trust proxy", 1);` in `server.js` so rate limiting sees real visitor IPs.

## Troubleshooting

- **"Missing GEMINI_API_KEY"**: `.env` does not exist or still has the placeholder.
- **"Gemini rejected the request"**: wrong key, or the model name in `.env` is not available to you.
- **"rate limit reached"**: you hit the free-tier quota. Wait, or enable billing.
