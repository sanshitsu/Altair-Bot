import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import { isAdmin } from '../src/guards/adminOnly.js';

test('isAdmin - mengembalikan false jika bukan dalam guild (DM)', async () => {
  const mockMsg = {
    inGuild: () => false,
    guild: null,
  };
  const result = await isAdmin(mockMsg);
  assert.equal(result, false);
});

test('isAdmin - mengembalikan true jika author adalah owner server', async () => {
  const mockMsg = {
    inGuild: () => true,
    guild: {
      ownerId: 'user-123',
    },
    author: {
      id: 'user-123',
    },
    member: {
      permissions: {
        has: () => false,
      },
    },
  };
  const result = await isAdmin(mockMsg);
  assert.equal(result, true);
});

test('isAdmin - mengembalikan true jika member memiliki izin Administrator', async () => {
  const mockMsg = {
    inGuild: () => true,
    guild: {
      ownerId: 'owner-999',
    },
    author: {
      id: 'admin-456',
    },
    member: {
      permissions: {
        has: (bit) => bit === PermissionFlagsBits.Administrator,
      },
    },
  };
  const result = await isAdmin(mockMsg);
  assert.equal(result, true);
});

test('isAdmin - mengembalikan false jika member TIDAK memiliki izin Administrator', async () => {
  const mockMsg = {
    inGuild: () => true,
    guild: {
      ownerId: 'owner-999',
    },
    author: {
      id: 'member-789',
    },
    member: {
      permissions: {
        has: () => false,
      },
    },
  };
  const result = await isAdmin(mockMsg);
  assert.equal(result, false);
});

test('isAdmin - fallback fetch member jika message.member null', async () => {
  const mockMsg = {
    inGuild: () => true,
    guild: {
      ownerId: 'owner-999',
      members: {
        fetch: async (id) => {
          if (id === 'fetched-admin') {
            return {
              permissions: {
                has: (bit) => bit === PermissionFlagsBits.Administrator,
              },
            };
          }
          return null;
        },
      },
    },
    author: {
      id: 'fetched-admin',
    },
    member: null,
  };

  const result = await isAdmin(mockMsg);
  assert.equal(result, true);
});

test('isAdmin - mendukung CommandInteraction (target.user)', async () => {
  const mockInteractionAdmin = {
    inGuild: () => true,
    guild: {
      ownerId: 'owner-999',
    },
    user: {
      id: 'slash-admin-1',
    },
    member: {
      permissions: {
        has: (bit) => bit === PermissionFlagsBits.Administrator,
      },
    },
  };
  assert.equal(await isAdmin(mockInteractionAdmin), true);

  const mockInteractionNonAdmin = {
    inGuild: () => true,
    guild: {
      ownerId: 'owner-999',
    },
    user: {
      id: 'slash-user-2',
    },
    member: {
      permissions: {
        has: () => false,
      },
    },
  };
  assert.equal(await isAdmin(mockInteractionNonAdmin), false);
});
