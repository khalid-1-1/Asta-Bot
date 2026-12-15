import test from 'node:test';
import assert from 'node:assert/strict';
import { createTransport } from '../core/buttons/transport.js';

test('private chats are text only, groups keep buttons', async () => {
    const transport = createTransport({ defaultMode: 'native', loadBaileys: async () => ({}) });
    assert.equal(transport.modeFor('1@s.whatsapp.net'), 'text');
    assert.equal(transport.modeFor('1@lid'), 'text');
    assert.equal(transport.modeFor('1@g.us'), 'native');
    await assert.rejects(transport.sendNative({}, '1@lid', { quick: [] }), /private_chat_text_only/);
});

test('private menu works by number and by name without buttons', async () => {
    const { ButtonsEngine } = await import('../core/buttons/ButtonsEngine.js');
    const sent = [];
    const sock = { sendMessage: async (chat, content) => { sent.push(content.text); return { key: { id: String(sent.length), remoteJid: chat } }; } };
    const engine = new ButtonsEngine({ transport: createTransport({ loadBaileys: async () => ({}) }), getPrefix: () => '.' });
    const long = 'محمد صديق المنشاوي - المصحف المجود';
    engine.screens.set('main', () => ({ title: 'القائمة', items: [{ label: long, action: { t: 'nav', to: 'refresh' } }], nav: { close: true } }));
    await engine.open({ sock, msg: { key: { remoteJid: '1@lid' } }, chatId: '1@lid', owners: ['201000000001@lid'] });
    assert.ok(sent[0].includes(long));
    const press = (text) => engine.handleText({ sock, msg: { key: { remoteJid: '1@lid', id: text } }, chatId: '1@lid', ids: ['201000000001@lid'], text, perm: {} });
    assert.equal((await press('كلام عادي')).consumed, false);
    assert.equal((await press('إغلاق')).consumed, true);
});
