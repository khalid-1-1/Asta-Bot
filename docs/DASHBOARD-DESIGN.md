# Dashboard Design System

## Files

| File | Purpose |
| --- | --- |
| `dashboard/public/tokens.css` | Colour, spacing, radius, shadow and motion tokens for the dark and light themes |
| `dashboard/public/style.css` | Layout, shell and page-level styles built on the tokens |
| `dashboard/public/components.css` | Toast, dialog, breadcrumbs, filters, skeletons, meters, pills and list rows |
| `dashboard/public/icons.js` | The single icon set used by every page (`AstaIcons.svg(name)`) |
| `dashboard/public/bot-avatar.js` | Renders a bot identity (image, emoji or icon with colour, shape and frame) |
| `dashboard/public/password-toggle.js` | Adds the show/hide eye button to every password field, including fields created later |
| `dashboard/public/theme.js` | Applies and saves the theme before the page paints |
| `dashboard/public/i18n-platform.js` | Arabic and English text for the shell, Overview and Health Center |

## Palette (Midnight Blue)

| Token | Value |
| --- | --- |
| `--bg` | `#050A1C` |
| `--bg-elevated` | `#0A1330` |
| `--panel` | `#0E1A3B` |
| `--accent` | `#3B82F6` |
| `--accent-strong` | `#7DB3FF` |
| `--cyan` | `#22D3EE` |
| `--success` | `#34D399` |
| `--warning` | `#FBBF24` |
| `--danger` | `#FB7185` |

The light theme redefines every token under `html[data-theme="light"]`. All text and status colours reach a 4.5:1 contrast ratio in both themes.

Blue gradients (`--grad-brand`, `--grad-brand-soft`, `--grad-surface`), glow shadows (`--shadow-glow`, `--shadow-neon`) and glass surfaces (`--glass-bg`, `--glass-border`) are tokens too, so a page never hard-codes them.

## Shell

The sidebar is collapsible (state kept in `localStorage` under `asta-sidebar-collapsed`), groups links with icons, shows the selected bot identity and becomes a slide-in drawer below 980 px. The topbar carries breadcrumbs, the page title, connection status, theme, language, notifications and the account menu. Administration pages and the user area (`/my`) share the same shell classes.

## Theme behaviour

- `theme.js` is loaded synchronously in `<head>` on every page, so the saved theme is set before first paint.
- The choice is stored in `localStorage` under `asta-dashboard-theme`. Without a saved choice the device preference is used.
- Direction follows the selected language: Arabic is RTL, English is LTR.
- `prefers-reduced-motion: reduce` disables animations and transitions globally.

## Shared helpers (`app.js`)

`toast`, `confirmDialog`, `promptDialog`, `chooseDialog`, `openDialog`, `breadcrumbsHtml`, `skeletonRows`, `actionState`, `meterHtml`, `notAvailable`, `debounce`.

GET requests are shared while in flight and reused for 1.5 seconds, so the shell and the page do not fetch the same endpoint twice. Any write clears the reuse cache.

## Pages

- **Overview** (`/`): system status, active connections, accounts, plugins, Watchdog, messages and commands analytics, error statistics, resources, alerts and recent activity.
- **Health Center** (`/health`): a health score computed from live checks (connection, Watchdog, plugins, memory, error rate, accounts), observations from real runtime data, plugin health, connection details and recovery history. Checks without data are left out of the score and shown as Not Available.

Both pages read existing endpoints only: `/api/status`, `/api/stats`, `/api/stats/advanced`, `/api/health`, `/api/alerts`, `/api/plugins`, `/api/accounts`, `/api/notifications`, `/api/audit`, `/api/recovery`. An endpoint the signed-in role cannot read is shown as Not Available.

## Tests

```
npm run test:design
npm run test:design-browser
npm run test:shell
```

`test:design-browser` opens 17 pages in dark and light themes at 390, 820, 1280 and 1920 pixels wide and checks horizontal overflow, theme application and script errors. Set `DESIGN_SHOTS_DIR` to save screenshots.
