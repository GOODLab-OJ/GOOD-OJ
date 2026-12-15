import assert from 'assert';
import { writeFileSync } from 'fs';
import autocannon from 'autocannon';
import {
    after, before, describe, it,
} from 'node:test';
import * as supertest from 'supertest';

const Root = {
    username: 'root',
    password: '123456',
    creditionals: null,
};

describe('App', () => {
    let agent;
    before(async () => {
        const init = Date.now();
        await new Promise((resolve) => {
            process.send = ((send) => (data) => {
                console.log('send', data);
                if (data === 'ready') {
                    agent = supertest.agent(require('hydrooj').httpServer);
                    resolve(null);
                }
                return send?.(data) || false;
            })(process.send);
        });
        console.log('Application inited in %d ms', Date.now() - init);
    }, { timeout: 30000 });

    const routes = ['/', '/contest', '/user/1'];
    for (const route of routes.filter((path) => path !== '/')) {
        // eslint-disable-next-line ts/no-loop-func
        it(`GET ${route}`, () => agent.get(route).expect(200));
    }

    it('GET /', () => agent.get('/')
        .expect(302).expect('Location', '/contest'));

    it('GET / with notification', () => agent.get('/?notification=ok')
        .expect(302).expect('Location', '/contest?notification=ok'));

    it('GET / with JSON', async () => {
        const res = await agent.get('/')
            .set('Accept', 'application/json')
            .expect(200);
        assert.strictEqual(res.body.url, '/contest');
    });

    it('Guest cannot access problem list', () => agent.get('/p')
        .expect(302).expect('Location', /^\/login\?/));
    it('Guest cannot access record list', () => agent.get('/record')
        .expect(302).expect('Location', /^\/login\?/));

    it('GET /d/homecheck/', async () => {
        const { DomainModel } = require('hydrooj');
        const id = await DomainModel.add('homecheck', 1, 'Home check', '');
        await agent.get(`/d/${id}/`)
            .expect(302).expect('Location', `/d/${id}/contest`);
        await agent.get(`/d/${id}/contest`).expect(200);
        await agent.get(`/d/${id}/p`)
            .expect(302).expect('Location', /^\/d\/homecheck\/login\?/);
        await agent.get(`/d/${id}/record`)
            .expect(302).expect('Location', /^\/d\/homecheck\/login\?/);
        await agent.get(`/d/${id}/ranking`).expect(404);
        await agent.get(`/d/${id}/contest/team`).expect(404);
    });
    it('GET /ranking', () => agent.get('/ranking').expect(404));
    it('GET /contest/team', () => agent.get('/contest/team').expect(404));
    it('GET /homework', () => agent.get('/homework').expect(404));
    it('GET /training', () => agent.get('/training').expect(404));
    it('GET /discuss', () => agent.get('/discuss').expect(404));
    it('GET /discuss/problem/1', () => agent.get('/discuss/problem/1').expect(404));

    it('API user', async () => {
        await agent.get('/api/user?args={"id":1}&projection=uname').expect({ uname: 'Hydro' });
        await agent.get('/api/user?args={"id":2}&projection=uname').expect(null);
    });

    it('Create User', async () => {
        await agent.post('/register')
            .send({
                uname: Root.username,
                password: Root.password,
                verifyPassword: Root.password,
            })
            .expect(302);
    });

    it('Login', async () => {
        const cookie = await agent.post('/login')
            .send({ uname: Root.username, password: Root.password })
            .expect(302)
            .then((res) => res.headers['set-cookie']);
        Root.creditionals = cookie;
    });

    it('API registered user', async () => {
        await agent.get('/api/user?args={"id":2}&projection=uname').expect({ uname: 'root' });
    });
    it('Student cannot access global records', async () => {
        const { httpServer, UserModel } = require('hydrooj');
        const student = supertest.agent(httpServer);
        const uid = await UserModel.create('student_test', '123456');

        await student.post('/login')
            .send({ uname: 'student_test', password: '123456' })
            .expect(302);

        await student.get('/record').expect(403);
        await student.get(`/record?uidOrName=${uid}`).expect(403);
    });
    // TODO add more tests

    const results: Record<string, autocannon.Result> = {};
    if (process.env.BENCHMARK) {
        for (const route of routes) {
            it(`Performance test ${route}`, { timeout: 60000 }, async () => {
                const result = await autocannon({ url: `http://localhost:8888${route}` });
                assert(result.errors === 0, `test ${route} returns errors`);
                results[route] = result;
            });
        }
    }

    after(() => {
        if (process.env.BENCHMARK) {
            const metrics = Object.entries(results).map(([k, v]) => ({
                name: `Benchmark - ${k} - Req/sec`,
                unit: 'Req/sec',
                value: v.requests.average,
            }));
            writeFileSync('./benchmark.json', JSON.stringify(metrics, null, 2));
        }
        setTimeout(() => process.exit(0), 1000);
    });
});
