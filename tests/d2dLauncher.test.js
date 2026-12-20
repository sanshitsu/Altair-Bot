import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { D2DReportStore } from '../src/services/d2dReports.js';
import { handleD2DLauncherRequest } from '../src/services/d2dLauncher.js';

function createHarness(t, currentTime = '2026-12-04T04:00:00.000Z') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'altair-d2d-launcher-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const now = () => new Date(currentTime);
  const store = new D2DReportStore({
    filePath: path.join(directory, 'd2d-reports.json'),
    timeZone: 'Asia/Jakarta',
    now,
    loggerInstance: { warn() {} },
  });
  const sent = [];
  const client = {
    channels: {
      async fetch(channelId) {
        return {
          id: channelId,
          isTextBased: () => true,
          async send(payload) {
            sent.push(payload);
            return { id: 'message-1' };
          },
        };
      },
    },
  };
  const options = {
    store,
    now,
    timeZone: 'Asia/Jakarta',
    guildId: '123456789012345678',
    channelId: '876543210987654321',
  };
  return { client, options, sent };
}

test('Launcher D2D returns a personal report and read-only team summary', async (t) => {
  const { client, options } = createHarness(t);
  const result = await handleD2DLauncherRequest(client, {
    command: 'd2d:get',
    memberId: '100000000000000001',
    date: 'today',
  }, options);

  assert.equal(result.ok, true);
  assert.equal(result.member.name, 'Alice');
  assert.equal(result.report.name, 'Alice');
  assert.equal(result.teamReports.length, 5);
  assert.equal(result.canEdit, true);
  assert.equal(result.canSubmit, true);
});

test('Launcher D2D task actions update the selected member report only', async (t) => {
  const { client, options } = createHarness(t);
  const memberId = '100000000000000001';
  const added = await handleD2DLauncherRequest(client, {
    command: 'd2d:add',
    memberId,
    category: 'today',
    mainTask: 'Offset',
    tasks: 'Design banner\nReview draft',
  }, options);
  assert.equal(added.report.tasks.length, 2);

  const marked = await handleD2DLauncherRequest(client, {
    command: 'd2d:mark',
    memberId,
    groupIndex: 0,
    taskIndex: 0,
  }, options);
  assert.equal(marked.report.tasks.find((item) => item.title === 'Design banner').status, 'Done');
  assert.equal(marked.report.done[0].tasks[0].text, 'Design banner');

  // Structured V2 task actions (add-task, update-task, remove-task)
  const structuredAdd = await handleD2DLauncherRequest(client, {
    command: 'd2d:add-task',
    memberId,
    task: {
      title: 'Cek warna CMYK',
      category: 'Single Print',
      status: 'On Progress',
      deadline: '2026-12-05',
      notes: 'Tunggu sample',
    },
  }, options);
  const createdTask = structuredAdd.report.tasks.find((item) => item.title === 'Cek warna CMYK');
  assert.ok(createdTask);
  assert.equal(createdTask.deadline, '2026-12-05');

  const updated = await handleD2DLauncherRequest(client, {
    command: 'd2d:update-task',
    memberId,
    taskId: createdTask.task_id,
    patch: { status: 'Blocker', notes: 'Tinta habis' },
  }, options);
  const updatedTask = updated.report.tasks.find((item) => item.task_id === createdTask.task_id);
  assert.equal(updatedTask.status, 'Blocker');
  assert.equal(updatedTask.notes, 'Tinta habis');

  const removed = await handleD2DLauncherRequest(client, {
    command: 'd2d:remove-task',
    memberId,
    taskId: createdTask.task_id,
  }, options);
  assert.equal(removed.report.tasks.some((item) => item.task_id === createdTask.task_id), false);

  const otherMember = await handleD2DLauncherRequest(client, {
    command: 'd2d:get',
    memberId: '100000000000000002',
    date: 'today',
  }, options);
  assert.deepEqual(otherMember.report.tasks, []);
});

test('Launcher D2D submission publishes a mention-safe embed and locks duplicate submit', async (t) => {
  const { client, options, sent } = createHarness(t);
  const request = {
    command: 'd2d:submit',
    memberId: '100000000000000001',
    date: 'today',
  };

  const submitted = await handleD2DLauncherRequest(client, request, options);
  assert.equal(submitted.report.submitted, true);
  assert.deepEqual(sent[0].allowedMentions, { parse: [] });
  await assert.rejects(handleD2DLauncherRequest(client, request, options), /sudah dikirim/);
});

test('Launcher D2D rejects unknown members, invalid task categories, and late historical edits', async (t) => {
  const { client, options } = createHarness(t, '2026-12-04T02:30:00.000Z');
  await assert.rejects(handleD2DLauncherRequest(client, {
    command: 'd2d:get',
    memberId: '123456789012345678',
    date: 'today',
  }, options), /anggota D2D yang valid/);
  await assert.rejects(handleD2DLauncherRequest(client, {
    command: 'd2d:add',
    memberId: '100000000000000001',
    category: 'unknown',
    mainTask: 'Project Alpha',
    tasks: 'Task',
  }, options), /Informasi task D2D tidak valid/);
  await assert.rejects(handleD2DLauncherRequest(client, {
    command: 'd2d:remove',
    memberId: '100000000000000001',
    date: 'yesterday',
    category: 'today',
    groupIndex: 0,
    taskIndex: 0,
  }, options), /hanya dapat diubah/);
});
