import os from 'os';

const PUBLIC_IP_SERVICES = [
    'https://api.ipify.org?format=json',
    'https://api64.ipify.org?format=json',
    'https://ifconfig.me/ip',
    'https://icanhazip.com'
];

const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;

export function getLocalAddresses() {
    const out = [];
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
        for (const item of list || []) {
            if (item.family !== 'IPv4' || item.internal) continue;
            out.push({ name, address: item.address });
        }
    }
    return out;
}

async function fetchText(url, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal });
        if (!res.ok) return null;
        const body = (await res.text()).trim();
        if (body.startsWith('{')) {
            const parsed = JSON.parse(body);
            return typeof parsed.ip === 'string' ? parsed.ip.trim() : null;
        }
        return body;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export async function getPublicAddress({ timeoutMs = 4000 } = {}) {
    for (const url of PUBLIC_IP_SERVICES) {
        const ip = await fetchText(url, timeoutMs);
        if (ip && (IPV4.test(ip) || /^[0-9a-f:]+$/i.test(ip))) return ip;
    }
    return null;
}
