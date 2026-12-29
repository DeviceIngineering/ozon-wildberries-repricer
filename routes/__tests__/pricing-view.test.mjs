import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';
import { createRequire } from 'module';
import http from 'http';
import os from 'os';
import path from 'path';
import fs from 'fs';

// Isolated database and key, set before anything reads them.
const require = createRequire(import.meta.url);
const dbFile = path.join(os.tmpdir(), `pricing-view-${process.pid}-${Date.now()}.db`);
process.env.DB_PATH = dbFile;
process.env.EXTERNAL_API_KEY = 'test-key';
process.env.EXTERNAL_API_ALLOWED_IPS = '';
process.env.EXTERNAL_API_RATE_PER_MIN = '10000';

const express = require('express');
const db = require('../../db.cjs');
const { db: raw } = require('../../db/connection.cjs');
const { requireApiKey, rateLimit } = require('../../middleware/apiKeyAuth.cjs');
const proj = require('../../lib/apiProjection.cjs');

const SECRETS = ['SECRET-client', 'SECRET-ozon', 'SECRET-wb', 'SECRET-ym', 'SECRET-biz', 'SECRET-camp', 'SECRET-raw'];
let server, base;

// http, not fetch: undici hides 304 behind a 200.
function get(url, headers = {}) {
    return new Promise((resolve, reject) => {
        http.get(base + url, { headers: { authorization: 'Bearer test-key', ...headers } }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (c) => { text += c; });
            res.on('end', () => resolve({
                status: res.statusCode, headers: res.headers, text,
                body: text ? JSON.parse(text) : null,
            }));
        }).on('error', reject);
    });
}

function addStore(id) {
    raw.prepare(`INSERT INTO stores (id, name, platform, client_id, api_key, wb_api_key, ym_api_key, ym_business_id, ym_campaign_id)
        VALUES (?, ?, 'ozon', 'SECRET-client', 'SECRET-ozon', 'SECRET-wb', 'SECRET-ym', 'SECRET-biz', 'SECRET-camp')`).run(id, `Store ${id}`);
}
let seq = 0;
function addProduct(storeId, offerId, { price = 1000, ref = 1100 } = {}) {
    seq += 1;
    const data = { product_id: seq, offer_id: offerId, name: `Item ${offerId}`, price: String(price), raw_payload: 'SECRET-raw' };
    raw.prepare(`INSERT INTO products (store_id, ozon_id, offer_id, name, data_json, ref_price, cost_price, floor_min_price, is_archived)
        VALUES (?, ?, ?, ?, ?, ?, 400, 600, 0)`).run(storeId, seq, offerId, data.name, JSON.stringify(data), ref);
}

