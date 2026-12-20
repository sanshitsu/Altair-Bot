import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.js';
import { D2DReportStore } from '../src/services/d2dReports.js';
import {
  DEFAULT_PLANE_PROJECT_ID,
  DEFAULT_PLANE_WORKSPACE,
  executePlaneTasksTool,
  fetchPlaneMultimediaTasks,
  syncPlaneTasksToD2D,
} from '../src/services/plane.js';
import { validatePlaneMembers } from '../src/services/planeMembers.js';
import { PlaneTaskCache } from '../src/services/planeTaskCache.js';
import { planeCommand } from '../src/commands/plane.js';

const ALICE_ID = '100000000000000001';
const BOB_ID = '100000000000000002';
const ALICE_PLANE_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const BOB_PLANE_ID = 'aaaaaaaa-0000-4000-8000-000000000002';
const TEST_PROJECT_ID = '00000000-0000-4000-8000-000000000000';
const membersConfig = validatePlaneMembers({
  allowed_project_ids: [TEST_PROJECT_ID],
  members: {
    [ALICE_ID]: { name: 'Alice', role: 'lead', plane_user_id: ALICE_PLANE_ID },
    [BOB_ID]: { name: 'Bob', role: 'member', plane_user_id: BOB_PLANE_ID },
  },
});

function createFakePlaneFetch() {
  const okJson = (data) => ({
    ok: true,
    status: 200,
    async json() { return data; },
    async text() { return JSON.stringify(data); },
  });

  return async (url) => {
    if (url.endsWith('/states/')) {
      return okJson({
        results: [
          { id: 'st-prog', name: 'In Progress', group: 'started' },
          { id: 'st-blk', name: 'Blocked', group: 'started' },
          { id: 'st-done', name: 'Done', group: 'completed' },
          { id: 'st-cancel', name: 'Cancelled', group: 'cancelled' },
        ],
      });
    }
    if (url.endsWith('/labels/')) {
      return okJson({
        results: [
          { id: 'lb-offset', name: 'Offset' },
          { id: 'lb-extra', name: 'Extra' },
        ],
      });
    }
    if (url.includes('/work-items/')) {
      return okJson({
        results: [
          {
            id: '1111-aaaa',
            name: 'Banner Winter',
            state: 'st-prog',
            labels: ['lb-extra'],
            project: TEST_PROJECT_ID,
            assignees: [BOB_PLANE_ID],
            target_date: '2026-12-19',
          },
          {
            id: '2222-bbbb',
            name: 'Revisi Logo',
            state: 'st-blk',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [BOB_PLANE_ID],
            target_date: '2026-12-21',
          },
          {
            id: '3333-cccc',
            name: 'Cetak Brosur',
            state: 'st-prog',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [ALICE_PLANE_ID],
            target_date: '2026-12-18',
          },
          {
            id: '4444-dddd',
            name: 'Old Done Issue',
            state: 'st-done',
            labels: ['lb-offset'],
            project: TEST_PROJECT_ID,
            assignees: [BOB_PLANE_ID],
            completed_at: '2026-12-10T10:00:00Z',
          },
        ],
        next_page_results: false,
      });
    }
    return { ok: false, status: 404, async text() { return 'not found'; } };
  };
}

test('config - memuat default Plane workspace demo & projectId serta PLANE_API_KEY', () => {
  const cfg = loadConfig({
    validate: false,
    env: {
      PLANE_API_KEY: 'plane_api_secret_123',
    },
  });
  assert.equal(cfg.planeApiKey, 'plane_api_secret_123');
  assert.equal(cfg.planeWorkspaceSlug, DEFAULT_PLANE_WORKSPACE);
  assert.equal(cfg.planeProjectId, DEFAULT_PLANE_PROJECT_ID);
});

test('plane service - membaca & menyinkronkan task member Multimedia ke D2DReportStore', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-plane-d2d-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const store = new D2DReportStore({
    filePath: path.join(dir, 'd2d-reports.json'),
    now: () => new Date('2026-12-18T08:00:00Z'),
  });
  const cache = new PlaneTaskCache({ filePath: path.join(dir, 'plane-tasks.json') });
  const fakeFetch = createFakePlaneFetch();

  const planeOpts = {
    apiKey: 'plane_api_test',
    workspaceSlug: 'demo-workspace',
    projectId: '00000000-0000-4000-8000-000000000000',
    fetchImpl: fakeFetch,
    membersConfig,
  };

  const fetched = await fetchPlaneMultimediaTasks({
    requesterId: ALICE_ID,
    team: true,
    today: '2026-12-18',
    ...planeOpts,
  });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.totalTasks, 3);
  const bob = fetched.members.find((m) => m.name === 'Bob');
  assert.equal(bob.tasks.length, 2);
  assert.deepEqual(bob.tasks.map((item) => item.status), ['On Progress', 'Blocker']);

  // Sinkronisasi pertama -> tambah 3 task ke D2D store
  const sync1 = await syncPlaneTasksToD2D({
    requesterId: ALICE_ID,
    team: true,
    cache,
    guildId: 'g1',
    dateKey: '2026-12-18',
    store,
    ...planeOpts,
  });
  assert.equal(sync1.ok, true);
  assert.equal(sync1.addedCount, 3);
  assert.equal(sync1.updatedCount, 0);

  // Sinkronisasi ulang -> idempotent (0 baru, 0 duplikat)
  const sync2 = await syncPlaneTasksToD2D({
    requesterId: ALICE_ID,
    team: true,
    cache,
    guildId: 'g1',
    dateKey: '2026-12-18',
    store,
    ...planeOpts,
  });
  assert.equal(sync2.addedCount, 0);
  assert.equal(sync2.updatedCount, 0);

  // AI tool executePlaneTasksTool
  const toolRes = await executePlaneTasksTool(
    { member: 'Bob' },
    { requesterId: ALICE_ID, plane: { ...planeOpts, today: '2026-12-18' } }
  );
  assert.equal(toolRes.ok, true);
  assert.match(toolRes.summary, /Banner Winter/);
  assert.match(toolRes.summary, /Revisi Logo/);
});

test('/plane slash command - menampilkan embed task Plane Multimedia', async () => {
  const replies = [];
  const fakeInteraction = {
    guildId: 'g1',
    user: { id: BOB_ID },
    options: {
      getString: (name) => (name === 'member' ? 'Bob' : null),
      getBoolean: () => false,
    },
    async deferReply() {},
    async editReply(payload) { replies.push(payload); },
  };

  await planeCommand.execute(fakeInteraction, {
    now: () => new Date('2026-12-18T08:00:00Z'),
    plane: {
      apiKey: 'plane_api_test',
      workspaceSlug: 'demo-workspace',
      projectId: '00000000-0000-4000-8000-000000000000',
      fetchImpl: createFakePlaneFetch(),
      membersConfig,
    },
  });

  assert.equal(replies.length, 1);
  assert.equal(replies[0].embeds.length, 1);
  const embedJson = replies[0].embeds[0].toJSON();
  assert.match(embedJson.title, /Bob/);
  assert.match(embedJson.fields[0].value, /Banner Winter/);
  assert.match(embedJson.fields[0].value, /Revisi Logo/);
});
