import { WebhookDeliveryStatusENUM, WebhookEventTypeENUM } from '@redbricksoftware/token-svc-sdk/types';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DataSource } from 'typeorm';
import { acquireIntInfra } from '../../../test/helpers/intInfra.js';
import { seedOrganization } from '../../../test/helpers/seedOrganization.js';
import { ENTITIES } from '../../data-source.js';
import { Organization } from '../../organizations/entities/organization.entity.js';
import { WebhookDelivery } from '../entities/webhook-delivery.entity.js';
import { WebhookDeliveriesService } from './webhook-deliveries.service.js';

jest.setTimeout(180_000);

/** With the real check of addresses, real sockets, and the settings of production. */
describe('webhooks to a private network (int)', () => {
  const before = { ...process.env };
  let ds: DataSource;
  let svc: WebhookDeliveriesService;
  let server: Server;
  let port: number;
  let got: string[];

  beforeAll(async () => {
    const { databaseUrl } = await acquireIntInfra();
    ds = new DataSource({ type: 'postgres', url: databaseUrl, entities: ENTITIES });
    await ds.initialize();
    svc = new WebhookDeliveriesService(ds.getRepository(WebhookDelivery), ds.getRepository(Organization));
    server = createServer((req, res) => {
      got.push(req.url!);
      if (req.url === '/away') res.writeHead(302, { location: `http://127.0.0.1:${port}/secret` });
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    ({ port } = server.address() as AddressInfo);
  });
  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await ds?.destroy();
  });
  beforeEach(() => {
    got = [];
    process.env.NODE_ENV = 'production';
    process.env.WEBHOOK_URL_POLICY_RELAXED = 'true'; // does nothing in production
    delete process.env.WEBHOOK_ALLOWED_HOSTS;
  });
  afterEach(() => {
    for (const name of ['NODE_ENV', 'WEBHOOK_URL_POLICY_RELAXED', 'WEBHOOK_ALLOWED_HOSTS']) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  });

  async function deliver(url: string): Promise<WebhookDelivery> {
    const { id } = await seedOrganization(ds);
    await ds.query(`UPDATE organizations SET alert_webhook_url = $2, alert_webhook_secret = 'a-secret-of-this-test' WHERE id = $1`, [id, url]);
    const org = await ds.getRepository(Organization).findOneByOrFail({ id });
    return svc.deliverAndLog({ org, eventId: randomUUID(), eventType: WebhookEventTypeENUM.WEBHOOK_TEST, payload: {}, throwOnFailure: false });
  }

  it.each(['127.0.0.1', 'localhost'])('arrive at %s when it is listed', async (host) => {
    process.env.WEBHOOK_ALLOWED_HOSTS = `${host}:${port}`;
    expect(await deliver(`http://${host}:${port}/hook`)).toMatchObject({ status: WebhookDeliveryStatusENUM.DELIVERED, httpStatus: 200 });
    expect(got).toEqual(['/hook']);
  });

  it.each([
    ['nothing is listed', () => ''],
    ['another port is listed', () => `127.0.0.1:${port + 1}`],
    ['another host is listed', () => `localhost:${port}`],
  ])('do not leave when %s', async (_name, list) => {
    process.env.WEBHOOK_ALLOWED_HOSTS = list();
    expect(await deliver(`http://127.0.0.1:${port}/hook`)).toMatchObject({ status: WebhookDeliveryStatusENUM.FAILED, errorMessage: 'alertWebhookUrl: host not allowed' });
    expect(got).toEqual([]);
  });

  it('do not follow a redirect, not even to the same host', async () => {
    process.env.WEBHOOK_ALLOWED_HOSTS = `127.0.0.1:${port}`;
    expect((await deliver(`http://127.0.0.1:${port}/away`)).status).toBe(WebhookDeliveryStatusENUM.FAILED);
    expect(got).toEqual(['/away']);
  });
});
