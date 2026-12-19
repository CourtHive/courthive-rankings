// The guard as Nest actually dispatches it: registered as APP_GUARD, in front
// of the real controllers, over real HTTP. The services behind them are
// doubles, and each test asserts the double was NOT reached when the request
// is refused — a 401 that still ran the ingest would pass a status-only check.
//
// Scope limit, stated plainly: this builds its own testing module, so it does
// not prove app.module.ts registers the guard (booting AppModule needs
// Postgres). route-surface.spec.ts asserts that structurally.

import { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';

import { SnapshotsController } from '../modules/snapshots/snapshots.controller';
import { SnapshotsService } from '../modules/snapshots/snapshots.service';
import { IngestController } from '../modules/ingest/ingest.controller';
import { IngestService } from '../modules/ingest/ingest.service';
import { SERVICE_AUTH_CONFIG } from './service-auth.tokens';
import { ServiceTokenGuard } from './service-token.guard';

const TOKEN = 'shared-secret-under-test';

async function buildApp(config: { token: string; disabled: boolean }) {
  const ingest = {
    ingest: vi.fn().mockResolvedValue({ ingestionRunId: 'run-1' }),
    reprocess: vi.fn().mockResolvedValue({ ingestionRunId: 'run-2' }),
    listRuns: vi.fn().mockResolvedValue([]),
  };
  const snapshots = {
    generate: vi.fn().mockResolvedValue({ snapshotId: 'snap-1' }),
    list: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 }),
  };
  const moduleRef = await Test.createTestingModule({
    controllers: [IngestController, SnapshotsController],
    providers: [
      { provide: IngestService, useValue: ingest },
      { provide: SnapshotsService, useValue: snapshots },
      { provide: SERVICE_AUTH_CONFIG, useValue: config },
      { provide: APP_GUARD, useClass: ServiceTokenGuard },
    ],
  }).compile();
  const app: INestApplication = moduleRef.createNestApplication();
  await app.init();
  return { app, ingest, snapshots };
}

describe('service token over HTTP', () => {
  let app: INestApplication;
  let ingest: Awaited<ReturnType<typeof buildApp>>['ingest'];
  let snapshots: Awaited<ReturnType<typeof buildApp>>['snapshots'];

  afterEach(async () => app?.close());

  describe('auth enabled', () => {
    beforeEach(async () => ({ app, ingest, snapshots } = await buildApp({ token: TOKEN, disabled: false })));

    it('refuses POST /tournaments/ingest without a token, and never reaches the service', async () => {
      await request(app.getHttpServer()).post('/tournaments/ingest').send({ tournamentRecord: {} }).expect(401);
      expect(ingest.ingest).not.toHaveBeenCalled();
    });

    it('refuses POST /tournaments/:id/reprocess with a wrong token', async () => {
      await request(app.getHttpServer()).post('/tournaments/t1/reprocess').set('X-Service-Token', 'nope').expect(401);
      expect(ingest.reprocess).not.toHaveBeenCalled();
    });

    it('refuses POST /rankings/snapshots without a token', async () => {
      await request(app.getHttpServer()).post('/rankings/snapshots').send({ asOfDate: '2026-10-20' }).expect(401);
      expect(snapshots.generate).not.toHaveBeenCalled();
    });

    it('admits the write routes with the token', async () => {
      await request(app.getHttpServer())
        .post('/tournaments/ingest')
        .set('X-Service-Token', TOKEN)
        .send({ tournamentRecord: {} })
        .expect(202);
      await request(app.getHttpServer())
        .post('/rankings/snapshots')
        .set('X-Service-Token', TOKEN)
        .send({ asOfDate: '2026-10-20' })
        .expect(201);
      expect(ingest.ingest).toHaveBeenCalledTimes(1);
      expect(snapshots.generate).toHaveBeenCalledTimes(1);
    });

    it('serves the public reads without a token', async () => {
      await request(app.getHttpServer()).get('/rankings/snapshots').expect(200);
      await request(app.getHttpServer()).get('/tournaments/t1/runs').expect(200);
      expect(snapshots.list).toHaveBeenCalledTimes(1);
      expect(ingest.listRuns).toHaveBeenCalledTimes(1);
    });
  });

  describe('auth explicitly disabled', () => {
    beforeEach(async () => ({ app, ingest, snapshots } = await buildApp({ token: '', disabled: true })));

    it('admits a write without a token', async () => {
      await request(app.getHttpServer()).post('/tournaments/ingest').send({ tournamentRecord: {} }).expect(202);
      expect(ingest.ingest).toHaveBeenCalledTimes(1);
    });
  });
});
