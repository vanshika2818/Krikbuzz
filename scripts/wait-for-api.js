import 'dotenv/config';

const baseUrl = (process.env.VITE_API_URL || process.env.VITE_API_PROXY_TARGET || 'http://127.0.0.1:4000').replace(/\/$/, '');
const deadline = Date.now() + 60_000;
let lastFailure = 'no response';
while (Date.now() < deadline) {
  try {
    const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(2_000) });
    if (response.ok && (await response.json()).status === 'ok') process.exit(0);
    lastFailure = `health returned HTTP ${response.status}`;
  } catch (error) {
    lastFailure = error.name === 'TimeoutError' ? 'health request timed out' : 'backend is not ready';
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
}
console.error(`API did not become ready within 60 seconds (${lastFailure}). Check DATABASE_URL and migrations.`);
process.exit(1);
