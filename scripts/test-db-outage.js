import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import WebSocket from 'ws';

const getPort = () => new Promise((resolve, reject) => { const s=createServer(); s.once('error',reject); s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close((e)=>e?reject(e):resolve(p));}); });
const port = await getPort();
const env = { ...process.env, PORT: String(port), DATABASE_URL: 'postgresql://unavailable:unavailable@krikbuzz-db-outage.invalid:5432/krikbuzz?sslmode=require', JWT_SECRET: randomBytes(48).toString('base64url') };
const child = spawn(process.execPath, ['server/index.js'], { cwd: process.cwd(), env, stdio: ['ignore','ignore','ignore'] });
let stopping = false;
try {
  let healthy = false;
  for (let i=0;i<30;i+=1) {
    if (child.exitCode !== null) throw new Error('Server exited during simulated database outage.');
    try { const r=await fetch(`http://127.0.0.1:${port}/api/health`,{signal:AbortSignal.timeout(1000)}); if(r.status===200&&(await r.json()).status==='ok'){healthy=true;break;} } catch {}
    await new Promise((resolve)=>setTimeout(resolve,200));
  }
  assert.equal(healthy,true,'liveness stays available without PostgreSQL');
  const readiness=await fetch(`http://127.0.0.1:${port}/api/ready`,{signal:AbortSignal.timeout(7000)});
  assert.equal(readiness.status,503);
  assert.deepEqual(await readiness.json(),{status:'unavailable'});
  assert.equal(child.exitCode,null,'server remains alive after the database probe fails');
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=0`);
  let ballEvents=0; socket.on('error',()=>{}); socket.on('message',(raw)=>{try{if(JSON.parse(raw.toString()).type==='ball')ballEvents+=1;}catch{}});
  await new Promise((resolve)=>setTimeout(resolve,3_000));
  socket.close();
  assert.equal(ballEvents,0,'outage does not broadcast unpersisted deliveries');
  console.log('PASS: liveness stays HTTP 200 while unavailable PostgreSQL makes readiness HTTP 503.');
  console.log('PASS: the server process remains alive during the simulated outage.');
  console.log('PASS: no delivery event is broadcast while persistence is unavailable.');
} finally {
  if(child.exitCode===null){stopping=true;child.kill('SIGTERM');await Promise.race([once(child,'exit'),new Promise((resolve)=>setTimeout(resolve,7000))]);if(child.exitCode===null)child.kill('SIGKILL');}
}
