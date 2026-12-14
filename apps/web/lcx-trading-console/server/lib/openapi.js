export const openapi = {
  openapi: '3.1.0',
  info: {
    title: 'LCX Public Console API',
    version: '1.0.0',
    description:
      'Public, read-only projection of LCX Agent state. The ingest endpoint is authenticated with HMAC-SHA256; all public endpoints expose only allowlisted projection fields.'
  },
  servers: [{ url: '/' }],
  paths: {
    '/api/v1/public/snapshot': {
      get: {
        summary: 'Latest public snapshot',
        description:
          'Returns the latest authenticated public projection. Returns 503 while the service is waiting for its first snapshot.',
        responses: {
          200: {
            description: 'Latest snapshot',
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PublicSnapshot' }
              }
            }
          },
          304: { description: 'Snapshot unchanged' },
          503: { description: 'Waiting for the first authenticated snapshot' }
        }
      }
    },
    '/api/v1/public/stream': {
      get: {
        summary: 'Server-Sent Events stream',
        description:
          'One-way event stream. Emits `snapshot` events on every accepted ingest and heartbeat comments every 20 seconds. Reconnects automatically; clients may also poll the snapshot endpoint.',
        responses: {
          200: {
            description: 'text/event-stream',
            content: { 'text/event-stream': { schema: { type: 'string' } } }
          }
        }
      }
    },
    '/api/v1/health': {
      get: {
        summary: 'Service health',
        responses: {
          200: {
            description: 'Health status',
            content: { 'application/json': { schema: { type: 'object' } } }
          }
        }
      }
    },
    '/api/v1/ingest/snapshot': {
      post: {
        summary: 'Authenticated snapshot ingest',
        description:
          'HMAC-SHA256 signed ingest. Required headers: x-lcx-key-id, x-lcx-timestamp (epoch ms), x-lcx-nonce, x-lcx-signature. Signature = hex(HMAC-SHA256(secret, `${timestamp}.${nonce}.${sha256(rawBody)}`)). Timestamp tolerance is 300 seconds; nonces are single-use. Snapshots must advance publishedAt.',
        responses: {
          201: { description: 'Snapshot accepted' },
          200: { description: 'Duplicate snapshot' },
          401: { description: 'Signature, timestamp or nonce rejected' },
          409: { description: 'Snapshot is older than the current one' },
          422: { description: 'Snapshot failed public-projection validation' }
        }
      }
    }
  },
  components: {
    schemas: {
      PublicSnapshot: {
        type: 'object',
        required: [
          'schemaVersion',
          'snapshotId',
          'publishedAt',
          'meta',
          'status',
          'account',
          'positions',
          'fills',
          'reconciliation',
          'performance',
          'activity',
          'research',
          'equityHistory',
          'pnl',
          'moneyLoop',
          'runs',
          'strategy',
          'alpha',
          'market',
          'roles'
        ],
        properties: {
          schemaVersion: { type: 'string', const: 'lcx_public_console_v1' },
          snapshotId: { type: 'string' },
          publishedAt: { type: 'string', format: 'date-time' },
          meta: { type: 'object' },
          status: { type: 'object' },
          account: { type: 'object' },
          positions: { type: 'array' },
          fills: { type: 'array' },
          reconciliation: { type: 'object' },
          performance: { type: 'object' },
          activity: { type: 'object' },
          research: { type: ['object', 'null'] },
          equityHistory: { type: 'array' },
          pnl: { type: 'object' },
          moneyLoop: { type: 'object' },
          runs: { type: 'array' },
          strategy: { type: 'object' },
          alpha: { type: 'object' },
          market: { type: 'object' },
          roles: { type: 'object' }
        }
      }
    }
  }
};
