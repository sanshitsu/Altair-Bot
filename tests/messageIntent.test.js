import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeMessageIntent } from '../src/handlers/taskWorkflow.js';
import { runIntentClassifier } from '../src/services/intentClassifier.js';

test('analyzeMessageIntent mengirim teks reply dan metadata lampiran ke classifier JSON', async () => {
  const image = {
    id: 'image-1',
    name: 'draft.png',
    contentType: 'image/png',
    size: 1024,
  };
  const repliedMessage = {
    content: 'Poster acara ukuran A3.',
    author: { id: 'user-a', username: 'Designer A' },
    member: { displayName: 'Designer A' },
    attachments: new Map([[image.id, image]]),
  };
  const message = {
    guildId: 'guild-1',
    channelId: 'channel-1',
    author: { id: 'user-b', username: 'Requester' },
    member: { displayName: 'Requester' },
    attachments: new Map(),
  };
  const expected = {
    is_work_task: true,
    ticket_type: 'CEK_DESAIN',
    thread_title: 'Poster A3 Acara',
    response: '',
  };
  let classifierContext;

  const result = await analyzeMessageIntent(message, {
    text: 'tolong cek desain ini',
    referencedMessage: repliedMessage,
    classifier: async (context) => {
      classifierContext = context;
      return expected;
    },
  });

  assert.deepEqual(result, expected);
  assert.equal(classifierContext.text, 'tolong cek desain ini');
  assert.equal(classifierContext.referenced_text, 'Poster acara ukuran A3.');
  assert.deepEqual(classifierContext.attachments, [{ name: 'draft.png' }]);
});

test('analyzeMessageIntent default ke obrolan jika hasil classifier tidak valid', async () => {
  const message = {
    guildId: 'guild-1',
    channelId: 'channel-1',
    author: { id: 'user-1', username: 'Requester' },
    member: { displayName: 'Requester' },
    attachments: new Map(),
  };

  const intent = await analyzeMessageIntent(message, {
    text: 'tolong bantu desain ini',
    classifier: async () => ({ is_work_task: 'no' }),
  });
  assert.equal(intent.is_work_task, false);
  assert.equal(intent.ticket_type, 'OBROLAN');
});

test('Python classifier lokal membedakan permintaan tiket dari pertanyaan umum', async () => {
  const [qcTask, newTask, chat, qcQuestion] = await Promise.all([
    analyzeMessageIntent({ attachments: new Map() }, {
      text: 'tolong cek desain ini',
      referencedMessage: {
        content: 'Poster acara ukuran A3.',
        attachments: new Map([['draft', { name: 'draft.png' }]]),
      },
    }),
    runIntentClassifier({
      text: 'buat task banner promosi',
      referenced_text: '',
      attachments: [],
    }),
    runIntentClassifier({
      text: 'ukuran poster A3 berapa px?',
      referenced_text: '',
      attachments: [],
    }),
    runIntentClassifier({
      text: 'Apa itu review desain dan bagaimana cara melakukannya?',
      referenced_text: '',
      attachments: [],
    }),
  ]);

  assert.equal(qcTask.is_work_task, true);
  assert.equal(qcTask.ticket_type, 'CEK_DESAIN');
  assert.equal(qcTask.thread_title, 'Poster Acara Ukuran A3');
  assert.equal(typeof qcTask.response, 'string');
  assert.equal(newTask.is_work_task, true);
  assert.equal(newTask.ticket_type, 'TASK_BARU');
  assert.equal(chat.is_work_task, false);
  assert.equal(chat.ticket_type, 'OBROLAN');
  assert.equal(qcQuestion.is_work_task, false);
  assert.equal(qcQuestion.ticket_type, 'OBROLAN');
});

test('analyzeMessageIntent memakai classifier lokal untuk intent kerja ambigu tanpa panggilan LLM', async () => {
  let classifierContext;
  const intent = await analyzeMessageIntent({ attachments: new Map() }, {
    text: 'tolong bantu aku dengan materi kampanye',
    classifier: async (context) => {
      classifierContext = context;
      return {
        is_work_task: true,
        ticket_type: 'TASK_BARU',
        thread_title: 'Materi Kampanye Baru',
        response: '',
      };
    },
  });

  assert.equal(classifierContext.text, 'tolong bantu aku dengan materi kampanye');
  assert.equal(intent.is_work_task, true);
  assert.equal(intent.ticket_type, 'TASK_BARU');
});

test('obrolan umum singkat tidak menunggu classifier intent', async () => {
  let classifierCalled = false;
  const intent = await analyzeMessageIntent({ attachments: new Map() }, {
    text: 'baik kok',
    classifier: async () => {
      classifierCalled = true;
      return {
        is_work_task: true,
        ticket_type: 'TASK_BARU',
        thread_title: 'Abaikan Maksud Chat',
        response: '',
      };
    },
  });

  assert.equal(intent.is_work_task, false);
  assert.equal(intent.ticket_type, 'OBROLAN');
  assert.equal(classifierCalled, false);
});
