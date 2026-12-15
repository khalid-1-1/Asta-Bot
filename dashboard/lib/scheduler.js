

import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { getSettings } from "./settings-store.js";
import { resolveDataDir } from "./data-dir.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = resolveDataDir();
const TASKS_FILE = path.join(DATA_DIR, "scheduler.json");

const MAX_TASKS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_NAMES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

const ALLOWED_ACTIONS = {
    reloadPlugins: async (context) => {
        await context.reloadAllPlugins();
        return "تم إعادة تحميل جميع البلوجنز";
    },
};

export function getAllowedActionTypes() {
    return Object.keys(ALLOWED_ACTIONS);
}

let tasks = null;
let timer = null;
let running = false;

function ensureDir() {
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
    } catch (e) {}
}

function load() {
    if (tasks) return tasks;
    ensureDir();
    try {
        if (fs.existsSync(TASKS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8"));
            if (Array.isArray(raw)) tasks = raw;
        }
    } catch (e) {

    }
    if (!tasks) tasks = [];
    return tasks;
}

function persist() {
    try {
        ensureDir();
        const tmp = `${TASKS_FILE}.tmp-${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(tasks, null, 2));
        fs.renameSync(tmp, TASKS_FILE);
    } catch (e) {

    }
}

function genId() {
    return `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function validateSchedule(schedule) {
    if (!schedule || typeof schedule !== "object") return { ok: false, reason: "missing_schedule" };
    if (schedule.type === "once") {
        const t = Date.parse(schedule.at);
        if (Number.isNaN(t)) return { ok: false, reason: "invalid_once_at" };
        return { ok: true };
    }
    if (schedule.type === "daily") {
        if (!/^\d{2}:\d{2}$/.test(schedule.time || "")) return { ok: false, reason: "invalid_time" };
        return { ok: true };
    }
    if (schedule.type === "weekly") {
        if (!/^\d{2}:\d{2}$/.test(schedule.time || "")) return { ok: false, reason: "invalid_time" };
        if (!DAY_NAMES.includes(schedule.dayOfWeek)) return { ok: false, reason: "invalid_day_of_week" };
        return { ok: true };
    }
    return { ok: false, reason: "invalid_schedule_type" };
}

function computeNextRun(schedule, from = new Date()) {
    if (schedule.type === "once") {
        const t = Date.parse(schedule.at);
        return t > from.getTime() ? new Date(t).toISOString() : null;
    }
    if (schedule.type === "daily") {
        const [h, m] = schedule.time.split(":").map(Number);
        const next = new Date(from);
        next.setSeconds(0, 0);
        next.setHours(h, m, 0, 0);
        if (next.getTime() <= from.getTime()) next.setTime(next.getTime() + DAY_MS);
        return next.toISOString();
    }
    if (schedule.type === "weekly") {
        const [h, m] = schedule.time.split(":").map(Number);
        const targetDay = DAY_NAMES.indexOf(schedule.dayOfWeek);
        const next = new Date(from);
        next.setSeconds(0, 0);
        next.setHours(h, m, 0, 0);
        let diff = (targetDay - next.getDay() + 7) % 7;
        if (diff === 0 && next.getTime() <= from.getTime()) diff = 7;
        next.setTime(next.getTime() + diff * DAY_MS);
        return next.toISOString();
    }
    return null;
}

export function listTasks() {
    return load().map((t) => ({ ...t }));
}

export function getTask(id) {
    return load().find((t) => t.id === id) || null;
}

export function createTask({ name, schedule, action, enabled = true }) {
    const list = load();
    if (list.length >= MAX_TASKS) return { ok: false, reason: "too_many_tasks" };
    if (!name || typeof name !== "string" || !name.trim()) return { ok: false, reason: "missing_name" };
    if (!action || !ALLOWED_ACTIONS[action.type]) return { ok: false, reason: "action_not_allowed" };

    const scheduleCheck = validateSchedule(schedule);
    if (!scheduleCheck.ok) return { ok: false, reason: scheduleCheck.reason };

    const task = {
        id: genId(),
        name: name.trim().slice(0, 100),
        schedule,
        action: { type: action.type },
        enabled: Boolean(enabled),
        createdAt: new Date().toISOString(),
        lastRun: null,
        nextRun: enabled ? computeNextRun(schedule) : null,
        lastResult: null,
    };
    list.push(task);
    persist();
    return { ok: true, task };
}

export function updateTask(id, patch = {}) {
    const list = load();
    const task = list.find((t) => t.id === id);
    if (!task) return { ok: false, reason: "not_found" };

    if (patch.name !== undefined) {
        if (!patch.name.trim()) return { ok: false, reason: "missing_name" };
        task.name = patch.name.trim().slice(0, 100);
    }
    if (patch.schedule !== undefined) {
        const check = validateSchedule(patch.schedule);
        if (!check.ok) return { ok: false, reason: check.reason };
        task.schedule = patch.schedule;
    }
    if (patch.action !== undefined) {
        if (!ALLOWED_ACTIONS[patch.action.type]) return { ok: false, reason: "action_not_allowed" };
        task.action = { type: patch.action.type };
    }
    if (patch.enabled !== undefined) task.enabled = Boolean(patch.enabled);

    task.nextRun = task.enabled ? computeNextRun(task.schedule) : null;
    persist();
    return { ok: true, task };
}

export function deleteTask(id) {
    const list = load();
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) return { ok: false, reason: "not_found" };
    list.splice(idx, 1);
    persist();
    return { ok: true };
}

async function runTaskNow(task, context) {
    task.lastRun = new Date().toISOString();
    try {
        const resultText = await ALLOWED_ACTIONS[task.action.type](context);
        task.lastResult = { ok: true, message: resultText, at: task.lastRun };
    } catch (e) {
        task.lastResult = { ok: false, message: e?.message || String(e), at: task.lastRun };
    }
    if (task.schedule.type === "once") {
        task.enabled = false;
        task.nextRun = null;
    } else {
        task.nextRun = computeNextRun(task.schedule, new Date());
    }
    persist();
    return task.lastResult;
}

export async function runTask(id, context) {
    const task = getTask(id);
    if (!task) return { ok: false, reason: "not_found" };
    const result = await runTaskNow(task, context);
    return { ok: true, result };
}

async function tick(context) {
    if (running) return;
    running = true;
    try {
        const now = Date.now();
        for (const task of load()) {
            if (!task.enabled || !task.nextRun) continue;
            if (Date.parse(task.nextRun) <= now) {
                await runTaskNow(task, context);
            }
        }
    } finally {
        running = false;
    }
}

export function startScheduler(context) {
    if (timer) return;
    const seconds = getSettings().schedulerTickSeconds;
    timer = setInterval(() => {
        tick(context).catch(() => {});
    }, Math.max(10, seconds) * 1000);
    if (timer.unref) timer.unref();
}

export function stopScheduler() {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
}

export function isSchedulerRunning() {
    return timer !== null;
}

export function exportTasks() {
    return load().map((t) => ({ ...t }));
}

export function importTasks(list) {
    const next = [];
    if (Array.isArray(list)) {
        for (const t of list) {
            if (!t || typeof t !== "object") continue;
            if (!t.id || !t.name || !ALLOWED_ACTIONS[t.action?.type]) continue;
            const scheduleCheck = validateSchedule(t.schedule);
            if (!scheduleCheck.ok) continue;
            next.push({
                id: String(t.id),
                name: String(t.name).slice(0, 100),
                schedule: t.schedule,
                action: { type: t.action.type },
                enabled: Boolean(t.enabled),
                createdAt: t.createdAt || new Date().toISOString(),
                lastRun: t.lastRun || null,
                nextRun: t.enabled ? computeNextRun(t.schedule) : null,
                lastResult: t.lastResult || null,
            });
        }
    }
    tasks = next;
    persist();
}
