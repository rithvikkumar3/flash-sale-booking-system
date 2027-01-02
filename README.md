# Flash-Sale Booking System

A single-codebase, single-image ticket booking system engineered to never double-sell a seat under flash-sale concurrency, provider failures, delayed/duplicate webhooks, and broker outages.

---

## Architecture

One TypeScript/Node.js codebase and one Docker image runs in three modes (`RUN_MODE=api|worker|all`).

```mermaid
flowchart LR
    Browser["React + Vite SPA"] -->|"HTTP / SSE"| API["Fastify API (RUN_MODE=api|all)"]
    API -->|"Atomic SQL + Locks"| PG["PostgreSQL (Primary / Neon)"]
    API -->|"Rate Limit / Cache / PubSub"| Redis["Redis (Upstash)"]
    API -->|"Create / Lookup / Refund"| PayProvider["PaymentProvider (Fake / HTTP Webhook)"]
    PayProvider -->|"POST /webhooks/payments (HMAC)"| API

    Worker["Background Worker (RUN_MODE=worker|all)"] -->|"Expiry / Reconcile / Refund / Outbox"| PG
    Worker -->|"Seat Updates Pub/Sub"| Redis
    Worker -->|"ConfirmChannel Publish"| RMQ["RabbitMQ (CloudAMQP)"]
    RMQ -->|"Consume + Retry + DLQ"| Worker
    Worker -->|"SMTP (Mailpit) or HTTPS API"| Email["EmailProvider"]
```

---

## Booking, Payment & Outbox Sequence

```mermaid
sequenceDiagram
    actor User
    participant API as Fastify API
    participant DB as PostgreSQL
    participant Redis as Redis PubSub
    participant Pay as PaymentProvider
    participant Worker as Worker + RabbitMQ
    participant Mail as EmailProvider

    User->>API: POST /events/:id/holds (Idempotency-Key)
    API->>DB: Tx1 claim idempotency_keys (IN_PROGRESS)
    API->>DB: Tx2 lock user -> conditional seat UPDATE -> expire stale -> insert booking + mark idempotency COMPLETED
    API->>Redis: Publish seat HELD (version, expiresAt)
    Redis-->>User: SSE event: seat

    User->>API: POST /bookings/:id/pay (Idempotency-Key)
    API->>DB: Tx1 lock user->seat->booking, insert INITIATED payment + save payment_id on idempotency
    API->>Pay: createPayment(paymentId, idempotencyKey=paymentId)
    Pay-->>API: SUCCEEDED / FAILED / UNKNOWN
    API->>DB: applyPaymentResult -> BOOKED + CONFIRMED + insert outbox_messages
    API->>Redis: Publish seat BOOKED
    API-->>User: 200 CONFIRMED (or 202 INITIATED / 402 FAILED)

    Worker->>DB: Claim outbox_messages (FOR UPDATE SKIP LOCKED + lease)
    Worker->>RMQ: ConfirmChannel publish (messageId)
    Worker->>DB: Mark outbox_messages SENT
    RMQ-->>Worker: Deliver message
    Worker->>DB: Claim processed_messages (PROCESSING + lease)
    Worker->>Mail: Send confirmation email (Idempotency-Key=messageId)
    Worker->>DB: Mark processed_messages SENT + ack
```

---

## State Machines

### Seat (`seats.status`, increments `version` on every change)

```mermaid
stateDiagram-v2
    [*] --> AVAILABLE
    AVAILABLE --> HELD: "Hold seat"
    HELD --> HELD: "Atomic reclaim when held_until <= now()"
    HELD --> AVAILABLE: "Payment FAILED while held by booking / Worker cleanup"
    HELD --> BOOKED: "Payment SUCCEEDED"
    AVAILABLE --> BOOKED: "Late verified SUCCEEDED"
```

### Booking (`bookings.status`)

```mermaid
stateDiagram-v2
    [*] --> PENDING
    PENDING --> CONFIRMED: "Payment SUCCEEDED & seat acquired"
    PENDING --> EXPIRED: "Lazy expiry / Worker cleanup"
    PENDING --> FAILED: "Payment FAILED while seat held by booking"
    EXPIRED --> CONFIRMED: "Late verified SUCCEEDED & seat reacquired"
    FAILED --> CONFIRMED: "Late verified SUCCEEDED & seat reacquired"
```

