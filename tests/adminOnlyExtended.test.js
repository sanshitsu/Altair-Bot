import test from 'node:test';
import assert from 'node:assert/strict';
import { PermissionFlagsBits } from 'discord.js';
import { config } from '../src/config.js';
import { isAdmin } from '../src/guards/adminOnly.js';

const bitfield = (...flags) => ({ has: (bit) => flags.includes(bit) });

function withAdminConfig(users, roles, fn) {
  const original = { users: config.adminUserIds, roles: config.adminRoleIds };
  config.adminUserIds = users;
  config.adminRoleIds = roles;
  return Promise.resolve(fn()).finally(() => {
    config.adminUserIds = original.users;
    config.adminRoleIds = original.roles;
  });
}

const baseInteraction = (overrides = {}) => ({
  inGuild: () => true,
  guild: { id: 'g', ownerId: 'pemilik' },
  user: { id: 'u1' },
  member: null,
  ...overrides,
});

test('isAdmin - ID di ADMIN_USER_IDS lolos tanpa izin Discord', async () => {
  await withAdminConfig(['u1'], [], async () => {
    assert.equal(await isAdmin(baseInteraction()), true);
    assert.equal(await isAdmin(baseInteraction({ user: { id: 'u2' } })), false);
  });
});

test('isAdmin - pemilik server otomatis lolos', async () => {
  await withAdminConfig([], [], async () => {
    assert.equal(await isAdmin(baseInteraction({ user: { id: 'pemilik' } })), true);
  });
});

test('isAdmin - memakai memberPermissions interaksi (dihitung Discord)', async () => {
  await withAdminConfig([], [], async () => {
    const admin = baseInteraction({ memberPermissions: bitfield(PermissionFlagsBits.Administrator) });
    const biasa = baseInteraction({ memberPermissions: bitfield(PermissionFlagsBits.SendMessages) });

    assert.equal(await isAdmin(admin), true);
    assert.equal(await isAdmin(biasa), false);
  });
});

test('isAdmin - member API mentah (permissions berupa string) tidak membuat error, hasilnya false', async () => {
  await withAdminConfig([], [], async () => {
    const mentah = baseInteraction({ member: { permissions: '8' } });
    assert.equal(await isAdmin(mentah), false);
  });
});

test('isAdmin - peran di ADMIN_ROLE_IDS lolos', async () => {
  await withAdminConfig([], ['peran-mod'], async () => {
    const member = { permissions: bitfield(), roles: { cache: new Map([['peran-mod', {}]]) } };
    assert.equal(await isAdmin(baseInteraction({ member })), true);

    const tanpaPeran = { permissions: bitfield(), roles: { cache: new Map([['lain', {}]]) } };
    assert.equal(await isAdmin(baseInteraction({ member: tanpaPeran })), false);
  });
});

test('isAdmin - mengambil member lewat fetch bila belum ada, dan false di luar server', async () => {
  await withAdminConfig([], [], async () => {
    const guild = {
      id: 'g',
      ownerId: 'pemilik',
      members: { fetch: async () => ({ permissions: bitfield(PermissionFlagsBits.Administrator) }) },
    };
    assert.equal(await isAdmin(baseInteraction({ guild })), true);

    assert.equal(await isAdmin(baseInteraction({ inGuild: () => false, guild: null })), false);
    assert.equal(await isAdmin(null), false);
  });
});