beforeAll(async () => {
    const app = express();
    app.use('/api/ext/v1', rateLimit, requireApiKey, require('../external.cjs'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api/ext/v1`;
});
beforeEach(() => {
    for (const t of ['agent_decisions', 'products', 'stores']) raw.prepare(`DELETE FROM ${t}`).run();
    addStore('a');
    addStore('b');
    addProduct('a', 'A-1');
    addProduct('a', 'A-2', { price: 1100 });
    addProduct('b', 'B-1');
});
afterAll(async () => {
    await new Promise((r) => server.close(r));
    raw.close();
    for (const ext of ['', '-wal', '-shm']) fs.rmSync(dbFile + ext, { force: true });
});

describe('GET /stores/:id/pricing-view', () => {
    it('carries the same version, limits, decisions and rows as /context + /products', async () => {
        db.addDecision({ author: 'user', kind: 'policy', title: 'global rule', body: 'read me' });
        db.addDecision({ author: 'x', title: 'store a', store_id: 'a', skus: ['A-1'] });
        db.setManagementMode('a', ['A-2'], 'experiment', 'agent-1', 'testing');

        const [ctx, products, view] = await Promise.all([
            get('/context'), get('/stores/a/products?fields=default'), get('/stores/a/pricing-view'),
        ]);
        const v = view.body.data;
        expect(view.status).toBe(200);
        expect(v.context_version).toBe(ctx.body.data.context_version);
        for (const [k, val] of Object.entries(v.policies)) expect(ctx.body.data.policies[k]).toBe(val);
        expect(v.decisions.map((d) => d.id)).toEqual(ctx.body.data.active_decisions.map((d) => d.id));
        expect(v.decisions.find((d) => d.scope === 'all').body).toBe('read me');
        expect(v.decisions.find((d) => d.scope === 'store').skus).toEqual(['A-1']);
        expect(v.products.map((p) => p.offer_id)).toEqual(products.body.data.map((p) => p.offer_id));
        for (const [i, p] of products.body.data.entries()) expect(v.products[i]).toMatchObject(p);
        expect(v.products.find((p) => p.offer_id === 'A-2')).toMatchObject({ management_mode: 'experiment', managed_by: 'agent-1' });
    });

    it('returns a version that a price write accepts, until a new decision', async () => {
        const { context_version } = (await get('/stores/a/pricing-view')).body.data;
        const store = await db.getStoreById('a');
        const write = () => db.validatePriceUpdates(store, [{ offer_id: 'A-1', price: 1100 }], { agent: 't', contextVersion: context_version });
        expect(write().accepted).toHaveLength(1);
        db.addDecision({ author: 'user', title: 'hold everything' });
        expect(write().error.code).toBe('context_stale');
    });

    it('leaves out other stores and closed decisions', async () => {
        db.addDecision({ author: 'x', title: 'store b', store_id: 'b' });
        const closed = db.addDecision({ author: 'x', title: 'closed', store_id: 'a' });
        db.closeDecision(closed.id);
        const { data } = (await get('/stores/a/pricing-view')).body;
        expect(data.decisions).toEqual([]);
        expect(data.products.map((p) => p.offer_id).sort()).toEqual(['A-1', 'A-2']);
    });

    it('says so when the decision list is cut', async () => {
        for (let i = 0; i < 100; i++) db.addDecision({ author: 'x', title: `d${i}` });
        const full = await get('/stores/a/pricing-view');
        expect(full.body.data.decisions).toHaveLength(100);
        expect(full.body.meta.decisions_truncated).toBeUndefined();
        db.addDecision({ author: 'x', title: 'newest' });
        const cut = await get('/stores/a/pricing-view');
        expect(cut.body.data.decisions).toHaveLength(100);
        expect(cut.body.data.decisions[0].title).toBe('newest');
        expect(cut.body.meta.decisions_truncated).toBe(true);
    });

    it('compact rows hold the same values as objects', async () => {
        const objects = (await get('/stores/a/pricing-view')).body.data.products;
        const { body } = await get('/stores/a/pricing-view?format=compact');
        const { cols, rows } = body.data.products;
        expect(body.meta.format).toBe('compact');
        expect(cols).toEqual(proj.PRICING_VIEW_FIELDS);
        const back = rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, r[i]]).filter(([, x]) => x !== null)));
        expect(back).toEqual(objects);
    });

    it('honours fields and filter', async () => {
        const { data, meta } = (await get('/stores/a/pricing-view?fields=offer_id,name&filter=below_ref')).body;
        expect(data.products).toEqual([{ offer_id: 'A-1', name: 'Item A-1' }]);
        expect(meta.total).toBe(1);
    });

    it('bounds the page: 100 by default, 500 at most, never unlimited', async () => {
        raw.transaction(() => { for (let i = 0; i < 520; i++) addProduct('a', `N-${i}`); })();
        const size = async (q) => (await get(`/stores/a/pricing-view?fields=offer_id${q}`)).body;
        const def = await size('');
        expect(def.data.products).toHaveLength(100);
        expect(def.meta).toMatchObject({ total: 522, page: 1, pageSize: 100, has_more: true });
        expect((await size('&pageSize=9999')).data.products).toHaveLength(500);
        expect((await size('&pageSize=-1')).data.products).toHaveLength(1);
        const last = await size('&pageSize=500&page=2');
        expect(last.data.products).toHaveLength(22);
        expect(last.meta.has_more).toBe(false);
    });

    it('never returns credentials or the raw marketplace payload, even when asked', async () => {
        const ask = 'offer_id,api_key,client_id,wb_api_key,ym_api_key,ym_business_id,ym_campaign_id,raw_payload,data_json';
        for (const q of ['', '?format=compact', `?fields=${ask}`, `?fields=${ask}&format=compact`, '?fields=api_key', '?full=1']) {
            const { status, text } = await get(`/stores/a/pricing-view${q}`);
            expect(status).toBe(200);
            for (const s of SECRETS) expect(text).not.toContain(s);
            expect(text).not.toMatch(/api_key|client_id|ym_/);
        }
    });

    it('requires the key', async () => {
        expect((await get('/stores/a/pricing-view', { authorization: '' })).status).toBe(401);
        expect((await get('/stores/a/pricing-view', { authorization: 'Bearer wrong' })).status).toBe(401);
    });

    it('answers 404 for an unknown store', async () => {
        const r = await get('/stores/nope/pricing-view');
        expect(r.status).toBe(404);
        expect(r.body.code).toBe('not_found');
    });

    it('answers 304 to a known ETag and 200 once the context moves', async () => {
        const { etag } = (await get('/stores/a/pricing-view')).headers;
        expect(etag).toBeTruthy();
        const same = await get('/stores/a/pricing-view', { 'if-none-match': etag });
        expect(same.status).toBe(304);
        expect(same.text).toBe('');
        db.addDecision({ author: 'x', title: 'new', store_id: 'b' });
        expect((await get('/stores/a/pricing-view', { 'if-none-match': etag })).status).toBe(200);
    });
});
