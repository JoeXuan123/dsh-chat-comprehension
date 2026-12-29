import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { createWorldSwitch } from '../src/worldSwitch.ts';
import { createArchiveSelection } from '../src/archiveSelection.ts';
import { createArchiveStore } from '../src/store.ts';
import { createHistory } from '../src/history.ts';
import { record } from './fixtures.ts';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage, type GenerateOptions } from '@deepseek-ai/dsh-llm';
import { hostFixture, textResponse } from './hostFixture.ts';
import { createWorldRuntime, qqMirrorFileFor } from '../src/runtime.ts';
import { qqGroupOf, qqPeerOf, qqScopeCurrents, isQqCurrent } from '../src/qqScope.ts';

test('saving archive scope requires restart and preserves the active scope until then', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-scope-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = createWorldSwitch(dir, 'home');
  assert.equal(settings.archiveScope(), 'home');
  settings.setArchiveScope('workspace');
  assert.equal(settings.archiveScope(), 'home');
  assert.equal(settings.selectedArchiveScope(), 'workspace');
  assert.equal(settings.restartRequired(), true);
  const restarted = createWorldSwitch(dir, 'home');
  assert.equal(restarted.archiveScope(), 'workspace');
  assert.equal(restarted.restartRequired(), false);
  settings.setArchiveScope('home');
  assert.equal(settings.restartRequired(), false);
});

test('workspace scope uses the workspace owning home, includes groups and ignores presets', () => {
  const ctx = new Context();
  ctx.provide('workspaceRegistry', { list: () => [
    { path: 'room', sessionIds: ['home', 'family', 'another-preset'] },
    { path: 'other', sessionIds: ['unrelated'] },
  ] });
  const includes = createArchiveSelection(ctx, 'workspace', id => id === 'home', 'room');
  for (const id of ['home', 'family', 'another-preset']) assert.equal(includes(id), true);
  assert.equal(includes('unrelated'), false);
  const onlyHome = createArchiveSelection(ctx, 'home', id => id === 'home', 'room');
  assert.equal(onlyHome('home'), true); assert.equal(onlyHome('family'), false);
});

test('narrowing memory filters old broader archive records without deleting them', async t => {
  const root = mkdtempSync(join(tmpdir(), 'dw-history-scope-'));
  const store = createArchiveStore({ root, worldId: 'fish', agentPreset: 'test', timeZone: 'UTC' });
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  await store.commitRecords([
    record('home', { sourceSessionId: 'home', turnId: 'home:1', occurredAt: '2026-10-25T01:00:00Z' }),
    record('group', { sourceSessionId: 'family', turnId: 'family:1', occurredAt: '2026-10-26T01:00:00Z' }),
  ]);
  const turns = await createHistory(store).loadRecentTurns('fish', 200, id => id === 'home');
  assert.deepEqual(turns.map(turn => turn.turnId), ['home:1']);
  assert.equal(store.stats().records, 2);
});

test('restart discovers cold workspace sessions and replaces an older broad memory block', async t => {
  const requests: GenerateOptions[] = [];
  const { ctx, root, cleanup } = await hostFixture(t, request => { requests.push(request); return textResponse('ok'); });
  const config = { worldId: 'fish', agentPreset: 'companion', timeZone: 'UTC', archiveScope: 'workspace' as const };
  const store = createArchiveStore({ ...config, root }); cleanup.push(() => store.close());
  const included = new Set(['home', 'family', 'different']);
  const agents = [];
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
  for (const id of ['home', 'family', 'different', 'foreign']) {
    const { agent } = await ctx.agents.create({ sessionId: SessionId(id), meta: { agentPreset: id === 'different' ? 'other' : 'companion' }, agentOptions: { provider: 'test', model: 'test' } });
    agent.followup(user(id + '-original')); await agent.whenIdle(); await ctx.sessions.flush(agent.session); agents.push(agent);
  }
  const source = { prompt: { names: { companion: '鱼', partner: '我' } }, isHome: (id: string) => id === 'home', archiveSession: (id: string) => included.has(id) };
  const broad = createWorldRuntime(ctx, config, store, source); await broad.start();
  const archived = (await store.readPage({ worldId: 'fish', limit: 100 })).records.map(row => row.content);
  for (const text of ['home-original', 'family-original', 'different-original']) assert.ok(archived.includes(text), text);
  assert.ok(!archived.includes('foreign-original'));
  const home = agents[0]; home.followup(user('first home request')); await home.whenIdle(); await broad.flush();
  assert.match(JSON.stringify(requests.at(-1)?.messages.filter(message => message.source?.kind === 'dsh-world-history')), /family-original/);
  await broad.stop();
  const narrow = createWorldRuntime(ctx, { ...config, archiveScope: 'home' }, store, { ...source, archiveSession: source.isHome });
  cleanup.push(() => narrow.stop()); await narrow.start();
  home.followup(user('after restart')); await home.whenIdle();
  await narrow.flush();
  const blocks = requests.at(-1)!.messages.filter(message => message.source?.kind === 'dsh-world-history');
  assert.ok(blocks.length <= 1);
  assert.doesNotMatch(JSON.stringify(blocks), /family-original|different-original|foreign-original/);
  assert.ok((await store.readPage({ worldId: 'fish', limit: 100 })).records.some(row => row.content === 'family-original'), 'old archive retained');
});

