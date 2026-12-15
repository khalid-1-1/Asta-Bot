import fs from "fs";
import path from "path";
import crypto from "crypto";

const SEED = JSON.parse(fs.readFileSync(new URL("./kb-seed.json", import.meta.url), "utf8"));
export const KB_CATEGORIES = ["ربط واتساب", "الأوامر", "المكتبة الصوتية", "الحساب", "للمطور", "عام"];
const MAX_ITEMS = 300;
const LIMITS = { title: 140, problem: 1000, solution: 2500 };

export class KbError extends Error {
    constructor(message, code) {
        super(message);
        this.code = code;
    }
}

function clean(input) {
    const title = String(input?.title ?? "").trim();
    const problem = String(input?.problem ?? "").trim();
    const solution = String(input?.solution ?? "").trim();
    const category = KB_CATEGORIES.includes(input?.category) ? input.category : "عام";
    if (title.length < 3) throw new KbError("اكتب عنوان المشكلة.", "invalid");
    if (solution.length < 3) throw new KbError("اكتب الحل.", "invalid");
    if (title.length > LIMITS.title || problem.length > LIMITS.problem || solution.length > LIMITS.solution) throw new KbError("النص أطول من المسموح.", "too_long");
    return { title, problem, solution, category };
}

export function createKbStore(dataDir) {
    const file = path.join(dataDir, "knowledge-base.json");

    function read() {
        try {
            const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
            return Array.isArray(parsed) ? parsed : SEED;
        } catch {
            return SEED;
        }
    }

    function write(items) {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = `${file}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(items, null, 1));
        fs.renameSync(tmp, file);
    }

    return {
        list: () => read(),
        add(username, input) {
            const items = read();
            if (items.length >= MAX_ITEMS) throw new KbError("وصلت للحد الأقصى.", "limit");
            const now = new Date().toISOString();
            const item = { id: crypto.randomUUID(), ...clean(input), createdBy: username, createdAt: now, updatedAt: now };
            write([item, ...items]);
            return item;
        },
        update(username, id, input) {
            const items = read();
            const idx = items.findIndex((i) => i.id === id);
            if (idx === -1) throw new KbError("مش موجود.", "not_found");
            const item = { ...items[idx], ...clean(input), updatedBy: username, updatedAt: new Date().toISOString() };
            write(items.map((i, n) => (n === idx ? item : i)));
            return item;
        },
        remove(id) {
            const items = read();
            if (!items.some((i) => i.id === id)) throw new KbError("مش موجود.", "not_found");
            write(items.filter((i) => i.id !== id));
        },
    };
}
