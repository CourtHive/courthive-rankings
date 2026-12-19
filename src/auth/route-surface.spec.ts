// The route table, read from Nest's own metadata, against the one rule this
// service's auth rests on: a GET is public, and nothing else is.
//
// Why a structural test as well as the HTTP one: the HTTP spec proves the
// guard works on the routes it names. This one enumerates EVERY handler on
// every controller the app registers, so a new POST that someone marks
// @Public(), or a GET someone forgets to open (which would break the public
// rankings proxy in CFS), fails here without anyone having to remember to add
// a case. It also asserts AppModule still registers the guard globally —
// deleting that provider would otherwise pass every other spec in this suite.

import { METHOD_METADATA, MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';

import { PersonRankingsController, AwardsController } from '../modules/awards/awards.controller';
import { SnapshotsController } from '../modules/snapshots/snapshots.controller';
import { HealthController } from '../modules/health/health.controller';
import { BundleController } from '../modules/bundle/bundle.controller';
import { IngestController } from '../modules/ingest/ingest.controller';
import { ServiceTokenGuard } from './service-token.guard';
import { IS_PUBLIC_KEY } from './public.decorator';
import { AppModule } from '../app.module';

const CONTROLLERS = [
  AwardsController,
  PersonRankingsController,
  SnapshotsController,
  HealthController,
  BundleController,
  IngestController,
];

interface Route {
  route: string;
  method: RequestMethod;
  isPublic: boolean;
}

function routesOf(controller: any): Route[] {
  const base = Reflect.getMetadata(PATH_METADATA, controller) ?? '';
  const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, controller) === true;
  const proto = controller.prototype;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor' && Reflect.getMetadata(PATH_METADATA, proto[name]) !== undefined)
    .map((name) => {
      const handler = proto[name];
      return {
        route: `${controller.name}.${name} ${base}/${Reflect.getMetadata(PATH_METADATA, handler)}`,
        method: Reflect.getMetadata(METHOD_METADATA, handler),
        isPublic: classPublic || Reflect.getMetadata(IS_PUBLIC_KEY, handler) === true,
      };
    });
}

function controllersRegisteredBy(module: any, seen = new Set<any>()): any[] {
  if (seen.has(module)) return [];
  seen.add(module);
  const own = Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module) ?? [];
  const imports = Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? [];
  return [...own, ...imports.flatMap((m: any) => controllersRegisteredBy(m, seen))];
}

const ROUTES = CONTROLLERS.flatMap(routesOf);

describe('rankings route surface', () => {
  it('this spec covers every controller AppModule registers', () => {
    // Without this, a new controller is simply absent from ROUTES and every
    // assertion below passes over it.
    const registered = new Set(controllersRegisteredBy(AppModule));
    expect(registered).toEqual(new Set(CONTROLLERS));
  });

  it('found the routes it is meant to judge', () => {
    // A metadata-key mismatch would make ROUTES empty and the two rules below
    // vacuously true. The known write routes must be in it.
    const writes = ROUTES.filter((r) => r.method === RequestMethod.POST).map((r) => r.route);
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.stringContaining('IngestController.ingest'),
        expect.stringContaining('IngestController.reprocess'),
        expect.stringContaining('SnapshotsController.generate'),
        expect.stringContaining('SnapshotsController.endList'),
      ]),
    );
    expect(ROUTES.filter((r) => r.method === RequestMethod.GET).length).toBeGreaterThanOrEqual(12);
  });

  it('every non-GET route is guarded', () => {
    const openWrites = ROUTES.filter((r) => r.method !== RequestMethod.GET && r.isPublic).map((r) => r.route);
    expect(openWrites).toEqual([]);
  });

  it('every GET route is public — CFS proxies them to the internet without a token', () => {
    const guardedReads = ROUTES.filter((r) => r.method === RequestMethod.GET && !r.isPublic).map((r) => r.route);
    expect(guardedReads).toEqual([]);
  });

  it('AppModule registers ServiceTokenGuard as a GLOBAL guard', () => {
    const providers: any[] = Reflect.getMetadata(MODULE_METADATA.PROVIDERS, AppModule) ?? [];
    expect(providers).toContainEqual({ provide: APP_GUARD, useClass: ServiceTokenGuard });
  });
});
