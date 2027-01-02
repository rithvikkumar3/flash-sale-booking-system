import http from 'k6/http';
import { check } from 'k6';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import exec from 'k6/execution';

const fixture = new SharedArray('experiment-fixture', () => {
  return [JSON.parse(open('./generated-fixture.json'))];
})[0];

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const VUS = Number(__ENV.K6_VUS || 1000);

const successfulHolds = new Counter('successful_holds');
const businessConflicts = new Counter('business_conflicts');
const unexpectedErrors = new Counter('unexpected_errors');
const holdLatency = new Trend('hold_latency_ms', true);

export const options = {
  scenarios: {
    flash_sale_race: {
      executor: 'per-vu-iterations',
      vus: VUS,
      iterations: 1,
      maxDuration: '2m',
    },
  },
};

export default function () {
  const vuIndex = exec.vu.idInTest - 1;
  const token = fixture.tokens[vuIndex % fixture.tokens.length];
  const seatId = fixture.seatIds[vuIndex % fixture.seatIds.length];
  const idempotencyKey = `k6-hold-${vuIndex}-${exec.scenario.startTime}`;

  const res = http.post(`${BASE_URL}/events/${fixture.eventId}/holds`, JSON.stringify({ seatId }), {
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      'Idempotency-Key': idempotencyKey,
    },
    tags: { name: 'hold_seat' },
  });

  holdLatency.add(res.timings.duration);

  if (res.status === 201) {
    successfulHolds.add(1);
  } else if (res.status === 409) {
    businessConflicts.add(1);
  } else {
    unexpectedErrors.add(1);
  }

  check(res, {
    'status is 201 or 409': (r) => r.status === 201 || r.status === 409,
  });
}

export function handleSummary(data) {
  const totalReqs = data.metrics.http_reqs?.values?.count ?? 0;
  const rps = data.metrics.http_reqs?.values?.rate ?? 0;
  const p95 = data.metrics.hold_latency_ms?.values?.['p(95)'] ?? 0;
  const holds = data.metrics.successful_holds?.values?.count ?? 0;
  const conflicts = data.metrics.business_conflicts?.values?.count ?? 0;
  const unexpected = data.metrics.unexpected_errors?.values?.count ?? 0;
  const errorRate = totalReqs > 0 ? (unexpected / totalReqs) * 100 : 0;

  const summary = {
    totalRequests: totalReqs,
    successfulHolds: holds,
    businessConflicts: conflicts,
    unexpectedErrors: unexpected,
    errorRatePercent: Number(errorRate.toFixed(2)),
    throughputRps: Number(rps.toFixed(2)),
    p95LatencyMs: Number(p95.toFixed(2)),
  };

  return {
    stdout: `\n=== k6 Hold Race Summary ===\n${JSON.stringify(summary, null, 2)}\n`,
  };
}
