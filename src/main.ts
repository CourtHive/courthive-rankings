// NestJS bootstrap for courthive-rankings.
//
// Logger config mirrors CFS + courthive-persons so combined log
// aggregation reads uniformly. The 16mb body limit is roomy enough to
// accept a full CODES tournament record on `POST /tournaments/ingest` —
// large multi-event events with hundreds of matchUps occasionally
// approach 4-6mb.

import { NestFactory } from '@nestjs/core';
import { Logger } from '@nestjs/common';
import { json } from 'express';

import { assertPersonIdProviderRules } from './config/person-id-providers';
import { loadServiceAuthConfig } from './auth/service-auth.config';
import { AppModule } from './app.module';
import { loadEnv } from './config/env';

async function bootstrap() {
  const env = loadEnv();
  // Read before the app is built so an unset token fails the boot with its own
  // message, not as a provider-factory error buried in Nest's DI trace.
  const serviceAuth = loadServiceAuthConfig();
  // Same reason: persons aliases are matched by the provider tag, so the tagging rules are stated, never guessed.
  assertPersonIdProviderRules();
  const app = await NestFactory.create(AppModule, { logger: ['fatal', 'error', 'warn', 'log', 'verbose', 'debug'] });

  // Browsers only ever read from this service. The write routes are
  // service-to-service (CFS, bin/ingest-dir.mjs), which CORS does not govern,
  // so there is no reason to let any origin's script send a POST here.
  app.enableCors({ methods: ['GET'], allowedHeaders: ['Content-Type'], origin: '*' });
  app.use(json({ limit: '16mb' }));
  app.enableShutdownHooks();

  await app.listen(env.port, '0.0.0.0');
  Logger.verbose(`courthive-rankings listening on ${await app.getUrl()}`);
  Logger.verbose(`NODE_ENV=${env.nodeEnv}`);

  // Say out loud which auth state this process is in. loadServiceAuthConfig has
  // already refused to start on an UNSET token, so reaching the disabled branch
  // means an operator asked for it — but it should never be quiet about it.
  if (serviceAuth.disabled) {
    Logger.warn(
      'SERVICE AUTH DISABLED (RANKINGS_AUTH_DISABLED=true) — ingest, reprocess and snapshot generation ' +
        'are answering unauthenticated. Acceptable for local development only; on any shared host set ' +
        'RANKINGS_SERVICE_TOKEN instead.',
    );
  } else {
    Logger.verbose('service auth enabled — X-Service-Token required on every route except the public GETs');
  }
}

bootstrap();
