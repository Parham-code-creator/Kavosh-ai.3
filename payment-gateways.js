'use strict';

// Merchant credentials are read only from the server environment. Never return their values.
const PROVIDERS = [
  { id: 'sep', name: 'سپ', credential: 'SEP_TERMINAL_ID' },
  { id: 'zarinpal', name: 'زرین‌پال', credential: 'ZARINPAL_MERCHANT_ID' },
  { id: 'zibal', name: 'زیبال', credential: 'ZIBAL_MERCHANT' },
  { id: 'parsian', name: 'پارسیان', credential: 'PARSIAN_PIN' }
];

function rotationEnabled() {
  return String(process.env.PAYMENT_GATEWAY_ROTATION_ENABLED || 'true').toLowerCase() === 'true';
}
function configuredProviders() {
  const configured = new Map(PROVIDERS.map(provider => [provider.id, Boolean(String(process.env[provider.credential] || '').trim())]));
  const requested = String(process.env.PAYMENT_GATEWAY_ORDER || 'sep,zarinpal,zibal,parsian')
    .split(',').map(value => value.trim().toLowerCase()).filter(Boolean);
  const order = [...new Set(requested)].filter(id => PROVIDERS.some(provider => provider.id === id));
  for (const provider of PROVIDERS) if (!order.includes(provider.id)) order.push(provider.id);
  return order.map(id => {
    const provider = PROVIDERS.find(item => item.id === id);
    return { id: provider.id, name: provider.name, configured: configured.get(id), credentialName: provider.credential };
  });
}
async function getStatus(pool, dbReady) {
  const gateways = configuredProviders();
  let cursor = 0;
  if (pool && dbReady) {
    const result = await pool.query("SELECT last_index FROM kavosh_payment_gateway_rotation WHERE rotation_key='subscription' LIMIT 1");
    if (result.rowCount) cursor = Number(result.rows[0].last_index) || 0;
  }
  return gateways.map((gateway, index) => ({
    id: gateway.id, name: gateway.name, configured: gateway.configured,
    state: gateway.configured ? 'credentials_present_adapter_pending' : 'needs_credentials',
    nextInRotation: rotationEnabled() && index === ((cursor + 1) % gateways.length)
  }));
}

// Atomic round-robin cursor. Call only when an actual provider adapter is ready to create
// a payment session; never advance/fail over after a redirect has been issued.
async function reserveNextConfigured(pool) {
  if (!pool) throw new Error('Payment rotation requires PostgreSQL');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(734921007)");
    const providers = configuredProviders().filter(provider => provider.configured);
    if (!providers.length) { await client.query('ROLLBACK'); return null; }
    const current = await client.query("SELECT last_index FROM kavosh_payment_gateway_rotation WHERE rotation_key='subscription' FOR UPDATE");
    const last = current.rowCount ? Number(current.rows[0].last_index) || -1 : -1;
    const next = (last + 1) % providers.length;
    await client.query(
      "INSERT INTO kavosh_payment_gateway_rotation(rotation_key,last_index,updated_at) VALUES('subscription',$1,NOW()) ON CONFLICT(rotation_key) DO UPDATE SET last_index=EXCLUDED.last_index,updated_at=NOW()",
      [next]
    );
    await client.query('COMMIT');
    return providers[next];
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally { client.release(); }
}

module.exports = { rotationEnabled, getStatus, reserveNextConfigured };
