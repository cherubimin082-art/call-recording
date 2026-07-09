# Call Recording, Transcription & Tone Analysis Demo

A local proof-of-concept for a telecalling web dialer pipeline:

**Plivo call → recording → download → Sarvam AI transcription → Claude tone
analysis → results.json → web UI**

This is demo/POC code, not production-hardened.

## 1. Install dependencies

```bash
cd demo-project
npm install
```

## 2. Add your API keys

Open `.env` and fill in:

```
SARVAM_API_KEY=sk_...        # from https://dashboard.sarvam.ai/ (used for speech-to-text)
ANTHROPIC_API_KEY=sk-ant-... # from https://console.anthropic.com/ (used for Claude tone analysis)
PORT=3000
```

**Important note on `ANTHROPIC_API_KEY`:** even if you're running this demo
from inside a Claude Code / Claude session, that session does not expose its
credentials to code you run — this server makes its own independent HTTPS
call to `api.anthropic.com`. You must generate a real API key from the
Anthropic Console and put it in `.env` yourself; there's no way to "borrow"
your Claude Code login for this.

## 3. Run the server

```bash
npm start
# or
node server.js
```

You should see:

```
Call recording demo server running on http://localhost:3000
```

## 4. Test the pipeline without a real phone call

Use the `/test-recording` endpoint with any local mp3 file (a short sample
call recording works great for a demo):

```bash
curl -X POST http://localhost:3000/test-recording \
  -H "Content-Type: application/json" \
  -d "{\"audioPath\": \"C:/path/to/sample-call.mp3\", \"callUuid\": \"demo-001\", \"agentName\": \"Priya\"}"
```

Watch the terminal — you'll see each pipeline step logged:

```
[demo-001] Recording received (test mode, local file)
[demo-001] Audio saved locally at ...
[demo-001] Transcribing...
[demo-001] Transcript saved
[demo-001] Analyzing tone...
[demo-001] Tone: Calm
[demo-001] Saved to results.json
```

Then open **http://localhost:3000** in your browser to see the result appear
in the table (it auto-refreshes every 10 seconds).

## 5. Wiring up a real Plivo test call

Plivo needs to reach your machine over the public internet for the
`answer-xml` and `recording-callback` webhooks. The easiest way for a local
demo is [ngrok](https://ngrok.com/):

```bash
ngrok http 3000
```

This gives you a public URL like `https://abcd1234.ngrok-free.app`. In your
Plivo application / number configuration, set the **Answer URL** to:

```
https://abcd1234.ngrok-free.app/answer-xml?agent_name=Priya
```

When Plivo places/answers the call it will:
1. Fetch `/answer-xml`, which tells Plivo to record the call and speak a
   test line.
2. After the call ends, POST the recording info to `/recording-callback`,
   which downloads the mp3, transcribes it, analyzes tone, and saves
   everything to `results.json`.

## Project structure

```
demo-project/
  recordings/audio/         downloaded/copied call mp3 files
  recordings/transcripts/   generated .txt transcripts
  results.json              mini "database" of call records (JSON array)
  server.js                 Express server + pipeline logic
  public/index.html         results dashboard UI
  .env                      API keys (not committed in a real project)
  package.json
```

## Endpoints

| Method | Path                  | Purpose                                              |
|--------|-----------------------|-------------------------------------------------------|
| GET/POST | `/answer-xml`       | Plivo answer webhook — returns `<Record>` + `<Speak>` XML |
| POST   | `/recording-callback` | Plivo recording-ready webhook (`RecordUrl`, `CallUUID`) |
| POST   | `/test-recording`    | Run the pipeline on a local mp3 without a real call   |
| GET    | `/api/results`       | Returns `results.json` for the frontend               |

## Notes on error handling

Every external call (download, Sarvam AI, Claude) is wrapped in try/catch.
If a step fails partway through, whatever succeeded so far is still saved
to `results.json` with `"status": "partial"` and an `"error"` message, so a
single failed call doesn't lose progress or crash the server.