test('qqScope v2 isolates per-peer groups and qqMirrorFileFor isolates DM friends from each other', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dw-qq-mirror-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'qq-memory.json');
  writeFileSync(file, JSON.stringify({
    version: 2,
    peers: {
      'qqbot:app1:c2c:FRIEND_AAA11111': { current: 's-dm-a', sessions: ['s-dm-a', 's-dm-a-old'] },
      'qqbot:app1:c2c:FRIEND_BBB22222': { current: 's-dm-b', sessions: ['s-dm-b'] },
      'qqbot:app1:group:1234567890': { current: 's-grp', sessions: ['s-grp'] },
    },
  }), 'utf8');
  assert.equal(isQqCurrent('s-dm-a', file), true);
  assert.equal(isQqCurrent('s-dm-b', file), true);
  assert.equal(isQqCurrent('s-dm-a-old', file), false);
  assert.deepEqual([...qqScopeCurrents(file)].sort(), ['s-dm-a', 's-dm-b', 's-grp']);
  assert.deepEqual([...qqGroupOf('s-dm-a', file)].sort(), ['s-dm-a', 's-dm-a-old']);
  assert.deepEqual([...qqGroupOf('s-dm-b', file)], ['s-dm-b']);
  const base = join(dir, 'qq-memory.md');
  const dmA = qqMirrorFileFor(base, qqPeerOf('s-dm-a', file));
  const dmB = qqMirrorFileFor(base, qqPeerOf('s-dm-b', file));
  const grp = qqMirrorFileFor(base, qqPeerOf('s-grp', file));
  assert.notEqual(dmA, dmB, 'distinct DM friends must not share one qq-memory.md');
  assert.ok(dmA.endsWith('qq-memory-c2c-AAA11111.md'));
  assert.ok(dmB.endsWith('qq-memory-c2c-BBB22222.md'));
  assert.ok(grp.endsWith('qq-memory-group-34567890.md'));
  assert.equal(qqMirrorFileFor(base, 'legacy'), base);
  assert.equal(qqMirrorFileFor(base, ''), base);
});

test('workspace scope resolves DSH 0.4.0+ workspaces via defaultEnvironmentId and environments.mainDirectory', () => {
  const ctx = new Context();
  ctx.provide('workspaceRegistry', {
    environments: {
      mainDirectory: (id: string) => (id === 'env-room' ? 'room' : 'other'),
    },
    list: () => [
      { defaultEnvironmentId: 'env-room', sessionIds: ['member-a', 'member-b'] },
      { defaultEnvironmentId: 'env-other', sessionIds: ['unrelated'] },
    ],
  });
  const includes = createArchiveSelection(ctx, 'workspace', () => false, 'room');
  assert.equal(includes('member-a'), true);
  assert.equal(includes('member-b'), true);
  assert.equal(includes('unrelated'), false);
});

test('QQ scope skips recall memory injection when session runs under blank preset', async t => {
  const requests: { sessionId?: string; messages: GenerateOptions['messages'] }[] = [];
  const { ctx, root, cleanup } = await hostFixture(t, request => {
    requests.push({ sessionId: request.sessionId, messages: request.messages });
    return textResponse('ok');
  });
  const qqSessionsFile = join(root, 'qq-memory.json');
  writeFileSync(qqSessionsFile, JSON.stringify({
    version: 2,
    peers: {
      'qqbot:app1:c2c:U1': { current: 'qq-blank', sessions: ['qq-blank', 'qq-past'] },
      'qqbot:app1:c2c:U2': { current: 'qq-chat', sessions: ['qq-chat', 'qq-past-2'] },
    },
  }), 'utf8');
  const config = { worldId: 'fish', agentPreset: 'standard', timeZone: 'UTC', scope: 'qq' as const, qqSessionsFile };
  const store = createArchiveStore({ ...config, root }); cleanup.push(() => store.close());
  await store.commitRecords([
    record('past-1', { sourceSessionId: 'qq-past', turnId: 'qq-past:1', occurredAt: '2026-10-25T01:00:00Z', content: 'SECRET_BLANK_MEMORY' }),
    record('past-2', { sourceSessionId: 'qq-past-2', turnId: 'qq-past-2:1', occurredAt: '2026-10-25T01:00:00Z', content: 'CHAT_RECALL_MEMORY' }),
  ]);
  const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const blankHandle = await ctx.agents.create({ sessionId: SessionId('qq-blank'), meta: { agentPreset: 'blank' }, agentOptions: { provider: 'test', model: 'test' } });
  const chatHandle = await ctx.agents.create({ sessionId: SessionId('qq-chat'), meta: { agentPreset: 'chat' }, agentOptions: { provider: 'test', model: 'test' } });
  const runtime = createWorldRuntime(ctx, config, store, {
    prompt: { names: { companion: '鱼', partner: '我' } },
    isHome: () => false,
    archiveSession: (id: string) => ['qq-blank', 'qq-past', 'qq-chat', 'qq-past-2'].includes(id),
  });
  cleanup.push(() => runtime.stop());
  await runtime.start();
  blankHandle.agent.followup(user('hello in blank')); await blankHandle.agent.whenIdle();
  chatHandle.agent.followup(user('hello in chat')); await chatHandle.agent.whenIdle();
  const blankReq = requests.find(r => r.sessionId === 'qq-blank');
  const chatReq = requests.find(r => r.sessionId === 'qq-chat');
  assert.ok(blankReq, 'blank request recorded');
  assert.ok(chatReq, 'chat request recorded');
  assert.equal(blankReq.messages.some(m => m.source?.kind === 'dsh-world-history'), false, 'blank preset must not receive recall memory');
  assert.equal(chatReq.messages.some(m => m.source?.kind === 'dsh-world-history'), true, 'chat preset should still receive recall memory');
});

