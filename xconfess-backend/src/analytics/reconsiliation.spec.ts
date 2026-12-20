import { MetricPolicy, MetricSource, Reconciler } from './reconciliation';

const window = { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-02T00:00:00Z') };

const policy: MetricPolicy = {
  key: 'reactions_created',
  authoritative: 'product_records',
  maxEventExcess: 0.1,
  maxEventShortfall: 0.02,
};

function setup(overrides: Partial<MetricPolicy> = {}) {
  const state = { records: 100, events: 100, failRecords: false, failEvents: false };
  const source: MetricSource = {
    policy: { ...policy, ...overrides },
    countRecords: async () => {
      if (state.failRecords) throw new Error('secret confession text');
      return state.records;
    },
    countEvents: async () => {
      if (state.failEvents) throw new Error('token=abc123');
      return state.events;
    },
  };
  const reconciler = new Reconciler([source]);
  const run = async () => (await reconciler.run(window))[0];
  return { state, run };
}

describe('Reconciler', () => {
  it.each([
    [100, 100, 'match'],
    [100, 110, 'expected_divergence'],
    [100, 111, 'discrepancy'],
    [100, 98, 'expected_divergence'],
    [100, 97, 'discrepancy'],
    [0, 0, 'match'],
    [0, 1, 'discrepancy'],
  ])('records=%i events=%i -> %s', async (records, events, status) => {
    const { state, run } = setup();
    Object.assign(state, { records, events });
    expect((await run()).status).toBe(status);
  });

  it('reports recovery exactly once', async () => {
    const { state, run } = setup();
    state.events = 50;
    expect((await run()).status).toBe('discrepancy');
    state.events = 100;
    expect((await run()).recovered).toBe(true);
    expect((await run()).recovered).toBe(false);
  });

  it('keeps a discrepancy open through a source outage', async () => {
    const { state, run } = setup();
    state.events = 50;
    await run();
    state.failEvents = true;
    expect((await run()).reason).toBe('event_read_failed');
    state.failEvents = false;
    state.events = 100;
    expect((await run()).recovered).toBe(true);
  });

  it('never leaks error text into diagnostics', async () => {
    const { state, run } = setup();
    state.failRecords = true;
    const output = JSON.stringify(await run());
    expect(output).toContain('record_read_failed');
    expect(output).not.toMatch(/secret|confession text|token|abc123/);
  });

  it.each([-1, NaN, 1.5])('treats invalid count %p as unavailable', async (bad) => {
    const { state, run } = setup();
    state.records = bad;
    expect((await run()).status).toBe('unavailable');
  });

  it('skips windows that predate event tracking', async () => {
    const { run } = setup({ eventsSince: new Date('2027-01-01T00:00:00Z') });
    expect((await run()).reason).toBe('before_event_coverage');
  });
});
