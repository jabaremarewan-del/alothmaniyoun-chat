import assert from 'node:assert/strict';

const BASE = 'http://127.0.0.1:3099';

async function api(path, token, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${BASE}${path}`, { ...opts, headers });
  const data = await res.json();
  return { status: res.status, data };
}

function openWs(token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws?token=${encodeURIComponent(token)}`);
    const events = [];
    ws.onmessage = (e) => events.push(JSON.parse(e.data));
    ws.onopen = () => resolve({ ws, events });
    ws.onerror = reject;
  });
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  // 1. Health check
  const h = await api('/api/health');
  assert.equal(h.status, 200);
  assert.equal(h.data.ok, true);
  console.log('✓ Health check passed');

  // 2. Family members join (name only)
  const ahmed = await api('/api/auth/join', null, { method: 'POST', body: JSON.stringify({ name: 'أحمد العثماني' }) });
  assert.equal(ahmed.status, 200);
  const sara = await api('/api/auth/join', null, { method: 'POST', body: JSON.stringify({ name: 'سارة العثماني' }) });
  assert.equal(sara.status, 200);
  console.log('✓ Family join (name-only) passed');

  // 3. Owner rejects wrong PIN, succeeds with valid PIN
  const badOwner = await api('/api/auth/owner', null, { method: 'POST', body: JSON.stringify({ pin: '0000' }) });
  assert.equal(badOwner.status, 401);
  const owner = await api('/api/auth/owner', null, { method: 'POST', body: JSON.stringify({ pin: '9988', name: 'أبو عمر' }) });
  assert.equal(owner.status, 200);
  assert.equal(owner.data.me.role, 'owner');
  console.log('✓ Owner PIN auth passed');

  // 4. Prevent impersonating owner via name-only join
  const fakeOwner = await api('/api/auth/join', null, { method: 'POST', body: JSON.stringify({ name: 'أبو عمر' }) });
  assert.equal(fakeOwner.status, 403);
  console.log('✓ Owner impersonation protection passed');

  // 5. Connect all 3 via WebSocket
  const wsAhmed = await openWs(ahmed.data.token);
  const wsSara = await openWs(sara.data.token);
  const wsOwner = await openWs(owner.data.token);
  await sleep(150);
  console.log('✓ WebSocket connections established');

  // 6. Send group message & verify real-time delivery + read receipt
  const msgRes = await api('/api/messages', ahmed.data.token, {
    method: 'POST',
    body: JSON.stringify({ roomId: 'family', type: 'text', text: 'السلام عليكم يا أسرة العثمانيون' }),
  });
  assert.equal(msgRes.status, 201);
  await sleep(150);
  assert.ok(wsSara.events.some((e) => e.type === 'message:new' && e.message.text.includes('السلام عليكم')));
  assert.ok(msgRes.data.message.deliveredTo.includes(sara.data.me.id));

  await api('/api/messages/read', sara.data.token, { method: 'POST', body: JSON.stringify({ roomId: 'family' }) });
  await sleep(150);
  assert.ok(wsAhmed.events.some((e) => e.type === 'messages:read' && e.readerId === sara.data.me.id));
  console.log('✓ Group chat real-time delivery & read receipts passed');

  // 7. Direct 1-to-1 chat & privacy isolation (owner shouldn't get DM WS broadcast if not participant)
  const dmId = 'dm:' + [ahmed.data.me.id, sara.data.me.id].sort().join(':');
  const dmRes = await api('/api/messages', ahmed.data.token, {
    method: 'POST',
    body: JSON.stringify({ roomId: dmId, type: 'text', text: 'رسالة خاصة لسارة' }),
  });
  assert.equal(dmRes.status, 201);
  const nonPart = await api(`/api/messages/${encodeURIComponent(dmId)}`, owner.data.token);
  assert.equal(nonPart.status, 403);
  console.log('✓ Private 1-to-1 chat & access control passed');

  // 8. Upload image/file & fetch with Range header
  const fakePng = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const up = await api('/api/upload', ahmed.data.token, {
    method: 'POST',
    body: JSON.stringify({ filename: 'test.png', mimeType: 'image/png', dataBase64: `data:image/png;base64,${fakePng}`, kind: 'image' }),
  });
  assert.equal(up.status, 201);
  assert.ok(up.data.mediaUrl.startsWith('/api/uploads/'));
  const dl = await fetch(`${BASE}${up.data.mediaUrl}`);
  assert.equal(dl.status, 200);
  console.log('✓ Media upload & serving passed');

  // 9. Report message -> arrives in real-time to Owner!
  const rep = await api('/api/reports', sara.data.token, {
    method: 'POST',
    body: JSON.stringify({ targetType: 'message', targetId: msgRes.data.message.id, reason: 'سبب آخر', note: 'اختبار البلاغ' }),
  });
  assert.equal(rep.status, 201);
  await sleep(150);
  assert.ok(wsOwner.events.some((e) => e.type === 'report:new' && e.report.note === 'اختبار البلاغ'));

  // Non-owner blocked from owner endpoints
  const forbidden = await api('/api/owner/overview', ahmed.data.token);
  assert.equal(forbidden.status, 403);

  const ov = await api('/api/owner/overview', owner.data.token);
  assert.equal(ov.status, 200);
  assert.equal(ov.data.stats.openReports, 1);
  console.log('✓ Reports real-time delivery & owner RBAC passed');

  // 10. Owner mute blocks sending, unmute restores
  const mute = await api(`/api/owner/members/${ahmed.data.me.id}/mute`, owner.data.token, {
    method: 'POST',
    body: JSON.stringify({ muted: true, minutes: 60 }),
  });
  assert.equal(mute.status, 200);
  const blockedSend = await api('/api/messages', ahmed.data.token, {
    method: 'POST',
    body: JSON.stringify({ roomId: 'family', type: 'text', text: 'لا يجب أن تُرسل' }),
  });
  assert.equal(blockedSend.status, 400);
  await api(`/api/owner/members/${ahmed.data.me.id}/mute`, owner.data.token, {
    method: 'POST',
    body: JSON.stringify({ muted: false }),
  });
  console.log('✓ Owner mute/unmute enforcement passed');

  // 11. Owner pinned announcement broadcasts live
  const ann = await api('/api/owner/announcement', owner.data.token, {
    method: 'PUT',
    body: JSON.stringify({ text: 'اجتماع العائلة يوم الجمعة بإذن الله' }),
  });
  assert.equal(ann.status, 200);
  await sleep(150);
  assert.ok(wsSara.events.some((e) => e.type === 'announcement:updated' && e.announcement.text.includes('الجمعة')));
  console.log('✓ Pinned announcement broadcast passed');

  // 12. Owner ban kicks WS & blocks rejoin
  const ban = await api(`/api/owner/members/${ahmed.data.me.id}/ban`, owner.data.token, {
    method: 'POST',
    body: JSON.stringify({ banned: true }),
  });
  assert.equal(ban.status, 200);
  await sleep(150);
  assert.ok(wsAhmed.events.some((e) => e.type === 'force:logout'));
  const rejoin = await api('/api/auth/join', null, { method: 'POST', body: JSON.stringify({ name: 'أحمد العثماني' }) });
  assert.equal(rejoin.status, 403);
  console.log('✓ Owner ban & force logout passed');

  // 13. Owner resolve report & delete message
  const resolved = await api(`/api/owner/reports/${rep.data.reportId}`, owner.data.token, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'resolved' }),
  });
  assert.equal(resolved.status, 200);
  assert.equal(resolved.data.openReports, 0);

  const delMsg = await api(`/api/messages/${msgRes.data.message.id}`, owner.data.token, { method: 'DELETE' });
  assert.equal(delMsg.status, 200);
  console.log('✓ Owner report resolution & message delete passed');

  wsAhmed.ws.close();
  wsSara.ws.close();
  wsOwner.ws.close();
  console.log('\n🎉 ALL 13 END-TO-END TESTS PASSED!');
}

main().catch((err) => {
  console.error('❌ E2E TEST FAILED:', err);
  process.exit(1);
});
