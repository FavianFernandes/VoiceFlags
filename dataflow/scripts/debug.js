require('dotenv').config();

async function main() {
  const key = process.env.FLAGSMITH_ENVIRONMENT_KEY;
  const res = await fetch('https://edge.api.flagsmith.com/api/v1/identities/', {
    method: 'POST',
    headers: { 'X-Environment-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier: 'debug-user-001', traits: [] }),
  });
  const data = await res.json();
  const flag = data.flags?.find(f => f.feature?.name === 'button_copy_test');
  console.log('Raw flag from API:');
  console.log(JSON.stringify(flag, null, 2));
}
main().catch(console.error);
