# Environment Variables

All variables are optional unless noted. Copy `.env.example` to `.env` and fill only what you use.

| Variable | Needed for |
| --- | --- |
| `DEV_NUMBERS`, `DEV_LIDS` | Developer identities on WhatsApp |
| `DASHBOARD_ENABLED`, `DASHBOARD_HOST`, `DASHBOARD_PORT` | Dashboard listener |
| `DASHBOARD_ADMIN_USER`, `DASHBOARD_ADMIN_PASSWORD` | First administrator account |
| `DASHBOARD_MAX_LOGIN_ATTEMPTS`, `DASHBOARD_LOCKOUT_MS` | Login rate limiting |
| `SAVEAPI_KEY` | Optional download provider |
| `DEEPSEEK_API_KEY`, `DEEPSEEK_MODEL`, `OPENAI_API_KEY`, `GROQ_API_KEY`, `POLLINATIONS_API_KEY` | Optional AI providers |
| `TRANSCRIBE_LANGUAGE` | Voice transcription language |
| `FFMPEG_PATH`, `YTDLP_PATH` | Custom binary locations |
| `WATCHDOG_INTERVAL_MS`, `WATCHDOG_MEM_WARN_MB`, `WATCHDOG_MEM_CRITICAL_MB` | Watchdog tuning |
| `SHUTDOWN_FORCE_EXIT_MS` | Forced shutdown delay |

## Fajr campaign (all optional)

| Variable | Needed for |
| --- | --- |
| `FAJR_LATITUDE`, `FAJR_LONGITUDE`, `FAJR_LOCATION_NAME` | Default coordinates and display name of the campaign location |
| `FAJR_CALC_METHOD` | Default AlAdhan calculation method number (5 = Egyptian General Authority of Survey) |
| `FAJR_CAMPAIGN_GROUP`, `FAJR_ADMIN_GROUP` | Default group IDs (`...@g.us`); the developer commands override them |
| `FAJR_AUTO_WEEKLY`, `FAJR_AUTO_MONTHLY` | Automatic weekly and monthly reports (`on` / `off`) |
| `FAJR_AI_ENABLED`, `FAJR_AI_PROVIDER`, `FAJR_AI_MODEL` | Default AI switch, provider (`deepseek`, `groq`, `openai`, `custom`) and model |
| `FAJR_AI_BASE_URL`, `FAJR_AI_API_KEY` | Only for the `custom` OpenAI-compatible provider |
| `FAJR_API_BASE` | Override the prayer times API base URL |

The AI keys for `deepseek`, `groq` and `openai` reuse `DEEPSEEK_API_KEY`, `GROQ_API_KEY` and `OPENAI_API_KEY`.

## Sign in with Google (all optional)

| Variable | Needed for |
| --- | --- |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | The OAuth client from Google Cloud Console |
| `GOOGLE_REDIRECT_URI` | The exact callback registered in Google Cloud, `https://<your-domain>/auth/google/callback` |
| `GOOGLE_ALLOWED_EMAILS` | Comma-separated emails allowed to sign in, lowercase |
| `GOOGLE_OWNER_USERNAME` | Existing dashboard user the Google login opens (default: the primary owner) |

All four are optional and the login page is unchanged when they are empty. Setup steps are in [GOOGLE-SIGNIN.md](GOOGLE-SIGNIN.md).