### Payment (`payments.status`)

```mermaid
stateDiagram-v2
    [*] --> INITIATED
    INITIATED --> SUCCEEDED: "Sync / Webhook / Reconciler SUCCEEDED"
    INITIATED --> FAILED: "Sync / Webhook / Reconciler FAILED or NOT_FOUND"
    FAILED --> SUCCEEDED: "Late authoritative SUCCEEDED"
    SUCCEEDED --> REFUND_PENDING: "Seat unavailable or booking already CONFIRMED"
    REFUND_PENDING --> REFUNDED: "Refund confirmed"
    REFUND_PENDING --> REFUND_FAILED: "Retries exhausted (manual action)"
```

---

## Local Setup

### Prerequisites

- Node.js 24 LTS
- Docker & Docker Compose
- Optional: [k6](https://k6.io/) for running the locking benchmark

### Steps

1. Install dependencies and copy env config:
   ```bash
   npm install
   npm install --prefix web
   cp .env.example .env
   ```
2. Start PostgreSQL, Redis, RabbitMQ, and Mailpit:
   ```bash
   docker compose up -d postgres redis rabbitmq mailpit
   ```
3. Generate Prisma client, deploy migrations, and seed the first admin:
   ```bash
   npm run db:generate
   npm run db:migrate:deploy
   npm run db:seed:admin -- --email admin@example.com --password AdminPassword123!
   ```
4. Build and run (or run in dev watch mode):
   ```bash
   # Development (API + Worker on :3000, Vite dev server on :5173)
   npm run dev
   npm run dev --prefix web

   # Production-style single app (serves web/dist from Fastify on :3000)
   npm run build && npm run web:build
   npm run start
   ```
5. Useful local UIs:
   - App UI: `http://localhost:3000` (prod build) or `http://localhost:5173` (Vite dev)
   - Mailpit (captured confirmation emails): `http://localhost:8025`
   - RabbitMQ Management: `http://localhost:15672` (`guest` / `guest`)

### Tests & Quality Checks

```bash
npm run lint
npm run format:check
npm run typecheck
npm run test:unit
npm run test:integration   # Requires Docker services running
```

---

## Environment Variables

All environment variables are validated with Zod in `config/env.ts` (the only file reading `process.env`).

| Variable                          | Default / Example                   | Description                                                |
| --------------------------------- | ----------------------------------- | ---------------------------------------------------------- |
| `NODE_ENV`                        | `development`                       | `development`, `test`, or `production`                     |
| `PORT`                            | `3000`                              | HTTP server port                                           |
| `APP_BASE_URL`                    | `http://localhost:3000`             | Public base URL (`https://` required in `production`)      |
| `RUN_MODE`                        | `all`                               | `api`, `worker`, or `all`                                  |
| `LOG_LEVEL`                       | `info`                              | Pino log level                                             |
| `DATABASE_URL`                    | `postgresql://...`                  | Primary PostgreSQL connection string                       |
| `EXPERIMENT_DATABASE_URL`         | `postgresql://...`                  | Separate experiment DB (no `uq_active_booking_per_seat`)   |
| `REDIS_URL`                       | `redis://localhost:6379`            | Redis connection string                                    |
| `RABBITMQ_URL`                    | `amqp://guest:guest@localhost:5672` | RabbitMQ AMQP connection string                            |
| `JWT_SECRET`                      | `>= 32 chars`                       | HS256 JWT signing secret                                   |
| `ACCESS_TOKEN_TTL`                | `15m`                               | Short-lived access token lifetime                          |
| `REFRESH_TOKEN_TTL`               | `7d`                                | Rotating refresh token lifetime                            |
| `HOLD_TTL_SECONDS`                | `300`                               | Seat hold duration in seconds                              |
| `MAX_ACTIVE_HOLDS`                | `5`                                 | Max concurrent unexpired `PENDING` holds per user          |
| `BOOKING_STRATEGY`                | `conditional`                       | `conditional`, `pessimistic`, `optimistic`, or `naive`     |
| `NAIVE_DELAY_MS`                  | `25`                                | Artificial read/write gap for `naive` race reproduction    |
| `PAYMENT_WEBHOOK_SECRET`          | `>= 16 chars`                       | HMAC-SHA256 webhook verification secret                    |
| `FAKE_PAYMENT_FAILURE_RATE`       | `0`                                 | Simulated failure rate `0..1`                              |
| `FAKE_WEBHOOK_DROP_RATE`          | `0`                                 | Simulated webhook drop rate `0..1`                         |
| `FAKE_WEBHOOK_DUPLICATE_RATE`     | `0`                                 | Simulated duplicate webhook rate `0..1`                    |
| `FAKE_WEBHOOK_DELAY_MS`           | `100`                               | Simulated webhook delivery delay (ms)                      |
| `PAYMENT_RECONCILE_AFTER_SECONDS` | `60`                                | Age before reconciler checks `INITIATED` payments          |
| `OUTBOX_LEASE_SECONDS`            | `30`                                | Lease duration for outbox publisher & email consumer       |
| `MAX_JOB_ATTEMPTS`                | `5`                                 | Max retry attempts before `REFUND_FAILED` / DLQ            |
| `EMAIL_PROVIDER`                  | `smtp`                              | `smtp` (Mailpit locally) or `http` (Resend-compatible API) |
| `EMAIL_FROM`                      | `tickets@flashsale.local`           | Sender email address                                       |
| `SMTP_HOST`                       | `localhost`                         | Required when `EMAIL_PROVIDER=smtp`                        |
| `SMTP_PORT`                       | `1025`                              | Required when `EMAIL_PROVIDER=smtp`                        |
| `EMAIL_API_URL`                   | `https://api.resend.com/emails`     | Required when `EMAIL_PROVIDER=http`                        |
| `EMAIL_API_KEY`                   | `""`                                | Required when `EMAIL_PROVIDER=http`                        |
| `RATE_LIMIT_WINDOW_SECONDS`       | `60`                                | Fixed rate-limit window size                               |
| `RATE_LIMIT_MAX`                  | `30`                                | Max requests per window                                    |
| `RATE_LIMIT_ENABLED`              | `true`                              | `false` allowed only on non-prod experiment DB             |

---

## Locking Strategies & k6 Benchmark

The hold operation runs behind `BookingStrategy` (`services/strategies/`) with four implementations:

1. `naive`: unprotected read, `NAIVE_DELAY_MS` sleep, unprotected write. Refused at startup in `production` or against any DB lacking `experiment_markers`.
2. `pessimistic`: `SELECT ... FOR UPDATE` on the seat row before updating.
3. `optimistic`: unlocked read of `version`, followed by `UPDATE ... WHERE version = $expected`.
4. `conditional` (default): single atomic `UPDATE seats ... WHERE status = 'AVAILABLE' OR (status = 'HELD' AND held_until <= now()) RETURNING ...`.

### Running the 1,000-User / 100-Seat Experiment

Initialize the separate experiment DB (drops `uq_active_booking_per_seat` so each strategy is evaluated on its own):

```bash
npm run db:experiment:setup
```

For each strategy (`naive`, `pessimistic`, `optimistic`, `conditional`):

1. Reset fixture (100 seats + 1,000 users + pre-signed JWTs):
   ```bash
   npm run experiment:prepare
   ```
2. Start the server pointing `DATABASE_URL` at `EXPERIMENT_DATABASE_URL`, `RATE_LIMIT_ENABLED=false`, and `BOOKING_STRATEGY=<strategy>`:
   ```bash
   DATABASE_URL="$EXPERIMENT_DATABASE_URL" RATE_LIMIT_ENABLED=false BOOKING_STRATEGY=conditional npm run start
   ```
3. Run k6 and verify oversells in SQL (`k6/verify-experiment.sql`):
   ```bash
   k6 run k6/hold-race.js
   npm run experiment:verify
   ```

### Recorded Results (1,000 users competing for 100 seats)

| Strategy      | Oversold Seats | Successful Holds | Throughput (req/s) | p95 Latency (ms) | Error Rate (%) |
| ------------- | -------------- | ---------------- | ------------------ | ---------------- | -------------- |
| `naive`       | _TBD (run k6)_ | _TBD_            | _TBD_              | _TBD_            | _TBD_          |
| `pessimistic` | _TBD (run k6)_ | _TBD_            | _TBD_              | _TBD_            | _TBD_          |
| `optimistic`  | _TBD (run k6)_ | _TBD_            | _TBD_              | _TBD_            | _TBD_          |
| `conditional` | _TBD (run k6)_ | _TBD_            | _TBD_              | _TBD_            | _TBD_          |

---

## Design Trade-offs

- **PostgreSQL as source of truth vs. distributed Redis locks**: Seat ownership and `MAX_ACTIVE_HOLDS` are enforced strictly inside PostgreSQL transactions with a canonical lock order (`user -> seat -> booking -> payment`) and partial unique indexes (`uq_active_booking_per_seat`, `uq_active_payment_per_booking`). Redis is used only for caching, rate limiting, and best-effort SSE fan-out, so a Redis outage never compromises seat correctness.
- **Conditional `UPDATE` default vs. pessimistic/optimistic**: `conditional` avoids an extra round-trip `SELECT ... FOR UPDATE` and never fails due to stale-read version conflicts under contention on distinct seats, while preserving single-statement atomicity.
- **Lazy expiry for correctness + worker for tidy-up**: Expired `HELD` seats are treated as logically available via PostgreSQL `now()` during holds, late payment confirmations, and reads. The worker only cleans up stale rows and notifies SSE listeners; stopping the worker never causes double-selling.
- **Transactional outbox + at-least-once consumer vs. 2PC**: Writing `outbox_messages` in the booking-confirmation transaction ensures confirmation emails are never lost if RabbitMQ is down. Publishers claim with `FOR UPDATE SKIP LOCKED` + lease and publish with `ConfirmChannel` outside the DB transaction; the consumer uses a `PROCESSING` lease before sending so a crash between send and marking `SENT` can produce a rare duplicate email.
- **Best-effort SSE with per-seat versioning + snapshot repair**: SSE subscribes to Redis before fetching the snapshot and compares `version` per `seatId` (not a global max version), preventing cross-seat suppression. Clients also refetch `GET /events/:eventId` every 15s to heal any dropped pub/sub messages.
- **Resilience during Redis outage**: `/events` falls back to Postgres, booking rate limiting fails open (Postgres still enforces correctness & hold limits), and auth rate limiting falls back to a per-instance in-memory limiter.

---

## Production Deployment

Target managed stack:

- **App (`Render`)**:
  - **Free tier**: Deploy one Docker web service from [render.yaml](./render.yaml) with `RUN_MODE=all` and `APP_BASE_URL=https://<your-service>.onrender.com`.
  - **Paid tier**: Deploy two services from the same Docker image—a Web Service with `RUN_MODE=api` and a Background Worker with `RUN_MODE=worker`.
- **PostgreSQL (`Neon`)**: Set `DATABASE_URL` to your Neon pooled/direct connection string and run `npx prisma migrate deploy` on deploy.
- **Redis (`Upstash`)**: Set `REDIS_URL` (`rediss://...`).
- **RabbitMQ (`CloudAMQP`)**: Set `RABBITMQ_URL` (`amqps://...`).
- **Email (`EMAIL_PROVIDER=http`, e.g., Resend)**: Render's free web services block outbound SMTP ports `25`, `465`, and `587`, so production uses HTTPS (`EMAIL_API_URL=https://api.resend.com/emails`, `EMAIL_API_KEY=...`) passing `Idempotency-Key`.

---

## Known Limitations

- **SSE best-effort delivery**: Redis Pub/Sub does not persist missed messages if a network blip occurs between snapshot and live streaming; the UI compensates by refetching the snapshot every 15 seconds.
- **At-least-once confirmation emails**: If the email consumer crashes after `EmailProvider.send()` succeeds but before `processed_messages` is updated to `SENT`, the expired `PROCESSING` lease will be reclaimed and the email re-sent once.
- **In-memory `FakePaymentProvider`**: Intended for local verification and failure testing; state inside `FakePaymentProvider` is per-process and non-persistent across restarts.
- **Per-instance auth fallback**: When Redis is unavailable, login/signup rate limits fall back to per-instance memory, which does not coordinate across multiple API replicas.
- **Manual terminal states**: Payments exhausting refund retries (`REFUND_FAILED`) and messages exhausting `MAX_JOB_ATTEMPTS` (`DEAD_LETTERED` in `booking.confirmations.dlq`) require manual inspection.
