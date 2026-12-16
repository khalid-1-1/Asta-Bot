import { loadGoogleOAuthConfig } from "./google-oauth.js";

function bool(value, fallback) {
    if (value === undefined || value === null || value === "") return fallback;
    return String(value).trim().toLowerCase() === "true" || value === "1";
}

export function loadConfig() {
    return {

        enabled: bool(process.env.DASHBOARD_ENABLED, true),

        registrationEnabled: bool(process.env.DASHBOARD_REGISTRATION_ENABLED, true),

        registerMaxFailures: Number.parseInt(process.env.DASHBOARD_REGISTER_MAX_FAILURES, 10) || 20,
        registerMaxPerHour: Number.parseInt(process.env.DASHBOARD_REGISTER_MAX_PER_HOUR, 10) || 10,

        host: process.env.DASHBOARD_HOST || "127.0.0.1",
        port: Number.parseInt(process.env.DASHBOARD_PORT, 10) || 8787,

        publicUrl: (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "") || null,

        allowedOrigins: (process.env.DASHBOARD_ALLOWED_ORIGINS || "")
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),

        portExplicit: Boolean(process.env.DASHBOARD_PORT && process.env.DASHBOARD_PORT.trim()),

        sessionTtlMs: Number.parseInt(process.env.DASHBOARD_SESSION_TTL_MS, 10) || 4 * 60 * 60 * 1000,

        bootstrapUsername: process.env.DASHBOARD_ADMIN_USER || "admin",
        bootstrapPassword: process.env.DASHBOARD_ADMIN_PASSWORD || undefined,
        bootstrapUsername2: process.env.DASHBOARD_ADMIN_USER_2 || undefined,
        bootstrapPassword2: process.env.DASHBOARD_ADMIN_PASSWORD_2 || undefined,

        maxLoginAttempts: Number.parseInt(process.env.DASHBOARD_MAX_LOGIN_ATTEMPTS, 10) || 5,
        lockoutMs: Number.parseInt(process.env.DASHBOARD_LOCKOUT_MS, 10) || 5 * 60 * 1000,

        pollIntervalMs: Number.parseInt(process.env.DASHBOARD_POLL_MS, 10) || 5000,

        logsPageSize: Number.parseInt(process.env.DASHBOARD_LOGS_PAGE_SIZE, 10) || 200,

        googleOAuth: loadGoogleOAuthConfig(process.env),
    };
}
